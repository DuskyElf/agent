#!/usr/bin/env python3
"""Tests for agents.py that need no T3 server and no network.

    python3 test-agents.py

Pins the reported state the three views read, the command wiring that keeps a
launch snoozed, and the launch surface the two verbs share with the models.env
key each verb reads. The launch itself is a T3 call, so it is tested by running
`agents code TITLE --server asus --wait` against the real server.

agents.py imports t3mcp, which needs httpx, so this re-executes itself under
the built wrapper's interpreter when the one it started with cannot. Build the
wrapper first (`build`); without it the script stops with an import error.
"""

import asyncio
import contextlib
import importlib.util
import io
import json
import os
import pathlib
import re
import sys
import tempfile
import unittest
from datetime import datetime, timezone

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
WRAPPER = os.path.join(os.path.dirname(HERE), "bin", "agents")


def wrapper_python():
    """The interpreter the built wrapper runs, which has httpx."""
    try:
        with open(WRAPPER, encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return None
    match = re.search(r"^exec (\S+python\S*) ", text, re.MULTILINE)
    return match.group(1) if match else None


def reexec_as_wrapper_python():
    """Re-run under the wrapper's interpreter when httpx is missing."""
    if os.environ.get("AGENTS_TEST_REEXEC"):
        return
    try:
        import httpx  # noqa: F401

        return
    except ImportError:
        pass
    python = wrapper_python()
    if python:
        os.environ["AGENTS_TEST_REEXEC"] = "1"
        os.execv(python, [python, os.path.abspath(__file__), *sys.argv[1:]])
    sys.exit("build the wrapper first: ~/.pi/agent/tooling/build")


reexec_as_wrapper_python()
import httpx  # noqa: E402,F401  (the wrapper's interpreter provides it)

SPEC = importlib.util.spec_from_file_location(
    "agents_tool", os.path.join(HERE, "agents.py")
)
agents = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(agents)


class ThreadState(unittest.TestCase):
    def thread(self, **fields):
        return {"settled": False, "status": "idle", "snoozed": False, **fields}

    def test_live_run_is_working(self):
        for status in agents.WORKING_STATUSES:
            self.assertEqual(agents.state_of(self.thread(status=status)), "working")

    def test_idle_snoozed_thread_is_snoozed(self):
        self.assertEqual(agents.state_of(self.thread(snoozed=True)), "snoozed")

    def test_working_wins_over_snoozed(self):
        self.assertEqual(
            agents.state_of(self.thread(status="running", snoozed=True)), "working"
        )

    def test_idle_unsnoozed_thread_is_inbox(self):
        self.assertEqual(agents.state_of(self.thread()), "inbox")

    def test_settled_wins_over_snoozed(self):
        self.assertEqual(
            agents.state_of(self.thread(settled=True, snoozed=True)), "settled"
        )

    def test_settled_wins_over_working(self):
        self.assertEqual(
            agents.state_of(self.thread(settled=True, status="running")), "settled"
        )


class Snooze(unittest.TestCase):
    def test_the_wake_time_is_the_literal_t3_round_trips(self):
        # T3 stores and returns this exact string; the send restore compares it.
        self.assertEqual(agents.SNOOZE_UNTIL, "9999-12-31T23:59:59.000Z")

    def test_snooze_asks_for_the_organize_action_and_a_future_wake_time(self):
        calls = []

        async def fake(session, name, arguments):
            calls.append((name, arguments))
            return {"sequence": 1}

        original = agents.t3mcp.call_tool
        agents.t3mcp.call_tool = fake
        self.addCleanup(setattr, agents.t3mcp, "call_tool", original)

        asyncio.run(agents.snooze(object(), "thread-1"))

        self.assertEqual(
            calls,
            [
                (
                    "t3_thread_organize",
                    {
                        "threadId": "thread-1",
                        "action": "snooze",
                        "snoozedUntil": agents.SNOOZE_UNTIL,
                    },
                )
            ],
        )
        self.assertGreater(
            datetime.fromisoformat(agents.SNOOZE_UNTIL.replace("Z", "+00:00")),
            datetime.now(timezone.utc),
        )


class CommandWiring(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.fail_organize = None
        self.stdout = ""
        self.stderr = ""

    def install(self, owner, name, value):
        original = getattr(owner, name)
        setattr(owner, name, value)
        self.addCleanup(setattr, owner, name, original)

    async def call_tool(self, session, name, arguments):
        self.calls.append((name, arguments))
        if name == "t3_thread_launch":
            return {"threadId": "thread-1", "link": "[T](t3-thread://x/thread-1)"}
        if name == "t3_thread_organize" and self.fail_organize is not None:
            raise agents.t3mcp.Failure(self.fail_organize)
        return {"sequence": 1}

    def capture(self, command, argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = command(agents.parse(argv))
        self.stdout, self.stderr = out.getvalue(), err.getvalue()
        return status

    def on_thread(self, thread, command, argv):
        def on_agent(target, verb, action):
            return "homelab", thread, asyncio.run(action(object(), "homelab", thread))

        self.install(agents, "on_agent", on_agent)
        self.install(agents.t3mcp, "call_tool", self.call_tool)
        return self.capture(command, argv)

    def start(self, argv):
        self.install(
            agents,
            "picked",
            lambda server: ("homelab", {"name": "homelab", "access": "full-access"}),
        )
        self.install(
            agents,
            "model_for",
            lambda machine, heavy, code=False: {"provider": "pi", "model": "m"},
        )
        self.install(
            agents.t3mcp,
            "run_mcp",
            lambda entry, action: asyncio.run(action(object())),
        )
        self.install(agents.t3mcp, "call_tool", self.call_tool)
        return self.capture(agents.command_start, argv)

    def test_each_launch_is_snoozed(self):
        for verb in ("start", "code"):
            with self.subTest(verb=verb):
                self.calls = []
                status = self.start([verb, "T", "--scratch", "--json"])

                self.assertEqual(status, agents.EXIT_OK)
                self.assertEqual(
                    [name for name, _ in self.calls],
                    ["t3_thread_launch", "t3_thread_organize"],
                )
                self.assertEqual(
                    self.calls[1][1],
                    {
                        "threadId": "thread-1",
                        "action": "snooze",
                        "snoozedUntil": agents.SNOOZE_UNTIL,
                    },
                )

    def test_launch_prints_the_id_and_warns_when_snooze_fails(self):
        self.fail_organize = "Thread is still running."

        status = self.start(["start", "T", "--scratch"])

        self.assertEqual(status, agents.EXIT_OK)
        self.assertIn("started homelab/thread-1", self.stdout)
        self.assertIn("could not snooze homelab/thread-1", self.stderr)

    def test_launch_json_carries_the_snooze_failure(self):
        self.fail_organize = "Thread is still running."

        status = self.start(["start", "T", "--scratch", "--json"])

        payload = json.loads(self.stdout)
        self.assertEqual(status, agents.EXIT_OK)
        self.assertEqual(
            payload["snoozeError"],
            "could not snooze homelab/thread-1: Thread is still running.",
        )

    def test_inbox_unsettles_then_unsnoozes(self):
        # T3 clears the snooze when it settles, so a real settled thread is
        # unsnoozed already; unsnooze stays harmless.
        thread = {"threadId": "thread-1", "settled": True, "snoozed": False}

        status = self.on_thread(thread, agents.command_inbox, ["inbox", "thread-1"])

        self.assertEqual(status, agents.EXIT_OK)
        self.assertEqual(
            self.calls,
            [
                (
                    "t3_thread_organize",
                    {"threadId": "thread-1", "action": "unsettle"},
                ),
                (
                    "t3_thread_organize",
                    {"threadId": "thread-1", "action": "unsnooze"},
                ),
            ],
        )

    def test_inbox_on_an_active_thread_only_unsnoozes(self):
        thread = {"threadId": "thread-1", "settled": False, "snoozed": True}

        status = self.on_thread(thread, agents.command_inbox, ["inbox", "thread-1"])

        self.assertEqual(status, agents.EXIT_OK)
        self.assertEqual(
            self.calls,
            [
                (
                    "t3_thread_organize",
                    {"threadId": "thread-1", "action": "unsnooze"},
                )
            ],
        )

    def test_send_keeps_a_launched_thread_snoozed(self):
        thread = {
            "threadId": "thread-1",
            "settled": False,
            "snoozed": True,
            "snoozedUntil": agents.SNOOZE_UNTIL,
        }

        status = self.on_thread(
            thread, agents.command_send, ["send", "thread-1", "more", "--json"]
        )

        self.assertEqual(status, agents.EXIT_OK)
        self.assertEqual(
            [name for name, _ in self.calls], ["t3_thread_send", "t3_thread_organize"]
        )
        self.assertEqual(self.calls[1][1]["action"], "snooze")

    def test_send_leaves_a_real_wake_time_alone(self):
        thread = {
            "threadId": "thread-1",
            "settled": False,
            "snoozed": True,
            "snoozedUntil": "2030-01-02T03:04:05.000Z",
        }

        status = self.on_thread(
            thread, agents.command_send, ["send", "thread-1", "more", "--json"]
        )

        self.assertEqual(status, agents.EXIT_OK)
        self.assertEqual([name for name, _ in self.calls], ["t3_thread_send"])

    def test_send_leaves_an_inbox_thread_alone(self):
        thread = {"threadId": "thread-1", "settled": False, "snoozed": False}

        status = self.on_thread(
            thread, agents.command_send, ["send", "thread-1", "more", "--json"]
        )

        self.assertEqual(status, agents.EXIT_OK)
        self.assertEqual([name for name, _ in self.calls], ["t3_thread_send"])

    def test_start_warns_but_still_waits_when_snooze_fails(self):
        self.fail_organize = "Thread has a queued run."

        async def wait_run(session, thread_id, seconds):
            return {"status": "completed"}, []

        self.install(agents, "wait_run", wait_run)
        status = self.start(["start", "T", "--scratch", "--json", "--wait"])

        payload = json.loads(self.stdout)
        self.assertEqual(status, agents.EXIT_OK)
        self.assertEqual(payload["wait"]["status"], "completed")
        self.assertIn("could not snooze homelab/thread-1", payload["snoozeError"])

    def test_snooze_warning_and_failed_wait_both_report(self):
        self.fail_organize = "Thread has a queued run."

        async def wait_run(session, thread_id, seconds):
            raise agents.t3mcp.Failure("no answer")

        self.install(agents, "wait_run", wait_run)
        status = self.start(["start", "T", "--scratch", "--json", "--wait"])

        payload = json.loads(self.stdout)
        self.assertEqual(status, agents.EXIT_FAILED)
        self.assertIn("snoozeError", payload)
        self.assertEqual(payload["error"], "wait failed: no answer")

    def test_send_warns_but_still_waits_when_snooze_fails(self):
        thread = {
            "threadId": "thread-1",
            "settled": False,
            "snoozed": True,
            "snoozedUntil": agents.SNOOZE_UNTIL,
        }
        self.fail_organize = "Thread has a queued run."

        async def wait_run(session, thread_id, seconds):
            return {"status": "completed"}, []

        self.install(agents, "wait_run", wait_run)
        status = self.on_thread(
            thread,
            agents.command_send,
            ["send", "thread-1", "more", "--json", "--wait"],
        )

        payload = json.loads(self.stdout)
        self.assertEqual(status, agents.EXIT_OK)
        self.assertEqual(payload["wait"]["status"], "completed")
        self.assertIn("could not snooze it", payload["snoozeError"])

    def test_send_prints_the_target_and_warns_when_snooze_fails(self):
        thread = {
            "threadId": "thread-1",
            "settled": False,
            "snoozed": True,
            "snoozedUntil": agents.SNOOZE_UNTIL,
        }
        self.fail_organize = "Thread has a queued run."

        status = self.on_thread(
            thread, agents.command_send, ["send", "thread-1", "more"]
        )

        self.assertEqual(status, agents.EXIT_OK)
        self.assertIn("sent homelab/thread-1", self.stdout)
        self.assertIn("could not snooze it", self.stderr)

    def test_send_snooze_warning_and_failed_wait_both_report(self):
        thread = {
            "threadId": "thread-1",
            "settled": False,
            "snoozed": True,
            "snoozedUntil": agents.SNOOZE_UNTIL,
        }
        self.fail_organize = "Thread has a queued run."

        async def wait_run(session, thread_id, seconds):
            raise agents.t3mcp.Failure("no answer")

        self.install(agents, "wait_run", wait_run)
        status = self.on_thread(
            thread,
            agents.command_send,
            ["send", "thread-1", "more", "--json", "--wait"],
        )

        payload = json.loads(self.stdout)
        self.assertEqual(status, agents.EXIT_FAILED)
        self.assertIn("snoozeError", payload)
        self.assertEqual(payload["error"], "wait failed: no answer")


class LaunchFlags(unittest.TestCase):
    def test_each_verb_selects_its_model_pair(self):
        self.assertFalse(agents.parse(["start", "T"]).code)
        self.assertTrue(agents.parse(["code", "T"]).code)

    def test_both_verbs_take_the_same_flags(self):
        for verb in ("start", "code"):
            args = agents.parse(
                [
                    verb,
                    "T",
                    "--server",
                    "asus",
                    "--heavy",
                    "--mode",
                    "auto",
                    "--scratch",
                    "--wait",
                    "--task",
                    "go",
                    "--json",
                ]
            )
            self.assertEqual(args.title, "T")
            self.assertEqual(args.server, "asus")
            self.assertTrue(args.heavy)
            self.assertEqual(args.mode, "auto")
            self.assertTrue(args.scratch)
            self.assertTrue(args.wait)
            self.assertEqual(args.task, "go")
            self.assertTrue(args.json)

    def test_no_mode_flag_leaves_the_default(self):
        for verb in ("start", "code"):
            self.assertIsNone(agents.parse([verb, "T"]).mode)

    def test_json_works_before_and_after_the_verb(self):
        for verb in ("start", "code"):
            self.assertTrue(agents.parse([verb, "T", "--json"]).json)
            self.assertTrue(agents.parse(["--json", verb, "T"]).json)

    def test_inbox_takes_one_id(self):
        self.assertEqual(agents.parse(["inbox", "abc12345"]).id, "abc12345")


class AccessMode(unittest.TestCase):
    def pairing(self, access):
        return {"name": "homelab", "access": access}

    def test_default_is_full_access(self):
        self.assertEqual(
            agents.access_mode(None, self.pairing("full-access")), "full-access"
        )

    def test_default_stops_at_the_pairing(self):
        self.assertEqual(agents.access_mode(None, self.pairing("auto")), "auto")

    def test_explicit_mode_may_go_lower(self):
        self.assertEqual(
            agents.access_mode("approval-required", self.pairing("full-access")),
            "approval-required",
        )

    def test_explicit_mode_above_the_pairing_is_refused(self):
        with self.assertRaises(agents.Usage):
            agents.access_mode("full-access", self.pairing("auto"))

    def test_read_only_is_not_launchable(self):
        with self.assertRaises(agents.Usage):
            agents.access_mode("read-only", self.pairing("full-access"))


class ModelsFile(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = pathlib.Path(directory.name, "models.env")
        self.previous = os.environ.get("AGENTS_MODELS")
        os.environ["AGENTS_MODELS"] = str(self.path)
        self.addCleanup(self.restore)

    def restore(self):
        if self.previous is None:
            os.environ.pop("AGENTS_MODELS", None)
        else:
            os.environ["AGENTS_MODELS"] = self.previous

    def write(self, text):
        self.path.write_text(text)

    def test_start_and_code_read_different_keys(self):
        self.write(
            "HOMELAB_LIGHT=pi/light\n"
            "HOMELAB_HEAVY=pi/heavy\n"
            "HOMELAB_CODE_LIGHT=opencode/code-light\n"
            "HOMELAB_CODE_HEAVY=opencode/code-heavy\n"
        )
        self.assertEqual(
            agents.model_for("homelab", False), {"provider": "pi", "model": "light"}
        )
        self.assertEqual(
            agents.model_for("homelab", True), {"provider": "pi", "model": "heavy"}
        )
        self.assertEqual(
            agents.model_for("homelab", False, True),
            {"provider": "opencode", "model": "code-light"},
        )
        self.assertEqual(
            agents.model_for("homelab", True, True),
            {"provider": "opencode", "model": "code-heavy"},
        )

    def test_missing_code_key_is_named(self):
        self.write("HOMELAB_LIGHT=pi/light\n")
        with self.assertRaises(agents.t3mcp.Failure) as caught:
            agents.model_for("homelab", False, True)
        self.assertIn("HOMELAB_CODE_LIGHT", str(caught.exception))

    def test_empty_code_key_is_refused(self):
        self.write("HOMELAB_CODE_LIGHT=\n")
        with self.assertRaises(agents.t3mcp.Failure) as caught:
            agents.model_for("homelab", False, True)
        self.assertIn("is empty", str(caught.exception))

    def test_code_refuses_a_non_opencode_provider(self):
        self.write("HOMELAB_CODE_LIGHT=pi/light\n")
        with self.assertRaises(agents.t3mcp.Failure) as caught:
            agents.model_for("homelab", False, True)
        self.assertIn("agents code launches opencode", str(caught.exception))

    def test_start_still_accepts_any_provider(self):
        self.write("HOMELAB_LIGHT=pi/light\n")
        self.assertEqual(
            agents.model_for("homelab", False), {"provider": "pi", "model": "light"}
        )


if __name__ == "__main__":
    unittest.main()
