# OKF Runtime

<!-- mcp-name: io.github.spomytkin/okf-runtime -->

[![CI](https://github.com/spomytkin/OKF-Runtime/actions/workflows/evals.yml/badge.svg)](https://github.com/spomytkin/OKF-Runtime/actions/workflows/evals.yml)
[![npm](https://img.shields.io/npm/v/okf-runtime.svg)](https://www.npmjs.com/package/okf-runtime)
[![PyPI](https://img.shields.io/pypi/v/okf-runtime.svg)](https://pypi.org/project/okf-runtime/)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.spomytkin%2Fokf--runtime-6f42c1.svg)](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.spomytkin/okf-runtime)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/python-3.10%2B-blue.svg)](pyproject.toml)
[![Node.js 18+](https://img.shields.io/badge/node-18%2B-blue.svg)](node/package.json)
[![OKF v0.3](https://img.shields.io/badge/OKF-v0.3-green.svg)](https://github.com/open-knowledge-format/open-knowledge-format)

OKF Runtime is a lightweight, deterministic consumption engine for Open Knowledge Format (OKF) bundles. It is designed to help agents and tools discover, index, and traverse OKF repositories without requiring a database, daemon, or heavy external dependencies.

![OKF Runtime](docs/OKF-Runtime.png)

## Quickstart
Requires Python 3.10+ or Node.js 18+ and nothing else — zero dependencies either way; the two implementations are interchangeable (see [docs/NODE.md](docs/NODE.md)). With Node, no clone is needed: `npx -y okf-runtime --root <bundle> catalog` (published on npm), or serve a bundle to an MCP host with `npx -y okf-runtime mcp --root <bundle>` (see [docs/MCP.md](docs/MCP.md)). With Python, no clone is needed either: `uvx okf-runtime --root <bundle> catalog` or `pip install okf-runtime` (published on PyPI). From a clone:
```bash
git clone https://github.com/spomytkin/OKF-Runtime.git
cd OKF-Runtime
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -e .
```
Verify it works:
```bash
python -m unittest discover -s tests
okf --help
```
Try it on the included sample bundle — no database, daemon, or cloud service:
```bash
okf --root tests/fixtures/samples discover
okf --root tests/fixtures/samples --format yaml query type="BigQuery Table" tags=posts
okf --root tests/fixtures/samples show bundles/stackoverflow/tables/posts_questions
okf --root tests/fixtures/samples --format yaml trust
```
For a compact worked example with just one matching concept, run these from a clone (no installation needed):

```bash
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle query title=Dog --fields id,title
python -B -m okf_runtime.cli --root tests/fixtures/typed-bundle ancestors puppy
```

The query returns `[{"id": "dog", "title": "Dog"}]`; the closure reports four ancestors, including the external root. See [worked examples for every command](references/USAGE.md#worked-examples) for the real output and what each result tells you.

Or use it as a library — the CLI is a thin wrapper around the same API:
```python
from okf_runtime import query, show
records = query("tests/fixtures/samples", type="BigQuery Table", tags="posts")
one = show("tests/fixtures/samples", "bundles/stackoverflow/tables/posts_questions")
```
See `references/USAGE.md` for every command (`discover`, `catalog`, `query`, `show`, `links`, `backlinks`, `graph`, `ancestors`, `descendants`, `references`, `compose`, `trust`, `lint-links`, `verify-sources`, `bundle-info`, `manifest`, `imports`, `conformance`, `computations`) and the full Python API. Closure commands walk typed frontmatter edges transitively in one call, and `--fields` / `--count` / `--titles-only` project `catalog`/`query`/closure output instead of dumping full records — on large bundles prefer those (or the warm MCP server) over per-call CLI processes.

Both implementations also ship a read-only MCP server
(`mcp --root <bundle>`, stdio, zero dependencies — via npm
`npx -y okf-runtime mcp --root <bundle>`, via PyPI
`uvx okf-runtime mcp --root <bundle>`, or from a clone
`python3 -B -m okf_runtime.cli mcp --root <bundle>`): the
18 read commands as `okf_`-prefixed tools, every concept as an
`okf://concept/<id>` resource, and three citation/trust prompts,
with trust tiers surfaced. The Node implementation can also serve
Streamable HTTP (`mcp --root <bundle> --http`, loopback by
default, bearer token required). See
[docs/MCP.md](docs/MCP.md) for host configuration (Claude Code,
Codex, generic) and the protocol-era behavior.

OKF v0.3 is supported; v0.2 and unversioned bundles keep working through the §12.1 fallbacks (bare path fields retry from the bundle root, the v0.1 `timestamp` → `generated` fallback, and the v0.2 "type required" error).

## Install the skill

This repository is also an Agent Skill (`SKILL.md`, `name: okf-runtime`). The install script checks for Python 3.10+ and git, clones or updates the repo, links it into your agent's skills directory as `okf-runtime`, and verifies the CLI runs — no Node, no `pip install`, no admin rights. Re-running it updates the install.

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/spomytkin/OKF-Runtime/main/install.sh | bash
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/spomytkin/OKF-Runtime/main/install.ps1 | iex
```

See [INSTALL.md](INSTALL.md) for other agents (`--agent codex`), manual install, updating, uninstalling, and troubleshooting. If you already have Node.js, `npx skills add spomytkin/OKF-Runtime` works as an alternative installer; the skill then runs on whichever of Python 3.10+ or Node 18+ the environment has (agent's choice — see `SKILL.md`).

## Tested on the FIBO bundle

The runtime and skill were evaluated against FIBO (the financial
industry's formal ontology) converted to OKF — first a 4-concept
Organizations slice and a 78-concept LOAN subset, then the full
conversion (1,369 concepts, later 3,037 tiered classes and 4,245
concepts with properties). Headline results from the grounded
question rounds: 29/29 correct with zero hallucinations on the full
bundle (2026-12-12), and 19/19 on the tiered bundle with agents
citing unverified trust tiers unprompted (2026-12-13). The rounds
also found real defects — coverage gaps, blank-node restriction
fillers, missing property concepts, lookup friction — which drove
fixes in the skill guidance and the converter, each re-tested.
[docs/TESTING-ON-FIBO.md](docs/TESTING-ON-FIBO.md) tells the whole
story with the caveats; the converter is
[fibo-okf-converter](https://github.com/spomytkin/fibo-okf-converter)
and the converted bundles live in
[fibo-okf-bundle](https://github.com/spomytkin/fibo-okf-bundle).
FIBO is one large, real use case; the runtime itself is
domain-generic.

## What it is

- A filesystem-first runtime for OKF markdown bundles
- A deterministic metadata and link graph builder
- A cache-friendly engine for bundle discovery, link analysis, and composition
- A thin, JSON-friendly runtime API for downstream tools and agent integrations
- Provenance, lifecycle, and derived trust signals for OKF v0.3 bundles (v0.2 and unversioned bundles via fallbacks), plus attested-computation discovery and conformance checks

## Why this exists

Most existing OKF tooling focuses on authoring, validation, or enrichment. OKF Runtime focuses on efficient consumption:

- discover bundles and markdown concepts
- parse YAML frontmatter and markdown bodies
- index metadata, tags, and types
- build forward and reverse link graphs
- compose temporary topic bundles without mutating source files
- validate links, anchors, and graph structure
- derive trust tiers and staleness from frontmatter (OKF v0.3 rules; v0.2 bundles keep their behaviour through gated fallbacks)
- discover Attested Computations and report whether each one is attested, without running it
- check a bundle against the OKF conformance rules

## Core design principles

- Deterministic before AI: solve retrieval tasks without consuming LLM context
- Library first: runtime logic belongs in reusable modules, not only CLI wrappers
- Filesystem is source of truth: markdown files remain authoritative
- Zero infrastructure: no database server, no background daemon, no cloud service
- Progressive enhancement: features should layer cleanly from filesystem to CLI to optional agent integrations

## Current focus

The implemented surface (Phases 1 and 1.5, plus OKF v0.3 consumer support) includes:

- filesystem scanner and bundle discovery
- markdown/YAML parser and metadata extraction
- cache-based metadata and link indexes
- graph construction for forward and reverse links
- v0.3 nested frontmatter, provenance, and `okf_version` support: trust tiers (`unverified` / `machine-confirmed` / `human-reviewed`) computed only from current verification events, freshness from `stale_after`, and the `draft` / `stable` / `deprecated` lifecycle with `superseded_by` replacements
- `bundle-info`, `conformance`, and `computations` commands for v0.3 bundle self-description, conformance checks, and attested-computation discovery
- typed-edge closure (`ancestors` / `descendants` / `references`), output projection (`--fields` / `--count` / `--titles-only`), and ontology `manifest` / `imports` (with transitive import closure) derived from `sources[].resource` and `*-imports` metadata
- lightweight CLI commands for discovery, catalog, query, graph, compose, trust, source verification, and linting

## Repository structure

- `okf_runtime/` - runtime library and CLI (including the `okf_runtime.evals` harness)
- `SKILL.md` - the Agent Skill guide agents load
- `install.sh` / `install.ps1` / `INSTALL.md` - skill installers and install guide
- `scripts/` - thin agent-facing entry point
- `references/` - agent-facing usage and specification material
- `docs/` - architecture, decisions, contribution guidance, plans, and evaluation notes
- `examples/` - worked recipes built on bundles (e.g. `examples/neo4j/`)
- `evals/` / `prompts/` - evaluation case data and evaluator prompts
- `tests/` - runtime tests and fixtures

## Documentation

- `SKILL.md` – the agent guide: command reference and answering workflows
- `INSTALL.md` – installing the okf-runtime skill (install scripts, manual install, uninstall)
- `docs/ARCHITECTURE.md` – runtime architecture and goals
- `docs/ADR.md` – architecture decision records
- `CONTRIBUTING.md` – where help is most useful: contribution areas and roadmap
- `docs/CONTRIBUTING_GUIDE.md` – contribution principles and evaluation rules
- `docs/IMPLEMENTATION_PLAN.md` - phased roadmap and acceptance criteria
- `docs/EVALS.md` - cross-framework evaluation harness and Langfuse integration
- `docs/TESTING-ON-FIBO.md` - how the runtime was evaluated, fixed, and re-tested on FIBO bundles
- `docs/NEO4J.md` – deriving a Neo4j query index from an OKF bundle (bundle = source of truth)
- `CHANGELOG.md` - release history, including the v0.3 consumer support in 0.3.0
- `references/OKF-Version-0.3-min.md` – distilled OKF v0.3 specification (default reference)
- `references/OKF-SPEC-Version-0.3.md` – full OKF v0.3 specification
- `references/OKF-DELTA-0.2-to-0.3.md` – migration checklist and compatibility notes
- `references/OKF-Version-0.2-min.md` – legacy OKF v0.2 rules
- `references/USAGE.md` - implemented functionality and command examples

## Agent Skills packaging

Installed under the folder name `okf-runtime` (matching the frontmatter `name`, as the install scripts arrange), this directory is a conformant Agent Skill package. A plain `git clone` lands in a folder named `OKF-Runtime`; rename it or use the installer if your agent requires the folder name to match. The Python implementation lives in `okf_runtime/`, agent-facing material in `references/`, and maintainer documentation in `docs/`.

## Contributing

Contributions should include:

- tests
- documentation
- performance considerations
- rationale for changes

See [CONTRIBUTING.md](CONTRIBUTING.md) for where help is most useful —
good first contributions, known runtime fixes, features, and roadmap items —
and `docs/CONTRIBUTING_GUIDE.md` for contribution principles and
evaluation-specific rules.

## License

MIT — see [LICENSE](LICENSE).
