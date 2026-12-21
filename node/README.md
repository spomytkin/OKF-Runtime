# OKF Runtime (Node.js)

<!-- mcp-name: io.github.spomytkin/okf-runtime -->

Zero-dependency Node.js (≥ 18) implementation of the OKF Runtime,
behaviorally matching the Python implementation in
[spomytkin/OKF-Runtime](https://github.com/spomytkin/OKF-Runtime):
same 20 commands (including `mcp`, a read-only MCP server over
stdio, plus Node-only Streamable HTTP via `mcp --http`), flags, JSON/YAML output shapes, exit codes, stderr
messages, and on-disk cache schema (a cache written by either
implementation can be read by the other) (see
[docs/MCP.md](https://github.com/spomytkin/OKF-Runtime/blob/main/docs/MCP.md)). The Python implementation
is canonical; this is a parity port for environments where Node.js is
already present. See
[docs/NODE.md](https://github.com/spomytkin/OKF-Runtime/blob/main/docs/NODE.md)
for status and limitations.

## Quickstart

No install needed:

```sh
npx okf-runtime --root <bundle-or-scan-root> catalog
npx okf-runtime --root <bundle> query type=Metric
npx okf-runtime --help
```

Or install globally: `npm install -g okf-runtime`, then run
`okf-runtime ...`.

## CLI

From a clone of the repository:

```sh
node bin/okf-runtime.mjs --root <bundle-or-scan-root> <command>
# or, once installed/linked:
okf-runtime --root <bundle> catalog
```

Global options come before the command: `--root`, `--cache-dir`,
`--format json|yaml`. Commands: `discover`, `catalog`, `query`,
`show`, `links`, `backlinks`, `graph`, `ancestors`, `descendants`,
`references`, `compose`, `trust`, `lint-links`, `verify-sources`,
`bundle-info`, `manifest`, `imports`, `conformance`,
`computations`, and `mcp` (read-only MCP server;
`--root` may also come after it, as MCP hosts are usually
configured: `okf-runtime mcp --root <bundle>`; add `--http
[host:port]` for Streamable HTTP on `POST /mcp`, loopback
`127.0.0.1:8765` by default, bearer token required). Run with `--help`
(or `<command> --help`) for details;
see [references/USAGE.md](https://github.com/spomytkin/OKF-Runtime/blob/main/references/USAGE.md) for the full guide.

Exit codes: `0` on success (an empty query result `[]` is success);
`2` for handled errors (unknown concept, invalid filter, missing
root) and invalid arguments.

## Library

```js
import { catalog, query, graph } from "okf-runtime";

const records = catalog("path/to/bundle");
const metrics = query("path/to/bundle", { type: "Metric" });
const neighborhood = graph("path/to/bundle", "concepts/example", { depth: 2 });
```

camelCase names are primary; snake_case aliases (`bundle_info`,
`lint_links`, `verify_sources`) mirror the Python API. Options use
camelCase keys (`cacheDir`, `includeBody`, `resolveResources`,
`pathEdges`, `outputDir`, `minTrust`, `includeLinks`).

Frontmatter values keep Python's type distinctions where they are
observable: integers are `BigInt`, floats are wrapped in the exported
`PyFloat` class (so `1.0` does not collapse into `1`). Use the
exported `toPlain()` helper to convert results to plain
JSON-friendly JavaScript values.

## Tests

```sh
npm test   # node --test
```
