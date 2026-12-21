// Typed-edge closure, projection, and manifest/imports tests.
// Mirror of tests/test_closure.py against the typed-bundle fixture.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as api from "../src/api.mjs";
import { toPlain } from "../src/py.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const typed = path.join(repoRoot, "tests", "fixtures", "typed-bundle");

function cacheDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okf-closure-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ancestors: transitive closure with external top", (t) => {
  const result = toPlain(api.ancestors(typed, "puppy", { cacheDir: cacheDir(t) }));
  assert.equal(result.start, "puppy");
  assert.equal(result.count, 4);
  assert.deepEqual(
    result.nodes.map((node) => [node.id, node.distance]),
    [["dog", 1], ["animal", 2], ["thing", 3], [null, 4]],
  );
  const top = result.nodes.at(-1);
  assert.equal(top.external, true);
  assert.equal(top.resource, "https://example.org/external/Root");
  assert.deepEqual(result.nodes[0].via, ["parent"]);
  assert.deepEqual(result.nodes[1].via, ["x-acme-subclass-of"]);
});

test("ancestors: depth bounds and via suffix override", (t) => {
  const cache = cacheDir(t);
  assert.equal(api.ancestors(typed, "puppy", { depth: 2, cacheDir: cache }).count, 2);
  assert.equal(api.ancestors(typed, "puppy", { depth: 0, cacheDir: cache }).count, 0);
  assert.throws(
    () => api.ancestors(typed, "puppy", { depth: -1, cacheDir: cache }),
    /depth must be >= 0/,
  );
  assert.equal(
    api.ancestors(typed, "puppy", { via: ["subclass-of"], cacheDir: cache }).count,
    0,
  );
  const dog = toPlain(
    api.ancestors(typed, "dog", { via: ["subclass-of"], cacheDir: cache }),
  );
  assert.deepEqual(dog.nodes.map((node) => node.id), ["animal", "thing", null]);
});

test("descendants: reverse closure", (t) => {
  const cache = cacheDir(t);
  const result = toPlain(api.descendants(typed, "thing", { cacheDir: cache }));
  assert.deepEqual(
    result.nodes.map((node) => [node.id, node.distance]),
    [["animal", 1], ["dog", 2], ["puppy", 3]],
  );
  const direct = toPlain(
    api.descendants(typed, "animal", { depth: 1, cacheDir: cache }),
  );
  assert.deepEqual(direct.nodes.map((node) => node.id), ["dog"]);
});

test("references: all edge types, deduplicated, provenance excluded", (t) => {
  const cache = cacheDir(t);
  const animal = toPlain(api.references(typed, "animal", { cacheDir: cache }));
  assert.equal(animal.count, 1);
  assert.equal(animal.nodes[0].id, "dog");
  assert.deepEqual(animal.nodes[0].via, [
    "body",
    "x-acme-filler-iris",
    "x-acme-subclass-of",
  ]);
  const thing = toPlain(api.references(typed, "thing", { cacheDir: cache }));
  assert.deepEqual(thing.nodes.map((node) => node.id), ["animal"]);
  const dog = toPlain(api.references(typed, "dog", { cacheDir: cache }));
  assert.deepEqual(
    dog.nodes.map((node) => [node.id, node.via]),
    [["owner", ["x-acme-domain"]], ["puppy", ["parent"]]],
  );
  const deep = toPlain(
    api.references(typed, "thing", { depth: 2, cacheDir: cache }),
  );
  assert.deepEqual(
    deep.nodes.map((node) => [node.id, node.distance]),
    [["animal", 1], ["dog", 2]],
  );
});

test("closure projection shapes and precedence", (t) => {
  const cache = cacheDir(t);
  assert.deepEqual(
    toPlain(api.ancestors(typed, "puppy", { count: true, cacheDir: cache })),
    { start: "puppy", count: 4 },
  );
  const titles = toPlain(
    api.ancestors(typed, "puppy", { titlesOnly: true, cacheDir: cache }),
  );
  assert.deepEqual(titles.titles, [
    "Dog",
    "Animal",
    "Thing",
    "https://example.org/external/Root",
  ]);
  const fields = toPlain(
    api.ancestors(typed, "puppy", { fields: "id,distance", cacheDir: cache }),
  );
  assert.deepEqual(fields.nodes[0], { id: "dog", distance: 1 });
  assert.deepEqual(
    toPlain(
      api.ancestors(typed, "puppy", {
        fields: "id",
        titlesOnly: true,
        count: true,
        cacheDir: cache,
      }),
    ),
    { start: "puppy", count: 4 },
  );
  assert.throws(
    () => api.ancestors(typed, "nope", { cacheDir: cache }),
    /Unknown concept: nope/,
  );
});

test("catalog/query projection", (t) => {
  const cache = cacheDir(t);
  assert.deepEqual(toPlain(api.catalog(typed, { count: true, cacheDir: cache })), {
    count: 5,
  });
  assert.deepEqual(
    toPlain(api.catalog(typed, { titlesOnly: true, cacheDir: cache })),
    ["Animal", "Dog", "Owner", "Puppy", "Thing"],
  );
  const projected = toPlain(
    api.query(typed, { type: "Class" }, {
      fields: "id,title,metadata.resource,missing",
      cacheDir: cache,
    }),
  );
  assert.equal(projected.length, 5);
  assert.deepEqual(projected[0], {
    id: "animal",
    title: "Animal",
    "metadata.resource": "https://example.org/onto/core/Animal",
    missing: null,
  });
  assert.deepEqual(
    toPlain(api.query(typed, { type: "Class" }, { count: true, cacheDir: cache })),
    { count: 5 },
  );
  assert.throws(
    () => api.catalog(typed, { fields: " , ", cacheDir: cache }),
    /--fields must name at least one field/,
  );
});

test("manifest derives ontologies with totals", (t) => {
  const result = toPlain(api.manifest(typed, { cacheDir: cacheDir(t) }));
  assert.equal(result.bundle_info.okf_version, "0.3");
  assert.deepEqual(result.totals, {
    concept_count: 5,
    ontology_count: 2,
    import_count: 3,
    external_import_count: 1,
  });
  const [animals, core] = result.ontologies;
  assert.equal(animals.resource, "https://example.org/onto/animals");
  assert.equal(animals.concept_count, 3);
  assert.deepEqual(animals.type_counts, { Class: 3 });
  assert.deepEqual(animals.external_imports, [
    "https://example.org/external/vocab/",
  ]);
  assert.equal(core.concept_count, 2);
  assert.ok(!("note" in result));
});

test("manifest/imports projection", (t) => {
  const cache = cacheDir(t);
  const projected = toPlain(
    api.manifest(typed, { fields: "resource,type_counts", cacheDir: cache }),
  );
  assert.deepEqual(projected.ontologies[0], {
    resource: "https://example.org/onto/animals",
    type_counts: { Class: 3 },
  });
  assert.equal(api.manifest(typed, { count: true, cacheDir: cache }).count, 2);
  const titles = toPlain(
    api.manifest(typed, { titlesOnly: true, cacheDir: cache }),
  );
  assert.equal(titles.titles.length, 2);
  const imported = toPlain(
    api.imports(typed, null, { fields: "resource,concept_count", cacheDir: cache }),
  );
  assert.deepEqual(imported.ontologies[0], {
    resource: "https://example.org/onto/animals",
    concept_count: 3,
  });
});

test("index memo reused and invalidated on edit", async (t) => {
  const { loadOrRebuild } = await import("../src/cache.mjs");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "okf-memo-test-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const bundle = path.join(work, "bundle");
  fs.cpSync(typed, bundle, { recursive: true });
  const cache = path.join(work, "cache");
  const first = loadOrRebuild(bundle, cache);
  assert.equal(loadOrRebuild(bundle, cache), first);
  const dog = path.join(bundle, "dog.md");
  fs.writeFileSync(
    dog,
    fs.readFileSync(dog, "utf-8").replace("title: Dog", "title: Hound"),
  );
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(dog, future, future);
  const third = loadOrRebuild(bundle, cache);
  assert.notEqual(third, first);
  assert.equal(third.documents.get("dog").title, "Hound");
});

test("imports: selector, closure, external, errors", (t) => {
  const cache = cacheDir(t);
  const direct = toPlain(api.imports(typed, "animals", { cacheDir: cache }));
  assert.equal(direct.count, 2);
  assert.deepEqual(
    direct.ontologies.map((node) => [node.resource, node.external]),
    [
      ["https://example.org/external/vocab/", true],
      ["https://example.org/onto/core", false],
    ],
  );
  const closure = toPlain(
    api.imports(typed, "https://example.org/onto/animals/", {
      closure: true,
      cacheDir: cache,
    }),
  );
  assert.equal(closure.count, 2);
  const external = toPlain(
    api.imports(typed, "external/vocab", { cacheDir: cache }),
  );
  assert.equal(external.external, true);
  assert.equal(external.count, 0);
  assert.ok("note" in external);

  const all = toPlain(api.imports(typed, null, { cacheDir: cache }));
  assert.equal(all.count, 2);
  assert.deepEqual(
    all.ontologies.map((entry) => entry.resource),
    ["https://example.org/onto/animals", "https://example.org/onto/core"],
  );
  const titles = toPlain(api.imports(typed, null, { titlesOnly: true, cacheDir: cache }));
  assert.equal(titles.titles.length, 2);
  assert.throws(
    () => api.imports(typed, "example.org/onto", { cacheDir: cache }),
    /Ambiguous ontology selector .*https:\/\/example\.org\/onto\/animals/,
  );
  assert.throws(
    () => api.imports(typed, "no-such-ontology", { cacheDir: cache }),
    /Unknown ontology: no-such-ontology/,
  );
});
