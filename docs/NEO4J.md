# OKF bundle → Neo4j: a derived query index recipe

An OKF bundle is the source of truth: markdown + frontmatter, reviewable
and diffable in git, carrying trust tier / status / freshness /
provenance metadata. A graph database is a better *query* surface for
some questions — transitive closure, aggregation, and projection in one
round trip instead of many CLI calls. This recipe derives the second
from the first, without giving up either:

```
bundle (git, source of truth)
   │  examples/neo4j/export_neo4j.py
   ▼
bundle.cypher ──cypher-shell──▶ Neo4j (derived, disposable query index)
```

The graph is never edited by hand and never written back. When the
bundle changes, re-export and reload; if the graph is lost, re-derive
it. That is the whole contract. (Motivation and measurements: a
2026-12-20 A/B of FIBO in Neo4j vs the OKF Runtime CLI found correctness
comparable but closure/aggregation questions one to two orders of
magnitude cheaper in Cypher, while trust metadata and external
superclasses existed only in the bundle. This recipe keeps both.)

## Prerequisites

- Python 3.10+ (standard library only; no Bolt driver, no n10s).
- A Neo4j server (any recent 5.x/2026.x; Community is fine). No
  plugins are needed: the export is plain Cypher `MERGE` statements,
  not RDF, so neosemantics/n10s is not involved. Loading is either
  parameterized HTTP (built into the exporter, standard library only)
  or a generated Cypher file via `cypher-shell`.
- The exporter uses `okf_runtime`'s scanner/parser (including trust
  derivation) when importable — run it from a clone of this repo or
  `pip install okf-runtime`. Copied on its own it falls back to a small
  built-in frontmatter parser, so the single file also works standalone
  (`--parser fallback` forces that path; `--parser runtime` requires
  the package).

Use one bundle per Neo4j database. Community edition has a single user
database, so give a derived index its own instance/container if the
server already holds something else.

## Run it

```bash
# Export + load in one step (parameterized HTTP; password via env).
# Idempotent: safe to re-run over an existing graph.
NEO4J_PASSWORD=<password> python3 examples/neo4j/export_neo4j.py \
    path/to/bundle --load-url http://localhost:7474
```

Or emit a Cypher file (deterministic; summary counts go to stderr) and
load it with `cypher-shell` — useful for inspection, review, or small
bundles. Note the file inlines rows as Cypher literals, which Neo4j
parses far slower than parameters: at FIBO scale the file load takes
minutes where `--load-url` takes seconds.

```bash
python3 examples/neo4j/export_neo4j.py path/to/bundle --out bundle.cypher
cypher-shell -a bolt://localhost:7687 -u neo4j -p <password> -f bundle.cypher
```

For a worked example, the FIBO bundle (4,245 concepts: 3,037 classes +
1,208 properties) exports in a few seconds to ~7 MB of Cypher —
4,245 `Concept` nodes, 319 `External`, 199 `Ontology`, 16,269 edges —
and loads as-is. Nothing in the exporter is FIBO-specific; FIBO is only
the evidence that the recipe holds at ontology scale.

## Graph model

| Node | Key | Properties |
|---|---|---|
| `Concept` | `id` (bundle-relative path) | `path`, `title`, `type`, `resource`, `description`, `status`, `stale_after`, `trust_tier`, `tags`, `verified_by`, `verified_at`, `generated_by`, `generated_at`, `source_ids`, `source_resources`, plus scalar/list extension fields (`x-fibo-restrictions` → `x_fibo_restrictions`, gate reasons, …) |
| `External` | `iri` | `name` — IRI targets with no concept in the bundle: external superclasses (e.g. OMG Commons), datatypes |
| `Ontology` | `iri` | `name`, `title`, `has_concepts` — defining sources and import targets |
| `Bundle` | `id = "bundle"` | `title`, `okf_version`, `stale_after`, counts |

Trust metadata is the point of deriving from the bundle instead of from
a raw ontology: `trust_tier` (`unverified` / `machine-confirmed` /
`human-reviewed`, derived exactly as the runtime derives it), `status`,
`stale_after`, and verified/generated/sources provenance are computed
by the bundle producer and exist nowhere in an RDF import. Here they
are plain node properties, so Cypher can filter on them.

Edges are derived generically from frontmatter. IRI-valued fields are
matched by key suffix, so vendor extension fields work without code
changes (`x-fibo-subclass-of`, `x-acme-subclass-of`, and plain
`subclass-of` are equivalent):

| Frontmatter field suffix | Edge |
|---|---|
| `*-subclass-of` | `SUBCLASS_OF` |
| `*-subproperty-of` | `SUBPROPERTY_OF` |
| `*-domain` / `*-range` | `DOMAIN` / `RANGE` |
| `*-inverse-of` | `INVERSE_OF` |
| `*-equivalent-property` / `*-equivalent-class` / `*-equivalent-to` | `EQUIVALENT_TO` |
| `*-disjoint-with` | `DISJOINT_WITH` |
| `*-filler-iris` / `*-fillers` | `REFERENCES {via: <field>}` |
| any other IRI-valued field | `REFERENCES {via: <field>}` |
| `*-imports` | `IMPORTS` (defining ontology → imported ontology) |
| `sources[]` | `DEFINED_IN` (concept → defining source/ontology) |
| `superseded_by` | `SUPERSEDED_BY` |
| body links | `REFERENCES {via: "body-link"}` |

Details worth knowing:

- An IRI target that matches a concept's `resource` edges to that
  `Concept`; anything else becomes an `External` node. External
  superclasses are preserved, not dropped — the chain simply tops out
  at a node with no further edges, which is the truth the bundle knows.
- `*-imports` values are recorded per concept (its home ontology's
  imports) but stated once per ontology as `Ontology-[:IMPORTS]->Ontology`,
  with trailing slashes normalized so import IRIs match defining-source
  IRIs. Ontologies that only appear as import targets have
  `has_concepts: false` and no outgoing `IMPORTS` — the bundle does
  not record their imports.
- Body-link `REFERENCES` are added only when no typed edge already
  connects the pair, so a human-readable "Subclass of:" link does not
  duplicate the frontmatter `SUBCLASS_OF` edge.
- Every metadata-derived edge carries `via: <frontmatter field>`, so
  provenance survives into the graph.

## Example queries

Transitive subclasses (closure is one query, not a walk):

```cypher
MATCH (c:Concept)-[:SUBCLASS_OF*1..]->(f:Concept)
WHERE f.resource ENDS WITH '/FinancialInstrument'
RETURN count(DISTINCT c);            // FIBO bundle: 615
```

Ancestors with distance, including the external top of the chain:

```cypher
MATCH p = (c:Concept {id: 'commercial-loan'})-[:SUBCLASS_OF*1..]->(a)
RETURN a.title, a.iri, min(length(p)) AS distance
ORDER BY distance;
```

Trust / freshness filtering — the metadata only the bundle has:

```cypher
MATCH (c:Concept {id: 'person'})
RETURN c.trust_tier, c.status, c.stale_after, c.verified_by;
// machine-confirmed, stable, 2027-03-31, [process:owl-consistency-check]

MATCH (c:Concept)
WHERE c.trust_tier = 'unverified' OR date(c.stale_after) < date()
RETURN c.id, c.trust_tier, c.stale_after ORDER BY c.id;
```

External superclass, preserved as a node:

```cypher
MATCH (c:Concept {id: 'currency'})-[:SUBCLASS_OF]->(s)
RETURN labels(s), s.title, s.iri;
// [External], null, https://www.omg.org/spec/Commons/QuantitiesAndUnits/MeasurementUnit
```

Ontology import closure:

```cypher
MATCH (o:Ontology {name: 'CommercialLoans'})-[:IMPORTS*1..]->(i:Ontology)
RETURN count(DISTINCT i);            // FIBO bundle: 71 (8 direct)
```

What references a concept (restriction fillers, body links, …):

```cypher
MATCH (c:Concept)-[r:REFERENCES]->(t:Concept)
WHERE t.resource ENDS WITH '/MonetaryAmount'
RETURN count(DISTINCT c), collect(DISTINCT r.via);
```

## Refreshing after a bundle update

The bundle is in git, so an update is a diff; the index is re-derived,
never patched by hand:

```bash
git -C path/to/bundle pull            # or however the bundle updates
NEO4J_PASSWORD=<password> python3 examples/neo4j/export_neo4j.py \
    path/to/bundle --load-url http://localhost:7474
```

Plain re-load is an upsert (`MERGE`): changed properties and new
nodes/edges land, nothing is duplicated, but concepts or edges deleted
from the bundle linger. Add `--prune` to the export to make the graph
an exact mirror — the script then also deletes managed relationships
before re-creating them and removes `Concept`/`External`/`Ontology`
nodes no longer in the bundle. `--prune` assumes the database holds
only this bundle's derived graph (it deletes the managed relationship
types listed in the script header); do not use it on a shared graph.
When in doubt, the cleanest refresh is also the simplest: wipe the
database and reload — derivation is seconds of compute.

Export output is deterministic (sorted, no timestamps), so
`bundle.cypher` itself can be diffed or committed if you want the
derived artifact under review.

## Limitations

- **No OWL reasoning.** Restrictions are carried as rendered text
  (`x_*_restrictions` properties) plus `REFERENCES` edges to their
  filler IRIs. Nested/union/cardinality structure is not decomposed,
  and nothing infers subclass relations the bundle does not state.
  If you need a reasoner, run one upstream and let the bundle record
  the result.
- **The graph knows only what the bundle records.** External nodes are
  stubs (IRI + local name); import closure stops at ontologies with no
  concepts in the bundle; a concept field the exporter does not
  recognize as IRI-valued is preserved as a property, not an edge.
- **Freshness is data, not a daemon.** `stale_after` is a property to
  query (`date(c.stale_after) < date()`), not something Neo4j enforces.
  Re-export on bundle update; there is no live sync, by design.
- **One bundle per database** (see `--prune` above). Multi-bundle
  federation would need bundle-scoped keys; not attempted here.
- The runtime's own closure/projection commands and MCP server cover
  many of these questions without a database. Reach for Neo4j when
  ad-hoc Cypher, aggregation, or a warm shared query service is the
  actual need — and keep the bundle as the thing you review, version,
  and trust.
