import assert from "node:assert/strict";
import test from "node:test";
import { PyFloat, pyJsonDumps } from "../src/py.mjs";
import { parseFrontmatter, parseScalar, splitFrontmatter } from "../src/yaml.mjs";

function parse(text) {
  const { metadata, errors } = parseFrontmatter(text);
  return { metadata, errors };
}

test("scalars: strings, dates stay strings, booleans, nulls", () => {
  const { metadata, errors } = parse(
    [
      "type: Concept",
      "title: Hello World",
      "stale_after: 2027-12-31",
      "timestamp: 2026-01-01T10:00:00Z",
      "draft: true",
      "archived: False",
      "nothing: null",
      "tilde: ~",
      "quoted: \"0.3\"",
      "single: 'it is'",
    ].join("\n"),
  );
  assert.deepEqual(errors, []);
  assert.equal(metadata.type, "Concept");
  assert.equal(metadata.stale_after, "2027-12-31");
  assert.equal(metadata.timestamp, "2026-01-01T10:00:00Z");
  assert.equal(metadata.draft, true);
  assert.equal(metadata.archived, false);
  assert.equal(metadata.nothing, null);
  assert.equal(metadata.tilde, null);
  assert.equal(metadata.quoted, "0.3");
  assert.equal(metadata.single, "it is");
});

test("ints are BigInt and floats keep their float identity", () => {
  assert.equal(parseScalar("12"), 12n);
  assert.equal(parseScalar("-3"), -3n);
  assert.equal(parseScalar("1_000"), 1000n);
  const float = parseScalar("1.0");
  assert.ok(float instanceof PyFloat);
  assert.equal(float.value, 1);
  assert.equal(pyJsonDumps({ a: float, b: 12n }), '{"a": 1.0, "b": 12}');
  assert.equal(parseScalar("0x10"), "0x10");
});

test("nested mappings and lists of mappings (typed relation fields)", () => {
  const { metadata, errors } = parse(
    [
      "type: Concept",
      "relations:",
      "  - kind: depends_on",
      "    target: target.md",
      "  - kind: cites",
      "    target: other.md",
      "    weight: 2",
      "executor:",
      "  resource: runner.md",
      "  retries: 3",
      "tags:",
      "  - alpha",
      "  - beta",
    ].join("\n"),
  );
  assert.deepEqual(errors, []);
  assert.equal(metadata.relations.length, 2);
  assert.equal(metadata.relations[0].kind, "depends_on");
  assert.equal(metadata.relations[0].target, "target.md");
  assert.equal(metadata.relations[1].weight, 2n);
  assert.equal(metadata.executor.resource, "runner.md");
  assert.deepEqual(metadata.tags, ["alpha", "beta"]);
});

test("indentless block sequence under a mapping key", () => {
  const { metadata } = parse(
    ["sources:", "- id: one", "  resource: a.md", "- id: two", "  resource: b.md"].join("\n"),
  );
  assert.equal(metadata.sources.length, 2);
  assert.equal(metadata.sources[1].resource, "b.md");
});

test("flow collections", () => {
  const { metadata } = parse(
    ["tags: [alpha, beta, 'gamma, delta']", "point: {x: 1, y: 2}", "empty_list: []", "empty_map: {}"].join("\n"),
  );
  assert.deepEqual(metadata.tags, ["alpha", "beta", "gamma, delta"]);
  assert.equal(metadata.point.x, 1n);
  assert.deepEqual(metadata.empty_list, []);
  assert.deepEqual(Object.keys(metadata.empty_map), []);
});

test("empty value becomes an empty list (Python quirk)", () => {
  const { metadata } = parse("type: Concept\nrelated:\ntitle: X");
  assert.deepEqual(metadata.related, []);
  assert.equal(metadata.title, "X");
});

test("scalar tags value is one tag, never comma-split", () => {
  const { metadata } = parse("tags: a, b");
  assert.equal(metadata.tags, "a, b");
});

test("literal dotted keys are preserved", () => {
  const { metadata } = parse("literal.key: exact");
  assert.equal(metadata["literal.key"], "exact");
});

test("plain scalar continuation lines fold with a space", () => {
  const { metadata } = parse(
    ["description: first part", "  second part", "type: Concept"].join("\n"),
  );
  assert.equal(metadata.description, "first part second part");
});

test("comments and blank lines are ignored", () => {
  const { metadata, errors } = parse("# comment\n\ntype: Concept\n  # indented comment\ntitle: X");
  assert.deepEqual(errors, []);
  assert.equal(metadata.title, "X");
});

test("duplicate keys warn and last value wins", () => {
  const { metadata, errors } = parse("title: One\ntitle: Two");
  assert.equal(metadata.title, "Two");
  assert.deepEqual(errors, ["duplicate_key: title"]);
});

test("custom YAML tags produce a warning", () => {
  const { errors } = parse("value: !mytag something");
  assert.deepEqual(errors, ["warning: custom YAML tag preserved as raw text"]);
});

test("invalid lines are reported with line numbers", () => {
  const { errors } = parse("type: Concept\nnot a mapping\ntitle: X");
  assert.deepEqual(errors, ["Invalid frontmatter line 2: expected key: value"]);
});

test("splitFrontmatter: missing, unclosed, and body extraction", () => {
  const missing = splitFrontmatter("# Heading\n\nBody");
  assert.deepEqual(missing.errors, ["Missing YAML frontmatter block"]);
  assert.equal(missing.body, "# Heading\n\nBody");

  const allowed = splitFrontmatter("# Heading", true);
  assert.deepEqual(allowed.errors, []);

  const unclosed = splitFrontmatter("---\ntype: Concept\n# no end");
  assert.deepEqual(unclosed.errors, ["Unclosed YAML frontmatter block"]);

  const ok = splitFrontmatter("---\ntype: Concept\n---\n\n# Title\n");
  assert.equal(ok.metadata.type, "Concept");
  assert.equal(ok.body, "\n# Title");
});
