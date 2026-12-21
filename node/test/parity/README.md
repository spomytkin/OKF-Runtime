# OKF Runtime Python-vs-Node parity harness

Zero-dependency Node script (`run-parity.mjs`, Node ≥ 18) + case list
(`cases.json`, 155 cases) comparing the Python CLI
(`python3 -B -m okf_runtime.cli`) against the Node port
(`node node/bin/okf-runtime.mjs`) on the repo's own fixtures
(`tests/fixtures/`). Nothing here edits the checkout; both CLIs run from
isolated temp working directories with separate `--cache-dir` and compose
output dirs per case per implementation, so the fixture tree is never
written to.

## How to run

From the repo root (the harness defaults the repo root to `../../..`
relative to itself; `--repo` overrides for another checkout):

```sh
# Full parity run (exit 1 if any case differs, or Node CLI is missing)
node node/test/parity/run-parity.mjs

# Capture Python goldens into golden/ (skips Node; exit 0
# if Python met every case's expectExit)
node node/test/parity/run-parity.mjs --golden-only

# Parity run that also refreshes goldens
node node/test/parity/run-parity.mjs --capture-golden

# Subset / other checkout / other Node entry point
node node/test/parity/run-parity.mjs --only 'graph-v03'
node node/test/parity/run-parity.mjs --repo /path/to/OKF-Runtime --node-cli /path/to/okf-runtime.mjs
```

Flags: `--cases`, `--golden-dir`, `--python <exe>`, `--timeout <ms>`
(default 30000 per invocation), `--allow-missing-node`, `--keep-temp`,
`--verbose`. Exit codes: `0` all compared cases pass and Python met every
`expectExit`; `1` any parity/expectation failure (or Node missing in a
plain parity run); `2` harness misuse.

Output: per-command pass/fail/node-missing/python-expectation table, then
for each failure up to 8 concise diffs (`stdout $.path: python=… node=…`,
stderr/exit-code/compose-tree diffs likewise). A `python-expectation`
failure means the case itself is wrong or Python behavior changed — it is
reported separately from Node parity failures so a bad case never silently
passes as "both errored".

## The `mcp` command

Both CLIs expose `mcp`, a read-only MCP server over stdio (see
`docs/MCP.md`), so the main usage/help command lists match and
`cli-help`, `error-unknown-command`, and `error-invalid-format` are
compared in full like every other case. (They were exit-code-only
while `mcp` was Node-only.) Streamable HTTP (`mcp --http`) is
Node-only by design (Stage 1, 2026-12-19), so `cli-help-mcp` —
whose Node help lists `--http`/`--http-token`/`--http-allow-host`
— and `error-mcp-http-invalid-address` are exit-code-only: the
documented divergence is the help/error text, not the exit code.
`error-mcp-format-yaml` and `error-mcp-missing-root` still compare
in full. The MCP wire protocol itself (a long-lived stdio session,
not a one-shot CLI invocation) is covered by the mirrored MCP
suites `node/test/mcp.test.mjs` and `tests/test_mcp.py`, and the
HTTP transport by `node/test/mcp-http.test.mjs`, not by this
harness.

## What is compared

For each case, identical argv (global `--root/--cache-dir/[--format]`
prepended by the harness, or verbatim `rawArgs` for CLI-level errors):

- exit code — against the case's `expectExit` and against the other side;
- stderr — exact text after normalization;
- stdout — parsed and deep-diffed when both sides emit JSON (object key
  order irrelevant, **array order significant**: deterministic ordering is
  part of the contract), exact text otherwise (YAML output, error cases);
- compose side effects — output file list, copied `.md` contents verbatim,
  and `boundary.json` parsed + deep-diffed.

Both processes get `TZ=UTC` (so a midnight boundary can't flip `is_stale`
between the two sequential runs), `PYTHONPATH=<repo>`, and
`PYTHONDONTWRITEBYTECODE=1` / `-B` (no `.pyc` writes into the clone).

## Normalizations (complete list)

Only environment/nondeterministic values are normalized; everything else
must match byte-for-byte (text) or value-for-value (JSON).

| # | Normalization | Justification |
|---|---|---|
| N1 | Per-implementation temp paths → `<CACHE>`, `<OUT>`, `<WORK>`, `<MISSING>`, `<TMP>` | Different by construction: each implementation gets its own temp cache/compose/cwd dirs (compose `output_dir`, missing-root error messages embed them). |
| N2 | Absolute repo checkout path → `<REPO>` | Same for both sides in a run, but `discover`/`compose` embed absolute roots; normalizing makes goldens portable across machines/checkouts. Bundle-relative paths are untouched. |
| N3 | `okf-compose-<32 hex>` → `okf-compose-<UUID>` | Default compose output dir is a uuid4. No current case uses it (all pass `--output-dir`, also because the default writes under `<root>/.cache/`); kept for future cases. |
| N4 | `(choose from 'a', 'b')` → `(choose from a, b)` | CPython argparse changed invalid-choice lists from `repr()` to `str()` (gh-86357, backported to 3.12): Python 3.12.3 prints quoted choices, CI's 3.12.16 unquoted. The Node CLI matches current CPython (unquoted); this normalization keeps the harness green against older Pythons. Genuinely environment-dependent — the Python patch version decides. |

Explicitly **not** normalized: stderr wording and quoting (except N4
above), YAML formatting,
array order, derived fields (`trust_tier`, `is_stale`, …). Note `is_stale`
depends on the current date — sound within a parity run, but goldens can
legitimately change when a fixture crosses its `stale_after` date; that is
a signal to re-capture, not a Node bug. No timestamps are stripped: if an
implementation starts emitting run-time timestamps, the harness will (and
should) flag it.

## Case coverage (155 cases)

By command: discover 4, catalog 19, query 22, show 11, links 5,
backlinks 4, graph 15, ancestors 8, descendants 2, references 3,
compose 10, trust 10, lint-links 3, verify-sources 7, bundle-info 5,
manifest 2, imports 8, conformance 5, computations 4, plus 8 raw-CLI
cases (`--help`, invalid `--format`, unknown command, the `mcp` CLI
surface — help, `--format` rejection, fail-fast root, Node-only
`--http` invalid address — and one narrow-terminal case,
`cli-help-compose-narrow`, per-case `env: COLUMNS=60` applied to
both CLIs, pinning usage/help wrapping at narrow widths). All 20
shared commands covered at the CLI level;
the MCP wire protocol is covered by `node/test/mcp.test.mjs` and
`tests/test_mcp.py`.

By root: `samples` 56, `typed-bundle` 28, `feature-bundle` 18,
`v03-bundle` 22, `v03-legacy-bundle` 8, `v03-unversioned-bundle` 5,
`v02-income-statement` 8, `source-digest-cache` 3, `golden-v02` 3
(JSON-only dir: empty catalog/discover), fixtures parent dir 1
(`discover`), missing root 2, root-is-a-file 1.

Variations include: `catalog --short/--verbose/--short --verbose` and
`--fields/--count/--titles-only` projection on catalog/query/closure/
imports; ancestors/descendants/references depth, `--via` suffix
matching, external ancestors, unknown concept; manifest/imports
selector, closure, external, ambiguous/unknown selector errors;
query `type=`/`tags=`/combined, singular `tag=`, `trust_tier=`,
`status=`+`stale=`, invalid `stale=` value, no filters, nested selector
`relations[kind=depends_on].target=`, literal dotted key `literal.key=`,
scalar-tag `tags=a, b` vs `tags=a`; `show --body`, `.md`-suffix id,
space-in-id, reserved `index`; links/backlinks all + per-concept +
unknown; graph depth 0/1/2/negative, `--resolve-resources`, `--via`,
`--path-edges`/`--no-path-edges` across v0.3/legacy/unversioned;
compose topic resolution (exact id, substring+exact-suffix, ambiguous,
unknown), `--depth`, `--min-trust`, `--resolve-resources`,
deprecated→replacement; trust summary/per-concept; 3 `--format yaml`
cases; 15 expected-exit-2 cases (unknown concept/topic, ambiguous topic,
negative depth, missing root, root-is-file, invalid filter, malformed
filter path, unknown command, invalid `--format`, invalid `--min-trust`).

Concept IDs, types, and tags were taken from the fixture files and
`references/USAGE.md` (e.g. `bundles/stackoverflow/tables/posts_questions`,
`concepts/okf_runtime`, `source`, `concepts/paths`, `income-statement`).

## Python quirks the Node port must match (found by reading the source)

These are pinned by cases above; several are easy to "fix" accidentally:

1. **KeyError quoting**: unknown concept/topic errors print with surrounding
   single quotes — `'Unknown concept: x'` — because `cli.py` prints
   `str(KeyError)`. ValueError errors (invalid filter, ambiguous topic,
   negative depth) print unquoted.
2. **links/backlinks unknown concept → `[]`, exit 0**, while
   show/graph/trust unknown concept → exit 2. Reserved `index` is unknown
   to `show`/`trust`.
3. **Query never errors on unknown keys/values**: `tag=posts`, unknown
   tags, and even `stale=banana` return `[]` exit 0; `query` with no
   filters returns everything. Only a filter without `=` or a malformed
   metadata path (`foo[bar=x`) is exit 2.
4. **catalog records carry `okf_version`** (when declared) but **query
   records do not**; `catalog --short` keeps it, `--short --verbose`
   silently drops the verbose links.
5. **Legacy compat stripping is uneven**: catalog/query strip
   `warnings`/`is_current` and per-concept trust strips
   `verified_current`/`verified_history`/`stale_after_malformed`/
   `superseded_by_id` on legacy bundles — but **`show` does not strip**.
6. **argparse surface**: prog name is hardcoded `okf`; invalid
   command/`--format`/`--min-trust` print argparse usage to stderr, exit 2;
   `--help` exit 0. Byte-matching argparse text in Node is the hardest
   part of stderr parity. Usage/help wrapping matches argparse at
   narrow widths too (pinned by `cli-help-compose-narrow` at
   COLUMNS=60; verified identical at 40/50/60/70/80). Two things
   vary: invalid-choice quoting across CPython patch versions
   (normalization N4; the Node CLI prints choices unquoted, like
   current CPython). Main and subcommand usage/help text
   (`cli-help`, `cli-help-mcp`, `error-compose-min-trust-invalid`)
   matches in full, except `mcp --help`, which lists the
   Node-only `--http` options in Node only (exit-code-only case).
7. **Compose topic resolution** is substring/title/tag matching with an
   exact-suffix tiebreak (`revenue` → `metrics/revenue`), ambiguity is an
   error listing sorted matches; deprecated concepts pull their
   `superseded_by` replacement into the output even past `--depth`/
   `--min-trust` selection.
8. **YAML output is a hand-rolled YAML-like emitter** (`dump_yaml` in
   `cli.py`), not real YAML: scalars containing `:#{}[]`/newline are
   JSON-quoted, empty list/dict renders as an empty line. Compared as
   exact text.
9. `discover` reports the scan root **and** each immediate subdirectory
   containing markdown (nested candidates alongside parents), with
   absolute paths; a markdown-free root returns `[]`.
10. `graph` edges can repeat (one per link, forward and reverse both
    emitted); nodes are sorted, edges are traversal-ordered.

## Goldens

`golden/<case-id>.json` holds the normalized Python result (exit code,
parsed stdout or raw text, stderr, compose tree) plus `golden/index.json`.
Regenerate with `node node/test/parity/run-parity.mjs --golden-only` after
any intentional Python behavior change, and review the diff like a
snapshot test.

CI (`.github/workflows/parity.yml`) runs the full parity comparison —
live Python vs live Node, not against goldens — whenever
`okf_runtime/**`, `node/**`, or `tests/fixtures/**` changes. Goldens are
the reviewable record of what Python did; the CI run is what catches
divergence.
