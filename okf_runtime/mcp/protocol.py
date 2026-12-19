"""MCP wire protocol constants and era handling for OKF Runtime.

Mirror of ``node/src/mcp/protocol.mjs``: the Python and Node servers
must speak byte-for-byte the same protocol, so every constant, message,
and leniency here is copied from the Node implementation, which absorbed
the host-compatibility lessons first (see issue #27).

Dual-era dispatch:
  * Legacy era (<= 2025-11-25): stateful ``initialize`` handshake,
    then requests without per-request metadata.
  * Modern era (2026-07-28): stateless; ``server/discover`` plus
    per-request ``_meta`` carrying protocol version / client info /
    client capabilities. No handshake, no session.
Era is decided per request: a request whose params._meta carries a
protocol version is modern; ``server/discover`` is always modern
(a bare discover with no _meta is answered, for leniency); anything
else belongs to the legacy session and requires ``initialize`` first.

This module is the seam where an official-SDK transport could later
replace the hand-rolled stdio loop in server.py without touching the
tool/resource surface in tools.py. Hand-rolled on purpose: the
official Python SDK pulls ~30 transitive packages, breaking this
project's stdlib-only constraint.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

MODERN_PROTOCOL_VERSION = "2026-07-28"
LEGACY_PROTOCOL_VERSIONS = [
    "2024-11-05",
    "2025-03-26",
    "2025-06-18",
    "2025-11-25",
]
LATEST_LEGACY_PROTOCOL_VERSION = LEGACY_PROTOCOL_VERSIONS[-1]
SUPPORTED_PROTOCOL_VERSIONS = [
    MODERN_PROTOCOL_VERSION,
    *reversed(LEGACY_PROTOCOL_VERSIONS),
]


# JSON-RPC 2.0 reserved codes plus the MCP-specific ones this server
# emits. Resource-not-found is era-dependent: -32002 in the legacy
# era, -32602 (invalid params) in the modern era.
class ErrorCode:
    ParseError = -32700
    InvalidRequest = -32600
    MethodNotFound = -32601
    InvalidParams = -32602
    InternalError = -32603
    ResourceNotFoundLegacy = -32002
    HeaderMismatch = -32020
    UnsupportedProtocolVersion = -32022


class McpError(Exception):
    def __init__(self, code: int, message: str, data: Any = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data


def js_stringify(value: Any) -> str:
    """JSON.stringify(value) for error messages (compact, unescaped
    unicode). Node interpolates JSON.stringify(...) into several
    messages; match its spelling so both servers emit identical text."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _package_version() -> str:
    # Mirror Node, which reads its package.json: from a clone, the
    # repo-root pyproject.toml carries the lockstep version; from an
    # installed wheel (no pyproject next to the package), the
    # distribution metadata does.
    pyproject = Path(__file__).resolve().parents[2] / "pyproject.toml"
    try:
        match = re.search(
            r'^version\s*=\s*"([^"]+)"',
            pyproject.read_text(encoding="utf-8"),
            re.MULTILINE,
        )
        if match:
            return match.group(1)
    except OSError:
        pass
    try:
        from importlib.metadata import version

        return version("okf-runtime")
    except Exception:
        return "0.0.0"


SERVER_INFO = {
    "name": "okf-runtime",
    "title": "OKF Runtime",
    "version": _package_version(),
}

SERVER_CAPABILITIES = {
    "tools": {"listChanged": False},
    "resources": {"subscribe": False, "listChanged": False},
    "prompts": {"listChanged": False},
    "completions": {},
}

SERVER_INSTRUCTIONS = (
    "Read-only access to one Open Knowledge Format (OKF) bundle. "
    "Use okf_catalog / okf_query to find concepts, okf_show to read one, "
    "okf_graph / okf_links / okf_backlinks to traverse, and okf_trust to "
    "check provenance before relying on a concept: every record carries "
    "trust_tier (unverified, machine-confirmed, or human-reviewed), "
    "status, and is_stale -- surface the tier when you cite a concept, "
    "and treat unverified or stale concepts with caution. Concepts are "
    "also readable as okf://concept/<id> resources. There is no compose "
    "tool and nothing here writes to the bundle."
)

# Modern per-request _meta keys. The namespaced spellings are the
# modern spec's; the bare spellings are tolerated for hosts that send
# them, since era detection only needs the protocol version.
_META_KEYS = {
    "protocolVersion": [
        "io.modelcontextprotocol/protocolVersion",
        "protocolVersion",
    ],
    "clientInfo": ["io.modelcontextprotocol/clientInfo", "clientInfo"],
    "clientCapabilities": [
        "io.modelcontextprotocol/clientCapabilities",
        "clientCapabilities",
    ],
}

_MISSING = object()


def _meta_value(meta: dict[str, Any], keys: list[str]) -> Any:
    for key in keys:
        if key in meta:
            return meta[key]
    return _MISSING


def classify_era(method: str, params: Any) -> dict[str, Any]:
    """Classify one request's era from its params.

    Returns {"era": "legacy"} or {"era": "modern", ...}. Raises
    McpError for a modern request with a missing/unsupported protocol
    version. Missing clientCapabilities is tolerated (leniency);
    everything else is strict.
    """
    meta = params.get("_meta") if isinstance(params, dict) else None
    has_meta = isinstance(meta, dict)
    version = (
        _meta_value(meta, _META_KEYS["protocolVersion"]) if has_meta else _MISSING
    )

    if method == "server/discover" and version is _MISSING:
        # Bare discover: answered as a modern request (leniency), so a
        # host can probe era support before committing to _meta.
        return {"era": "modern", "protocolVersion": MODERN_PROTOCOL_VERSION}
    if version is _MISSING:
        if has_meta and _meta_value(meta, _META_KEYS["clientInfo"]) is not _MISSING:
            # Modern-shaped _meta without a version: strict, do not guess.
            raise McpError(
                ErrorCode.InvalidParams,
                "Missing protocol version in params._meta "
                "(io.modelcontextprotocol/protocolVersion)",
            )
        return {"era": "legacy"}
    if version != MODERN_PROTOCOL_VERSION:
        raise McpError(
            ErrorCode.UnsupportedProtocolVersion,
            f"Unsupported protocol version: {js_stringify(version)}",
            {"supported": SUPPORTED_PROTOCOL_VERSIONS, "requested": version},
        )
    client_info = _meta_value(meta, _META_KEYS["clientInfo"])
    client_capabilities = _meta_value(meta, _META_KEYS["clientCapabilities"])
    return {
        "era": "modern",
        "protocolVersion": version,
        "clientInfo": None if client_info is _MISSING else client_info,
        # Tolerated when absent (leniency); this server never calls back
        # into the client, so capabilities change nothing.
        "clientCapabilities": (
            None if client_capabilities is _MISSING else client_capabilities
        ),
    }


def initialize_result(protocol_version: str) -> dict[str, Any]:
    """Legacy initialize result (protocol version already negotiated)."""
    return {
        "protocolVersion": protocol_version,
        "capabilities": SERVER_CAPABILITIES,
        "serverInfo": SERVER_INFO,
        "instructions": SERVER_INSTRUCTIONS,
    }


def negotiate_legacy_version(requested: Any) -> str:
    """Negotiate a legacy initialize protocolVersion: echo a supported
    legacy version; otherwise answer the latest legacy version and let
    the client decide whether to disconnect (legacy spec behavior).
    The modern version is not negotiated here -- modern clients use
    server/discover, so an initialize asking for it gets the latest
    legacy version back."""
    if requested in LEGACY_PROTOCOL_VERSIONS:
        return requested
    return LATEST_LEGACY_PROTOCOL_VERSION


def discover_result() -> dict[str, Any]:
    """Modern server/discover result."""
    return {
        "supportedVersions": SUPPORTED_PROTOCOL_VERSIONS,
        # Alias spelling tolerated by some hosts; supportedVersions is
        # the canonical field.
        "protocolVersions": SUPPORTED_PROTOCOL_VERSIONS,
        "capabilities": SERVER_CAPABILITIES,
        "serverInfo": SERVER_INFO,
        "instructions": SERVER_INSTRUCTIONS,
    }


def modern_result_meta() -> dict[str, Any]:
    """_meta stamped onto modern-era results (server identity)."""
    return {"io.modelcontextprotocol/serverInfo": SERVER_INFO}


def resource_not_found_code(era: str) -> int:
    return (
        ErrorCode.InvalidParams
        if era == "modern"
        else ErrorCode.ResourceNotFoundLegacy
    )
