# OKF Runtime Usage Guide

This guide describes the implemented functionality in `okf_runtime`, including OKF v0.3 consumer support. v0.2 and unversioned bundles keep working through the §12.1 fallbacks: bare path fields retry from the bundle root, the v0.1 `timestamp` → `generated` fallback applies, and a `.md` file without a non-empty `type` keeps the v0.2 error and stays a concept. On v0.3 bundles such a file is a non-concept instead.

OKF Runtime is library-first. The CLI is a thin wrapper around `okf_runtime.api`, so CLI commands and Python API calls use the same scanner, parser, cache, metadata index, link index, graph builder, and compose logic.

## Running The CLI

From the repository root:

```powershell
python -B -m okf_runtime.cli --root <bundle-or-scan-root> <command>
```

Use `-B` when you want to avoid Python bytecode writes in restricted environments.

After installing from the skill root with `python -m pip install -e .`, the thin wrapper `python scripts/okf.py <command>` delegates to the same CLI. Prefer the module form above when installation is unnecessary.

Global options:

- `--root <path>`: bundle root or scan root. Defaults to the current directory.
- `--format json|yaml`: output format. Defaults to `json`.
- `--cache-dir <path>`: place the disposable cache outside the bundle. Defaults to `<root>/.cache`.

All retrieval commands automatically rebuild the disposable `.cache/` index when markdown files are newer than the cache.

Exit codes: `0` on success (an empty query result `[]` is success); `2` for handled errors (unknown concept, invalid filter, missing root) and invalid arguments. Concept IDs are bundle-relative paths without the `.md` suffix (a trailing `.md` is tolerated).

## Output Shape

Most metadata commands return catalog records:

```yaml
- id: bundles/stackoverflow/tables/posts_questions
  path: bundles/stackoverflow/tables/posts_questions.md
  reserved: false
  metadata:
    type: BigQuery Table
    title: Stack Overflow Questions
    tags:
      - Stack Overflow
      - questions
      - posts
  errors: []
  trust_tier: human-reviewed
  status: stable
  is_stale: false
```

The `metadata` field is the parsed frontmatter. `trust_tier`, `status`, `is_stale`, `is_current` (`status == "stable"`), and `warnings` are derived fields. The `errors` field records parse or conformance issues without rejecting the whole bundle. Unknown keys are kept at every nesting level; a scalar `tags` value is one tag, never split on commas.

## Example Query

Command:

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml query type="BigQuery Table" tags=posts
```

Expected result:

Frontmatter catalog records for every concept under `tests/fixtures/samples` whose parsed frontmatter has:

- `type: BigQuery Table`
- `tags` containing `posts`

For the included sample bundles, this returns records such as:

- `bundles/stackoverflow/tables/post_links`
- `bundles/stackoverflow/tables/posts_answers`
- `bundles/stackoverflow/tables/posts_questions`
- `bundles/stackoverflow/tables/votes`

The command does not load or print markdown bodies. It queries the metadata cache and returns matching concept records.

## Commands

### `discover`

Find OKF-like bundles below the root.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples discover
```

Returns candidate bundle roots (absolute paths) and markdown file counts. The scan root and each immediate subdirectory containing markdown are reported, so nested candidates appear alongside their parent; confirm the actual bundle root before using a candidate as `--root`.

### `catalog`

Return parsed frontmatter catalog records for all non-reserved concept documents.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml catalog
```

Short output lists only `id`, `path`, `type`, and `title` per record (plus `okf_version` when the bundle declares one):

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml catalog --short
```

Projection flags (also on `query`): `--fields a,b,c` picks top-level record keys, `metadata.<key>`, or bare metadata keys (unknown fields project to `null`); `--count` returns `{"count": N}`; `--titles-only` returns just titles. Precedence: `--count` > `--titles-only` > `--fields` > `--short`. Prefer these over full-record dumps on large bundles.

Verbose output includes forward links and backlinks:

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml catalog --verbose
```

### `query`

Filter metadata without loading markdown bodies.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples query type="BigQuery Dataset"
python -B -m okf_runtime.cli --root tests/fixtures/samples query tags=posts
python -B -m okf_runtime.cli --root tests/fixtures/samples query type="BigQuery Table" tags=posts
```

Filters are exact `key=value` matches. For list fields such as `tags`, a record matches when the list contains the requested value.
Nested list-of-mapping fields can select an item by a sibling key in the filter key itself, for example `query 'relations[kind=depends_on].target=payments.md'`.

Derived trust/lifecycle filters are also available:

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples query trust_tier=human-reviewed
python -B -m okf_runtime.cli --root tests/fixtures/samples query status=deprecated stale=true
```

Trust tiers are computed only from current verification events (`verified[].at >= generated.at`); older events are kept as history (`verified_history`). An event missing `by` or `at` is ignored, with a warning on the document.

Matching is exact and case-sensitive. Always query by the frontmatter field name as written: `tags=<x>` works, the singular `tag=<x>` returns `[]`. In generated bundles, `title` is often a lowercase spaced label rather than an identifier-style name, and tags are exact (often lowercase) tokens — learn the bundle's conventions from its `index.md` or a sampled record instead of probing casings, and prefer stable keys (`resource=`, `type=` + `tags=`, typed relation fields) over title lookups. A title miss is not a reason to dump the full catalog on a large bundle.

### `show`

Return one concept record by concept ID.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples show bundles/stackoverflow/tables/posts_questions
```

Include the markdown body:

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples show bundles/stackoverflow/tables/posts_questions --body
```

### `links`

Return forward markdown links. The concept ID is optional; without it the full forward link map is returned.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples links
python -B -m okf_runtime.cli --root tests/fixtures/samples links bundles/stackoverflow/tables/posts_questions
```

Each link includes link text, raw target, resolved path, resolved concept ID when available, anchor, and whether the link is external.

### `backlinks`

Return reverse links. The concept ID is optional; without it the full reverse link map is returned. `backlinks` covers body markdown links; references carried only in typed frontmatter fields are found with `query` on that field.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples backlinks
python -B -m okf_runtime.cli --root tests/fixtures/samples backlinks bundles/stackoverflow/tables/posts_questions
```

### `graph`

Return a deterministic neighborhood around a concept. `--depth` defaults to `1`.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples graph bundles/stackoverflow/tables/posts_questions
python -B -m okf_runtime.cli --root tests/fixtures/samples graph bundles/stackoverflow/tables/posts_questions --depth 2
```

Use repeatable `--via` to keep graph traversal to edges produced by a source key path. Markdown body links use `via=body`; frontmatter resource edges retain the key path that produced them:

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/feature-bundle graph source --resolve-resources --via 'relations[kind=depends_on].target'
```

Resource matching is opt-in: `--resolve-resources` matches exact strings across all frontmatter values, including `sources[].resource`, against another concept's `resource` value. A duplicate resource value produces a warning listing its concepts and creates no edges for that value.

Path-field edges (`resource`, `sources[].resource`, `computation`, `executor.resource`, `attester.resource`, `superseded_by` resolving to in-bundle concepts) are included by default on v0.3 bundles and excluded by default on v0.2/unversioned bundles; override with `--path-edges` / `--no-path-edges`.

The result contains:

- `start`
- `depth`
- `nodes`
- `edges`

### `ancestors` / `descendants` / `references`

Transitive closure over typed frontmatter edges: a metadata string exactly equal to another concept's `resource` IRI is an edge whose `via` is its key path (own `resource` and the `sources`/`generated`/`verified` subtrees excluded); body links are `via=body`; external IRI targets become `{id: null, resource, external: true}` nodes.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle ancestors puppy
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle descendants thing --count
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle references animal
```

`ancestors`/`descendants` follow parent edges by default (last key segment ending `subclass-of`/`subproperty-of`, or `parent`/`parents`/`broader`); repeatable `--via <key-or-suffix>` overrides, `--depth N` bounds (default unlimited). `references` is incoming edges of all types, deduplicated, `--depth` default 1. Output is `{start, count, nodes}` with nodes `{id, title, type, resource, external, distance, via}` sorted by `(distance, id)`; `--count` / `--titles-only` / `--fields` project it.

### `compose`

Create a temporary composed bundle around a topic or concept. `--depth` defaults to `1`.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples compose posts_questions
```

With an explicit output directory:

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples compose posts_questions --output-dir .cache\demo-compose
```

Compose copies selected source markdown files unchanged and writes `boundary.json` describing selected files and links that point outside the composed set. Without `--output-dir`, the composed bundle is written to `<cache-dir>/compositions/okf-compose-<id>`. The cache directory defaults to `<root>/.cache`. An explicit `--output-dir` always takes precedence.

Require a minimum derived trust tier when composing:

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples compose posts_questions --min-trust machine-confirmed
```

The ordering is `unverified`, `machine-confirmed`, then `human-reviewed`.
Add `--resolve-resources` to include opt-in resource-value edges while choosing the composed neighborhood. Add `--path-edges` / `--no-path-edges` (same defaults as `graph`). Deprecated concepts follow their `superseded_by` chain (cycle-safe, max 10 hops) so the replacement is included.

### `verify-sources`

Check each `sources[].resource` path relative to its document. Existing in-bundle resources carrying `x-sha256` are hashed and compared. The JSON result reports `checked`, `missing`, `mismatched`, and a `problems` list.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/feature-bundle verify-sources
```

On v0.3 bundles, a `sources[].resource` that resolves to no file may be a scope descriptor and is not flagged missing unless it starts with `/`, `./`, or `../` or ends in a file extension. On v0.2/unversioned bundles the previous counts are kept, including the bundle-root retry for bare paths. A value resolving outside the bundle root is reported as `out_of_root` and never read from disk.

### `trust`

Summarize trust tiers, lifecycle status, stale concepts, and the root `index.md` `okf_version` declaration:

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml trust
```

Pass a concept ID to inspect its generated and verified events, sources, credibility signals, status, and staleness:

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples --format yaml trust bundles/acme_retail/metrics/revenue
```

The per-concept trust surface includes `verified_current` and `verified_history`, `stale_after_malformed` (an unparseable `stale_after` is never fresh), and `superseded_by_id` (the resolved concept id of the `superseded_by` path field, or `null`).

### `lint-links`

Report parser issues, broken internal links, broken anchors, and orphan documents.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples lint-links
```

This command uses the same cached parsed documents and link indexes as the retrieval commands. On v0.3 bundles it also warns on `.md` files without frontmatter/`type` (`non_concept`), on subdirectory `index.md` / `log.md` files carrying frontmatter (`reserved_frontmatter`), and on document warnings such as malformed timestamps (`parse_warning`). Links to assets, directories, or non-concepts are valid and not broken; reference-style links (`[text][label]`, collapsed and shortcut forms) are links, `[[wikilinks]]` are not. Angle-bracket destinations are matched as one unit, so targets with spaces and a `)` inside `<...>` parse correctly, and `[x](<https://a/b>)` is external.

### `bundle-info`

Report the bundle-root `index.md` metadata: `okf_version`, `title`, `description`, `license`, and any other root keys. When `license` is a path rather than an SPDX expression, `license_path` gives the bundle-relative path.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples bundle-info
```

### `manifest` / `imports`

Ontologies derived from concepts' `sources[].resource` grouping; imports are the union of metadata values under keys ending `-imports` (or exactly `imports`), matched to defined ontologies ignoring a trailing slash.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle manifest
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle imports animals --closure
```

`manifest` returns `{bundle_info, ontologies: [{resource, concept_count, type_counts, imports, external_imports}], totals}`; no declared ontology sources means `ontologies: []` plus an explicit `note`. `imports` without a selector lists all ontologies with direct imports; a selector (exact resource or unique substring, ambiguous selectors error listing candidates) lists direct imports or, with `--closure`, the transitive closure. External ontologies are marked `external`, closure stops there, and counts exclude the start ontology. `--count` / `--titles-only` project.

### `conformance`

Check the bundle against the §11.1 conformance rules and report `{conformant, errors, warnings}`. On v0.3 only the two §11.1 rules apply (frontmatter blocks parse as mappings; reserved files follow §8/§9); on v0.2/unversioned bundles the v0.2 "type required" error is added. A `.md` file with no frontmatter or no `type` does not break conformance.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples conformance
```

### `computations`

List Attested Computation concepts with their `runtime`, validated `parameters` (`name`/`type` required, `required` defaults to `false`), `computation_source` (an object whose `kind` is `file` / `inline` / `missing` per the §10.3 locator, with `path` for files and `language`/`code` for inline sources), `attestable`, and `attestation_display`: `attested` only when `runtime`, `attester` and a resolvable computation source are all present, `not attested` when attestable but no attester, `not attestable` when the runtime is missing or the source is missing (no runs happen here). Each record also carries a `verdict` object, `{ok, reason}`: `ok` is true only when the computation is attested, and `reason` names the missing piece otherwise.

```powershell
python -B -m okf_runtime.cli --root tests/fixtures/samples computations
```

## Worked examples

Run these from the root of a fresh clone with Python 3.10+; no installation, network or API key is needed. Most commands use the six-file `tests/fixtures/typed-bundle` fixture. Link and source diagnostics use `feature-bundle`, and computations use `samples` because those fixtures exercise those commands.

Outputs below are abbreviated JSON excerpts from actual runs. Some fields or array entries are omitted for readability (including checkout-specific paths), rather than changing values.

### Worked example: `discover`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle discover
```

```json
[
  {
    "markdown_files": 6
  }
]
```

Six Markdown files were found; the response also includes the absolute bundle root, which varies by checkout.

### Worked example: `catalog`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle catalog --short
```

```json
[
  {
    "id": "animal",
    "okf_version": "0.3",
    "path": "animal.md",
    "title": "Animal",
    "type": "Class"
  },
  {
    "id": "dog",
    "okf_version": "0.3",
    "path": "dog.md",
    "title": "Dog",
    "type": "Class"
  }
]
```

The short catalog identifies concepts by ID, path, type and title without loading their bodies. The first two of five records are shown.

### Worked example: `query`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle query title=Dog --fields id,title
```

```json
[
  {
    "id": "dog",
    "title": "Dog"
  }
]
```

The projected result is just the matching concept's ID and title, so callers can pass the ID to the next command.

### Worked example: `show`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle show dog --body
```

```json
{
  "body": "Dog links to [Animal](animal.md).",
  "id": "dog",
  "trust_tier": "unverified",
  "warnings": [
    "verified entry missing at"
  ]
}
```

Read the body and check its trust tier and warnings before relying on a concept.

### Worked example: `links`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle links dog
```

```json
[
  {
    "anchor": null,
    "external": false,
    "raw_target": "animal.md",
    "resolved_id": "animal",
    "resolved_path": "animal.md",
    "target": "animal.md",
    "text": "Animal",
    "via": "body"
  }
]
```

The forward link resolves to the bundle-relative concept ID `animal`, not an external resource.

### Worked example: `backlinks`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle backlinks animal
```

```json
[
  {
    "anchor": null,
    "raw_target": "animal.md",
    "source_id": "dog",
    "source_text": "Animal",
    "via": "body"
  }
]
```

The reverse lookup identifies `dog` as a document that links to Animal.

### Worked example: `graph`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle graph dog
```

```json
{
  "depth": 1,
  "edges": [
    {
      "direction": "forward",
      "source": "dog",
      "target": "animal",
      "via": "body"
    }
  ],
  "nodes": [
    "animal",
    "dog"
  ],
  "start": "dog"
}
```

The default depth-one graph gives a node list and the connecting edge; `via: body` identifies the Markdown link.

### Worked example: `ancestors`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle ancestors puppy
```

```json
{
  "count": 4,
  "nodes": [
    {
      "distance": 1,
      "external": false,
      "id": "dog",
      "resource": "https://example.org/onto/animals/Dog"
    },
    {
      "distance": 2,
      "external": false,
      "id": "animal",
      "resource": "https://example.org/onto/core/Animal"
    },
    {
      "distance": 3,
      "external": false,
      "id": "thing",
      "resource": "https://example.org/onto/core/Thing"
    },
    {
      "distance": 4,
      "external": true,
      "id": null,
      "resource": "https://example.org/external/Root"
    }
  ],
  "start": "puppy"
}
```

The parent chain reaches an external resource after three in-bundle ancestors; `id: null` means there is no local concept for that final node.

### Worked example: `descendants`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle descendants animal
```

```json
{
  "count": 2,
  "nodes": [
    {
      "distance": 1,
      "id": "dog"
    },
    {
      "distance": 2,
      "id": "puppy"
    }
  ],
  "start": "animal"
}
```

The inverse parent traversal discovers Dog and then Puppy without repeated single-hop commands.

### Worked example: `references`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle references animal
```

```json
{
  "count": 1,
  "nodes": [
    {
      "id": "dog",
      "via": [
        "body",
        "x-acme-filler-iris",
        "x-acme-subclass-of"
      ]
    }
  ],
  "start": "animal"
}
```

Three kinds of references from Dog are combined into one returned concept instead of three duplicates.

### Worked example: `compose`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle compose dog
```

```json
{
  "boundary_links": [],
  "composed_topic": "dog",
  "depth": 1,
  "files": [
    "animal.md",
    "dog.md"
  ],
  "start_id": "dog"
}
```

The command copies Dog and Animal into a temporary composed bundle and returns its location (omitted here because it varies). It also writes boundary.json there.

### Worked example: `trust`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle trust dog
```

```json
{
  "id": "dog",
  "is_stale": false,
  "status": "stable",
  "trust_tier": "unverified",
  "verified_current": []
}
```

Dog's missing verification timestamp leaves the current verification list empty: stable does not mean verified.

### Worked example: `lint-links`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/feature-bundle lint-links
```

```json
[
  {
    "id": "source",
    "level": "warning",
    "target": "Target.md",
    "type": "broken_link"
  }
]
```

The feature bundle intentionally links to `Target.md` when the actual name is lowercase; the case mismatch is reported, in addition to orphan findings omitted here.

### Worked example: `verify-sources`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/feature-bundle verify-sources
```

```json
{
  "checked": 5,
  "mismatched": 0,
  "missing": 1,
  "problems": [
    {
      "id": "reports/citations",
      "resource": "../../outside.txt",
      "type": "out_of_root"
    },
    {
      "id": "source",
      "resource": "missing.txt",
      "type": "missing"
    }
  ]
}
```

The source checker finds a missing file and an out-of-root path, while reporting zero hash mismatches. It never reads the out-of-root target.

### Worked example: `bundle-info`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle bundle-info
```

```json
{
  "okf_version": "0.3",
  "title": "Typed-edge fixture bundle"
}
```

Inspect the index metadata to confirm the declared OKF version and title before exploring a bundle.

### Worked example: `manifest`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle manifest
```

```json
{
  "ontologies": [
    {
      "concept_count": 3,
      "resource": "https://example.org/onto/animals"
    },
    {
      "concept_count": 2,
      "resource": "https://example.org/onto/core"
    }
  ],
  "totals": {
    "concept_count": 5,
    "external_import_count": 1,
    "import_count": 3,
    "ontology_count": 2
  }
}
```

Five concepts belong to two ontologies; the manifest also reports each ontology's import lists.

### Worked example: `imports`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle imports animals --closure
```

```json
{
  "closure": true,
  "count": 2,
  "external": false,
  "ontologies": [
    {
      "distance": 1,
      "external": true,
      "resource": "https://example.org/external/vocab/"
    },
    {
      "distance": 1,
      "external": false,
      "resource": "https://example.org/onto/core"
    }
  ],
  "selector": "https://example.org/onto/animals"
}
```

The Animals ontology imports Core and an external vocabulary; the external flag distinguishes the one that cannot be traversed within the bundle.

### Worked example: `conformance`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle conformance
```

```json
{
  "conformant": true,
  "errors": [],
  "warnings": [
    {
      "id": "dog",
      "message": "verified entry missing at"
    }
  ]
}
```

A bundle can conform while still containing warnings; check both rather than using only the boolean.

### Worked example: `computations`

```bash
python -B -m okf_runtime.cli --root tests/fixtures/samples computations
```

```json
[
  {
    "attestable": false,
    "attestation_display": "not attestable",
    "computation_source": {
      "kind": "missing"
    },
    "id": "computations/validate_bundle",
    "parameters": [
      {
        "name": "bundle_path",
        "required": true,
        "type": "string"
      }
    ],
    "runtime": "python",
    "verdict": {
      "ok": false,
      "reason": "computation source is missing"
    },
    "warnings": []
  }
]
```

This fixture names a Python computation but has no resolvable source, so it is not attestable. Listing computations does not run them.

### Worked example: `mcp`

For a smoke check without configuring a host, send a JSON-RPC initialize request on stdin (Bash):

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"docs","version":"1"}}}' | python -B -m okf_runtime.cli mcp --root tests/fixtures/typed-bundle
```

```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","serverInfo":{"name":"okf-runtime","title":"OKF Runtime"}}}
```

This confirms that the stdio server responded to an initialization request; the complete response advertises capabilities and instructions. For an interactive MCP host, see [the MCP guide](../docs/MCP.md).

## Python API

The CLI maps directly to the public API:

```python
from okf_runtime import (
    ancestors,
    bundle_info,
    catalog,
    computations,
    conformance,
    descendants,
    discover,
    imports,
    manifest,
    query,
    references,
    show,
    links,
    backlinks,
    graph,
    compose,
    trust,
    lint_links,
)
# verify_sources is not re-exported at the package root:
from okf_runtime.api import verify_sources

records = query("tests/fixtures/samples", type="BigQuery Table", tags="posts")
one = show("tests/fixtures/samples", "bundles/stackoverflow/tables/posts_questions")
```

Available API functions:

- `discover(root=".")`
- `catalog(root=".", include_links=False, cache_dir=None, fields=None, count=False, titles_only=False)`
- `query(root=".", filters=None, cache_dir=None, fields=None, count=False, titles_only=False, **filter_kwargs)`
- `show(root, concept_id, include_body=False, cache_dir=None)`
- `links(root=".", concept_id=None, cache_dir=None)`
- `backlinks(root=".", concept_id=None, cache_dir=None)`
- `graph(root, concept_id, depth=1, resolve_resources=False, cache_dir=None, via=None, path_edges=None)`
- `ancestors(root, concept_id, depth=None, via=None, fields=None, count=False, titles_only=False, cache_dir=None)`
- `descendants(root, concept_id, depth=None, via=None, fields=None, count=False, titles_only=False, cache_dir=None)`
- `references(root, concept_id, depth=1, via=None, fields=None, count=False, titles_only=False, cache_dir=None)`
- `manifest(root=".", cache_dir=None, fields=None, count=False, titles_only=False)`
- `imports(root=".", selector=None, closure=False, count=False, titles_only=False, fields=None, cache_dir=None)`
- `compose(root, topic, output_dir=None, depth=1, min_trust=None, resolve_resources=False, cache_dir=None, path_edges=None)`
- `trust(root=".", concept_id=None, cache_dir=None)`
- `lint_links(root=".", cache_dir=None)`
- `verify_sources(root=".", cache_dir=None)`
- `bundle_info(root=".", cache_dir=None)`
- `conformance(root=".", cache_dir=None)`
- `computations(root=".", cache_dir=None)`

## Cache Behavior

The runtime writes derived files under `.cache/` inside the root, or under the directory passed with `--cache-dir`:

- `manifest.json`
- `metadata.json`
- `links.json`
- `reverse_links.json`

Default `compose` output also goes under the selected cache directory, in `compositions/` (see the `compose` section).

The cache is disposable. Deleting `.cache/` does not delete source knowledge. The next retrieval command rebuilds it automatically.

Cache schema version 4 stores document `is_concept`/`warnings`, the bundle metadata (including the root `okf_version`), and version-dependent derived data, so a v0.2 cache never feeds a v0.3 run and vice versa. The cache also rebuilds when the root `index.md` `okf_version` changes, even if file modification times are unchanged.

Cache freshness uses markdown modification times (plus the root `okf_version` check above). Content hashing and incremental rebuilds are future Phase 2 improvements.

## Current Boundaries

Implemented:

- Filesystem scanning
- Markdown document discovery
- Dependency-free frontmatter extraction for scalars, inline collections, nested mappings, list-of-dicts, and folded scalar continuations
- Metadata catalog and exact-match query
- Forward links and backlinks
- Graph neighborhoods
- Basic composition with boundary reporting
- Link, anchor, parser, and orphan linting
- JSON and YAML-like CLI output
- v0.3 provenance, trust tier, lifecycle, and `okf_version` support (v0.2/unversioned bundles via fallbacks)
- Trust-aware query filters and composition
- `bundle-info`, `conformance`, `computations`, and `verify-sources` checks
- Typed-edge closure (`ancestors`/`descendants`/`references`), output projection (`--fields`/`--count`/`--titles-only`), and ontology `manifest`/`imports`

Not implemented yet:

- Full YAML 1.2 parsing
- Content-hash cache invalidation
- Parallel scanning
- File watching
- Semantic search or embeddings
