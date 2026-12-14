// Markdown and frontmatter parsing into documents.
import { readTextUtf8 } from "./fsutil.mjs";
import { Document, TrustSignals } from "./models.mjs";
import { resolvePath, urlparse, unquote } from "./paths.mjs";
import {
  dict,
  isDict,
  pyCasefold,
  pyEq,
  pySplitWhitespace,
  pyStr,
  pyStrip,
  pyTruthy,
  removeSuffix,
} from "./py.mjs";
import { isLegacy } from "./spec.mjs";
import { parseInstant } from "./timestamps.mjs";
import { splitFrontmatter } from "./yaml.mjs";

const LINK_RE = /(?<!!)\[([^\]]+)\]\(((?:<[^>]*>|[^)])+)\)/g;
const REFERENCE_DEF_RE = /^\s*\[([^\]]+)\]:\s*(<[^>]*>|\S+).*$/gm;
const REFERENCE_LINK_RE = /(?<!!)\[([^\]]+)\](?:\[([^\]]*)\])?/g;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/gm;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function parseDocument(file, root, legacy = true) {
  const text = readTextUtf8(file.path);
  const split = splitFrontmatter(text, file.isReserved);
  const metadata = split.metadata;
  const body = split.body;
  const warnings = split.errors
    .filter((e) => e.startsWith("warning: "))
    .map((e) => e.slice("warning: ".length));
  let errors = split.errors.filter((e) => !e.startsWith("warning: "));
  const links = extractLinks(body, file.relativePath);
  const anchors = extractAnchors(body);
  // str(metadata.get("type", "")): a present null becomes "None" (truthy).
  const hasType =
    isDict(metadata) && Object.hasOwn(metadata, "type")
      ? pyStrip(pyStr(metadata.type)).length > 0
      : false;
  const isConcept = !file.isReserved && (legacy || hasType);
  if (!hasType && !file.isReserved && legacy) {
    errors.push("Missing required non-empty frontmatter field: type");
  }
  if (!legacy && !file.isReserved) {
    errors = errors.filter((e) => e !== "Missing YAML frontmatter block");
  }
  return new Document({
    path: file.path,
    relativePath: file.relativePath,
    conceptId: file.conceptId,
    isReserved: file.isReserved,
    metadata,
    body,
    trust: extractTrustSignals(metadata, legacy, warnings),
    links,
    anchors,
    errors,
    warnings,
    isConcept,
    legacy,
  });
}

export function parseDocuments(files, root) {
  const rootIndex = files.find((item) => item.relativePath === "index.md");
  let version = null;
  if (rootIndex) {
    const split = splitFrontmatter(readTextUtf8(rootIndex.path), true);
    version = isDict(split.metadata) ? (split.metadata.okf_version ?? null) : null;
  }
  const legacy = isLegacy(version !== null ? pyStr(version) : null);
  const documents = new Map();
  for (const item of files) {
    documents.set(item.conceptId, parseDocument(item, root, legacy));
  }
  for (const document of documents.values()) {
    document.trust.supersededById = resolveSupersededById(documents, document);
  }
  return documents;
}

export function resolveSupersededById(documents, document) {
  const value = isDict(document.metadata)
    ? document.metadata.superseded_by
    : undefined;
  if (typeof value !== "string" || !value) return null;
  const [resolved] = resolvePath(document.relativePath, value);
  let targetId = conceptIdForPath(documents, resolved);
  if (targetId === null && document.legacy && !value.startsWith("/")) {
    const [fallback] = resolvePath("index.md", value);
    targetId = conceptIdForPath(documents, fallback);
  }
  return targetId;
}

function conceptIdForPath(documents, resolved) {
  if (resolved === null) return null;
  const targetId = removeSuffix(resolved, ".md");
  const target = documents.get(targetId);
  return target && target.isConcept ? targetId : null;
}

export function extractTrustSignals(metadata, legacy = true, warnings = []) {
  const meta = isDict(metadata) ? metadata : dict();
  const event = (value) => {
    if (!isDict(value) || !pyTruthy(value.by)) return null;
    const at = value.at;
    return {
      by: pyStr(value.by),
      at: at !== null && at !== undefined ? pyStr(at) : null,
    };
  };

  const generatedRaw = meta.generated ?? null;
  let generated = event(generatedRaw);
  if (generated === null && generatedRaw !== null) {
    warnings.push("generated entry missing by");
  }
  if (generated === null && legacy && meta.timestamp !== null && meta.timestamp !== undefined) {
    generated = { by: "process:legacy", at: pyStr(meta.timestamp) };
  }

  let verifiedRaw = meta.verified ?? [];
  if (isDict(verifiedRaw)) verifiedRaw = [verifiedRaw];
  const verified = [];
  if (Array.isArray(verifiedRaw)) {
    for (const value of verifiedRaw) {
      const item = event(value);
      if (item === null) {
        warnings.push("verified entry missing by");
        continue;
      }
      verified.push(item);
    }
  }

  const verifiedCurrent = [];
  const verifiedHistory = [];
  let generatedAt = null;
  if (generated && generated.at) {
    try {
      generatedAt = parseInstant(generated.at);
    } catch {
      warnings.push("malformed generated.at");
    }
  }
  for (const item of verified) {
    if (!item.at) {
      warnings.push("verified entry missing at");
      continue;
    }
    let eventAt;
    try {
      eventAt = parseInstant(item.at);
    } catch {
      warnings.push("malformed verified.at");
      continue;
    }
    if (generatedAt === null || eventAt >= generatedAt) {
      verifiedCurrent.push(item);
    } else {
      verifiedHistory.push(item);
    }
  }

  const staleAfter = optionalString(meta.stale_after);
  let staleMalformed = false;
  if (staleAfter) {
    try {
      parseInstant(staleAfter);
    } catch {
      staleMalformed = true;
      warnings.push("malformed stale_after");
    }
  }

  const windowValue = meta.usage_window;
  const usageWindow = isDict(windowValue)
    ? dict(Object.entries(windowValue).map(([k, v]) => [pyStr(k), pyStr(v)]))
    : null;

  const sources = [];
  let sourcesRaw = meta.sources ?? [];
  if (isDict(sourcesRaw)) sourcesRaw = [sourcesRaw];
  if (Array.isArray(sourcesRaw)) {
    for (const value of sourcesRaw) {
      if (!isDict(value) || !pyTruthy(value.resource)) {
        warnings.push("sources entry missing resource");
        continue;
      }
      const sourceWindow = value.usage_window;
      sources.push({
        resource: pyStr(value.resource),
        id: optionalString(value.id),
        title: optionalString(value.title),
        author: optionalString(value.author),
        usageCount:
          typeof value.usage_count === "bigint" ||
          typeof value.usage_count === "boolean" ||
          (typeof value.usage_count === "number" &&
            Number.isInteger(value.usage_count))
            ? value.usage_count
            : null,
        lastModified: optionalString(value.last_modified),
        usageWindow: isDict(sourceWindow)
          ? dict(Object.entries(sourceWindow).map(([k, v]) => [pyStr(k), pyStr(v)]))
          : null,
      });
    }
  }

  const statusRaw = meta.status;
  const status =
    statusRaw === null || statusRaw === undefined ||
    pyEq(statusRaw, "") || pyEq(statusRaw, [])
      ? "stable"
      : pyStr(statusRaw);

  return new TrustSignals({
    generated,
    verified,
    status,
    staleAfter,
    sources,
    usageWindow,
    verifiedCurrent,
    verifiedHistory,
    staleAfterMalformed: staleMalformed,
  });
}

function optionalString(value) {
  if (value === null || value === undefined || pyEq(value, "") || pyEq(value, [])) {
    return null;
  }
  return pyStr(value);
}

export function extractLinks(body, sourceRelativePath) {
  const links = [];
  const definitions = new Map();
  for (const match of body.matchAll(REFERENCE_DEF_RE)) {
    definitions.set(pyCasefold(match[1]), match[2]);
  }

  const appendLink = (text, rawTargetInput) => {
    const rawTarget = pyStrip(rawTargetInput);
    let targetWithoutTitle;
    if (rawTarget.startsWith("<")) {
      const end = rawTarget.indexOf(">");
      targetWithoutTitle =
        end !== -1 ? rawTarget.slice(1, end) : pySplitWhitespace(rawTarget, 1)[0];
    } else {
      targetWithoutTitle = pySplitWhitespace(rawTarget, 1)[0];
    }
    if (targetWithoutTitle === undefined) {
      // Python raises IndexError for a whitespace-only link target.
      throw new Error("list index out of range");
    }
    const [target, anchor] = splitAnchor(targetWithoutTitle);
    const external = isExternalLink(target);
    const resolved = external
      ? null
      : resolveInternalLink(target, sourceRelativePath);
    links.push({
      text,
      target,
      rawTarget,
      anchor,
      isExternal: external,
      resolvedPath: resolved,
    });
  };

  for (const match of body.matchAll(LINK_RE)) {
    appendLink(match[1], pyStrip(match[2]));
  }
  for (const match of body.matchAll(REFERENCE_LINK_RE)) {
    const following = body[match.index + match[0].length] ?? "";
    if (following === "(" || following === ":") continue;
    if (
      match[2] === undefined &&
      /!\[[^\]]*\]\n?$/.test(body.slice(0, match.index))
    ) {
      continue;
    }
    const label = pyCasefold(match[2] || match[1]);
    if (definitions.has(label)) {
      appendLink(match[1], definitions.get(label));
    }
  }
  return links;
}

export function splitAnchor(target) {
  const index = target.indexOf("#");
  if (index === -1) return [target, null];
  const anchor = target.slice(index + 1);
  return [target.slice(0, index), anchor || null];
}

export function isExternalLink(target) {
  if (target.startsWith("#")) return false;
  return SCHEME_RE.test(target) || target.startsWith("mailto:");
}

export function resolveInternalLink(target, sourceRelativePath) {
  if (!target || target.startsWith("#")) return sourceRelativePath;
  if (!urlparse(unquote(target)).path) return sourceRelativePath;
  const [resolved] = resolvePath(sourceRelativePath, target);
  return resolved;
}

export function extractAnchors(body) {
  const anchors = [];
  for (const match of body.matchAll(HEADING_RE)) {
    anchors.push(slugifyHeading(match[2]));
  }
  return anchors;
}

export function slugifyHeading(text) {
  let value = pyStrip(text.replace(/`([^`]*)`/g, "$1")).toLowerCase();
  value = value.replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, "");
  value = value.replace(/\s+/g, "-");
  return value.replace(/^-+|-+$/g, "");
}

