"""Read-only MCP server for OKF Runtime (stdio, dual-era).

Hand-rolled stdlib mirror of the Node implementation in
``node/src/mcp/``: 13 read-only ``okf_`` tools, concept resources,
legacy ``initialize`` + modern 2026-07-28 ``server/discover``.
See docs/MCP.md.
"""

from .server import run_mcp_server

__all__ = ["run_mcp_server"]
