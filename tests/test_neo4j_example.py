"""Tests for examples/neo4j/export_neo4j.py (OKF bundle -> Neo4j Cypher).

The example is not part of the runtime package; it is loaded by path.
A tiny fixture bundle is built in a temp dir so the test is hermetic:
no Neo4j server, no network. Both parsers are exercised when
okf_runtime is importable; the built-in fallback always runs.
"""
from __future__ import annotations

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

_spec = importlib.util.spec_from_file_location(
    "export_neo4j", REPO_ROOT / "examples" / "neo4j" / "export_neo4j.py")
export_neo4j = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = export_neo4j  # dataclasses resolve via sys.modules
_spec.loader.exec_module(export_neo4j)

INDEX = """---
okf_version: "0.3"
title: "Fixture bundle"
stale_after: "2027-01-31"
---

# Fixture bundle
"""

ANIMAL = """---
type: "Ontology Class"
title: "animal"
description: "a living organism"
resource: "https://example.org/zoo/Animal"
tags: ["zoo"]
sources:
  - id: "zoo-1"
    resource: "https://example.org/zoo"
    title: "Zoo ontology"
generated:
  by: "fixture-generator/1.0"
  at: "2026-12-01T00:00:00Z"
verified:
  - by: human:curator
    at: "2026-12-02T00:00:00Z"
status: stable
stale_after: "2027-01-31"
x-zoo-imports:
  - "https://example.org/base/"
---

a living organism
"""

DOG = """---
type: "Ontology Class"
title: "dog"
description: "a domesticated animal"
resource: "https://example.org/zoo/Dog"
sources:
  - id: "zoo-1"
    resource: "https://example.org/zoo"
    title: "Zoo ontology"
generated:
  by: "fixture-generator/1.0"
  at: "2026-12-01T00:00:00Z"
status: deprecated
stale_after: "2026-06-30"
x-zoo-subclass-of:
  - "https://example.org/zoo/Animal"
  - "https://example.org/commons/Mammal"
x-zoo-filler-iris:
  - "https://example.org/zoo/Animal"
x-zoo-restrictions:
  - "hasOwner some Person"
x-zoo-imports:
  - "https://example.org/base/"
---

a domesticated animal, see [animal](animal.md) and
[the zoo](https://example.org/zoo-home).
"""


class Neo4jExampleTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        (self.root / "index.md").write_text(INDEX, encoding="utf-8")
        (self.root / "animal.md").write_text(ANIMAL, encoding="utf-8")
        (self.root / "dog.md").write_text(DOG, encoding="utf-8")

    def tearDown(self):
        self.temp_dir.cleanup()

    def check_graph(self, parser):
        graph = export_neo4j.build_graph(self.root, parser=parser)
        self.assertEqual(graph.summary["concepts"], 2)
        by_id = {c["id"]: c for c in graph.concepts}

        # Trust/provenance metadata is carried as node properties.
        self.assertEqual(by_id["animal"]["trust_tier"], "human-reviewed")
        self.assertEqual(by_id["animal"]["verified_by"], ["human:curator"])
        self.assertEqual(by_id["animal"]["generated_by"], "fixture-generator/1.0")
        self.assertEqual(by_id["animal"]["stale_after"], "2027-01-31")
        self.assertEqual(by_id["dog"]["trust_tier"], "unverified")
        self.assertEqual(by_id["dog"]["status"], "deprecated")
        # Extension text fields are preserved as properties.
        self.assertEqual(by_id["dog"]["x_zoo_restrictions"], ["hasOwner some Person"])

        # External superclass target becomes an External node, not dropped.
        external_iris = {e["iri"] for e in graph.externals}
        self.assertIn("https://example.org/commons/Mammal", external_iris)

        edges = {(e["type"], e["from"], e["to_label"], e["to"], e["via"])
                 for e in graph.edges}
        self.assertIn(("SUBCLASS_OF", "dog", "Concept", "animal", "x-zoo-subclass-of"), edges)
        self.assertIn(("SUBCLASS_OF", "dog", "External",
                       "https://example.org/commons/Mammal", "x-zoo-subclass-of"), edges)
        self.assertIn(("REFERENCES", "dog", "Concept", "animal", "x-zoo-filler-iris"), edges)
        self.assertIn(("DEFINED_IN", "dog", "Ontology", "https://example.org/zoo", "sources"), edges)
        # Imports hang off the defining ontology, trailing slash normalized,
        # and are stated once even though two concepts record them.
        imports = [e for e in graph.edges if e["type"] == "IMPORTS"]
        self.assertEqual(len(imports), 1)
        self.assertEqual(imports[0]["from"], "https://example.org/zoo")
        self.assertEqual(imports[0]["to"], "https://example.org/base")
        # Body link to animal.md duplicates the typed edges -> no extra
        # REFERENCES via body-link; the external body link is kept.
        self.assertNotIn(("REFERENCES", "dog", "Concept", "animal", "body-link"), edges)
        self.assertIn(("REFERENCES", "dog", "External",
                       "https://example.org/zoo-home", "body-link"), edges)

        cypher = export_neo4j.render_cypher(graph)
        self.assertIn("MERGE (n:Concept {id: r.id})", cypher)
        self.assertIn("CREATE CONSTRAINT concept_id IF NOT EXISTS", cypher)
        # Deterministic: rendering twice is byte-identical.
        self.assertEqual(cypher, export_neo4j.render_cypher(
            export_neo4j.build_graph(self.root, parser=parser)))
        prune = export_neo4j.render_cypher(graph, prune=True)
        self.assertIn("DETACH DELETE", prune)

        # Parameterized load plan mirrors the Cypher file (no server needed).
        statements = export_neo4j.load_statements(graph, prune=True)
        texts = [statement for statement, _ in statements]
        self.assertTrue(any("UNWIND $rows" in text and ":Concept" in text
                            for text in texts))
        self.assertTrue(any("DETACH DELETE" in text for text in texts))
        concept_rows = [params["rows"] for statement, params in statements
                        if "MERGE (n:Concept" in statement]
        self.assertEqual(sum(len(rows) for rows in concept_rows), 2)
        return graph

    def test_fallback_parser(self):
        self.check_graph("fallback")

    def test_runtime_parser(self):
        try:
            import okf_runtime  # noqa: F401
        except ImportError:
            self.skipTest("okf_runtime not importable")
        self.check_graph("runtime")


if __name__ == "__main__":
    unittest.main()
