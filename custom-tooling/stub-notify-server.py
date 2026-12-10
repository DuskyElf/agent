"""Fake T3 MCP endpoint for the notification daemon checks. stdlib only.

Speaks the MCP streamable-HTTP wire the Python client in tooling/t3mcp.py
expects: initialize, notifications/initialized, tools/call answered as plain
JSON on POST /mcp. The world lives in a JSON file the test rewrites between
ticks, so one daemon can watch a run finish, a machine go down, and a thread
disappear:

    {
      "links": ["asus"],                    asus is linked when named
      "down": ["homelab"],                  machines whose calls fail
      "threads": {"homelab": [...], "asus": [...]},
      "items": {"<threadId>": [{"type": ..., "text": ..., "runId": ...}]}
    }

A thread object carries the fields the daemon reads: threadId, title,
status, settled, snoozed, latestRunId, link.

Usage: python3 stub-notify-server.py PORT WORLD_FILE
Prints the chosen port as its first line, then serves until killed.
"""

import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

ASUS_ENV = "env-asus-notify"
HOME_ENV = "env-homelab-notify"
WORLD = sys.argv[2] if len(sys.argv) > 2 else ""


def world():
    try:
        with open(WORLD, encoding="utf-8") as handle:
            loaded = json.load(handle)
    except (OSError, ValueError):
        loaded = {}
    if not isinstance(loaded, dict):
        loaded = {}
    return {
        "links": loaded.get("links") or [],
        "down": loaded.get("down") or [],
        "threads": loaded.get("threads") or {},
        "items": loaded.get("items") or {},
    }


def machine_of(arguments):
    if (arguments or {}).get("environmentId") == ASUS_ENV:
        return "asus"
    return "homelab"


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, payload, session=None):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        if session is not None:
            self.send_header("mcp-session-id", session)
        self.end_headers()
        self.wfile.write(body)

    def _result(self, ident, result):
        self._send(200, {"jsonrpc": "2.0", "id": ident, "result": result}, session="notify-session")

    def _tool(self, ident, payload, is_error=False):
        self._result(
            ident,
            {"content": [{"type": "text", "text": json.dumps(payload)}], "isError": is_error},
        )

    def _tool_error(self, ident, code, message):
        self._tool(ident, {"code": code, "message": message}, is_error=True)

    def do_GET(self):
        self._send(405, {"error": "method not allowed"})

    def do_DELETE(self):
        self._send(200, {})

    def do_POST(self):
        if self.path != "/mcp":
            self._send(404, {"error": "no such stub route"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        try:
            message = json.loads(self.rfile.read(length) or b"null")
        except ValueError:
            self._send(400, {"error": "not json"})
            return
        if not isinstance(message, dict):
            self._send(400, {"error": "not an object"})
            return
        method = message.get("method")
        ident = message.get("id")
        params = message.get("params") or {}
        current = world()

        if method == "initialize":
            self._result(
                ident,
                {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "serverInfo": {"name": "stub-notify", "version": "0"},
                },
            )
            return
        if method == "notifications/initialized":
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if method == "tools/list":
            self._result(
                ident,
                {
                    "tools": [
                        {"name": name, "description": name, "inputSchema": {"type": "object"}}
                        for name in ("t3_environment_links", "t3_thread_list", "t3_thread_read")
                    ]
                },
            )
            return
        if method != "tools/call":
            self._send(
                200,
                {"jsonrpc": "2.0", "id": ident, "error": {"code": -32601, "message": "no such stub method"}},
            )
            return

        name = params.get("name")
        arguments = params.get("arguments") or {}
        machine = machine_of(arguments)
        if machine in current["down"]:
            self._tool_error(ident, "unreachable", f"{machine} is down for the test")
            return

        if name == "t3_environment_links":
            links = [
                {"label": label, "environmentId": ASUS_ENV, "status": "reachable", "access": "full"}
                for label in current["links"]
                if label == "asus"
            ]
            self._tool(ident, {"links": links, "environmentId": HOME_ENV})
            return
        if name == "t3_thread_list":
            threads = [dict(thread) for thread in current["threads"].get(machine) or []]
            self._tool(ident, {"threads": threads})
            return
        if name == "t3_thread_read":
            wanted = arguments.get("threadId")
            items = [dict(item) for item in current["items"].get(wanted) or []]
            try:
                items = items[: int(arguments.get("limit", len(items)))]
            except (TypeError, ValueError):
                pass
            try:
                cap = int(arguments.get("maxCharsPerItem", 20000))
            except (TypeError, ValueError):
                cap = 20000
            cut = []
            for item in items:
                text = item.get("text") or ""
                if len(text) > cap:
                    item = dict(item, text=text[:cap], textTruncated=True)
                cut.append(item)
            self._tool(ident, {"items": cut})
            return
        self._tool_error(ident, "unknown_tool", "no such stub tool")


if __name__ == "__main__":
    server = HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler)
    print(server.server_port, flush=True)
    server.serve_forever()
