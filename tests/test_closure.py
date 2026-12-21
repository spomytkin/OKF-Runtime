"""Typed-edge closure, projection, and manifest/imports tests.

Mirror of node/test/closure.test.mjs against the typed-bundle
fixture: a generic parent chain ending in an external IRI, filler
+ body references, provenance subtrees that must not create edges,
and two derived ontologies with an external import.
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from okf_runtime import api  # noqa: E402

TYPED = REPO_ROOT / "tests" / "fixtures" / "typed-bundle"
SAMPLES = REPO_ROOT / "tests" / "fixtures" / "samples"


class ClosureTest(unittest.TestCase):
    def setUp(self) -> None:
        self.cache_dir = tempfile.mkdtemp(prefix="okf-closure-test-")

    def ancestors(self, concept_id: str, **kwargs):
        return api.ancestors(TYPED, concept_id, cache_dir=self.cache_dir, **kwargs)

    def test_ancestors_transitive_with_external_top(self) -> None:
        result = self.ancestors("puppy")
        self.assertEqual(result["start"], "puppy")
        self.assertEqual(result["count"], 4)
        self.assertEqual(
            [(node["id"], node["distance"]) for node in result["nodes"]],
            [("dog", 1), ("animal", 2), ("thing", 3), (None, 4)],
        )
        top = result["nodes"][-1]
        self.assertIs(top["external"], True)
        self.assertEqual(top["resource"], "https://example.org/external/Root")
        self.assertEqual(result["nodes"][0]["via"], ["parent"])
        self.assertEqual(result["nodes"][1]["via"], ["x-acme-subclass-of"])

    def test_ancestors_depth_bounds(self) -> None:
        self.assertEqual(self.ancestors("puppy", depth=2)["count"], 2)
        self.assertEqual(self.ancestors("puppy", depth=0)["count"], 0)
        with self.assertRaises(ValueError):
            self.ancestors("puppy", depth=-1)

    def test_ancestors_via_override_suffix_match(self) -> None:
        # --via subclass-of matches x-acme-subclass-of but not `parent`,
        # so puppy (whose only parent edge is via `parent`) has none.
        self.assertEqual(self.ancestors("puppy", via=["subclass-of"])["count"], 0)
        result = self.ancestors("dog", via=["subclass-of"])
        self.assertEqual([node["id"] for node in result["nodes"]], ["animal", "thing", None])

    def test_descendants_reverse_closure(self) -> None:
        result = api.descendants(TYPED, "thing", cache_dir=self.cache_dir)
        self.assertEqual(
            [(node["id"], node["distance"]) for node in result["nodes"]],
            [("animal", 1), ("dog", 2), ("puppy", 3)],
        )
        direct = api.descendants(TYPED, "animal", depth=1, cache_dir=self.cache_dir)
        self.assertEqual([node["id"] for node in direct["nodes"]], ["dog"])

    def test_references_all_edge_types_deduplicated(self) -> None:
        # dog references animal via subclass-of, filler-iris, and a
        # body link: one node, sorted via list. Provenance values in
        # dog (generated/verified IRIs) create no references.
        result = api.references(TYPED, "animal", cache_dir=self.cache_dir)
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["nodes"][0]["id"], "dog")
        self.assertEqual(
            result["nodes"][0]["via"],
            ["body", "x-acme-filler-iris", "x-acme-subclass-of"],
        )
        thing = api.references(TYPED, "thing", cache_dir=self.cache_dir)
        self.assertEqual([node["id"] for node in thing["nodes"]], ["animal"])
        dog = api.references(TYPED, "dog", cache_dir=self.cache_dir)
        self.assertEqual(
            [(node["id"], node["via"]) for node in dog["nodes"]],
            [("owner", ["x-acme-domain"]), ("puppy", ["parent"])],
        )

    def test_references_via_filter_and_depth(self) -> None:
        body_only = api.references(
            TYPED, "animal", via=["body"], cache_dir=self.cache_dir
        )
        self.assertEqual(body_only["count"], 1)
        deep = api.references(TYPED, "thing", depth=2, cache_dir=self.cache_dir)
        self.assertEqual(
            [(node["id"], node["distance"]) for node in deep["nodes"]],
            [("animal", 1), ("dog", 2)],
        )

    def test_unknown_concept_is_key_error(self) -> None:
        with self.assertRaises(KeyError):
            self.ancestors("nope")

    def test_closure_projection_shapes(self) -> None:
        self.assertEqual(
            self.ancestors("puppy", count=True), {"start": "puppy", "count": 4}
        )
        titles = self.ancestors("puppy", titles_only=True)
        self.assertEqual(
            titles["titles"],
            ["Dog", "Animal", "Thing", "https://example.org/external/Root"],
        )
        fields = self.ancestors("puppy", fields="id,distance")
        self.assertEqual(fields["nodes"][0], {"id": "dog", "distance": 1})
        # Precedence: count > titles_only > fields.
        self.assertEqual(
            self.ancestors("puppy", fields="id", titles_only=True, count=True),
            {"start": "puppy", "count": 4},
        )

    def test_catalog_query_projection(self) -> None:
        self.assertEqual(
            api.catalog(TYPED, count=True, cache_dir=self.cache_dir), {"count": 5}
        )
        self.assertEqual(
            api.catalog(TYPED, titles_only=True, cache_dir=self.cache_dir),
            ["Animal", "Dog", "Owner", "Puppy", "Thing"],
        )
        projected = api.query(
            TYPED,
            {"type": "Class"},
            fields="id,title,metadata.resource,missing",
            cache_dir=self.cache_dir,
        )
        self.assertEqual(len(projected), 5)
        self.assertEqual(
            projected[0],
            {
                "id": "animal",
                "title": "Animal",
                "metadata.resource": "https://example.org/onto/core/Animal",
                "missing": None,
            },
        )
        self.assertEqual(
            api.query(TYPED, {"type": "Class"}, count=True, cache_dir=self.cache_dir),
            {"count": 5},
        )
        with self.assertRaises(ValueError):
            api.catalog(TYPED, fields=" , ", cache_dir=self.cache_dir)

    def test_manifest_derives_ontologies(self) -> None:
        result = api.manifest(TYPED, cache_dir=self.cache_dir)
        self.assertEqual(result["bundle_info"]["okf_version"], "0.3")
        self.assertEqual(
            result["totals"],
            {
                "concept_count": 5,
                "ontology_count": 2,
                "import_count": 3,
                "external_import_count": 1,
            },
        )
        animals, core = result["ontologies"]
        self.assertEqual(animals["resource"], "https://example.org/onto/animals")
        self.assertEqual(animals["concept_count"], 3)
        self.assertEqual(animals["type_counts"], {"Class": 3})
        self.assertEqual(
            animals["external_imports"], ["https://example.org/external/vocab/"]
        )
        self.assertEqual(core["concept_count"], 2)
        self.assertNotIn("note", result)

    def test_manifest_honest_gap_without_sources(self) -> None:
        result = api.manifest(SAMPLES, cache_dir=self.cache_dir)
        # Samples cite path-like sources, so ontologies may derive;
        # the invariant is only that an empty derivation is noted.
        if not result["ontologies"]:
            self.assertIn("note", result)

    def test_imports_selector_closure_and_external(self) -> None:
        direct = api.imports(TYPED, "animals", cache_dir=self.cache_dir)
        self.assertEqual(direct["count"], 2)
        self.assertEqual(
            [(node["resource"], node["external"]) for node in direct["ontologies"]],
            [
                ("https://example.org/external/vocab/", True),
                ("https://example.org/onto/core", False),
            ],
        )
        closure = api.imports(
            TYPED, "https://example.org/onto/animals/", closure=True,
            cache_dir=self.cache_dir,
        )
        # core's external vocab import is already direct; closure
        # excludes the start ontology and stops at external nodes.
        self.assertEqual(closure["count"], 2)
        self.assertEqual(
            api.imports(TYPED, "animals", closure=True, count=True,
                        cache_dir=self.cache_dir)["count"],
            2,
        )
        external = api.imports(TYPED, "external/vocab", cache_dir=self.cache_dir)
        self.assertIs(external["external"], True)
        self.assertEqual(external["count"], 0)
        self.assertIn("note", external)

    def test_manifest_projection(self) -> None:
        projected = api.manifest(
            TYPED, fields="resource,type_counts", cache_dir=self.cache_dir
        )
        self.assertEqual(
            projected["ontologies"][0],
            {"resource": "https://example.org/onto/animals",
             "type_counts": {"Class": 3}},
        )
        self.assertEqual(
            api.manifest(TYPED, count=True, cache_dir=self.cache_dir)["count"], 2
        )
        titles = api.manifest(TYPED, titles_only=True, cache_dir=self.cache_dir)
        self.assertEqual(len(titles["titles"]), 2)
        imported = api.imports(
            TYPED, fields="resource,concept_count", cache_dir=self.cache_dir
        )
        self.assertEqual(
            imported["ontologies"][0],
            {"resource": "https://example.org/onto/animals", "concept_count": 3},
        )

    def test_index_memo_reused_and_invalidated_on_edit(self) -> None:
        from okf_runtime import cache as cache_module

        work = Path(tempfile.mkdtemp(prefix="okf-memo-test-"))
        bundle = work / "bundle"
        shutil.copytree(TYPED, bundle)
        cache_dir = work / "cache"
        first = cache_module.load_or_rebuild(bundle, cache_dir)
        second = cache_module.load_or_rebuild(bundle, cache_dir)
        self.assertIs(first, second)
        dog = bundle / "dog.md"
        dog.write_text(
            dog.read_text(encoding="utf-8").replace("title: Dog", "title: Hound"),
            encoding="utf-8",
        )
        future = time.time() + 5
        os.utime(dog, (future, future))
        third = cache_module.load_or_rebuild(bundle, cache_dir)
        self.assertIsNot(first, third)
        self.assertEqual(third.documents["dog"].title, "Hound")

    def test_imports_no_selector_and_errors(self) -> None:
        all_ontologies = api.imports(TYPED, cache_dir=self.cache_dir)
        self.assertEqual(all_ontologies["count"], 2)
        self.assertEqual(
            [entry["resource"] for entry in all_ontologies["ontologies"]],
            ["https://example.org/onto/animals", "https://example.org/onto/core"],
        )
        titles = api.imports(TYPED, titles_only=True, cache_dir=self.cache_dir)
        self.assertEqual(len(titles["titles"]), 2)
        with self.assertRaises(ValueError) as ambiguous:
            api.imports(TYPED, "example.org/onto", cache_dir=self.cache_dir)
        self.assertIn("Ambiguous ontology selector", str(ambiguous.exception))
        self.assertIn("https://example.org/onto/animals", str(ambiguous.exception))
        with self.assertRaises(ValueError):
            api.imports(TYPED, "no-such-ontology", cache_dir=self.cache_dir)


if __name__ == "__main__":
    unittest.main()
