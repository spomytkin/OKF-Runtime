"""MCP tool + resource surface for OKF Runtime: 18 read-only tools
(okf_-prefixed) mapping the CLI read commands, plus concept
resources. ``compose`` is deliberately excluded in v1 -- it writes a
sub-bundle to disk, and this server's guarantee is read-only: no
tool or resource modifies the bundle (the derived-index cache lives
in a per-session temp dir unless --cache-dir is given; see
server.py). Prompts + completion are at the end of this file.

Mirror of ``node/src/mcp/tools.mjs`` -- tool names, titles,
descriptions, schemas, argument validation, and error text are copied
verbatim so both servers advertise and answer identically.

Result shaping, per the settled design:
  * structuredContent is always an object; array results are
    wrapped as {"results": [...]}. No outputSchema is advertised.
  * The text content is json.dumps(..., indent=2, sort_keys=True) of
    the unwrapped value -- byte-identical to the CLI's JSON output
    for the equivalent command.
  * CLI errors (unknown concept, invalid filter, ...) are isError
    tool results carrying the CLI's stderr message (KeyError-style
    quoting included), not protocol errors, so the model can
    self-correct. Unknown tool names are protocol errors (-32602).
  * Trust tiers ride along in every record (trust_tier / status /
    is_stale) and in resource _meta; nothing strips them.
"""

from __future__ import annotations

import base64
import binascii
import json
import math
import re
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

from .. import api
from .protocol import ErrorCode, McpError, js_stringify, resource_not_found_code

_READ_ONLY_ANNOTATIONS = {
    "readOnlyHint": True,
    "destructiveHint": False,
    "idempotentHint": True,
    "openWorldHint": False,
}

_CONCEPT_ID = {
    "type": "string",
    "description": (
        "Concept id: bundle-relative path without the .md suffix "
        "(a trailing .md is tolerated), e.g. concepts/example."
    ),
}


def _schema(
    properties: dict[str, Any] | None = None, required: list[str] | None = None
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "type": "object",
        "properties": properties or {},
        "additionalProperties": False,
    }
    if required:
        out["required"] = required
    return out


# Argument validation helpers. Failures are tool errors (isError),
# phrased so the calling model can fix the call.
class ToolArgumentError(Exception):
    pass


def _check_args(tool: str, args: Any, allowed: list[str]) -> dict[str, Any]:
    if args is None:
        return {}
    if not isinstance(args, dict):
        raise ToolArgumentError(f"{tool}: arguments must be an object")
    for key in args:
        if key not in allowed:
            raise ToolArgumentError(
                f"{tool}: unknown argument {js_stringify(key)} "
                f"(allowed: {', '.join(allowed) or 'none'})"
            )
    return args


def _string_arg(
    tool: str, args: dict[str, Any], name: str, required: bool = False
) -> str | None:
    value = args.get(name)
    if value is None:
        if required:
            raise ToolArgumentError(f"{tool}: {name} is required (string)")
        return None
    if not isinstance(value, str):
        raise ToolArgumentError(f"{tool}: {name} must be a string")
    return value


def _bool_arg(tool: str, args: dict[str, Any], name: str, fallback: bool = False) -> bool:
    value = args.get(name)
    if value is None:
        return fallback
    if not isinstance(value, bool):
        raise ToolArgumentError(f"{tool}: {name} must be a boolean")
    return value


def _int_arg(tool: str, args: dict[str, Any], name: str, fallback: int) -> int:
    value = args.get(name)
    if value is None:
        return fallback
    # bool is an int subclass in Python; JSON true is not an integer
    # argument (Node's Number.isInteger(true) is false).
    if isinstance(value, bool) or not isinstance(value, int):
        raise ToolArgumentError(f"{tool}: {name} must be an integer")
    return value


def _string_list_arg(tool: str, args: dict[str, Any], name: str) -> list[str] | None:
    value = args.get(name)
    if value is None:
        return None
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise ToolArgumentError(f"{tool}: {name} must be an array of strings")
    return value if len(value) > 0 else None


def _projection_args(tool: str, args: dict[str, Any]) -> dict[str, Any]:
    return {
        "fields": _string_list_arg(tool, args, "fields"),
        "count": _bool_arg(tool, args, "count"),
        "titles_only": _bool_arg(tool, args, "titles_only"),
    }


_PROJECTION_SCHEMA = {
    "fields": {
        "type": "array",
        "items": {"type": "string"},
        "description": (
            "Project only these fields (top-level keys, metadata.<key>, "
            "or bare metadata keys; unknown fields are null)."
        ),
    },
    "count": {"type": "boolean", "description": "Only report the count."},
    "titles_only": {"type": "boolean", "description": "Only list titles."},
}


def _short_catalog(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    # Same shaping as cli.short_catalog / Node api.shortCatalog.
    return [
        {
            "id": record["id"],
            "path": record["path"],
            "type": record["metadata"].get("type"),
            "title": record["metadata"].get("title"),
            **({"okf_version": record["okf_version"]} if "okf_version" in record else {}),
        }
        for record in records
    ]


# Each tool: definition (as advertised by tools/list) + run(ctx, args)
# returning the raw CLI-equivalent value. ctx is a dict with
# "root" / "cache_dir" / "log".
def _run_discover(ctx: dict[str, Any], args: Any) -> Any:
    _check_args("okf_discover", args, [])
    return api.discover(ctx["root"])


def _run_catalog(ctx: dict[str, Any], args: Any) -> Any:
    args = _check_args(
        "okf_catalog", args, ["short", "verbose", "fields", "count", "titles_only"]
    )
    projection = _projection_args("okf_catalog", args)
    records = api.catalog(
        ctx["root"],
        include_links=_bool_arg("okf_catalog", args, "verbose"),
        cache_dir=ctx["cache_dir"],
        **projection,
    )
    if projection["count"] or projection["titles_only"] or projection["fields"]:
        return records
    return _short_catalog(records) if _bool_arg("okf_catalog", args, "short") else records


def _run_query(ctx: dict[str, Any], args: Any) -> Any:
    args = _check_args("okf_query", args, ["filters", "fields", "count", "titles_only"])
    filters = args.get("filters")
    if filters is None:
        filters = {}
    if not isinstance(filters, dict):
        raise ToolArgumentError("okf_query: filters must be an object of string values")
    for key, value in filters.items():
        if not isinstance(value, str):
            raise ToolArgumentError(
                f"okf_query: filter {js_stringify(key)} must be a string"
            )
    return api.query(
        ctx["root"], filters, cache_dir=ctx["cache_dir"],
        **_projection_args("okf_query", args),
    )


def _run_show(ctx: dict[str, Any], args: Any) -> Any:
    args = _check_args("okf_show", args, ["concept_id", "include_body"])
    return api.show(
        ctx["root"],
        _string_arg("okf_show", args, "concept_id", required=True),
        include_body=_bool_arg("okf_show", args, "include_body"),
        cache_dir=ctx["cache_dir"],
    )


def _run_links(ctx: dict[str, Any], args: Any) -> Any:
    args = _check_args("okf_links", args, ["concept_id"])
    return api.links(
        ctx["root"],
        _string_arg("okf_links", args, "concept_id"),
        cache_dir=ctx["cache_dir"],
    )


def _run_backlinks(ctx: dict[str, Any], args: Any) -> Any:
    args = _check_args("okf_backlinks", args, ["concept_id"])
    return api.backlinks(
        ctx["root"],
        _string_arg("okf_backlinks", args, "concept_id"),
        cache_dir=ctx["cache_dir"],
    )


def _run_graph(ctx: dict[str, Any], args: Any) -> Any:
    args = _check_args(
        "okf_graph",
        args,
        ["concept_id", "depth", "resolve_resources", "via", "path_edges"],
    )
    via = None
    if args.get("via") is not None:
        if not isinstance(args["via"], list) or any(
            not isinstance(item, str) for item in args["via"]
        ):
            raise ToolArgumentError("okf_graph: via must be an array of strings")
        via = args["via"] if len(args["via"]) > 0 else None
    return api.graph(
        ctx["root"],
        _string_arg("okf_graph", args, "concept_id", required=True),
        depth=_int_arg("okf_graph", args, "depth", 1),
        resolve_resources=_bool_arg("okf_graph", args, "resolve_resources"),
        cache_dir=ctx["cache_dir"],
        via=via,
        path_edges=(
            None
            if args.get("path_edges") is None
            else _bool_arg("okf_graph", args, "path_edges")
        ),
    )


def _closure_tool(name: str, fn: Callable[..., Any], default_depth: int | None):
    def run(ctx: dict[str, Any], args: Any) -> Any:
        args = _check_args(
            name,
            args,
            ["concept_id", "depth", "via", "fields", "count", "titles_only"],
        )
        depth = args.get("depth")
        return fn(
            ctx["root"],
            _string_arg(name, args, "concept_id", required=True),
            depth=default_depth if depth is None else _int_arg(name, args, "depth", 0),
            via=_string_list_arg(name, args, "via"),
            cache_dir=ctx["cache_dir"],
            **_projection_args(name, args),
        )

    return run


def _run_imports(ctx: dict[str, Any], args: Any) -> Any:
    args = _check_args(
        "okf_imports",
        args,
        ["selector", "closure", "count", "titles_only", "fields"],
    )
    return api.imports(
        ctx["root"],
        _string_arg("okf_imports", args, "selector"),
        closure=_bool_arg("okf_imports", args, "closure"),
        count=_bool_arg("okf_imports", args, "count"),
        titles_only=_bool_arg("okf_imports", args, "titles_only"),
        fields=_string_list_arg("okf_imports", args, "fields"),
        cache_dir=ctx["cache_dir"],
    )


def _run_manifest(ctx: dict[str, Any], args: Any) -> Any:
    args = _check_args("okf_manifest", args, ["fields", "count", "titles_only"])
    return api.manifest(
        ctx["root"],
        cache_dir=ctx["cache_dir"],
        **_projection_args("okf_manifest", args),
    )


def _run_trust(ctx: dict[str, Any], args: Any) -> Any:
    args = _check_args("okf_trust", args, ["concept_id"])
    return api.trust(
        ctx["root"],
        _string_arg("okf_trust", args, "concept_id"),
        cache_dir=ctx["cache_dir"],
    )


def _no_arg_tool(name: str, fn: Callable[..., Any]) -> Callable[..., Any]:
    def run(ctx: dict[str, Any], args: Any) -> Any:
        _check_args(name, args, [])
        return fn(ctx["root"], cache_dir=ctx["cache_dir"])

    return run


_TOOLS: list[dict[str, Any]] = [
    {
        "name": "okf_discover",
        "title": "Discover OKF bundles",
        "description": (
            "List candidate OKF bundle roots at and immediately below the "
            "served root, with markdown file counts. Confirm the actual "
            "bundle root before trusting other results."
        ),
        "inputSchema": _schema(),
        "run": _run_discover,
    },
    {
        "name": "okf_catalog",
        "title": "Catalog concepts",
        "description": (
            "List every concept in the bundle with metadata, trust_tier, "
            "status, and is_stale. short=true returns only id/path/type/"
            "title; verbose=true adds links and backlinks (short wins if "
            "both, matching the CLI). Prefer count/titles_only/fields "
            "projection over dumping full records."
        ),
        "inputSchema": _schema(
            {
                "short": {"type": "boolean", "description": "Only id, path, type, title."},
                "verbose": {
                    "type": "boolean",
                    "description": "Include links and backlinks per concept.",
                },
                **_PROJECTION_SCHEMA,
            }
        ),
        "run": _run_catalog,
    },
    {
        "name": "okf_query",
        "title": "Query concepts by metadata",
        "description": (
            "Filter concepts by frontmatter metadata, e.g. "
            '{"type": "Metric", "tags": "posts"}. Keys may be dotted paths '
            "or selector paths like relations[kind=depends_on].target. "
            "Unknown keys/values match nothing (empty result, not an "
            "error). No filters returns every concept. Records carry "
            "trust_tier/status/is_stale. Prefer count/titles_only/fields "
            "projection when full records are not needed."
        ),
        "inputSchema": _schema(
            {
                "filters": {
                    "type": "object",
                    "description": "Metadata filters as key -> string value.",
                    "additionalProperties": {"type": "string"},
                },
                **_PROJECTION_SCHEMA,
            }
        ),
        "run": _run_query,
    },
    {
        "name": "okf_show",
        "title": "Show one concept",
        "description": (
            "Full record for one concept: metadata, trust_tier, status, "
            "is_stale, errors/warnings. include_body=true adds the "
            "markdown body. Unknown concept is an error."
        ),
        "inputSchema": _schema(
            {
                "concept_id": _CONCEPT_ID,
                "include_body": {
                    "type": "boolean",
                    "description": "Include the markdown body.",
                },
            },
            ["concept_id"],
        ),
        "run": _run_show,
    },
    {
        "name": "okf_links",
        "title": "Outgoing links",
        "description": (
            "Outgoing links for one concept, or the whole forward-link "
            "index when concept_id is omitted. Unknown concept returns "
            "an empty list (CLI behavior), not an error."
        ),
        "inputSchema": _schema({"concept_id": _CONCEPT_ID}),
        "run": _run_links,
    },
    {
        "name": "okf_backlinks",
        "title": "Incoming links",
        "description": (
            "Incoming links for one concept, or the whole reverse-link "
            "index when concept_id is omitted. Unknown concept returns "
            "an empty list (CLI behavior), not an error."
        ),
        "inputSchema": _schema({"concept_id": _CONCEPT_ID}),
        "run": _run_backlinks,
    },
    {
        "name": "okf_graph",
        "title": "Concept neighborhood graph",
        "description": (
            "Deterministic neighborhood around a concept: sorted nodes, "
            "traversal-ordered edges. depth defaults to 1. "
            "resolve_resources adds edges from metadata resource values; "
            "via restricts traversal to edges from those source key "
            "paths; path_edges toggles path-field edges (default: on for "
            "v0.3 bundles, off for legacy). Unknown concept is an error."
        ),
        "inputSchema": _schema(
            {
                "concept_id": _CONCEPT_ID,
                "depth": {"type": "integer", "description": "Traversal depth (>= 0)."},
                "resolve_resources": {"type": "boolean"},
                "via": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Only traverse edges with these source key paths.",
                },
                "path_edges": {
                    "type": "boolean",
                    "description": "Path-field edges on/off (omit for bundle default).",
                },
            },
            ["concept_id"],
        ),
        "run": _run_graph,
    },
    {
        "name": "okf_ancestors",
        "title": "Ancestor closure",
        "description": (
            "Transitive parent closure over typed metadata edges "
            "(default parent fields: key paths ending subclass-of/"
            "subproperty-of, or parent/parents/broader; via overrides). "
            "Nodes carry distance and via, sorted by (distance, id); "
            "external IRI ancestors are included marked external. "
            "depth omitted means unlimited. Prefer this over walking "
            "parents hop by hop; count/titles_only/fields project the "
            "result. Unknown concept is an error."
        ),
        "inputSchema": _schema(
            {
                "concept_id": _CONCEPT_ID,
                "depth": {"type": "integer", "description": "Max distance (>= 0); omit for unlimited."},
                "via": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Only traverse edges via these key paths or suffixes.",
                },
                **_PROJECTION_SCHEMA,
            },
            ["concept_id"],
        ),
        "run": _closure_tool("okf_ancestors", api.ancestors, None),
    },
    {
        "name": "okf_descendants",
        "title": "Descendant closure",
        "description": (
            "Transitive reverse parent closure (concepts below this "
            "one in the typed-edge hierarchy), same node shape, via, "
            "depth, and projection options as okf_ancestors. Unknown "
            "concept is an error."
        ),
        "inputSchema": _schema(
            {
                "concept_id": _CONCEPT_ID,
                "depth": {"type": "integer", "description": "Max distance (>= 0); omit for unlimited."},
                "via": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Only traverse edges via these key paths or suffixes.",
                },
                **_PROJECTION_SCHEMA,
            },
            ["concept_id"],
        ),
        "run": _closure_tool("okf_descendants", api.descendants, None),
    },
    {
        "name": "okf_references",
        "title": "Referencing concepts",
        "description": (
            "Distinct concepts that reference this concept through "
            "any typed metadata edge or body link, deduplicated, each "
            "with its sorted via list. depth defaults to 1 (direct "
            "references); via filters edge types; count/titles_only/"
            "fields project the result. Unknown concept is an error."
        ),
        "inputSchema": _schema(
            {
                "concept_id": _CONCEPT_ID,
                "depth": {"type": "integer", "description": "Max distance (>= 0); default 1."},
                "via": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Only traverse edges via these key paths or suffixes.",
                },
                **_PROJECTION_SCHEMA,
            },
            ["concept_id"],
        ),
        "run": _closure_tool("okf_references", api.references, 1),
    },
    {
        "name": "okf_trust",
        "title": "Trust signals",
        "description": (
            "Without concept_id: bundle trust summary (tier counts, "
            "status counts, stale count). With concept_id: that concept's "
            "generated/verified provenance, trust_tier "
            "(unverified/machine-confirmed/human-reviewed), status, and "
            "staleness. Check this before relying on a concept."
        ),
        "inputSchema": _schema({"concept_id": _CONCEPT_ID}),
        "run": _run_trust,
    },
    {
        "name": "okf_lint_links",
        "title": "Lint links",
        "description": (
            "Link problems across the bundle (broken, external, "
            "case-mismatched, reserved-file and parse warnings)."
        ),
        "inputSchema": _schema(),
        "run": _no_arg_tool("okf_lint_links", api.lint_links),
    },
    {
        "name": "okf_verify_sources",
        "title": "Verify cited sources",
        "description": (
            "Check sources cited in frontmatter: existence and x-sha256 "
            "digests. Returns checked/missing/mismatched counts and the "
            "problem list."
        ),
        "inputSchema": _schema(),
        "run": _no_arg_tool("okf_verify_sources", api.verify_sources),
    },
    {
        "name": "okf_bundle_info",
        "title": "Bundle info",
        "description": (
            "Bundle-level metadata from the root index.md (okf_version, "
            "title, license, ...)."
        ),
        "inputSchema": _schema(),
        "run": _no_arg_tool("okf_bundle_info", api.bundle_info),
    },
    {
        "name": "okf_manifest",
        "title": "Bundle manifest",
        "description": (
            "Bundle info plus ontologies derived from concepts' "
            "sources[].resource grouping, each with concept_count, "
            "type_counts, "
            "declared imports, and external imports, plus totals. "
            "Bundles declaring no ontology sources get an empty "
            "ontologies list and an explicit note. Prefer "
            "fields/count/titles_only projection on large bundles."
        ),
        "inputSchema": _schema({**_PROJECTION_SCHEMA}),
        "run": _run_manifest,
    },
    {
        "name": "okf_imports",
        "title": "Ontology imports",
        "description": (
            "Without selector: every derived ontology with its direct "
            "imports. With selector (exact ontology resource or unique "
            "substring): its direct imports, or the transitive closure "
            "with closure=true. External ontologies are marked "
            "external and closure stops there; counts exclude the "
            "start ontology. Ambiguous selectors error listing "
            "candidates."
        ),
        "inputSchema": _schema(
            {
                "selector": {
                    "type": "string",
                    "description": "Ontology resource or unique substring.",
                },
                "closure": {
                    "type": "boolean",
                    "description": "Transitive import closure.",
                },
                "count": {"type": "boolean", "description": "Only report the count."},
                "titles_only": {
                    "type": "boolean",
                    "description": "Only list ontology resources.",
                },
                "fields": _PROJECTION_SCHEMA["fields"],
            }
        ),
        "run": _run_imports,
    },
    {
        "name": "okf_conformance",
        "title": "Conformance check",
        "description": (
            "OKF conformance verdict for the bundle: conformant flag plus "
            "per-concept errors and warnings."
        ),
        "inputSchema": _schema(),
        "run": _no_arg_tool("okf_conformance", api.conformance),
    },
    {
        "name": "okf_computations",
        "title": "Attested computations",
        "description": (
            "Attested Computation concepts with runtime, parameters, "
            "computation source, and attestation verdict."
        ),
        "inputSchema": _schema(),
        "run": _no_arg_tool("okf_computations", api.computations),
    },
]

TOOL_NAMES = [tool["name"] for tool in _TOOLS]


def list_tools() -> list[dict[str, Any]]:
    return [
        {
            "name": tool["name"],
            "title": tool["title"],
            "description": tool["description"],
            "inputSchema": tool["inputSchema"],
            "annotations": dict(_READ_ONLY_ANNOTATIONS),
        }
        for tool in _TOOLS
    ]


_MAX_SAFE_INTEGER = 2**53 - 1


def to_structured(value: Any) -> Any:
    """Convert internal values to plain JSON values for
    structuredContent. Unsafe big ints and non-finite floats become
    strings (Node's spelling) so the result stays valid JSON; the
    text content preserves the exact CLI bytes either way."""
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        if math.isfinite(value):
            return value
        if math.isnan(value):
            return "NaN"
        return "Infinity" if value > 0 else "-Infinity"
    if isinstance(value, int):
        return value if abs(value) <= _MAX_SAFE_INTEGER else str(value)
    if isinstance(value, (list, tuple)):
        return [to_structured(item) for item in value]
    if isinstance(value, dict):
        return {key: to_structured(item) for key, item in value.items()}
    return value


def _tool_result(value: Any) -> dict[str, Any]:
    structured = (
        {"results": to_structured(value)}
        if isinstance(value, list)
        else to_structured(value)
    )
    return {
        "content": [
            {
                "type": "text",
                # Byte-identical to the CLI's JSON output for this command.
                "text": json.dumps(value, indent=2, sort_keys=True),
            }
        ],
        "structuredContent": structured,
        "isError": False,
    }


def _tool_error(message: str) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": message}],
        "structuredContent": {"error": message},
        "isError": True,
    }


# The CLI's handled errors; str(KeyError) carries the quoting the CLI
# prints to stderr, so str(error) is the CLI message for all of them.
_HANDLED_ERRORS = (FileNotFoundError, KeyError, NotADirectoryError, ValueError)


def call_tool(ctx: dict[str, Any], name: str, args: Any) -> dict[str, Any]:
    """Execute one tools/call. Returns a CallToolResult; raises
    McpError only for an unknown tool name (protocol error). Argument
    and CLI errors come back as isError results. Unexpected errors are
    logged via ctx["log"] and returned as isError results with their
    message -- a tool failure must never kill the server."""
    tool = next((candidate for candidate in _TOOLS if candidate["name"] == name), None)
    if tool is None:
        raise McpError(
            ErrorCode.InvalidParams,
            f"Unknown tool: {js_stringify(name)} "
            f"(available: {', '.join(TOOL_NAMES)})",
        )
    try:
        return _tool_result(tool["run"](ctx, args))
    except ToolArgumentError as error:
        return _tool_error(str(error))
    except _HANDLED_ERRORS as error:
        return _tool_error(str(error))
    except Exception as error:  # noqa: BLE001 - server must survive
        log = ctx.get("log")
        if log is not None:
            import traceback

            log(f"okf mcp: {name} failed: {''.join(traceback.format_exception(error))}")
        return _tool_error(f"Internal error in {name}: {error}")


# ---------------------------------------------------------------------
# Resources: one per concept, okf://concept/<encoded-id>, where each
# id segment is percent-encoded (slashes stay readable). Listing is
# cursor-paginated (page size 100, cursor = last id served).
# ---------------------------------------------------------------------

RESOURCE_PAGE_SIZE = 100
_RESOURCE_PREFIX = "okf://concept/"

# encodeURIComponent leaves A-Za-z0-9 and - _ . ! ~ * ' ( ) unescaped.
_ENCODE_SAFE = "-_.!~*'()"


def concept_uri(concept_id: str) -> str:
    return _RESOURCE_PREFIX + "/".join(
        quote(segment, safe=_ENCODE_SAFE) for segment in concept_id.split("/")
    )


def _decode_segment(segment: str) -> str:
    """decodeURIComponent: strict -- a malformed % escape or invalid
    UTF-8 raises ValueError (Node returns null for the whole URI)."""
    raw = bytearray()
    index = 0
    while index < len(segment):
        char = segment[index]
        if char == "%":
            hex_digits = segment[index + 1 : index + 3]
            if len(hex_digits) != 2 or not re.fullmatch(r"[0-9a-fA-F]{2}", hex_digits):
                raise ValueError(f"malformed percent escape in {segment!r}")
            raw.append(int(hex_digits, 16))
            index += 3
        else:
            raw.extend(char.encode("utf-8"))
            index += 1
    return raw.decode("utf-8")  # strict: UnicodeDecodeError is a ValueError


def parse_concept_uri(uri: Any) -> str | None:
    if not isinstance(uri, str) or not uri.startswith(_RESOURCE_PREFIX):
        return None
    rest = uri[len(_RESOURCE_PREFIX) :]
    if not rest:
        return None
    try:
        return "/".join(_decode_segment(segment) for segment in rest.split("/"))
    except ValueError:
        return None


def _encode_cursor(after_id: str) -> str:
    # Buffer.toString("base64url"): URL-safe alphabet, no padding.
    return (
        base64.urlsafe_b64encode(
            json.dumps({"after": after_id}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        )
        .decode("ascii")
        .rstrip("=")
    )


def _decode_cursor(cursor: Any) -> str:
    try:
        # Node: Buffer.from(String(cursor), "base64url") then JSON.parse.
        text = cursor if isinstance(cursor, str) else _js_string(cursor)
        padded = text + "=" * (-len(text) % 4)
        parsed = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))
        if isinstance(parsed, dict) and isinstance(parsed.get("after"), str):
            return parsed["after"]
    except (ValueError, binascii.Error, UnicodeEncodeError):
        pass
    raise McpError(
        ErrorCode.InvalidParams,
        f"Invalid cursor: {js_stringify(cursor)}",
    )


def _js_string(value: Any) -> str:
    """String(value) for the scalar shapes a cursor can take."""
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _resource_entry(record: dict[str, Any]) -> dict[str, Any]:
    metadata = record["metadata"] if isinstance(record.get("metadata"), dict) else {}
    title = metadata.get("title")
    entry = {
        "uri": concept_uri(record["id"]),
        "name": record["id"],
        "title": title if isinstance(title, str) and title else record["id"],
        "mimeType": "text/markdown",
    }
    description = metadata.get("description")
    if isinstance(description, str) and description:
        entry["description"] = description
    return entry


def list_resources(ctx: dict[str, Any], cursor: Any) -> dict[str, Any]:
    after = None if cursor is None else _decode_cursor(cursor)
    # catalog() is sorted by id; page strictly after the cursor id so
    # pages stay stable if the bundle gains concepts mid-listing.
    records = api.catalog(ctx["root"], cache_dir=ctx["cache_dir"])
    remaining = (
        records if after is None else [r for r in records if r["id"] > after]
    )
    page = remaining[:RESOURCE_PAGE_SIZE]
    result: dict[str, Any] = {"resources": [_resource_entry(r) for r in page]}
    if len(remaining) > RESOURCE_PAGE_SIZE:
        result["nextCursor"] = _encode_cursor(page[-1]["id"])
    return result


def list_resource_templates() -> list[dict[str, Any]]:
    return [
        {
            "uriTemplate": "okf://concept/{+conceptId}",
            "name": "OKF concept",
            "title": "OKF concept",
            "description": (
                "One concept document (raw markdown, frontmatter included) "
                "by concept id, each id segment percent-encoded."
            ),
            "mimeType": "text/markdown",
        }
    ]


def read_resource(ctx: dict[str, Any], uri: str, era: str) -> dict[str, Any]:
    concept_id = parse_concept_uri(uri)
    record = None
    if concept_id is not None:
        try:
            record = api.show(ctx["root"], concept_id, cache_dir=ctx["cache_dir"])
        except _HANDLED_ERRORS:
            record = None
    if not record:
        raise McpError(
            resource_not_found_code(era),
            f"Resource not found: {uri}",
            {"uri": uri},
        )
    # Serve the raw file (frontmatter + body), not a re-rendering.
    file_path = Path(ctx["root"]).joinpath(*str(record["path"]).split("/"))
    try:
        text = file_path.read_text(encoding="utf-8")
    except OSError as error:
        log = ctx.get("log")
        if log is not None:
            log(f"okf mcp: cannot read {file_path}: {error}")
        raise McpError(
            resource_not_found_code(era),
            f"Resource not found: {uri}",
            {"uri": uri},
        ) from error
    return {
        "contents": [
            {
                "uri": uri,
                "mimeType": "text/markdown",
                "text": text,
                "_meta": {
                    "okf/conceptId": record["id"],
                    "okf/trustTier": record.get("trust_tier"),
                    "okf/status": record.get("status"),
                    "okf/isStale": record.get("is_stale"),
                },
            }
        ]
    }


# ---------------------------------------------------------------------
# Prompts: user-invoked templates encoding OKF citation/trust
# discipline. Transport-agnostic; mirror of tools.mjs.
# ---------------------------------------------------------------------


def _answer_prompt(args: dict[str, str]) -> str:
    return (
        "Answer this question using only the OKF bundle served by "
        "this MCP server: "
        + args["question"]
        + "\n\n"
        + (
            f"Start from concept {args['concept_id']} (okf_show / "
            "okf_graph), then follow links as needed.\n"
            if args.get("concept_id")
            else "Find the relevant concepts first (okf_query / "
            "okf_catalog), then read them (okf_show).\n"
        )
        + "Cite every claim with its concept id. For each cited "
        "concept, surface its trust_tier (unverified, "
        "machine-confirmed, or human-reviewed), status, and "
        "is_stale; flag unverified or stale concepts explicitly "
        "and do not present them as settled fact. If the bundle "
        "does not answer the question, say so plainly and name "
        "what is missing instead of filling the gap from general "
        "knowledge."
    )


def _trust_audit_prompt(args: dict[str, str]) -> str:
    concept_id = args.get("concept_id")
    return (
        (
            f"Audit concept {concept_id} in this OKF bundle: "
            "call okf_trust and okf_show for it"
            if concept_id
            else "Audit this OKF bundle as a whole: call okf_trust "
            "for the summary and okf_catalog for per-concept "
            "records"
        )
        + ", and report trust_tier (unverified, machine-confirmed, "
        "or human-reviewed), status, and is_stale for "
        + ("it" if concept_id else "every concept")
        + ". Group findings by tier, call out unverified, stale, "
        "draft, and deprecated concepts by id, and finish with "
        "the smallest set of re-verifications that would most "
        "raise confidence. Do not treat generated.by alone as "
        "verification; only verification events earn a tier."
    )


def _compare_prompt(args: dict[str, str]) -> str:
    return (
        f"Compare concepts {args['concept_a']} and {args['concept_b']} "
        "in this OKF bundle. Read both (okf_show with body), "
        "check both (okf_trust), and traverse their links "
        "(okf_graph / okf_backlinks) for shared neighbours. "
        "Report: what each concept claims, where they agree, "
        "where they conflict or one supersedes the other, and "
        "each one's trust_tier, status, and is_stale. Cite "
        "concept ids for every claim and flag any claim that "
        "rests on an unverified or stale concept."
    )


_PROMPTS = [
    {
        "name": "answer-with-citations",
        "title": "Answer from this bundle, with citations",
        "description": (
            "Answer a question from this OKF bundle only, citing concept "
            "ids and surfacing trust tier / staleness for every claim."
        ),
        "arguments": [
            {
                "name": "question",
                "description": "The question to answer from the bundle.",
                "required": True,
            },
            {
                "name": "concept_id",
                "description": (
                    "Optional concept id to start from (completion offers ids)."
                ),
                "required": False,
            },
        ],
        "build": _answer_prompt,
    },
    {
        "name": "trust-audit",
        "title": "Audit trust and staleness",
        "description": (
            "Audit trust tiers, lifecycle status, and staleness -- for "
            "one concept, or the whole bundle when no concept is given."
        ),
        "arguments": [
            {
                "name": "concept_id",
                "description": (
                    "Optional concept id to audit (completion offers ids); "
                    "omit for a bundle-wide audit."
                ),
                "required": False,
            },
        ],
        "build": _trust_audit_prompt,
    },
    {
        "name": "compare-concepts",
        "title": "Compare two concepts",
        "description": (
            "Compare two concepts side by side: metadata, trust, "
            "links, and where they agree or conflict."
        ),
        "arguments": [
            {
                "name": "concept_a",
                "description": "First concept id (completion offers ids).",
                "required": True,
            },
            {
                "name": "concept_b",
                "description": "Second concept id (completion offers ids).",
                "required": True,
            },
        ],
        "build": _compare_prompt,
    },
]

PROMPT_NAMES = [prompt["name"] for prompt in _PROMPTS]


def list_prompts() -> list[dict[str, Any]]:
    return [
        {
            "name": prompt["name"],
            "title": prompt["title"],
            "description": prompt["description"],
            "arguments": [dict(arg) for arg in prompt["arguments"]],
        }
        for prompt in _PROMPTS
    ]


def get_prompt(name: str, args: Any) -> dict[str, Any]:
    prompt = next((c for c in _PROMPTS if c["name"] == name), None)
    if prompt is None:
        raise McpError(
            ErrorCode.InvalidParams,
            f"Unknown prompt: {js_stringify(name)} "
            f"(available: {', '.join(PROMPT_NAMES)})",
        )
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise McpError(
            ErrorCode.InvalidParams,
            f"prompts/get {name}: arguments must be an object",
        )
    allowed = [arg["name"] for arg in prompt["arguments"]]
    for key in args:
        if key not in allowed:
            raise McpError(
                ErrorCode.InvalidParams,
                f"prompts/get {name}: unknown argument "
                f"{js_stringify(key)} (allowed: {', '.join(allowed)})",
            )
    values: dict[str, str] = {}
    for arg in prompt["arguments"]:
        value = args.get(arg["name"])
        if value is None or value == "":
            if arg["required"]:
                raise McpError(
                    ErrorCode.InvalidParams,
                    f"prompts/get {name}: {arg['name']} is required (string)",
                )
            continue
        if not isinstance(value, str):
            raise McpError(
                ErrorCode.InvalidParams,
                f"prompts/get {name}: {arg['name']} must be a string",
            )
        values[arg["name"]] = value
    return {
        "description": prompt["description"],
        "messages": [
            {
                "role": "user",
                "content": {"type": "text", "text": prompt["build"](values)},
            }
        ],
    }


# ---------------------------------------------------------------------
# Completion: concept-id completion for prompt arguments and the
# okf://concept/{+conceptId} resource template. Prefix matches
# first, then substring matches, both in catalog (id) order; at
# most 100 values (the spec cap), total/hasMore report the rest.
# ---------------------------------------------------------------------

_COMPLETION_LIMIT = 100
_COMPLETABLE_PROMPT_ARGUMENTS = {
    "answer-with-citations": ["concept_id"],
    "trust-audit": ["concept_id"],
    "compare-concepts": ["concept_a", "concept_b"],
}


def complete_argument(ctx: dict[str, Any], params: Any) -> dict[str, Any]:
    params_dict = params if isinstance(params, dict) else {}
    ref = params_dict.get("ref")
    argument = params_dict.get("argument")
    if (
        not isinstance(ref, dict)
        or not isinstance(argument, dict)
        or not isinstance(argument.get("name"), str)
        or not isinstance(argument.get("value"), str)
    ):
        raise McpError(
            ErrorCode.InvalidParams,
            "completion/complete requires params.ref and "
            "params.argument { name, value } (strings)",
        )
    if ref.get("type") == "ref/prompt":
        if ref.get("name") not in PROMPT_NAMES:
            raise McpError(
                ErrorCode.InvalidParams,
                f"Unknown prompt: {js_stringify(ref.get('name'))} "
                f"(available: {', '.join(PROMPT_NAMES)})",
            )
        completable = argument["name"] in _COMPLETABLE_PROMPT_ARGUMENTS.get(
            ref["name"], []
        )
    elif ref.get("type") == "ref/resource":
        if ref.get("uri") != "okf://concept/{+conceptId}":
            raise McpError(
                ErrorCode.InvalidParams,
                f"Unknown resource template: {js_stringify(ref.get('uri'))}",
            )
        completable = argument["name"] == "conceptId"
    else:
        raise McpError(
            ErrorCode.InvalidParams,
            f"completion/complete: unknown ref type {js_stringify(ref.get('type'))}",
        )
    if not completable:
        return {"completion": {"values": [], "total": 0, "hasMore": False}}
    needle = argument["value"].lower()
    # catalog() is sorted by id in both implementations; keep that
    # order (no re-sort) so completion order matches Node exactly.
    ids = [
        record["id"]
        for record in api.catalog(ctx["root"], cache_dir=ctx["cache_dir"])
    ]
    prefix = [i for i in ids if i.lower().startswith(needle)]
    substring = [
        i
        for i in ids
        if not i.lower().startswith(needle) and needle in i.lower()
    ]
    matches = [*prefix, *substring]
    values = matches[:_COMPLETION_LIMIT]
    return {
        "completion": {
            "values": values,
            "total": len(matches),
            "hasMore": len(matches) > len(values),
        }
    }
