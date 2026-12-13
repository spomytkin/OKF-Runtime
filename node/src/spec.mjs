// OKF version helpers.
import { parsePyInt, pyStrip } from "./py.mjs";

export function parseOkfVersion(value) {
  if (value === null || value === undefined) return null;
  const parts = [];
  for (const part of String(value).split(".")) {
    const parsed = parsePyInt(part);
    if (parsed === null) return null;
    parts.push(parsed);
  }
  if (parts.length < 1 || parts.length > 3) return null;
  while (parts.length < 3) parts.push(0n);
  return parts.slice(0, 3);
}

export function isLegacy(version) {
  const parsed = parseOkfVersion(version);
  if (version === null || version === undefined) return true;
  if (parsed === null) return false;
  const limit = [0n, 2n, 0n];
  for (let i = 0; i < 3; i++) {
    if (parsed[i] !== limit[i]) return parsed[i] < limit[i];
  }
  return true; // parsed <= (0, 2, 0)
}

export { pyStrip };
