"""MCP server tests: golden transcripts for both protocol eras
(legacy initialize, modern 2026-07-28 stateless), the 18-tool
read-only surface, resources, error semantics, and entry grammar.

Mirror of node/test/mcp.test.mjs -- the Python server must answer
exactly as the Node one does. Each test spawns the real CLI over
stdio against repo fixtures.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from okf_runtime.mcp.protocol import classify_era  # noqa: E402
from okf_runtime.mcp.tools import concept_uri, parse_concept_uri, to_structured  # noqa: E402

FIXTURES = REPO_ROOT / "tests" / "fixtures"
VERSION = re.search(
    r'^version\s*=\s*"([^"]+)"',
    (REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8"),
    re.MULTILINE,
).group(1)

MODERN_META = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": {"name": "mcp-test", "version": "0"},
    # clientCapabilities deliberately omitted: tolerated (leniency).
}


class Server:
    """A spawned `okf mcp` process speaking newline JSON-RPC."""

    def __init__(self, argv: list[str]):
        env = {
            **os.environ,
            "PYTHONPATH": str(REPO_ROOT),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        self.child = subprocess.Popen(
            [sys.executable, "-B", "-m", "okf_runtime.cli", *argv],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            cwd=REPO_ROOT,
            env=env,
        )
        self._stderr_chunks: list[str] = []
        self._stderr_thread = threading.Thread(target=self._drain_stderr, daemon=True)
        self._stderr_thread.start()
        self._next_id = 1

    def _drain_stderr(self) -> None:
        assert self.child.stderr is not None
        for chunk in self.child.stderr:
            self._stderr_chunks.append(chunk)

    def stderr(self) -> str:
        return "".join(self._stderr_chunks)

    def send_raw(self, line: str) -> None:
        assert self.child.stdin is not None
        self.child.stdin.write(line + "\n")
        self.child.stdin.flush()

    def notify(self, method: str, params: dict | None = None) -> None:
        self.send_raw(json.dumps({"jsonrpc": "2.0", "method": method, "params": params}))

    def next_response(self) -> dict:
        assert self.child.stdout is not None
        line = self.child.stdout.readline()
        if not line:
            raise AssertionError(f"server closed stdout; stderr: {self.stderr()}")
        return json.loads(line)

    def request(self, method: str, params: dict | None = None) -> dict:
        request_id = self._next_id
        self._next_id += 1
        message: dict = {"jsonrpc": "2.0", "id": request_id, "method": method}
        if params is not None:
            message["params"] = params
        self.send_raw(json.dumps(message))
        response = self.next_response()
        assert response["id"] == request_id, f"response id for {method}"
        assert response["jsonrpc"] == "2.0"
        return response

    def initialize(self, version: str = "2025-06-18") -> dict:
        response = self.request(
            "initialize",
            {
                "protocolVersion": version,
                "capabilities": {},
                "clientInfo": {"name": "mcp-test", "version": "0"},
            },
        )
        self.notify("notifications/initialized")
        return response

    def call_tool(self, name: str, args: dict, meta: dict | None = None) -> dict:
        params: dict = {"name": name, "arguments": args}
        if meta:
            params["_meta"] = meta
        response = self.request("tools/call", params)
        assert "result" in response, json.dumps(response)
        return response["result"]

    def close(self) -> int:
        assert self.child.stdin is not None
        self.child.stdin.close()
        try:
            code = self.child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.child.kill()
            code = self.child.wait(timeout=10)
        self._stderr_thread.join(timeout=5)
        for stream in (self.child.stdout, self.child.stderr):
            if stream is not None:
                stream.close()
        return code

    def kill(self) -> None:
        if self.child.poll() is None:
            self.child.kill()
            self.child.wait(timeout=10)


class McpServerTests(unittest.TestCase):
    def start(self, argv: list[str]) -> Server:
        server = Server(argv)
        self.addCleanup(server.kill)
        return server

    def temp_dir(self) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        return Path(tmp.name)

    def test_legacy_era_initialize_golden_transcript(self) -> None:
        server = self.start(["--root", str(FIXTURES / "samples"), "mcp"])
        response = server.initialize("2025-06-18")
        self.assertEqual(
            response["result"]["capabilities"],
            {
                "tools": {"listChanged": False},
                "resources": {"subscribe": False, "listChanged": False},
                "prompts": {"listChanged": False},
                "completions": {},
            },
        )
        self.assertEqual(response["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual(
            response["result"]["serverInfo"],
            {"name": "okf-runtime", "title": "OKF Runtime", "version": VERSION},
        )
        self.assertRegex(response["result"]["instructions"], r"[Rr]ead-only")
        self.assertIn("trust_tier", response["result"]["instructions"])

        ping = server.request("ping")
        self.assertEqual(ping["result"], {})
        self.assertEqual(server.close(), 0, "clean EOF shutdown")
        self.assertIn("mcp server ready", server.stderr())

    def test_legacy_era_unknown_initialize_version_negotiates_latest(self) -> None:
        server = self.start(["mcp", "--root", str(FIXTURES / "samples")])
        response = server.initialize("1999-01-01")
        self.assertEqual(response["result"]["protocolVersion"], "2025-11-25")
        server.close()

    def test_modern_era_bare_discover_and_stateless_meta_transcript(self) -> None:
        server = self.start(["mcp", "--root", str(FIXTURES / "samples")])

        # Bare server/discover (no _meta) is answered: era leniency.
        discover = server.request("server/discover")
        self.assertEqual(
            discover["result"]["supportedVersions"],
            ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
        )
        self.assertEqual(discover["result"]["serverInfo"]["name"], "okf-runtime")
        self.assertEqual(
            discover["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
            "okf-runtime",
        )
        # Modern results carry resultType; discover/list/read also
        # carry cache hints (private scope).
        self.assertEqual(discover["result"]["resultType"], "complete")
        self.assertEqual(discover["result"]["ttlMs"], 3600000)
        self.assertEqual(discover["result"]["cacheScope"], "private")

        # No initialize handshake: _meta alone authorizes the request,
        # and missing clientCapabilities is tolerated.
        trust = server.call_tool("okf_trust", {}, MODERN_META)
        self.assertIs(trust["isError"], False)
        self.assertGreater(trust["structuredContent"]["concept_count"], 0)
        self.assertEqual(
            trust["_meta"]["io.modelcontextprotocol/serverInfo"]["version"], VERSION
        )

        # Unsupported modern version -> -32022 with supported/requested.
        bad_version = server.request(
            "tools/list",
            {"_meta": {"io.modelcontextprotocol/protocolVersion": "2099-01-01"}},
        )
        self.assertEqual(bad_version["error"]["code"], -32022)
        self.assertEqual(bad_version["error"]["data"]["requested"], "2099-01-01")
        self.assertIn("2026-07-28", bad_version["error"]["data"]["supported"])

        # Modern-shaped _meta without a version is strict: -32602.
        no_version = server.request(
            "tools/list",
            {"_meta": {"io.modelcontextprotocol/clientInfo": {"name": "x", "version": "0"}}},
        )
        self.assertEqual(no_version["error"]["code"], -32602)

        # Modern resource-not-found is -32602 (legacy is -32002, below).
        missing = server.request(
            "resources/read",
            {"uri": "okf://concept/concepts/no-such-concept", "_meta": MODERN_META},
        )
        self.assertEqual(missing["error"]["code"], -32602)
        self.assertIn("Resource not found", missing["error"]["message"])

        server.close()

    def test_tools_list_exactly_18_read_only_tools_no_compose(self) -> None:
        server = self.start(["--root", str(FIXTURES / "samples"), "mcp"])
        server.initialize()
        result = server.request("tools/list")["result"]
        self.assertEqual(
            [tool["name"] for tool in result["tools"]],
            [
                "okf_discover",
                "okf_catalog",
                "okf_query",
                "okf_show",
                "okf_links",
                "okf_backlinks",
                "okf_graph",
                "okf_ancestors",
                "okf_descendants",
                "okf_references",
                "okf_trust",
                "okf_lint_links",
                "okf_verify_sources",
                "okf_bundle_info",
                "okf_manifest",
                "okf_imports",
                "okf_conformance",
                "okf_computations",
            ],
        )
        for tool in result["tools"]:
            self.assertIs(tool["annotations"]["readOnlyHint"], True, tool["name"])
            self.assertIs(tool["annotations"]["destructiveHint"], False, tool["name"])
            self.assertEqual(tool["inputSchema"]["type"], "object", tool["name"])
            self.assertNotIn("outputSchema", tool, tool["name"])
            self.assertGreater(len(tool["description"]), 0, tool["name"])
        prompts = server.request("prompts/list")
        self.assertEqual(
            [prompt["name"] for prompt in prompts["result"]["prompts"]],
            ["answer-with-citations", "trust-audit", "compare-concepts"],
        )
        server.close()

    def test_prompts_get_completion_progress_cache_hints(self) -> None:
        server = self.start(["--root", str(FIXTURES / "samples"), "mcp"])
        server.initialize()

        answer = server.request(
            "prompts/get",
            {
                "name": "answer-with-citations",
                "arguments": {
                    "question": "What is OKF?",
                    "concept_id": "concepts/okf_runtime",
                },
            },
        )
        self.assertIn("What is OKF?", answer["result"]["messages"][0]["content"]["text"])
        self.assertIn("trust_tier", answer["result"]["messages"][0]["content"]["text"])
        self.assertEqual(answer["result"]["messages"][0]["role"], "user")

        audit = server.request(
            "prompts/get", {"name": "trust-audit", "arguments": {}}
        )
        self.assertIn(
            "bundle as a whole", audit["result"]["messages"][0]["content"]["text"]
        )

        compare = server.request(
            "prompts/get",
            {
                "name": "compare-concepts",
                "arguments": {"concept_a": "concepts/a", "concept_b": "concepts/b"},
            },
        )
        self.assertIn(
            "concepts/a and concepts/b",
            compare["result"]["messages"][0]["content"]["text"],
        )

        missing_arg = server.request(
            "prompts/get",
            {"name": "compare-concepts", "arguments": {"concept_a": "concepts/a"}},
        )
        self.assertEqual(missing_arg["error"]["code"], -32602)
        unknown_prompt = server.request(
            "prompts/get", {"name": "nope", "arguments": {}}
        )
        self.assertEqual(unknown_prompt["error"]["code"], -32602)

        completion = server.request(
            "completion/complete",
            {
                "ref": {"type": "ref/prompt", "name": "trust-audit"},
                "argument": {"name": "concept_id", "value": "okf"},
            },
        )
        self.assertIn(
            "concepts/okf_runtime", completion["result"]["completion"]["values"]
        )
        self.assertIs(completion["result"]["completion"]["hasMore"], False)

        resource_completion = server.request(
            "completion/complete",
            {
                "ref": {"type": "ref/resource", "uri": "okf://concept/{+conceptId}"},
                "argument": {"name": "conceptId", "value": "concepts/okf"},
            },
        )
        self.assertEqual(
            resource_completion["result"]["completion"]["values"],
            ["concepts/okf_runtime", "concepts/okf_spec"],
        )

        no_completion = server.request(
            "completion/complete",
            {
                "ref": {"type": "ref/prompt", "name": "answer-with-citations"},
                "argument": {"name": "question", "value": "wh"},
            },
        )
        self.assertEqual(no_completion["result"]["completion"]["values"], [])

        # Progress: a progressToken yields one notifications/progress
        # line before the tools/call response.
        server.send_raw(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 900,
                    "method": "tools/call",
                    "params": {
                        "name": "okf_trust",
                        "arguments": {},
                        "_meta": {"progressToken": "tok-1"},
                    },
                }
            )
        )
        progress = server.next_response()
        self.assertEqual(progress["method"], "notifications/progress")
        self.assertEqual(progress["params"]["progressToken"], "tok-1")
        self.assertEqual(progress["params"]["progress"], 0)
        call_response = server.next_response()
        self.assertEqual(call_response["id"], 900)
        self.assertIs(call_response["result"]["isError"], False)
        # Legacy results carry no resultType/cache hints.
        self.assertNotIn("resultType", call_response["result"])

        server.close()

        # Modern list/read results carry cache hints; tools/call does not.
        modern = self.start(["mcp", "--root", str(FIXTURES / "samples")])
        tools = modern.request("tools/list", {"_meta": MODERN_META})
        self.assertEqual(tools["result"]["resultType"], "complete")
        self.assertEqual(tools["result"]["ttlMs"], 3600000)
        self.assertEqual(tools["result"]["cacheScope"], "private")
        resources = modern.request("resources/list", {"_meta": MODERN_META})
        self.assertEqual(resources["result"]["ttlMs"], 0)
        self.assertEqual(resources["result"]["cacheScope"], "private")
        call = modern.call_tool("okf_trust", {}, MODERN_META)
        self.assertEqual(call["resultType"], "complete")
        self.assertNotIn("ttlMs", call)
        modern.close()

    def test_tools_call_all_18_tools_structured_content_shape(self) -> None:
        server = self.start(["--root", str(FIXTURES / "samples"), "mcp"])
        server.initialize()

        discover = server.call_tool("okf_discover", {})
        self.assertIsInstance(discover["structuredContent"]["results"], list)
        self.assertGreater(discover["structuredContent"]["results"][0]["markdown_files"], 0)

        catalog = server.call_tool("okf_catalog", {"short": True})
        ids = [r["id"] for r in catalog["structuredContent"]["results"]]
        self.assertIn("concepts/okf_runtime", ids)
        # Text content is the unwrapped CLI JSON.
        self.assertEqual(
            json.loads(catalog["content"][0]["text"]),
            catalog["structuredContent"]["results"],
        )

        full = server.call_tool("okf_catalog", {})
        record = next(
            r for r in full["structuredContent"]["results"] if r["id"] == "concepts/okf_runtime"
        )
        self.assertIn("trust_tier", record)
        self.assertIn("is_stale", record)

        query = server.call_tool("okf_query", {"filters": {"type": "Metric"}})
        self.assertGreater(len(query["structuredContent"]["results"]), 0)
        self.assertTrue(
            all(r["metadata"]["type"] == "Metric" for r in query["structuredContent"]["results"])
        )

        show = server.call_tool(
            "okf_show", {"concept_id": "concepts/okf_runtime", "include_body": True}
        )
        self.assertEqual(show["structuredContent"]["id"], "concepts/okf_runtime")
        self.assertGreater(len(show["structuredContent"]["body"]), 0)

        links = server.call_tool("okf_links", {"concept_id": "concepts/okf_runtime"})
        self.assertIsInstance(links["structuredContent"]["results"], list)
        all_links = server.call_tool("okf_links", {})
        self.assertIsInstance(all_links["structuredContent"]["concepts/okf_runtime"], list)

        backlinks = server.call_tool(
            "okf_backlinks",
            {"concept_id": "bundles/acme_retail/policies/revenue-recognition"},
        )
        self.assertIsInstance(backlinks["structuredContent"]["results"], list)

        graph = server.call_tool(
            "okf_graph", {"concept_id": "concepts/okf_runtime", "depth": 2}
        )
        self.assertEqual(graph["structuredContent"]["start"], "concepts/okf_runtime")
        self.assertIn("concepts/okf_runtime", graph["structuredContent"]["nodes"])

        trust = server.call_tool("okf_trust", {})
        self.assertGreater(trust["structuredContent"]["concept_count"], 0)
        self.assertTrue(trust["structuredContent"]["trust_tiers"])

        for name in ("okf_lint_links", "okf_computations"):
            result = server.call_tool(name, {})
            self.assertIs(result["isError"], False, name)
            self.assertIsInstance(result["structuredContent"]["results"], list, name)
        verify = server.call_tool("okf_verify_sources", {})
        self.assertIsInstance(verify["structuredContent"]["checked"], int)
        info = server.call_tool("okf_bundle_info", {})
        self.assertEqual(info["structuredContent"]["okf_version"], "0.2")
        conformance = server.call_tool("okf_conformance", {})
        self.assertIsInstance(conformance["structuredContent"]["conformant"], bool)

        for name in ("okf_ancestors", "okf_descendants", "okf_references"):
            result = server.call_tool(
                name, {"concept_id": "concepts/okf_runtime", "count": True}
            )
            self.assertIs(result["isError"], False, name)
            self.assertEqual(
                result["structuredContent"]["start"], "concepts/okf_runtime", name
            )
            self.assertIsInstance(result["structuredContent"]["count"], int, name)
        manifest = server.call_tool("okf_manifest", {})
        self.assertIn("ontologies", manifest["structuredContent"])
        self.assertIn("totals", manifest["structuredContent"])
        imports = server.call_tool("okf_imports", {"count": True})
        self.assertIsInstance(imports["structuredContent"]["count"], int)
        projected = server.call_tool("okf_catalog", {"count": True})
        self.assertGreater(projected["structuredContent"]["count"], 0)
        queried = server.call_tool(
            "okf_query",
            {"filters": {"type": "Metric"}, "fields": ["id", "title"]},
        )
        self.assertTrue(
            all(
                set(record) == {"id", "title"}
                for record in queried["structuredContent"]["results"]
            )
        )

        server.close()

    def test_tool_text_content_byte_identical_to_cli_json(self) -> None:
        samples = FIXTURES / "samples"
        server = self.start(["--root", str(samples), "mcp"])
        server.initialize()
        env = {**os.environ, "PYTHONPATH": str(REPO_ROOT), "PYTHONDONTWRITEBYTECODE": "1"}
        for tool, args, cli_args in [
            ("okf_catalog", {"short": True}, ["catalog", "--short"]),
            ("okf_trust", {}, ["trust"]),
            ("okf_query", {"filters": {"type": "Metric"}}, ["query", "type=Metric"]),
        ]:
            result = server.call_tool(tool, args)
            cli = subprocess.run(
                [
                    sys.executable, "-B", "-m", "okf_runtime.cli",
                    "--root", str(samples),
                    "--cache-dir", str(self.temp_dir() / "cache"),
                    *cli_args,
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                cwd=REPO_ROOT,
                env=env,
                timeout=60,
            )
            self.assertEqual(cli.returncode, 0, cli.stderr)
            self.assertEqual(result["content"][0]["text"], cli.stdout.rstrip("\n"), tool)
        server.close()

    def test_tool_errors_are_is_error_results_server_survives(self) -> None:
        server = self.start(["--root", str(FIXTURES / "samples"), "mcp"])
        server.initialize()

        unknown = server.call_tool("okf_show", {"concept_id": "concepts/nope"})
        self.assertIs(unknown["isError"], True)
        # CLI stderr quoting for KeyError-style errors.
        self.assertEqual(unknown["content"][0]["text"], "'Unknown concept: concepts/nope'")

        bad_depth = server.call_tool(
            "okf_graph", {"concept_id": "concepts/okf_runtime", "depth": -1}
        )
        self.assertIs(bad_depth["isError"], True)
        self.assertIn("depth must be >= 0", bad_depth["content"][0]["text"])

        bad_filter = server.call_tool("okf_query", {"filters": {"foo[bar": "x"}})
        self.assertIs(bad_filter["isError"], True)
        self.assertIn("Invalid metadata path", bad_filter["content"][0]["text"])

        missing_arg = server.call_tool("okf_show", {})
        self.assertIs(missing_arg["isError"], True)
        self.assertIn("concept_id is required", missing_arg["content"][0]["text"])

        unknown_arg = server.call_tool("okf_trust", {"bogus": 1})
        self.assertIs(unknown_arg["isError"], True)
        self.assertIn("unknown argument", unknown_arg["content"][0]["text"])

        # Unknown tool is a protocol error, not an isError result.
        unknown_tool = server.request(
            "tools/call", {"name": "okf_compose", "arguments": {"topic": "x"}}
        )
        self.assertEqual(unknown_tool["error"]["code"], -32602)
        self.assertIn("Unknown tool", unknown_tool["error"]["message"])

        # Still serving after all of that.
        ping = server.request("ping")
        self.assertEqual(ping["result"], {})
        server.close()

    def test_resources_list_template_read_legacy_not_found(self) -> None:
        server = self.start(["--root", str(FIXTURES / "v03-bundle"), "mcp"])
        server.initialize()

        templates = server.request("resources/templates/list")
        self.assertEqual(len(templates["result"]["resourceTemplates"]), 1)
        self.assertEqual(
            templates["result"]["resourceTemplates"][0]["uriTemplate"],
            "okf://concept/{+conceptId}",
        )

        listing = server.request("resources/list")
        self.assertGreater(len(listing["result"]["resources"]), 0)
        self.assertNotIn("nextCursor", listing["result"], "single page under 100")
        entry = next(
            (r for r in listing["result"]["resources"]
             if r["uri"] == "okf://concept/concepts/my%20file"),
            None,
        )
        self.assertIsNotNone(entry, "space in concept id is percent-encoded")
        self.assertEqual(entry["mimeType"], "text/markdown")

        read = server.request(
            "resources/read", {"uri": "okf://concept/concepts/my%20file"}
        )
        content = read["result"]["contents"][0]
        self.assertEqual(content["mimeType"], "text/markdown")
        self.assertTrue(content["text"].startswith("---"), "raw markdown incl. frontmatter")
        self.assertEqual(content["_meta"]["okf/conceptId"], "concepts/my file")
        self.assertIn("okf/trustTier", content["_meta"])

        missing = server.request(
            "resources/read", {"uri": "okf://concept/concepts/no-such-concept"}
        )
        self.assertEqual(missing["error"]["code"], -32002, "legacy resource-not-found")
        self.assertEqual(
            missing["error"]["data"]["uri"], "okf://concept/concepts/no-such-concept"
        )

        bad_cursor = server.request("resources/list", {"cursor": "not-a-cursor"})
        self.assertEqual(bad_cursor["error"]["code"], -32602)
        server.close()

    def test_resources_pagination_and_read_only_bundle(self) -> None:
        bundle = self.temp_dir() / "bundle"
        (bundle / "concepts").mkdir(parents=True)
        (bundle / "index.md").write_text("# Index\n", encoding="utf-8")
        for i in range(105):
            concept_id = f"c{i:03d}"
            (bundle / "concepts" / f"{concept_id}.md").write_text(
                f"---\ntype: Concept\ntitle: {concept_id}\n---\nBody {concept_id}.\n",
                encoding="utf-8",
            )
        server = self.start(["mcp", "--root", str(bundle)])
        server.initialize()
        server.call_tool("okf_catalog", {})

        page1 = server.request("resources/list")
        self.assertEqual(len(page1["result"]["resources"]), 100)
        self.assertTrue(page1["result"]["nextCursor"])
        page2 = server.request(
            "resources/list", {"cursor": page1["result"]["nextCursor"]}
        )
        self.assertEqual(len(page2["result"]["resources"]), 5)
        self.assertNotIn("nextCursor", page2["result"])
        uris = [r["uri"] for r in page1["result"]["resources"] + page2["result"]["resources"]]
        self.assertEqual(len(set(uris)), 105, "no overlap between pages")
        server.close()

        self.assertFalse(
            (bundle / ".cache").exists(),
            "serving must not write into the bundle (temp cache by default)",
        )

    def test_malformed_input_batching_notifications_pre_initialize(self) -> None:
        server = self.start(["--root", str(FIXTURES / "samples"), "mcp"])

        # Ping is allowed before initialize; other legacy requests are not.
        ping = server.request("ping")
        self.assertEqual(ping["result"], {})
        early = server.request("tools/list")
        self.assertEqual(early["error"]["code"], -32600)
        self.assertIn("not initialized", early["error"]["message"])

        # Malformed line -> parse error, server keeps serving.
        server.send_raw("this is not json")
        parse_error = server.next_response()
        self.assertIsNone(parse_error["id"])
        self.assertEqual(parse_error["error"]["code"], -32700)

        # Batch array -> invalid request (no batching either era).
        server.send_raw(json.dumps([{"jsonrpc": "2.0", "id": 1, "method": "ping"}]))
        batch = server.next_response()
        self.assertEqual(batch["error"]["code"], -32600)

        # Unknown notification gets no response; the next response is ping's.
        server.notify("notifications/unknown-thing", {"x": 1})
        server.notify("notifications/cancelled", {"requestId": 99})
        after = server.request("ping")
        self.assertEqual(after["result"], {})

        server.initialize()
        tools = server.request("tools/list")
        self.assertEqual(len(tools["result"]["tools"]), 18)
        self.assertEqual(server.close(), 0)

    def test_entry_grammar_both_root_positions_fail_fast_help(self) -> None:
        samples = str(FIXTURES / "samples")
        for argv in [
            ["--root", samples, "mcp"],
            ["mcp", "--root", samples],
            # Subcommand --root wins over the global one.
            ["--root", str(FIXTURES / "v03-bundle"), "mcp", "--root", samples],
        ]:
            server = self.start(argv)
            server.initialize()
            info = server.call_tool("okf_bundle_info", {})
            self.assertEqual(info["structuredContent"]["okf_version"], "0.2", " ".join(argv))
            self.assertEqual(server.close(), 0)

        env = {**os.environ, "PYTHONPATH": str(REPO_ROOT), "PYTHONDONTWRITEBYTECODE": "1"}

        def run_cli(argv: list[str]) -> subprocess.CompletedProcess:
            return subprocess.run(
                [sys.executable, "-B", "-m", "okf_runtime.cli", *argv],
                capture_output=True,
                text=True,
                encoding="utf-8",
                input="",
                cwd=REPO_ROOT,
                env=env,
                timeout=60,
            )

        missing = run_cli(["mcp", "--root", str(self.temp_dir() / "missing")])
        self.assertEqual(missing.returncode, 2)
        self.assertEqual(missing.stdout, "", "nothing on stdout when root is invalid")
        self.assertIn("Bundle root does not exist", missing.stderr)

        file_root = run_cli(["--root", str(FIXTURES / "samples" / "index.md"), "mcp"])
        self.assertEqual(file_root.returncode, 2)
        self.assertIn("not a directory", file_root.stderr)

        yaml_format = run_cli(["--root", samples, "--format", "yaml", "mcp"])
        self.assertEqual(yaml_format.returncode, 2)
        self.assertIn("--format is not supported", yaml_format.stderr)

        help_result = run_cli(["mcp", "--help"])
        self.assertEqual(help_result.returncode, 0)
        self.assertIn("usage: okf mcp", help_result.stdout)
        self.assertIn("--root ROOT", help_result.stdout)

    def test_explicit_cache_dir_is_the_only_write(self) -> None:
        bundle = self.temp_dir() / "bundle"
        bundle.mkdir(parents=True)
        (bundle / "index.md").write_text(
            "---\nokf_version: \"0.3\"\ntitle: T\n---\n# T\n", encoding="utf-8"
        )
        (bundle / "a.md").write_text(
            "---\ntype: Concept\ntitle: A\n---\nBody.\n", encoding="utf-8"
        )
        cache_dir = self.temp_dir() / "cache"
        server = self.start(
            ["mcp", "--root", str(bundle), "--cache-dir", str(cache_dir)]
        )
        server.initialize()
        server.call_tool("okf_catalog", {})
        self.assertEqual(server.close(), 0)
        self.assertTrue((cache_dir / "manifest.json").is_file())
        self.assertFalse((bundle / ".cache").exists())


class McpUnitTests(unittest.TestCase):
    def test_concept_uri_round_trip_and_strict_decode(self) -> None:
        self.assertEqual(concept_uri("concepts/my file"), "okf://concept/concepts/my%20file")
        self.assertEqual(parse_concept_uri("okf://concept/concepts/my%20file"), "concepts/my file")
        # encodeURIComponent's unescaped set stays unescaped.
        self.assertEqual(concept_uri("a/b!c~d'e(f)"), "okf://concept/a/b!c~d'e(f)")
        self.assertIsNone(parse_concept_uri("okf://concept/"))
        self.assertIsNone(parse_concept_uri("okf://other/x"))
        self.assertIsNone(parse_concept_uri("okf://concept/%zz"))
        self.assertIsNone(parse_concept_uri("okf://concept/%ff"))

    def test_to_structured_non_finite_and_big_int(self) -> None:
        self.assertEqual(to_structured(float("inf")), "Infinity")
        self.assertEqual(to_structured(float("-inf")), "-Infinity")
        self.assertEqual(to_structured(float("nan")), "NaN")
        self.assertEqual(to_structured(2**60), str(2**60))
        self.assertEqual(to_structured({"a": [1, 1.5, True, None]}), {"a": [1, 1.5, True, None]})

    def test_classify_era_bare_meta_spellings(self) -> None:
        modern = classify_era("tools/list", {"_meta": {"protocolVersion": "2026-07-28"}})
        self.assertEqual(modern["era"], "modern")
        self.assertEqual(classify_era("tools/list", None)["era"], "legacy")
        self.assertEqual(classify_era("server/discover", None)["era"], "modern")


if __name__ == "__main__":
    unittest.main()
