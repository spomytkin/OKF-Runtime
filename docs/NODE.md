# OKF Runtime on Node.js

Status: **experimental parity port**. The Python implementation
(`okf_runtime/`) remains canonical. The Node implementation in
[`node/`](../node/) exists because Node is present in many agent
environments where Python may not be, or where installing Python
packages is friction: a zero-dependency Node package lets those
agents consume OKF bundles with no additional installs.

It is published on npm as [`okf-runtime`](https://www.npmjs.com/package/okf-runtime): `npx -y okf-runtime --root <bundle> catalog`, or `npx -y okf-runtime mcp --root <bundle>` for the MCP server (see [MCP.md](MCP.md)). Running from a clone also works (below).

## Requirements

- Node.js ≥ 18
- No npm dependencies — nothing to install

## Running from a clone

```sh
git clone https://github.com/spomytkin/OKF-Runtime.git
cd OKF-Runtime/node

# CLI (global options come before the command)
node bin/okf-runtime.mjs --root <bundle-or-scan-root> catalog
node bin/okf-runtime.mjs --root <bundle> query type=Metric
node bin/okf-runtime.mjs --help
```

Or link the `okf-runtime` bin into your PATH:

```sh
cd OKF-Runtime/node && npm link
okf-runtime --root <bundle> catalog
```

As a library:

```js
import { catalog, query, graph } from "okf-runtime";

const records = catalog("path/to/bundle");
const metrics = query("path/to/bundle", { type: "Metric" });
```

See [`node/README.md`](../node/README.md) for the library API and
[`references/USAGE.md`](../references/USAGE.md) for the full command
guide — it applies unchanged, because the surface is identical.

## Parity with the Python implementation

The port aims for behavioral parity, not improvement: same 14
commands (`discover`, `bundle-info`, `catalog`, `query`, `show`,
`links`, `backlinks`, `graph`, `compose`, `lint-links`, `trust`,
`conformance`, `verify-sources`, `computations`), same flags, same
JSON/YAML output shapes, same exit codes and stderr messages, and
the same on-disk cache schema (schema_version 4) — a cache written
by either implementation can be read by the other.

Known Python quirks are matched deliberately, including
outside-root links reported with `external=false` and compose
cache behavior. Fixes for those belong in both implementations
together, not in Node alone.

Parity is verified with a 121-case harness running both CLIs
against the repo fixtures (all 14 shared commands, JSON and YAML
formats, compose output trees, exit codes, stderr, plus a
narrow-terminal wrapping case): **121/121 identical**, with three
main-usage cases compared by exit code only because the Node-only
`mcp` command appears in Node's usage/help command list (see
`node/test/parity/README.md`).
Beyond the harness, output was byte-identical on the full FIBO OKF
bundles (3,037-class tiered and 4,245-concept complete variants)
across the read commands, and the zero-dependency YAML frontmatter
parser matched the Python parser on 8,657 real bundle files.

## MCP server (Node-only)

`okf-runtime mcp --root <bundle>` (or `--root <bundle> mcp`) runs a
read-only MCP server over stdio: 13 `okf_`-prefixed tools mapping
the read commands (`compose` excluded to keep the read-only
guarantee), concepts as `okf://concept/<id>` resources, dual-era
protocol support (legacy `initialize` and modern 2026-07-28
stateless). Hand-rolled JSON-RPC, zero dependencies, Node ≥ 18.
See [MCP.md](MCP.md).

## Known limitations

- Integer-like metadata/concept keys can reorder vs Python dict
  order (visible in YAML-dump key order only; JSON output is
  key-sorted in both).
- Unicode-digit numeric scalars are treated as strings; Unicode
  casefold/slugify/whitespace handling is approximated (the
  case-insensitive `title=` filter uses this approximation: exact
  for ASCII/Latin-1 and common special cases like `ß`→`ss`, with
  residual differences from Python `str.casefold()` possible on
  rarer code points).
- Unhandled-error traceback text differs (exit code 1 in both).
- `~user` expansion works only for the current user.
- Windows paths are untested.
- Cache loading uses native `JSON.parse` with exact Python
  int/float/big-int semantics preserved (numbers are re-parsed from
  their source literals when present). On Node versions without
  `JSON.parse` reviver source access, a cache containing numeric
  frontmatter values falls back to the slower Python-semantics
  parser; results are identical either way.

## Tests

```sh
cd node && npm test   # node --test, 35 tests
```

## Decisions (2026-12-13)

- Published on npm under the unscoped name `okf-runtime`.
- `SKILL.md` offers both invocations; the agent chooses whichever
  runtime the environment already has.
- Versioning is lockstep with the Python package and the skill;
  `scripts/check_versions.py` gates `node/package.json` too.
