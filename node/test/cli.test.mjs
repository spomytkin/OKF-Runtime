import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as api from "../src/api.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const bin = path.join(here, "..", "bin", "okf-runtime.mjs");
const fixture = (name) => path.join(repoRoot, "tests", "fixtures", name);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-node-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(t, root, args, extraGlobal = []) {
  const cacheDir = path.join(tempDir(t), "cache");
  const result = spawnSync(
    process.execPath,
    [bin, "--root", root, "--cache-dir", cacheDir, ...extraGlobal, ...args],
    { encoding: "utf-8" },
  );
  return result;
}

function runJson(t, root, args) {
  const result = runCli(t, root, args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("smoke: every command against a fixture", (t) => {
  const samples = fixture("samples");
  const feature = fixture("feature-bundle");
  const v03 = fixture("v03-bundle");

  const discovered = runJson(t, samples, ["discover"]);
  assert.ok(discovered.length >= 1);
  assert.ok(discovered[0].markdown_files > 0);

  const catalog = runJson(t, samples, ["catalog"]);
  assert.ok(catalog.some((r) => r.id === "concepts/okf_runtime"));
  const short = runJson(t, samples, ["catalog", "--short"]);
  assert.deepEqual(Object.keys(short[0]).sort(), [
    "id", "okf_version", "path", "title", "type",
  ]);

  const queried = runJson(t, samples, ["query", "type=Metric"]);
  assert.ok(queried.length > 0);
  assert.ok(queried.every((r) => r.metadata.type === "Metric"));
  assert.ok(!("okf_version" in queried[0]));

  const shown = runJson(t, samples, ["show", "concepts/okf_runtime", "--body"]);
  assert.equal(shown.id, "concepts/okf_runtime");
  assert.ok(typeof shown.body === "string" && shown.body.length > 0);

  const allLinks = runJson(t, samples, ["links"]);
  assert.ok(Array.isArray(allLinks["concepts/okf_runtime"]));
  const backlinks = runJson(t, feature, ["backlinks", "target"]);
  assert.ok(Array.isArray(backlinks));

  const graph = runJson(t, samples, ["graph", "concepts/okf_runtime", "--depth", "2"]);
  assert.equal(graph.start, "concepts/okf_runtime");
  assert.ok(graph.nodes.includes("concepts/okf_runtime"));

  const trustSummary = runJson(t, samples, ["trust"]);
  assert.ok(trustSummary.concept_count > 0);
  const trustOne = runJson(t, v03, ["trust", "concepts/deprecated"]);
  assert.equal(trustOne.id, "concepts/deprecated");

  const lint = runJson(t, feature, ["lint-links"]);
  assert.ok(Array.isArray(lint));
  const verified = runJson(t, feature, ["verify-sources"]);
  assert.equal(typeof verified.checked, "number");
  const info = runJson(t, v03, ["bundle-info"]);
  assert.equal(info.okf_version, "0.3");
  assert.equal(info.license_path, "LICENSE.md");
  const conformance = runJson(t, v03, ["conformance"]);
  assert.equal(typeof conformance.conformant, "boolean");
  const computations = runJson(t, v03, ["computations"]);
  assert.ok(computations.length > 0);
  assert.ok(computations.every((c) => typeof c.verdict.ok === "boolean"));
});

test("compose writes files and boundary.json, pulling in replacements", (t) => {
  const outDir = path.join(tempDir(t), "composed");
  const result = runJson(t, fixture("v03-bundle"), [
    "compose", "concepts/deprecated", "--output-dir", outDir,
  ]);
  assert.equal(result.start_id, "concepts/deprecated");
  assert.ok(result.files.includes("concepts/deprecated.md"));
  assert.ok(result.files.length > 1, "superseded_by replacement is included");
  const boundary = JSON.parse(
    fs.readFileSync(path.join(outDir, "boundary.json"), "utf-8"),
  );
  assert.deepEqual(boundary.files, result.files);
  for (const file of result.files) {
    assert.ok(fs.existsSync(path.join(outDir, file)), file);
  }
});

test("compose default output honors the configured cache directory", (t) => {
  const cacheDir = path.join(tempDir(t), "cache");
  const result = api.compose(fixture("v03-bundle"), "concepts/deprecated", {
    cacheDir,
  });
  assert.equal(
    path.dirname(result.output_dir),
    path.join(cacheDir, "compositions"),
  );
  assert.match(path.basename(result.output_dir), /^okf-compose-[0-9a-f]{32}$/);
  assert.ok(fs.existsSync(path.join(result.output_dir, "boundary.json")));
  for (const file of result.files) {
    assert.ok(fs.existsSync(path.join(result.output_dir, file)), file);
  }
  // An explicit output directory still wins over the cache directory.
  const outDir = path.join(tempDir(t), "explicit");
  const explicit = api.compose(fixture("v03-bundle"), "concepts/deprecated", {
    cacheDir,
    outputDir: outDir,
  });
  assert.equal(explicit.output_dir, outDir);
});

test("exit codes and stderr shape for known errors", (t) => {
  const samples = fixture("samples");

  const unknown = runCli(t, samples, ["show", "concepts/nope"]);
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stderr, "'Unknown concept: concepts/nope'\n");

  // links/backlinks unknown concept is [] with exit 0 (Python quirk).
  const linksUnknown = runCli(t, samples, ["links", "concepts/nope"]);
  assert.equal(linksUnknown.status, 0);
  assert.deepEqual(JSON.parse(linksUnknown.stdout), []);

  const badFilter = runCli(t, samples, ["query", "type"]);
  assert.equal(badFilter.status, 2);
  assert.match(badFilter.stderr, /Invalid filter 'type'/);

  const badPath = runCli(t, samples, ["query", "foo[bar=x"]);
  assert.equal(badPath.status, 2);
  assert.match(badPath.stderr, /Invalid metadata path/);

  const missingRoot = runCli(t, path.join(tempDir(t), "missing"), ["catalog"]);
  assert.equal(missingRoot.status, 2);
  assert.match(missingRoot.stderr, /Bundle root does not exist/);

  const unknownCommand = spawnSync(process.execPath, [bin, "frobnicate"], {
    encoding: "utf-8",
  });
  assert.equal(unknownCommand.status, 2);
  assert.match(unknownCommand.stderr, /invalid choice: 'frobnicate'/);

  const help = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf-8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /usage: okf/);

  const badFormat = spawnSync(
    process.execPath,
    [bin, "--format", "xml", "catalog"],
    { encoding: "utf-8" },
  );
  assert.equal(badFormat.status, 2);
  assert.match(badFormat.stderr, /invalid choice: 'xml'/);
});

test("yaml output format", (t) => {
  const result = runCli(t, fixture("samples"), ["catalog", "--short"], [
    "--format", "yaml",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^- id: /);
});

test("cache is written with schema_version 4 and reused", (t) => {
  const cacheDir = path.join(tempDir(t), "cache");
  const root = fixture("feature-bundle");
  const first = api.catalog(root, { cacheDir });
  const manifest = JSON.parse(
    fs.readFileSync(path.join(cacheDir, "manifest.json"), "utf-8"),
  );
  assert.equal(manifest.schema_version, 4);
  assert.ok(fs.existsSync(path.join(cacheDir, "metadata.json")));
  assert.ok(fs.existsSync(path.join(cacheDir, "links.json")));
  assert.ok(fs.existsSync(path.join(cacheDir, "reverse_links.json")));
  const second = api.catalog(root, { cacheDir });
  assert.deepEqual(
    second.map((r) => r.id),
    first.map((r) => r.id),
  );
  // An old-schema cache is rebuilt.
  manifest.schema_version = 3;
  fs.writeFileSync(path.join(cacheDir, "manifest.json"), JSON.stringify(manifest));
  api.catalog(root, { cacheDir });
  const rebuilt = JSON.parse(
    fs.readFileSync(path.join(cacheDir, "manifest.json"), "utf-8"),
  );
  assert.equal(rebuilt.schema_version, 4);
});

test("library query supports nested selector paths", (t) => {
  const cacheDir = path.join(tempDir(t), "cache");
  const matches = api.query(
    fixture("feature-bundle"),
    { "relations[kind=depends_on].target": "target.md" },
    { cacheDir },
  );
  assert.deepEqual(matches.map((r) => r.id), ["source"]);
  const literal = api.query(
    fixture("feature-bundle"),
    { "literal.key": "exact" },
    { cacheDir },
  );
  assert.deepEqual(literal.map((r) => r.id), ["source"]);
});

test("title filter ignores case, other filters stay exact", (t) => {
  const cacheDir = path.join(tempDir(t), "cache");
  const root = fixture("feature-bundle");
  const exact = api.query(root, { title: "Duplicate one" }, { cacheDir });
  const upper = api.query(root, { title: "DUPLICATE ONE" }, { cacheDir });
  const mixed = api.query(root, { title: "dUpLiCaTe OnE" }, { cacheDir });
  assert.equal(exact.length, 1);
  assert.deepEqual(upper.map((r) => r.id), exact.map((r) => r.id));
  assert.deepEqual(mixed.map((r) => r.id), exact.map((r) => r.id));
  assert.deepEqual(
    api.query(root, { title: "DUPLICATE THREE" }, { cacheDir }),
    [],
  );
});
