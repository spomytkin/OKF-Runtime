# Contributing to OKF Runtime

OKF Runtime is a lightweight, deterministic, filesystem-first runtime for
[Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format)
bundles: discover, catalog, query, graph, trust-check, and compose knowledge
with no database and no daemon. Contributions are welcome — code, docs,
example bundles, evaluation question sets, and converters for other sources.

This file lists where help is most useful. Items marked **roadmap** are
direction, not committed work or timelines; open an issue to discuss design
before building anything large.

## Principles

From [docs/CONTRIBUTING_GUIDE.md](docs/CONTRIBUTING_GUIDE.md), which also
covers evaluation-specific rules:

- Deterministic algorithms over LLM reasoning
- Keep dependencies minimal — the runtime is Python standard library only
- Backward-compatible CLI
- Library API first; the CLI wraps it
- No feature should require MCP, and none should require a database
- Prefer composable small modules over monolithic classes

The agent skill text ([SKILL.md](SKILL.md)) is part of the product, not an
afterthought. Guidance changes should come with evidence where possible — a
failing question set, an eval run, a before/after comparison (see
[docs/TESTING-ON-FIBO.md](docs/TESTING-ON-FIBO.md) for how the current
guidance was earned). FIBO is one large real-world use case; the runtime and
its skill stay domain-generic, so examples in SKILL.md must not assume any
particular bundle or domain.

## Getting set up

Requires Python 3.10+. The runtime has no third-party dependencies.

```bash
git clone https://github.com/spomytkin/OKF-Runtime
cd OKF-Runtime
python -B -m unittest discover -s tests   # 60 tests, should all pass
python -m okf_runtime.cli --help          # or: pip install -e .  →  okf --help
```

Releases are tagged on GitHub; the Node package publishes to npm and
the Python package to PyPI (`pip install okf-runtime`, first publish
via the `pypi-publish` workflow dispatch), both by trusted publishing
on release. For development, install from git (see
[INSTALL.md](INSTALL.md) for installing the agent skill).

## Pull requests

- Include tests, documentation updates, performance considerations, and the
  rationale for the change.
- Keep the CLI backward compatible; new behavior goes behind flags or new
  commands.
- Evaluation changes: keep the core runtime dependency-free and the subject
  protocol framework-neutral; expected outputs stay evaluator-side. See the
  evaluation section of
  [docs/CONTRIBUTING_GUIDE.md](docs/CONTRIBUTING_GUIDE.md).
- Questions and design discussion: open a GitHub issue. For anything beyond
  a small fix, an issue first saves rework.

By contributing you agree your work is licensed under the project's
[MIT License](LICENSE).

## Good first contributions

Small, well-scoped, and genuinely useful:

- **Test `install.ps1` on real Windows** and fix what breaks. The PowerShell
  installer is written but has not yet had a real Windows run; INSTALL.md
  says so honestly. Start: `install.ps1`, `INSTALL.md`.
- **Re-export `verify_sources`** from `okf_runtime/__init__.py`. It exists in
  `okf_runtime.api` (and backs the CLI command) but is the one command
  function not exported at package level. Start: `okf_runtime/__init__.py`,
  `tests/`.
- **Case-insensitive title lookup** (or an `--ignore-case` query option).
  Bundle titles are often lowercase labels, and agents repeatedly miss
  `query title=<CamelCase>` lookups, then fall back to dumping the whole
  catalog. Evidence: docs/TESTING-ON-FIBO.md. Start:
  `okf_runtime/metadata.py`.
- **`compose` should honor `--cache-dir` for its default output location.**
  Today composing without `--output-dir` ignores `--cache-dir`, which
  surprises users and agents alike. Start: `okf_runtime/compose.py`,
  `okf_runtime/cli.py`.
- **Worked examples in the docs.** One realistic example per command against
  a small bundle would lower the first-success barrier more than any feature.
  Start: `README.md`, `references/USAGE.md`, `tests/fixtures/`.

## Runtime fixes

Known rough edges, mostly around legacy (v0.2 / unversioned) bundles. Each
needs a fixture that reproduces it before the fix:

- **Conformance strictness on legacy bundles** — checks that are correct for
  v0.3 can be over-strict for v0.2 bundles that predate the rules.
- **Outside-root links** reported with `external=false` when they leave the
  bundle root; classification should distinguish in-bundle, out-of-bundle,
  and truly external targets.
- **v0.2 lint classification** in `lint-links` — legacy bundles get findings
  phrased for v0.3 concepts.
- **Duplicate node IDs in `graph`** output for some v0.2 bundles.
- **Cross-bundle traversal** — following links and composing across bundle
  boundaries is limited today; agents hit the boundary and stop.

## Features

- **Transitive-closure command** (reachability / imports closure). Answering
  "what does X transitively import or depend on" currently takes one CLI
  call per hop — 80 calls in one measured case. A `closure`-style command
  over the existing graph would collapse that to one. Start:
  `okf_runtime/graph.py`, `okf_runtime/api.py`.
- **Read-only MCP server** wrapping the existing API — no duplicated logic,
  and nothing in the runtime may come to require it. This is Phase 3 of
  [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md); discuss design
  in an issue first.
- **Release packaging**: done for npm and PyPI (trusted publishing on
  GitHub release). Decided: the PyPI wheel does not carry `SKILL.md`
  and `references/` — the skill installs from this repository via
  skills tooling, and nothing reads those files from site-packages.
- **Skill discovery layout**: a `skills/okf-runtime/` layout so
  `gh skill install` finds the skill (it does not discover a root
  `SKILL.md`), and plugin manifests (`.claude-plugin/`). Layout changes
  affect the install scripts, so design first.
- **CI hardening**: lint, type checking, and coverage in CI (today CI runs
  tests and evals), cross-platform runs, and performance benchmarks on a
  large bundle. Start: `.github/workflows/`.

## Roadmap

Direction from [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) —
not commitments, no timelines. Issue discussion welcome on all of it:

- **Phase 2 — performance**: incremental indexing, parallel scanning, file
  watching, content hashing.
- **Phase 3 — MCP**: the read-only server above, wrapping the Runtime API.
- **Phase 4 — optional semantic search**: embeddings and hybrid retrieval,
  which must remain optional and must not compromise determinism of the core.
- **Node implementation**: on the maintainer's roadmap; the runtime is
  Python-only for now. A design discussion issue is the right first step.

## Ecosystem contributions

- **Example bundles in other domains.** FIBO (finance) is the large worked
  example; small, well-formed bundles from other fields make the runtime
  easier to evaluate and adopt.
- **Converters from other sources** to OKF, following the pattern of the
  [FIBO converter](https://github.com/spomytkin/fibo-okf-converter):
  pinned source, provenance manifest, validation on every build.
- **Evaluation question sets** for new bundles or domains, in the style of
  [docs/EVALS.md](docs/EVALS.md) and
  [docs/TESTING-ON-FIBO.md](docs/TESTING-ON-FIBO.md): gold answers recorded
  from the source before any agent runs, boundary questions included.
