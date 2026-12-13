# OKF Runtime (Node.js)

Zero-dependency Node.js (≥ 18) implementation of the OKF Runtime,
behaviorally matching the Python implementation in `../okf_runtime`:
same 14 commands, flags, JSON/YAML output shapes, exit codes, stderr
messages, and on-disk cache schema (a cache written by either
implementation can be read by the other).

## CLI

```sh
node bin/okf-runtime.mjs --root <bundle-or-scan-root> <command>
# or, once installed/linked:
okf-runtime --root <bundle> catalog
```

Global options come before the command: `--root`, `--cache-dir`,
`--format json|yaml`. Commands: `discover`, `catalog`, `query`,
`show`, `links`, `backlinks`, `graph`, `compose`, `trust`,
`lint-links`, `verify-sources`, `bundle-info`, `conformance`,
`computations`. Run with `--help` (or `<command> --help`) for details;
see `../references/USAGE.md` for the full guide.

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
