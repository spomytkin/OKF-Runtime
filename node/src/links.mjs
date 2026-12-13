// Link index and link linting helpers.
import { joinPathString } from "./paths.mjs";
import { dict, pyCompare, pySorted } from "./py.mjs";

export function buildForwardLinks(documents) {
  const forward = dict();
  for (const conceptId of pySorted([...documents.keys()])) {
    const document = documents.get(conceptId);
    if (!document.isConcept) continue;
    forward[conceptId] = document.links.map((link) => {
      const record = dict();
      record.text = link.text;
      record.target = link.target;
      record.raw_target = link.rawTarget;
      record.anchor = link.anchor;
      record.external = link.isExternal;
      record.resolved_path = link.resolvedPath;
      if (document.legacy) {
        record.resolved_id = pathToConceptId(link.resolvedPath);
      } else {
        const candidate = pathToConceptId(link.resolvedPath);
        record.resolved_id =
          link.resolvedPath &&
          candidate !== null &&
          documents.has(candidate) &&
          documents.get(candidate).isConcept
            ? candidate
            : null;
      }
      record.via = "body";
      return record;
    });
  }
  return forward;
}

export function buildReverseLinks(forwardLinks) {
  const reverse = new Map();
  for (const [sourceId, links] of Object.entries(forwardLinks)) {
    for (const link of links) {
      const targetId = link.resolved_id;
      if (!targetId) continue;
      if (!reverse.has(targetId)) reverse.set(targetId, []);
      const record = dict();
      record.source_id = sourceId;
      record.source_text = link.text;
      record.raw_target = link.raw_target;
      record.anchor = link.anchor;
      record.via = link.via ?? "body";
      reverse.get(targetId).push(record);
    }
  }
  const out = dict();
  for (const key of pySorted([...reverse.keys()])) {
    // Stable sort by source_id only, as in Python.
    out[key] = [...reverse.get(key)].sort((a, b) =>
      pyCompare(String(a.source_id), String(b.source_id)),
    );
  }
  return out;
}

export function pathToConceptId(pathValue) {
  if (pathValue === null || pathValue === undefined) return null;
  const normalized = pathValue.replaceAll("\\", "/");
  if (normalized.endsWith(".md")) return normalized.slice(0, -3);
  return normalized.replace(/\/+$/, "");
}

export function lintLinks(documents, forwardLinks, reverseLinks) {
  const issues = [];
  const validPaths = new Set(
    [...documents.values()].filter((d) => d.isConcept).map((d) => d.relativePath),
  );
  const legacy = [...documents.values()].every((d) => d.legacy);

  for (const [conceptId, document] of documents) {
    for (const error of document.errors) {
      const issue = dict();
      issue.level = "error";
      issue.type = "parse";
      issue.id = conceptId;
      issue.message = error;
      issues.push(issue);
    }
    if (!document.isConcept && !document.isReserved) {
      const issue = dict();
      issue.level = "warning";
      issue.type = "non_concept";
      issue.id = conceptId;
      issues.push(issue);
    }
    if (!legacy) {
      if (
        document.isReserved &&
        document.metadata &&
        Object.keys(document.metadata).length > 0 &&
        document.relativePath !== "index.md"
      ) {
        const issue = dict();
        issue.level = "warning";
        issue.type = "reserved_frontmatter";
        issue.id = conceptId;
        issues.push(issue);
      }
      for (const warning of document.warnings) {
        const issue = dict();
        issue.level = "warning";
        issue.type = "parse_warning";
        issue.id = conceptId;
        issue.message = warning;
        issues.push(issue);
      }
    }
  }

  for (const [sourceId, items] of Object.entries(forwardLinks)) {
    for (const link of items) {
      if (link.external) continue;
      const resolvedPath = link.resolved_path;
      if (resolvedPath === null || resolvedPath === undefined) {
        issues.push(brokenLink(sourceId, link.raw_target));
        continue;
      }
      if (!validPaths.has(resolvedPath)) {
        if (!resolvedPath.endsWith(".md")) continue;
        if (documents.has(pathToConceptId(resolvedPath))) continue;
        issues.push(brokenLink(sourceId, link.raw_target));
        continue;
      }
      const anchor = link.anchor;
      if (anchor) {
        const targetDoc = documents.get(pathToConceptId(resolvedPath) || "");
        if (!targetDoc.anchors.includes(anchor)) {
          const issue = dict();
          issue.level = "warning";
          issue.type = "broken_anchor";
          issue.id = sourceId;
          issue.target = link.raw_target;
          issue.anchor = anchor;
          issues.push(issue);
        }
      }
    }
  }

  for (const [conceptId, document] of documents) {
    if (!document.isConcept) continue;
    const forward = forwardLinks[conceptId];
    const reverse = reverseLinks[conceptId];
    if ((!forward || forward.length === 0) && (!reverse || reverse.length === 0)) {
      const issue = dict();
      issue.level = "info";
      issue.type = "orphan";
      issue.id = conceptId;
      issues.push(issue);
    }
  }

  return pySorted(issues, (item) => [item.level, item.type, item.id]);
}

function brokenLink(sourceId, target) {
  const issue = dict();
  issue.level = "warning";
  issue.type = "broken_link";
  issue.id = sourceId;
  issue.target = target;
  return issue;
}

export function boundaryLinks(selectedIds, forwardLinks, root) {
  const boundary = [];
  for (const sourceId of pySorted([...selectedIds])) {
    for (const link of forwardLinks[sourceId] ?? []) {
      const targetId = link.resolved_id;
      const resolvedPath = link.resolved_path;
      if (
        !targetId ||
        !resolvedPath ||
        selectedIds.has(targetId) ||
        link.external
      ) {
        continue;
      }
      const record = dict();
      record.from = `${sourceId}.md`;
      record.missing_target = String(link.raw_target);
      record.absolute_source = joinPathString(root, resolvedPath);
      boundary.push(record);
    }
  }
  return boundary;
}
