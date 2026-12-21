// MCP server tests: golden transcripts for both protocol eras
// (legacy initialize, modern 2026-07-28 stateless), the 18-tool
// read-only surface, resources, error semantics, and entry grammar.
// Each test spawns the real bin over stdio against repo fixtures.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const bin = path.join(here, "..", "bin", "okf-runtime.mjs");
const fixture = (name) => path.join(repoRoot, "tests", "fixtures", name);
const pkg = JSON.parse(
  fs.readFileSync(path.join(here, "..", "package.json"), "utf-8"),
);

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "0" },
  // clientCapabilities deliberately omitted: tolerated (leniency).
};

function startServer(t, argv) {
  const child = spawn(process.execPath, [bin, ...argv], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  const lines = [];
  const waiters = [];
  child.stdout.setEncoding("utf-8");
  child.stderr.setEncoding("utf-8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) {
        const parsed = JSON.parse(line);
        if (waiters.length > 0) waiters.shift()(parsed);
        else lines.push(parsed);
      }
      newline = buffer.indexOf("\n");
    }
  });
  const exit = new Promise((resolve) => child.on("exit", resolve));
  let nextId = 1;
  const server = {
    child,
    exit,
    stderr: () => stderr,
    sendRaw(line) {
      child.stdin.write(`${line}\n`);
    },
    notify(method, params) {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
      );
    },
    async request(method, params) {
      const id = nextId++;
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
      const response = await server.next();
      assert.equal(response.id, id, `response id for ${method}`);
      assert.equal(response.jsonrpc, "2.0");
      return response;
    },
    next() {
      if (lines.length > 0) return Promise.resolve(lines.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`timed out waiting for response; stderr: ${stderr}`)),
          15000,
        );
        waiters.push((value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    },
    async initialize(version = "2025-06-18") {
      const response = await server.request("initialize", {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: "mcp-test", version: "0" },
      });
      server.notify("notifications/initialized");
      return response;
    },
    async callTool(name, args, meta) {
      const params = { name, arguments: args };
      if (meta) params._meta = meta;
      const response = await server.request("tools/call", params);
      assert.ok(response.result, JSON.stringify(response));
      return response.result;
    },
    async close() {
      child.stdin.end();
      const code = await Promise.race([
        exit,
        new Promise((resolve) =>
          setTimeout(() => {
            child.kill("SIGKILL");
            resolve("killed");
          }, 5000),
        ),
      ]);
      return code;
    },
  };
  t.after(async () => {
    if (child.exitCode === null) {
      child.stdin.end();
      await Promise.race([
        exit,
        new Promise((resolve) =>
          setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 3000),
        ),
      ]);
    }
  });
  return server;
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-mcp-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("legacy era: initialize golden transcript", async (t) => {
  const server = startServer(t, ["--root", fixture("samples"), "mcp"]);
  const response = await server.initialize("2025-06-18");
  assert.deepEqual(response.result.capabilities, {
    tools: { listChanged: false },
    resources: { subscribe: false, listChanged: false },
    prompts: { listChanged: false },
    completions: {},
  });
  assert.equal(response.result.protocolVersion, "2025-06-18");
  assert.deepEqual(response.result.serverInfo, {
    name: "okf-runtime",
    title: "OKF Runtime",
    version: pkg.version,
  });
  assert.match(response.result.instructions, /[Rr]ead-only/);
  assert.match(response.result.instructions, /trust_tier/);

  const ping = await server.request("ping");
  assert.deepEqual(ping.result, {});
  assert.equal(await server.close(), 0, "clean EOF shutdown");
  assert.match(server.stderr(), /mcp server ready/);
});

test("legacy era: unknown initialize version negotiates latest legacy", async (t) => {
  const server = startServer(t, ["mcp", "--root", fixture("samples")]);
  const response = await server.initialize("1999-01-01");
  assert.equal(response.result.protocolVersion, "2025-11-25");
  await server.close();
});

test("modern era: bare discover + stateless _meta transcript", async (t) => {
  const server = startServer(t, ["mcp", "--root", fixture("samples")]);

  // Bare server/discover (no _meta) is answered: era leniency.
  const discover = await server.request("server/discover");
  assert.deepEqual(discover.result.supportedVersions, [
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
  ]);
  assert.equal(discover.result.serverInfo.name, "okf-runtime");
  assert.equal(
    discover.result._meta["io.modelcontextprotocol/serverInfo"].name,
    "okf-runtime",
  );
  // Modern results carry resultType; discover/list/read also
  // carry cache hints (private scope).
  assert.equal(discover.result.resultType, "complete");
  assert.equal(discover.result.ttlMs, 3600000);
  assert.equal(discover.result.cacheScope, "private");

  // No initialize handshake: _meta alone authorizes the request,
  // and missing clientCapabilities is tolerated.
  const trust = await server.callTool("okf_trust", {}, MODERN_META);
  assert.equal(trust.isError, false);
  assert.ok(trust.structuredContent.concept_count > 0);
  assert.equal(
    trust._meta["io.modelcontextprotocol/serverInfo"].version,
    pkg.version,
  );

  // Unsupported modern version -> -32022 with supported/requested.
  const badVersion = await server.request("tools/list", {
    _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" },
  });
  assert.equal(badVersion.error.code, -32022);
  assert.equal(badVersion.error.data.requested, "2099-01-01");
  assert.ok(badVersion.error.data.supported.includes("2026-07-28"));

  // Modern-shaped _meta without a version is strict: -32602.
  const noVersion = await server.request("tools/list", {
    _meta: {
      "io.modelcontextprotocol/clientInfo": { name: "x", version: "0" },
    },
  });
  assert.equal(noVersion.error.code, -32602);

  // Modern resource-not-found is -32602 (legacy is -32002, below).
  const missing = await server.request("resources/read", {
    uri: "okf://concept/concepts/no-such-concept",
    _meta: MODERN_META,
  });
  assert.equal(missing.error.code, -32602);
  assert.match(missing.error.message, /Resource not found/);

  await server.close();
});

test("tools/list: exactly the 18 read-only tools, no compose", async (t) => {
  const server = startServer(t, ["--root", fixture("samples"), "mcp"]);
  await server.initialize();
  const { result } = await server.request("tools/list");
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    [
      "okf_discover",
      "okf_catalog",
      "okf_query",
      "okf_show",
      "okf_links",
      "okf_backlinks",
      "okf_graph",
      "okf_ancestors",
      "okf_descendants",
      "okf_references",
      "okf_trust",
      "okf_lint_links",
      "okf_verify_sources",
      "okf_bundle_info",
      "okf_manifest",
      "okf_imports",
      "okf_conformance",
      "okf_computations",
    ],
  );
  for (const tool of result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.ok(!("outputSchema" in tool), tool.name);
    assert.ok(tool.description.length > 0, tool.name);
  }
  const prompts = await server.request("prompts/list");
  assert.deepEqual(
    prompts.result.prompts.map((prompt) => prompt.name),
    ["answer-with-citations", "trust-audit", "compare-concepts"],
  );
  await server.close();
});

test("prompts/get, completion/complete, progress, cache hints", async (t) => {
  const server = startServer(t, ["--root", fixture("samples"), "mcp"]);
  await server.initialize();

  const answer = await server.request("prompts/get", {
    name: "answer-with-citations",
    arguments: { question: "What is OKF?", concept_id: "concepts/okf_runtime" },
  });
  assert.match(answer.result.messages[0].content.text, /What is OKF\?/);
  assert.match(answer.result.messages[0].content.text, /trust_tier/);
  assert.equal(answer.result.messages[0].role, "user");

  const audit = await server.request("prompts/get", {
    name: "trust-audit",
    arguments: {},
  });
  assert.match(audit.result.messages[0].content.text, /bundle as a whole/);

  const compare = await server.request("prompts/get", {
    name: "compare-concepts",
    arguments: { concept_a: "concepts/a", concept_b: "concepts/b" },
  });
  assert.match(compare.result.messages[0].content.text, /concepts\/a and concepts\/b/);

  const missingArg = await server.request("prompts/get", {
    name: "compare-concepts",
    arguments: { concept_a: "concepts/a" },
  });
  assert.equal(missingArg.error.code, -32602);
  const unknownPrompt = await server.request("prompts/get", {
    name: "nope",
    arguments: {},
  });
  assert.equal(unknownPrompt.error.code, -32602);

  const completion = await server.request("completion/complete", {
    ref: { type: "ref/prompt", name: "trust-audit" },
    argument: { name: "concept_id", value: "okf" },
  });
  assert.ok(
    completion.result.completion.values.includes("concepts/okf_runtime"),
  );
  assert.equal(completion.result.completion.hasMore, false);

  const resourceCompletion = await server.request("completion/complete", {
    ref: { type: "ref/resource", uri: "okf://concept/{+conceptId}" },
    argument: { name: "conceptId", value: "concepts/okf" },
  });
  assert.deepEqual(resourceCompletion.result.completion.values, [
    "concepts/okf_runtime",
    "concepts/okf_spec",
  ]);

  const noCompletion = await server.request("completion/complete", {
    ref: { type: "ref/prompt", name: "answer-with-citations" },
    argument: { name: "question", value: "wh" },
  });
  assert.deepEqual(noCompletion.result.completion.values, []);

  // Progress: a progressToken yields one notifications/progress
  // line before the tools/call response.
  server.sendRaw(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 900,
      method: "tools/call",
      params: {
        name: "okf_trust",
        arguments: {},
        _meta: { progressToken: "tok-1" },
      },
    }),
  );
  const progress = await server.next();
  assert.equal(progress.method, "notifications/progress");
  assert.equal(progress.params.progressToken, "tok-1");
  assert.equal(progress.params.progress, 0);
  const callResponse = await server.next();
  assert.equal(callResponse.id, 900);
  assert.equal(callResponse.result.isError, false);
  // Legacy results carry no resultType/cache hints.
  assert.ok(!("resultType" in callResponse.result));

  await server.close();

  // Modern list/read results carry cache hints; tools/call does not.
  const modern = startServer(t, ["mcp", "--root", fixture("samples")]);
  const tools = await modern.request("tools/list", { _meta: MODERN_META });
  assert.equal(tools.result.resultType, "complete");
  assert.equal(tools.result.ttlMs, 3600000);
  assert.equal(tools.result.cacheScope, "private");
  const resources = await modern.request("resources/list", {
    _meta: MODERN_META,
  });
  assert.equal(resources.result.ttlMs, 0);
  assert.equal(resources.result.cacheScope, "private");
  const call = await modern.callTool("okf_trust", {}, MODERN_META);
  assert.equal(call.resultType, "complete");
  assert.ok(!("ttlMs" in call));
  await modern.close();
});

test("tools/call: all 18 tools against fixtures, structuredContent shape", async (t) => {
  const server = startServer(t, ["--root", fixture("samples"), "mcp"]);
  await server.initialize();

  const discover = await server.callTool("okf_discover", {});
  assert.ok(Array.isArray(discover.structuredContent.results));
  assert.ok(discover.structuredContent.results[0].markdown_files > 0);

  const catalog = await server.callTool("okf_catalog", { short: true });
  const ids = catalog.structuredContent.results.map((r) => r.id);
  assert.ok(ids.includes("concepts/okf_runtime"));
  // Text content is the unwrapped CLI JSON.
  assert.deepEqual(JSON.parse(catalog.content[0].text),
    catalog.structuredContent.results);

  const full = await server.callTool("okf_catalog", {});
  const record = full.structuredContent.results.find(
    (r) => r.id === "concepts/okf_runtime",
  );
  assert.ok("trust_tier" in record && "is_stale" in record,
    "trust tiers surfaced in catalog records");

  const query = await server.callTool("okf_query", {
    filters: { type: "Metric" },
  });
  assert.ok(query.structuredContent.results.length > 0);
  assert.ok(query.structuredContent.results.every(
    (r) => r.metadata.type === "Metric",
  ));

  const show = await server.callTool("okf_show", {
    concept_id: "concepts/okf_runtime",
    include_body: true,
  });
  assert.equal(show.structuredContent.id, "concepts/okf_runtime");
  assert.ok(show.structuredContent.body.length > 0);

  const links = await server.callTool("okf_links", {
    concept_id: "concepts/okf_runtime",
  });
  assert.ok(Array.isArray(links.structuredContent.results));
  const allLinks = await server.callTool("okf_links", {});
  assert.ok(Array.isArray(allLinks.structuredContent["concepts/okf_runtime"]));

  const backlinks = await server.callTool("okf_backlinks", {
    concept_id: "bundles/acme_retail/policies/revenue-recognition",
  });
  assert.ok(Array.isArray(backlinks.structuredContent.results));

  const graph = await server.callTool("okf_graph", {
    concept_id: "concepts/okf_runtime",
    depth: 2,
  });
  assert.equal(graph.structuredContent.start, "concepts/okf_runtime");
  assert.ok(graph.structuredContent.nodes.includes("concepts/okf_runtime"));

  const trust = await server.callTool("okf_trust", {});
  assert.ok(trust.structuredContent.concept_count > 0);
  assert.ok(trust.structuredContent.trust_tiers);

  for (const name of [
    "okf_lint_links",
    "okf_computations",
  ]) {
    const result = await server.callTool(name, {});
    assert.equal(result.isError, false, name);
    assert.ok(Array.isArray(result.structuredContent.results), name);
  }
  const verify = await server.callTool("okf_verify_sources", {});
  assert.equal(typeof verify.structuredContent.checked, "number");
  const info = await server.callTool("okf_bundle_info", {});
  assert.equal(info.structuredContent.okf_version, "0.2");
  const conformance = await server.callTool("okf_conformance", {});
  assert.equal(typeof conformance.structuredContent.conformant, "boolean");

  for (const name of ["okf_ancestors", "okf_descendants", "okf_references"]) {
    const result = await server.callTool(name, {
      concept_id: "concepts/okf_runtime",
      count: true,
    });
    assert.equal(result.isError, false, name);
    assert.equal(result.structuredContent.start, "concepts/okf_runtime", name);
    assert.equal(typeof result.structuredContent.count, "number", name);
  }
  const manifest = await server.callTool("okf_manifest", {});
  assert.ok("ontologies" in manifest.structuredContent);
  assert.ok("totals" in manifest.structuredContent);
  const imports = await server.callTool("okf_imports", { count: true });
  assert.equal(typeof imports.structuredContent.count, "number");
  const projected = await server.callTool("okf_catalog", { count: true });
  assert.ok(projected.structuredContent.count > 0);
  const queried = await server.callTool("okf_query", {
    filters: { type: "Metric" },
    fields: ["id", "title"],
  });
  assert.ok(
    queried.structuredContent.results.every(
      (record) =>
        Object.keys(record).sort().join(",") === "id,title",
    ),
  );

  await server.close();
});

test("tool text content is byte-identical to CLI JSON output", async (t) => {
  const samples = fixture("samples");
  const server = startServer(t, ["--root", samples, "mcp"]);
  await server.initialize();
  for (const [tool, args, cliArgs] of [
    ["okf_catalog", { short: true }, ["catalog", "--short"]],
    ["okf_trust", {}, ["trust"]],
    ["okf_query", { filters: { type: "Metric" } }, ["query", "type=Metric"]],
  ]) {
    const result = await server.callTool(tool, args);
    const cli = spawnSync(
      process.execPath,
      [bin, "--root", samples, "--cache-dir",
        path.join(tempDir(t), "cache"), ...cliArgs],
      { encoding: "utf-8" },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(result.content[0].text, cli.stdout.replace(/\n$/, ""), tool);
  }
  await server.close();
});

test("tool errors are isError results with CLI semantics; server survives", async (t) => {
  const server = startServer(t, ["--root", fixture("samples"), "mcp"]);
  await server.initialize();

  const unknown = await server.callTool("okf_show", {
    concept_id: "concepts/nope",
  });
  assert.equal(unknown.isError, true);
  // CLI stderr quoting for KeyError-style errors.
  assert.equal(unknown.content[0].text, "'Unknown concept: concepts/nope'");

  const badDepth = await server.callTool("okf_graph", {
    concept_id: "concepts/okf_runtime",
    depth: -1,
  });
  assert.equal(badDepth.isError, true);
  assert.match(badDepth.content[0].text, /depth must be >= 0/);

  const badFilter = await server.callTool("okf_query", {
    filters: { "foo[bar": "x" },
  });
  assert.equal(badFilter.isError, true);
  assert.match(badFilter.content[0].text, /Invalid metadata path/);

  const missingArg = await server.callTool("okf_show", {});
  assert.equal(missingArg.isError, true);
  assert.match(missingArg.content[0].text, /concept_id is required/);

  const unknownArg = await server.callTool("okf_trust", { bogus: 1 });
  assert.equal(unknownArg.isError, true);
  assert.match(unknownArg.content[0].text, /unknown argument/);

  // Unknown tool is a protocol error, not an isError result.
  const unknownTool = await server.request("tools/call", {
    name: "okf_compose",
    arguments: { topic: "x" },
  });
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /Unknown tool/);

  // Still serving after all of that.
  const ping = await server.request("ping");
  assert.deepEqual(ping.result, {});
  await server.close();
});

test("resources: list, template, read, legacy not-found -32002", async (t) => {
  const server = startServer(t, ["--root", fixture("v03-bundle"), "mcp"]);
  await server.initialize();

  const templates = await server.request("resources/templates/list");
  assert.equal(templates.result.resourceTemplates.length, 1);
  assert.equal(
    templates.result.resourceTemplates[0].uriTemplate,
    "okf://concept/{+conceptId}",
  );

  const list = await server.request("resources/list");
  assert.ok(list.result.resources.length > 0);
  assert.ok(!("nextCursor" in list.result), "single page under 100");
  const entry = list.result.resources.find(
    (r) => r.uri === "okf://concept/concepts/my%20file",
  );
  assert.ok(entry, "space in concept id is percent-encoded");
  assert.equal(entry.mimeType, "text/markdown");

  const read = await server.request("resources/read", {
    uri: "okf://concept/concepts/my%20file",
  });
  const content = read.result.contents[0];
  assert.equal(content.mimeType, "text/markdown");
  assert.match(content.text, /^---/, "raw markdown incl. frontmatter");
  assert.equal(content._meta["okf/conceptId"], "concepts/my file");
  assert.ok("okf/trustTier" in content._meta);

  const missing = await server.request("resources/read", {
    uri: "okf://concept/concepts/no-such-concept",
  });
  assert.equal(missing.error.code, -32002, "legacy resource-not-found");
  assert.equal(missing.error.data.uri, "okf://concept/concepts/no-such-concept");

  const badCursor = await server.request("resources/list", {
    cursor: "not-a-cursor",
  });
  assert.equal(badCursor.error.code, -32602);
  await server.close();
});

test("resources pagination (page 100) and read-only bundle", async (t) => {
  const bundle = path.join(tempDir(t), "bundle");
  fs.mkdirSync(path.join(bundle, "concepts"), { recursive: true });
  fs.writeFileSync(path.join(bundle, "index.md"), "# Index\n");
  for (let i = 0; i < 105; i++) {
    const id = `c${String(i).padStart(3, "0")}`;
    fs.writeFileSync(
      path.join(bundle, "concepts", `${id}.md`),
      `---\ntype: Concept\ntitle: ${id}\n---\nBody ${id}.\n`,
    );
  }
  const server = startServer(t, ["mcp", "--root", bundle]);
  await server.initialize();
  await server.callTool("okf_catalog", {});

  const page1 = await server.request("resources/list");
  assert.equal(page1.result.resources.length, 100);
  assert.ok(page1.result.nextCursor);
  const page2 = await server.request("resources/list", {
    cursor: page1.result.nextCursor,
  });
  assert.equal(page2.result.resources.length, 5);
  assert.ok(!("nextCursor" in page2.result));
  const uris = [...page1.result.resources, ...page2.result.resources]
    .map((r) => r.uri);
  assert.equal(new Set(uris).size, 105, "no overlap between pages");
  await server.close();

  assert.ok(!fs.existsSync(path.join(bundle, ".cache")),
    "serving must not write into the bundle (temp cache by default)");
});

test("malformed input, batching, notifications, pre-initialize", async (t) => {
  const server = startServer(t, ["--root", fixture("samples"), "mcp"]);

  // Ping is allowed before initialize; other legacy requests are not.
  const ping = await server.request("ping");
  assert.deepEqual(ping.result, {});
  const early = await server.request("tools/list");
  assert.equal(early.error.code, -32600);
  assert.match(early.error.message, /not initialized/);

  // Malformed line -> parse error, server keeps serving.
  server.sendRaw("this is not json");
  const parseError = await server.next();
  assert.equal(parseError.id, null);
  assert.equal(parseError.error.code, -32700);

  // Batch array -> invalid request (no batching either era).
  server.sendRaw(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
  const batch = await server.next();
  assert.equal(batch.error.code, -32600);

  // Unknown notification gets no response; the next response is ping's.
  server.notify("notifications/unknown-thing", { x: 1 });
  server.notify("notifications/cancelled", { requestId: 99 });
  const after = await server.request("ping");
  assert.deepEqual(after.result, {});

  await server.initialize();
  const tools = await server.request("tools/list");
  assert.equal(tools.result.tools.length, 18);
  assert.equal(await server.close(), 0);
});

test("entry grammar: both --root positions, fail-fast root, help", async (t) => {
  for (const argv of [
    ["--root", fixture("samples"), "mcp"],
    ["mcp", "--root", fixture("samples")],
    // Subcommand --root wins over the global one.
    ["--root", fixture("v03-bundle"), "mcp", "--root", fixture("samples")],
  ]) {
    const server = startServer(t, argv);
    await server.initialize();
    const info = await server.callTool("okf_bundle_info", {});
    assert.equal(info.structuredContent.okf_version, "0.2", argv.join(" "));
    assert.equal(await server.close(), 0);
  }

  const missing = spawnSync(
    process.execPath,
    [bin, "mcp", "--root", path.join(tempDir(t), "missing")],
    { encoding: "utf-8", input: "" },
  );
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, "", "nothing on stdout when root is invalid");
  assert.match(missing.stderr, /Bundle root does not exist/);

  const fileRoot = spawnSync(
    process.execPath,
    [bin, "--root", path.join(fixture("samples"), "index.md"), "mcp"],
    { encoding: "utf-8", input: "" },
  );
  assert.equal(fileRoot.status, 2);
  assert.match(fileRoot.stderr, /not a directory/);

  const yaml = spawnSync(
    process.execPath,
    [bin, "--root", fixture("samples"), "--format", "yaml", "mcp"],
    { encoding: "utf-8", input: "" },
  );
  assert.equal(yaml.status, 2);
  assert.match(yaml.stderr, /--format is not supported/);

  const help = spawnSync(process.execPath, [bin, "mcp", "--help"], {
    encoding: "utf-8",
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: okf mcp/);
  assert.match(help.stdout, /--root ROOT/);
});
