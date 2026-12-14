// Metadata catalogs and indexes.
import {
  PyValueError,
  dict,
  isDict,
  pyCasefold,
  pyEq,
  pySorted,
  pyStr,
  pyTruthy,
} from "./py.mjs";

function sortedEntries(map) {
  return pySorted([...map.keys()]).map((key) => [key, map.get(key)]);
}

export function buildMetadataIndex(documents) {
  const index = dict();
  for (const [conceptId, document] of sortedEntries(documents)) {
    if (document.isConcept) index[conceptId] = document.toCatalogRecord();
  }
  return index;
}

export function buildTagIndex(metadataIndex) {
  const index = new Map();
  for (const [conceptId, record] of Object.entries(metadataIndex)) {
    let tags = isDict(record.metadata) ? (record.metadata.tags ?? []) : [];
    if (tags === null || pyEq(tags, "") || pyEq(tags, [])) continue;
    if (typeof tags === "string") tags = [tags]; // one tag, never comma-split
    if (!Array.isArray(tags)) continue;
    for (const tag of tags) {
      if (tag === null || pyEq(tag, "")) continue;
      const key = pyStr(tag);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(conceptId);
    }
  }
  const out = dict();
  for (const key of pySorted([...index.keys()])) out[key] = pySorted(index.get(key));
  return out;
}

export function buildTypeIndex(metadataIndex) {
  const index = new Map();
  for (const [conceptId, record] of Object.entries(metadataIndex)) {
    const docType = isDict(record.metadata) ? record.metadata.type : undefined;
    if (docType === null || docType === undefined) continue;
    const key = pyStr(docType);
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(conceptId);
  }
  const out = dict();
  for (const key of pySorted([...index.keys()])) out[key] = pySorted(index.get(key));
  return out;
}

export function buildTrustIndex(documents) {
  const trustIndex = dict();
  for (const [conceptId, document] of sortedEntries(documents)) {
    if (document.isConcept) trustIndex[conceptId] = document.trust.toDict();
  }
  const tierIndex = new Map();
  for (const [conceptId, trust] of Object.entries(trustIndex)) {
    const tier = pyStr(trust.trust_tier);
    if (!tierIndex.has(tier)) tierIndex.set(tier, []);
    tierIndex.get(tier).push(conceptId);
  }
  const tiers = dict();
  for (const tier of pySorted([...tierIndex.keys()])) {
    tiers[tier] = pySorted(tierIndex.get(tier));
  }
  return [trustIndex, tiers];
}

export function queryMetadata(metadataIndex, filters) {
  const matches = [];
  for (const record of Object.values(metadataIndex)) {
    let all = true;
    for (const [key, value] of Object.entries(filters)) {
      if (!matchesFilter(record, key, value)) {
        all = false;
        break;
      }
    }
    if (all) matches.push(record);
  }
  return pySorted(matches, (item) => pyStr(item.id));
}

function matchesFilter(record, key, expected) {
  if (key === "trust_tier" || key === "status") {
    return pyStr(record[key] ?? null) === expected;
  }
  if (key === "stale") {
    const lowered = expected.toLowerCase();
    if (lowered !== "true" && lowered !== "false") return false;
    return pyTruthy(record.is_stale) === (lowered === "true");
  }
  const values = pathValues(record.metadata, key);
  if (key === "title") {
    // Titles are compared without case: agents type the camel-case form
    // of a label which the bundle stores in lowercase.
    return values.some((value) => scalarOrListMatches(value, expected, true));
  }
  return values.some((value) => scalarOrListMatches(value, expected));
}

function scalarOrListMatches(value, expected, ignoreCase = false) {
  if (ignoreCase) {
    const folded = pyCasefold(expected);
    if (Array.isArray(value)) {
      return value.some((item) => pyCasefold(pyStr(item)) === folded);
    }
    return pyCasefold(pyStr(value)) === folded;
  }
  if (Array.isArray(value)) {
    return value.some((item) => pyStr(item) === expected);
  }
  return pyStr(value) === expected;
}

/** Read dotted metadata paths, optionally filtering mapping lists by
 * siblings: relations[kind=depends_on].target */
export function pathValues(root, path) {
  if (isDict(root) && Object.hasOwn(root, path)) return [root[path]];
  // Python: [^.\[\]]+(?:\[[^=\]]+=[^\]]*\])?(?:\.[^.\[\]]+(?:\[[^=\]]+=[^\]]*\])?)*
  const pyPattern =
    /^[^.[\]]+(?:\[[^=\]]+=[^\]]*\])?(?:\.[^.[\]]+(?:\[[^=\]]+=[^\]]*\])?)*$/;
  if (!pyPattern.test(path)) {
    throw new PyValueError(`Invalid metadata path: ${path}`);
  }
  const tokens = [];
  for (const token of path.split(".")) {
    const match = /^([^[]+)(?:\[([^=\]]+)=([^\]]*)\])?$/.exec(token);
    if (!match) return [];
    tokens.push([match[1], match[2] ?? null, match[3] ?? null]);
  }
  let values = [root];
  for (const [name, filterKey, filterValue] of tokens) {
    const nextValues = [];
    for (const value of values) {
      const child = isDict(value) ? (value[name] ?? null) : null;
      const children = Array.isArray(child) ? child : [child];
      for (const item of children) {
        if (
          filterKey &&
          (!isDict(item) || pyStr(item[filterKey] ?? null) !== filterValue)
        ) {
          continue;
        }
        if (item !== null && item !== undefined) nextValues.push(item);
      }
    }
    values = nextValues;
  }
  return values;
}
