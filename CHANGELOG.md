# Changelog

## Unreleased

Follow-ups to 0.5.0.

### Fixed

- Export `verify_sources` from `okf_runtime` alongside the other public API functions (#19).

### Documentation

- Add runnable worked examples and real output excerpts for every runtime CLI command (#22).

## 0.5.0 — 2026-12-20

Closure, projection, and ontology manifest/imports; MCP grows
13 → 18 tools; OKF → Neo4j export recipe; `compose` cache-directory
fix. Python remains canonical; versions move in lockstep across the
Python package, the Node package, and the skill.

### Added

- Typed-edge closure commands `ancestors` / `descendants` /
  `references` (Python + Node + MCP `okf_ancestors` /
  `okf_descendants` / `okf_references`; 18 MCP tools total): a
  metadata string exactly equal to another concept's `resource`
  IRI is an edge via its key path (provenance subtrees excluded),
  body links are `via=body`, and external IRI parents appear as
  external nodes. Default parent fields end `subclass-of` /
  `subproperty-of` or equal `parent`/`parents`/`broader`;
  `--via` overrides. `references` defines direct referencing
  concepts (all edge types, deduplicated, depth 1 by default).
- Output projection: `--fields a,b,c` / `--count` /
  `--titles-only` on `catalog` and `query`, `--count` /
  `--titles-only` (plus `--fields` on closure) on
  `ancestors`/`descendants`/`references`/`imports`, and
  `fields`/`count`/`titles_only` MCP arguments. Precedence:
  count > titles-only > fields > `--short`.
- In-process index memoization for long-lived consumers (the MCP
  server, library callers): the loaded index and derived
  typed-edge/ontology views are reused across calls, validated
  against the cache manifest and source mtimes on every call;
  cache-freshness scanning no longer resolves every file path.
- Ontology `manifest` and `imports` commands (+ MCP
  `okf_manifest` / `okf_imports`, with `fields`/`count`/
  `titles_only` projection): ontologies derived from
  concepts' `sources[].resource` grouping, imports from
  `*-imports` / `imports` metadata, trailing-slash-insensitive
  matching, external ontologies marked and closure stopping
  there; counts exclude the start ontology. Bundles declaring
  no ontology sources get an empty list plus an explicit note.
- OKF → Neo4j export recipe (`examples/neo4j/export_neo4j.py`,
  `docs/NEO4J.md`): derive a disposable Neo4j query index from any OKF
  bundle — bundle stays source of truth in git, graph is re-derivable.
  Stdlib-only Python, parameterized HTTP load (`--load-url`) or
  generated Cypher file for `cypher-shell` (no Bolt driver, no n10s),
  idempotent re-import with optional `--prune` exact-mirror refresh.
  Trust tier / status / stale_after / provenance carried as node
  properties; external IRI targets preserved as `External` nodes;
  ontology `IMPORTS`/`DEFINED_IN` derived from sources/imports
  frontmatter. Verified on the FIBO bundle (4,245 concepts → 16,269
  edges; FinancialInstrument descendants 615, CommercialLoans import
  closure 71).
- PyPI publishing for the Python package (`okf-runtime`), via
  trusted publishing (`.github/workflows/pypi-publish.yml`, OIDC,
  no API token): the first release (0.4.0, matching npm) was
  published by manual dispatch; GitHub releases publish
  automatically after that. `uvx okf-runtime mcp --root <bundle>`
  / `pip install okf-runtime` work with no clone. The wheel
  intentionally excludes `SKILL.md` and `references/` (the skill
  installs from this repository).
- MCP Registry listing (`server.json`) now advertises the PyPI
  package (`uvx`) alongside the npm package (`npx`), and the
  README gains a PyPI badge next to the npm badge.
- `mcp-name: io.github.spomytkin/okf-runtime` ownership marker
  (HTML comment) in the README, required by MCP Registry
  validation of the PyPI package.

### Fixed

- `compose` without `--output-dir` now writes under the selected
  cache directory (`<cache-dir>/compositions/okf-compose-<id>`)
  instead of always writing `<root>/.cache/compositions/` and
  ignoring `--cache-dir` (#21). Python fix by @rajvveer (#38);
  the Node port mirrors it, with a parity case covering
  default-output compose. An explicit `--output-dir` still wins,
  and the default (no `--cache-dir`) is unchanged.

## 0.4.0 — 2026-12-19

MCP in both implementations, plus Streamable HTTP. Python remains
canonical; versions move in lockstep across the Python package, the
Node package, and the skill.

### Added

- Read-only MCP server in the Python implementation
  (`okf mcp --root <bundle>`, stdio, stdlib only), at parity with
  the Node server: 13 `okf_`-prefixed tools mapping the read
  commands (`compose` excluded), concepts as `okf://concept/<id>`
  resources, dual-era protocol support (legacy `initialize` and
  modern 2026-07-28 stateless), per-session temp cache so the
  bundle is never written. Hand-rolled JSON-RPC mirroring
  `node/src/mcp/` — no SDK, no new dependencies (issue #27). See
  `docs/MCP.md`. The MCP Registry listing still advertises only
  the npm package; a Python registry package waits on a PyPI
  publish.
- Streamable HTTP MCP transport in the Node implementation
  (`okf mcp --root <bundle> --http [host:port]`, default
  `127.0.0.1:8765`, endpoint `POST /mcp`): hand-rolled, zero
  dependencies, dual-era (modern stateless with routing-header
  validation; legacy `Mcp-Session-Id` sessions), bearer token
  always required (generated and printed to stderr unless
  `--http-token` / `OKF_MCP_TOKEN` is set), Origin/Host
  validation, JSON responses with SSE for progress. TLS/OAuth
  are left to a reverse proxy. Both implementations also gain
  three prompts (`answer-with-citations`, `trust-audit`,
  `compare-concepts`), `completion/complete` concept-id
  completion, progress notifications, and modern-era
  `resultType` + cache hints. See `docs/MCP.md`.

## 0.3.1 — 2026-12-13

Node.js implementation, MCP server, and npm publication. Python
remains canonical; versions move in lockstep across the Python
package, the Node package, and the skill.

### Added

- Node.js implementation (`node/`, zero dependencies, Node ≥ 18)
  behaviorally matching the Python CLI — same commands, flags,
  output, and exit codes, cross-readable cache — with a
  Python-vs-Node parity harness in CI; agent's-choice runtime
  guidance in `SKILL.md` (Python 3.10+ or Node 18+, whichever the
  environment has).
- Read-only MCP server in the Node implementation
  (`okf-runtime mcp --root <bundle>`, stdio): 13 `okf_`-prefixed
  tools mapping the read commands (`compose` excluded), concepts as
  `okf://concept/<id>` resources, dual-era protocol support (legacy
  `initialize` and modern 2026-07-28 stateless). See `docs/MCP.md`.
  `server.json` is prepared for the MCP Registry but not submitted.
- npm package [`okf-runtime`](https://www.npmjs.com/package/okf-runtime):
  `npx -y okf-runtime --root <bundle> <command>` for the CLI,
  `npx -y okf-runtime mcp --root <bundle>` for the MCP server.

### Changed

- `query title=<value>` matches without regard to case, so a camel-case
  title finds a bundle which stores the lowercase label. Every other
  filter stays case-sensitive. (Python and the Node port alike.)
  Thanks to @Beehtrix for the fix (#23, closing #20) — the project's
  first external contribution.

## 0.3.0 — 2026-12-13

First tagged release. OKF v0.3 consumer support per
`references/OKF-Version-0.3-min.md`; acceptance criteria are the migration
checklist in `references/OKF-DELTA-0.2-to-0.3.md` (minus the Generator
item). Fourteen CLI commands (`discover`, `bundle-info`, `catalog`,
`query`, `show`, `links`, `backlinks`, `graph`, `compose`, `lint-links`,
`trust`, `conformance`, `verify-sources`, `computations`), an Agent Skill
(`SKILL.md`) that drives them, and install scripts for the skill.
Python-only, stdlib-only, Python 3.10+; no PyPI package yet — install
from git (see `INSTALL.md`).

### Added

- Repository hygiene: Claude Code plugin manifests
  (`.claude-plugin/plugin.json` + `marketplace.json`, so the repo can be
  added as a plugin marketplace), `CODE_OF_CONDUCT.md`, `SECURITY.md`,
  issue forms and a PR template, completed `.gitignore`, full
  `pyproject.toml` metadata (classifiers, keywords, project URLs, SPDX
  license expression; empty `eval` extra removed), README badges, and a
  version-consistency CI gate (`scripts/check_versions.py`) requiring
  `pyproject.toml`, `SKILL.md`, the plugin manifests, `CHANGELOG.md`, and
  any release tag to agree on the version.

- Install scripts for the Agent Skill: `install.sh` (macOS/Linux,
  tested end-to-end) and `install.ps1` (Windows PowerShell; not yet
  verified on a real Windows machine), plus `INSTALL.md`. They check
  Python 3.10+ and git, clone or update a managed checkout, link it
  into the agent's skills directory as `okf-runtime`, and verify the
  CLI runs (PR #12, merged 2026-12-12).
- Skill guidance in `SKILL.md`: coverage-first answering with scoped
  counts, the bundle-boundary workflow, `lint-links` triage, named
  query recipes, the `tags=` (not `tag=`) field-name rule, and the
  compose cache-directory gotcha (PR #10, merged 2026-12-13), plus the
  rule to cite the trust tier whenever an answer rests on an
  `unverified` concept (PR #13, merged 2026-12-13).
- Lookup-conventions guidance in `SKILL.md` and `references/USAGE.md`
  (exact, case-sensitive matching; lowercase label titles; typed
  relation fields; no catalog dumps after a title miss), from the
  December 2026 FIBO evaluation rounds — see
  `docs/TESTING-ON-FIBO.md`.

- `computations` records now carry a `verdict` object, `{ok, reason}`:
  `ok` is true only when the computation is attested, and `reason` names
  the missing piece otherwise (no runtime, no attester, or a missing
  computation source).
- Angle-bracket link destinations are matched as one unit, so targets
  with spaces and a `)` inside `<...>` parse correctly
  (`[x](<my file (1).md>)`, `[x](<https://a/b>)`); the same applies to
  reference-style link definitions.

- Documentation: v0.3 support documented across `README.md`,
  `references/USAGE.md`, and `docs/` (PR #11); a "Tested on the FIBO
  bundle" README section and `docs/TESTING-ON-FIBO.md`, the evaluation
  article behind the skill guidance (PR #14); root `CONTRIBUTING.md`
  listing contribution areas and roadmap items (PR #15).
- `okf bundle-info` / `api.bundle_info()`: root `index.md` metadata
  (`okf_version`, `title`, `description`, `license`, other root keys);
  `license_path` when the license value is a path.
- `okf conformance` / `api.conformance()`: the two §11.1 rules on v0.3,
  plus the v0.2 "type required" error on legacy bundles. Rule 2 covers
  the §8/§9 reserved-file checks: a subdirectory `index.md` or any
  `log.md` must have no frontmatter, and `log.md` date headings must be
  ISO 8601 `YYYY-MM-DD`.
  Output `{conformant, errors, warnings}`.
- `okf computations` / `api.computations()`: Attested Computation discovery
  with the §10.3 locator (file → first fenced block under a `Computation`
  heading → missing), validated parameters, `attestable`, and
  `attestation_display`: `attested` only when `runtime`, `attester` and a
  resolvable computation source are all present, `not attested` when
  attestable but no attester, `not attestable` when the runtime is missing
  or the source is missing (no runs happen here).
- `--path-edges` / `--no-path-edges` for `graph` and `compose`
  (`argparse.BooleanOptionalAction`): path-field edges
  (`resource`, `sources[].resource`, `computation`, `executor.resource`,
  `attester.resource`, `superseded_by`) with `via="<field path>"`.
- Trust surface: `verified_current` and `verified_history` (tier computed
  only from current events), `stale_after_malformed`, `superseded_by_id`,
  and catalog `is_current` (`status == "stable"`).
- `Document.warnings` (malformed timestamps, entries missing a REQUIRED key,
  custom YAML tags), surfaced in catalog records, `lint-links`
  (`parse_warning`) and `conformance` on v0.3 bundles.
- Reference-style links (`[text][label]`, collapsed `[text][]`, shortcut
  `[text]`); `[[wikilinks]]` stay ignored; links to assets/dirs/non-concepts
  are valid, not broken. Angle-bracketed link destinations (`<...>`) are
  stripped before the scheme check, so `[x](<https://a/b>)` is external
  (CommonMark); a `.md` without frontmatter is a non-concept, not an
  error, on v0.3 bundles (conformance and lint).
- `okf_runtime/spec.py` (`parse_okf_version`, `is_legacy`),
  `okf_runtime/timestamps.py` (`parse_instant`, `now`), and
  `okf_runtime/paths.py::resolve_path` — one resolver for links and path
  fields (URI scheme → bundle root → containing file's directory,
  percent-decoded, case-sensitive, `#fragment` stripped).
- Cache schema version 4: caches `is_concept`/`warnings`, bundle metadata,
  and version-dependent derived data; rebuilds when the root `index.md`
  `okf_version` changes, and older caches rebuild automatically.
- `tests/fixtures/v03-bundle/` (one minimal case per checklist item),
  legacy twins `v03-legacy-bundle` / `v03-unversioned-bundle`, and
  `tests/test_v03.py` (23 named `test_v03_<item>` tests).

### Changed

- Path resolution caches directory listings and per-path results within a
  single `verify-sources` / `computations` run, so repeated case-sensitive
  lookups do not re-list directories.

### Changed (gated — legacy bundles keep v0.2 behaviour)

- Bare path fields resolve from the containing file's directory; on legacy
  bundles they retry from the bundle root (§6.2, §12.1). Body links never
  retry from the root.
- The v0.1 `timestamp` → `generated` fallback applies on legacy only.
- A `.md` without frontmatter or a non-empty `type` is a non-concept on
  v0.3 (excluded from catalog/query/trust/graph; `lint-links` reports
  `{"type": "non_concept"}` as a warning); on legacy it keeps the v0.2
  "type required" error and stays a concept.
- Path-field graph edges default ON for v0.3, OFF for legacy.
- `lint-links` warnings (`parse_warning`, `reserved_frontmatter`) and the
  subdirectory `index.md` / `log.md` frontmatter warning are v0.3-facing;
  legacy lint output is unchanged.

### Changed (not gated — clarification/erratum or consumer MUST)

- Trust tier is computed only from current verification events
  (`verified[].at >= generated.at`, or `generated` absent); events missing
  `by` or `at` are ignored, with a warning. A `generated` entry without
  `at` means all events are current (documented choice).
- Staleness compares instants (`now >= stale_after`); an unparseable
  `stale_after` is never fresh (`is_stale=True`, `stale_after_malformed=True`).
- `verify-sources` on v0.3 does not flag a `sources[].resource` as missing
  when it looks like a scope descriptor (not `/`-, `./`- or `../`-prefixed
  and no file extension).
- `compose` follows the `superseded_by` chain from deprecated concepts
  (cycle-safe, max 10 hops) and includes the replacement.

### v0.2 result changes

- `tests/fixtures/samples`: `concepts/deterministic_retrieval` and
  `concepts/trust_and_provenance` change trust tier `human-reviewed` →
  `unverified`. Their `verified` entries lack `at` (the over-indented
  `at:` line folds into the `by` value), so under the §5.3 current-event
  rule the events are dropped. Trust summary: `human-reviewed` 18 → 16,
  `unverified` 7 → 9; the two concepts leave the
  `trust_tier=human-reviewed` query. No other golden file changes.
