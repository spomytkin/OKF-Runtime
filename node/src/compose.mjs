// Deterministic bundle composition.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mkdirParents, pyOSError, writeTextUtf8 } from "./fsutil.mjs";
import { neighborhood } from "./graph.mjs";
import { boundaryLinks } from "./links.mjs";
import { resolveFsPath } from "./paths.mjs";
import {
  PyKeyError,
  PyValueError,
  dict,
  isDict,
  pyJsonDumps,
  pyLower,
  pySorted,
  pyStr,
  pyStrip,
  removeSuffix,
} from "./py.mjs";

export const TRUST_TIER_ORDER = {
  unverified: 0,
  "machine-confirmed": 1,
  "human-reviewed": 2,
};

export function composeBundle(index, topic, options = {}) {
  const {
    outputDir = null,
    depth = 1,
    minTrust = null,
    forwardLinks = null,
    reverseLinks = null,
    warnings = null,
    cacheDir = null,
  } = options;
  const startId = resolveTopic(index, topic);
  const forward = forwardLinks ?? index.forwardLinks;
  const reverse = reverseLinks ?? index.reverseLinks;
  const graph = neighborhood(startId, forward, reverse, depth);
  let selectedIds = new Set(graph.nodes);
  if (minTrust !== null && minTrust !== undefined) {
    if (!Object.hasOwn(TRUST_TIER_ORDER, minTrust)) {
      throw new PyValueError(`Invalid minimum trust tier: ${minTrust}`);
    }
    const threshold = TRUST_TIER_ORDER[minTrust];
    selectedIds = new Set(
      [...selectedIds].filter(
        (conceptId) =>
          index.documents.has(conceptId) &&
          TRUST_TIER_ORDER[index.documents.get(conceptId).trustTier] >= threshold,
      ),
    );
  }

  // Follow superseded_by chains from deprecated concepts so the
  // replacement is included with current knowledge: cycle-safe,
  // at most 10 hops, even past depth/min-trust selection.
  for (const conceptId of [...selectedIds]) {
    const document = index.documents.get(conceptId);
    if (!document || document.status !== "deprecated") continue;
    const seen = new Set([conceptId]);
    let current = document;
    for (let hop = 0; hop < 10; hop++) {
      const replacement = current.trust.supersededById;
      if (replacement === null || seen.has(replacement)) break;
      seen.add(replacement);
      selectedIds.add(replacement);
      current = index.documents.get(replacement);
      if (!current) break;
    }
  }

  let destination;
  if (outputDir) {
    destination = resolveFsPath(String(outputDir));
  } else {
    const cacheRoot = cacheDir
      ? resolveFsPath(String(cacheDir))
      : path.join(index.root, ".cache");
    const composeCache = path.join(cacheRoot, "compositions");
    destination = path.join(
      composeCache,
      `okf-compose-${randomUUID().replaceAll("-", "")}`,
    );
  }
  mkdirParents(destination);

  const copied = [];
  for (const conceptId of pySorted([...selectedIds])) {
    const document = index.documents.get(conceptId);
    if (!document || document.isReserved) continue;
    const target = path.join(destination, document.relativePath);
    mkdirParents(path.dirname(target));
    try {
      fs.copyFileSync(document.path, target);
      const stat = fs.statSync(document.path);
      fs.utimesSync(target, stat.atime, stat.mtime);
    } catch (error) {
      throw pyOSError(error, document.path);
    }
    copied.push(document.relativePath);
  }

  const boundary = boundaryLinks(selectedIds, forward, index.root);
  const boundaryPayload = dict();
  boundaryPayload.composed_topic = topic;
  boundaryPayload.start_id = startId;
  boundaryPayload.source_bundle_root = index.root;
  boundaryPayload.depth = depth;
  boundaryPayload.min_trust = minTrust ?? null;
  boundaryPayload.files = copied;
  boundaryPayload.boundary_links = boundary;
  if (warnings && warnings.length > 0) boundaryPayload.warnings = warnings;
  writeTextUtf8(
    path.join(destination, "boundary.json"),
    pyJsonDumps(boundaryPayload, { indent: 2, sortKeys: true }),
  );

  const result = dict();
  result.output_dir = destination;
  for (const [key, value] of Object.entries(boundaryPayload)) result[key] = value;
  return result;
}

export function resolveTopic(index, topic) {
  const normalized = removeSuffix(pyStrip(topic), ".md");
  if (Object.hasOwn(index.metadataIndex, normalized)) return normalized;

  const lowered = pyLower(normalized);
  const matches = [];
  for (const [conceptId, record] of Object.entries(index.metadataIndex)) {
    const metadata = isDict(record.metadata) ? record.metadata : dict();
    const title = pyLower(
      pyStr(Object.hasOwn(metadata, "title") ? metadata.title : ""),
    );
    let tags = Object.hasOwn(metadata, "tags") ? metadata.tags : [];
    if (typeof tags === "string") tags = [tags];
    let tagMatch = false;
    if (Array.isArray(tags)) {
      tagMatch = tags.some(
        (tag) => Boolean(tags.length) && pyLower(pyStr(tag)) === lowered,
      );
    } else if (isDict(tags)) {
      tagMatch = Object.keys(tags).some(
        (tag) => pyLower(pyStr(tag)) === lowered,
      );
    } else {
      // Python iterates tags directly: a non-iterable tags value
      // (null, number, bool) raises TypeError here.
      throw new TypeError(
        `'${tags === null ? "NoneType" : typeof tags}' object is not iterable`,
      );
    }
    if (
      pyLower(conceptId).includes(lowered) ||
      lowered === title ||
      tagMatch
    ) {
      matches.push(conceptId);
    }
  }

  if (matches.length === 0) {
    throw new PyKeyError(`No concept matches topic: ${topic}`);
  }
  if (matches.length > 1) {
    const exact = matches.filter((item) => pyLower(item).endsWith(lowered));
    if (exact.length === 1) return exact[0];
    throw new PyValueError(
      `Topic is ambiguous: ${topic}. Matches: ${pySorted(matches).join(", ")}`,
    );
  }
  return matches[0];
}
