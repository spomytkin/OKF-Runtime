// MCP tool + resource surface for OKF Runtime: 13 read-only tools
// (okf_-prefixed) mapping the CLI read commands, plus concept
// resources. `compose` is deliberately excluded in v1 -- it writes a
// sub-bundle to disk, and this server's guarantee is read-only: no
// tool or resource modifies the bundle (the derived-index cache lives
// in a per-session temp dir unless --cache-dir is given; see
// server.mjs). Prompts are omitted in v1.
//
// Result shaping, per the settled design:
//   * structuredContent is always an object; array results are
//     wrapped as { results: [...] }. No outputSchema is advertised.
//   * The text content is pyJsonDumps(..., indent 2, sortKeys) of the
//     unwrapped value -- byte-identical to the CLI's JSON output for
//     the equivalent command.
//   * CLI errors (unknown concept, invalid filter, ...) are isError
//     tool results carrying the CLI's stderr message (KeyError-style
//     quoting included), not protocol errors, so the model can
//     self-correct. Unknown tool names are protocol errors (-32602).
//   * Trust tiers ride along in every record (trust_tier / status /
//     is_stale) and in resource _meta; nothing strips them.
import fs from "node:fs";
import path from "node:path";
import * as api from "../api.mjs";
import {
  PyFileNotFoundError,
  PyFloat,
  PyKeyError,
  PyNotADirectoryError,
  PyValueError,
  isDict,
  pyJsonDumps,
  pyRepr,
} from "../py.mjs";
import { ErrorCode, McpError, resourceNotFoundCode } from "./protocol.mjs";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const CONCEPT_ID = {
  type: "string",
  description:
    "Concept id: bundle-relative path without the .md suffix " +
    "(a trailing .md is tolerated), e.g. concepts/example.",
};

function schema(properties = {}, required = []) {
  const out = { type: "object", properties, additionalProperties: false };
  if (required.length > 0) out.required = required;
  return out;
}

// Argument validation helpers. Failures are tool errors (isError),
// phrased so the calling model can fix the call.
class ToolArgumentError extends Error {}

function checkArgs(tool, args, allowed) {
  if (args === undefined || args === null) return {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new ToolArgumentError(`${tool}: arguments must be an object`);
  }
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new ToolArgumentError(
        `${tool}: unknown argument ${JSON.stringify(key)} ` +
          `(allowed: ${allowed.join(", ") || "none"})`,
      );
    }
  }
  return args;
}

function stringArg(tool, args, name, { required = false } = {}) {
  const value = args[name];
  if (value === undefined || value === null) {
    if (required) {
      throw new ToolArgumentError(`${tool}: ${name} is required (string)`);
    }
    return null;
  }
  if (typeof value !== "string") {
    throw new ToolArgumentError(`${tool}: ${name} must be a string`);
  }
  return value;
}

function boolArg(tool, args, name, fallback = false) {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") {
    throw new ToolArgumentError(`${tool}: ${name} must be a boolean`);
  }
  return value;
}

function intArg(tool, args, name, fallback) {
  const value = args[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ToolArgumentError(`${tool}: ${name} must be an integer`);
  }
  return value;
}

// Each tool: definition (as advertised by tools/list) + run(ctx, args)
// returning the raw CLI-equivalent value. ctx is { root, cacheDir }.
const TOOLS = [
  {
    name: "okf_discover",
    title: "Discover OKF bundles",
    description:
      "List candidate OKF bundle roots at and immediately below the " +
      "served root, with markdown file counts. Confirm the actual " +
      "bundle root before trusting other results.",
    inputSchema: schema(),
    run: (ctx, args) => {
      checkArgs("okf_discover", args, []);
      return api.discover(ctx.root);
    },
  },
  {
    name: "okf_catalog",
    title: "Catalog concepts",
    description:
      "List every concept in the bundle with metadata, trust_tier, " +
      "status, and is_stale. short=true returns only id/path/type/" +
      "title; verbose=true adds links and backlinks (short wins if " +
      "both, matching the CLI).",
    inputSchema: schema({
      short: { type: "boolean", description: "Only id, path, type, title." },
      verbose: {
        type: "boolean",
        description: "Include links and backlinks per concept.",
      },
    }),
    run: (ctx, args) => {
      args = checkArgs("okf_catalog", args, ["short", "verbose"]);
      const records = api.catalog(ctx.root, {
        includeLinks: boolArg("okf_catalog", args, "verbose"),
        cacheDir: ctx.cacheDir,
      });
      return boolArg("okf_catalog", args, "short")
        ? api.shortCatalog(records)
        : records;
    },
  },
  {
    name: "okf_query",
    title: "Query concepts by metadata",
    description:
      "Filter concepts by frontmatter metadata, e.g. " +
      '{"type": "Metric", "tags": "posts"}. Keys may be dotted paths ' +
      "or selector paths like relations[kind=depends_on].target. " +
      "Unknown keys/values match nothing (empty result, not an " +
      "error). No filters returns every concept. Records carry " +
      "trust_tier/status/is_stale.",
    inputSchema: schema({
      filters: {
        type: "object",
        description: "Metadata filters as key -> string value.",
        additionalProperties: { type: "string" },
      },
    }),
    run: (ctx, args) => {
      args = checkArgs("okf_query", args, ["filters"]);
      const filters = args.filters ?? {};
      if (
        typeof filters !== "object" ||
        filters === null ||
        Array.isArray(filters)
      ) {
        throw new ToolArgumentError(
          "okf_query: filters must be an object of string values",
        );
      }
      for (const [key, value] of Object.entries(filters)) {
        if (typeof value !== "string") {
          throw new ToolArgumentError(
            `okf_query: filter ${JSON.stringify(key)} must be a string`,
          );
        }
      }
      return api.query(ctx.root, filters, { cacheDir: ctx.cacheDir });
    },
  },
  {
    name: "okf_show",
    title: "Show one concept",
    description:
      "Full record for one concept: metadata, trust_tier, status, " +
      "is_stale, errors/warnings. include_body=true adds the " +
      "markdown body. Unknown concept is an error.",
    inputSchema: schema(
      {
        concept_id: CONCEPT_ID,
        include_body: {
          type: "boolean",
          description: "Include the markdown body.",
        },
      },
      ["concept_id"],
    ),
    run: (ctx, args) => {
      args = checkArgs("okf_show", args, ["concept_id", "include_body"]);
      return api.show(
        ctx.root,
        stringArg("okf_show", args, "concept_id", { required: true }),
        {
          includeBody: boolArg("okf_show", args, "include_body"),
          cacheDir: ctx.cacheDir,
        },
      );
    },
  },
  {
    name: "okf_links",
    title: "Outgoing links",
    description:
      "Outgoing links for one concept, or the whole forward-link " +
      "index when concept_id is omitted. Unknown concept returns " +
      "an empty list (CLI behavior), not an error.",
    inputSchema: schema({ concept_id: CONCEPT_ID }),
    run: (ctx, args) => {
      args = checkArgs("okf_links", args, ["concept_id"]);
      return api.links(ctx.root, stringArg("okf_links", args, "concept_id"), {
        cacheDir: ctx.cacheDir,
      });
    },
  },
  {
    name: "okf_backlinks",
    title: "Incoming links",
    description:
      "Incoming links for one concept, or the whole reverse-link " +
      "index when concept_id is omitted. Unknown concept returns " +
      "an empty list (CLI behavior), not an error.",
    inputSchema: schema({ concept_id: CONCEPT_ID }),
    run: (ctx, args) => {
      args = checkArgs("okf_backlinks", args, ["concept_id"]);
      return api.backlinks(
        ctx.root,
        stringArg("okf_backlinks", args, "concept_id"),
        { cacheDir: ctx.cacheDir },
      );
    },
  },
  {
    name: "okf_graph",
    title: "Concept neighborhood graph",
    description:
      "Deterministic neighborhood around a concept: sorted nodes, " +
      "traversal-ordered edges. depth defaults to 1. " +
      "resolve_resources adds edges from metadata resource values; " +
      "via restricts traversal to edges from those source key " +
      "paths; path_edges toggles path-field edges (default: on for " +
      "v0.3 bundles, off for legacy). Unknown concept is an error.",
    inputSchema: schema(
      {
        concept_id: CONCEPT_ID,
        depth: { type: "integer", description: "Traversal depth (>= 0)." },
        resolve_resources: { type: "boolean" },
        via: {
          type: "array",
          items: { type: "string" },
          description: "Only traverse edges with these source key paths.",
        },
        path_edges: {
          type: "boolean",
          description: "Path-field edges on/off (omit for bundle default).",
        },
      },
      ["concept_id"],
    ),
    run: (ctx, args) => {
      args = checkArgs("okf_graph", args, [
        "concept_id",
        "depth",
        "resolve_resources",
        "via",
        "path_edges",
      ]);
      let via = null;
      if (args.via !== undefined && args.via !== null) {
        if (
          !Array.isArray(args.via) ||
          args.via.some((item) => typeof item !== "string")
        ) {
          throw new ToolArgumentError(
            "okf_graph: via must be an array of strings",
          );
        }
        via = args.via.length > 0 ? args.via : null;
      }
      return api.graph(
        ctx.root,
        stringArg("okf_graph", args, "concept_id", { required: true }),
        {
          depth: intArg("okf_graph", args, "depth", 1),
          resolveResources: boolArg("okf_graph", args, "resolve_resources"),
          cacheDir: ctx.cacheDir,
          via,
          pathEdges:
            args.path_edges === undefined || args.path_edges === null
              ? null
              : boolArg("okf_graph", args, "path_edges"),
        },
      );
    },
  },
  {
    name: "okf_trust",
    title: "Trust signals",
    description:
      "Without concept_id: bundle trust summary (tier counts, " +
      "status counts, stale count). With concept_id: that concept's " +
      "generated/verified provenance, trust_tier " +
      "(unverified/machine-confirmed/human-reviewed), status, and " +
      "staleness. Check this before relying on a concept.",
    inputSchema: schema({ concept_id: CONCEPT_ID }),
    run: (ctx, args) => {
      args = checkArgs("okf_trust", args, ["concept_id"]);
      return api.trust(ctx.root, stringArg("okf_trust", args, "concept_id"), {
        cacheDir: ctx.cacheDir,
      });
    },
  },
  {
    name: "okf_lint_links",
    title: "Lint links",
    description:
      "Link problems across the bundle (broken, external, " +
      "case-mismatched, reserved-file and parse warnings).",
    inputSchema: schema(),
    run: (ctx, args) => {
      checkArgs("okf_lint_links", args, []);
      return api.lintLinks(ctx.root, { cacheDir: ctx.cacheDir });
    },
  },
  {
    name: "okf_verify_sources",
    title: "Verify cited sources",
    description:
      "Check sources cited in frontmatter: existence and x-sha256 " +
      "digests. Returns checked/missing/mismatched counts and the " +
      "problem list.",
    inputSchema: schema(),
    run: (ctx, args) => {
      checkArgs("okf_verify_sources", args, []);
      return api.verifySources(ctx.root, { cacheDir: ctx.cacheDir });
    },
  },
  {
    name: "okf_bundle_info",
    title: "Bundle info",
    description:
      "Bundle-level metadata from the root index.md (okf_version, " +
      "title, license, ...).",
    inputSchema: schema(),
    run: (ctx, args) => {
      checkArgs("okf_bundle_info", args, []);
      return api.bundleInfo(ctx.root, { cacheDir: ctx.cacheDir });
    },
  },
  {
    name: "okf_conformance",
    title: "Conformance check",
    description:
      "OKF conformance verdict for the bundle: conformant flag plus " +
      "per-concept errors and warnings.",
    inputSchema: schema(),
    run: (ctx, args) => {
      checkArgs("okf_conformance", args, []);
      return api.conformance(ctx.root, { cacheDir: ctx.cacheDir });
    },
  },
  {
    name: "okf_computations",
    title: "Attested computations",
    description:
      "Attested Computation concepts with runtime, parameters, " +
      "computation source, and attestation verdict.",
    inputSchema: schema(),
    run: (ctx, args) => {
      checkArgs("okf_computations", args, []);
      return api.computations(ctx.root, { cacheDir: ctx.cacheDir });
    },
  },
];

export const TOOL_NAMES = TOOLS.map((tool) => tool.name);

export function listTools() {
  return TOOLS.map(({ name, title, description, inputSchema }) => ({
    name,
    title,
    description,
    inputSchema,
    annotations: { ...READ_ONLY_ANNOTATIONS },
  }));
}

/** Convert internal values (BigInt / PyFloat / null-proto dicts) to
 * plain JSON values for structuredContent. Unsafe BigInts and
 * non-finite floats become strings so the result stays valid JSON;
 * the text content preserves the exact CLI bytes either way. */
export function toStructured(value) {
  if (value instanceof PyFloat) {
    return Number.isFinite(value.value) ? value.value : String(value.value);
  }
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (Array.isArray(value)) return value.map(toStructured);
  if (isDict(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(out, key, {
        value: toStructured(item),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function toolResult(value) {
  const structured = Array.isArray(value)
    ? { results: toStructured(value) }
    : toStructured(value);
  return {
    content: [
      {
        type: "text",
        // Byte-identical to the CLI's JSON output for this command.
        text: pyJsonDumps(value, { indent: 2, sortKeys: true }),
      },
    ],
    structuredContent: structured,
    isError: false,
  };
}

function toolError(message) {
  return {
    content: [{ type: "text", text: message }],
    structuredContent: { error: message },
    isError: true,
  };
}

/** The CLI's stderr message for a handled error (KeyError quoting). */
export function cliErrorMessage(error) {
  return error instanceof PyKeyError ? pyRepr(error.message) : error.message;
}

function isHandledError(error) {
  return (
    error instanceof PyFileNotFoundError ||
    error instanceof PyKeyError ||
    error instanceof PyNotADirectoryError ||
    error instanceof PyValueError
  );
}

/**
 * Execute one tools/call. Returns a CallToolResult; throws McpError
 * only for an unknown tool name (protocol error). Argument and CLI
 * errors come back as isError results. Unexpected errors are logged
 * via ctx.log and returned as isError results with their message --
 * a tool failure must never kill the server.
 */
export function callTool(ctx, name, args) {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Unknown tool: ${JSON.stringify(name)} ` +
        `(available: ${TOOL_NAMES.join(", ")})`,
    );
  }
  try {
    return toolResult(tool.run(ctx, args));
  } catch (error) {
    if (error instanceof ToolArgumentError) return toolError(error.message);
    if (isHandledError(error)) return toolError(cliErrorMessage(error));
    ctx.log?.(`okf mcp: ${name} failed: ${error?.stack ?? error}`);
    return toolError(`Internal error in ${name}: ${error?.message ?? error}`);
  }
}

// ---------------------------------------------------------------------
// Resources: one per concept, okf://concept/<encoded-id>, where each
// id segment is percent-encoded (slashes stay readable). Listing is
// cursor-paginated (page size 100, cursor = last id served).
// ---------------------------------------------------------------------

export const RESOURCE_PAGE_SIZE = 100;
const RESOURCE_PREFIX = "okf://concept/";

export function conceptUri(conceptId) {
  return (
    RESOURCE_PREFIX +
    conceptId.split("/").map(encodeURIComponent).join("/")
  );
}

export function parseConceptUri(uri) {
  if (typeof uri !== "string" || !uri.startsWith(RESOURCE_PREFIX)) {
    return null;
  }
  const rest = uri.slice(RESOURCE_PREFIX.length);
  if (!rest) return null;
  try {
    return rest.split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
}

function encodeCursor(afterId) {
  return Buffer.from(JSON.stringify({ after: afterId }), "utf-8").toString(
    "base64url",
  );
}

function decodeCursor(cursor) {
  try {
    const parsed = JSON.parse(
      Buffer.from(String(cursor), "base64url").toString("utf-8"),
    );
    if (parsed && typeof parsed.after === "string") return parsed.after;
  } catch {
    // Fall through to the invalid-cursor error.
  }
  throw new McpError(
    ErrorCode.InvalidParams,
    `Invalid cursor: ${JSON.stringify(cursor)}`,
  );
}

function resourceEntry(record) {
  const metadata = isDict(record.metadata) ? record.metadata : {};
  const title =
    typeof metadata.title === "string" && metadata.title
      ? metadata.title
      : record.id;
  const entry = {
    uri: conceptUri(record.id),
    name: record.id,
    title,
    mimeType: "text/markdown",
  };
  if (typeof metadata.description === "string" && metadata.description) {
    entry.description = metadata.description;
  }
  return entry;
}

export function listResources(ctx, cursor) {
  const after =
    cursor === undefined || cursor === null ? null : decodeCursor(cursor);
  // catalog() is sorted by id; page strictly after the cursor id so
  // pages stay stable if the bundle gains concepts mid-listing.
  const records = api.catalog(ctx.root, { cacheDir: ctx.cacheDir });
  const remaining =
    after === null ? records : records.filter((r) => r.id > after);
  const page = remaining.slice(0, RESOURCE_PAGE_SIZE);
  const result = { resources: page.map(resourceEntry) };
  if (remaining.length > RESOURCE_PAGE_SIZE) {
    result.nextCursor = encodeCursor(page[page.length - 1].id);
  }
  return result;
}

export function listResourceTemplates() {
  return [
    {
      uriTemplate: "okf://concept/{+conceptId}",
      name: "OKF concept",
      title: "OKF concept",
      description:
        "One concept document (raw markdown, frontmatter included) " +
        "by concept id, each id segment percent-encoded.",
      mimeType: "text/markdown",
    },
  ];
}

export function readResource(ctx, uri, era) {
  const conceptId = parseConceptUri(uri);
  let record = null;
  if (conceptId !== null) {
    try {
      record = api.show(ctx.root, conceptId, { cacheDir: ctx.cacheDir });
    } catch (error) {
      if (!isHandledError(error)) throw error;
      record = null;
    }
  }
  if (!record) {
    throw new McpError(
      resourceNotFoundCode(era),
      `Resource not found: ${uri}`,
      { uri },
    );
  }
  // Serve the raw file (frontmatter + body), not a re-rendering.
  const filePath = path.join(ctx.root, ...String(record.path).split("/"));
  let text;
  try {
    text = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    ctx.log?.(`okf mcp: cannot read ${filePath}: ${error?.message ?? error}`);
    throw new McpError(
      resourceNotFoundCode(era),
      `Resource not found: ${uri}`,
      { uri },
    );
  }
  return {
    contents: [
      {
        uri,
        mimeType: "text/markdown",
        text,
        _meta: {
          "okf/conceptId": record.id,
          "okf/trustTier": record.trust_tier ?? null,
          "okf/status": record.status ?? null,
          "okf/isStale": record.is_stale ?? null,
        },
      },
    ],
  };
}
