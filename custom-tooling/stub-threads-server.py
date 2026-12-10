"""Fake T3 MCP endpoint for the custom-tooling threads parity checks. stdlib only.

Speaks just enough of the MCP streamable-HTTP wire for the Python client in
tooling/t3mcp.py: initialize, notifications/initialized, tools/call answered
as plain JSON on POST /mcp. Serves a fixed world: two machines behind one
linked environment id, a settled and an unsettled thread, a thread with
tool-call items and a long item for the char cap, a scheduled task bound to
a thread, one project per machine, and one bad project for the exit-2 path.

The mode file (rewritten by test.sh before each phase) selects one failure:

  happy      everything answers
  asus-down  every call carrying the asus environment id fails as a tool
             error, the way homelab reports a machine that does not answer
  unlinked   the link list is empty, so asus has no route
  all-down   every tool call fails, which is the exit-1 path

Usage: python3 stub-threads-server.py PORT MODE_FILE
Prints the chosen port as its first line, then serves until killed.
"""

import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

ASUS_ENV = "env-asus-test"
HOME_ENV = "env-homelab-test"

HOME_PROJECT = {
    "id": "proj-home",
    "title": "Test Project",
    "workspaceRoot": "/tmp/threads-test",
}
ASUSB_PROJECT = {
    "id": "proj-asus",
    "title": "Asus Project",
    "workspaceRoot": "/tmp/threads-asus",
}

LONG_TEXT = "L" * 3000

HOME_ITEMS = [
    {"type": "user_message", "text": "first question"},
    {"type": "assistant_message", "text": "first answer"},
    {"type": "command_execution", "text": "ran the tests"},
    {"type": "user_message", "text": "second question"},
    {"type": "reasoning", "text": "thinking it over"},
    {"type": "assistant_message", "text": "second answer"},
    {"type": "file_change", "text": "touched a file"},
    {"type": "web_search", "text": "looked it up"},
    {"type": "user_message", "text": LONG_TEXT},
    {"type": "dynamic_tool", "text": "dynamic call"},
    {"type": "assistant_message", "text": "third answer"},
    {"type": "user_message", "text": "last word"},
]

HOME_THREADS = [
    {
        "threadId": "mcp:thread:home:AAA11111",
        "title": "Unsettled job",
        "updatedAt": "2026-12-09T10:00:00.000Z",
        "projectId": "proj-home",
        "status": "running",
        "settled": False,
        "snoozed": False,
        "providerInstanceId": "pi",
        "model": "opencode-go/test-model",
    },
    {
        "threadId": "mcp:thread:home:SET00001",
        "title": "Settled chore",
        "updatedAt": "2026-12-08T10:00:00.000Z",
        "projectId": "proj-home",
        "status": "completed",
        "settled": True,
        "snoozed": False,
        "providerInstanceId": "pi",
        "model": "opencode-go/test-model",
    },
    {
        "threadId": "mcp:thread:home:DEADBEEF0A",
        "title": "Alpha task",
        "updatedAt": "2026-12-07T10:00:00.000Z",
        "projectId": "proj-home",
        "status": "idle",
        "settled": False,
        "snoozed": True,
        "snoozedUntil": "2026-12-20T00:00:00.000Z",
    },
    {
        "threadId": "mcp:thread:home:DEADBEEF0B",
        "title": "Beta task",
        "updatedAt": "2026-12-07T09:00:00.000Z",
        "projectId": "proj-home",
        "status": "idle",
        "settled": False,
        "snoozed": False,
        "providerInstanceId": "pi",
    },
]

ASUS_THREADS = [
    {
        "threadId": "mcp:thread:asus:ASUS1111",
        "title": "Asus job",
        "updatedAt": "2026-12-09T09:00:00.000Z",
        "projectId": "proj-asus",
        "status": "idle",
        "settled": False,
        "snoozed": False,
        "providerInstanceId": "pi",
        "model": "opencode-go/test-model",
    }
]

HOME_TASKS = [
    {
        "scheduledTaskId": "task-1",
        "title": "morning",
        "prompt": "run the morning check",
        "schedule": {"type": "fixed_time", "timeOfDay": "09:00"},
        "boundThreadId": "thread:home:AAA11111",
        "enabled": True,
        "projectId": "proj-home",
    },
    {
        "scheduledTaskId": "task-2",
        "title": "evening",
        "prompt": "run the evening check",
        "schedule": {"type": "interval", "everyMs": 3600000},
        "boundThreadId": "thread:home:SET00001",
        "enabled": False,
        "projectId": "proj-home",
    },
]

READ_ITEMS = {
    "mcp:thread:home:AAA11111": HOME_ITEMS,
    "mcp:thread:home:SET00001": [{"type": "user_message", "text": "done long ago"}],
    "mcp:thread:home:DEADBEEF0A": [{"type": "user_message", "text": "alpha says hi"}],
    "mcp:thread:home:DEADBEEF0B": [{"type": "assistant_message", "text": "beta replies"}],
    "mcp:thread:asus:ASUS1111": [{"type": "user_message", "text": "asus says hi"}],
}

MODE_FILE = sys.argv[2] if len(sys.argv) > 2 else ""


def mode():
    try:
        with open(MODE_FILE, encoding="utf-8") as handle:
            return (handle.read().strip().split() or ["happy"])[0]
    except OSError:
        return "happy"


def machine_of(arguments):
    if (arguments or {}).get("environmentId") == ASUS_ENV:
        return "asus"
    return "homelab"


def down_for(arguments, current):
    if current == "all-down":
        return True
    return current == "asus-down" and (arguments or {}).get("environmentId") == ASUS_ENV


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
        self._send(200, {"jsonrpc": "2.0", "id": ident, "result": result}, session="stub-session")

    def _tool(self, ident, payload, is_error=False):
        self._result(
            ident,
            {
                "content": [{"type": "text", "text": json.dumps(payload)}],
                "isError": is_error,
            },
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
        current = mode()

        if method == "initialize":
            self._result(
                ident,
                {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "serverInfo": {"name": "stub-threads", "version": "0"},
                },
            )
            return

        if method == "notifications/initialized":
            body = b""
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
            self.wfile.write(body)
            return

        if method == "tools/list":
            self._result(
                ident,
                {
                    "tools": [
                        {"name": name, "description": name, "inputSchema": {"type": "object"}}
                        for name in (
                            "t3_environment_links",
                            "t3_thread_list",
                            "t3_project_list",
                            "list_scheduled_tasks",
                            "t3_thread_read",
                        )
                    ]
                },
            )
            return

        if method != "tools/call":
            self._send(
                200,
                {
                    "jsonrpc": "2.0",
                    "id": ident,
                    "error": {"code": -32601, "message": "no such stub method"},
                },
            )
            return

        name = params.get("name")
        arguments = params.get("arguments") or {}
        if down_for(arguments, current):
            self._tool_error(ident, "unreachable", "asus is down for the test")
            return

        if name == "t3_environment_links":
            links = []
            if current not in ("unlinked",):
                links = [
                    {
                        "label": "asus",
                        "environmentId": ASUS_ENV,
                        "status": "reachable",
                        "access": "full",
                    }
                ]
            self._tool(ident, {"links": links, "environmentId": HOME_ENV})
            return

        if name == "t3_project_list":
            projects = [HOME_PROJECT] if machine_of(arguments) == "homelab" else [ASUSB_PROJECT]
            self._tool(ident, {"projects": [dict(project) for project in projects]})
            return

        if name == "t3_thread_list":
            threads = [dict(thread) for thread in (HOME_THREADS if machine_of(arguments) == "homelab" else ASUS_THREADS)]
            if arguments.get("settled") is False:
                threads = [thread for thread in threads if not thread.get("settled")]
            if arguments.get("projectId"):
                threads = [thread for thread in threads if thread.get("projectId") == arguments["projectId"]]
            if arguments.get("titleContains"):
                threads = [
                    thread
                    for thread in threads
                    if arguments["titleContains"] in (thread.get("title") or "")
                ]
            if arguments.get("limit") is not None:
                try:
                    threads = threads[: int(arguments["limit"])]
                except (TypeError, ValueError):
                    pass
            self._tool(ident, {"threads": threads})
            return

        if name == "list_scheduled_tasks":
            tasks = [dict(task) for task in HOME_TASKS] if machine_of(arguments) == "homelab" else []
            if arguments.get("projectId"):
                tasks = [task for task in tasks if task.get("projectId") == arguments["projectId"]]
            self._tool(ident, {"tasks": tasks})
            return

        if name == "t3_thread_read":
            wanted = (arguments or {}).get("threadId")
            items = [dict(item) for item in READ_ITEMS.get(wanted, [])]
            try:
                items = items[: int((arguments or {}).get("limit", len(items)))]
            except (TypeError, ValueError):
                pass
            try:
                cap = int((arguments or {}).get("maxCharsPerItem", 20000))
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
