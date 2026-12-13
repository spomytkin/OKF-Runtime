// Shared data models for the OKF runtime.
import { dict, pyStr } from "./py.mjs";
import { nowMicros, parseInstant } from "./timestamps.mjs";

export const RESERVED_FILENAMES = new Set(["index.md", "log.md"]);

export class MarkdownFile {
  constructor(filePath, relativePath, mtime, size) {
    this.path = filePath;
    this.relativePath = relativePath;
    this.mtime = mtime; // float seconds, as Python's st_mtime
    this.size = size;
  }

  get isReserved() {
    const name = this.relativePath.slice(this.relativePath.lastIndexOf("/") + 1);
    return RESERVED_FILENAMES.has(name);
  }

  get conceptId() {
    const rel = this.relativePath.replaceAll("\\", "/");
    return rel.endsWith(".md") ? rel.slice(0, -3) : rel;
  }
}

export class TrustSignals {
  constructor({
    generated = null,
    verified = [],
    status = "stable",
    staleAfter = null,
    sources = [],
    usageWindow = null,
    verifiedCurrent = [],
    verifiedHistory = [],
    staleAfterMalformed = false,
    supersededById = null,
  } = {}) {
    this.generated = generated;
    this.verified = verified;
    this.status = status;
    this.staleAfter = staleAfter;
    this.sources = sources;
    this.usageWindow = usageWindow;
    this.verifiedCurrent = verifiedCurrent;
    this.verifiedHistory = verifiedHistory;
    this.staleAfterMalformed = staleAfterMalformed;
    this.supersededById = supersededById;
  }

  get trustTier() {
    if (this.verifiedCurrent.length === 0) return "unverified";
    if (this.verifiedCurrent.some((event) => event.by.startsWith("human:"))) {
      return "human-reviewed";
    }
    return "machine-confirmed";
  }

  get isStale() {
    if (this.staleAfterMalformed) return true;
    if (!this.staleAfter) return false;
    try {
      return nowMicros() >= parseInstant(this.staleAfter);
    } catch {
      // Unparseable stale_after is never fresh.
      return true;
    }
  }

  toDict() {
    const out = dict();
    out.generated = this.generated
      ? dict([["by", this.generated.by], ["at", this.generated.at]])
      : null;
    out.verified = this.verified.map((e) => dict([["by", e.by], ["at", e.at]]));
    out.status = this.status;
    out.stale_after = this.staleAfter;
    out.sources = this.sources.map((s) => {
      const source = dict();
      source.resource = s.resource;
      source.id = s.id;
      source.title = s.title;
      source.author = s.author;
      source.usage_count = s.usageCount;
      source.last_modified = s.lastModified;
      source.usage_window = s.usageWindow;
      return source;
    });
    out.usage_window = this.usageWindow;
    out.verified_current = this.verifiedCurrent.map((e) =>
      dict([["by", e.by], ["at", e.at]]),
    );
    out.verified_history = this.verifiedHistory.map((e) =>
      dict([["by", e.by], ["at", e.at]]),
    );
    out.stale_after_malformed = this.staleAfterMalformed;
    out.superseded_by_id = this.supersededById;
    out.trust_tier = this.trustTier;
    out.is_stale = this.isStale;
    return out;
  }
}

export class Document {
  constructor({
    path: filePath,
    relativePath,
    conceptId,
    isReserved,
    metadata,
    body,
    trust = new TrustSignals(),
    links = [],
    anchors = [],
    errors = [],
    warnings = [],
    isConcept = true,
    legacy = true,
  }) {
    this.path = filePath;
    this.relativePath = relativePath;
    this.conceptId = conceptId;
    this.isReserved = isReserved;
    this.metadata = metadata;
    this.body = body;
    this.trust = trust;
    this.links = links;
    this.anchors = anchors;
    this.errors = errors;
    this.warnings = warnings;
    this.isConcept = isConcept;
    this.legacy = legacy;
  }

  get title() {
    const value = this.metadata.title;
    return value !== null && value !== undefined ? pyStr(value) : null;
  }

  get type() {
    const value = this.metadata.type;
    return value !== null && value !== undefined ? pyStr(value) : null;
  }

  get trustTier() {
    return this.trust.trustTier;
  }

  get isStale() {
    return this.trust.isStale;
  }

  get status() {
    return this.trust.status;
  }

  get isCurrent() {
    return this.status === "stable";
  }

  toCatalogRecord() {
    const record = dict();
    record.id = this.conceptId;
    record.path = this.relativePath;
    record.reserved = this.isReserved;
    record.metadata = this.metadata;
    record.trust_tier = this.trustTier;
    record.status = this.status;
    record.is_stale = this.isStale;
    record.is_current = this.isCurrent;
    record.errors = this.errors;
    record.warnings = this.warnings;
    return record;
  }
}
