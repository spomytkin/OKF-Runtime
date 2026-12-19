// MCP wire protocol constants and era handling for the OKF Runtime
// MCP server (zero dependencies, Node >= 18; mirrored by
// okf_runtime/mcp/protocol.py).
//
// Dual-era dispatch, per the settled design (2026-12-13):
//   * Legacy era (<= 2025-11-25): stateful `initialize` handshake,
//     then requests without per-request metadata.
//   * Modern era (2026-07-28): stateless; `server/discover` plus
//     per-request `_meta` carrying protocol version / client info /
//     client capabilities. No handshake, no session.
// Era is decided per request: a request whose params._meta carries a
// protocol version is modern; `server/discover` is always modern
// (a bare discover with no _meta is answered, for leniency); anything
// else belongs to the legacy session and requires `initialize` first.
//
// This module is the seam where an official-SDK transport could later
// replace the hand-rolled stdio loop in server.mjs without touching
// the tool/resource surface in tools.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSIONS = [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
];
export const LATEST_LEGACY_PROTOCOL_VERSION =
  LEGACY_PROTOCOL_VERSIONS[LEGACY_PROTOCOL_VERSIONS.length - 1];
export const SUPPORTED_PROTOCOL_VERSIONS = [
  MODERN_PROTOCOL_VERSION,
  ...[...LEGACY_PROTOCOL_VERSIONS].reverse(),
];

// JSON-RPC 2.0 reserved codes plus the MCP-specific ones this server
// emits. Resource-not-found is era-dependent: -32002 in the legacy
// era, -32602 (invalid params) in the modern era.
export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  ResourceNotFoundLegacy: -32002,
  HeaderMismatch: -32020,
  UnsupportedProtocolVersion: -32022,
};

export class McpError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function packageVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(
      fs.readFileSync(path.join(here, "..", "..", "package.json"), "utf-8"),
    );
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch {
    // Fall through to the lockstep version below.
  }
  return "0.3.0";
}

export const SERVER_INFO = {
  name: "okf-runtime",
  title: "OKF Runtime",
  version: packageVersion(),
};

export const SERVER_CAPABILITIES = {
  tools: { listChanged: false },
  resources: { subscribe: false, listChanged: false },
  prompts: { listChanged: false },
  completions: {},
};

export const SERVER_INSTRUCTIONS =
  "Read-only access to one Open Knowledge Format (OKF) bundle. " +
  "Use okf_catalog / okf_query to find concepts, okf_show to read one, " +
  "okf_graph / okf_links / okf_backlinks to traverse, and okf_trust to " +
  "check provenance before relying on a concept: every record carries " +
  "trust_tier (unverified, machine-confirmed, or human-reviewed), " +
  "status, and is_stale -- surface the tier when you cite a concept, " +
  "and treat unverified or stale concepts with caution. Concepts are " +
  "also readable as okf://concept/<id> resources. There is no compose " +
  "tool and nothing here writes to the bundle.";

// Modern per-request _meta keys. The namespaced spellings are the
// modern spec's; the bare spellings are tolerated for hosts that send
// them, since era detection only needs the protocol version.
const META_KEYS = {
  protocolVersion: [
    "io.modelcontextprotocol/protocolVersion",
    "protocolVersion",
  ],
  clientInfo: ["io.modelcontextprotocol/clientInfo", "clientInfo"],
  clientCapabilities: [
    "io.modelcontextprotocol/clientCapabilities",
    "clientCapabilities",
  ],
};

function metaValue(meta, keys) {
  for (const key of keys) {
    if (Object.hasOwn(meta, key)) return meta[key];
  }
  return undefined;
}

/**
 * Classify one request's era from its params.
 * Returns { era: "legacy" } or { era: "modern", protocolVersion,
 * clientInfo, clientCapabilities }.
 * Throws McpError for a modern request with a missing/unsupported
 * protocol version. Missing clientCapabilities is tolerated
 * (leniency); everything else is strict.
 */
export function classifyEra(method, params) {
  const meta =
    params && typeof params === "object" && !Array.isArray(params)
      ? params._meta
      : undefined;
  const hasMeta = meta && typeof meta === "object" && !Array.isArray(meta);
  const version = hasMeta
    ? metaValue(meta, META_KEYS.protocolVersion)
    : undefined;

  if (method === "server/discover" && version === undefined) {
    // Bare discover: answered as a modern request (leniency), so a
    // host can probe era support before committing to _meta.
    return { era: "modern", protocolVersion: MODERN_PROTOCOL_VERSION };
  }
  if (version === undefined) {
    if (hasMeta && metaValue(meta, META_KEYS.clientInfo) !== undefined) {
      // Modern-shaped _meta without a version: strict, do not guess.
      throw new McpError(
        ErrorCode.InvalidParams,
        "Missing protocol version in params._meta " +
          "(io.modelcontextprotocol/protocolVersion)",
      );
    }
    return { era: "legacy" };
  }
  if (version !== MODERN_PROTOCOL_VERSION) {
    throw new McpError(
      ErrorCode.UnsupportedProtocolVersion,
      `Unsupported protocol version: ${JSON.stringify(version)}`,
      { supported: SUPPORTED_PROTOCOL_VERSIONS, requested: version },
    );
  }
  return {
    era: "modern",
    protocolVersion: version,
    clientInfo: metaValue(meta, META_KEYS.clientInfo),
    // Tolerated when absent (leniency); this server never calls back
    // into the client, so capabilities change nothing.
    clientCapabilities: metaValue(meta, META_KEYS.clientCapabilities),
  };
}

/** Legacy initialize result (protocol version already negotiated). */
export function initializeResult(protocolVersion) {
  return {
    protocolVersion,
    capabilities: SERVER_CAPABILITIES,
    serverInfo: SERVER_INFO,
    instructions: SERVER_INSTRUCTIONS,
  };
}

/**
 * Negotiate a legacy initialize protocolVersion: echo a supported
 * legacy version; otherwise answer the latest legacy version and let
 * the client decide whether to disconnect (legacy spec behavior).
 * The modern version is not negotiated here -- modern clients use
 * server/discover, so an initialize asking for it gets the latest
 * legacy version back.
 */
export function negotiateLegacyVersion(requested) {
  return LEGACY_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : LATEST_LEGACY_PROTOCOL_VERSION;
}

/** Modern server/discover result. */
export function discoverResult() {
  return {
    supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
    // Alias spelling tolerated by some hosts; supportedVersions is
    // the canonical field.
    protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    capabilities: SERVER_CAPABILITIES,
    serverInfo: SERVER_INFO,
    instructions: SERVER_INSTRUCTIONS,
  };
}

/** _meta stamped onto modern-era results (server identity). */
export function modernResultMeta() {
  return { "io.modelcontextprotocol/serverInfo": SERVER_INFO };
}

export function resourceNotFoundCode(era) {
  return era === "modern"
    ? ErrorCode.InvalidParams
    : ErrorCode.ResourceNotFoundLegacy;
}
