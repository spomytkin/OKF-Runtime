"""Stdio MCP server for OKF Runtime (Python, zero dependencies,
stdlib only, Python >= 3.10). Newline-delimited JSON-RPC 2.0 on
stdin/stdout; stdout carries protocol messages only, all logging
goes to stderr. No batching. Malformed input gets a parse error
and the server keeps serving; EOF (or SIGINT/SIGTERM) shuts down
cleanly with exit code 0.

Mirror of ``node/src/mcp/server.mjs`` -- same dispatch, same error
codes and messages, same read-only guarantee: tools/resources never
write to the bundle. The derived-index cache the API maintains would
normally live at <root>/.cache; here it defaults to a per-session
temp directory (removed on shutdown) so serving a bundle leaves it
byte-for-byte untouched. --cache-dir overrides that.

Dual-era dispatch lives in protocol.py; the tool/resource surface
in tools.py. This file is only transport + dispatch, so swapping
in an official-SDK transport later does not touch the surface.
"""

from __future__ import annotations

import json
import shutil
import signal
import sys
import tempfile
import traceback
from pathlib import Path
from typing import Any, Callable, TextIO

from .. import scanner
from .protocol import (
    SERVER_INFO,
    ErrorCode,
    McpError,
    classify_era,
    discover_result,
    initialize_result,
    modern_result_meta,
    negotiate_legacy_version,
)
from .tools import (
    call_tool,
    complete_argument,
    get_prompt,
    list_prompts,
    list_resource_templates,
    list_resources,
    list_tools,
    read_resource,
)


def validate_root(root: str | Path | None) -> Path:
    """Fail-fast root validation, with the CLI's error messages."""
    normalized = scanner.normalize_root(root if root is not None else ".")
    if not normalized.exists():
        raise FileNotFoundError(f"Bundle root does not exist: {normalized}")
    if not normalized.is_dir():
        raise NotADirectoryError(f"Bundle root is not a directory: {normalized}")
    return normalized


def _error_response(
    request_id: Any, code: int, message: str, data: Any = None
) -> dict[str, Any]:
    error: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return {"jsonrpc": "2.0", "id": request_id, "error": error}


def _with_modern_meta(result: dict[str, Any]) -> dict[str, Any]:
    return {**result, "_meta": {**result.get("_meta", {}), **modern_result_meta()}}


_CACHE_HINT_METHODS = {
    "server/discover",
    "tools/list",
    "prompts/list",
    "resources/list",
    "resources/read",
    "resources/templates/list",
}
_STATIC_CACHE_METHODS = {
    "server/discover",
    "tools/list",
    "prompts/list",
    "resources/templates/list",
}


class Dispatcher:
    def __init__(self, ctx: dict[str, Any]):
        self.ctx = ctx
        self.legacy_initialized = False
        self.emit_notification: Callable[[dict[str, Any]], None] | None = None

    def handle(
        self,
        message: Any,
        emit_notification: Callable[[dict[str, Any]], None] | None = None,
    ) -> dict[str, Any] | None:
        """Handle one parsed JSON-RPC message. Returns a response
        object, or None for notifications (which never get a response).
        Progress notifications go to emit_notification, if given."""
        self.emit_notification = emit_notification
        if isinstance(message, list):
            # No batching in either era.
            return _error_response(
                None, ErrorCode.InvalidRequest, "Batch requests are not supported"
            )
        if not isinstance(message, dict):
            return _error_response(
                None,
                ErrorCode.InvalidRequest,
                "Invalid Request: expected a JSON-RPC object",
            )
        is_notification = "id" not in message
        request_id = None if is_notification else message["id"]
        try:
            if message.get("jsonrpc") != "2.0" or not isinstance(
                message.get("method"), str
            ):
                raise McpError(
                    ErrorCode.InvalidRequest,
                    'Invalid Request: expected { jsonrpc: "2.0", method, params?, id? }',
                )
            result = self.dispatch(message["method"], message.get("params"), is_notification)
            if is_notification:
                return None
            return {"jsonrpc": "2.0", "id": request_id, "result": result}
        except McpError as error:
            if is_notification:
                self.ctx["log"](
                    f"okf mcp: notification {message.get('method')} failed: {error.message}"
                )
                return None
            return _error_response(request_id, error.code, error.message, error.data)
        except Exception as error:  # noqa: BLE001 - keep serving
            if is_notification:
                self.ctx["log"](
                    f"okf mcp: notification {message.get('method')} failed: {error}"
                )
                return None
            self.ctx["log"](
                f"okf mcp: internal error: {''.join(traceback.format_exception(error))}"
            )
            return _error_response(
                request_id,
                ErrorCode.InternalError,
                f"Internal error: {error}",
            )

    def dispatch(self, method: str, params: Any, is_notification: bool) -> Any:
        # Notifications: lifecycle + cancellation are accepted silently;
        # unknown notifications are ignored (never answered).
        if is_notification:
            return None

        era = classify_era(method, params)["era"]
        params_dict = params if isinstance(params, dict) else {}

        if method == "server/discover":
            return self._result(era, discover_result(), method)
        if method == "initialize":
            requested = params_dict.get("protocolVersion")
            if not isinstance(requested, str) or not requested:
                raise McpError(
                    ErrorCode.InvalidParams,
                    "initialize requires params.protocolVersion (string)",
                )
            self.legacy_initialized = True
            return initialize_result(negotiate_legacy_version(requested))
        if method == "ping":
            # Pings are allowed before initialize (both eras).
            return self._result(era, {}, method)
        if method == "tools/list":
            self._require_era(era, method)
            return self._result(era, {"tools": list_tools()}, method)
        if method == "tools/call":
            self._require_era(era, method)
            name = params_dict.get("name")
            if not isinstance(name, str) or not name:
                raise McpError(
                    ErrorCode.InvalidParams,
                    "tools/call requires params.name (string)",
                )
            self._emit_progress(params, f"Running {name}")
            return self._result(
                era, call_tool(self.ctx, name, params_dict.get("arguments")), method
            )
        if method == "resources/list":
            self._require_era(era, method)
            return self._result(
                era, list_resources(self.ctx, params_dict.get("cursor")), method
            )
        if method == "resources/templates/list":
            self._require_era(era, method)
            return self._result(
                era, {"resourceTemplates": list_resource_templates()}, method
            )
        if method == "resources/read":
            self._require_era(era, method)
            uri = params_dict.get("uri")
            if not isinstance(uri, str) or not uri:
                raise McpError(
                    ErrorCode.InvalidParams,
                    "resources/read requires params.uri (string)",
                )
            return self._result(era, read_resource(self.ctx, uri, era), method)
        if method == "prompts/list":
            self._require_era(era, method)
            return self._result(era, {"prompts": list_prompts()}, method)
        if method == "prompts/get":
            self._require_era(era, method)
            name = params_dict.get("name")
            if not isinstance(name, str) or not name:
                raise McpError(
                    ErrorCode.InvalidParams,
                    "prompts/get requires params.name (string)",
                )
            return self._result(
                era, get_prompt(name, params_dict.get("arguments")), method
            )
        if method == "completion/complete":
            self._require_era(era, method)
            return self._result(era, complete_argument(self.ctx, params), method)
        # Includes logging/setLevel, subscriptions/listen, tasks/*:
        # not advertised in capabilities, not implemented.
        raise McpError(ErrorCode.MethodNotFound, f"Method not found: {method}")

    def _require_era(self, era: str, method: str) -> None:
        if era == "legacy" and not self.legacy_initialized:
            raise McpError(
                ErrorCode.InvalidRequest,
                "Server not initialized: send initialize (legacy era) or "
                f"include modern params._meta before {method}",
            )

    @staticmethod
    def _result(
        era: str, value: dict[str, Any], method: str
    ) -> dict[str, Any]:
        if era != "modern":
            return value
        # Modern era: resultType on every result; cache hints
        # required on discover/list/read results (2026-07-28).
        # Static surfaces may be cached for an hour; bundle-derived
        # resources get ttlMs 0 (edits land on the next call).
        # cacheScope is always private: a bundle may be private.
        shaped = {**value, "resultType": "complete"}
        if method in _CACHE_HINT_METHODS:
            shaped["ttlMs"] = 3600000 if method in _STATIC_CACHE_METHODS else 0
            shaped["cacheScope"] = "private"
        return _with_modern_meta(shaped)

    def _emit_progress(self, params: Any, message: str) -> None:
        meta = params.get("_meta") if isinstance(params, dict) else None
        token = meta.get("progressToken") if isinstance(meta, dict) else None
        # bool is an int subclass; Node's typeof check excludes it.
        if (
            not isinstance(token, (str, int, float))
            or isinstance(token, bool)
            or self.emit_notification is None
        ):
            return
        # One start notification: execution is synchronous, so the
        # final response is the completion signal.
        self.emit_notification(
            {
                "jsonrpc": "2.0",
                "method": "notifications/progress",
                "params": {
                    "progressToken": token,
                    "progress": 0,
                    "total": 1,
                    "message": message,
                },
            }
        )


def run_mcp_server(
    root: str | Path | None = None,
    cache_dir: str | Path | None = None,
    input_stream: TextIO | None = None,
    output_stream: TextIO | None = None,
    log: Callable[[str], None] | None = None,
) -> int:
    """Run the stdio server until EOF / SIGINT / SIGTERM.

    input_stream/output_stream/log are injectable for tests; defaults
    are sys.stdin/sys.stdout/sys.stderr. Returns the process exit
    code (0 on clean shutdown). Root validation failures raise the
    CLI's handled errors before anything is read or written, so the
    caller can exit 2.
    """
    validated_root = validate_root(root)
    source = input_stream if input_stream is not None else sys.stdin
    sink = output_stream if output_stream is not None else sys.stdout
    if input_stream is None:
        # Protocol is UTF-8; undecodable bytes become replacement
        # characters (and then a parse error), never a crash -- the
        # same leniency Node's setEncoding("utf-8") gives.
        for stream in (source, sink):
            reconfigure = getattr(stream, "reconfigure", None)
            if reconfigure is not None:
                try:
                    reconfigure(encoding="utf-8", errors="replace")
                except (ValueError, OSError):
                    pass
    if log is None:

        def log(line: str) -> None:  # noqa: F811 - default logger
            sys.stderr.write(f"{line}\n")
            sys.stderr.flush()

    temp_cache_dir: str | None = None
    effective_cache_dir = cache_dir
    if not effective_cache_dir:
        temp_cache_dir = tempfile.mkdtemp(prefix="okf-mcp-cache-")
        effective_cache_dir = temp_cache_dir

    ctx = {"root": validated_root, "cache_dir": effective_cache_dir, "log": log}
    dispatcher = Dispatcher(ctx)
    log(
        f"okf-runtime {SERVER_INFO['version']} mcp server ready "
        f"(root={validated_root}, read-only, stdio)"
    )

    def write_line(value: dict[str, Any]) -> None:
        sink.write(
            json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n"
        )
        sink.flush()

    def handle_line(line: str) -> None:
        if not line.strip():
            return
        try:
            message = json.loads(line)
        except ValueError:
            write_line(_error_response(None, ErrorCode.ParseError, "Parse error"))
            return
        notifications: list[dict[str, Any]] = []
        response = dispatcher.handle(message, notifications.append)
        for notification in notifications:
            write_line(notification)
        if response is not None:
            write_line(response)

    # Signals only make sense on the real stdin; a SIGINT/SIGTERM ends
    # the read loop the same way EOF does (clean exit 0, temp cache
    # removed). Python runs handlers on the main thread between
    # bytecodes; raising KeyboardInterrupt out of the blocking read
    # is the stdlib way to break it.
    handle_signals = input_stream is None
    previous_handlers: dict[int, Any] = {}
    if handle_signals:

        def _on_signal(signum: int, frame: Any) -> None:
            raise KeyboardInterrupt

        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                previous_handlers[sig] = signal.signal(sig, _on_signal)
            except (ValueError, OSError):
                # Not the main thread / unsupported: EOF still works.
                previous_handlers.pop(sig, None)

    try:
        for raw_line in source:
            handle_line(raw_line.rstrip("\r\n"))
    except KeyboardInterrupt:
        pass
    except BrokenPipeError:
        # Host closed the pipe: shut down quietly (exit 0), pointing
        # stdout at /dev/null so interpreter shutdown does not report
        # a second broken-pipe error.
        try:
            import os

            devnull = os.open(os.devnull, os.O_WRONLY)
            os.dup2(devnull, sys.stdout.fileno())
        except (OSError, ValueError):
            pass
    finally:
        for sig, handler in previous_handlers.items():
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass
        if temp_cache_dir is not None:
            shutil.rmtree(temp_cache_dir, ignore_errors=True)
    return 0
