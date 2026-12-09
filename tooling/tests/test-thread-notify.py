#!/usr/bin/env python3
"""Deterministic tests for the thread completion watcher and its CLI flags.

    python3 tooling/tests/test-thread-notify.py

Every T3 answer is a fake in this file, and every registration lives in a
temporary state directory. No server, token, secret or public post is used.
"""

import asyncio
import contextlib
import importlib.util
import io
import json
import os
import pathlib
import re
import shlex
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)
WRAPPER = os.path.join(os.path.dirname(TOOLING), "bin", "threads-notify-service")


def wrapper_python():
    try:
        with open(WRAPPER, encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return None
    match = re.search(r"^exec (\S+python\S*) ", text, re.MULTILINE)
    return match.group(1) if match else None


def reexec_as_wrapper_python():
    if os.environ.get("THREADS_NOTIFY_TEST_REEXEC"):
        return
    try:
        import httpx  # noqa: F401
    except ImportError:
        python = wrapper_python()
        if python:
            os.environ["THREADS_NOTIFY_TEST_REEXEC"] = "1"
            os.execv(python, [python, os.path.abspath(__file__), *sys.argv[1:]])
        sys.exit("build the wrapper first: tooling/build/build")


reexec_as_wrapper_python()
import httpx  # noqa: E402,F401

threads_spec = importlib.util.spec_from_file_location(
    "threads", os.path.join(TOOLING, "threads.py")
)
threads = importlib.util.module_from_spec(threads_spec)
sys.modules["threads"] = threads
threads_spec.loader.exec_module(threads)

service_spec = importlib.util.spec_from_file_location(
    "threads_notify_service",
    os.path.join(TOOLING, "threads-notify-service.py"),
)
service = importlib.util.module_from_spec(service_spec)
service_spec.loader.exec_module(service)

THREAD_ID = "mcp:launch:abc123def456"
TARGET = f"homelab/{THREAD_ID}"


def daemon_thread(status="running", **fields):
    return {
        "threadId": THREAD_ID,
        "status": status,
        "settled": False,
        "title": "Watched work",
        "updatedAt": "2026-12-08T10:00:00.000Z",
        "latestRunId": "run-1",
        "link": "[Watched work](t3-thread://x/abc123def456)",
        **fields,
    }


class Watcher(unittest.TestCase):
    """Fake MCP answers plus a private state directory for one test."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = pathlib.Path(temporary.name)
        previous = os.environ.get("THREADS_NOTIFY_STATE_DIR")
        os.environ["THREADS_NOTIFY_STATE_DIR"] = temporary.name
        if previous is None:
            self.addCleanup(os.environ.pop, "THREADS_NOTIFY_STATE_DIR", None)
        else:
            self.addCleanup(os.environ.__setitem__, "THREADS_NOTIFY_STATE_DIR", previous)

        self.visible = []
        self.final_text = "final answer"
        self.tool_calls = []
        service.ensure_state()
        service._WORK.clear()

        async def fake_call_tool(session, name, arguments):
            self.tool_calls.append((name, arguments))
            if name == "t3_thread_list":
                return {
                    "threads": [dict(item) for item in self.visible],
                    "nextCursor": None,
                }
            if name == "t3_thread_read":
                if self.final_text is None:
                    return {"items": []}
                return {
                    "items": [
                        {
                            "type": "assistant_message",
                            "text": self.final_text,
                            "runId": "run-1",
                            "itemId": "item-1",
                        }
                    ]
                }
            raise AssertionError(f"unexpected MCP tool {name}")

        def fake_run_mcp(entry, action):
            return asyncio.run(action(object()))

        def routes():
            return [("homelab", {"name": "homelab"}, None)]

        def picked(machine):
            return machine, {"name": machine}, None

        patches = [
            mock.patch.object(threads.t3mcp, "call_tool", fake_call_tool),
            mock.patch.object(threads.t3mcp, "run_mcp", fake_run_mcp),
            mock.patch.object(threads, "routed_entries", routes),
            mock.patch.object(threads, "picked", picked),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def tick(self):
        for reaper in service.tick():
            reaper.join(timeout=5)
            self.assertFalse(reaper.is_alive(), "notification command did not finish")

    def write_claim(
        self, registration_id, token, spawned=False, started=False, pid=None
    ):
        service.write_claim(registration_id, token, "true")
        path = service.claim_path(registration_id)
        claim = json.loads(path.read_text(encoding="utf-8"))
        claim.update(spawned=spawned, started=started, pid=pid)
        path.write_text(json.dumps(claim), encoding="utf-8")

    def firing(self, registration_id):
        with service.registry_lock():
            payload = service.load_registry()
            item = service.record_of(payload, registration_id)
            item["state"] = "firing"
            item["token"] = "token-1"
            service.save_registry(payload)


class WatchOnce(Watcher):
    def test_working_threads_are_left_alone(self):
        output = self.root / "message"
        command = f"cat >> {shlex.quote(str(output))}"
        registration = service.register(TARGET, command)
        self.visible = [daemon_thread("running")]

        self.tick()

        self.assertFalse(output.exists())
        self.assertEqual(service.listing()[0]["id"], registration)
        self.assertEqual(service.listing()[0]["state"], "armed")

    def test_settled_thread_with_a_live_status_waits(self):
        output = self.root / "message"
        service.register(TARGET, f"cat > {shlex.quote(str(output))}")
        self.visible = [daemon_thread("running", settled=True)]

        self.tick()

        self.assertFalse(output.exists())
        self.assertEqual(service.listing()[0]["state"], "armed")

    def test_done_fires_once_with_message_and_thread_variables(self):
        output = self.root / "message"
        variables = self.root / "variables"
        command = (
            "printf '%s\\n' "
            '"$THREAD_ID|$THREAD_MACHINE|$THREAD_TITLE|$THREAD_STATUS|'
            '$THREAD_RUN_ID|$THREAD_NOTIFY_ID" > '
            f"{shlex.quote(str(variables))}; "
            f"cat >> {shlex.quote(str(output))}"
        )
        registration = service.register(TARGET, command)
        self.visible = [daemon_thread("running")]
        self.tick()
        self.visible = [daemon_thread("completed")]
        self.tick()

        self.assertEqual(output.read_text(encoding="utf-8"), self.final_text)
        fields = variables.read_text(encoding="utf-8").strip().split("|")
        self.assertEqual(
            fields,
            [
                THREAD_ID,
                "homelab",
                "Watched work",
                "completed",
                "run-1",
                registration,
            ],
        )
        self.assertEqual(service.listing(), [])

        self.visible = [daemon_thread("completed")]
        self.tick()
        self.assertEqual(output.read_text(encoding="utf-8"), self.final_text)

    def test_already_done_at_registration_fires_on_the_first_tick(self):
        output = self.root / "message"
        service.register(TARGET, f"cat > {shlex.quote(str(output))}")
        self.visible = [daemon_thread("completed")]

        self.tick()

        self.assertEqual(output.read_text(encoding="utf-8"), self.final_text)

    def test_dispatched_run_waits_past_an_initial_idle_snapshot(self):
        output = self.root / "message"
        service.register(TARGET, f"cat > {shlex.quote(str(output))}", True)
        self.visible = [daemon_thread("idle", updatedAt="2020-01-01T00:00:00.000Z")]

        self.tick()

        self.assertFalse(output.exists())
        self.visible = [daemon_thread("running")]
        self.tick()
        self.visible = [daemon_thread("completed")]
        self.tick()
        self.assertEqual(output.read_text(encoding="utf-8"), self.final_text)

    def test_dispatched_run_that_finished_before_the_first_poll_fires(self):
        output = self.root / "message"
        service.register(TARGET, f"cat > {shlex.quote(str(output))}", True)
        self.visible = [daemon_thread("completed", updatedAt="2020-01-01T00:00:00.000Z")]

        self.tick()

        self.assertEqual(output.read_text(encoding="utf-8"), self.final_text)


class RestartSafety(Watcher):
    def test_claim_that_never_started_is_rearmed_and_fires(self):
        output = self.root / "message"
        registration = service.register(TARGET, f"cat > {shlex.quote(str(output))}")
        self.firing(registration)
        self.write_claim(registration, "token-1")

        service.recover_claims()

        with service.registry_lock():
            item = service.record_of(service.load_registry(), registration)
        self.assertEqual(item["state"], "armed")
        self.assertIsNone(item["token"])
        self.visible = [daemon_thread("completed")]
        self.tick()
        self.assertEqual(output.read_text(encoding="utf-8"), self.final_text)

    def test_claim_that_started_is_removed_without_rerunning(self):
        output = self.root / "message"
        registration = service.register(TARGET, f"cat > {shlex.quote(str(output))}")
        self.firing(registration)
        self.write_claim(
            registration, "token-1", spawned=True, started=True, pid=os.getpid()
        )

        service.recover_claims()

        self.assertEqual(service.listing(), [])
        self.visible = [daemon_thread("completed")]
        self.tick()
        self.assertFalse(output.exists())

    def test_spawned_claim_with_a_dead_child_is_rearmed(self):
        output = self.root / "message"
        registration = service.register(TARGET, f"cat > {shlex.quote(str(output))}")
        self.firing(registration)
        self.write_claim(registration, "token-1", spawned=True, pid=99999999)

        service.recover_claims()

        with service.registry_lock():
            item = service.record_of(service.load_registry(), registration)
        self.assertEqual(item["state"], "armed")
        self.visible = [daemon_thread("completed")]
        self.tick()
        self.assertEqual(output.read_text(encoding="utf-8"), self.final_text)

    def test_registry_file_is_private(self):
        service.register(TARGET, "true")
        self.assertEqual(service.registry_path().stat().st_mode & 0o777, 0o600)


class CommandFailure(Watcher):
    def test_failure_is_one_log_line_without_the_command(self):
        command = "printf never-for-the-log; exit 7"
        service.register(TARGET, command)
        self.visible = [daemon_thread("completed")]
        errors = io.StringIO()

        with contextlib.redirect_stderr(errors):
            self.tick()

        lines = errors.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn("exited 7", lines[0])
        self.assertNotIn("never-for-the-log", errors.getvalue())
        self.assertNotIn(command, errors.getvalue())
        self.assertEqual(service.listing(), [])


class IdleAndGrace(Watcher):
    """No polling while nothing is armed; graces bound stuck registrations."""

    def backdate_mono(self, field, seconds_ago):
        with service.registry_lock():
            payload = service.load_registry()
            payload["registrations"][0][field] = time.monotonic() - seconds_ago
            service.save_registry(payload)

    def drop_field(self, field):
        with service.registry_lock():
            payload = service.load_registry()
            del payload["registrations"][0][field]
            service.save_registry(payload)

    def test_empty_registry_lists_no_threads(self):
        with mock.patch.object(
            service, "list_threads", side_effect=AssertionError("must not poll")
        ):
            self.assertEqual(service.tick(), [])

    def test_loop_sleeps_while_nothing_is_armed(self):
        calls = []
        real_tick = service.tick

        def counting():
            calls.append(1)
            return real_tick()

        stop = threading.Event()
        service._WORK.clear()
        with (
            mock.patch.object(service, "tick", counting),
            mock.patch.object(service, "POLL_SECONDS", 0.05),
        ):
            runner = threading.Thread(
                target=service.poll_forever, kwargs={"stop": stop}, daemon=True
            )
            runner.start()
            time.sleep(0.3)
            stop.set()
            service._WORK.set()
            runner.join(timeout=5)
        self.assertFalse(runner.is_alive(), "loop thread did not stop")
        self.assertEqual(calls, [1])

    def test_register_wakes_the_loop(self):
        calls = []

        def counting():
            calls.append(1)
            return []

        stop = threading.Event()
        service._WORK.clear()
        with mock.patch.object(service, "tick", counting):
            runner = threading.Thread(
                target=service.poll_forever, kwargs={"stop": stop}, daemon=True
            )
            runner.start()
            deadline = time.monotonic() + 5
            while not calls and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(calls, "loop did not take its first tick")
            service.register(TARGET, "true")
            deadline = time.monotonic() + 5
            while len(calls) < 2 and time.monotonic() < deadline:
                time.sleep(0.01)
            stop.set()
            service._WORK.set()
            runner.join(timeout=5)
        self.assertFalse(runner.is_alive(), "loop thread did not stop")
        self.assertGreaterEqual(len(calls), 2, "register did not wake the loop")

    def test_settled_idle_fires_after_the_grace_and_not_before(self):
        output = self.root / "message"
        self.visible = [daemon_thread("idle", latestRunId="run-9")]
        service.register(TARGET, f"cat > {shlex.quote(str(output))}", True)
        self.visible = [daemon_thread("idle")]

        self.tick()

        self.assertFalse(output.exists(), "fired before the grace expired")
        self.backdate_mono("createdMonotonic", 300)
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            self.tick()
        self.assertEqual(output.read_text(encoding="utf-8"), self.final_text)
        lines = errors.getvalue().splitlines()
        self.assertEqual(len(lines), 1, errors.getvalue())
        self.assertIn("grace", lines[0])

    def test_grace_fires_for_a_new_run_with_no_message(self):
        output = self.root / "message"
        self.final_text = None
        self.visible = [daemon_thread("idle", latestRunId="run-9")]
        service.register(TARGET, f"cat > {shlex.quote(str(output))}", True)
        self.visible = [daemon_thread("idle")]
        self.backdate_mono("createdMonotonic", 300)
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            self.tick()
        self.assertTrue(output.exists(), "dropped a run that did begin")
        self.assertEqual(output.read_text(encoding="utf-8"), "")
        lines = errors.getvalue().splitlines()
        self.assertEqual(len(lines), 1, errors.getvalue())
        self.assertIn("grace", lines[0])

    def test_settled_idle_with_no_message_is_dropped_after_the_grace(self):
        output = self.root / "message"
        self.visible = [daemon_thread("idle")]
        service.register(TARGET, f"cat > {shlex.quote(str(output))}", True)

        self.tick()

        self.assertFalse(output.exists())
        self.assertEqual(len(service.listing()), 1)
        self.backdate_mono("createdMonotonic", 300)
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            self.tick()
        self.assertFalse(output.exists(), "spawned a command for a run that never began")
        self.assertEqual(service.listing(), [])
        self.assertFalse(
            [call for call in self.tool_calls if call[0] == "t3_thread_read"],
            "read messages for a run that never began",
        )
        lines = errors.getvalue().splitlines()
        self.assertEqual(len(lines), 1, errors.getvalue())
        self.assertIn("never ran", lines[0])

    def test_unreadable_monotonic_stamp_never_expires_the_grace(self):
        output = self.root / "message"
        self.visible = [daemon_thread("idle", latestRunId="run-9")]
        service.register(TARGET, f"cat > {shlex.quote(str(output))}", True)
        self.visible = [daemon_thread("idle")]
        self.drop_field("createdMonotonic")

        self.tick()

        self.assertFalse(output.exists())
        self.assertEqual(len(service.listing()), 1, "expired on a missing stamp")
        with service.registry_lock():
            payload = service.load_registry()
            payload["registrations"][0]["createdMonotonic"] = time.monotonic() + 999
            service.save_registry(payload)

        self.tick()

        self.assertFalse(output.exists())
        self.assertEqual(len(service.listing()), 1, "expired on a future stamp")
        with service.registry_lock():
            stamped = service.load_registry()["registrations"][0]["createdMonotonic"]
        self.assertLess(abs(stamped - time.monotonic()), 5, "future stamp was not clamped")

    def test_missing_target_is_dropped_after_the_grace(self):
        service.register("homelab/deadbeef", "true")
        self.visible = []

        self.tick()

        self.assertEqual(len(service.listing()), 1, "dropped before the grace expired")
        self.backdate_mono("notFoundSinceMono", 300)
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            self.tick()
        self.assertEqual(service.listing(), [])
        lines = errors.getvalue().splitlines()
        self.assertEqual(len(lines), 1, errors.getvalue())
        self.assertIn("dropping", lines[0])

    def test_missing_target_is_not_dropped_while_its_machine_fails(self):
        service.register("homelab/deadbeef", "true")
        self.visible = []

        self.tick()

        self.assertEqual(len(service.listing()), 1)
        self.backdate_mono("notFoundSinceMono", 300)
        errors = io.StringIO()
        with mock.patch.object(
            service, "list_threads", return_value=({}, {"homelab"})
        ):
            with contextlib.redirect_stderr(errors):
                self.tick()
        self.assertEqual(
            len(service.listing()),
            1,
            "dropped on a failed list, not a real absence",
        )
        self.assertNotIn("dropping", errors.getvalue())
        self.tick()
        self.assertEqual(service.listing(), [])


class CliFlags(unittest.TestCase):
    """The CLI sends requests and never waits or runs commands itself."""

    def setUp(self):
        self.stdout = io.StringIO()
        self.stderr = io.StringIO()

    def capture(self, argv):
        with contextlib.redirect_stdout(self.stdout), contextlib.redirect_stderr(
            self.stderr
        ):
            return threads.main(argv)

    def fake_reply(self, requests, registrations=None):
        def request(op, **payload):
            requests.append((op, payload))
            if op == "list":
                return {"ok": True, "registrations": registrations or []}
            if op == "cancel":
                return {"ok": True, "id": "abcdef1234567890"}
            return {"ok": True, "id": "abcdef1234567890"}

        return mock.patch.object(threads, "notify_request", request)

    def test_notify_me_joins_the_remainder_after_dash_dash(self):
        requests = []
        with self.fake_reply(requests):
            status = self.capture(
                ["notify-me", "abc123", "--", "printf", "%s", "hello world"]
            )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(requests[0][0], "register")
        self.assertEqual(requests[0][1]["target"], "abc123")
        self.assertEqual(requests[0][1]["command"], "printf %s 'hello world'")
        self.assertFalse(requests[0][1]["waitForWorking"])
        self.assertIn("registered completion notification abcdef12", self.stdout.getvalue())

    def test_one_quoted_command_keeps_its_shell_text(self):
        requests = []
        shell = "echo hi > /tmp/notify-test-output"
        with self.fake_reply(requests):
            status = self.capture(["notify-me", "abc123", "--", shell])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(requests[0][1]["command"], shell)

    def test_command_starting_with_a_reserved_word_needs_the_separator(self):
        requests = []
        with self.fake_reply(requests):
            status = self.capture(["notify-me", "abc123", "--", "--list"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(requests[0][1]["command"], "--list")

    def test_list_hides_commands_and_cancel_uses_the_daemon(self):
        requests = []
        registrations = [
            {
                "id": "abcdef1234567890",
                "target": "homelab/abc123",
                "state": "armed",
                "createdAt": "2026-12-08T10:00:00.000Z",
            }
        ]
        with self.fake_reply(requests, registrations):
            self.assertEqual(self.capture(["notify-me", "--list"]), threads.EXIT_OK)
            self.assertEqual(
                self.capture(["notify-me", "--cancel", "abcdef12"]), threads.EXIT_OK
            )

        rows = self.stdout.getvalue().splitlines()
        self.assertEqual(rows[0].split()[0], "abcdef12")
        self.assertIn("homelab/abc123", rows[0])
        self.assertIn("armed", rows[0])
        self.assertIn("cancelled completion notification abcdef12", rows[1])
        self.assertEqual([op for op, _ in requests], ["list", "cancel"])

    def test_start_flag_registers_without_waiting(self):
        requests = []
        calls = []

        def model_for(machine, heavy):
            return {"provider": "pi", "model": "m"}

        async def call_tool(session, name, arguments):
            calls.append(name)
            if name == "t3_thread_launch":
                return {"threadId": THREAD_ID, "link": "link"}
            return {"sequence": 1}

        def run_mcp(entry, action):
            return asyncio.run(action(object()))

        with (
            self.fake_reply(requests),
            mock.patch.object(
                threads,
                "picked",
                lambda server: ("homelab", {"name": "homelab"}, None),
            ),
            mock.patch.object(threads, "model_for", model_for),
            mock.patch.object(threads.t3mcp, "call_tool", call_tool),
            mock.patch.object(threads.t3mcp, "run_mcp", run_mcp),
            mock.patch.object(
                threads, "wait_run", side_effect=AssertionError("must not wait")
            ),
        ):
            status = self.capture(
                ["start", "T", "--scratch", "--notify-me", "cat > /dev/null"]
            )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(calls, ["t3_thread_launch", "t3_thread_organize"])
        self.assertEqual(requests[0][1]["target"], TARGET)
        self.assertEqual(requests[0][1]["command"], "cat > /dev/null")
        self.assertTrue(requests[0][1]["waitForWorking"])
        self.assertIn("started homelab/" + threads.short(THREAD_ID), self.stdout.getvalue())
        self.assertNotIn("registered", self.stdout.getvalue())

    def test_send_flag_registers_without_waiting(self):
        requests = []
        calls = []

        async def call_tool(session, name, arguments):
            calls.append(name)
            return {"sequence": 1}

        def on_agent(target, verb, action):
            thread = {"threadId": THREAD_ID, "snoozedUntil": None}
            return "homelab", thread, asyncio.run(
                action(object(), None, "homelab", thread)
            )

        with (
            self.fake_reply(requests),
            mock.patch.object(threads, "on_agent", on_agent),
            mock.patch.object(threads.t3mcp, "call_tool", call_tool),
            mock.patch.object(
                threads, "wait_run", side_effect=AssertionError("must not wait")
            ),
        ):
            status = self.capture(
                ["send", "abc123", "go", "--notify-me", "cat > /dev/null"]
            )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(calls, ["t3_thread_send"])
        self.assertEqual(requests[0][1]["target"], TARGET)
        self.assertEqual(requests[0][1]["command"], "cat > /dev/null")
        self.assertTrue(requests[0][1]["waitForWorking"])
        self.assertIn("sent homelab/" + threads.short(THREAD_ID), self.stdout.getvalue())
        self.assertNotIn("registered", self.stdout.getvalue())

    def test_start_registration_failure_keeps_the_snooze_and_reports_the_miss(self):
        calls = []

        def model_for(machine, heavy):
            return {"provider": "pi", "model": "m"}

        async def call_tool(session, name, arguments):
            calls.append(name)
            if name == "t3_thread_launch":
                return {"threadId": THREAD_ID, "link": "link"}
            return {"sequence": 1}

        def run_mcp(entry, action):
            return asyncio.run(action(object()))

        with (
            mock.patch.object(
                threads,
                "notify_request",
                side_effect=threads.t3mcp.Failure("watcher down"),
            ),
            mock.patch.object(
                threads,
                "picked",
                lambda server: ("homelab", {"name": "homelab"}, None),
            ),
            mock.patch.object(threads, "model_for", model_for),
            mock.patch.object(threads.t3mcp, "call_tool", call_tool),
            mock.patch.object(threads.t3mcp, "run_mcp", run_mcp),
        ):
            status = self.capture(
                ["start", "T", "--scratch", "--notify-me", "cat > /dev/null"]
            )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertEqual(calls, ["t3_thread_launch", "t3_thread_organize"])
        self.assertIn("threads: watcher down", self.stderr.getvalue())

    def test_notify_failure_does_not_hide_an_explicit_wait_report(self):
        calls = []

        def on_agent(target, verb, action):
            thread = {"threadId": THREAD_ID, "snoozedUntil": None}
            return "homelab", thread, asyncio.run(
                action(object(), None, "homelab", thread)
            )

        async def call_tool(session, name, arguments):
            calls.append(name)
            return {"sequence": 1}

        async def wait_run(session, thread_id, seconds, env=None):
            calls.append(("wait", thread_id))
            return {"status": "completed"}, [
                {"type": "assistant_message", "text": "the answer"}
            ]

        with (
            mock.patch.object(
                threads,
                "notify_request",
                side_effect=threads.t3mcp.Failure("watcher down"),
            ),
            mock.patch.object(threads, "on_agent", on_agent),
            mock.patch.object(threads.t3mcp, "call_tool", call_tool),
            mock.patch.object(threads, "wait_run", wait_run),
        ):
            status = self.capture(
                ["send", "abc123", "go", "--wait", "--notify-me", "cat > /dev/null"]
            )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn(("wait", THREAD_ID), calls)
        self.assertIn("the answer", self.stdout.getvalue())
        self.assertIn("threads: watcher down", self.stderr.getvalue())

    def test_send_registration_failure_keeps_the_snooze_and_reports_the_miss(self):
        calls = []

        async def call_tool(session, name, arguments):
            calls.append(name)
            return {"sequence": 1}

        def on_agent(target, verb, action):
            thread = {"threadId": THREAD_ID, "snoozedUntil": threads.SNOOZE_UNTIL}
            return "homelab", thread, asyncio.run(
                action(object(), None, "homelab", thread)
            )

        with (
            mock.patch.object(
                threads,
                "notify_request",
                side_effect=threads.t3mcp.Failure("watcher down"),
            ),
            mock.patch.object(threads, "on_agent", on_agent),
            mock.patch.object(threads.t3mcp, "call_tool", call_tool),
        ):
            status = self.capture(
                ["send", "abc123", "go", "--notify-me", "cat > /dev/null"]
            )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertEqual(calls, ["t3_thread_send", "t3_thread_organize"])
        self.assertIn("threads: watcher down", self.stderr.getvalue())

    def test_options_after_id_are_not_treated_as_commands(self):
        status = self.capture(["notify-me", "abc123", "--list"])
        self.assertEqual(status, threads.EXIT_USAGE)
        self.assertIn("notify-me options go before ID", self.stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
