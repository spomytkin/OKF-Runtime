// Streamable HTTP MCP transport for OKF Runtime (Node only,
// zero dependencies, Node >= 18, hand-rolled -- no SDK).
//
// Dual-era on one endpoint, POST /mcp:
//   * Modern (2026-07-28): stateless. Per-request params._meta
//     (protocolVersion + clientCapabilities required over HTTP),
//     routing headers MCP-Protocol-Version / Mcp-Method / Mcp-Name
//     validated against the body (mismatch: HTTP 400, -32020),
//     server/discover, no session id minted or honored.
//   * Legacy (<= 2025-11-25): initialize mints an Mcp-Session-Id;
//     later requests must carry it (missing: 400, unknown/expired:
//     404 so the client re-initializes), notifications and client
//     responses get 202, DELETE terminates the session (204),
//     GET is 405 (no server-initiated stream is offered, which
//     both eras allow).
// Responses are plain JSON, except that a request carrying a
// progressToken whose Accept allows text/event-stream gets an SSE
// response (progress notification, then the response, then close).
//
// Security defaults (reversible, flagged in the PR): bind
// 127.0.0.1:8765 unless --http says otherwise; a bearer token is
// always required (--http-token / OKF_MCP_TOKEN, else generated
// and printed once to stderr); Origin is validated when present
// (403), Host against an allowlist (loopback + bound host +
// --http-allow-host). TLS and OAuth are deliberately out of
// scope: a reverse proxy terminates them; this process never
// validates JWTs. The bundle is never written: the derived-index
// cache lives in a per-process temp dir unless --cache-dir is
// given, and the index is warmed once at startup and shared by
// all clients (tool execution is synchronous, so requests never
// race the cache; bundle edits are picked up on the next call
// via the cache's source-mtime check).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import * as api from "../api.mjs";
import { PyValueError } from "../py.mjs";
import {
  ErrorCode,
  MODERN_PROTOCOL_VERSION,
  SERVER_INFO,
  classifyEra,
} from "./protocol.mjs";
import { Dispatcher, errorResponse, validateRoot } from "./server.mjs";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 8765;
export const MCP_HTTP_PATH = "/mcp";
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_IN_FLIGHT = 32;
const MAX_SESSIONS = 128;
const SESSION_TTL_MS = 30 * 60 * 1000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const NAME_HEADER_METHODS = new Set([
  "tools/call",
  "resources/read",
  "prompts/get",
]);

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host).toLowerCase());
}

function isWildcardHost(host) {
  return host === "0.0.0.0" || host === "::" || host === "*";
}

/**
 * Parse --http's optional value: undefined/true (bare --http),
 * "8765" (port), "host" (default port), "host:port",
 * "[::1]:8765", ":8765" (loopback). Port 0 picks a free port.
 */
export function parseHttpAddress(value) {
  if (value === undefined || value === null || value === true) {
    return { host: DEFAULT_HTTP_HOST, port: DEFAULT_HTTP_PORT };
  }
  const text = String(value).trim();
  const invalid = () =>
    new PyValueError(
      `Invalid --http address ${JSON.stringify(value)}: ` +
        "expected [host:port], e.g. --http, --http 8765, " +
        "--http 127.0.0.1:8765",
    );
  if (!text || /[\s/@]/.test(text)) throw invalid();
  let host = DEFAULT_HTTP_HOST;
  let portText = null;
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close === -1) throw invalid();
    host = text.slice(1, close);
    const rest = text.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(":")) throw invalid();
      portText = rest.slice(1);
    }
  } else if (/^\d+$/.test(text)) {
    portText = text;
  } else if (text.includes(":")) {
    const split = text.lastIndexOf(":");
    host = text.slice(0, split) || DEFAULT_HTTP_HOST;
    portText = text.slice(split + 1);
    // A second colon means a bare IPv6 literal without brackets.
    if (host.includes(":")) throw invalid();
  } else {
    host = text;
  }
  if (!host) throw invalid();
  let port = DEFAULT_HTTP_PORT;
  if (portText !== null) {
    if (!/^\d+$/.test(portText)) throw invalid();
    port = Number(portText);
    if (port > 65535) throw invalid();
  }
  return { host, port };
}

function normalizeAllowedHost(entry) {
  let text = String(entry).trim().toLowerCase();
  if (text.startsWith("[")) {
    const close = text.indexOf("]");
    if (close !== -1) text = text.slice(1, close);
  } else if ((text.match(/:/g) ?? []).length === 1) {
    text = text.slice(0, text.lastIndexOf(":"));
  }
  return text;
}

function headerHostname(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return null;
  try {
    return new URL(`http://${hostHeader.trim()}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function decodeNameHeader(value) {
  // Modern spec sentinel for non-ASCII / unsafe Mcp-Name values:
  // =?base64?<base64 of UTF-8>?=
  const match = /^=\?base64\?([A-Za-z0-9+/=]+)\?=$/.exec(value);
  if (!match) return value;
  try {
    return Buffer.from(match[1], "base64").toString("utf-8");
  } catch {
    return value;
  }
}

function tokenMatches(presented, expected) {
  const digest = (text) =>
    crypto.createHash("sha256").update(text, "utf-8").digest();
  return crypto.timingSafeEqual(digest(presented), digest(expected));
}

function metaOf(message) {
  const params = message?.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return undefined;
  }
  const meta = params._meta;
  return meta && typeof meta === "object" && !Array.isArray(meta)
    ? meta
    : undefined;
}

function metaProtocolVersion(message) {
  const meta = metaOf(message);
  if (!meta) return undefined;
  if (Object.hasOwn(meta, "io.modelcontextprotocol/protocolVersion")) {
    return meta["io.modelcontextprotocol/protocolVersion"];
  }
  return meta.protocolVersion;
}

/**
 * Create (but do not listen) the HTTP MCP server. Options:
 * { root, cacheDir, host, port, token, allowedHosts, log,
 *   maxBodyBytes, sessionTtlMs, warmIndex }.
 * Returns { server, token, generatedToken, listen, close, address }.
 * Root validation failures throw the CLI's handled errors.
 */
export function createMcpHttpServer(options = {}) {
  const root = validateRoot(options.root ?? ".");
  const host = options.host ?? DEFAULT_HTTP_HOST;
  const port = options.port ?? DEFAULT_HTTP_PORT;
  const log =
    options.log ?? ((line) => process.stderr.write(`${line}\n`));
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS;

  let token = options.token ?? process.env.OKF_MCP_TOKEN ?? null;
  let generatedToken = false;
  if (token !== null && (typeof token !== "string" || !token)) {
    throw new PyValueError(
      "--http-token / OKF_MCP_TOKEN must be a non-empty string",
    );
  }
  if (!token) {
    token = crypto.randomBytes(32).toString("base64url");
    generatedToken = true;
  }

  let cacheDir = options.cacheDir ?? null;
  let tempCacheDir = null;
  if (!cacheDir) {
    tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-mcp-cache-"));
    cacheDir = tempCacheDir;
  }
  const ctx = { root, cacheDir, log };
  const modernDispatcher = new Dispatcher(ctx);
  const sessions = new Map();
  const allowedHosts = new Set([
    ...LOOPBACK_HOSTS,
    ...(isWildcardHost(host) ? [] : [normalizeAllowedHost(host)]),
    ...(options.allowedHosts ?? []).map(normalizeAllowedHost),
  ]);
  let inFlight = 0;
  const sockets = new Set();

  function pruneSessions(now = Date.now()) {
    for (const [id, session] of sessions) {
      if (now - session.lastSeen > sessionTtlMs) sessions.delete(id);
    }
  }

  function sendJson(res, status, value, extraHeaders = {}) {
    const body = JSON.stringify(value);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      ...extraHeaders,
    });
    res.end(body);
  }

  function sendRpcError(res, status, id, code, message, data, headers) {
    sendJson(res, status, errorResponse(id, code, message, data), headers);
  }

  function checkHostAndOrigin(req, res) {
    const hostname = headerHostname(req.headers.host);
    if (
      !hostname ||
      (!isWildcardHost(host) && !allowedHosts.has(hostname))
    ) {
      sendRpcError(
        res,
        403,
        null,
        ErrorCode.InvalidRequest,
        `Forbidden Host header: ${req.headers.host ?? "(missing)"} ` +
          "(add it with --http-allow-host if a proxy forwards it)",
      );
      return false;
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originHost = null;
      try {
        const parsed = new URL(origin);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          originHost = parsed.hostname.toLowerCase();
        }
      } catch {
        originHost = null;
      }
      if (!originHost || !allowedHosts.has(originHost)) {
        sendRpcError(
          res,
          403,
          null,
          ErrorCode.InvalidRequest,
          `Forbidden Origin: ${origin}`,
        );
        return false;
      }
    }
    return true;
  }

  function checkAuth(req, res) {
    const header = req.headers.authorization ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match || !tokenMatches(match[1].trim(), token)) {
      sendJson(
        res,
        401,
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: ErrorCode.InvalidRequest,
            message:
              "Unauthorized: send Authorization: Bearer <token> " +
              "(--http-token / OKF_MCP_TOKEN, or the generated " +
              "token printed at startup)",
          },
        },
        { "WWW-Authenticate": 'Bearer realm="okf-runtime"' },
      );
      return false;
    }
    return true;
  }

  async function readBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBodyBytes) {
        const error = new Error("request body too large");
        error.code = "OKF_BODY_TOO_LARGE";
        throw error;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf-8");
  }

  function legacySession(req, res, id) {
    pruneSessions();
    const sessionId = req.headers["mcp-session-id"];
    if (!sessionId) {
      sendRpcError(
        res,
        400,
        id,
        ErrorCode.InvalidRequest,
        "Missing Mcp-Session-Id header: send initialize first " +
          "(legacy era) or use modern params._meta",
      );
      return null;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      sendRpcError(
        res,
        404,
        id,
        ErrorCode.InvalidRequest,
        "Unknown or expired Mcp-Session-Id: re-send initialize",
      );
      return null;
    }
    const versionHeader = req.headers["mcp-protocol-version"];
    if (
      versionHeader !== undefined &&
      versionHeader !== session.protocolVersion
    ) {
      sendRpcError(
        res,
        400,
        id,
        ErrorCode.InvalidRequest,
        `MCP-Protocol-Version ${JSON.stringify(versionHeader)} ` +
          `does not match the negotiated session version ` +
          `${JSON.stringify(session.protocolVersion)}`,
      );
      return null;
    }
    session.lastSeen = Date.now();
    return session;
  }

  function validateModernHeaders(req, res, message) {
    const id = Object.hasOwn(message, "id") ? message.id : null;
    const mismatch = (detail) => {
      sendRpcError(
        res,
        400,
        id,
        ErrorCode.HeaderMismatch,
        `HeaderMismatch: ${detail}`,
      );
      return false;
    };
    const versionHeader = req.headers["mcp-protocol-version"];
    const metaVersion = metaProtocolVersion(message);
    if (versionHeader === undefined) {
      return mismatch("missing MCP-Protocol-Version header");
    }
    if (metaVersion === undefined) {
      return mismatch(
        "missing params._meta io.modelcontextprotocol/protocolVersion",
      );
    }
    if (versionHeader !== metaVersion) {
      return mismatch(
        `MCP-Protocol-Version ${JSON.stringify(versionHeader)} ` +
          `!= params._meta protocolVersion ` +
          `${JSON.stringify(metaVersion)}`,
      );
    }
    const methodHeader = req.headers["mcp-method"];
    if (methodHeader === undefined) {
      return mismatch("missing Mcp-Method header");
    }
    if (methodHeader !== message.method) {
      return mismatch(
        `Mcp-Method ${JSON.stringify(methodHeader)} != ` +
          `method ${JSON.stringify(message.method)}`,
      );
    }
    if (NAME_HEADER_METHODS.has(message.method)) {
      const nameHeader = req.headers["mcp-name"];
      if (nameHeader === undefined) {
        return mismatch(`missing Mcp-Name header for ${message.method}`);
      }
      const expected =
        message.method === "resources/read"
          ? message.params?.uri
          : message.params?.name;
      if (
        typeof expected === "string" &&
        decodeNameHeader(nameHeader) !== expected
      ) {
        return mismatch(
          `Mcp-Name does not match params for ${message.method}`,
        );
      }
    }
    const meta = metaOf(message);
    const capabilities =
      meta?.["io.modelcontextprotocol/clientCapabilities"] ??
      meta?.clientCapabilities;
    if (
      !capabilities ||
      typeof capabilities !== "object" ||
      Array.isArray(capabilities)
    ) {
      sendRpcError(
        res,
        400,
        id,
        ErrorCode.InvalidParams,
        "Missing params._meta " +
          "io.modelcontextprotocol/clientCapabilities (object)",
      );
      return false;
    }
    return true;
  }

  function respondWithResult(req, res, response, notifications, headers) {
    const accept = String(req.headers.accept ?? "");
    const acceptsSse =
      accept.includes("text/event-stream") || accept.includes("*/*");
    const acceptsJson =
      accept === "" ||
      accept.includes("application/json") ||
      accept.includes("*/*");
    if ((notifications.length > 0 && acceptsSse) || !acceptsJson) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        ...headers,
      });
      for (const notification of notifications) {
        res.write(`event: message\ndata: ${JSON.stringify(notification)}\n\n`);
      }
      if (response !== null) {
        res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      }
      res.end();
      return;
    }
    sendJson(res, 200, response, headers);
  }

  async function handlePost(req, res) {
    const contentType = String(req.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (contentType !== "application/json" && !contentType.endsWith("+json")) {
      sendRpcError(
        res,
        415,
        null,
        ErrorCode.InvalidRequest,
        "Content-Type must be application/json",
      );
      return;
    }
    const accept = String(req.headers.accept ?? "");
    if (
      accept &&
      !accept.includes("application/json") &&
      !accept.includes("text/event-stream") &&
      !accept.includes("*/*")
    ) {
      sendRpcError(
        res,
        406,
        null,
        ErrorCode.InvalidRequest,
        "Accept must include application/json and/or text/event-stream",
      );
      return;
    }
    let raw;
    try {
      raw = await readBody(req);
    } catch (error) {
      if (error?.code === "OKF_BODY_TOO_LARGE") {
        sendRpcError(
          res,
          413,
          null,
          ErrorCode.InvalidRequest,
          `Request body exceeds ${maxBodyBytes} bytes`,
        );
        req.destroy();
        return;
      }
      throw error;
    }
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      sendRpcError(res, 400, null, ErrorCode.ParseError, "Parse error");
      return;
    }
    if (Array.isArray(message)) {
      sendRpcError(
        res,
        400,
        null,
        ErrorCode.InvalidRequest,
        "Batch requests are not supported",
      );
      return;
    }
    if (!message || typeof message !== "object") {
      sendRpcError(
        res,
        400,
        null,
        ErrorCode.InvalidRequest,
        "Invalid Request: expected a JSON-RPC object",
      );
      return;
    }
    const isNotification = !Object.hasOwn(message, "id");
    const id = isNotification ? null : message.id;

    // Client-to-server response (no method): legacy accepts (202),
    // modern forbids POSTing responses.
    if (typeof message.method !== "string") {
      if (
        Object.hasOwn(message, "id") &&
        (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))
      ) {
        if (
          req.headers["mcp-protocol-version"] === MODERN_PROTOCOL_VERSION
        ) {
          sendRpcError(
            res,
            400,
            id,
            ErrorCode.InvalidRequest,
            "Modern-era clients must not POST responses",
          );
          return;
        }
        if (!legacySession(req, res, id)) return;
        res.writeHead(202, { "Cache-Control": "no-store" });
        res.end();
        return;
      }
      sendRpcError(
        res,
        400,
        id,
        ErrorCode.InvalidRequest,
        'Invalid Request: expected { jsonrpc: "2.0", method, params?, id? }',
      );
      return;
    }
    if (message.jsonrpc !== "2.0") {
      sendRpcError(
        res,
        400,
        id,
        ErrorCode.InvalidRequest,
        'Invalid Request: expected { jsonrpc: "2.0", method, params?, id? }',
      );
      return;
    }

    const versionHeader = req.headers["mcp-protocol-version"];
    const metaVersion = metaProtocolVersion(message);
    const isModern =
      message.method === "server/discover" ||
      metaVersion !== undefined ||
      versionHeader === MODERN_PROTOCOL_VERSION;

    if (isNotification) {
      if (isModern) {
        // Header rules for modern notification POSTs are undefined
        // in the spec; validate Mcp-Method only when present.
        const methodHeader = req.headers["mcp-method"];
        if (methodHeader !== undefined && methodHeader !== message.method) {
          sendRpcError(
            res,
            400,
            null,
            ErrorCode.HeaderMismatch,
            `HeaderMismatch: Mcp-Method ${JSON.stringify(methodHeader)} ` +
              `!= method ${JSON.stringify(message.method)}`,
          );
          return;
        }
      } else if (!legacySession(req, res, null)) {
        return;
      }
      // Accepted silently (lifecycle, cancellation, unknown).
      res.writeHead(202, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (isModern) {
      if (message.method === "initialize") {
        sendRpcError(
          res,
          400,
          id,
          ErrorCode.HeaderMismatch,
          "HeaderMismatch: initialize is a legacy-era method; " +
            "modern clients use server/discover",
        );
        return;
      }
      if (!validateModernHeaders(req, res, message)) return;
      let era;
      try {
        era = classifyEra(message.method, message.params).era;
      } catch (error) {
        sendRpcError(
          res,
          400,
          id,
          error.code ?? ErrorCode.InvalidParams,
          error.message,
          error.data,
        );
        return;
      }
      if (era !== "modern") {
        sendRpcError(
          res,
          400,
          id,
          ErrorCode.HeaderMismatch,
          "HeaderMismatch: modern headers without modern params._meta",
        );
        return;
      }
      const notifications = [];
      const response = modernDispatcher.handle(message, (notification) =>
        notifications.push(notification),
      );
      const status =
        response?.error?.code === ErrorCode.MethodNotFound
          ? 404
          : response?.error?.code === ErrorCode.InvalidParams ||
              response?.error?.code === ErrorCode.InvalidRequest ||
              response?.error?.code ===
                ErrorCode.UnsupportedProtocolVersion
            ? 400
            : 200;
      if (status !== 200) {
        sendJson(res, status, response, {
          "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
        });
        return;
      }
      respondWithResult(req, res, response, notifications, {
        "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
      });
      return;
    }

    // Legacy era.
    if (message.method === "initialize") {
      pruneSessions();
      if (sessions.size >= MAX_SESSIONS) {
        sendRpcError(
          res,
          503,
          id,
          ErrorCode.InternalError,
          "Too many MCP sessions; retry later",
          undefined,
          { "Retry-After": "5" },
        );
        return;
      }
      const dispatcher = new Dispatcher(ctx);
      const response = dispatcher.handle(message);
      if (response?.error) {
        sendJson(res, 200, response);
        return;
      }
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, {
        dispatcher,
        protocolVersion: response.result.protocolVersion,
        lastSeen: Date.now(),
      });
      respondWithResult(req, res, response, [], {
        "Mcp-Session-Id": sessionId,
        "MCP-Protocol-Version": response.result.protocolVersion,
      });
      return;
    }
    const session = legacySession(req, res, id);
    if (!session) return;
    const notifications = [];
    const response = session.dispatcher.handle(message, (notification) =>
      notifications.push(notification),
    );
    respondWithResult(req, res, response, notifications, {
      "MCP-Protocol-Version": session.protocolVersion,
    });
  }

  const server = http.createServer((req, res) => {
    (async () => {
      try {
        if (!checkHostAndOrigin(req, res)) return;
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname !== MCP_HTTP_PATH) {
          sendRpcError(
            res,
            404,
            null,
            ErrorCode.InvalidRequest,
            `Not found: MCP endpoint is POST ${MCP_HTTP_PATH}`,
          );
          return;
        }
        if (!checkAuth(req, res)) return;
        if (req.method === "POST") {
          if (inFlight >= MAX_IN_FLIGHT) {
            sendRpcError(
              res,
              503,
              null,
              ErrorCode.InternalError,
              "Too many in-flight requests; retry later",
              undefined,
              { "Retry-After": "1" },
            );
            return;
          }
          inFlight++;
          try {
            await handlePost(req, res);
          } finally {
            inFlight--;
          }
          return;
        }
        if (req.method === "DELETE") {
          const sessionId = req.headers["mcp-session-id"];
          if (!sessionId) {
            res.writeHead(405, {
              Allow: "POST, DELETE",
              "Cache-Control": "no-store",
            });
            res.end();
            return;
          }
          pruneSessions();
          if (!sessions.delete(sessionId)) {
            sendRpcError(
              res,
              404,
              null,
              ErrorCode.InvalidRequest,
              "Unknown or expired Mcp-Session-Id",
            );
            return;
          }
          res.writeHead(204, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        // GET (no server-initiated stream offered) and everything
        // else: 405, allowed by both eras.
        res.writeHead(405, {
          Allow: "POST, DELETE",
          "Cache-Control": "no-store",
        });
        res.end();
      } catch (error) {
        log(`okf mcp http: internal error: ${error?.stack ?? error}`);
        if (!res.headersSent) {
          sendRpcError(
            res,
            500,
            null,
            ErrorCode.InternalError,
            `Internal error: ${error?.message ?? error}`,
          );
        } else {
          res.destroy();
        }
      }
    })();
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 60000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 128;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  let listening = false;
  return {
    server,
    token,
    generatedToken,
    address: () => server.address(),
    async listen() {
      if (options.warmIndex !== false) {
        // Build/share the derived index once, before accepting
        // clients, so first calls are warm. A warm failure is not
        // fatal: the same error surfaces per tool call.
        try {
          const records = api.catalog(root, { cacheDir });
          log(`okf mcp http: index warmed (${records.length} concepts)`);
        } catch (error) {
          log(
            `okf mcp http: index warm-up failed: ${error?.message ?? error}`,
          );
        }
      }
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.removeListener("listening", onListening);
          reject(
            new PyValueError(
              `Cannot listen on http://${host}:${port}${MCP_HTTP_PATH}: ` +
                `${error?.message ?? error}`,
            ),
          );
        };
        const onListening = () => {
          server.removeListener("error", onError);
          listening = true;
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      return server.address();
    },
    async close() {
      sessions.clear();
      if (listening) {
        listening = false;
        await new Promise((resolve) => {
          const force = setTimeout(() => {
            for (const socket of sockets) socket.destroy();
          }, 1000);
          force.unref?.();
          server.close(() => {
            clearTimeout(force);
            resolve();
          });
          server.closeIdleConnections?.();
        });
      }
      if (tempCacheDir) {
        fs.rmSync(tempCacheDir, { recursive: true, force: true });
        tempCacheDir = null;
      }
    },
  };
}

/**
 * Run the HTTP server until SIGINT/SIGTERM. Resolves exit code 0.
 * Options as createMcpHttpServer, plus host/port from
 * parseHttpAddress. Listen/root/token failures throw handled
 * errors so the CLI can exit 2 with nothing on stdout.
 */
export async function runMcpHttpServer(options = {}) {
  const host = options.host ?? DEFAULT_HTTP_HOST;
  const app = createMcpHttpServer(options);
  const log =
    options.log ?? ((line) => process.stderr.write(`${line}\n`));
  const address = await app.listen();
  const shownHost =
    address.address.includes(":") && !address.address.startsWith("[")
      ? `[${address.address}]`
      : address.address;
  const url = `http://${shownHost}:${address.port}${MCP_HTTP_PATH}`;
  log(
    `okf-runtime ${SERVER_INFO.version} mcp server ready ` +
      `(root=${validateRoot(options.root ?? ".")}, read-only, ` +
      `streamable http ${url})`,
  );
  if (!isLoopbackHost(host)) {
    log(
      "okf mcp http: WARNING binding a non-loopback address; " +
        "the bearer token is required, but traffic is plain HTTP -- " +
        "put a TLS-terminating reverse proxy in front for anything " +
        "beyond a trusted network",
    );
  }
  if (app.generatedToken) {
    log(`okf mcp http: bearer token (generated): ${app.token}`);
    log(
      "okf mcp http: configure clients with header " +
        `"Authorization: Bearer ${app.token}" ` +
        "(or set --http-token / OKF_MCP_TOKEN for a stable token)",
    );
  } else {
    log("okf mcp http: bearer token required (from --http-token / OKF_MCP_TOKEN)");
  }
  await new Promise((resolve) => {
    const onSignal = () => resolve();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
  await app.close();
  return 0;
}
