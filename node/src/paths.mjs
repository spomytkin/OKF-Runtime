// Lexical path normalization for paths inside an OKF bundle, plus the
// filesystem path helpers that mirror Python's pathlib behavior.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** urllib.parse.unquote: %XX bytes decoded as UTF-8 with replacement. */
export function unquote(text) {
  if (!text.includes("%")) return text;
  const bytes = [];
  const encoder = new TextEncoder();
  let i = 0;
  while (i < text.length) {
    const hex = text.slice(i + 1, i + 3);
    if (text[i] === "%" && /^[0-9a-fA-F]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 3;
    } else {
      const ch = String.fromCodePoint(text.codePointAt(i));
      for (const b of encoder.encode(ch)) bytes.push(b);
      i += ch.length;
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
}

/** The parts of urllib.parse.urlparse this runtime relies on:
 * scheme detection and the path component (query/fragment/params split). */
export function urlparse(value) {
  // Python strips leading C0 controls/space and removes tab/CR/LF anywhere.
  let url = value.replace(/[\t\r\n]/g, "").replace(/^[\x00-\x20]+/, "");
  let fragment = "";
  const hashIndex = url.indexOf("#");
  if (hashIndex >= 0) {
    fragment = url.slice(hashIndex + 1);
    url = url.slice(0, hashIndex);
  }
  let scheme = "";
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (schemeMatch) {
    // A scheme is only recognized before any '/', '?' — the regex above
    // already excludes those characters from the scheme itself, but a
    // colon after a slash must not count (handled because the match is
    // anchored and '/' is not a scheme character).
    scheme = schemeMatch[1].toLowerCase();
    url = url.slice(schemeMatch[0].length);
  }
  let netloc = "";
  if (url.startsWith("//")) {
    const rest = url.slice(2);
    const end = rest.search(/[/?]/);
    if (end === -1) {
      netloc = rest;
      url = "";
    } else {
      netloc = rest.slice(0, end);
      url = rest.slice(end);
    }
  }
  let query = "";
  const queryIndex = url.indexOf("?");
  if (queryIndex >= 0) {
    query = url.slice(queryIndex + 1);
    url = url.slice(0, queryIndex);
  }
  // Params are split from the last path segment ('a/b;c' -> path 'a/b').
  let params = "";
  const semi = url.lastIndexOf(";");
  if (semi >= 0 && semi > url.lastIndexOf("/")) {
    params = url.slice(semi + 1);
    url = url.slice(0, semi);
  }
  return { scheme, netloc, path: url, params, query, fragment };
}

/** PurePosixPath(...).parts */
export function posixParts(value) {
  if (value === "") return [];
  let rest = value;
  const parts = [];
  if (rest.startsWith("//") && !rest.startsWith("///")) {
    parts.push("//");
    rest = rest.replace(/^\/+/, "");
  } else if (rest.startsWith("/")) {
    parts.push("/");
    rest = rest.replace(/^\/+/, "");
  }
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    parts.push(part);
  }
  return parts;
}

export function posixParentParts(relativePath) {
  const parts = posixParts(relativePath);
  // PurePosixPath('a.md').parent is '.', whose parts are ().
  // PurePosixPath('/a.md').parent is '/', whose parts are ('/',).
  if (parts.length <= 1) {
    return parts.length === 1 && parts[0].startsWith("/") ? parts : [];
  }
  return parts.slice(0, -1);
}

/** PurePosixPath(value).suffix */
export function posixSuffix(value) {
  const name = value.slice(value.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  const suffix = name.slice(dot);
  return suffix === "." ? "" : suffix;
}

export function normalizeBundlePath(sourceRelativePath, targetPath) {
  const target = unquote(targetPath).replaceAll("\\", "/");
  const parts = target.startsWith("/")
    ? []
    : [...posixParentParts(sourceRelativePath)];
  for (const part of posixParts(target)) {
    if (part === "" || part === "." || part === "/") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

/** Resolve URI references lexically, returning [relativePath, external]. */
export function resolvePath(sourceRelativePath, value) {
  const parsed = urlparse(unquote(value));
  if (parsed.scheme) return [null, true];
  return [normalizeBundlePath(sourceRelativePath, parsed.path), false];
}

/** str(Path(root) / relativePath) for an absolute POSIX root. */
export function joinPathString(root, relativePath) {
  if (relativePath.startsWith("//") && !relativePath.startsWith("///")) {
    return `//${posixParts(relativePath).slice(1).join("/")}`;
  }
  if (relativePath.startsWith("/")) {
    return `/${posixParts(relativePath).slice(1).join("/")}`;
  }
  const parts = posixParts(relativePath);
  if (parts.length === 0) return root;
  return root === "/" ? `/${parts.join("/")}` : `${root}/${parts.join("/")}`;
}

// ---------------------------------------------------------------------------
// Filesystem paths (pathlib expanduser/resolve equivalents).

export function expandUser(value) {
  const text = String(value);
  if (text === "~") return os.homedir();
  if (text.startsWith("~/")) return path.join(os.homedir(), text.slice(2));
  if (text.startsWith("~")) {
    const slash = text.indexOf("/");
    const user = slash === -1 ? text.slice(1) : text.slice(1, slash);
    // Only the current user's home is known without a passwd lookup;
    // Python leaves unknown users unexpanded.
    try {
      const info = os.userInfo();
      if (info.username === user) {
        return slash === -1 ? info.homedir : path.join(info.homedir, text.slice(slash + 1));
      }
    } catch {
      /* fall through */
    }
    return text;
  }
  return text;
}

/** Path(value).expanduser().resolve() — absolute, symlinks resolved for
 * the existing prefix, missing tail normalized lexically. */
export function resolveFsPath(value, depth = 0) {
  const expanded = expandUser(String(value));
  const absolute = path.isAbsolute(expanded)
    ? expanded
    : path.join(process.cwd(), expanded);
  // A broken symlink still resolves to its target in Python.
  try {
    if (fs.lstatSync(absolute).isSymbolicLink() && depth < 40) {
      const target = fs.readlinkSync(absolute);
      return resolveFsPath(path.resolve(path.dirname(absolute), target), depth + 1);
    }
  } catch {
    /* not an existing symlink; fall through */
  }
  // Find the longest existing ancestor and realpath it (this also
  // resolves any '..' that follows a symlink correctly), then append
  // the remaining tail with lexical normalization.
  let current = absolute;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      const joined = tail.length ? path.join(real, ...tail.reverse()) : real;
      return path.normalize(joined);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.normalize(absolute);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function normalizeRoot(root) {
  return resolveFsPath(root);
}

/** True only if relativePath exists under root with exactly this casing. */
export function caseSensitiveIsFile(root, relativePath, cache = null) {
  if (cache !== null) return cache.isFile(relativePath);
  let current = root;
  for (const part of posixParts(relativePath)) {
    if (part === "" || part === ".") continue;
    let names;
    try {
      names = new Set(fs.readdirSync(current));
    } catch {
      return false;
    }
    if (!names.has(part)) return false;
    current = path.join(current, part);
  }
  try {
    return fs.statSync(current).isFile();
  } catch {
    return false;
  }
}

export class CaseSensitivePathCache {
  constructor(root) {
    this.root = root;
    this.listings = new Map();
    this.results = new Map();
  }

  listing(directory) {
    if (!this.listings.has(directory)) {
      try {
        this.listings.set(directory, new Set(fs.readdirSync(directory)));
      } catch {
        this.listings.set(directory, null);
      }
    }
    return this.listings.get(directory);
  }

  isFile(relativePath) {
    if (this.results.has(relativePath)) return this.results.get(relativePath);
    let current = this.root;
    let result = true;
    for (const part of posixParts(relativePath)) {
      if (part === "" || part === ".") continue;
      const names = this.listing(current);
      if (names === null || !names.has(part)) {
        result = false;
        break;
      }
      current = path.join(current, part);
    }
    if (result) {
      try {
        result = fs.statSync(current).isFile();
      } catch {
        result = false;
      }
    }
    this.results.set(relativePath, result);
    return result;
  }
}
