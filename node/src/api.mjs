// Stable library-first API for OKF Runtime.
//
// Function names are camelCase; snake_case aliases matching the Python
// API are exported from index.mjs. Options objects use camelCase keys
// (cacheDir, includeBody, resolveResources, pathEdges, outputDir,
// minTrust, includeLinks).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as cache from "./cache.mjs";
import * as closureModule from "./closure.mjs";
import { composeBundle } from "./compose.mjs";
import { pyOSError } from "./fsutil.mjs";
import { neighborhood } from "./graph.mjs";
import { buildReverseLinks, lintLinks as lintLinkIndex } from "./links.mjs";
import * as metadataModule from "./metadata.mjs";
import {
  CaseSensitivePathCache,
  caseSensitiveIsFile,
  posixSuffix,
  resolveFsPath,
  resolvePath,
} from "./paths.mjs";
import {
  PyFloat,
  PyKeyError,
  dict,
  isDict,
  pyRepr,
  pySorted,
  pySplitlines,
  pyStr,
  pyTruthy,
  removeSuffix,
} from "./py.mjs";
import * as scanner from "./scanner.mjs";
import { isLegacy } from "./spec.mjs";
import { parseIsoDate } from "./timestamps.mjs";

export function discover(root = ".") {
  return scanner.discoverBundles(root);
}

export function catalog(root = ".", options = {}) {
  const {
    includeLinks = false,
    cacheDir = null,
    fields = null,
    count = false,
    titlesOnly = false,
  } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  const records = Object.values(index.metadataIndex).map((record) => {
    const out = compatRecord(record, index.okfVersion);
    if (index.okfVersion !== null && index.okfVersion !== undefined) {
      out.okf_version = index.okfVersion;
    }
    return out;
  });
  if (includeLinks) {
    for (const record of records) {
      const conceptId = pyStr(record.id);
      record.links = index.forwardLinks[conceptId] ?? [];
      record.backlinks = index.reverseLinks[conceptId] ?? [];
    }
  }
  return closureModule.projectRecords(
    pySorted(records, (item) => pyStr(item.id)),
    closureModule.parseFields(fields),
    count,
    titlesOnly,
  );
}

/** Short catalog records (id, path, type, title[, okf_version]).
 * Shared by the CLI `--short` flag and the MCP okf_catalog tool so the
 * two surfaces cannot drift; lives here (not cli.mjs) to avoid a
 * cli<->mcp import cycle. */
export function shortCatalog(records) {
  return records.map((record) => {
    const metadata = isDict(record.metadata) ? record.metadata : dict();
    const out = dict();
    out.id = record.id;
    out.path = record.path;
    out.type = metadata.type ?? null;
    out.title = metadata.title ?? null;
    if (Object.hasOwn(record, "okf_version")) {
      out.okf_version = record.okf_version;
    }
    return out;
  });
}

export function query(root = ".", filters = {}, options = {}) {
  const {
    cacheDir = null,
    fields = null,
    count = false,
    titlesOnly = false,
  } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  const records = metadataModule
    .queryMetadata(index.metadataIndex, filters)
    .map((record) => compatRecord(record, index.okfVersion));
  return closureModule.projectRecords(
    records,
    closureModule.parseFields(fields),
    count,
    titlesOnly,
  );
}

export function show(root, conceptId, options = {}) {
  const { includeBody = false, cacheDir = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  const normalized = removeSuffix(conceptId, ".md");
  const record = index.metadataIndex[normalized];
  if (!record) throw new PyKeyError(`Unknown concept: ${conceptId}`);
  const result = dict(Object.entries(record));
  if (includeBody) result.body = index.documents.get(normalized).body;
  return result;
}

export function links(root = ".", conceptId = null, options = {}) {
  const { cacheDir = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  if (conceptId === null || conceptId === undefined) return index.forwardLinks;
  return index.forwardLinks[removeSuffix(conceptId, ".md")] ?? [];
}

export function backlinks(root = ".", conceptId = null, options = {}) {
  const { cacheDir = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  if (conceptId === null || conceptId === undefined) return index.reverseLinks;
  return index.reverseLinks[removeSuffix(conceptId, ".md")] ?? [];
}

export function graph(root, conceptId, options = {}) {
  const {
    depth = 1,
    resolveResources = false,
    cacheDir = null,
    via = null,
  } = options;
  let { pathEdges = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  const normalized = removeSuffix(conceptId, ".md");
  if (!Object.hasOwn(index.metadataIndex, normalized)) {
    throw new PyKeyError(`Unknown concept: ${conceptId}`);
  }
  let warnings = [];
  let forward;
  let reverse;
  if (resolveResources) {
    [forward, reverse, warnings] = resourceEdges(index);
  } else {
    forward = index.forwardLinks;
    reverse = index.reverseLinks;
  }
  if (pathEdges === null || pathEdges === undefined) {
    pathEdges = !isLegacy(index.okfVersion);
  }
  if (pathEdges) {
    [forward, reverse] = addPathEdges(index, forward);
  }
  const result = neighborhood(
    normalized,
    forward,
    reverse,
    depth,
    via && via.length > 0 ? via : null,
  );
  if (warnings.length > 0) result.warnings = warnings;
  return result;
}

function closureCall(root, conceptId, direction, options) {
  const {
    depth = direction === "references" ? 1 : null,
    via = null,
    fields = null,
    count = false,
    titlesOnly = false,
    cacheDir = null,
  } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  const normalized = removeSuffix(conceptId, ".md");
  if (!Object.hasOwn(index.metadataIndex, normalized)) {
    throw new PyKeyError(`Unknown concept: ${conceptId}`);
  }
  const result = closureModule.closure(index, normalized, direction, {
    depth,
    via: via && via.length > 0 ? via : null,
  });
  return closureModule.shapeClosure(
    result,
    closureModule.parseFields(fields),
    count,
    titlesOnly,
  );
}

/** Transitive parent closure (default parent fields; via overrides). */
export function ancestors(root, conceptId, options = {}) {
  return closureCall(root, conceptId, "ancestors", options);
}

/** Transitive reverse parent closure (default parent fields). */
export function descendants(root, conceptId, options = {}) {
  return closureCall(root, conceptId, "descendants", options);
}

/** Incoming edges of all types (typed + body); depth 1 by default. */
export function references(root, conceptId, options = {}) {
  return closureCall(root, conceptId, "references", options);
}

export function manifest(root = ".", options = {}) {
  const {
    cacheDir = null,
    fields = null,
    count = false,
    titlesOnly = false,
  } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  return closureModule.manifest(index, bundleInfoFromIndex(index), {
    fields: closureModule.parseFields(fields),
    count,
    titlesOnly,
  });
}

export function imports(root = ".", selector = null, options = {}) {
  const {
    closure: transitive = false,
    count = false,
    titlesOnly = false,
    fields = null,
    cacheDir = null,
  } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  return closureModule.imports(index, selector, {
    transitive,
    count,
    titlesOnly,
    fields: closureModule.parseFields(fields),
  });
}

export function compose(root, topic, options = {}) {
  const {
    outputDir = null,
    depth = 1,
    minTrust = null,
    resolveResources = false,
    cacheDir = null,
  } = options;
  let { pathEdges = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  let forward = index.forwardLinks;
  let reverse = index.reverseLinks;
  let warnings = [];
  if (resolveResources) {
    [forward, reverse, warnings] = resourceEdges(index);
  }
  if (pathEdges === null || pathEdges === undefined) {
    pathEdges = !isLegacy(index.okfVersion);
  }
  if (pathEdges) {
    [forward, reverse] = addPathEdges(index, forward);
  }
  return composeBundle(index, topic, {
    outputDir,
    depth,
    minTrust,
    forwardLinks: forward,
    reverseLinks: reverse,
    warnings,
    cacheDir,
  });
}

export function trust(root = ".", conceptId = null, options = {}) {
  const { cacheDir = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  if (conceptId !== null && conceptId !== undefined) {
    const normalized = removeSuffix(conceptId, ".md");
    const document = index.documents.get(normalized);
    if (!document || document.isReserved) {
      throw new PyKeyError(`Unknown concept: ${conceptId}`);
    }
    const result = dict();
    result.id = normalized;
    for (const [key, value] of Object.entries(
      compatTrust(document.trust.toDict(), index.okfVersion),
    )) {
      result[key] = value;
    }
    return result;
  }
  const statuses = new Map();
  let staleCount = 0;
  for (const trustData of Object.values(index.trustIndex)) {
    const status = pyStr(trustData.status);
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
    staleCount += pyTruthy(trustData.is_stale) ? 1 : 0;
  }
  const result = dict();
  result.okf_version = index.okfVersion ?? null;
  result.concept_count = Object.keys(index.trustIndex).length;
  const tiers = dict();
  for (const [tier, ids] of Object.entries(index.trustTierIndex)) {
    tiers[tier] = ids.length;
  }
  result.trust_tiers = tiers;
  const statusDict = dict();
  for (const key of pySorted([...statuses.keys()])) {
    statusDict[key] = statuses.get(key);
  }
  result.status = statusDict;
  result.stale_count = staleCount;
  return result;
}

function compatRecord(record, version) {
  const result = dict(Object.entries(record));
  if (isLegacy(version)) {
    delete result.warnings;
    delete result.is_current;
  }
  return result;
}

function compatTrust(value, version) {
  if (!isLegacy(version)) return value;
  const result = dict(Object.entries(value));
  delete result.verified_current;
  delete result.verified_history;
  delete result.stale_after_malformed;
  delete result.superseded_by_id;
  return result;
}

export function lintLinks(root = ".", options = {}) {
  const { cacheDir = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  return lintLinkIndex(index.documents, index.forwardLinks, index.reverseLinks);
}

export function bundleInfo(root = ".", options = {}) {
  const { cacheDir = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  return bundleInfoFromIndex(index);
}

function bundleInfoFromIndex(index) {
  const document = index.documents.get("index");
  const metadata = document && isDict(document.metadata)
    ? dict(Object.entries(document.metadata))
    : dict();
  const result = dict();
  result.okf_version = index.okfVersion ?? null;
  for (const [key, value] of Object.entries(metadata)) result[key] = value;
  const licenseValue = metadata.license;
  if (typeof licenseValue === "string" && looksLikePath(licenseValue)) {
    const [resolved, external] = resolvePath("index.md", licenseValue);
    if (!external && resolved) result.license_path = resolved;
  }
  return result;
}

function looksLikePath(value) {
  if (value.includes("/") || value.startsWith(".")) return true;
  const suffix = posixSuffix(value);
  return suffix.length > 1 && /[a-zA-Z]/.test(suffix[1]);
}

function logHeadingErrors(body) {
  const errors = [];
  for (const line of pySplitlines(body)) {
    const match = /^#{2,}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const heading = match[1];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(heading)) {
      errors.push(
        `log.md heading is not an ISO 8601 date: ${pyRepr(heading)}`,
      );
      continue;
    }
    try {
      parseIsoDate(heading);
    } catch {
      errors.push(
        `log.md heading is not a valid ISO 8601 date: ${pyRepr(heading)}`,
      );
    }
  }
  return errors;
}

export function conformance(root = ".", options = {}) {
  const { cacheDir = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  const errors = [];
  const warnings = [];
  const legacy = isLegacy(index.okfVersion);
  for (const [conceptId, document] of index.documents) {
    for (const error of document.errors) {
      if (error === "Missing YAML frontmatter block") continue;
      if (
        legacy ||
        error !== "Missing required non-empty frontmatter field: type"
      ) {
        const record = dict();
        record.id = conceptId;
        record.message = error;
        errors.push(record);
      }
    }
    if (!legacy) {
      if (document.isReserved && document.relativePath !== "index.md") {
        if (
          isDict(document.metadata) &&
          Object.keys(document.metadata).length > 0
        ) {
          const record = dict();
          record.id = conceptId;
          record.message = "reserved file must not have frontmatter";
          errors.push(record);
        }
        const name = document.relativePath.split("/").pop();
        if (name === "log.md") {
          for (const message of logHeadingErrors(document.body)) {
            const record = dict();
            record.id = conceptId;
            record.message = message;
            errors.push(record);
          }
        }
      }
      for (const warning of document.warnings) {
        const record = dict();
        record.id = conceptId;
        record.message = warning;
        warnings.push(record);
      }
    }
  }
  const result = dict();
  result.conformant = errors.length === 0;
  result.errors = errors;
  result.warnings = warnings;
  return result;
}

export function computations(root = ".", options = {}) {
  const { cacheDir = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  const pathCache = new CaseSensitivePathCache(index.root);
  const results = [];
  for (const conceptId of pySorted([...index.documents.keys()])) {
    const document = index.documents.get(conceptId);
    if (!document.isConcept) continue;
    const metadata = isDict(document.metadata) ? document.metadata : dict();
    if (metadata.type !== "Attested Computation") continue;
    const warnings = [...document.warnings];
    let params = metadata.parameters ?? [];
    if (isDict(params)) params = [params];
    const validParams = [];
    for (const item of Array.isArray(params) ? params : []) {
      if (!isDict(item) || !pyTruthy(item.name) || !pyTruthy(item.type)) {
        warnings.push("invalid parameter");
        continue;
      }
      const param = dict(Object.entries(item));
      param.required = pyTruthy(
        Object.hasOwn(item, "required") ? item.required : false,
      );
      validParams.push(param);
    }
    const source = computationSource(index, document, pathCache);
    const hasRuntime = pyTruthy(metadata.runtime);
    const hasAttester = pyTruthy(metadata.attester);
    const attestable = hasRuntime && source.kind !== "missing";
    let display;
    let reason;
    if (!attestable) {
      display = "not attestable";
      const missing = [];
      if (!hasRuntime) missing.push("runtime is missing");
      if (source.kind === "missing") missing.push("computation source is missing");
      reason = missing.join("; ");
    } else if (hasAttester) {
      display = "attested";
      reason = "runtime, attester and computation source are all present";
    } else {
      display = "not attested";
      reason = "computation is attestable but has no attester";
    }
    const verdict = dict();
    verdict.ok = display === "attested";
    verdict.reason = reason;
    const record = dict();
    record.id = conceptId;
    record.runtime = metadata.runtime ?? null;
    record.parameters = validParams;
    record.computation_source = source;
    record.attestable = attestable;
    record.attestation_display = display;
    record.verdict = verdict;
    record.warnings = warnings;
    results.push(record);
  }
  return results;
}

function computationSource(index, document, pathCache = null) {
  const metadata = isDict(document.metadata) ? document.metadata : dict();
  const computation = metadata.computation;
  if (typeof computation === "string") {
    const [resolved, external] = resolvePath(document.relativePath, computation);
    if (!external && resolved) {
      if (caseSensitiveIsFile(index.root, resolved, pathCache)) {
        const out = dict();
        out.kind = "file";
        out.path = resolved;
        return out;
      }
    }
    if (!external && document.legacy && !computation.startsWith("/")) {
      const [fallback] = resolvePath("index.md", computation);
      if (fallback && caseSensitiveIsFile(index.root, fallback, pathCache)) {
        const out = dict();
        out.kind = "file";
        out.path = fallback;
        return out;
      }
    }
    const out = dict();
    out.kind = "missing";
    return out;
  }
  const heading = /^(#{1,6})\s+Computation\s*$/im.exec(document.body);
  if (!heading) {
    const out = dict();
    out.kind = "missing";
    return out;
  }
  const level = heading[1].length;
  let section = document.body.slice(heading.index + heading[0].length);
  const stop = new RegExp(`^#{1,${level}}\\s+`, "m").exec(section);
  if (stop) section = section.slice(0, stop.index);
  const fence = /^(```|~~~)([^\n]*)\n([\s\S]*?)^\1\s*$/m.exec(section);
  if (!fence) {
    const out = dict();
    out.kind = "missing";
    return out;
  }
  const out = dict();
  out.kind = "inline";
  out.language = fence[2].trim();
  out.code = fence[3];
  return out;
}

export function resourceEdges(index) {
  const forward = dict();
  for (const [key, value] of Object.entries(index.forwardLinks)) {
    forward[key] = [...value];
  }
  const resourceOwners = new Map();
  for (const [conceptId, document] of index.documents) {
    const resource = isDict(document.metadata)
      ? document.metadata.resource
      : undefined;
    if (!document.isReserved && typeof resource === "string") {
      if (!resourceOwners.has(resource)) resourceOwners.set(resource, []);
      resourceOwners.get(resource).push(conceptId);
    }
  }

  const warnings = [];
  for (const resource of pySorted([...resourceOwners.keys()])) {
    const concepts = resourceOwners.get(resource);
    if (concepts.length > 1) {
      const warning = dict();
      warning.type = "duplicate_resource";
      warning.resource = resource;
      warning.concepts = pySorted(concepts);
      warnings.push(warning);
    }
  }
  const uniqueResources = new Map();
  for (const [resource, concepts] of resourceOwners) {
    if (concepts.length === 1) uniqueResources.set(resource, concepts[0]);
  }

  function* strings(value, keyPath = "") {
    if (typeof value === "string") {
      yield [value, keyPath];
    } else if (isDict(value)) {
      for (const [key, child] of Object.entries(value)) {
        const childPath = keyPath ? `${keyPath}.${key}` : String(key);
        yield* strings(child, childPath);
      }
    } else if (Array.isArray(value)) {
      for (const child of value) {
        if (isDict(child)) {
          let selectorKey = null;
          for (const candidate of ["kind", "id", "type", "name"]) {
            if (
              Object.hasOwn(child, candidate) &&
              (typeof child[candidate] === "string" ||
                typeof child[candidate] === "bigint" ||
                typeof child[candidate] === "boolean" ||
                child[candidate] instanceof PyFloat)
            ) {
              selectorKey = candidate;
              break;
            }
          }
          const selector = selectorKey
            ? `[${selectorKey}=${pyStr(child[selectorKey])}]`
            : "[]";
          yield* strings(child, `${keyPath}${selector}`);
        } else {
          yield* strings(child, keyPath);
        }
      }
    }
  }

  for (const [sourceId, document] of index.documents) {
    if (document.isReserved) continue;
    for (const [value, keyPath] of strings(document.metadata)) {
      const targetId = uniqueResources.get(value);
      if (targetId && targetId !== sourceId) {
        if (!forward[sourceId]) forward[sourceId] = [];
        const record = dict();
        record.text = value;
        record.target = value;
        record.raw_target = value;
        record.anchor = null;
        record.external = false;
        record.resolved_path = index.documents.get(targetId).relativePath;
        record.resolved_id = targetId;
        record.resource = true;
        record.via = keyPath;
        forward[sourceId].push(record);
      }
    }
  }
  return [forward, buildReverseLinks(forward), warnings];
}

export function addPathEdges(index, original) {
  const forward = dict();
  for (const [key, value] of Object.entries(original)) {
    forward[key] = [...value];
  }
  for (const [sourceId, document] of index.documents) {
    if (!document.isConcept) continue;
    const metadata = isDict(document.metadata) ? document.metadata : dict();
    for (const [value, fieldPath] of pathFieldValues(metadata)) {
      if (typeof value !== "string") continue;
      let [resolved, external] = resolvePath(document.relativePath, value);
      if (external || resolved === null) continue;
      let targetId = removeSuffix(resolved, ".md");
      if (
        !index.documents.has(targetId) &&
        isLegacy(index.okfVersion) &&
        !value.startsWith("/")
      ) {
        const [fallback] = resolvePath("index.md", value);
        targetId = removeSuffix(fallback ?? "", ".md");
        resolved = fallback;
      }
      const target = index.documents.get(targetId);
      if (target && target.isConcept) {
        if (!forward[sourceId]) forward[sourceId] = [];
        const record = dict();
        record.text = value;
        record.target = value;
        record.raw_target = value;
        record.anchor = null;
        record.external = false;
        record.resolved_path = resolved;
        record.resolved_id = targetId;
        record.via = fieldPath;
        forward[sourceId].push(record);
      }
    }
  }
  return [forward, buildReverseLinks(forward)];
}

function pathFieldValues(metadata) {
  const values = [];
  for (const key of ["resource", "computation", "superseded_by"]) {
    if (Object.hasOwn(metadata, key)) values.push([metadata[key], key]);
  }
  let entries = metadata.sources ?? [];
  if (isDict(entries)) entries = [entries];
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (isDict(entry) && Object.hasOwn(entry, "resource")) {
        values.push([entry.resource, "sources[].resource"]);
      }
    }
  }
  for (const key of ["executor", "attester"]) {
    const entry = metadata[key];
    if (isDict(entry) && Object.hasOwn(entry, "resource")) {
      values.push([entry.resource, `${key}.resource`]);
    }
  }
  return values;
}

export function verifySources(root = ".", options = {}) {
  const { cacheDir = null } = options;
  const index = cache.loadOrRebuild(root, cacheDir);
  const pathCache = new CaseSensitivePathCache(index.root);
  const legacy = isLegacy(index.okfVersion);
  let checked = 0;
  let missing = 0;
  let mismatched = 0;
  const problems = [];
  const digests = new Map();
  for (const sourceId of pySorted([...index.documents.keys()])) {
    const document = index.documents.get(sourceId);
    const metadata = isDict(document.metadata) ? document.metadata : dict();
    let sources = metadata.sources ?? [];
    if (isDict(sources)) sources = [sources];
    if (!Array.isArray(sources)) continue;
    for (const entry of sources) {
      if (!isDict(entry) || typeof entry.resource !== "string") continue;
      const resource = entry.resource;
      const [resolved, external] = resolvePath(document.relativePath, resource);
      if (external) continue;
      checked += 1;
      const relative = resolved;
      if (relative === null) {
        const problem = dict();
        problem.id = sourceId;
        problem.resource = resource;
        problem.type = "out_of_root";
        problems.push(problem);
        continue;
      }
      let target = path.join(index.root, ...relative.split("/"));
      let exists = caseSensitiveIsFile(index.root, relative, pathCache);
      if (!exists && !resource.startsWith("/") && legacy) {
        const [rootRelative] = resolvePath("index.md", resource);
        if (rootRelative !== null) {
          const rootTarget = path.join(index.root, ...rootRelative.split("/"));
          if (caseSensitiveIsFile(index.root, rootRelative, pathCache)) {
            target = rootTarget;
            exists = true;
          }
        }
      }
      if (!exists) {
        if (!legacy && isScopeDescriptor(resource)) continue;
        missing += 1;
        const problem = dict();
        problem.id = sourceId;
        problem.resource = resource;
        problem.type = "missing";
        problems.push(problem);
        continue;
      }
      const expected = entry["x-sha256"];
      if (expected !== null && expected !== undefined) {
        target = resolveFsPath(target);
        if (!digests.has(target)) digests.set(target, sha256File(target));
        const actual = digests.get(target);
        if (pyStr(expected).toLowerCase() !== actual) {
          mismatched += 1;
          const problem = dict();
          problem.id = sourceId;
          problem.resource = resource;
          problem.type = "mismatched";
          problem.expected = pyStr(expected);
          problem.actual = actual;
          problems.push(problem);
        }
      }
    }
  }
  const result = dict();
  result.checked = checked;
  result.missing = missing;
  result.mismatched = mismatched;
  result.problems = problems;
  return result;
}

function isScopeDescriptor(resource) {
  if (
    resource.startsWith("/") ||
    resource.startsWith("./") ||
    resource.startsWith("../")
  ) {
    return false;
  }
  return !posixSuffix(resource);
}

function sha256File(filePath) {
  let data;
  try {
    data = fs.readFileSync(filePath);
  } catch (error) {
    throw pyOSError(error, filePath);
  }
  return crypto.createHash("sha256").update(data).digest("hex");
}

