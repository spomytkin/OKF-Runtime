# OKF Runtime MCP server

A read-only [Model Context Protocol](https://modelcontextprotocol.io)
server for one OKF bundle, built into both implementations — Python
(stdlib only, Python ≥ 3.10) and Node.js (zero dependencies,
Node ≥ 18) — with identical tools, resources, and protocol
behavior. It exposes the runtime's read commands as MCP tools and
every concept as an MCP resource, so an MCP host (Claude Code,
Codex, or any other client) can discover, query, traverse, and
trust-check a bundle without shelling out to the CLI.

The server is listed in the [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.spomytkin/okf-runtime) as `io.github.spomytkin/okf-runtime`
(the listing points at both published packages: npm for the
Node server, PyPI for the Python server).

Use whichever runtime the environment already has — do not install
one just for this server. Both are hand-rolled JSON-RPC: stdio in
both implementations, plus Streamable HTTP in the Node
implementation (`mcp --http`, see below). The official SDKs would
break the zero-dependency constraint (the Python SDK alone pulls
~30 transitive packages; the TypeScript SDK v2 would raise the
Node floor to 20).

## Launch

Both argument grammars work — global options before the command
(CLI style) or after it (how MCP hosts are usually configured):

```sh
# Node, via npm (published package, no clone needed):
npx -y okf-runtime mcp --root <bundle>
npx -y okf-runtime --root <bundle> mcp
# Node, from a clone:
node node/bin/okf-runtime.mjs mcp --root <bundle>
# Python, from a clone (no install needed):
python3 -B -m okf_runtime.cli mcp --root <bundle>
python3 -B -m okf_runtime.cli --root <bundle> mcp
# Python, via PyPI (published package, no clone needed):
uvx okf-runtime mcp --root <bundle>
pipx run okf-runtime mcp --root <bundle>
# Python, after `pip install okf-runtime` (or `pip install -e .` from a clone):
okf mcp --root <bundle>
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

Python instead of Node (same shapes; Claude Code shown):

```sh
claude mcp add okf -- python3 -B -m okf_runtime.cli mcp --root /path/to/bundle
```

```json
{
  "mcpServers": {
    "okf": {
      "command": "python3",
      "args": ["-B", "-m", "okf_runtime.cli", "mcp", "--root", "/path/to/bundle"],
      "env": { "PYTHONPATH": "/path/to/OKF-Runtime" }
    }
  }
}
```

The `PYTHONPATH` entry points at the clone; drop it if the package
is installed (`pip install okf-runtime`, or `pip install -e .` from
a clone), in which case the command can also be plain `okf` with
args `["mcp", "--root", "/path/to/bundle"]` — or use `uvx` with
args `["okf-runtime", "mcp", "--root", "/path/to/bundle"]` and no
install at all.
For Codex, use the same command/args in `[mcp_servers.okf]`.

## Tools

18 read-only tools, `okf_`-prefixed, mapping the CLI read commands.
The server is warm: the loaded bundle index (and derived
typed-edge/ontology views) is memoized in-process and validated
against the cache manifest and source mtimes on every call, so
prefer it over spawning a CLI process per query on large bundles
(each CLI process re-reads the JSON cache). Prefer closure tools (`okf_ancestors` /
`okf_descendants` / `okf_references` / `okf_imports`) and
projection (`count` / `titles_only` / `fields`) over dumping
full catalogs or walking parents hop by hop.
Arguments use the CLI's snake_case names; results carry the same
fields as the CLI's JSON output, including `trust_tier`
(`unverified` / `machine-confirmed` / `human-reviewed`), `status`,
and `is_stale` on every concept record — check the tier before
relying on a concept, and surface it when citing one.

| Tool | CLI equivalent | Arguments |
|---|---|---|
| `okf_discover` | `discover` | — |
| `okf_catalog` | `catalog [--short] [--verbose]` | `short?`, `verbose?`, `fields?`, `count?`, `titles_only?` |
| `okf_query` | `query key=value …` | `filters?` (object of string values; dotted/selector keys allowed), `fields?`, `count?`, `titles_only?` |
| `okf_show` | `show <id> [--body]` | `concept_id`, `include_body?` |
| `okf_links` | `links [<id>]` | `concept_id?` |
| `okf_backlinks` | `backlinks [<id>]` | `concept_id?` |
| `okf_graph` | `graph <id> [--depth N] …` | `concept_id`, `depth?`, `resolve_resources?`, `via?`, `path_edges?` |
| `okf_ancestors` | `ancestors <id>` | `concept_id`, `depth?` (omit = unlimited), `via?`, `fields?`, `count?`, `titles_only?` |
| `okf_descendants` | `descendants <id>` | `concept_id`, `depth?` (omit = unlimited), `via?`, `fields?`, `count?`, `titles_only?` |
| `okf_references` | `references <id>` | `concept_id`, `depth?` (default 1), `via?`, `fields?`, `count?`, `titles_only?` |
| `okf_trust` | `trust [<id>]` | `concept_id?` |
| `okf_lint_links` | `lint-links` | — |
| `okf_verify_sources` | `verify-sources` | — |
| `okf_bundle_info` | `bundle-info` | — |
| `okf_manifest` | `manifest` | `fields?`, `count?`, `titles_only?` |
| `okf_imports` | `imports [<selector>] [--closure]` | `selector?`, `closure?`, `count?`, `titles_only?`, `fields?` |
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

## Prompts and completion

Three user-invoked prompts encode OKF's citation/trust discipline
(the `prompts` capability is advertised; same in both
implementations and on both transports):

| Prompt | Arguments | Purpose |
|---|---|---|
| `answer-with-citations` | `question`, `concept_id?` | Answer from the bundle only, citing concept ids with trust tier / status / staleness |
| `trust-audit` | `concept_id?` | Audit trust tiers and staleness, one concept or the whole bundle |
| `compare-concepts` | `concept_a`, `concept_b` | Side-by-side comparison with agreement/conflict and trust |

`completion/complete` (the `completions` capability) completes
concept ids for the prompt arguments above and for the
`okf://concept/{+conceptId}` resource template: prefix matches
first, then substring matches, in concept-id order, at most 100
values with `total`/`hasMore`. A `tools/call` carrying
`params._meta.progressToken` gets one `notifications/progress`
start notification before its response (execution is synchronous,
so the response itself is the completion signal); over HTTP that
selects the SSE response shape.

## Streamable HTTP (Node only)

The Node implementation can serve the same surface over
Streamable HTTP instead of stdio — one warm index shared by
several local hosts, or a self-hosted endpoint behind your own
reverse proxy. Python remains stdio-only.

```sh
# Local daemon on the default loopback address (127.0.0.1:8765).
# A bearer token is generated and printed once to stderr:
npx -y okf-runtime mcp --root <bundle> --http

# Explicit address and a stable token:
OKF_MCP_TOKEN=<secret> npx -y okf-runtime mcp --root <bundle> --http 127.0.0.1:8765
npx -y okf-runtime --root <bundle> mcp --http 8765 --http-token <secret>
```

Grammar: `--http [host:port]` (bare `--http` = `127.0.0.1:8765`;
`--http 8765` = loopback port; `--http 0.0.0.0:8765` binds all
interfaces and warns on stderr). The endpoint is `POST /mcp`
(only that path). `--http-token` / `OKF_MCP_TOKEN` set the bearer
token; otherwise one is generated at startup and printed once to
stderr with a client-config hint. A token is **always** required:
requests without `Authorization: Bearer <token>` get `401`.
`--http-allow-host <hostname>` (repeatable) extends the Host /
Origin allowlist beyond loopback + the bound host — needed when a
reverse proxy forwards a public hostname.

Client configuration (any host that supports Streamable HTTP with
a static bearer header; shape varies by host):

```json
{
  "mcpServers": {
    "okf": {
      "url": "http://127.0.0.1:8765/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

Claude Code: `claude mcp add --transport http okf http://127.0.0.1:8765/mcp --header "Authorization: Bearer <token>"`.

Check it with curl (modern era):

```sh
curl -s http://127.0.0.1:8765/mcp \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/call" -H "Mcp-Name: okf_trust" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"okf_trust","arguments":{},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

Protocol behavior on HTTP, both eras on the one endpoint:

- **Modern (2026-07-28):** stateless; no session id is minted or
  honored. Every request carries `params._meta` with
  `io.modelcontextprotocol/protocolVersion` and
  `io.modelcontextprotocol/clientCapabilities` (both required
  over HTTP — the stdio leniency for a missing
  `clientCapabilities` does not apply), plus routing headers
  `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` (for
  `tools/call`, `resources/read`, `prompts/get`) that must match
  the body; a mismatch is HTTP 400 with error `-32020`
  (`HeaderMismatch`). Unknown methods are HTTP 404 (`-32601`).
  Modern results carry `resultType: "complete"`, and
  `server/discover` / list / read results carry cache hints
  (`ttlMs` / `cacheScope: "private"`; static surfaces 1 hour,
  bundle-derived resources `ttlMs: 0`).
- **Legacy (≤ 2025-11-25):** `initialize` mints an
  `Mcp-Session-Id` response header; later requests must send it
  (missing → 400, unknown/expired → 404, so the client
  re-initializes) and should send `MCP-Protocol-Version` matching
  the negotiated version. Notifications and client responses get
  `202` with no body. `DELETE` with the session id terminates it
  (`204`); sessions also expire after 30 minutes idle.
- **Responses** are plain JSON, except a request with a
  `progressToken` whose `Accept` allows `text/event-stream` gets
  an SSE response (progress notification, then the response).
  `GET` is `405`: no server-initiated stream is offered (both
  eras allow this; there are no subscriptions or list-changed
  notifications).
- **Limits:** 1 MiB request body (`413`), JSON content type
  required (`415`), at most 32 in-flight requests (`503`).
  `Origin`, when present, must be allowlisted (`403`), as must
  `Host` — the DNS-rebinding protections for a local daemon.
  Logging goes to stderr; SIGINT/SIGTERM shut down cleanly.

Security and deployment notes:

- The default loopback bind plus the always-required token is
  the local-daemon posture. Binding a non-loopback address is
  explicit (`--http 0.0.0.0:8765`) and warned about: traffic is
  plain HTTP, so put a TLS-terminating reverse proxy (or a
  tunnel / Tailscale) in front for anything beyond a trusted
  network, and add the public hostname with `--http-allow-host`.
- There is deliberately **no OAuth server** and no JWT
  validation in this process. Hosts that require OAuth (rather
  than a static bearer header) need an authenticating gateway /
  reverse proxy in front; the proxy terminates TLS and auth and
  forwards to the loopback daemon with the bearer token.
- One process serves one bundle root, read-only, exactly as on
  stdio. The index is warmed once at startup and shared by all
  clients; bundle edits are picked up on the next call (the
  cache checks source mtimes), so no restart is needed after
  editing — there is no file watching and no reload endpoint.
- Treat the token like a password: anyone holding it can read
  the whole bundle through the tools. Bundle content is
  untrusted input to the model (prompt injection via concept
  bodies is inherent); the server never fetches URLs found in
  the bundle and never writes to it.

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

On stdio the server is hand-rolled JSON-RPC 2.0
(newline-delimited, no batching; stdout carries protocol messages
only, logging goes to stderr; malformed lines get a parse error
and the server keeps serving; EOF shuts down cleanly). On HTTP
(Node only, above) the same dispatcher sits behind the
Streamable HTTP transport. Both speak both MCP protocol eras,
decided per request:

- **Legacy (≤ 2025-11-25):** the `initialize` handshake
  (`2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25` are
  echoed back; anything else is answered with `2025-11-25` and the
  client decides whether to disconnect), then plain requests.
  Requests before `initialize` are rejected (`ping` excepted).
- **Modern (2026-07-28):** stateless. `server/discover` reports
  supported versions, capabilities, and server info; each request
  carries `params._meta` with
  `io.modelcontextprotocol/protocolVersion` (plus client info /
  capabilities). No handshake or session is needed. Modern
  results carry `resultType: "complete"`; discover/list/read
  results also carry `ttlMs` / `cacheScope: "private"` cache
  hints. Legacy results carry neither.

Leniency, deliberately narrow: a bare `server/discover` with no
`_meta` is answered, and a missing `clientCapabilities` is
tolerated (this server never calls back into the client).
Everything else is strict — modern `_meta` without a protocol
version is `-32602`, and an unsupported version is `-32022` with
`data: { supported, requested }`.

Era-dependent error codes: resource-not-found is `-32002` in the
legacy era and `-32602` in the modern era.

## Limitations

- HTTP is Node-only; Python is stdio-only. No OAuth server:
  HTTP auth is a static bearer token, with TLS/OAuth left to a
  reverse proxy (see above).
- One bundle root per process; no `compose`, no subscriptions
  or list-changed notifications, no Tasks / elicitation /
  sampling / roots / MCP logging (the bundle is re-scanned per
  call, so results are always current).
- The MCP Registry listing (`server.json` at the repo root)
  advertises both packages: npm (`npx`) for the Node server and
  PyPI (`uvx`) for the Python server.
