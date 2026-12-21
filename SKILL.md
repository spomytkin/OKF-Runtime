---
name: okf-runtime
description: "Discover, catalog, query, traverse, lint, and compose Open Knowledge Format (OKF) markdown bundles. Use when: retrieving OKF concepts, filtering YAML frontmatter, tracing links, checking trust metadata, validating bundles, or creating context-limited sub-bundles."
version: 0.4.0
authors:
  - spomytkin, OKF-Runtime contributors
tags:
  - okf
  - knowledge-catalog
  - metadata-extraction
  - link-linting
  - agent-context
license: MIT
compatibility: Requires Python 3.10+ or Node.js 18+
---

# OKF Runtime Repository Agent Guide

This skill provides a deterministic runtime and retrieval toolkit for Open Knowledge Format (OKF) repositories. It enables AI agents to query, traverse, and compose OKF document bundles without reading entire markdown files, preserving LLM context and reducing token usage.

Installed under the folder name `okf-runtime` (matching the frontmatter `name`), this directory is a conformant Agent Skill package; a plain clone folder named `OKF-Runtime` should be renamed or installed via the install scripts if the agent requires the match. The Python implementation lives in `okf_runtime/`, the Node.js port in `node/`, agent-facing material in `references/`, and maintainer documentation in `docs/`.

## Available Command Interface

Two interchangeable implementations ship in this repository: Python (canonical, `okf_runtime/`, requires 3.10+) and a zero-dependency Node.js port (`node/`, requires 18+). Commands, flags, output, and exit codes are identical, and the cache is cross-readable. Use whichever runtime the environment already has — do not install one just for this skill. Detect:

```bash
python3 --version   # 3.10+ → Python path
node --version      # 18+   → Node path
```

If both are present, either is correct: Node is faster on warm-cache commands over large bundles (~1.4–1.7×), Python uses less memory (~150 MB vs ~270–380 MB on a 4,000-concept bundle); startup and cold index builds are a tie. Pick one and stay with it for the session.

Python, from the repository root:

```powershell
python -B -m okf_runtime.cli --root <bundle-or-scan-root> <command> [options]
```

*Note: Always use `-B` to avoid writing Python bytecode (`.pyc` files) to disk in restricted/containerized agent environments.*

The module invocation is the primary no-install path. After installing the package from the skill root (`python -m pip install -e .`), `python scripts/okf.py ...` is an equivalent convenience wrapper.

Node, from the repository root:

```bash
node node/bin/okf-runtime.mjs --root <bundle-or-scan-root> <command> [options]
```

The Node implementation is published on npm as `okf-runtime`, so `npx -y okf-runtime --root <bundle-or-scan-root> <command> [options]` is the no-clone Node path. If neither runtime is present, install Python via the install scripts (`INSTALL.md`) — that remains the supported Python install path.

Command examples below use the Python invocation; substitute the Node entry point verbatim — the arguments are identical.

MCP extra: if the host speaks MCP, either entry point can serve the bundle directly — `npx -y okf-runtime mcp --root <bundle>` (Node), `uvx okf-runtime mcp --root <bundle>` (Python via PyPI), `node node/bin/okf-runtime.mjs mcp --root <bundle>` (Node from a clone), or `python -B -m okf_runtime.cli mcp --root <bundle>` (Python from a clone) is a read-only MCP server (18 `okf_` tools mapping the read commands, concepts as `okf://concept/<id>` resources, citation/trust prompts, trust tiers surfaced; no `compose`). Node can also serve Streamable HTTP: `npx -y okf-runtime mcp --root <bundle> --http` (loopback `127.0.0.1:8765`, endpoint `POST /mcp`, bearer token generated/printed to stderr unless `--http-token`/`OKF_MCP_TOKEN` is set). Prefer it when the host is already MCP-configured — it is warm (the loaded index is memoized in-process, validated against source mtimes per call), while each CLI call is a fresh process that re-reads the cache, which dominates latency on large bundles; otherwise the CLI commands below are equivalent. See `docs/MCP.md`.

### Global Flags
- `--root <path>`: Directory containing OKF bundles. Defaults to `.`.
- `--format <json|yaml>`: Standardize output for programmatic parsing or token-efficient agent reading. Defaults to `json`.
- `--cache-dir <path>`: Store the disposable runtime cache outside the bundle. Defaults to `<root>/.cache`.

Exit codes: `0` on success (an empty query result `[]` is success, not an error); `2` for handled errors (unknown concept, invalid filter, missing root) and for invalid arguments. Concept IDs are bundle-relative paths without the `.md` suffix (a trailing `.md` is tolerated).

---

## Command Reference

### 1. `discover`
Discover all OKF bundles containing markdown files under the root.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples discover
```
- **Output**: List of candidate bundle roots (absolute paths) and their markdown file counts. The scan root itself and each immediate subdirectory containing markdown are reported, so nested candidates appear alongside their parent — confirm the actual bundle root (the one whose `index.md` declares the bundle) before running other commands against a candidate.

### 2. `catalog`
Extract and return parsed frontmatter records for all non-reserved documents.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml catalog
```
- **Flags**:
  - `--short`: Minimize tokens by listing only `id`, `path`, `type`, and `title` (plus `okf_version` when the bundle declares one).
  - `--verbose`: Includes forward links and backlinks in each record.
  - `--fields a,b,c` / `--count` / `--titles-only`: project the output (also on `query` and the closure commands). `--fields` picks top-level record keys, `metadata.<key>`, or bare metadata keys (unknown → `null`). Precedence: `--count` > `--titles-only` > `--fields` > `--short`. Prefer `--count` for "how many" and `--fields id,title` over dumping full records.

### 3. `query`
Filter concepts without loading markdown bodies. Matches are exact `key=value`. For lists (e.g., `tags`), matches succeed if the value is contained within the list.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml query type="BigQuery Table" tags=posts
```

Use the derived trust/lifecycle filters when trust or lifecycle is relevant: `trust_tier=unverified|machine-confirmed|human-reviewed`, `status=draft|stable|deprecated`, and `stale=true|false`. Trust tiers are computed only from current verification events (`verified[].at >= generated.at`); older events are kept as history. Catalog records also carry `is_current` (`status == "stable"`) and `warnings`.

Always use the frontmatter field name as written in queries: the plural `tags=<x>` works, but the singular `tag=<x>` returns `[]` (a known runtime quirk, not an empty result). The same applies to any other list field — query by its exact field name.

#### Lookup conventions (learn them before querying)

Query matching is exact and case-sensitive, with one exception: `title=<value>` matches without regard to case. There is no fuzzy search. Generated bundles commonly use conventions an agent cannot guess from a class or entity name, and guessing wastes calls:

- **Titles are labels, not identifiers.** In generated bundles `title` is often a lowercase, spaced label (e.g. `title=commercial loan`); `title=<CamelCaseName>` still matches it because title comparison ignores case, but spacing and wording must match exactly. Do not probe title variants one by one.
- **Tags are exact tokens**, often lowercase single words; `tags=<GroupName>` misses when the stored tag is lowercase.
- **Typed relation fields carry the graph.** Bundles often put relations in typed frontmatter fields (extension fields, commonly `x-` prefixed, e.g. a subclass-of or domain/range field whose values are `resource` strings). Learn the actual field names from one concept's frontmatter (`show <id> --body`) or the bundle `index.md`, then query those fields directly.
- **Prefer stable keys**: `query resource=<value>` for identity, `query type=<type>` plus `tags=<tag>` for groups, and concept IDs (path slugs) for `show`/`graph`/`trust`.
- **A title miss is not a reason to dump the catalog.** On a large bundle, full `catalog` (and even `catalog --short`) returns every record. First retry with a stable key above; use `catalog --short` only to enumerate IDs or to sample a few records and learn the bundle's title/tag conventions, then go back to `query`.

### 4. `show`
Retrieve metadata catalog record for a specific concept by its ID.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples show bundles/stackoverflow/tables/posts_questions
```
- **Flags**:
  - `--body`: Includes the full markdown content of the file.

### 5. `links` and `backlinks`
Trace references in the knowledge graph.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples links bundles/stackoverflow/tables/posts_questions
python -B -m okf_runtime.cli --root tests/fixtures/samples backlinks bundles/stackoverflow/tables/posts_questions
```

The concept ID is optional: without it, each command returns the full forward/reverse link map for the bundle — large on big bundles, so prefer the per-concept form. Note `backlinks` sees body markdown links only; for references carried in typed frontmatter fields too, use `references` (section 7).

### 6. `graph`
Build a deterministic neighborhood around a concept node. `--depth` defaults to `1`.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples graph bundles/stackoverflow/tables/posts_questions --depth 2
```
- Add `--resolve-resources` to opt in to edges when a frontmatter string exactly matches another concept's `resource` value.
- Add `--path-edges` / `--no-path-edges` to include or exclude path-field edges (`resource`, `sources[].resource`, `computation`, `executor.resource`, `attester.resource`, `superseded_by` resolving to in-bundle concepts). Path edges default ON for v0.3 bundles and OFF for v0.2/unversioned bundles.

### 7. `ancestors`, `descendants`, `references` (typed-edge closure)
Transitive closure over typed frontmatter edges in one call — prefer these over walking parents hop by hop with `show`/`query`, and over `graph` for hierarchy questions.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle ancestors puppy
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle descendants thing --titles-only
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle references animal --count
```
- An edge exists when a metadata string exactly equals another concept's `resource` IRI; `via` is its key path (e.g. `x-acme-subclass-of`). Own `resource` and the `sources`/`generated`/`verified` subtrees never create edges. Body links are `via=body`.
- `ancestors`/`descendants` follow parent edges by default: key paths whose last segment ends `subclass-of`/`subproperty-of` or equals `parent`/`parents`/`broader`. `--via <key-or-suffix>` (repeatable) overrides; `--depth N` bounds (default unlimited). External IRI parents are included as `{id: null, resource, external: true}` nodes, so chain tops outside the bundle are visible, not silently cut.
- `references` lists distinct concepts referencing the target through any typed edge or body link, deduplicated with sorted `via` lists; `--depth` defaults to 1 (direct references). This is the defined answer to "how many concepts reference X".
- Nodes are `{id, title, type, resource, external, distance, via}` sorted by `(distance, id)`, in a `{start, count, nodes}` envelope. `--count` / `--titles-only` / `--fields` project it.

### 8. `compose`
Generate a temporary sub-bundle composed of relevant files centered on a topic or start concept, using radial graph pruning to respect token/context limits. `--depth` defaults to `1`.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples compose posts_questions --output-dir .cache\composed-output --depth 2
```
- Add `--resolve-resources` to use exact resource-value matches as graph edges during composition.
- Add `--path-edges` / `--no-path-edges` (same defaults as `graph`). When composing, deprecated concepts follow their `superseded_by` chain (cycle-safe, max 10 hops) so the replacement is included.
- **Flag**: `--min-trust unverified|machine-confirmed|human-reviewed` excludes concepts below the requested derived trust tier.
- Copies matched markdown files into the output directory.
- Generates `boundary.json` at the root of the composed folder to identify dangling/external links mapping to their original source bundle locations.

### 9. `trust`
Summarize trust tiers, lifecycle status, stale concepts, and detected `okf_version`; pass a concept ID for its complete trust surface.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml trust
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml trust bundles/acme_retail/metrics/revenue
```

The per-concept trust surface includes `verified_current` and `verified_history` (events split by whether `verified[].at >= generated.at`), `stale_after_malformed` (an unparseable `stale_after` is never fresh), and `superseded_by_id` (the resolved concept id of the `superseded_by` path field, or `null`). An event missing `by` or `at` is ignored, with a warning. A `generated` entry without `at` means all events are current (documented choice).

### 10. `lint-links`
Check for broken internal links, anchor issues, parser errors, or unreachable orphan documents.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples lint-links
```

Internal paths are normalized lexically and compared case-sensitively, without checking the filesystem during resolution. On v0.3 bundles, lint also warns on `.md` files without frontmatter/`type` (`non_concept`), on subdirectory `index.md` / `log.md` files carrying frontmatter (`reserved_frontmatter`), and on document warnings such as malformed timestamps (`parse_warning`). Links to assets, directories, or non-concepts are valid and not broken; reference-style links (`[text][label]`, collapsed and shortcut forms) are links, `[[wikilinks]]` are not.

Run `lint-links` against the **full bundle root, never a slice** of it. On a slice the counts are meaningless: bundle-root-absolute links (targets starting with `/`, resolved from the bundle root) fail because the slice is not the root they were written against, and targets in parts of the knowledge base outside the slice are reported broken only because they are not in it. Triage every `broken_link` by target before reporting it:

- Target is bundle-root-absolute and the file exists under the full root → re-root artifact, not broken.
- Target points into an area this bundle does not include → coverage, not breakage: the target lives outside this bundle.
- Target is an external `http(s)` URL → on v0.2 bundles the linter misclassifies external URLs as broken internal links; verify by hand. (Fixed on v0.3.) Only a target that is relative, in-scope, and missing is a genuine dangling link.
- Read `level` before alarming anyone: `info`/`orphan` means "no concept links to this file", not "broken".

On v0.2 bundles with bundle-root-absolute links, `graph` can also yield duplicate node ids (the root-prefixed path alongside the real concept id) — deduplicate by stripping the bundle-root prefix.

### 11. `verify-sources`
Check each in-bundle `sources[].resource` path and compare `x-sha256` when present. Output includes checked, missing, and mismatched counts plus problem details.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/feature-bundle verify-sources
```

On v0.3 bundles, a `sources[].resource` that resolves to no file may be a scope descriptor and is not flagged missing unless it starts with `/`, `./`, or `../` or ends in a file extension. On v0.2/unversioned bundles the previous counts are kept, including the bundle-root retry for bare paths.

### 12. `bundle-info`
Report the bundle-root `index.md` metadata: `okf_version`, `title`, `description`, `license`, and any other root keys. When `license` is a path (rather than an SPDX expression), `license_path` gives the bundle-relative path.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples bundle-info
```

### 13. `manifest` and `imports`
Ontology view derived from the bundle itself: ontologies are concepts' `sources[].resource` values, imports are the union of `*-imports`/`imports` metadata values.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle manifest
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle imports animals --closure --count
```
- `manifest` returns `{bundle_info, ontologies: [{resource, concept_count, type_counts, imports, external_imports}], totals}`; on large bundles project it (`manifest --fields resource,type_counts`, `--count`, `--titles-only`) instead of dumping every import list. A bundle declaring no ontology sources gets `ontologies: []` plus an explicit `note` — report that gap, do not invent ontologies.
- `imports` with no selector lists every ontology with its direct imports; with a selector (exact resource or unique substring; ambiguous selectors error listing candidates) it lists direct imports, or the transitive closure with `--closure`. Import IRIs match defined ontologies ignoring a trailing slash; unmatched imports are external ontologies (marked `external`), closure stops there, and counts exclude the start ontology. `--count` / `--titles-only` project.

### 14. `conformance`
Check the bundle against the §11.1 conformance rules and report `{conformant, errors, warnings}`. On v0.3 only the two §11.1 rules apply (frontmatter blocks parse as mappings; reserved files follow §8/§9); on v0.2/unversioned bundles the v0.2 "type required" error is added. A `.md` file with no frontmatter or no `type` does not break conformance.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples conformance
```

### 15. `computations`
List Attested Computation concepts with their `runtime`, validated `parameters` (`name`/`type` required, `required` defaults to `false`), `computation_source` (an object whose `kind` is `file` / `inline` / `missing` per the §10.3 locator, with `path` for files and `language`/`code` for inline sources), `attestable`, and `attestation_display`: `attested` only when `runtime`, `attester` and a resolvable computation source are all present, `not attested` when attestable but no attester, `not attestable` when the runtime is missing or the source is missing (no runs happen here). Each record also carries a `verdict` object (`{ok, reason}`): `ok` is true only for `attested`, and `reason` states why — read it before reporting a computation's attestation status.
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples computations
```

### Nested metadata filters
Filter a list of mappings by a sibling key directly in the filter path, such as:
```powershell
python -B -m okf_runtime.cli --root tests/fixtures/feature-bundle query "relations[kind=depends_on].target=target.md"
```

`graph --via` is repeatable and filters traversal edges by source key path. Body links use `via=body`; frontmatter resource edges use the path of the exact string that matched, such as `relations[kind=depends_on].target`.

With `--resolve-resources`, graph and compose compare exact strings across all frontmatter values, including `sources[].resource`, with other concepts' `resource` values. Duplicate resource values are reported as warnings and produce no edges.

---

## Actionable Workflows for Agents

### Workflow A: Preserving Context via Compose
When a user asks a complex question about a topic (e.g., "how is StackOverflow posts schema structured"):
1. Query relevant concept IDs: `query tags=posts`.
2. Generate a sub-bundle: `compose posts_questions --output-dir .cache\posts-info`.
3. Check the `boundary.json` file in the generated folder to see what external files/links were skipped.
4. Read the copied files and referenced boundary documents only as needed to answer.

### Workflow B: Validating Bundle Quality
Before completing work on OKF markdown files:
1. Run `lint-links` on the repository root.
2. Triage the list of failures before reporting them (see the `lint-links` section above): classify each `broken_link` by target prefix — re-root artifacts, out-of-bundle coverage, and misclassified external URLs are not genuine dangling links. Correct only the genuine ones by updating paths in markdown files.
3. Re-run `lint-links` to ensure errors are cleared.

### Workflow C: Answering a question from a bundle
When a user asks a factual question answerable from a bundle (e.g., "what does X depend on, transitively?", "how many tables are in dataset Y?"):

0. **Scope and coverage first.** Before answering anything, establish what the bundle covers — a bundle is a subset, and its counts are counts *of the bundle*, not of the subject area. Run `bundle-info` and read the root `index.md` title and description: they state the coverage (e.g. "covers 9 of 15 source systems; the rest are excluded"). Note the concept count from `trust` (`concept_count`) and any excluded parts named in `index.md` or a provenance file, when present.
   - Report every count with its scope: "30 tables tagged `billing` in this bundle" / "78 concepts in this bundle, which covers 9 of 15 source systems". Never report a bundle count as a total for the subject area.
   - When the question's scope exceeds the bundle (e.g. "across all source systems" for a 9-of-15 bundle), say so plainly, name the missing parts, and mark the question unanswerable from this bundle — unless you have a wider source at hand, in which case answer from it and say which source you used.
   - When counting distinct things rather than concept files, deduplicate by `resource`: the same entity can be described in more than one file. Count unique `resource` values, not files.
1. `discover` to confirm the bundle root, then prefer `query --fields id,title` / `query --count` over `catalog` (full) for any lookup or count, and `catalog --short` only to enumerate concept IDs. For hierarchy/import questions use `ancestors`/`descendants`/`references`/`imports --closure` directly instead of hop-by-hop walks. Never read bodies to count.
2. `show <id>` for the concept's metadata and trust tier; add `--body` only for the one or two files you actually need.
3. `graph <id> --depth N` to see what it links to, with N at least the expected chain length; `trust <id>` to report its tier, status, and freshness.
4. Report per concept: trust tier, status, freshness (`is_stale` / `stale_after`), and attestation display when it is an Attested Computation. Cite the concept ID and the bundle version.
5. **Cite the trust tier, especially when it is unverified.** The tier is part of the answer, not metadata to mention only when asked:
   - When an answer rests on an `unverified` concept (no current `verified` event), say so in the answer itself — e.g. "X (unverified tier): the source carries no definition for it; what follows is its declared structure (superclasses, relations, restrictions), not a source definition."
   - Never quote or paraphrase an unverified concept's `description` as if it were source text. A description on an unverified concept may be synthesized from its label/title so the file stays valid; treat it as a label restated, not as evidence of meaning. The same caution applies to any body note that says no definition exists in the source — report that absence, do not fill it in from the concept's name.
   - Structure from an unverified concept (superclass chains, typed relation fields, links) may still be traversed and reported, with the tier cited; chains that pass *through* unverified concepts should name them as unverified hops.
   - Scope counts by tier and type whenever the bundle mixes them and the distinction could change the answer: "N concepts of type T in this bundle, of which M are machine-confirmed and K unverified" — not a bare total. Use `query trust_tier=unverified` (and `type=<type>`) to get the split; never present a mixed-tier count as a count of verified knowledge.

Named recipes for lookups (prefer these over dumping `catalog` and filtering client-side):
- **Reverse lookup** (which concepts point at X): `references <id>` (add `--count` for just the number, `--via <field>` for one relation kind). It covers typed frontmatter edges and body links, deduplicated. Cross-check against the bundle's excluded coverage: references from excluded parts will not appear.
- **Count by group**: `query tags=<group-tag> --count`, not a body grep and not a full-record dump. Likewise `descendants <id> --count` for transitive subclass counts and `imports <ontology> --closure --count` for import closures.
- **Resource to concept**: `query resource=<value>` — exactly one record when the concept is in the bundle, `[]` when it is not.
- **Typed fields over raw dumps**: read typed relation/extension fields from frontmatter (`show <id> --body`) rather than filtering raw link lists, which mix relation kinds together.

#### When the answer leaves the bundle
References routinely point outside the bundle (a parent concept in another bundle, an area the bundle excludes). `graph` cannot walk past a missing concept: frontmatter relation values are not graph edges unless resolved (`--resolve-resources`), and a target with no concept record is a dead end for traversal. Do this instead:
1. Confirm the hop is really outside: `query resource=<value>` — an empty result (`[]`) means the concept is not in this bundle. (An empty result is a valid result, not an error.)
2. Report what the bundle *does* answer — the in-bundle prefix of the chain, the referencing concepts present, the relations listed — then list the external references by name.
3. Look for where the missing piece lives: `bundle-info` (title and description), a provenance file when present (source location + revision), and the concept's `sources[].resource`. If you have that source — a wider bundle or the source repository checkout — continue the walk there and say which source you used.
4. Otherwise stop and state the boundary: "the chain ends at <reference>, which is outside this bundle". Never invent ancestors, dependents, or relations beyond the boundary.

Chain-walking is `ancestors <id>` in one call (external chain tops included as external nodes); use `show <id> --body` only to inspect a single hop's typed fields, and `graph --depth N` to corroborate mixed link neighborhoods.

---

## Gotchas & Limitations

- **Frontmatter subset:** The dependency-free parser supports scalars, inline collections, indented mappings, list-of-dicts, and folded scalar continuations. It is not a complete YAML 1.2 implementation.
- **Comma-Separated Lists:** A scalar `tags` value is ONE tag, never split on commas (e.g., `tags: legacy, posts` is the single tag `legacy, posts`) and will not match list queries like `tags=posts`. Use a YAML list for multiple tags.
- **Cache Folder:** The tool automatically creates `.cache/` under the root, unless `--cache-dir` selects another directory — **except `compose` without `--output-dir`, which writes under `<root>/.cache/compositions/` and ignores `--cache-dir`** (runtime issue). The cache contains `manifest.json`, `metadata.json`, `links.json`, and `reverse_links.json`; it is safe to delete. To keep a bundle pristine, pass `--output-dir` to a scratch directory when composing (or run against a scratch copy), and add `.cache/` to the bundle repository's `.gitignore`.

## References

Load only the material needed for the task:

- `references/USAGE.md` - CLI/API syntax and examples; use for operation questions.
- `references/OKF-Version-0.3-min.md` - default implementation reference for OKF v0.3.
- `references/OKF-SPEC-Version-0.3.md` - full v0.3 specification; load only for details absent from distilled references.
- `references/OKF-DELTA-0.2-to-0.3.md` - migration checklist and compatibility work.
- `references/OKF-Version-0.2-min.md` - legacy OKF v0.2 rules.
- `references/OKF-DELTA-0.1-to-0.2.md` - legacy migration and compatibility work.
- `references/OKF-v0.2-SPEC-for-consumer-agent-context.md` - expanded consumer-agent implementation context.
- `references/OKF-SPEC-Version-0.2.md` - full v0.2 specification; load only for details absent from distilled references.
- `references/SKILLminSPEC.md` - Agent Skills packaging and conformance work only.
