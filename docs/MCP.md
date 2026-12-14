# OKF Runtime MCP server

A read-only [Model Context Protocol](https://modelcontextprotocol.io)
server for one OKF bundle, built into the Node.js implementation
(zero dependencies, Node ≥ 18). It exposes the runtime's read
commands as MCP tools and every concept as an MCP resource, so an
MCP host (Claude Code, Codex, or any other client) can discover,
query, traverse, and trust-check a bundle without shelling out to
the CLI.

The server is listed in the [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.spomytkin/okf-runtime) as `io.github.spomytkin/okf-runtime`.

The Python implementation has no MCP server; this is a Node-only
command. That is deliberate: Node is present in most agent
environments, and a zero-dependency stdio server needs no install
step beyond Node itself.

## Launch

Both argument grammars work — global options before the command
(CLI style) or after it (how MCP hosts are usually configured):

```sh
okf-runtime --root <bundle> mcp
okf-runtime mcp --root <bundle>
# from a clone:
node node/bin/okf-runtime.mjs mcp --root <bundle>
# via npm (published package):
npx -y okf-runtime mcp --root <bundle>
```

`--root` defaults to the current directory and is validated before
anything is read from stdin: a missing or non-directory root exits
with code 2 and the CLI's error message on stderr, with nothing on
stdout. `--cache-dir <dir>` overrides the derived-index cache
location (see *Read-only guarantee*). `--format` is rejected: the
server speaks JSON-RPC.

One server process serves one bundle root. To serve several
bundles, configure several server entries with different roots.

## Host configuration

Claude Code:

```sh
claude mcp add okf -- npx -y okf-runtime mcp --root /path/to/bundle
```

or in `.mcp.json`:

```json
{
  "mcpServers": {
    "okf": {
      "command": "npx",
      "args": ["-y", "okf-runtime", "mcp", "--root", "/path/to/bundle"]
    }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.okf]
command = "npx"
args = ["-y", "okf-runtime", "mcp", "--root", "/path/to/bundle"]
```

Generic stdio host (same shape as `.mcp.json` above). From a clone,
replace the command with `node` and the first arg with the path to
`node/bin/okf-runtime.mjs`.

## Tools

13 read-only tools, `okf_`-prefixed, mapping the CLI read commands.
Arguments use the CLI's snake_case names; results carry the same
fields as the CLI's JSON output, including `trust_tier`
(`unverified` / `machine-confirmed` / `human-reviewed`), `status`,
and `is_stale` on every concept record — check the tier before
relying on a concept, and surface it when citing one.

| Tool | CLI equivalent | Arguments |
|---|---|---|
| `okf_discover` | `discover` | — |
| `okf_catalog` | `catalog [--short] [--verbose]` | `short?`, `verbose?` |
| `okf_query` | `query key=value …` | `filters?` (object of string values; dotted/selector keys allowed) |
| `okf_show` | `show <id> [--body]` | `concept_id`, `include_body?` |
| `okf_links` | `links [<id>]` | `concept_id?` |
| `okf_backlinks` | `backlinks [<id>]` | `concept_id?` |
| `okf_graph` | `graph <id> [--depth N] …` | `concept_id`, `depth?`, `resolve_resources?`, `via?`, `path_edges?` |
| `okf_trust` | `trust [<id>]` | `concept_id?` |
| `okf_lint_links` | `lint-links` | — |
| `okf_verify_sources` | `verify-sources` | — |
| `okf_bundle_info` | `bundle-info` | — |
| `okf_conformance` | `conformance` | — |
| `okf_computations` | `computations` | — |

Result shaping:

- `structuredContent` is always an object; array results are
  wrapped as `{ "results": [...] }`. No `outputSchema` is
  advertised.
- The text content is byte-identical to the CLI's JSON output for
  the equivalent command (indent 2, sorted keys).
- CLI errors (unknown concept, invalid filter, negative depth, …)
  and argument errors come back as `isError` tool results carrying
  the CLI's error message, so the model can self-correct. An
  unknown tool name is a protocol error (`-32602`).
- All tools advertise `readOnlyHint: true`,
  `destructiveHint: false`, `idempotentHint: true`,
  `openWorldHint: false`.

`compose` is **excluded in v1**: it writes a sub-bundle to disk,
and this server's guarantee is read-only. Use the CLI for compose.

## Resources

Every concept is also a resource:

- URI: `okf://concept/<encoded-id>`, each id segment
  percent-encoded (e.g. `okf://concept/concepts/my%20file`).
  One resource template is advertised:
  `okf://concept/{+conceptId}`.
- `resources/list` is cursor-paginated (page size 100, sorted by
  concept id); entries carry `name` (the id), `title`,
  `description` when the frontmatter has one, and
  `mimeType: text/markdown`.
- `resources/read` returns the raw markdown file (frontmatter
  included), with `_meta` carrying `okf/conceptId`,
  `okf/trustTier`, `okf/status`, and `okf/isStale`.

Prompts are omitted in v1 (no `prompts` capability is advertised).

## Read-only guarantee

No tool or resource writes to the bundle. The runtime's
derived-index cache would normally live at `<root>/.cache`; the MCP
server instead defaults it to a per-session temporary directory
(removed on shutdown), so serving a bundle leaves it
byte-for-byte untouched — safe to point at a read-only checkout.
Pass `--cache-dir <dir>` to reuse a persistent cache (e.g. for
very large bundles, where the first index build is the slow part);
that directory is then the only place the server writes.

## Protocol eras

The server is hand-rolled JSON-RPC 2.0 over stdio
(newline-delimited, no batching; stdout carries protocol messages
only, logging goes to stderr; malformed lines get a parse error
and the server keeps serving; EOF shuts down cleanly). It speaks
both MCP protocol eras, decided per request:

- **Legacy (≤ 2025-11-25):** the `initialize` handshake
  (`2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25` are
  echoed back; anything else is answered with `2025-11-25` and the
  client decides whether to disconnect), then plain requests.
  Requests before `initialize` are rejected (`ping` excepted).
- **Modern (2026-07-28):** stateless. `server/discover` reports
  supported versions, capabilities, and server info; each request
  carries `params._meta` with
  `io.modelcontextprotocol/protocolVersion` (plus client info /
  capabilities). No handshake or session is needed.

Leniency, deliberately narrow: a bare `server/discover` with no
`_meta` is answered, and a missing `clientCapabilities` is
tolerated (this server never calls back into the client).
Everything else is strict — modern `_meta` without a protocol
version is `-32602`, and an unsupported version is `-32022` with
`data: { supported, requested }`.

Era-dependent error codes: resource-not-found is `-32002` in the
legacy era and `-32602` in the modern era.

## Limitations

- stdio transport only; no HTTP, no auth (the host owns process
  launch and the root path is trusted local configuration).
- One bundle root per process; no `compose`, no prompts, no
  subscriptions or list-changed notifications (the bundle is
  re-scanned per call, so results are always current).
- Node-only: the Python CLI has no `mcp` command, so Node's
  `--help`/usage command list intentionally diverges from
  Python's (the parity harness compares those three cases by exit
  code only — see `node/test/parity/README.md`).
- `server.json` at the repo root is prepared for the MCP Registry
  (with `mcpName` in `node/package.json`) but **not submitted**;
  submission waits on the npm package being published.
