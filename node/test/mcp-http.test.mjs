// Streamable HTTP MCP transport tests (Node only, hand-rolled):
// dual-era POST /mcp, routing-header validation, bearer auth,
// Origin/Host validation, legacy session lifecycle, SSE progress,
// body limits, and the read-only bundle guarantee. Servers run
// in-process on ephemeral loopback ports against repo fixtures.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createMcpHttpServer,
  parseHttpAddress,
} from "../src/mcp/http.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const fixture = (name) => path.join(repoRoot, "tests", "fixtures", name);
const TOKEN = "test-token-123";
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "http-test", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function startHttp(t, options = {}) {
  const logs = [];
  const app = createMcpHttpServer({
    root: fixture("samples"),
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    log: (line) => logs.push(line),
    ...options,
  });
  const address = await app.listen();
  t.after(() => app.close());
  return {
    app,
    logs,
    url: `http://127.0.0.1:${address.port}/mcp`,
    base: `http://127.0.0.1:${address.port}`,
  };
}

let nextId = 1;
function rpc(method, params) {
  return { jsonrpc: "2.0", id: nextId++, method, params };
}

async function post(url, body, headers = {}) {
  return fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function modernHeaders(method, name) {
  const headers = {
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (name !== undefined) headers["Mcp-Name"] = name;
  return headers;
}

async function modernCall(url, method, params = {}, name) {
  const response = await post(
    url,
    rpc(method, { ...params, _meta: MODERN_META }),
    modernHeaders(method, name),
  );
  return response;
}

async function legacyInitialize(url, version = "2025-06-18") {
  const response = await post(
    url,
    rpc("initialize", {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: "http-test", version: "0" },
    }),
  );
  assert.equal(response.status, 200);
  const sessionId = response.headers.get("mcp-session-id");
  assert.ok(sessionId, "session id minted");
  const body = await response.json();
  assert.equal(body.result.protocolVersion, version);
  return { sessionId, body };
}

test("parseHttpAddress grammar", () => {
  assert.deepEqual(parseHttpAddress(true), {
    host: "127.0.0.1",
    port: 8765,
  });
  assert.deepEqual(parseHttpAddress("9000"), {
    host: "127.0.0.1",
    port: 9000,
  });
  assert.deepEqual(parseHttpAddress("0.0.0.0:9000"), {
    host: "0.0.0.0",
    port: 9000,
  });
  assert.deepEqual(parseHttpAddress("[::1]:9000"), {
    host: "::1",
    port: 9000,
  });
  assert.deepEqual(parseHttpAddress("localhost"), {
    host: "localhost",
    port: 8765,
  });
  for (const bad of ["", "host:nope", "host:99999", "::1", "a b:1"]) {
    assert.throws(() => parseHttpAddress(bad), /Invalid --http address/, bad);
  }
});

test("modern era: discover, tools, resources, prompts over HTTP", async (t) => {
  const { url } = await startHttp(t);

  const discover = await modernCall(url, "server/discover");
  assert.equal(discover.status, 200);
  assert.equal(discover.headers.get("mcp-session-id"), null);
  const discoverBody = await discover.json();
  assert.equal(discoverBody.result.resultType, "complete");
  assert.equal(discoverBody.result.cacheScope, "private");
  assert.ok(discoverBody.result.supportedVersions.includes("2026-07-28"));

  const tools = await modernCall(url, "tools/list");
  const toolsBody = await tools.json();
  assert.equal(toolsBody.result.tools.length, 13);
  assert.equal(toolsBody.result.ttlMs, 3600000);
  assert.ok(
    toolsBody.result.tools.every((tool) => tool.annotations.readOnlyHint),
  );

  const call = await modernCall(
    url,
    "tools/call",
    { name: "okf_trust", arguments: {} },
    "okf_trust",
  );
  const callBody = await call.json();
  assert.equal(callBody.result.isError, false);
  assert.ok(callBody.result.structuredContent.concept_count > 0);
  assert.ok(!("ttlMs" in callBody.result));

  const resources = await modernCall(url, "resources/list");
  const resourcesBody = await resources.json();
  assert.ok(resourcesBody.result.resources.length > 0);
  assert.equal(resourcesBody.result.ttlMs, 0);

  const read = await modernCall(
    url,
    "resources/read",
    { uri: "okf://concept/concepts/okf_runtime" },
    "okf://concept/concepts/okf_runtime",
  );
  const readBody = await read.json();
  assert.match(readBody.result.contents[0].text, /okf/i);

  const prompts = await modernCall(url, "prompts/list");
  assert.equal((await prompts.json()).result.prompts.length, 3);
  const prompt = await modernCall(
    url,
    "prompts/get",
    { name: "trust-audit", arguments: {} },
    "trust-audit",
  );
  assert.match(
    (await prompt.json()).result.messages[0].content.text,
    /trust_tier/,
  );
});

test("modern era: routing-header validation (-32020) and errors", async (t) => {
  const { url } = await startHttp(t);

  // Missing Mcp-Method.
  let response = await post(
    url,
    rpc("tools/list", { _meta: MODERN_META }),
    { "MCP-Protocol-Version": "2026-07-28" },
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32020);

  // Mcp-Method mismatch.
  response = await post(
    url,
    rpc("tools/list", { _meta: MODERN_META }),
    modernHeaders("tools/call", "okf_trust"),
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32020);

  // Missing Mcp-Name on tools/call.
  response = await post(
    url,
    rpc("tools/call", {
      name: "okf_trust",
      arguments: {},
      _meta: MODERN_META,
    }),
    modernHeaders("tools/call"),
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32020);

  // Mcp-Name mismatch.
  response = await modernCall(
    url,
    "tools/call",
    { name: "okf_trust", arguments: {} },
    "okf_catalog",
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32020);

  // Header/_meta version mismatch.
  response = await post(
    url,
    rpc("tools/list", { _meta: MODERN_META }),
    {
      "MCP-Protocol-Version": "2025-11-25",
      "Mcp-Method": "tools/list",
    },
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32020);

  // Missing clientCapabilities over HTTP is strict: 400 -32602.
  response = await post(
    url,
    rpc("tools/list", {
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
    }),
    modernHeaders("tools/list"),
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32602);

  // Unknown method: 404 -32601.
  response = await modernCall(url, "nope/method");
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, -32601);

  // Modern notification: 202, no body.
  response = await post(
    url,
    {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1, _meta: MODERN_META },
    },
    modernHeaders("notifications/cancelled"),
  );
  assert.equal(response.status, 202);
  assert.equal(await response.text(), "");
});

test("modern era: progressToken selects SSE response", async (t) => {
  const { url } = await startHttp(t);
  const response = await post(
    url,
    rpc("tools/call", {
      name: "okf_trust",
      arguments: {},
      _meta: { ...MODERN_META, progressToken: "tok-http" },
    }),
    modernHeaders("tools/call", "okf_trust"),
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  const events = text
    .split("\n\n")
    .filter(Boolean)
    .map((block) =>
      JSON.parse(block.split("\n").find((line) => line.startsWith("data: ")).slice(6)),
    );
  assert.equal(events.length, 2);
  assert.equal(events[0].method, "notifications/progress");
  assert.equal(events[0].params.progressToken, "tok-http");
  assert.equal(events[1].result.isError, false);
});

test("legacy era: session lifecycle, notifications, DELETE, GET 405", async (t) => {
  const { url } = await startHttp(t);

  // Non-initialize without a session: 400.
  let response = await post(url, rpc("tools/list", {}));
  assert.equal(response.status, 400);

  // Unknown session: 404 (client re-initializes).
  response = await post(url, rpc("tools/list", {}), {
    "Mcp-Session-Id": "no-such-session",
  });
  assert.equal(response.status, 404);

  const { sessionId } = await legacyInitialize(url);
  const sessionHeaders = {
    "Mcp-Session-Id": sessionId,
    "MCP-Protocol-Version": "2025-06-18",
  };

  // notifications/initialized: 202 no body.
  response = await post(
    url,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    sessionHeaders,
  );
  assert.equal(response.status, 202);
  assert.equal(await response.text(), "");

  // Client response POST: 202.
  response = await post(
    url,
    { jsonrpc: "2.0", id: 99, result: {} },
    sessionHeaders,
  );
  assert.equal(response.status, 202);

  const tools = await post(url, rpc("tools/list", {}), sessionHeaders);
  assert.equal(tools.status, 200);
  const toolsBody = await tools.json();
  assert.equal(toolsBody.result.tools.length, 13);
  assert.ok(!("resultType" in toolsBody.result), "legacy shape unchanged");

  const call = await post(
    url,
    rpc("tools/call", { name: "okf_catalog", arguments: { short: true } }),
    sessionHeaders,
  );
  assert.equal((await call.json()).result.isError, false);

  // Protocol-version header mismatch with the session: 400.
  response = await post(url, rpc("tools/list", {}), {
    "Mcp-Session-Id": sessionId,
    "MCP-Protocol-Version": "2025-03-26",
  });
  assert.equal(response.status, 400);

  // GET: no server-initiated stream offered: 405.
  response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "text/event-stream",
      ...sessionHeaders,
    },
  });
  assert.equal(response.status, 405);
  await response.text();

  // DELETE terminates: 204, then the session is gone (404).
  response = await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${TOKEN}`, ...sessionHeaders },
  });
  assert.equal(response.status, 204);
  response = await post(url, rpc("tools/list", {}), sessionHeaders);
  assert.equal(response.status, 404);

  // DELETE without a session: 405 (modern shape).
  response = await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(response.status, 405);
  await response.text();
});

test("auth, Origin, Host, path, content-type, body limit", async (t) => {
  const { url, base } = await startHttp(t, { maxBodyBytes: 1024 });
  const body = rpc("tools/list", { _meta: MODERN_META });
  const headers = modernHeaders("tools/list");

  // No token / wrong token: 401 with WWW-Authenticate.
  for (const auth of [undefined, "Bearer wrong", "Basic abc"]) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...headers,
        ...(auth ? { Authorization: auth } : {}),
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 401, String(auth));
    assert.match(response.headers.get("www-authenticate"), /Bearer/);
    await response.json();
  }

  // Cross-site Origin: 403 (DNS-rebinding protection).
  let response = await post(url, body, {
    ...headers,
    Origin: "https://evil.example",
  });
  assert.equal(response.status, 403);
  await response.json();

  // Loopback Origin is fine.
  response = await post(url, body, {
    ...headers,
    Origin: "http://127.0.0.1:9999",
  });
  assert.equal(response.status, 200);
  await response.json();

  // Foreign Host header: 403. (fetch forbids overriding Host,
  // so this one goes through node:http directly.)
  const hostStatus = await new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Host: "evil.example",
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
  assert.equal(hostStatus, 403);

  // Wrong path: 404. Wrong content type: 415. Bad JSON: 400 -32700.
  response = await post(`${base}/other`, body, headers);
  assert.equal(response.status, 404);
  await response.json();
  response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "text/plain",
      ...headers,
    },
    body: "{}",
  });
  assert.equal(response.status, 415);
  await response.json();
  response = await post(url, "{not json", headers);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32700);

  // Oversized body: 413.
  response = await post(url, "x".repeat(2048), headers);
  assert.equal(response.status, 413);
  await response.json();
});

test("generated token + bundle never written", async (t) => {
  // Copy the fixture so any stray write would be visible here,
  // not in the repo tree.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-http-bundle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(fixture("samples"), dir, { recursive: true });

  const logs = [];
  const savedEnvToken = process.env.OKF_MCP_TOKEN;
  delete process.env.OKF_MCP_TOKEN;
  let app;
  try {
    app = createMcpHttpServer({
      root: dir,
      host: "127.0.0.1",
      port: 0,
      log: (line) => logs.push(line),
    });
  } finally {
    if (savedEnvToken !== undefined) {
      process.env.OKF_MCP_TOKEN = savedEnvToken;
    }
  }
  const address = await app.listen();
  t.after(() => app.close());
  assert.equal(app.generatedToken, true);
  assert.ok(app.token.length >= 32);
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${app.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...modernHeaders("tools/call", "okf_catalog"),
    },
    body: JSON.stringify(
      rpc("tools/call", {
        name: "okf_catalog",
        arguments: {},
        _meta: MODERN_META,
      }),
    ),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.isError, false);
  assert.equal(fs.existsSync(path.join(dir, ".cache")), false);
});
