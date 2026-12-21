// Disposable JSON cache for derived runtime indexes.
// The on-disk schema (schema_version 4) and file layout match the
// Python implementation exactly, so a cache written by either
// implementation can be read by the other.
import path from "node:path";
import { existsFs, isFileFs, mkdirParents, readTextUtf8, writeTextUtf8 } from "./fsutil.mjs";
import { buildForwardLinks, buildReverseLinks } from "./links.mjs";
import * as metadataModule from "./metadata.mjs";
import { Document } from "./models.mjs";
import * as parser from "./parser.mjs";
import {
  PyFloat,
  PyValueError,
  dict,
  isDict,
  parsePyFloat,
  parsePyInt,
  pyJsonDumps,
  pyJsonLoads,
  pyJsonLoadsFast,
  pyStr,
  pyTruthy,
} from "./py.mjs";
import { resolveFsPath } from "./paths.mjs";
import { splitFrontmatter } from "./yaml.mjs";
import * as scanner from "./scanner.mjs";

export const CACHE_DIR_NAME = ".cache";
export const MANIFEST_FILE = "manifest.json";
export const METADATA_FILE = "metadata.json";
export const LINKS_FILE = "links.json";
export const REVERSE_LINKS_FILE = "reverse_links.json";
export const CACHE_SCHEMA_VERSION = 4;

// In-process memo of the last loaded index per (root, cache dir),
// mirroring okf_runtime/cache.py: long-lived consumers (the MCP
// server) would otherwise re-parse the whole JSON cache per call.
// Validated on every call -- the on-disk cache must still be fresh
// and its manifest unchanged since the index was loaded. Callers
// must treat the returned index as read-only.
const INDEX_MEMO = new Map();

export function loadOrRebuild(root, cacheDir = null) {
  const rootPath = scanner.normalizeRoot(root);
  const selectedCache = cacheDir
    ? resolveFsPath(String(cacheDir))
    : path.join(rootPath, CACHE_DIR_NAME);
  const key = `${rootPath}\0${selectedCache}`;
  if (isCacheFresh(rootPath, selectedCache)) {
    const manifestText = readTextUtf8(path.join(selectedCache, MANIFEST_FILE));
    const memo = INDEX_MEMO.get(key);
    if (memo && memo.manifestText === manifestText) return memo.index;
    const index = loadCache(rootPath, false, selectedCache);
    INDEX_MEMO.set(key, { manifestText, index });
    return index;
  }
  const index = rebuildCache(rootPath, selectedCache);
  const manifestText = readTextUtf8(path.join(selectedCache, MANIFEST_FILE));
  INDEX_MEMO.set(key, { manifestText, index });
  return index;
}

export function isCacheFresh(root, cacheDir = null) {
  const selected = cacheDir ?? path.join(root, CACHE_DIR_NAME);
  const manifestPath = path.join(selected, MANIFEST_FILE);
  const metadataPath = path.join(selected, METADATA_FILE);
  if (!existsFs(manifestPath) || !existsFs(metadataPath)) return false;
  let manifest;
  try {
    manifest = pyJsonLoads(readTextUtf8(manifestPath));
  } catch (error) {
    if (error instanceof PyValueError) return false;
    throw error;
  }
  if (!isDict(manifest)) {
    // Python: manifest.get(...) raises AttributeError.
    throw new TypeError(
      `'${Array.isArray(manifest) ? "list" : typeof manifest}' object has no attribute 'get'`,
    );
  }
  const schema = manifest.schema_version;
  const schemaMatches =
    schema === 4 ||
    schema === 4n ||
    (schema instanceof PyFloat && schema.value === 4);
  if (!schemaMatches) return false;
  if (Object.hasOwn(manifest, "okf_version")) {
    if (!sameVersion(manifest.okf_version, readRootOkfVersion(root))) return false;
  }
  const sourceMtime = pyFloatValue(
    Object.hasOwn(manifest, "source_mtime") ? manifest.source_mtime : -1,
  );
  return sourceMtime >= scanner.maxMarkdownMtime(root);
}

function sameVersion(a, b) {
  // Python == between the manifest value and str|None.
  if (a === null || b === null) return a === b;
  return typeof a === "string" && a === b;
}

function pyFloatValue(value) {
  if (value instanceof PyFloat) return value.value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const parsed = parsePyFloat(value) ?? parsePyInt(value);
    if (parsed === null) {
      throw new PyValueError(`could not convert string to float: '${value}'`);
    }
    return Number(parsed);
  }
  throw new TypeError(
    `float() argument must be a string or a real number, not '${value === null ? "NoneType" : typeof value}'`,
  );
}

function readRootOkfVersion(root) {
  const indexPath = path.join(root, "index.md");
  if (!isFileFs(indexPath)) return null;
  let metadata;
  try {
    metadata = splitFrontmatter(readTextUtf8(indexPath), true).metadata;
  } catch {
    return null;
  }
  const value = isDict(metadata) ? (metadata.okf_version ?? null) : null;
  return value !== null ? pyStr(value) : null;
}

export function rebuildCache(root, cacheDir = null) {
  const targetCacheDir = cacheDir ?? path.join(root, CACHE_DIR_NAME);
  mkdirParents(targetCacheDir);

  const files = scanner.scanMarkdown(root);
  const documents = parser.parseDocuments(files, root);
  const metadataIndex = metadataModule.buildMetadataIndex(documents);
  const tagIndex = metadataModule.buildTagIndex(metadataIndex);
  const typeIndex = metadataModule.buildTypeIndex(metadataIndex);
  const [trustIndex, trustTierIndex] = metadataModule.buildTrustIndex(documents);
  const forward = buildForwardLinks(documents);
  const reverse = buildReverseLinks(forward);
  const sourceMtime = files.reduce((max, item) => Math.max(max, item.mtime), 0.0);
  const okfVersion = detectOkfVersion(documents);

  const metadataPayload = dict();
  metadataPayload.documents = [...documents.values()].map(documentToJson);
  metadataPayload.metadata_index = metadataIndex;
  metadataPayload.tag_index = tagIndex;
  metadataPayload.type_index = typeIndex;
  metadataPayload.trust_index = trustIndex;
  metadataPayload.trust_tier_index = trustTierIndex;
  metadataPayload.okf_version = okfVersion;
  metadataPayload.bundle_metadata = documents.get("index")?.metadata ?? dict();

  writeTextUtf8(
    path.join(targetCacheDir, METADATA_FILE),
    pyJsonDumps(metadataPayload, { indent: 2, sortKeys: true }),
  );
  writeTextUtf8(
    path.join(targetCacheDir, LINKS_FILE),
    pyJsonDumps(forward, { indent: 2, sortKeys: true }),
  );
  writeTextUtf8(
    path.join(targetCacheDir, REVERSE_LINKS_FILE),
    pyJsonDumps(reverse, { indent: 2, sortKeys: true }),
  );
  const manifest = dict();
  manifest.schema_version = CACHE_SCHEMA_VERSION;
  manifest.source_mtime = new PyFloat(sourceMtime);
  manifest.document_count = documents.size;
  manifest.okf_version = okfVersion;
  writeTextUtf8(
    path.join(targetCacheDir, MANIFEST_FILE),
    pyJsonDumps(manifest, { indent: 2, sortKeys: true }),
  );

  return {
    root,
    documents,
    forwardLinks: forward,
    reverseLinks: reverse,
    metadataIndex,
    tagIndex,
    typeIndex,
    trustIndex,
    trustTierIndex,
    okfVersion,
    staleRebuilt: true,
  };
}

export function loadCache(root, staleRebuilt, cacheDir = null) {
  const selected = cacheDir ?? path.join(root, CACHE_DIR_NAME);
  const metadataPayload = pyJsonLoadsFast(
    readTextUtf8(path.join(selected, METADATA_FILE)),
  );
  const forward = pyJsonLoadsFast(readTextUtf8(path.join(selected, LINKS_FILE)));
  const reverse = pyJsonLoadsFast(
    readTextUtf8(path.join(selected, REVERSE_LINKS_FILE)),
  );
  const payload = isDict(metadataPayload) ? metadataPayload : dict();
  const documents = new Map();
  for (const item of payload.documents ?? []) {
    documents.set(item.concept_id, documentFromJson(root, item));
  }
  for (const document of documents.values()) {
    document.trust.supersededById = parser.resolveSupersededById(documents, document);
  }
  const [trustIndex, trustTierIndex] = metadataModule.buildTrustIndex(documents);
  return {
    root,
    documents,
    forwardLinks: forward,
    reverseLinks: reverse,
    metadataIndex: payload.metadata_index ?? dict(),
    tagIndex: payload.tag_index ?? dict(),
    typeIndex: payload.type_index ?? dict(),
    trustIndex,
    trustTierIndex,
    okfVersion: Object.hasOwn(payload, "okf_version")
      ? payload.okf_version
      : detectOkfVersion(documents),
    staleRebuilt,
  };
}

export function documentToJson(document) {
  const out = dict();
  out.relative_path = document.relativePath;
  out.concept_id = document.conceptId;
  out.reserved = document.isReserved;
  out.is_concept = document.isConcept;
  out.legacy = document.legacy;
  out.metadata = document.metadata;
  out.body = document.body;
  out.trust = document.trust.toDict();
  out.links = document.links.map((link) => {
    const record = dict();
    record.text = link.text;
    record.target = link.target;
    record.raw_target = link.rawTarget;
    record.anchor = link.anchor;
    record.external = link.isExternal;
    record.resolved_path = link.resolvedPath;
    return record;
  });
  out.anchors = document.anchors;
  out.errors = document.errors;
  out.warnings = document.warnings;
  return out;
}

export function documentFromJson(root, payload) {
  const links = (payload.links ?? []).map((item) => ({
    text: item.text,
    target: item.target,
    rawTarget: item.raw_target,
    anchor: item.anchor ?? null,
    isExternal: pyTruthy(item.external),
    resolvedPath: item.resolved_path ?? null,
  }));
  const relativePath = payload.relative_path;
  const metadata = payload.metadata ?? dict();
  const legacy = pyTruthy(
    Object.hasOwn(payload, "legacy") ? payload.legacy : true,
  );
  return new Document({
    path: path.join(root, relativePath),
    relativePath,
    conceptId: payload.concept_id,
    isReserved: pyTruthy(payload.reserved),
    metadata,
    body: payload.body ?? "",
    // Trust is recomputed from metadata; cached warnings are restored
    // as-is below rather than appended to again.
    trust: parser.extractTrustSignals(metadata, legacy, []),
    links,
    anchors: payload.anchors ?? [],
    errors: payload.errors ?? [],
    warnings: payload.warnings ?? [],
    isConcept: pyTruthy(
      Object.hasOwn(payload, "is_concept")
        ? payload.is_concept
        : !pyTruthy(payload.reserved),
    ),
    legacy,
  });
}

export function detectOkfVersion(documents) {
  const rootIndex = documents.get("index");
  if (!rootIndex) return null;
  const value = isDict(rootIndex.metadata)
    ? (rootIndex.metadata.okf_version ?? null)
    : null;
  return value !== null ? pyStr(value) : null;
}
