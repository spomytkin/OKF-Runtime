// Python-semantics helpers.
//
// The Node port is a behavioral port of the Python implementation, so
// values that Python distinguishes but JavaScript does not (int vs float,
// True/None string forms, dict/list reprs, codepoint sort order, ...)
// are modelled explicitly here instead of being approximated ad hoc at
// each call site.

/** A Python float. Parsed frontmatter floats and cache floats use this
 * wrapper so `1.0` stays distinguishable from the int `1` in JSON/YAML
 * output and in str() conversions. Parsed ints are BigInt. */
export class PyFloat {
  constructor(value) {
    this.value = value;
  }
}

export class PyKeyError extends Error {
  constructor(message) {
    super(message);
    this.name = "KeyError";
    this.pyKeyError = true;
  }
}
export class PyValueError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValueError";
    this.pyValueError = true;
  }
}
export class PyFileNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = "FileNotFoundError";
    this.pyFileNotFound = true;
  }
}
export class PyNotADirectoryError extends Error {
  constructor(message) {
    super(message);
    this.name = "NotADirectoryError";
    this.pyNotADirectory = true;
  }
}

/** Plain object with a null prototype: frontmatter keys such as
 * "__proto__" must be ordinary data, never prototype pollution. */
export function dict(entries) {
  const out = Object.create(null);
  if (entries) for (const [k, v] of entries) out[k] = v;
  return out;
}

export function isDict(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof PyFloat)
  );
}

export function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false;
  if (value === true) return true;
  if (typeof value === "string") return value.length > 0;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (value instanceof PyFloat) return value.value !== 0 && !Number.isNaN(value.value);
  if (Array.isArray(value)) return value.length > 0;
  if (isDict(value)) return Object.keys(value).length > 0;
  return true;
}

/** Python `==` for the value types frontmatter/cache data can hold. */
export function pyEq(a, b) {
  const num = (v) =>
    v instanceof PyFloat ? v.value
    : typeof v === "bigint" ? v
    : typeof v === "number" ? v
    : typeof v === "boolean" ? (v ? 1 : 0)
    : undefined;
  const na = num(a);
  const nb = num(b);
  if (na !== undefined || nb !== undefined) {
    if (na === undefined || nb === undefined) return false;
    // Compare exactly when both are integral (BigInt/bool), else as doubles.
    if (typeof na === "bigint" && typeof nb === "bigint") return na === nb;
    return Number(na) === Number(nb);
  }
  if (a === null || b === null) return a === b;
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => pyEq(v, b[i]));
  }
  if (isDict(a) && isDict(b)) {
    const ka = Object.keys(a);
    return (
      ka.length === Object.keys(b).length &&
      ka.every((k) => Object.hasOwn(b, k) && pyEq(a[k], b[k]))
    );
  }
  return false;
}

/** Python float repr (shortest round-trip, `1.0`, `1e+16`, `1e-05`). */
export function pyFloatRepr(value) {
  if (Number.isNaN(value)) return "nan";
  if (value === Infinity) return "inf";
  if (value === -Infinity) return "-inf";
  if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
  const abs = Math.abs(value);
  // Python uses exponential form when exponent < -4 or >= 16.
  const exp = Math.floor(Math.log10(abs));
  // Guard against log10 rounding at exact powers of ten.
  const adjExp = abs >= 10 ** (exp + 1) ? exp + 1 : abs < 10 ** exp ? exp - 1 : exp;
  if (adjExp < -4 || adjExp >= 16) {
    let mantissa = value.toExponential(); // e.g. "1e+16", "1.5e-7"
    const [m, e] = mantissa.split("e");
    const expNum = Number(e);
    const sign = expNum < 0 ? "-" : "+";
    const digits = String(Math.abs(expNum)).padStart(2, "0");
    return `${m}e${sign}${digits}`;
  }
  let text = String(value);
  if (text.includes("e") || text.includes("E")) {
    // JS switches to exponential below 1e-6; Python does not until 1e-5
    // boundary handled above, but expand any remaining form exactly.
    text = value.toFixed(20).replace(/0+$/, "").replace(/\.$/, ".0");
  }
  if (!text.includes(".")) text += ".0";
  return text;
}

/** Python str() for frontmatter/cache values. */
export function pyStr(value) {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : pyFloatRepr(value);
  }
  if (value instanceof PyFloat) return pyFloatRepr(value.value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isDict(value)) {
    const items = Object.entries(value).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`);
    return `{${items.join(", ")}}`;
  }
  return String(value);
}

/** Python repr() for strings and containers of frontmatter values. */
export function pyRepr(value) {
  if (typeof value === "string") {
    const hasSingle = value.includes("'");
    const hasDouble = value.includes('"');
    const quote = hasSingle && !hasDouble ? '"' : "'";
    let out = quote;
    for (const ch of value) {
      const code = ch.codePointAt(0);
      if (ch === quote || ch === "\\") out += `\\${ch}`;
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
      else if (isPyPrintable(ch)) out += ch;
      else if (code <= 0xff) out += `\\x${code.toString(16).padStart(2, "0")}`;
      else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, "0")}`;
      else out += `\\U${code.toString(16).padStart(8, "0")}`;
    }
    return out + quote;
  }
  return pyStr(value);
}

function isPyPrintable(ch) {
  // Approximation of str.isprintable(): letters/marks/numbers/punct/symbols
  // and the ASCII space are printable; other separators and unassigned
  // codepoints are not.
  if (ch === " ") return true;
  return /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(ch);
}

/** Compare strings by Unicode codepoint, as Python does. */
export function pyCompare(a, b) {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const na = ia.next();
    const nb = ib.next();
    if (na.done && nb.done) return 0;
    if (na.done) return -1;
    if (nb.done) return 1;
    const ca = na.value.codePointAt(0);
    const cb = nb.value.codePointAt(0);
    if (ca !== cb) return ca < cb ? -1 : 1;
  }
}

export function pySorted(values, keyFn) {
  const arr = [...values];
  if (keyFn) {
    // Stable sort by tuple/string key, Python-style.
    const decorated = arr.map((v, i) => [keyFn(v), i, v]);
    decorated.sort((x, y) => {
      const kx = x[0];
      const ky = y[0];
      if (Array.isArray(kx)) {
        for (let j = 0; j < kx.length; j++) {
          const c = pyCompare(String(kx[j]), String(ky[j]));
          if (c !== 0) return c;
        }
        return x[1] - y[1];
      }
      const c = pyCompare(String(kx), String(ky));
      return c !== 0 ? c : x[1] - y[1];
    });
    return decorated.map((d) => d[2]);
  }
  return arr.sort((x, y) => pyCompare(String(x), String(y)));
}

// Python str.strip() whitespace set.
const PY_WS = new Set([
  "\t", "\n", "\v", "\f", "\r", " ", "\x1c", "\x1d", "\x1e", "\x1f",
  "\x85", "\xa0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003",
  "\u2004", "\u2005", "\u2006", "\u2007", "\u2008", "\u2009", "\u200a",
  "\u2028", "\u2029", "\u202f", "\u205f", "\u3000",
]);

export function pyStrip(text, chars) {
  const set = chars ? new Set(chars) : PY_WS;
  let start = 0;
  let end = text.length;
  while (start < end && set.has(text[start])) start++;
  while (end > start && set.has(text[end - 1])) end--;
  return text.slice(start, end);
}

export function pyLstrip(text) {
  let start = 0;
  while (start < text.length && PY_WS.has(text[start])) start++;
  return text.slice(start);
}

export function isPySpace(ch) {
  return PY_WS.has(ch);
}

/** Python str.split(None, maxsplit): split on whitespace runs. */
export function pySplitWhitespace(text, maxsplit = -1) {
  const parts = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && PY_WS.has(text[i])) i++;
    if (i >= n) break;
    if (maxsplit >= 0 && parts.length === maxsplit) {
      parts.push(text.slice(i));
      return parts;
    }
    let j = i;
    while (j < n && !PY_WS.has(text[j])) j++;
    parts.push(text.slice(i, j));
    i = j;
  }
  return parts;
}

/** Python str.splitlines() (no line-break characters retained). */
export function pySplitlines(text) {
  const lines = [];
  let start = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === "\r") {
      lines.push(text.slice(start, i));
      i += text[i + 1] === "\n" ? 2 : 1;
      start = i;
    } else if (
      ch === "\n" || ch === "\v" || ch === "\f" ||
      ch === "\x1c" || ch === "\x1d" || ch === "\x1e" ||
      ch === "\x85" || ch === "\u2028" || ch === "\u2029"
    ) {
      lines.push(text.slice(start, i));
      i += 1;
      start = i;
    } else {
      i += 1;
    }
  }
  if (start < n) lines.push(text.slice(start));
  return lines;
}

export function pyLower(text) {
  return text.toLowerCase();
}

const CASEFOLD_SPECIAL = new Map([
  ["ß", "ss"],
  ["ẞ", "ss"],
  ["ﬀ", "ff"],
  ["ﬁ", "fi"],
  ["ﬂ", "fl"],
  ["ﬃ", "ffi"],
  ["ﬄ", "ffl"],
  ["ﬅ", "st"],
  ["ﬆ", "st"],
  ["ς", "σ"],
]);

export function pyCasefold(text) {
  let out = "";
  for (const ch of text) out += CASEFOLD_SPECIAL.get(ch) ?? ch.toLowerCase();
  return out;
}

export function removeSuffix(text, suffix) {
  return suffix && text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

/** Parse a Python int literal (frontmatter scalar / CLI value).
 * Returns BigInt, or null when Python's int() would raise ValueError. */
export function parsePyInt(text) {
  const stripped = pyStrip(text);
  if (!/^[+-]?[0-9](?:_?[0-9])*$/.test(stripped)) return null;
  try {
    return BigInt(stripped.replaceAll("_", ""));
  } catch {
    return null;
  }
}

/** Parse a Python float literal. Returns a number, or null. */
export function parsePyFloat(text) {
  const stripped = pyStrip(text);
  const lower = stripped.toLowerCase();
  const sign = lower.startsWith("-") ? -1 : 1;
  const unsigned = lower.replace(/^[+-]/, "");
  if (unsigned === "inf" || unsigned === "infinity") return sign * Infinity;
  if (unsigned === "nan") return NaN;
  const digit = "[0-9](?:_?[0-9])*";
  const pattern = new RegExp(
    `^[+-]?(?:${digit}\\.(?:${digit})?|\\.${digit}|${digit})(?:[eE][+-]?${digit})?$`,
  );
  if (!pattern.test(stripped)) return null;
  // A bare integer form is handled by parsePyInt first; float() also
  // accepts it, which matters for values like "1e5" only here.
  return Number(stripped.replaceAll("_", ""));
}

// ---------------------------------------------------------------------------
// Python json.dumps / json.loads equivalents (ensure_ascii, indent=2,
// sort_keys, NaN/Infinity extensions, int/float distinction preserved).

function jsonEscapeString(text) {
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const ch = text[i];
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (code < 0x20 || code >= 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else out += ch;
  }
  return out + '"';
}

export function pyJsonDumps(value, { indent = null, sortKeys = false } = {}) {
  const render = (v, level) => {
    if (v === null || v === undefined) return "null";
    if (v === true) return "true";
    if (v === false) return "false";
    if (typeof v === "string") return jsonEscapeString(v);
    if (typeof v === "bigint") return v.toString();
    if (v instanceof PyFloat) return pyJsonFloat(v.value);
    if (typeof v === "number") {
      return Number.isInteger(v) ? String(v) : pyJsonFloat(v);
    }
    if (Array.isArray(v)) {
      if (v.length === 0) return "[]";
      if (indent === null) return `[${v.map((item) => render(item, level)).join(", ")}]`;
      const pad = " ".repeat(indent * (level + 1));
      const closePad = " ".repeat(indent * level);
      return `[\n${v.map((item) => pad + render(item, level + 1)).join(",\n")}\n${closePad}]`;
    }
    if (isDict(v)) {
      let keys = Object.keys(v);
      if (sortKeys) keys = pySorted(keys);
      if (keys.length === 0) return "{}";
      if (indent === null) {
        return `{${keys.map((k) => `${jsonEscapeString(k)}: ${render(v[k], level)}`).join(", ")}}`;
      }
      const pad = " ".repeat(indent * (level + 1));
      const closePad = " ".repeat(indent * level);
      return `{\n${keys
        .map((k) => `${pad}${jsonEscapeString(k)}: ${render(v[k], level + 1)}`)
        .join(",\n")}\n${closePad}}`;
    }
    throw new TypeError(`Object of type ${typeof v} is not JSON serializable`);
  };
  return render(value, 0);
}

function pyJsonFloat(value) {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  return pyFloatRepr(value);
}

/** json.loads equivalent: ints -> BigInt, floats -> PyFloat.
 * Throws PyValueError with a Python-style message on malformed input. */
export function pyJsonLoads(text) {
  let pos = 0;
  const n = text.length;
  const fail = (message, at = pos) => {
    const before = text.slice(0, at);
    const line = before.split("\n").length;
    const col = at - before.lastIndexOf("\n");
    throw new PyValueError(`${message}: line ${line} column ${col} (char ${at})`);
  };
  const skipWs = () => {
    while (pos < n && " \t\n\r".includes(text[pos])) pos++;
  };
  const parseValue = () => {
    skipWs();
    if (pos >= n) fail("Expecting value");
    const ch = text[pos];
    if (ch === "{") return parseObject();
    if (ch === "[") return parseArray();
    if (ch === '"') return parseString();
    if (text.startsWith("true", pos)) { pos += 4; return true; }
    if (text.startsWith("false", pos)) { pos += 5; return false; }
    if (text.startsWith("null", pos)) { pos += 4; return null; }
    if (text.startsWith("NaN", pos)) { pos += 3; return new PyFloat(NaN); }
    if (text.startsWith("Infinity", pos)) { pos += 8; return new PyFloat(Infinity); }
    if (text.startsWith("-Infinity", pos)) { pos += 9; return new PyFloat(-Infinity); }
    return parseNumber();
  };
  const parseObject = () => {
    const out = dict();
    pos++; // {
    skipWs();
    if (text[pos] === "}") { pos++; return out; }
    for (;;) {
      skipWs();
      if (text[pos] !== '"') fail("Expecting property name enclosed in double quotes");
      const key = parseString();
      skipWs();
      if (text[pos] !== ":") fail("Expecting ':' delimiter");
      pos++;
      out[key] = parseValue();
      skipWs();
      if (text[pos] === ",") { pos++; continue; }
      if (text[pos] === "}") { pos++; return out; }
      fail("Expecting ',' delimiter");
    }
  };
  const parseArray = () => {
    const out = [];
    pos++; // [
    skipWs();
    if (text[pos] === "]") { pos++; return out; }
    for (;;) {
      out.push(parseValue());
      skipWs();
      if (text[pos] === ",") { pos++; continue; }
      if (text[pos] === "]") { pos++; return out; }
      fail("Expecting ',' delimiter");
    }
  };
  const parseString = () => {
    let out = "";
    pos++; // opening quote
    while (pos < n) {
      const ch = text[pos++];
      if (ch === '"') return out;
      if (ch === "\\") {
        const esc = text[pos++];
        if (esc === "u") {
          const hex = text.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("Invalid \\uXXXX escape", pos - 2);
          pos += 4;
          out += String.fromCharCode(parseInt(hex, 16));
        } else if ('"\\/'.includes(esc)) out += esc;
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else fail("Invalid \\escape", pos - 2);
      } else if (ch < " ") {
        fail("Invalid control character at", pos - 1);
      } else out += ch;
    }
    fail("Unterminated string starting at", n);
  };
  const parseNumber = () => {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(pos));
    if (!match) fail("Expecting value");
    const raw = match[0];
    pos += raw.length;
    if (/[.eE]/.test(raw)) return new PyFloat(Number(raw));
    return BigInt(raw);
  };
  const value = parseValue();
  skipWs();
  if (pos < n) fail("Extra data");
  return value;
}

/** Fast json.loads equivalent for cache files, with pyJsonLoads
 * semantics preserved exactly:
 *
 * - Plain JSON.parse does the work (the hand-written parser above
 *   cost ~4 s and ~0.5 GB extra RSS on a 47 MB cache metadata.json;
 *   JSON.parse + the walk below is ~0.2 s).
 * - Objects are converted in place to null-prototype dicts, so
 *   "__proto__"/"constructor" keys stay ordinary data.
 * - JSON.parse alone cannot distinguish the int 1 from the float
 *   1.0, nor keep big-int precision. Cache numbers only occur in
 *   frontmatter metadata and are usually absent entirely, so when
 *   the walk finds any number the text is re-parsed with a reviver
 *   that reads each number's source literal (ints -> BigInt,
 *   floats -> PyFloat). On Node versions without reviver source
 *   access, that case falls back to pyJsonLoads.
 * - NaN/Infinity literals (which Python's json emits and accepts)
 *   and malformed input make JSON.parse throw; those fall back to
 *   pyJsonLoads, preserving values and Python-style error messages.
 */
let reviverSourceSupported = null;

export function pyJsonLoadsFast(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return pyJsonLoads(text);
  }
  if (!convertDicts(value)) return value;
  // Numbers present: int/float distinction and big-int precision
  // need the source literals.
  if (reviverSourceSupported === null) {
    reviverSourceSupported = false;
    JSON.parse('{"a":1.0}', (key, v, context) => {
      if (key === "a") reviverSourceSupported = context?.source === "1.0";
      return v;
    });
  }
  if (!reviverSourceSupported) return pyJsonLoads(text);
  const reparsed = JSON.parse(text, (key, v, context) => {
    if (typeof v !== "number") return v;
    const source = context.source;
    return /[.eE]/.test(source) ? new PyFloat(v) : BigInt(source);
  });
  convertDicts(reparsed);
  return reparsed;
}

/** Convert plain objects to null-prototype dicts in place.
 * Returns true when any number value was seen. */
function convertDicts(root) {
  let sawNumber = false;
  const stack = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "number") {
      sawNumber = true;
    } else if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
    } else if (isDict(value)) {
      Object.setPrototypeOf(value, null);
      for (const key of Object.keys(value)) stack.push(value[key]);
    }
  }
  return sawNumber;
}

/** Convert internal values (BigInt/PyFloat/null-proto dicts) into plain
 * JSON-friendly JavaScript values for library consumers. */
export function toPlain(value) {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value;
  }
  if (Array.isArray(value)) return value.map(toPlain);
  if (isDict(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, {
        value: toPlain(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}
