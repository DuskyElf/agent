"""Fake T3 MCP endpoint for the custom-tooling threads parity checks. stdlib only.

Speaks just enough of the MCP streamable-HTTP wire for the Python client in
tooling/t3mcp.py: initialize, notifications/initialized, tools/call answered
as plain JSON on POST /mcp. Serves a fixed world: two machines behind one
linked environment id, a settled and an unsettled thread, a thread with
tool-call items and a long item for the char cap, scheduled tasks bound to
threads, one project per machine, one project per bot run, and one bad
project for the exit-2 path. Launch, send, snooze, rename and configure
answer so `bots` can run its provisioning and wake paths here too.

The read verbs only look; the write verbs change the world, so the world can
be put back between a Python run and a TypeScript run:

  POST /reset  restore the world below and forget the recorded arguments
  GET  /last   {"calls": {tool: arguments}} for the last call of each tool,
               which proves the arguments a write verb sent, not just its
               printed output

The mode file (rewritten by the tests before each phase) holds tokens; the
first one selects a failure and any other one switches a single answer:

  happy        everything answers
  asus-down    every call carrying the asus environment id fails as a tool
               error, the way homelab reports a machine that does not answer
  unlinked     the link list is empty, so asus has no route
  all-down     every tool call fails, which is the exit-1 path
  launch-fail  t3_thread_launch answers a tool error, the failed-create path
  send-fail    t3_thread_send answers a tool error, the failed-wake path
  wait-timeout t3_thread_wait reports a run that is still going

Every tools/call is appended to LOG_FILE, one JSON object per line, when a
fourth argument names one; the bots checks diff two runs of that log.

Usage: python3 stub-threads-server.py PORT MODE_FILE [LOG_FILE]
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
# The project `bots create` asks for by default, so a launch resolves it.
BOTS_PROJECT = {
    "id": "proj-bots",
    "title": "homelab agent",
    "workspaceRoot": "/tmp/threads-bots",
}
# The thread a launch answers with, already in the list so a later send
# resolves it. One id for every launch keeps two runs comparable.
LAUNCH_THREAD = {
    "threadId": "mcp:thread:home:LAUNCH01",
    "title": "Launched bot",
    "link": "t3-thread://homelab/thread:home:LAUNCH01",
    "updatedAt": "2026-12-09T08:00:00.000Z",
    "projectId": "proj-bots",
    "status": "idle",
    "settled": False,
    "snoozed": True,
    "snoozedUntil": "9999-12-31T23:59:59.000Z",
    "providerInstanceId": "pi",
    "model": "opencode-go/test-model",
}
# Two bot threads the tests seed routes.json with, so refresh wakes them.
BOT_THREADS = [
    dict(LAUNCH_THREAD, threadId="mcp:thread:home:BOT00001", title="Bots alpha"),
    dict(LAUNCH_THREAD, threadId="mcp:thread:home:BOT00002", title="Bots beta"),
]
ASUSB_PROJECT = {
    "id": "proj-asus",
    "title": "Asus Project",
    "workspaceRoot": "/tmp/threads-asus",
}

LONG_TEXT = "L" * 3000

HOME_ITEMS = [
    {
        "type": "user_message",
        "text": "first question",
        "createdBy": "user",
        "updatedAt": "2026-11-01T10:00:00.000Z",
    },
    {"type": "assistant_message", "text": "first answer"},
    {"type": "command_execution", "text": "ran the tests"},
    {
        "type": "user_message",
        "text": "second question",
        "createdBy": "user",
        "updatedAt": "2026-11-02T10:00:00.000Z",
    },
    {"type": "reasoning", "text": "thinking it over"},
    {
        "type": "assistant_message",
        "text": "second answer",
        "runId": "run-1",
    },
    {"type": "file_change", "text": "touched a file"},
    {"type": "web_search", "text": "looked it up"},
    {
        "type": "user_message",
        "text": LONG_TEXT,
        "createdBy": "user",
        "updatedAt": "2026-12-05T12:00:00.000Z",
    },
    {"type": "dynamic_tool", "text": "dynamic call"},
    {
        "type": "assistant_message",
        "text": "third answer",
        "runId": "run-1",
    },
    {
        "type": "user_message",
        "text": "last word",
        "createdBy": "user",
        "updatedAt": "2026-12-05T11:00:00.000Z",
    },
]

HOME_THREADS = [
    {
        "threadId": "mcp:thread:home:AAA11111",
        "title": "Unsettled job",
        "updatedAt": "2026-12-09T10:00:00.000Z",
        "projectId": "proj-home",
        "status": "running",
        "settled": False,
        "snoozed": True,
        "snoozedUntil": "9999-12-31T23:59:59.000Z",
        "link": "t3-thread://homelab/thread:home:AAA11111",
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
    LAUNCH_THREAD,
    *BOT_THREADS,
    {
        "threadId": "mcp:thread:home:NOPROJ01",
        "title": "No project task",
        "updatedAt": "2026-12-01T09:00:00.000Z",
        "status": "idle",
        "settled": False,
        "snoozed": False,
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

SETUP_MARKER = "threads schedule is still setting up this task"

HOME_TASKS = [
    {
        "scheduledTaskId": "scheduled-task:aaaa1111",
        "title": "morning",
        "prompt": "run the morning check",
        "schedule": {"type": "fixed_time", "timeOfDay": "09:00"},
        "boundThreadId": "thread:home:AAA11111",
        "enabled": True,
        "projectId": "proj-home",
        "lastRunStatus": "succeeded",
        "nextRunAt": "2026-12-11T03:30:00.000Z",
    },
    {
        "scheduledTaskId": "scheduled-task:bbbb2222",
        "title": "evening",
        "prompt": "run the evening check",
        "schedule": {"type": "interval", "everyMs": 3600000},
        "boundThreadId": "thread:home:SET00001",
        "enabled": False,
        "projectId": "proj-home",
        "lastRunStatus": "succeeded",
    },
    {
        "scheduledTaskId": "scheduled-task:cccc3333",
        "title": "stuck",
        "prompt": f"run the stuck check. {SETUP_MARKER}",
        "schedule": {"type": "fixed_time", "timeOfDay": "07:15", "weekdays": [1, 2, 3, 4, 5]},
        "boundThreadId": "thread:home:DEADBEEF0B",
        "enabled": True,
        "projectId": "proj-home",
        "lastRunStatus": "failed",
    },
    {
        "scheduledTaskId": "scheduled-task:dddd4444",
        "title": "brief",
        "prompt": "run the brief",
        "schedule": {"type": "fixed_time", "timeOfDay": "09:00", "weekdays": [1, 2, 3, 4, 5]},
        "boundThreadId": "thread:home:AAA11111",
        "enabled": True,
        "projectId": "proj-home",
        "lastRunStatus": "failed",
        "nextRunAt": "2026-12-11T03:30:00.000Z",
    },
    {
        "scheduledTaskId": "scheduled-task:eeee5555",
        "title": "other",
        "prompt": "run the other check",
        "schedule": {"type": "fixed_time", "timeOfDay": "18:00"},
        "boundThreadId": "thread:home:DEADBEEF0B",
        "enabled": True,
        "projectId": "proj-home",
        "lastRunStatus": "succeeded",
        "nextRunAt": "2026-12-10T12:30:00.000Z",
    },
    {
        "scheduledTaskId": "scheduled-task:ffff6666",
        "title": "blocked one",
        "prompt": "run the blocked check",
        "schedule": {"type": "once", "runAt": "2026-12-31T03:30:00+00:00"},
        "enabled": True,
        "blockedByPolicy": True,
        "projectId": "proj-home",
    },
]

READ_ITEMS = {
    "mcp:thread:home:AAA11111": HOME_ITEMS,
    "mcp:thread:home:SET00001": [
        {
            "type": "user_message",
            "text": "done long ago",
            "createdBy": "user",
            "updatedAt": "2026-11-20T10:00:00.000Z",
        }
    ],
    "mcp:thread:home:DEADBEEF0A": [{"type": "user_message", "text": "alpha says hi"}],
    "mcp:thread:home:DEADBEEF0B": [{"type": "assistant_message", "text": "beta replies"}],
    "mcp:thread:asus:ASUS1111": [
        {
            "type": "user_message",
            "text": "asus says hi",
            "createdBy": "user",
            "updatedAt": "2026-12-04T00:00:00.000Z",
        }
    ],
}

WORKING_STATUSES = {"preparing", "queued", "starting", "running", "waiting"}

MODE_FILE = sys.argv[2] if len(sys.argv) > 2 else ""
LOG_FILE = sys.argv[3] if len(sys.argv) > 3 else ""


def record(name, arguments):
    """Append one call to LOG_FILE, so a test can diff two runs."""
    if not LOG_FILE:
        return
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as handle:
            handle.write(json.dumps({"tool": name, "arguments": arguments}) + "\n")
    except OSError:
        pass

WORLD = None


def fresh_world():
    return {
        "threads": {
            "homelab": [dict(thread) for thread in HOME_THREADS],
            "asus": [dict(thread) for thread in ASUS_THREADS],
        },
        "projects": {
            "homelab": [dict(HOME_PROJECT), dict(BOTS_PROJECT)],
            "asus": [dict(ASUSB_PROJECT)],
        },
        "tasks": {"homelab": [dict(task) for task in HOME_TASKS], "asus": []},
        "read": {key: [dict(item) for item in items] for key, items in READ_ITEMS.items()},
        "readEmptySeen": False,
        "last": {},
        "launched": 0,
    }


def world():
    global WORLD
    if WORLD is None:
        WORLD = fresh_world()
    return WORLD


def mode():
    try:
        with open(MODE_FILE, encoding="utf-8") as handle:
            return (handle.read().strip().split() or ["happy"])[0]
    except OSError:
        return "happy"


def flags():
    try:
        with open(MODE_FILE, encoding="utf-8") as handle:
            return set(handle.read().strip().split())
    except OSError:
        return {"happy"}


def machine_of(arguments):
    if (arguments or {}).get("environmentId") == ASUS_ENV:
        return "asus"
    return "homelab"


def down_for(arguments, current):
    if current == "all-down":
        return True
    return current == "asus-down" and (arguments or {}).get("environmentId") == ASUS_ENV


def thread_by_id(machine, thread_id):
    for thread in world()["threads"][machine]:
        if thread["threadId"] == thread_id or thread["threadId"].removeprefix("mcp:") == str(
            thread_id
        ).removeprefix("mcp:"):
            return thread
    return None


def task_by_id(machine, task_id):
    for task in world()["tasks"][machine]:
        if task.get("scheduledTaskId") == task_id:
            return task
    return None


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
        if self.path == "/last":
            self._send(200, {"calls": world()["last"]})
            return
        self._send(405, {"error": "method not allowed"})

    def do_DELETE(self):
        self._send(200, {})

    def do_POST(self):
        if self.path == "/reset":
            global WORLD
            WORLD = fresh_world()
            self._send(200, {"ok": True})
            return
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
                            "t3_project_create",
                            "t3_project_delete",
                            "t3_thread_launch",
                            "t3_thread_read",
                            "t3_thread_send",
                            "t3_thread_wait",
                            "t3_thread_organize",
                            "t3_thread_interrupt",
                            "t3_thread_update",
                            "t3_thread_configure",
                            "list_scheduled_tasks",
                            "schedule_task",
                            "delete_scheduled_task",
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
        machine = machine_of(arguments)
        world()["last"][name] = {"machine": machine, "arguments": arguments}
        record(name, arguments)

        self._routed(ident, name, arguments, machine, current)

    def _routed(self, ident, name, arguments, machine, current):
        # The words the tool answers with, one branch per tool the CLI calls.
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
            projects = world()["projects"][machine]
            self._tool(ident, {"projects": [dict(project) for project in projects]})
            return

        if name == "t3_project_create":
            root = arguments.get("workspaceRoot") or ""
            project = {
                "id": f"proj-new-{len(world()['projects'][machine]) + 1}",
                "title": arguments.get("title") or "",
                "workspaceRoot": root,
            }
            world()["projects"][machine].append(project)
            self._tool(ident, dict(project))
            return

        if name == "t3_project_delete":
            wanted = arguments.get("projectId")
            project = next(
                (
                    item
                    for item in world()["projects"][machine]
                    if item.get("id") == wanted and not item.get("deletedAt")
                ),
                None,
            )
            if project is None:
                self._tool_error(ident, "no_project", f"no project {wanted}")
                return
            held = [
                thread
                for thread in world()["threads"][machine]
                if thread.get("projectId") == wanted
            ]
            if held and not arguments.get("force"):
                self._tool_error(
                    ident, "project_has_threads", "project still has threads; pass force"
                )
                return
            project["deletedAt"] = "2026-12-10T00:00:00.000Z"
            self._tool(
                ident,
                {"deleted": True, "projectId": wanted, "hadThreads": bool(held)},
            )
            return

        if name == "t3_thread_launch":
            if current == "launch-fail":
                self._tool_error(ident, "launch_failed", "the stub refused the launch")
                return
            project_id = arguments.get("projectId") or None
            if project_id and not any(
                project.get("id") == project_id and not project.get("deletedAt")
                for project in world()["projects"][machine]
            ):
                self._tool_error(ident, "no_project", f"no project {project_id}")
                return
            # The bots project always gets the same seeded thread, so two
            # provisioning runs are comparable; anything else gets a new id.
            if project_id == BOTS_PROJECT["id"]:
                self._tool(
                    ident,
                    {"threadId": LAUNCH_THREAD["threadId"], "link": LAUNCH_THREAD["link"], "status": "starting"},
                )
                return
            world()["launched"] = world()["launched"] + 1
            ordinal = world()["launched"]
            thread_id = f"mcp:thread:home:NEW0000{ordinal}"
            thread = {
                "threadId": thread_id,
                "title": arguments.get("title") or "",
                "updatedAt": "2026-12-10T00:00:00.000Z",
                "projectId": project_id,
                "status": "starting",
                "settled": False,
                "snoozed": False,
                "link": f"t3-thread://homelab/thread:home:NEW0000{ordinal}",
                "providerInstanceId": (arguments.get("modelSelection") or {}).get("provider"),
                "model": (arguments.get("modelSelection") or {}).get("model"),
            }
            world()["threads"][machine].append(thread)
            self._tool(ident, {"threadId": thread_id, "link": thread["link"], "status": "starting"})
            return

        if name == "t3_thread_configure":
            if current == "send-fail":
                self._tool_error(ident, "send_failed", "the stub refused the write")
                return
            thread = thread_by_id(machine, arguments.get("threadId"))
            if thread is None:
                self._tool_error(ident, "no_thread", f"no thread {arguments.get('threadId')}")
                return
            self._tool(ident, {"threadId": thread["threadId"], "ok": True})
            return

        if name == "t3_thread_send":
            if current == "send-fail":
                self._tool_error(ident, "send_failed", "the stub refused the write")
                return
            thread = thread_by_id(machine, arguments.get("threadId"))
            if thread is None:
                self._tool_error(ident, "no_thread", f"no thread {arguments.get('threadId')}")
                return
            self._tool(
                ident,
                {
                    "threadId": thread["threadId"],
                    "runId": "run-2",
                    "link": thread.get("link") or "",
                },
            )
            return

        if name == "t3_thread_wait":
            if "wait-timeout" in flags():
                self._tool(
                    ident,
                    {"threadId": arguments.get("threadId"), "status": "running", "timedOut": True},
                )
                return
            self._tool(
                ident,
                {
                    "threadId": arguments.get("threadId"),
                    "status": "completed",
                    "runId": "run-1",
                    "timedOut": False,
                },
            )
            return

        if name == "t3_thread_organize":
            thread = thread_by_id(machine, arguments.get("threadId"))
            if thread is None:
                self._tool_error(ident, "no_thread", f"no thread {arguments.get('threadId')}")
                return
            action = arguments.get("action")
            if action == "snooze" and "snooze-fails" in flags():
                self._tool_error(ident, "cannot_snooze", "snooze is off for the test")
                return
            if action == "snooze":
                thread["snoozed"] = True
                thread["snoozedUntil"] = arguments.get("snoozedUntil")
            elif action == "unsnooze":
                thread["snoozed"] = False
                thread.pop("snoozedUntil", None)
            elif action == "settle":
                thread["settled"] = True
            elif action == "unsettle":
                thread["settled"] = False
            else:
                self._tool_error(ident, "bad_action", f"no organize action {action!r}")
                return
            self._tool(
                ident,
                {
                    "threadId": thread["threadId"],
                    "action": action,
                    "settled": thread["settled"],
                    "snoozed": thread["snoozed"],
                },
            )
            return

        if name == "t3_thread_interrupt":
            thread = thread_by_id(machine, arguments.get("threadId"))
            if thread is None:
                self._tool_error(ident, "no_thread", f"no thread {arguments.get('threadId')}")
                return
            if thread.get("status") in WORKING_STATUSES:
                thread["status"] = "idle"
                self._tool(ident, {"threadId": thread["threadId"], "status": "stopped"})
            else:
                self._tool(ident, {"threadId": thread["threadId"], "status": "no_active_run"})
            return

        if name == "t3_thread_update":
            thread = thread_by_id(machine, arguments.get("threadId"))
            if thread is None:
                self._tool_error(ident, "no_thread", f"no thread {arguments.get('threadId')}")
                return
            if arguments.get("action") == "rename":
                thread["title"] = arguments.get("title") or thread["title"]
            self._tool(ident, {"threadId": thread["threadId"], "title": thread["title"]})
            return

        if name == "t3_thread_list":
            threads = [dict(thread) for thread in world()["threads"][machine]]
            if arguments.get("settled") is False:
                threads = [thread for thread in threads if not thread.get("settled")]
            if arguments.get("projectId"):
                threads = [
                    thread
                    for thread in threads
                    if thread.get("projectId") == arguments["projectId"]
                ]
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
            tasks = [dict(task) for task in world()["tasks"][machine]]
            if arguments.get("projectId"):
                tasks = [task for task in tasks if task.get("projectId") == arguments["projectId"]]
            self._tool(ident, {"tasks": tasks})
            return

        if name == "schedule_task":
            tasks = world()["tasks"][machine]
            wanted = arguments.get("scheduledTaskId")
            existing = task_by_id(machine, wanted) if wanted else None
            if existing is None:
                wanted = f"scheduled-task:task-new-{len(tasks) + 1}"
                existing = {"scheduledTaskId": wanted, "projectId": arguments.get("projectId")}
                tasks.append(existing)
            for key in ("title", "prompt", "enabled", "schedule", "boundThreadId"):
                if key in arguments:
                    existing[key] = arguments[key]
            if arguments.get("bindToCurrentThread"):
                existing["boundThreadId"] = "thread:home:AAA11111"
            self._tool(ident, dict(existing))
            return

        if name == "delete_scheduled_task":
            wanted = arguments.get("scheduledTaskId")
            existing = task_by_id(machine, wanted)
            if existing is None:
                self._tool_error(ident, "no_task", f"no task {wanted}")
                return
            world()["tasks"][machine].remove(existing)
            self._tool(ident, {"deleted": True, "scheduledTaskId": wanted})
            return

        if name == "t3_thread_read":
            wanted = arguments.get("threadId")
            items = [dict(item) for item in world()["read"].get(wanted, [])]
            # The read-empty flags stand in for a running thread whose tail
            # page comes back with no items while the thread plainly has
            # activity: read-empty does it once, read-empty-always every time.
            if items and (
                "read-empty-always" in flags()
                or ("read-empty" in flags() and not world()["readEmptySeen"])
            ):
                world()["readEmptySeen"] = True
                self._tool(ident, {"items": [], "thread": {"itemCount": len(items)}})
                return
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
