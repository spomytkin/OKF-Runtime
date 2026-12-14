// The small YAML subset used by OKF frontmatter.
//
// This deliberately mirrors the Python parser's behavior exactly —
// including its quirks (empty value becomes [], quoted scalars keep
// their inner text verbatim, plain scalars fold continuation lines,
// flow collections split on commas outside quotes only) — rather than
// implementing general YAML. Supports scalars, inline collections,
// indented mappings, and block lists.
import {
  PyFloat,
  dict,
  isDict,
  parsePyFloat,
  parsePyInt,
  pyLstrip,
  pySplitlines,
  pyStr,
  pyStrip,
} from "./py.mjs";

export const FRONTMATTER_BOUNDARY = "---";

/** split_frontmatter: returns {metadata, body, errors}. */
export function splitFrontmatter(text, allowMissing = false) {
  const lines = pySplitlines(text);
  if (lines.length === 0 || lines[0] !== FRONTMATTER_BOUNDARY) {
    if (allowMissing) return { metadata: dict(), body: text, errors: [] };
    return { metadata: dict(), body: text, errors: ["Missing YAML frontmatter block"] };
  }
  let endIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === FRONTMATTER_BOUNDARY) {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) {
    return { metadata: dict(), body: text, errors: ["Unclosed YAML frontmatter block"] };
  }
  const frontmatter = lines.slice(1, endIndex).join("\n");
  const body = lines.slice(endIndex + 1).join("\n");
  const { metadata, errors } = parseFrontmatter(frontmatter);
  return { metadata, body, errors };
}

/** parse_frontmatter: returns {metadata, errors}. */
export function parseFrontmatter(text) {
  const errors = [];
  for (const line of pySplitlines(text)) {
    if (/:\s*!\w+/u.test(line)) {
      errors.push("warning: custom YAML tag preserved as raw text");
    }
  }
  const lines = [];
  const rawLines = pySplitlines(text);
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (!pyStrip(raw)) continue;
    if (pyLstrip(raw).startsWith("#")) continue;
    const indent = raw.length - raw.replace(/^ +/, "").length;
    lines.push([i + 1, indent, pyStrip(raw)]);
  }
  if (lines.length === 0) return { metadata: dict(), errors };
  if (lines[0][1] !== 0) {
    errors.push(`Invalid frontmatter line ${lines[0][0]}: unexpected indentation`);
    return { metadata: dict(), errors };
  }
  let [value, nextIndex] = parseBlock(lines, 0, 0, errors);
  while (nextIndex < lines.length) {
    errors.push(`Invalid frontmatter line ${lines[nextIndex][0]}: unexpected indentation`);
    nextIndex += 1;
  }
  if (!isDict(value)) {
    errors.push("Frontmatter must be a mapping");
    return { metadata: dict(), errors };
  }
  return { metadata: value, errors };
}

function parseBlock(lines, index, indent, errors) {
  const isList = lines[index][2].startsWith("- ") || lines[index][2] === "-";
  const result = isList ? [] : dict();

  while (index < lines.length) {
    const [lineNumber, lineIndent, content] = lines[index];
    if (lineIndent < indent) break;
    if (lineIndent > indent) break;

    if (isList) {
      if (!(content.startsWith("- ") || content === "-")) break;
      const item = pyStrip(content.slice(1));
      index += 1;
      if (!item) {
        let value;
        if (index < lines.length && lines[index][1] > indent) {
          const childIndent = lines[index][1];
          [value, index] = parseBlock(lines, index, childIndent, errors);
        } else {
          value = null;
        }
        result.push(value);
        continue;
      }
      if (item.startsWith("{") && item.endsWith("}")) {
        result.push(parseValue(item));
        continue;
      }
      const keyValue = splitMappingItem(item);
      if (keyValue === null) {
        result.push(parseValue(item));
        continue;
      }
      const [key, rawValue] = keyValue;
      const mapping = dict();
      if (rawValue) {
        mapping[key] = parseValue(rawValue);
      } else if (index < lines.length && lines[index][1] > indent) {
        const childIndent = lines[index][1];
        const [child, next] = parseBlock(lines, index, childIndent, errors);
        mapping[key] = child;
        index = next;
      } else {
        mapping[key] = [];
      }
      if (index < lines.length && lines[index][1] > indent) {
        const childIndent = lines[index][1];
        const [siblingValues, next] = parseBlock(lines, index, childIndent, errors);
        index = next;
        if (isDict(siblingValues)) {
          for (const [k, v] of Object.entries(siblingValues)) mapping[k] = v;
        } else {
          errors.push(
            `Invalid frontmatter line ${lineNumber}: list mapping has list-valued siblings`,
          );
        }
      }
      result.push(mapping);
      continue;
    }

    if (content.startsWith("- ") || content === "-") break;
    const keyValue = splitMappingItem(content);
    if (keyValue === null) {
      errors.push(`Invalid frontmatter line ${lineNumber}: expected key: value`);
      index += 1;
      continue;
    }
    const [key, rawValue] = keyValue;
    if (!key) {
      errors.push(`Invalid frontmatter line ${lineNumber}: empty key`);
      index += 1;
      continue;
    }
    if (Object.hasOwn(result, key)) {
      errors.push(`duplicate_key: ${key}`);
    }
    index += 1;
    if (rawValue) {
      const value = parseValue(rawValue);
      if (
        index < lines.length &&
        lines[index][1] > indent &&
        !isDict(value) &&
        !Array.isArray(value)
      ) {
        const continuation = [];
        while (index < lines.length && lines[index][1] > indent) {
          continuation.push(lines[index][2]);
          index += 1;
        }
        result[key] = [pyStr(value), ...continuation].join(" ");
      } else {
        result[key] = value;
      }
    } else if (
      index < lines.length &&
      (lines[index][1] > indent ||
        lines[index][2].startsWith("- ") ||
        lines[index][2] === "-")
    ) {
      const childIndent = lines[index][1];
      const [child, next] = parseBlock(lines, index, childIndent, errors);
      result[key] = child;
      index = next;
    } else {
      result[key] = [];
    }
  }
  return [result, index];
}

/** Split a YAML `key: value` pair, ignoring colons inside quotes. */
export function splitMappingItem(value) {
  let quote = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'" || ch === '"') {
      quote = quote === ch ? null : quote === null ? ch : quote;
    } else if (ch === ":" && quote === null) {
      return [pyStrip(value.slice(0, i)), pyStrip(value.slice(i + 1))];
    }
  }
  return null;
}

export function parseValue(value) {
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = pyStrip(value.slice(1, -1));
    if (!inner) return [];
    return splitInlineList(inner).map((part) => parseValue(pyStrip(part)));
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    const inner = pyStrip(value.slice(1, -1));
    if (!inner) return dict();
    const mapping = dict();
    for (const part of splitInlineList(inner)) {
      const keyValue = splitMappingItem(pyStrip(part));
      if (keyValue === null) return parseScalar(value);
      const [key, itemValue] = keyValue;
      mapping[key] = parseValue(itemValue);
    }
    return mapping;
  }
  return parseScalar(value);
}

export function parseScalar(value) {
  if (value === "null" || value === "Null" || value === "NULL" || value === "~") {
    return null;
  }
  if (value === "true" || value === "True" || value === "TRUE") return true;
  if (value === "false" || value === "False" || value === "FALSE") return false;
  if (
    value.length >= 2 &&
    value[0] === value[value.length - 1] &&
    (value[0] === "'" || value[0] === '"')
  ) {
    return value.slice(1, -1);
  }
  const intValue = parsePyInt(value);
  if (intValue !== null) return intValue;
  const floatValue = parsePyFloat(value);
  if (floatValue !== null) return new PyFloat(floatValue);
  return value;
}

function splitInlineList(value) {
  const parts = [];
  let current = "";
  let quote = null;
  for (const ch of value) {
    if (ch === "'" || ch === '"') {
      quote = quote === ch ? null : quote === null ? ch : quote;
    }
    if (ch === "," && quote === null) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}
