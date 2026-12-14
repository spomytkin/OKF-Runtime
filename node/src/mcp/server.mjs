// Async stdio MCP server for OKF Runtime (Node-only, zero
// dependencies, Node >= 18). Newline-delimited JSON-RPC 2.0 on
// stdin/stdout; stdout carries protocol messages only, all logging
// goes to stderr. No batching. Malformed input gets a parse error
// and the server keeps serving; EOF (or SIGINT/SIGTERM) shuts down
// cleanly with exit code 0.
//
// The server is read-only: tools/resources never write to the
// bundle. The derived-index cache the API maintains would normally
// live at <root>/.cache; here it defaults to a per-session temp
// directory (removed on shutdown) so serving a bundle leaves it
// byte-for-byte untouched. --cache-dir overrides that.
//
// Dual-era dispatch lives in protocol.mjs; the tool/resource surface
// in tools.mjs. This file is only transport + dispatch, so swapping
// in an official-SDK transport later does not touch the surface.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeRoot } from "../paths.mjs";
import {
  PyFileNotFoundError,
  PyNotADirectoryError,
} from "../py.mjs";
import {
  ErrorCode,
  McpError,
  SERVER_INFO,
  classifyEra,
  discoverResult,
  initializeResult,
  modernResultMeta,
  negotiateLegacyVersion,
} from "./protocol.mjs";
import {
  callTool,
  listResourceTemplates,
  listResources,
  listTools,
  readResource,
} from "./tools.mjs";

/** Fail-fast root validation, with the CLI's error messages. */
export function validateRoot(root) {
  const normalized = normalizeRoot(root ?? ".");
  let stat;
  try {
    stat = fs.statSync(normalized);
  } catch {
    throw new PyFileNotFoundError(
      `Bundle root does not exist: ${normalized}`,
    );
  }
  if (!stat.isDirectory()) {
    throw new PyNotADirectoryError(
      `Bundle root is not a directory: ${normalized}`,
    );
  }
  return normalized;
}

class Dispatcher {
  constructor(ctx) {
    this.ctx = ctx;
    this.legacyInitialized = false;
  }

  /**
   * Handle one parsed JSON-RPC message. Returns a response object,
   * or null for notifications (which never get a response).
   */
  handle(message) {
    if (Array.isArray(message)) {
      // No batching in either era.
      return errorResponse(
        null,
        ErrorCode.InvalidRequest,
        "Batch requests are not supported",
      );
    }
    if (!message || typeof message !== "object") {
      return errorResponse(
        null,
        ErrorCode.InvalidRequest,
        "Invalid Request: expected a JSON-RPC object",
      );
    }
    const isNotification = !Object.hasOwn(message, "id");
    const id = isNotification ? null : message.id;
    try {
      if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        throw new McpError(
          ErrorCode.InvalidRequest,
          "Invalid Request: expected { jsonrpc: \"2.0\", method, params?, id? }",
        );
      }
      const result = this.dispatch(message.method, message.params, isNotification);
      if (isNotification) return null;
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      if (isNotification) {
        this.ctx.log(
          `okf mcp: notification ${message.method} failed: ${error?.message ?? error}`,
        );
        return null;
      }
      if (error instanceof McpError) {
        return errorResponse(id, error.code, error.message, error.data);
      }
      this.ctx.log(`okf mcp: internal error: ${error?.stack ?? error}`);
      return errorResponse(
        id,
        ErrorCode.InternalError,
        `Internal error: ${error?.message ?? error}`,
      );
    }
  }

  dispatch(method, params, isNotification) {
    // Notifications: lifecycle + cancellation are accepted silently;
    // unknown notifications are ignored (never answered).
    if (isNotification) return null;

    const { era } = classifyEra(method, params);

    switch (method) {
      case "server/discover":
        return withModernMeta(discoverResult());
      case "initialize": {
        const requested = params?.protocolVersion;
        if (typeof requested !== "string" || !requested) {
          throw new McpError(
            ErrorCode.InvalidParams,
            "initialize requires params.protocolVersion (string)",
          );
        }
        this.legacyInitialized = true;
        return initializeResult(negotiateLegacyVersion(requested));
      }
      case "ping":
        // Pings are allowed before initialize (both eras).
        return era === "modern" ? withModernMeta({}) : {};
      case "tools/list":
        this.requireEra(era, method);
        return this.result(era, { tools: listTools() });
      case "tools/call": {
        this.requireEra(era, method);
        const name = params?.name;
        if (typeof name !== "string" || !name) {
          throw new McpError(
            ErrorCode.InvalidParams,
            "tools/call requires params.name (string)",
          );
        }
        return this.result(era, callTool(this.ctx, name, params?.arguments));
      }
      case "resources/list":
        this.requireEra(era, method);
        return this.result(era, listResources(this.ctx, params?.cursor));
      case "resources/templates/list":
        this.requireEra(era, method);
        return this.result(era, {
          resourceTemplates: listResourceTemplates(),
        });
      case "resources/read": {
        this.requireEra(era, method);
        const uri = params?.uri;
        if (typeof uri !== "string" || !uri) {
          throw new McpError(
            ErrorCode.InvalidParams,
            "resources/read requires params.uri (string)",
          );
        }
        return this.result(era, readResource(this.ctx, uri, era));
      }
      default:
        // Includes prompts/list and logging/setLevel: not advertised
        // in capabilities, omitted in v1.
        throw new McpError(
          ErrorCode.MethodNotFound,
          `Method not found: ${method}`,
        );
    }
  }

  requireEra(era, method) {
    if (era === "legacy" && !this.legacyInitialized) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `Server not initialized: send initialize (legacy era) or ` +
          `include modern params._meta before ${method}`,
      );
    }
  }

  result(era, value) {
    return era === "modern" ? withModernMeta(value) : value;
  }
}

function withModernMeta(result) {
  return { ...result, _meta: { ...result._meta, ...modernResultMeta() } };
}

function errorResponse(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

/**
 * Run the stdio server until EOF / SIGINT / SIGTERM.
 * Options: { root, cacheDir, input, output, log } -- input/output/log
 * are injectable for tests; defaults are process stdin/stdout/stderr.
 * Resolves the process exit code (0 on clean shutdown). Root
 * validation failures throw the CLI's handled errors before anything
 * is read or written, so the caller can exit 2.
 */
export async function runMcpServer(options = {}) {
  const root = validateRoot(options.root ?? ".");
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const log =
    options.log ?? ((line) => process.stderr.write(`${line}\n`));

  let cacheDir = options.cacheDir ?? null;
  let tempCacheDir = null;
  if (!cacheDir) {
    tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-mcp-cache-"));
    cacheDir = tempCacheDir;
  }

  const ctx = { root, cacheDir, log };
  const dispatcher = new Dispatcher(ctx);
  log(
    `okf-runtime ${SERVER_INFO.version} mcp server ready ` +
      `(root=${root}, read-only, stdio)`,
  );

  const writeLine = async (value) => {
    const line = `${JSON.stringify(value)}\n`;
    if (!output.write(line)) {
      await new Promise((resolve) => output.once("drain", resolve));
    }
  };

  let buffer = "";
  let stopped = false;
  const onSignal = () => {
    stopped = true;
    input.destroy?.();
  };
  const handleSignals = !options.input;
  if (handleSignals) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  try {
    input.setEncoding?.("utf-8");
    for await (const chunk of input) {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        await handleLine(line);
        if (stopped) break;
        newline = buffer.indexOf("\n");
      }
      if (stopped) break;
    }
    // A final line without a trailing newline still gets answered.
    if (!stopped && buffer.trim()) {
      await handleLine(buffer.replace(/\r$/, ""));
    }
  } finally {
    if (handleSignals) {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    if (tempCacheDir) {
      fs.rmSync(tempCacheDir, { recursive: true, force: true });
    }
  }
  return 0;

  async function handleLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      await writeLine(
        errorResponse(null, ErrorCode.ParseError, "Parse error"),
      );
      return;
    }
    const response = dispatcher.handle(message);
    if (response !== null) await writeLine(response);
  }
}
