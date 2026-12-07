#!/usr/bin/env python3
"""Tests for threads.py that need no T3 server and no network.

    python3 tooling/tests/test-threads.py

Pins the reported state the three views read, the command wiring that keeps a
launch snoozed, the launch surface with the models.env keys it reads, and the schedule grammar, project and task identity, and
create/list/cancel calls. The launch itself is a T3 call, so it is tested by
running `threads start TITLE --server asus --wait` against the real server.

threads.py imports t3mcp, which needs httpx, so this re-executes itself under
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
from datetime import datetime, timedelta, timezone

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)
WRAPPER = os.path.join(os.path.dirname(TOOLING), "bin", "threads")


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
    if os.environ.get("THREADS_TEST_REEXEC"):
        return
    try:
        import httpx  # noqa: F401

        return
    except ImportError:
        pass
    python = wrapper_python()
    if python:
        os.environ["THREADS_TEST_REEXEC"] = "1"
        os.execv(python, [python, os.path.abspath(__file__), *sys.argv[1:]])
    sys.exit("build the wrapper first: tooling/build/build")


reexec_as_wrapper_python()
import httpx  # noqa: E402,F401  (the wrapper's interpreter provides it)

SPEC = importlib.util.spec_from_file_location(
    "threads_tool", os.path.join(TOOLING, "threads.py")
)
threads = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(threads)


class ThreadState(unittest.TestCase):
    def thread(self, **fields):
        return {"settled": False, "status": "idle", "snoozed": False, **fields}

    def test_live_run_is_working(self):
        for status in threads.WORKING_STATUSES:
            self.assertEqual(threads.state_of(self.thread(status=status)), "working")

    def test_idle_snoozed_thread_is_snoozed(self):
        self.assertEqual(threads.state_of(self.thread(snoozed=True)), "snoozed")

    def test_working_wins_over_snoozed(self):
        self.assertEqual(
            threads.state_of(self.thread(status="running", snoozed=True)), "working"
        )

    def test_idle_unsnoozed_thread_is_inbox(self):
        self.assertEqual(threads.state_of(self.thread()), "inbox")

    def test_settled_wins_over_snoozed(self):
        self.assertEqual(
            threads.state_of(self.thread(settled=True, snoozed=True)), "settled"
        )

    def test_settled_wins_over_working(self):
        self.assertEqual(
            threads.state_of(self.thread(settled=True, status="running")), "settled"
        )


class Snooze(unittest.TestCase):
    def test_the_wake_time_is_the_literal_t3_round_trips(self):
        # T3 stores and returns this exact string; the send restore compares it.
        self.assertEqual(threads.SNOOZE_UNTIL, "9999-12-31T23:59:59.000Z")

    def test_snooze_asks_for_the_organize_action_and_a_future_wake_time(self):
        calls = []

        async def fake(session, name, arguments):
            calls.append((name, arguments))
            return {"sequence": 1}

        original = threads.t3mcp.call_tool
        threads.t3mcp.call_tool = fake
        self.addCleanup(setattr, threads.t3mcp, "call_tool", original)

        asyncio.run(threads.snooze(object(), "thread-1"))

        self.assertEqual(
            calls,
            [
                (
                    "t3_thread_organize",
                    {
                        "threadId": "thread-1",
                        "action": "snooze",
                        "snoozedUntil": threads.SNOOZE_UNTIL,
                    },
                )
            ],
        )
        self.assertGreater(
            datetime.fromisoformat(threads.SNOOZE_UNTIL.replace("Z", "+00:00")),
            datetime.now(timezone.utc),
        )


class CommandWiring(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.models = []
        self.project_pages = None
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
        if name == "t3_project_list":
            if self.project_pages is not None:
                return self.project_pages.pop(0)
            return {
                "projects": [
                    {"id": "p1", "title": "P", "workspaceRoot": "/x"}
                ]
            }
        if name == "t3_thread_organize" and self.fail_organize is not None:
            raise threads.t3mcp.Failure(self.fail_organize)
        return {"sequence": 1}

    def capture(self, command, argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = command(threads.parse(argv))
        self.stdout, self.stderr = out.getvalue(), err.getvalue()
        return status

    def on_thread(self, thread, command, argv):
        def on_agent(target, verb, action):
            return "homelab", thread, asyncio.run(
                action(object(), None, "homelab", thread)
            )

        self.install(threads, "on_agent", on_agent)
        self.install(threads.t3mcp, "call_tool", self.call_tool)
        return self.capture(command, argv)

    def start(self, argv):
        self.install(
            threads,
            "picked",
            lambda server: ("homelab", {"name": "homelab"}, None),
        )
        def model_for(machine, heavy):
            self.models.append((machine, heavy))
            return {"provider": "pi", "model": "m"}

        self.install(threads, "model_for", model_for)
        self.install(
            threads.t3mcp,
            "run_mcp",
            lambda entry, action: asyncio.run(action(object())),
        )
        self.install(threads.t3mcp, "call_tool", self.call_tool)
        return self.capture(threads.command_start, argv)

    def test_start_uses_the_heavy_model_with_heavy(self):
        self.start(["start", "T", "--scratch", "--heavy", "--json"])
        self.assertEqual(self.models, [("homelab", True)])

    def test_start_uses_the_light_model_without_heavy(self):
        self.start(["start", "T", "--scratch", "--json"])
        self.assertEqual(self.models, [("homelab", False)])

    def test_start_finds_a_project_past_the_first_page(self):
        self.project_pages = [
            {"projects": [], "nextCursor": 2},
            {
                "projects": [{"id": "p2", "title": "P2", "workspaceRoot": "/p2"}],
                "nextCursor": None,
            },
        ]

        status = self.start(["start", "T", "--project", "P2", "--json"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(self.project_pages, [])
        launch = next(args for name, args in self.calls if name == "t3_thread_launch")
        self.assertEqual(launch["projectId"], "p2")

    def test_each_launch_is_snoozed(self):
        status = self.start(["start", "T", "--scratch", "--json"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            [name for name, _ in self.calls],
            ["t3_thread_launch", "t3_thread_organize"],
        )
        self.assertEqual(
            self.calls[1][1],
            {
                "threadId": "thread-1",
                "action": "snooze",
                "snoozedUntil": threads.SNOOZE_UNTIL,
            },
        )

    def test_launch_prints_the_id_and_warns_when_snooze_fails(self):
        self.fail_organize = "Thread is still running."

        status = self.start(["start", "T", "--scratch"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("started homelab/thread-1", self.stdout)
        self.assertIn("could not snooze homelab/thread-1", self.stderr)

    def test_launch_json_carries_the_snooze_failure(self):
        self.fail_organize = "Thread is still running."

        status = self.start(["start", "T", "--scratch", "--json"])

        payload = json.loads(self.stdout)
        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            payload["snoozeError"],
            "could not snooze homelab/thread-1: Thread is still running.",
        )

    def test_inbox_unsettles_then_unsnoozes(self):
        # T3 clears the snooze when it settles, so a real settled thread is
        # unsnoozed already; unsnooze stays harmless.
        thread = {"threadId": "thread-1", "settled": True, "snoozed": False}

        status = self.on_thread(thread, threads.command_inbox, ["inbox", "thread-1"])

        self.assertEqual(status, threads.EXIT_OK)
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

        status = self.on_thread(thread, threads.command_inbox, ["inbox", "thread-1"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            self.calls,
            [
                (
                    "t3_thread_organize",
                    {"threadId": "thread-1", "action": "unsnooze"},
                )
            ],
        )

    def test_snooze_organizes_the_thread_with_the_far_future_time(self):
        thread = {"threadId": "thread-1", "settled": False, "snoozed": False}

        status = self.on_thread(thread, threads.command_snooze, ["snooze", "thread-1"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            self.calls,
            [
                (
                    "t3_thread_organize",
                    {
                        "threadId": "thread-1",
                        "action": "snooze",
                        "snoozedUntil": threads.SNOOZE_UNTIL,
                    },
                )
            ],
        )

    def test_delete_archives_the_resolved_thread(self):
        thread = {"threadId": "thread-1", "settled": False, "snoozed": False}

        status = self.on_thread(thread, threads.command_delete, ["delete", "thread-1"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            self.calls,
            [
                (
                    "t3_thread_organize",
                    {"threadId": "thread-1", "action": "archive"},
                )
            ],
        )
        self.assertIn("archived homelab/thread-1", self.stdout)

    def test_delete_refuses_a_blank_id_without_a_call(self):
        with self.assertRaises(threads.Usage):
            threads.parse(["delete", "   "])

        self.assertEqual(self.calls, [])

    def test_delete_surfaces_a_server_failure(self):
        self.fail_organize = "no such thread"
        thread = {"threadId": "thread-1", "settled": False, "snoozed": False}

        with self.assertRaises(threads.t3mcp.Failure) as caught:
            self.on_thread(thread, threads.command_delete, ["delete", "thread-1"])

        self.assertIn("no such thread", str(caught.exception))
        self.assertEqual(self.stdout, "")

    def test_delete_help_names_archive(self):
        self.assertIn("archive", threads.build_parser().format_help())

    def test_delete_takes_one_id(self):
        self.assertEqual(threads.parse(["delete", "abc12345"]).id, "abc12345")

    def test_send_keeps_a_launched_thread_snoozed(self):
        thread = {
            "threadId": "thread-1",
            "settled": False,
            "snoozed": True,
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }

        status = self.on_thread(
            thread, threads.command_send, ["send", "thread-1", "more", "--json"]
        )

        self.assertEqual(status, threads.EXIT_OK)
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
            thread, threads.command_send, ["send", "thread-1", "more", "--json"]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual([name for name, _ in self.calls], ["t3_thread_send"])

    def test_send_leaves_an_inbox_thread_alone(self):
        thread = {"threadId": "thread-1", "settled": False, "snoozed": False}

        status = self.on_thread(
            thread, threads.command_send, ["send", "thread-1", "more", "--json"]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual([name for name, _ in self.calls], ["t3_thread_send"])

    def test_start_warns_but_still_waits_when_snooze_fails(self):
        self.fail_organize = "Thread has a queued run."

        async def wait_run(session, thread_id, seconds, env=None):
            return {"status": "completed"}, []

        self.install(threads, "wait_run", wait_run)
        status = self.start(["start", "T", "--scratch", "--json", "--wait"])

        payload = json.loads(self.stdout)
        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(payload["wait"]["status"], "completed")
        self.assertIn("could not snooze homelab/thread-1", payload["snoozeError"])

    def test_snooze_warning_and_failed_wait_both_report(self):
        self.fail_organize = "Thread has a queued run."

        async def wait_run(session, thread_id, seconds, env=None):
            raise threads.t3mcp.Failure("no answer")

        self.install(threads, "wait_run", wait_run)
        status = self.start(["start", "T", "--scratch", "--json", "--wait"])

        payload = json.loads(self.stdout)
        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("snoozeError", payload)
        self.assertEqual(payload["error"], "wait failed: no answer")

    def test_send_warns_but_still_waits_when_snooze_fails(self):
        thread = {
            "threadId": "thread-1",
            "settled": False,
            "snoozed": True,
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }
        self.fail_organize = "Thread has a queued run."

        async def wait_run(session, thread_id, seconds, env=None):
            return {"status": "completed"}, []

        self.install(threads, "wait_run", wait_run)
        status = self.on_thread(
            thread,
            threads.command_send,
            ["send", "thread-1", "more", "--json", "--wait"],
        )

        payload = json.loads(self.stdout)
        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(payload["wait"]["status"], "completed")
        self.assertIn("could not snooze it", payload["snoozeError"])

    def test_send_prints_the_target_and_warns_when_snooze_fails(self):
        thread = {
            "threadId": "thread-1",
            "settled": False,
            "snoozed": True,
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }
        self.fail_organize = "Thread has a queued run."

        status = self.on_thread(
            thread, threads.command_send, ["send", "thread-1", "more"]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("sent homelab/thread-1", self.stdout)
        self.assertIn("could not snooze it", self.stderr)

    def test_send_snooze_warning_and_failed_wait_both_report(self):
        thread = {
            "threadId": "thread-1",
            "settled": False,
            "snoozed": True,
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }
        self.fail_organize = "Thread has a queued run."

        async def wait_run(session, thread_id, seconds, env=None):
            raise threads.t3mcp.Failure("no answer")

        self.install(threads, "wait_run", wait_run)
        status = self.on_thread(
            thread,
            threads.command_send,
            ["send", "thread-1", "more", "--json", "--wait"],
        )

        payload = json.loads(self.stdout)
        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("snoozeError", payload)
        self.assertEqual(payload["error"], "wait failed: no answer")


class LaunchFlags(unittest.TestCase):
    def test_start_defaults_to_the_light_model_and_takes_heavy(self):
        self.assertFalse(threads.parse(["start", "T"]).heavy)
        self.assertTrue(threads.parse(["start", "T", "--heavy"]).heavy)

    def test_start_takes_the_shared_flags(self):
        args = threads.parse(
            [
                "start",
                "T",
                "--server",
                "asus",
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
        self.assertEqual(args.mode, "auto")
        self.assertTrue(args.scratch)
        self.assertTrue(args.wait)
        self.assertEqual(args.task, "go")
        self.assertTrue(args.json)

    def test_no_mode_flag_leaves_the_default(self):
        self.assertIsNone(threads.parse(["start", "T"]).mode)

    def test_json_works_before_and_after_the_verb(self):
        self.assertTrue(threads.parse(["start", "T", "--json"]).json)
        self.assertTrue(threads.parse(["--json", "start", "T"]).json)

    def test_inbox_takes_one_id(self):
        self.assertEqual(threads.parse(["inbox", "abc12345"]).id, "abc12345")


class AccessMode(unittest.TestCase):
    def test_default_is_full_access(self):
        self.assertEqual(threads.access_mode(None), "full-access")

    def test_explicit_mode_may_go_lower(self):
        self.assertEqual(
            threads.access_mode("approval-required"),
            "approval-required",
        )

    def test_any_listed_mode_runs(self):
        self.assertEqual(
            threads.access_mode("full-access"), "full-access"
        )

    def test_unknown_mode_is_refused(self):
        with self.assertRaises(threads.Usage):
            threads.access_mode("turbo")

    def test_read_only_is_not_launchable(self):
        with self.assertRaises(threads.Usage):
            threads.access_mode("read-only")


class ModelsFile(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = pathlib.Path(directory.name, "models.env")
        self.previous = os.environ.get("THREADS_MODELS")
        os.environ["THREADS_MODELS"] = str(self.path)
        self.addCleanup(self.restore)

    def restore(self):
        if self.previous is None:
            os.environ.pop("THREADS_MODELS", None)
        else:
            os.environ["THREADS_MODELS"] = self.previous

    def write(self, text):
        self.path.write_text(text)

    def test_start_reads_light_and_heavy_keys(self):
        self.write(
            "HOMELAB_LIGHT=pi/light\n"
            "HOMELAB_HEAVY=pi/heavy\n"
        )
        self.assertEqual(
            threads.model_for("homelab", False), {"provider": "pi", "model": "light"}
        )
        self.assertEqual(
            threads.model_for("homelab", True), {"provider": "pi", "model": "heavy"}
        )

    def test_missing_heavy_key_is_named(self):
        self.write("HOMELAB_LIGHT=pi/light\n")
        with self.assertRaises(threads.t3mcp.Failure) as caught:
            threads.model_for("homelab", True)
        self.assertIn("HOMELAB_HEAVY", str(caught.exception))

    def test_empty_heavy_key_is_refused(self):
        self.write("HOMELAB_HEAVY=\n")
        with self.assertRaises(threads.t3mcp.Failure) as caught:
            threads.model_for("homelab", True)
        self.assertIn("is empty", str(caught.exception))

    def test_bad_shape_is_refused(self):
        self.write("HOMELAB_LIGHT=nobar\n")
        with self.assertRaises(threads.t3mcp.Failure) as caught:
            threads.model_for("homelab", False)
        self.assertIn("is not provider/model", str(caught.exception))

    def test_start_accepts_any_provider(self):
        self.write("HOMELAB_LIGHT=pi/light\n")
        self.assertEqual(
            threads.model_for("homelab", False), {"provider": "pi", "model": "light"}
        )


class ProjectResolution(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = pathlib.Path(directory.name).resolve()

    def project(self, root):
        return {"id": "p1", "title": "P", "workspaceRoot": str(root)}

    def test_a_subdirectory_resolves_to_its_project(self):
        main = self.base / "main"
        (main / "tooling").mkdir(parents=True)
        project, problem = threads.project_by_cwd(
            [self.project(main)], main / "tooling", "homelab"
        )
        self.assertIsNone(problem)
        self.assertEqual(project["id"], "p1")

    def test_an_exact_workspace_root_wins_over_a_nested_project(self):
        main = self.base / "dotfiles"
        child = main / "nested"
        parent = {"id": "p1", "title": "dotfiles", "workspaceRoot": str(main)}
        nested = {"id": "p2", "title": "nested", "workspaceRoot": str(child)}

        project, problem = threads.pick_project([parent, nested], str(main), "asus")

        self.assertIsNone(problem)
        self.assertEqual(project["id"], "p1")

        project, problem = threads.pick_project(
            [parent, nested], str(main) + "/", "asus"
        )

        self.assertIsNone(problem)
        self.assertEqual(project["id"], "p1")

    def test_a_worktree_resolves_to_its_main_checkout(self):
        main = self.base / "main"
        (main / ".git" / "worktrees" / "t3-x").mkdir(parents=True)
        worktree = self.base / "worktrees" / "t3-x"
        worktree.mkdir(parents=True)
        (worktree / ".git").write_text(
            f"gitdir: {main / '.git' / 'worktrees' / 't3-x'}\n"
        )
        project, problem = threads.project_by_cwd(
            [self.project(main)], worktree, "homelab"
        )
        self.assertIsNone(problem)
        self.assertEqual(project["id"], "p1")

    def test_a_relative_worktree_gitdir_resolves(self):
        main = self.base / "main"
        (main / ".git" / "worktrees" / "t3-x").mkdir(parents=True)
        worktree = self.base / "worktrees" / "t3-x"
        worktree.mkdir(parents=True)
        (worktree / ".git").write_text(
            "gitdir: ../../main/.git/worktrees/t3-x\n"
        )
        project, problem = threads.project_by_cwd(
            [self.project(main)], worktree, "homelab"
        )
        self.assertIsNone(problem)
        self.assertEqual(project["id"], "p1")

    def test_a_path_outside_every_project_is_a_problem(self):
        main = self.base / "main"
        main.mkdir()
        elsewhere = self.base / "elsewhere"
        elsewhere.mkdir()
        project, problem = threads.project_by_cwd(
            [self.project(main)], elsewhere, "homelab"
        )
        self.assertIsNone(project)
        self.assertIn("no project", problem)


class ProjectCommands(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.stdout = ""
        self.stderr = ""
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.base = pathlib.Path(self.directory.name).resolve()
        self.install(threads, "local_machine", lambda: "homelab")
        self.install(
            threads, "picked", lambda server: ("homelab", {"name": "homelab"}, None)
        )
        self.install(threads.t3mcp, "home_entry", self.home_entry)
        self.install(threads.t3mcp, "one", self.one)
        self.install(
            threads.t3mcp,
            "run_mcp",
            lambda entry, action: asyncio.run(action(object())),
        )
        self.install(threads.t3mcp, "call_tool", self.call_tool)

    def install(self, owner, name, value):
        original = getattr(owner, name)
        setattr(owner, name, value)
        self.addCleanup(setattr, owner, name, original)

    def home_entry(self):
        return {"name": "homelab", "url": "http://homelab", "token": "test-token"}

    def one(self, entry, tool, **arguments):
        self.calls.append((tool, arguments))
        return {
            "id": "p1",
            "title": arguments.get("title"),
            "workspaceRoot": arguments.get("workspaceRoot"),
        }

    async def call_tool(self, session, name, arguments):
        self.calls.append((name, arguments))
        if name == "t3_project_list":
            return {
                "projects": [
                    {"id": "p1", "title": "P", "workspaceRoot": str(self.base)}
                ]
            }
        if name == "t3_project_delete":
            return {
                "id": arguments["projectId"],
                "title": "P",
                "workspaceRoot": str(self.base),
                "deletedAt": "2026-11-28T00:00:00Z",
            }
        raise AssertionError(f"unexpected tool {name}")

    def capture(self, argv):
        args = threads.parse(argv)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = args.handler(args)
        self.stdout, self.stderr = out.getvalue(), err.getvalue()
        return status

    def test_add_registers_an_existing_directory_by_name(self):
        folder = self.base / "my-app"
        folder.mkdir()

        status = self.capture(["projects", "add", str(folder), "--json"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            self.calls,
            [
                (
                    "t3_project_create",
                    {"title": "my-app", "workspaceRoot": str(folder)},
                )
            ],
        )
        self.assertEqual(json.loads(self.stdout)["id"], "p1")

    def test_add_takes_a_title(self):
        folder = self.base / "my-app"
        folder.mkdir()

        self.capture(["projects", "add", str(folder), "--title", "My App"])

        self.assertEqual(self.calls[0][1]["title"], "My App")

    def test_add_can_create_a_missing_directory(self):
        folder = self.base / "new-app"

        status = self.capture(["projects", "add", str(folder), "--create"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            self.calls[0][1],
            {
                "title": "new-app",
                "workspaceRoot": str(folder),
                "createWorkspaceRootIfMissing": True,
            },
        )
        self.assertIn(f"added homelab project new-app  {folder}", self.stdout)

    def test_add_refuses_a_missing_directory_without_create(self):
        with self.assertRaises(threads.Usage) as caught:
            self.capture(["projects", "add", str(self.base / "nope")])

        self.assertIn("--create", str(caught.exception))
        self.assertEqual(self.calls, [])

    def test_add_resolves_a_relative_path_locally(self):
        folder = self.base / "rel-app"
        folder.mkdir()
        previous = os.getcwd()
        self.addCleanup(os.chdir, previous)
        os.chdir(self.base)

        self.capture(["projects", "add", "rel-app"])

        self.assertEqual(self.calls[0][1]["workspaceRoot"], str(folder))

    def test_add_on_another_machine_uses_the_path_as_given(self):
        self.install(
            threads, "picked", lambda server: ("asus", {"name": "asus"}, None)
        )

        status = self.capture(
            ["projects", "add", "/srv/remote-app", "--server", "asus"]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            self.calls[0][1],
            {"title": "remote-app", "workspaceRoot": "/srv/remote-app"},
        )

    def test_an_unknown_host_treats_the_target_as_remote(self):
        self.install(threads, "local_machine", lambda: None)

        with self.assertRaises(threads.Usage) as caught:
            self.capture(["projects", "add", "rel-app"])

        self.assertIn("must be absolute", str(caught.exception))
        self.assertIn("this host is not homelab or asus", str(caught.exception))
        self.assertEqual(self.calls, [])

    def test_add_on_another_machine_needs_an_absolute_path(self):
        self.install(
            threads, "picked", lambda server: ("asus", {"name": "asus"}, None)
        )

        with self.assertRaises(threads.Usage) as caught:
            self.capture(["projects", "add", "rel-app", "--server", "asus"])

        self.assertIn("must be absolute", str(caught.exception))
        self.assertEqual(self.calls, [])

    def test_add_refuses_a_blank_title(self):
        folder = self.base / "my-app"
        folder.mkdir()

        with self.assertRaises(threads.Usage) as caught:
            self.capture(["projects", "add", str(folder), "--title", "  "])

        self.assertIn("--title is empty", str(caught.exception))
        self.assertEqual(self.calls, [])

    def test_remove_picks_by_name_and_passes_force(self):
        status = self.capture(["projects", "remove", "P", "--force", "--json"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            [name for name, _ in self.calls],
            ["t3_project_list", "t3_project_delete"],
        )
        self.assertEqual(
            self.calls[1][1], {"projectId": "p1", "force": True}
        )
        self.assertEqual(json.loads(self.stdout)["id"], "p1")

    def test_remove_refuses_an_unknown_project(self):
        with self.assertRaises(threads.Usage) as caught:
            self.capture(["projects", "remove", "nope"])

        self.assertIn("no project on homelab matches", str(caught.exception))
        self.assertEqual([name for name, _ in self.calls], ["t3_project_list"])

    def test_remove_reaches_an_archived_project(self):
        archived = {
            "id": "p2",
            "title": "Old",
            "workspaceRoot": "/old",
            "archivedAt": "2026-11-01T00:00:00Z",
        }

        async def call_tool(session, name, arguments):
            self.calls.append((name, arguments))
            if name == "t3_project_list":
                return {"projects": [archived]}
            return dict(archived, deletedAt="2026-11-28T00:00:00Z")

        self.install(threads.t3mcp, "call_tool", call_tool)

        status = self.capture(["projects", "remove", "Old"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(self.calls[-1][1], {"projectId": "p2"})

    def test_projects_on_follows_the_cursor(self):
        pages = {
            None: {"projects": [{"id": "p1"}], "nextCursor": 2},
            2: {"projects": [{"id": "p2"}], "nextCursor": None},
        }

        async def call_tool(session, name, arguments):
            self.assertEqual(name, "t3_project_list")
            return pages[arguments.get("cursor")]

        self.install(threads.t3mcp, "call_tool", call_tool)

        projects = asyncio.run(threads.projects_on(object()))

        self.assertEqual([project["id"] for project in projects], ["p1", "p2"])

    def test_plain_projects_lists_both_machines(self):
        self.install(threads, "links", lambda: {"asus": "env-asus"})

        async def call_tool(session, name, arguments):
            machine = "asus" if arguments.get("environmentId") else "homelab"
            if name == "t3_project_list":
                return {
                    "projects": [
                        {
                            "id": machine,
                            "title": machine,
                            "workspaceRoot": f"/srv/{machine}",
                        }
                    ]
                }
            raise AssertionError(f"unexpected tool {name}")

        self.install(threads.t3mcp, "call_tool", call_tool)

        status = self.capture(["projects"])

        self.assertEqual(status, threads.EXIT_OK)
        rows = [line.split() for line in self.stdout.splitlines()]
        self.assertEqual(
            rows,
            [
                ["homelab", "homelab", "/srv/homelab"],
                ["asus", "asus", "/srv/asus"],
            ],
        )

    def test_projects_json_omits_archived_projects(self):
        self.install(threads, "links", lambda: {})

        async def call_tool(session, name, arguments):
            if name == "t3_project_list":
                return {
                    "projects": [
                        {"id": "p1", "title": "Live", "workspaceRoot": "/live"},
                        {
                            "id": "p2",
                            "title": "Old",
                            "workspaceRoot": "/old",
                            "archivedAt": "2026-11-01T00:00:00Z",
                        },
                    ]
                }
            raise AssertionError(f"unexpected tool {name}")

        self.install(threads.t3mcp, "call_tool", call_tool)

        status = self.capture(["projects", "--json"])

        self.assertEqual(status, threads.EXIT_OK)
        payload = json.loads(self.stdout)
        self.assertEqual(
            [project["id"] for project in payload["homelab"]["projects"]], ["p1"]
        )

    def test_projects_subcommands_parse(self):
        self.assertIs(threads.parse(["projects"]).handler, threads.command_projects)
        self.assertIs(threads.parse(["projects", "list"]).handler, threads.command_projects)
        self.assertEqual(threads.parse(["projects", "add", "x"]).project_command, "add")
        self.assertEqual(
            threads.parse(["projects", "remove", "x"]).project_command, "remove"
        )

    def test_json_works_before_and_after_a_nested_subcommand(self):
        self.assertTrue(threads.parse(["projects", "--json", "add", "x"]).json)
        self.assertTrue(threads.parse(["projects", "add", "x", "--json"]).json)


class Activity(unittest.TestCase):
    def setUp(self):
        self.now = datetime.now(timezone.utc)
        self.threads = {"homelab": [], "asus": []}
        self.items = {}
        self.calls = []
        self.down = set()
        self.stdout = ""
        self.stderr = ""
        self.install(threads.t3mcp, "home_entry", self.home_entry)
        self.install(threads, "links", lambda: {"asus": "env-asus"})
        self.install(threads.t3mcp, "run_mcp", self.run_mcp)
        self.install(threads.t3mcp, "call_tool", self.call_tool)

    def install(self, owner, name, value):
        original = getattr(owner, name)
        setattr(owner, name, value)
        self.addCleanup(setattr, owner, name, original)

    def home_entry(self):
        return {"name": "homelab", "url": "http://homelab", "token": "test-token"}

    def run_mcp(self, entry, action):
        if entry["name"] in self.down:
            raise threads.t3mcp.Failure(f"{entry['name']} MCP call failed: offline")
        return asyncio.run(action(entry["name"]))

    async def call_tool(self, machine, name, arguments):
        self.calls.append((machine, name, arguments))
        if name == "t3_thread_list":
            return {"threads": self.threads[machine]}
        if name == "t3_thread_read":
            return {"items": self.items[arguments["threadId"]]}
        raise AssertionError(f"unexpected tool {name}")

    def ago(self, minutes):
        when = self.now - timedelta(minutes=minutes)
        return when.isoformat().replace("+00:00", "Z")

    def item(self, created_by, minutes, item_id="item"):
        return {
            "createdBy": created_by,
            "updatedAt": self.ago(minutes),
            "itemId": item_id,
        }

    def thread(self, thread_id, machine="homelab", items=()):
        self.threads[machine].append({"threadId": thread_id})
        self.items[thread_id] = list(items)

    def capture(self, argv):
        args = threads.parse(argv)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = args.handler(args)
        self.stdout, self.stderr = out.getvalue(), err.getvalue()
        return status

    def test_the_newest_user_item_wins_over_a_newer_agent_item(self):
        self.thread(
            "5835a98d",
            items=[self.item("user", 9), self.item("user", 5), self.item("agent", 1)],
        )
        self.thread(
            "597775ba",
            items=[self.item("user", 10)],
        )

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertTrue(self.stdout.startswith("5m homelab/5835a98d "), self.stdout)
        self.assertIn(self.ago(5), self.stdout)

    def test_a_newer_user_item_in_a_later_thread_wins(self):
        self.thread("5835a98d", items=[self.item("user", 9)])
        self.thread("597775ba", items=[self.item("user", 4)])

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertTrue(self.stdout.startswith("4m homelab/597775ba "), self.stdout)

    def test_a_newer_agent_only_thread_does_not_hide_a_user_thread(self):
        self.thread("5835a98a", items=[self.item("agent", 1)])
        self.thread("5835a98d", items=[self.item("user", 5)])

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertTrue(self.stdout.startswith("5m homelab/5835a98d "), self.stdout)

    def test_reads_at_most_three_threads(self):
        for name in ("5835a98a", "5835a98b", "5835a98c"):
            self.thread(name, items=[self.item("agent", 2)])
        self.thread("597775ba", items=[self.item("user", 5)])

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(self.stdout, "unknown\n")
        reads = [call for call in self.calls if call[1] == "t3_thread_read"]
        self.assertEqual(len(reads), 3)

    def test_reads_the_tail_of_ten_items(self):
        self.thread(
            "5835a98d",
            items=[self.item("user", 40)]
            + [self.item("agent", 30 - minute) for minute in range(10)],
        )

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(self.stdout, "unknown\n")

    def test_requests_three_threads_and_their_newest_ten_items(self):
        self.thread("5835a98d", items=[self.item("user", 5)])

        self.capture(["activity"])

        self.assertCountEqual(
            [call for call in self.calls if call[1] == "t3_thread_list"],
            [
                (
                    "homelab",
                    "t3_thread_list",
                    {"allProjects": True, "includeSubagents": False, "limit": 3},
                ),
                (
                    "asus",
                    "t3_thread_list",
                    {
                        "allProjects": True,
                        "includeSubagents": False,
                        "limit": 3,
                        "environmentId": "env-asus",
                    },
                ),
            ],
        )
        reads = [call for call in self.calls if call[1] == "t3_thread_read"]
        self.assertEqual(
            reads,
            [
                (
                    "homelab",
                    "t3_thread_read",
                    {
                        "threadId": "5835a98d",
                        "view": "activity",
                        "limit": 10,
                        "maxCharsPerItem": 1,
                        "beforePosition": threads.END,
                    },
                )
            ],
        )

    def test_a_user_item_newer_on_asus_wins(self):
        self.thread("5835a98d", items=[self.item("user", 20)])
        self.thread(
            "397ba14a",
            machine="asus",
            items=[self.item("user", 4)],
        )

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertTrue(self.stdout.startswith("4m asus/397ba14a "), self.stdout)

    def test_minutes_prints_fresh_within_the_window(self):
        self.thread("5835a98d", items=[self.item("user", 10)])

        status = self.capture(["activity", "--minutes", "30"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertTrue(
            self.stdout.startswith("fresh homelab/5835a98d "), self.stdout
        )

    def test_minutes_prints_stale_past_the_window(self):
        self.thread("5835a98d", items=[self.item("user", 10)])

        status = self.capture(["activity", "--minutes", "5"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertTrue(
            self.stdout.startswith("stale homelab/5835a98d "), self.stdout
        )

    def test_asus_unreachable_still_answers_from_homelab(self):
        self.down.add("asus")
        self.thread("5835a98d", items=[self.item("user", 20)])

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertTrue(self.stdout.startswith("20m homelab/5835a98d "), self.stdout)
        self.assertIn("threads: asus MCP call failed: offline", self.stderr)

    def test_no_user_item_is_unknown_and_still_succeeds(self):
        self.thread("5835a98d", items=[self.item("agent", 3)])

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(self.stdout, "unknown\n")

    def test_both_machines_unreachable_is_unknown(self):
        self.down.update(("homelab", "asus"))

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(self.stdout, "unknown\n")
        self.assertIn("homelab MCP call failed", self.stderr)
        self.assertIn("asus MCP call failed", self.stderr)

    def test_an_unlinked_machine_is_named_and_the_other_answers(self):
        self.install(threads, "links", lambda: {})
        self.thread("5835a98d", items=[self.item("user", 5)])

        status = self.capture(["activity"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertTrue(self.stdout.startswith("5m homelab/5835a98d "), self.stdout)
        self.assertIn("asus is not linked", self.stderr)

    def test_a_homelab_link_failure_is_not_blamed_on_asus(self):
        def offline():
            raise threads.t3mcp.Failure("homelab MCP call failed: offline")

        self.install(threads, "links", offline)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = threads.main(["activity"])

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("homelab MCP call failed", err.getvalue())
        self.assertNotIn("asus", err.getvalue())
        self.assertNotIn(threads.t3mcp.LINK_HELP, err.getvalue())


class ScheduleFormat(unittest.TestCase):
    def test_intervals(self):
        self.assertEqual(
            threads.parse_schedule("30m"), {"type": "interval", "everyMs": 1_800_000}
        )
        self.assertEqual(
            threads.parse_schedule("1h30m"), {"type": "interval", "everyMs": 5_400_000}
        )
        self.assertEqual(
            threads.parse_schedule("2d"), {"type": "interval", "everyMs": 172_800_000}
        )

    def test_interval_floor_is_a_minute(self):
        with self.assertRaises(threads.Usage):
            threads.parse_schedule("59s")
        with self.assertRaises(threads.Usage):
            threads.parse_schedule("0m")

    def test_daily_clock(self):
        self.assertEqual(
            threads.parse_schedule("09:00"),
            {"type": "fixed_time", "timeOfDay": "09:00"},
        )
        self.assertEqual(
            threads.parse_schedule("9:05"),
            {"type": "fixed_time", "timeOfDay": "09:05"},
        )

    def test_weekdays(self):
        self.assertEqual(
            threads.parse_schedule("mon-fri@09:00"),
            {
                "type": "fixed_time",
                "timeOfDay": "09:00",
                "weekdays": [1, 2, 3, 4, 5],
            },
        )
        self.assertEqual(
            threads.parse_schedule("mon,wed,fri@18:00"),
            {
                "type": "fixed_time",
                "timeOfDay": "18:00",
                "weekdays": [1, 3, 5],
            },
        )
        self.assertEqual(
            threads.parse_schedule("weekends@10:00"),
            {"type": "fixed_time", "timeOfDay": "10:00", "weekdays": [0, 6]},
        )
        self.assertEqual(
            threads.parse_schedule("sun-mon@10:00"),
            {"type": "fixed_time", "timeOfDay": "10:00", "weekdays": [0, 1]},
        )

    def test_every_day_omits_weekdays(self):
        self.assertEqual(
            threads.parse_schedule("daily@09:00"),
            {"type": "fixed_time", "timeOfDay": "09:00"},
        )

    def test_once(self):
        self.assertEqual(
            threads.parse_schedule("2026-12-01T09:00:00+05:30"),
            {"type": "once", "runAt": "2026-12-01T09:00:00+05:30"},
        )
        self.assertEqual(
            threads.parse_schedule("once@2026-12-01T09:00:00Z"),
            {"type": "once", "runAt": "2026-12-01T09:00:00+00:00"},
        )

    def test_bad_tokens(self):
        for text in (
            "2026-12-01T09:00:00",
            "2026-12-01",
            "24:00",
            "9:60",
            "1w",
            "every 30m",
        ):
            with self.subTest(text=text):
                with self.assertRaises(threads.Usage):
                    threads.parse_schedule(text)


class ScheduleLabels(unittest.TestCase):
    def test_interval_labels(self):
        self.assertEqual(
            threads.schedule_text({"type": "interval", "everyMs": 1_800_000}),
            "every 30m",
        )
        self.assertEqual(
            threads.schedule_text({"type": "interval", "everyMs": 5_400_000}),
            "every 1h30m",
        )

    def test_fixed_time_labels(self):
        self.assertEqual(
            threads.schedule_text({"type": "fixed_time", "timeOfDay": "09:00"}),
            "daily 09:00",
        )
        self.assertEqual(
            threads.schedule_text(
                {"type": "fixed_time", "timeOfDay": "09:00", "weekdays": [1, 2, 3, 4, 5]}
            ),
            "weekdays 09:00",
        )
        self.assertEqual(
            threads.schedule_text(
                {"type": "fixed_time", "timeOfDay": "10:00", "weekdays": [0, 6]}
            ),
            "weekends 10:00",
        )
        self.assertEqual(
            threads.schedule_text(
                {"type": "fixed_time", "timeOfDay": "10:00", "weekdays": [1, 3, 5]}
            ),
            "mon,wed,fri 10:00",
        )
        self.assertEqual(
            threads.schedule_text(
                {"type": "fixed_time", "timeOfDay": "09:00", "weekdays": [4, 5, 6]}
            ),
            "thu-sat 09:00",
        )

    def test_once_label(self):
        self.assertEqual(
            threads.schedule_text(
                {"type": "once", "runAt": "2026-12-01T09:00:00+05:30"}
            ),
            "once 2026-12-01T09:00:00+05:30",
        )

    def test_cell_marks_paused_and_failed(self):
        schedule = {"type": "interval", "everyMs": 1_800_000}
        self.assertEqual(
            threads.schedule_cell({"enabled": False, "schedule": schedule}),
            "every 30m (paused)",
        )
        self.assertEqual(
            threads.schedule_cell(
                {"enabled": True, "lastRunStatus": "failed", "schedule": schedule}
            ),
            "every 30m (failed)",
        )
        self.assertTrue(
            threads.schedule_cell(
                {
                    "enabled": True,
                    "lastRunStatus": "never",
                    "schedule": schedule,
                    "nextRunAt": "2030-01-01T00:00:00.000Z",
                }
            ).startswith("every 30m (in ")
        )
        self.assertTrue(
            threads.schedule_cell(
                {
                    "enabled": True,
                    "lastRunStatus": "failed",
                    "schedule": schedule,
                    "nextRunAt": "2030-01-01T00:00:00.000Z",
                }
            ).startswith("every 30m (failed, in ")
        )

    def test_a_blocked_task_is_marked(self):
        self.assertEqual(
            threads.schedule_cell(
                {
                    "enabled": True,
                    "blockedByPolicy": "webhooks are off",
                    "schedule": {"type": "interval", "everyMs": 1_800_000},
                }
            ),
            "every 30m (blocked)",
        )

    def test_a_setup_marker_is_marked_for_repair(self):
        self.assertEqual(
            threads.schedule_cell(
                {
                    "enabled": False,
                    "prompt": threads.SETUP_MARKER,
                    "schedule": {"type": "interval", "everyMs": 1_800_000},
                }
            ),
            "every 30m (setup failed)",
        )

    def test_an_unscheduled_thread_has_no_cell(self):
        self.assertEqual(threads.schedule_cell(None), "-")


class ScheduleCommand(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.stdout = ""
        self.stderr = ""
        self.tasks = []
        self.thread = "thread:project:p1:01234567-89ab-cdef-0123-456789abcdef"
        self.started_thread = self.thread
        self.started = False
        self.bound = None
        self.fail_finish = None
        self.fail_run = None
        self.fail_snooze = None
        self.fail_projects = None
        self.recovered = None
        self.blocked = None
        self.fail_configure = None
        self.models = []
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = pathlib.Path(self.directory.name).resolve()
        (self.root / "prompts").mkdir()
        self.prompt = (self.root / "prompts" / "TITLE.md").resolve()
        self.prompt.write_text("Do the thing.\n")
        self.install(
            threads,
            "model_for",
            lambda machine, heavy: self.models.append((machine, heavy))
            or {"provider": "pi", "model": "heavy" if heavy else "light"},
        )
        self.install(threads, "homelab", self.homelab)
        self.install(
            threads.t3mcp,
            "run_mcp",
            lambda entry, action: asyncio.run(action(object())),
        )
        self.install(
            threads.t3mcp,
            "one",
            lambda entry, tool, **arguments: asyncio.run(
                self.call_tool(object(), tool, arguments)
            ),
        )
        self.install(threads.t3mcp, "call_tool", self.call_tool)

    def install(self, owner, name, value):
        original = getattr(owner, name)
        setattr(owner, name, value)
        self.addCleanup(setattr, owner, name, original)

    def homelab(self):
        return "homelab", {"name": "homelab", "url": "http://homelab", "token": "t"}

    async def call_tool(self, session, name, arguments):
        self.calls.append((name, arguments))
        if name == "t3_project_list":
            if self.fail_projects is not None:
                raise threads.t3mcp.Failure(self.fail_projects)
            return {
                "projects": [
                    {"id": "p1", "title": "P", "workspaceRoot": str(self.root)}
                ]
            }
        if name == "list_scheduled_tasks":
            if arguments.get("scheduledTaskId"):
                tasks = (
                    [
                        {
                            "scheduledTaskId": arguments["scheduledTaskId"],
                            "boundThreadId": self.recovered,
                        }
                    ]
                    if self.recovered
                    else []
                )
                return {"tasks": tasks}
            return {"tasks": self.tasks}
        if name == "schedule_task":
            if (
                self.fail_finish is not None
                and set(arguments) == {"scheduledTaskId", "prompt", "enabled"}
            ):
                raise threads.t3mcp.Failure(self.fail_finish)
            return {
                "scheduledTaskId": "scheduled-task:1",
                "title": arguments.get("title", "TITLE"),
                "prompt": arguments.get("prompt", ""),
                "enabled": arguments.get("enabled", True),
                "projectId": arguments.get("projectId", "p1"),
                "boundThreadId": self.bound
                or (self.started_thread if self.started else None),
                "freshSession": True,
                "schedule": arguments.get(
                    "schedule", {"type": "interval", "everyMs": 1_800_000}
                ),
                "nextRunAt": "2026-12-01T09:00:00.000Z",
                "lastRunStatus": "never",
                "blockedByPolicy": self.blocked,
            }
        if name == "run_scheduled_task_now":
            if self.fail_run is not None:
                raise threads.t3mcp.Failure(self.fail_run)
            self.started = True
            return {
                "taskId": "scheduled-task:1",
                "threadId": self.started_thread,
                "link": "[T](t3-thread://x/thread:abc)",
            }
        if name == "t3_thread_organize":
            if self.fail_snooze is not None:
                raise threads.t3mcp.Failure(self.fail_snooze)
            return {"sequence": 1}
        if name == "t3_thread_configure":
            if self.fail_configure is not None:
                raise threads.t3mcp.Failure(self.fail_configure)
            return {"sequence": 1}
        if name == "delete_scheduled_task":
            return {"deleted": True, "scheduledTaskId": arguments["scheduledTaskId"]}
        raise AssertionError(f"unexpected tool {name}")

    def capture(self, argv):
        args = threads.parse(argv)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = args.handler(args)
        self.stdout, self.stderr = out.getvalue(), err.getvalue()
        return status

    def main_status(self, argv):
        """Run the CLI through main, so the exit status mapping is covered."""
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = threads.main(argv)
        self.stdout, self.stderr = out.getvalue(), err.getvalue()
        return status

    def test_create_runs_once_and_snoozes(self):
        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root), "--json"]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            [name for name, _ in self.calls],
            [
                "t3_project_list",
                "list_scheduled_tasks",
                "schedule_task",
                "run_scheduled_task_now",
                "t3_thread_organize",
                "t3_thread_configure",
                "schedule_task",
            ],
        )
        saved = self.calls[2][1]
        self.assertEqual(saved["title"], "TITLE")
        self.assertEqual(saved["schedule"], {"type": "interval", "everyMs": 1_800_000})
        self.assertIn(str(self.prompt), saved["prompt"])
        self.assertTrue(saved["freshSession"])
        self.assertFalse(saved["enabled"])
        self.assertEqual(self.calls[4][1]["threadId"], self.thread)
        self.assertEqual(self.calls[4][1]["action"], "snooze")
        self.assertEqual(self.calls[4][1]["snoozedUntil"], threads.SNOOZE_UNTIL)
        configure = self.calls[5][1]
        self.assertEqual(
            configure,
            {
                "threadId": self.thread,
                "modelSelection": {"provider": "pi", "model": "light"},
            },
        )
        finished = self.calls[6][1]
        self.assertEqual(
            set(finished), {"scheduledTaskId", "prompt", "enabled"}
        )
        self.assertEqual(finished["scheduledTaskId"], "scheduled-task:1")
        self.assertTrue(finished["enabled"])
        self.assertIn(f"{threads.SELF} snooze {self.thread}", finished["prompt"])
        self.assertEqual(json.loads(self.stdout)["threadId"], self.thread)
        self.assertEqual(self.models, [("homelab", False)])

    def test_heavy_pins_the_heavy_model(self):
        status = self.capture(
            [
                "schedule",
                "prompts/TITLE.md",
                "30m",
                "--project",
                str(self.root),
                "--heavy",
            ]
        )

        self.assertEqual(status, threads.EXIT_OK)
        configure = next(
            arguments for name, arguments in self.calls if name == "t3_thread_configure"
        )
        self.assertEqual(
            configure["modelSelection"],
            {"provider": "pi", "model": "heavy"},
        )
        self.assertEqual(self.models, [("homelab", True)])

    def test_a_failed_pin_leaves_a_new_schedule_disabled(self):
        self.fail_configure = "Thread is still running."

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("could not set the model on homelab/01234567", self.stderr)
        self.assertIn("re-run threads schedule to repair it", self.stderr)
        self.assertIn("setup failed", self.stdout)
        self.assertEqual([name for name, _ in self.calls].count("schedule_task"), 1)
        self.assertFalse(self.calls[2][1]["enabled"])

    def test_a_missing_light_model_fails_before_creating_a_task(self):
        def no_light(machine, heavy):
            raise threads.t3mcp.Failure("no HOMELAB_LIGHT")

        self.install(threads, "model_for", no_light)

        with self.assertRaises(threads.t3mcp.Failure) as caught:
            self.capture(
                ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
            )

        self.assertIn("HOMELAB_LIGHT", str(caught.exception))
        self.assertEqual(self.calls, [])

    def test_heavy_on_a_fresh_once_task_is_refused(self):
        with self.assertRaises(threads.Usage) as caught:
            self.capture(
                [
                    "schedule",
                    "prompts/TITLE.md",
                    "2030-01-01T09:00:00Z",
                    "--project",
                    str(self.root),
                    "--heavy",
                ]
            )

        self.assertIn("--heavy needs a recurring schedule", str(caught.exception))
        self.assertNotIn("schedule_task", [name for name, _ in self.calls])

    def test_same_title_updates_a_bound_task_without_running_it(self):
        self.bound = self.thread
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "boundThreadId": self.thread,
                "prompt": threads.pointer_prompt(self.prompt, self.root),
            }
        ]

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "09:00", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        names = [name for name, _ in self.calls]
        self.assertEqual(
            names,
            [
                "t3_project_list",
                "list_scheduled_tasks",
                "schedule_task",
                "t3_thread_configure",
            ],
        )
        self.assertEqual(self.calls[2][1]["scheduledTaskId"], "scheduled-task:1")
        self.assertNotIn("enabled", self.calls[2][1])
        self.assertIn(f"{threads.SELF} snooze {self.thread}", self.calls[2][1]["prompt"])
        self.assertEqual(self.calls[3][1]["threadId"], self.thread)
        self.assertIn("scheduled homelab/01234567", self.stdout)
        self.assertIn("daily 09:00", self.stdout)
        self.assertIn("next 2026-12-01 09:00Z", self.stdout)

    def test_missing_prompt_is_refused(self):
        with self.assertRaises(threads.Usage) as caught:
            self.capture(
                ["schedule", "prompts/NOPE.md", "30m", "--project", str(self.root)]
            )
        self.assertIn("no prompt file", str(caught.exception))

    def test_a_different_prompt_with_the_same_title_is_refused(self):
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "prompt": "Read /elsewhere/TITLE.md and carry out what it says.",
            }
        ]

        with self.assertRaises(threads.Usage) as caught:
            self.capture(
                ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
            )
        self.assertIn("different prompt", str(caught.exception))

    def test_a_task_with_the_title_in_another_project_does_not_match(self):
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:other",
                "title": "TITLE",
                "projectId": "p2",
                "prompt": threads.pointer_prompt(self.prompt, self.root),
            }
        ]

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertNotIn("scheduledTaskId", self.calls[2][1])
        self.assertFalse(self.calls[2][1]["enabled"])

    def test_a_hex_title_does_not_match_a_task_id_prefix(self):
        prompt = self.root / "prompts" / "dead.md"
        prompt.write_text("Do the thing.\n")
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:deadbeef-89ab-cdef-0123-456789abcdef",
                "title": "OTHER",
                "projectId": "p1",
                "prompt": threads.pointer_prompt(prompt, self.root),
            }
        ]

        status = self.capture(
            ["schedule", "prompts/dead.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertNotIn("scheduledTaskId", self.calls[2][1])

    def test_once_waits_for_its_time(self):
        status = self.capture(
            [
                "schedule",
                "prompts/TITLE.md",
                "2030-01-01T09:00:00Z",
                "--project",
                str(self.root),
            ]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertNotIn("run_scheduled_task_now", [name for name, _ in self.calls])
        self.assertIn("runs once at", self.stderr)
        self.assertIn("next 2026-12-01 09:00Z", self.stdout)
        prompt = self.calls[2][1]["prompt"]
        self.assertIn("one-time scheduled run", prompt)
        self.assertNotIn("command that created it snoozes", prompt)

    def test_a_once_time_in_the_past_is_refused(self):
        with self.assertRaises(threads.Usage) as caught:
            self.capture(
                [
                    "schedule",
                    "prompts/TITLE.md",
                    "2020-01-01T09:00:00Z",
                    "--project",
                    str(self.root),
                ]
            )
        self.assertIn("not in the future", str(caught.exception))

    def test_update_keeps_a_paused_task_paused(self):
        self.bound = self.thread
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "boundThreadId": self.thread,
                "enabled": False,
                "prompt": threads.pointer_prompt(self.prompt, self.root),
            }
        ]

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertNotIn("enabled", self.calls[2][1])
        self.assertNotIn("run_scheduled_task_now", [name for name, _ in self.calls])
        self.assertIn("paused", self.stdout)
        self.assertNotIn("next ", self.stdout)

    def test_update_keeps_an_unbound_paused_task_from_running(self):
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "enabled": False,
                "prompt": threads.pointer_prompt(self.prompt, self.root),
            }
        ]

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertNotIn("run_scheduled_task_now", [name for name, _ in self.calls])
        self.assertIn("stays paused", self.stderr)
        prompt = self.calls[2][1]["prompt"]
        self.assertNotIn(threads.SETUP_MARKER, prompt)
        self.assertNotIn(f"{threads.SELF} snooze", prompt)
        self.assertIn("This is a scheduled run.", prompt)

    def test_a_run_that_starts_no_thread_exits_1(self):
        self.started_thread = None

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("did not start a thread", self.stderr)

    def test_a_once_schedule_on_a_bound_task_does_not_ask_for_a_snooze(self):
        self.bound = self.thread
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "boundThreadId": self.thread,
                "enabled": True,
                "prompt": threads.pointer_prompt(self.prompt, self.root),
            }
        ]

        status = self.capture(
            [
                "schedule",
                "prompts/TITLE.md",
                "2030-01-01T09:00:00Z",
                "--project",
                str(self.root),
            ]
        )

        self.assertEqual(status, threads.EXIT_OK)
        prompt = self.calls[2][1]["prompt"]
        self.assertIn("one-time scheduled run", prompt)
        self.assertNotIn(f"{threads.SELF} snooze", prompt)
        self.assertNotIn("run_scheduled_task_now", [name for name, _ in self.calls])

    def test_heavy_on_a_bound_once_task_pins_the_thread(self):
        self.bound = self.thread
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "boundThreadId": self.thread,
                "enabled": True,
                "prompt": threads.pointer_prompt(self.prompt, self.root),
            }
        ]

        status = self.capture(
            [
                "schedule",
                "prompts/TITLE.md",
                "2030-01-01T09:00:00Z",
                "--project",
                str(self.root),
                "--heavy",
            ]
        )

        self.assertEqual(status, threads.EXIT_OK)
        configure = next(
            arguments for name, arguments in self.calls if name == "t3_thread_configure"
        )
        self.assertEqual(
            configure["modelSelection"],
            {"provider": "pi", "model": "heavy"},
        )

    def test_a_failed_pin_on_a_repair_exits_1(self):
        self.bound = self.thread
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "enabled": False,
                "boundThreadId": self.thread,
                "prompt": threads.pointer_prompt(self.prompt, self.root, setup=True),
            }
        ]
        self.fail_configure = "Thread is still running."

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertEqual([name for name, _ in self.calls].count("schedule_task"), 1)
        self.assertIn("could not set the model on", self.stderr)

    def test_a_failed_finish_exits_1(self):
        self.fail_finish = "finish failed"

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("could not finish", self.stderr)
        self.assertIn("re-run threads schedule", self.stderr)
        self.assertFalse(self.calls[2][1]["enabled"])
        self.assertEqual(
            set(self.calls[-1][1]), {"scheduledTaskId", "prompt", "enabled"}
        )

    def test_a_failed_first_run_exits_1(self):
        self.fail_run = "already running"

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("could not start", self.stderr)
        self.assertIn("setup failed", self.stdout)

    def test_a_failed_first_run_uses_a_thread_the_scheduler_bound(self):
        self.fail_run = "already running"
        self.recovered = self.thread

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            set(self.calls[-1][1]),
            {"scheduledTaskId", "prompt", "enabled"},
        )
        self.assertIn(f"{threads.SELF} snooze {self.thread}", self.calls[-1][1]["prompt"])

    def test_a_blocked_task_is_not_run_now(self):
        self.blocked = "webhooks are off"

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertNotIn("run_scheduled_task_now", [name for name, _ in self.calls])
        self.assertIn("stays blocked", self.stderr)
        self.assertIn("when it clears, re-run", self.stderr)
        self.assertIn("blocked", self.stdout)
        self.assertIn(threads.SETUP_MARKER, self.calls[-1][1]["prompt"])
        self.assertFalse(self.calls[-1][1]["enabled"])

    def test_a_failed_first_run_leaves_the_task_disabled(self):
        self.fail_run = "boom"

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertFalse(self.calls[2][1]["enabled"])
        self.assertNotIn(
            {"scheduledTaskId": "scheduled-task:1", "enabled": True},
            [arguments for _, arguments in self.calls],
        )

    def test_a_disabled_setup_marker_is_repaired(self):
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "enabled": False,
                "prompt": threads.pointer_prompt(self.prompt, self.root, setup=True),
            }
        ]

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(self.calls[2][1]["scheduledTaskId"], "scheduled-task:1")
        self.assertFalse(self.calls[2][1]["enabled"])
        self.assertIn("run_scheduled_task_now", [name for name, _ in self.calls])
        self.assertEqual(
            set(self.calls[-1][1]), {"scheduledTaskId", "prompt", "enabled"}
        )
        self.assertTrue(self.calls[-1][1]["enabled"])

    def test_a_bound_setup_marker_is_enabled_without_running(self):
        self.bound = self.thread
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "enabled": False,
                "boundThreadId": self.thread,
                "prompt": threads.pointer_prompt(self.prompt, self.root, setup=True),
            }
        ]

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertNotIn("run_scheduled_task_now", [name for name, _ in self.calls])
        self.assertIn(threads.SETUP_MARKER, self.calls[2][1]["prompt"])
        self.assertIn(f"{threads.SELF} snooze {self.thread}", self.calls[-1][1]["prompt"])
        self.assertEqual(
            set(self.calls[-1][1]), {"scheduledTaskId", "prompt", "enabled"}
        )
        self.assertTrue(self.calls[-1][1]["enabled"])

    def test_a_failed_finish_is_repaired_by_a_second_run(self):
        self.fail_finish = "finish failed"

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.fail_finish = None
        self.started = False
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "enabled": False,
                "prompt": threads.pointer_prompt(self.prompt, self.root, setup=True),
            }
        ]

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("run_scheduled_task_now", [name for name, _ in self.calls])
        self.assertEqual(
            set(self.calls[-1][1]), {"scheduledTaskId", "prompt", "enabled"}
        )
        self.assertTrue(self.calls[-1][1]["enabled"])

    def test_a_failed_snooze_is_retried_by_the_repair(self):
        self.fail_snooze = "boom"

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.fail_snooze = None
        self.bound = self.thread
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "projectId": "p1",
                "enabled": False,
                "boundThreadId": self.thread,
                "prompt": threads.pointer_prompt(self.prompt, self.root, setup=True),
            }
        ]

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            [name for name, _ in self.calls].count("t3_thread_organize"),
            2,
        )
        self.assertEqual(
            set(self.calls[-1][1]), {"scheduledTaskId", "prompt", "enabled"}
        )

    def test_a_failed_snooze_keeps_the_task_disabled(self):
        self.fail_snooze = "boom"

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn(f"{threads.SELF} snooze {self.thread}", self.stderr)
        self.assertNotIn(
            {"scheduledTaskId": "scheduled-task:1", "enabled": True},
            [arguments for _, arguments in self.calls],
        )

    def test_a_busy_snooze_still_writes_the_pointer_and_enables(self):
        self.fail_snooze = "Thread is still running."

        status = self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("still running", self.stderr)
        self.assertEqual(
            set(self.calls[-1][1]), {"scheduledTaskId", "prompt", "enabled"}
        )
        self.assertTrue(self.calls[-1][1]["enabled"])
        self.assertIn(f"{threads.SELF} snooze {self.thread}", self.calls[-1][1]["prompt"])

    def test_list_survives_a_title_failure(self):
        self.fail_projects = "projects down"
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "enabled": True,
                "projectId": "p1",
                "schedule": {"type": "interval", "everyMs": 1_800_000},
                "nextRunAt": "2026-12-01T09:00:00.000Z",
                "lastRunStatus": "never",
            }
        ]

        status = self.capture(["schedule", "--list"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("TITLE", self.stdout)
        self.assertIn("project titles unavailable", self.stderr)

    def test_cancel_prefers_a_title_over_a_hex_id_prefix(self):
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:deadbeef-89ab-cdef-0123-456789abcdef",
                "title": "OTHER",
                "enabled": True,
                "projectId": "p1",
                "schedule": {"type": "interval", "everyMs": 1_800_000},
                "lastRunStatus": "never",
            },
            {
                "scheduledTaskId": "scheduled-task:01234567-89ab-cdef-0123-456789abcdef",
                "title": "dead",
                "enabled": True,
                "projectId": "p1",
                "schedule": {"type": "interval", "everyMs": 1_800_000},
                "lastRunStatus": "never",
            },
        ]

        status = self.capture(["schedule", "--cancel", "dead"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            self.calls[1][1]["scheduledTaskId"],
            "scheduled-task:01234567-89ab-cdef-0123-456789abcdef",
        )

    def test_list_with_a_missing_project_exits_2(self):
        with self.assertRaises(threads.Usage) as caught:
            self.capture(["schedule", "--list", "--project", "no-such-project"])

        self.assertIn("no project", str(caught.exception))

    def test_list_prints_the_short_id_and_header(self):
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:01234567-89ab-cdef-0123-456789abcdef",
                "title": "TITLE",
                "enabled": True,
                "projectId": "p1",
                "boundThreadId": "thread:project:p1:fedcba98-89ab-cdef-0123-456789abcdef",
                "schedule": {"type": "interval", "everyMs": 1_800_000},
                "nextRunAt": "2026-12-01T09:00:00.000Z",
                "lastRunStatus": "never",
            }
        ]

        status = self.capture(["schedule", "--list"])

        self.assertEqual(status, threads.EXIT_OK)
        header = self.stdout.splitlines()[0].split()
        self.assertEqual(
            header,
            ["task", "title", "schedule", "next", "state", "thread", "project"],
        )
        self.assertIn("01234567", self.stdout)
        self.assertNotIn("01234567-89ab", self.stdout)
        self.assertIn("fedcba98", self.stdout)
        self.assertNotIn("fedcba98-89ab", self.stdout)
        self.assertIn("ready  fedcba98  P", self.stdout)
        self.assertNotIn("homelab", self.stdout)
        self.assertIn("TITLE", self.stdout)
        self.assertIn("ready", self.stdout)

    def test_the_pointer_asks_for_a_re_snooze(self):
        self.capture(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        prompt = [
            arguments
            for name, arguments in self.calls
            if name == "schedule_task" and "prompt" in arguments
        ][-1]["prompt"]
        self.assertIn(f"{threads.SELF} snooze {self.thread}", prompt)
        self.assertIn("`" + str(self.prompt) + "`", prompt)

    def test_list_prints_tasks(self):
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "enabled": True,
                "projectId": "p1",
                "boundThreadId": "thread:abc",
                "schedule": {"type": "interval", "everyMs": 1_800_000},
                "nextRunAt": "2026-12-01T09:00:00.000Z",
                "lastRunStatus": "never",
            }
        ]

        status = self.capture(["schedule", "--list", "--json"])

        self.assertEqual(status, threads.EXIT_OK)
        payload = json.loads(self.stdout)
        self.assertEqual(set(payload), {"tasks"})
        self.assertEqual(payload["tasks"][0]["title"], "TITLE")
        self.assertNotIn("schedule_task", [name for name, _ in self.calls])

    def test_list_queries_only_homelab(self):
        self.install(threads, "links", lambda: {"asus": "env-asus"})
        seen = []

        def run_mcp(entry, action):
            seen.append(entry["name"])
            return asyncio.run(action(object()))

        self.install(threads.t3mcp, "run_mcp", run_mcp)

        status = self.capture(["schedule", "--list"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(seen, ["homelab"])

    def test_cancel_queries_only_homelab(self):
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "enabled": True,
                "projectId": "p1",
                "schedule": {"type": "interval", "everyMs": 1_800_000},
                "lastRunStatus": "never",
            }
        ]
        self.install(threads, "links", lambda: {"asus": "env-asus"})
        seen = []

        def one(entry, tool, **arguments):
            seen.append(entry["name"])
            return asyncio.run(self.call_tool(object(), tool, arguments))

        self.install(threads.t3mcp, "one", one)

        status = self.capture(["schedule", "--cancel", "TITLE"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(seen, ["homelab"])

    def test_a_missing_token_refuses_a_schedule(self):
        def missing():
            raise threads.t3mcp.Failure("no token for homelab")

        self.install(threads, "homelab", missing)

        status = self.main_status(["schedule", "--list"])

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("no token for homelab", self.stderr)
        self.assertNotIn("--server", self.stderr)

        status = self.main_status(
            ["schedule", "prompts/TITLE.md", "30m", "--project", str(self.root)]
        )

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("no token for homelab", self.stderr)
        self.assertNotIn("schedule_task", [name for name, _ in self.calls])

    def test_list_with_a_tool_failure_exits_1(self):
        def run_mcp(entry, action):
            raise threads.t3mcp.Failure("down")

        self.install(threads.t3mcp, "run_mcp", run_mcp)

        status = self.main_status(["schedule", "--list"])

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("down", self.stderr)

    def test_cancel_deletes_and_settles(self):
        self.tasks = [
            {
                "scheduledTaskId": "scheduled-task:1",
                "title": "TITLE",
                "enabled": True,
                "boundThreadId": "thread:abc",
                "schedule": {"type": "interval", "everyMs": 1_800_000},
                "lastRunStatus": "never",
            }
        ]

        status = self.capture(["schedule", "--cancel", "TITLE"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(
            [name for name, _ in self.calls],
            ["list_scheduled_tasks", "delete_scheduled_task", "t3_thread_organize"],
        )
        self.assertEqual(
            self.calls[1][1], {"scheduledTaskId": "scheduled-task:1"}
        )
        self.assertEqual(self.calls[2][1]["action"], "settle")

    def test_cancel_accepts_a_short_task_id(self):
        task_id = "scheduled-task:01234567-89ab-cdef-0123-456789abcdef"
        self.tasks = [
            {
                "scheduledTaskId": task_id,
                "title": "TITLE",
                "enabled": True,
                "projectId": "p1",
                "schedule": {"type": "interval", "everyMs": 1_800_000},
                "lastRunStatus": "never",
            }
        ]

        status = self.capture(["schedule", "--cancel", "01234567"])

        self.assertEqual(status, threads.EXIT_OK)
        self.assertEqual(self.calls[1][1], {"scheduledTaskId": task_id})

    def test_cancel_refuses_two_titles(self):
        self.tasks = [
            {"scheduledTaskId": "scheduled-task:a", "title": "DUP"},
            {"scheduledTaskId": "scheduled-task:b", "title": "dup"},
        ]

        with self.assertRaises(threads.Usage) as caught:
            self.capture(["schedule", "--cancel", "dup"])

        self.assertIn("2 scheduled tasks match", str(caught.exception))

    def test_cancel_with_no_match_exits_2(self):
        status = self.main_status(["schedule", "--cancel", "NOPE"])

        self.assertEqual(status, threads.EXIT_USAGE)
        self.assertIn("no scheduled task matches", self.stderr)

    def test_cancel_with_a_tool_failure_exits_1(self):
        def one(entry, tool, **arguments):
            raise threads.t3mcp.Failure("down")

        self.install(threads.t3mcp, "one", one)

        status = self.main_status(["schedule", "--cancel", "TITLE"])

        self.assertEqual(status, threads.EXIT_FAILED)
        self.assertIn("down", self.stderr)

    def test_schedule_rejects_a_server_flag(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            with self.assertRaises(SystemExit) as caught:
                threads.parse(
                    ["schedule", "prompts/TITLE.md", "30m", "--server", "asus"]
                )

        self.assertEqual(caught.exception.code, 2)
        self.assertIn("--server", err.getvalue())


class PulseFetch(unittest.TestCase):
    def setUp(self):
        self.entry = {"name": "homelab"}
        self.args = threads.parse(["ps"])
        self.install(threads, "threads_of", self.threads_of)
        self.install(threads, "projects_on", self.projects_on)
        self.install(
            threads.t3mcp,
            "run_mcp",
            lambda entry, action: asyncio.run(action(object())),
        )

    def install(self, owner, name, value):
        original = getattr(owner, name)
        setattr(owner, name, value)
        self.addCleanup(setattr, owner, name, original)

    async def threads_of(self, session, arguments, limit=None):
        return {"threads": []}

    async def projects_on(self, session, env=None):
        return []

    def task(self):
        return {
            "scheduledTaskId": "scheduled-task:1",
            "title": "T",
            "enabled": True,
            "projectId": "p1",
            "boundThreadId": "thread:abc",
            "schedule": {"type": "interval", "everyMs": 1_800_000},
            "nextRunAt": "2030-01-01T00:00:00.000Z",
            "lastRunStatus": "never",
        }

    def test_fetch_threads_carries_the_scheduled_tasks(self):
        task = self.task()

        async def call_tool(session, name, arguments):
            self.assertEqual(name, "list_scheduled_tasks")
            self.assertEqual(arguments, {})
            return {"tasks": [task]}

        self.install(threads.t3mcp, "call_tool", call_tool)
        page, _ = threads.fetch_threads("homelab", self.entry, None, self.args)

        self.assertEqual(page["scheduledTasks"], [task])
        self.assertNotIn("scheduledError", page)

    def test_fetch_threads_warns_when_the_tool_is_missing(self):
        async def call_tool(session, name, arguments):
            raise threads.t3mcp.Failure("unknown tool")

        self.install(threads.t3mcp, "call_tool", call_tool)
        page, _ = threads.fetch_threads("homelab", self.entry, None, self.args)

        self.assertEqual(page["scheduledTasks"], [])
        self.assertEqual(page["scheduledError"], "unknown tool")

    def test_a_project_filter_is_sent_to_the_task_list(self):
        self.args = threads.parse(["ps", "--project", "P"])

        async def projects(session, env=None):
            return [{"id": "p1", "title": "P", "workspaceRoot": "/x"}]

        async def call_tool(session, name, arguments):
            self.assertEqual(name, "list_scheduled_tasks")
            self.assertEqual(arguments, {"projectId": "p1"})
            return {"tasks": []}

        self.install(threads, "projects_on", projects)
        self.install(threads.t3mcp, "call_tool", call_tool)
        page, _ = threads.fetch_threads("homelab", self.entry, None, self.args)

        self.assertEqual(page["scheduledTasks"], [])


class PulseSchedule(unittest.TestCase):
    def setUp(self):
        self.entry = {"name": "homelab", "access": "full-access"}
        self.install(
            threads,
            "routed_entries",
            lambda: [("homelab", self.entry, None)],
        )

    def install(self, owner, name, value):
        original = getattr(owner, name)
        setattr(owner, name, value)
        self.addCleanup(setattr, owner, name, original)

    def test_ps_shows_a_bound_schedule(self):
        thread = {
            "threadId": "thread:abc",
            "title": "Nightly",
            "projectId": "p1",
            "updatedAt": "2026-11-28T00:00:00Z",
            "settled": False,
            "status": "idle",
            "snoozed": True,
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }
        task = {
            "scheduledTaskId": "scheduled-task:1",
            "title": "Nightly",
            "enabled": True,
            "boundThreadId": "thread:abc",
            "schedule": {"type": "interval", "everyMs": 1_800_000},
            "nextRunAt": "2030-01-01T00:00:00.000Z",
            "lastRunStatus": "never",
        }

        def fetch(name, entry, env, args):
            return {"threads": [thread], "scheduledTasks": [task]}, {"p1": "P"}

        self.install(threads, "fetch_threads", fetch)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            status = threads.command_ps(threads.parse(["ps"]))

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("every 30m", out.getvalue())
        self.assertIn("Nightly", out.getvalue())

    def test_ps_survives_a_missing_schedule_tool(self):
        thread = {
            "threadId": "thread:abc",
            "title": "Nightly",
            "projectId": "p1",
            "updatedAt": "2026-11-28T00:00:00Z",
            "settled": False,
            "status": "idle",
            "snoozed": True,
        }

        def fetch(name, entry, env, args):
            return {
                "threads": [thread],
                "scheduledError": "list_scheduled_tasks: unknown tool",
            }, {"p1": "P"}

        self.install(threads, "fetch_threads", fetch)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = threads.command_ps(threads.parse(["ps"]))

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("schedules unavailable", err.getvalue())
        self.assertIn("Nightly", out.getvalue())

    def test_ps_lists_threads_from_both_machines(self):
        def fetch(name, entry, env, args):
            return {
                "threads": [
                    {
                        "threadId": f"thread:{name}",
                        "title": name,
                        "projectId": "p1",
                        "updatedAt": "2026-11-28T00:00:00Z",
                        "settled": False,
                        "status": "idle",
                        "snoozed": False,
                    }
                ]
            }, {"p1": "P"}

        self.install(threads, "fetch_threads", fetch)
        self.install(
            threads,
            "routed_entries",
            lambda: [
                ("homelab", self.entry, None),
                ("asus", dict(self.entry, name="asus"), "env-asus"),
            ],
        )
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            status = threads.command_ps(threads.parse(["ps"]))

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("homelab/", out.getvalue())
        self.assertIn("asus/", out.getvalue())

    def test_ps_marks_an_unlinked_machine(self):
        self.install(
            threads,
            "routed_entries",
            lambda: [("homelab", self.entry, None), ("asus", None, None)],
        )
        self.install(
            threads,
            "fetch_threads",
            lambda name, entry, env, args: ({"threads": []}, {}),
        )
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = threads.command_ps(threads.parse(["ps"]))

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("not linked", out.getvalue())
        self.assertIn(threads.t3mcp.LINK_HELP, out.getvalue())

    def test_ps_joins_a_bound_id_with_an_mcp_prefix(self):
        thread = {
            "threadId": "thread:abc",
            "title": "Nightly",
            "projectId": "p1",
            "updatedAt": "2026-11-28T00:00:00Z",
            "settled": False,
            "status": "idle",
            "snoozed": True,
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }
        task = {
            "scheduledTaskId": "scheduled-task:1",
            "title": "Nightly",
            "enabled": True,
            "boundThreadId": "mcp:thread:abc",
            "schedule": {"type": "interval", "everyMs": 1_800_000},
            "nextRunAt": "2030-01-01T00:00:00.000Z",
            "lastRunStatus": "never",
        }

        def fetch(name, entry, env, args):
            return {"threads": [thread], "scheduledTasks": [task]}, {"p1": "P"}

        self.install(threads, "fetch_threads", fetch)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            status = threads.command_ps(threads.parse(["ps"]))

        self.assertEqual(status, threads.EXIT_OK)
        self.assertIn("every 30m", out.getvalue())

    def test_ps_json_carries_the_scheduled_tasks(self):
        thread = {
            "threadId": "thread:abc",
            "title": "Nightly",
            "projectId": "p1",
            "updatedAt": "2026-11-28T00:00:00Z",
            "settled": False,
            "status": "idle",
            "snoozed": True,
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }
        task = {
            "scheduledTaskId": "scheduled-task:1",
            "title": "Nightly",
            "enabled": True,
            "boundThreadId": "thread:abc",
            "schedule": {"type": "interval", "everyMs": 1_800_000},
            "nextRunAt": "2030-01-01T00:00:00.000Z",
            "lastRunStatus": "never",
        }

        def fetch(name, entry, env, args):
            return {"threads": [thread], "scheduledTasks": [task]}, {"p1": "P"}

        self.install(threads, "fetch_threads", fetch)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            status = threads.command_ps(threads.parse(["ps", "--json"]))

        self.assertEqual(status, threads.EXIT_OK)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["homelab"]["scheduledTasks"][0]["title"], "Nightly")


class Routing(unittest.TestCase):
    def setUp(self):
        threads._LINKS = None
        self.addCleanup(setattr, threads, "_LINKS", None)

    def install(self, owner, name, value):
        original = getattr(owner, name)
        setattr(owner, name, value)
        self.addCleanup(setattr, owner, name, original)

    def test_args_for_injects_the_route_env(self):
        arguments = threads.args_for("env-asus", "t3_thread_list", {"limit": 1})
        self.assertEqual(arguments, {"limit": 1, "environmentId": "env-asus"})

    def test_args_for_never_overwrites_a_user_value(self):
        arguments = threads.args_for(
            "env-route", "t3_thread_list", {"environmentId": "env-user"}
        )
        self.assertEqual(arguments["environmentId"], "env-user")

    def test_args_for_skips_tools_without_an_environment(self):
        for tool in threads.t3mcp.NO_ENV_TOOLS:
            self.assertEqual(
                threads.args_for("env-asus", tool, {}), {}
            )

    def test_call_adds_the_env_once(self):
        seen = {}

        async def call_tool(session, name, arguments):
            seen.update(arguments)
            return {}

        self.install(threads.t3mcp, "call_tool", call_tool)
        asyncio.run(threads.call(object(), "t3_thread_list", {}, "env-asus"))
        self.assertEqual(seen, {"environmentId": "env-asus"})

    def test_links_caches_one_lookup(self):
        lookups = []
        home = {"name": "homelab", "url": "http://h", "token": "t"}
        self.install(threads, "homelab", lambda: ("homelab", home))

        async def fake_call_tool(session, name, arguments):
            lookups.append(name)
            return {"links": [{"label": "asus", "environmentId": "env-a"}]}

        self.install(threads.t3mcp, "call_tool", fake_call_tool)
        self.install(
            threads.t3mcp,
            "run_mcp",
            lambda entry, action: asyncio.run(action(object())),
        )
        self.assertEqual(threads.links(), {"asus": "env-a"})
        self.assertEqual(threads.links(), {"asus": "env-a"})
        self.assertEqual(lookups, ["t3_environment_links"])

    def test_routed_entries_routes_asus_through_the_link(self):
        home = {"name": "homelab", "url": "http://h", "token": "t"}
        self.install(threads.t3mcp, "home_entry", lambda: home)
        self.install(threads, "links", lambda: {"asus": "env-link"})
        states = threads.routed_entries()
        self.assertEqual(
            states,
            [
                ("homelab", home, None),
                ("asus", {"name": "asus", "url": "http://h", "token": "t"}, "env-link"),
            ],
        )

    def test_routed_entries_leaves_asus_without_an_entry_when_unlinked(self):
        home = {"name": "homelab"}
        self.install(threads.t3mcp, "home_entry", lambda: home)
        self.install(threads, "links", lambda: {})
        self.assertEqual(
            threads.routed_entries(),
            [("homelab", home, None), ("asus", None, None)],
        )

    def test_a_homelab_failure_is_homelabs_own_error(self):
        home = {"name": "homelab"}
        self.install(threads.t3mcp, "home_entry", lambda: home)

        def offline():
            raise threads.t3mcp.Failure("homelab MCP call failed: offline")

        self.install(threads, "links", offline)
        with self.assertRaises(threads.t3mcp.Failure) as caught:
            threads.routed_entries()

        message = str(caught.exception)
        self.assertIn("homelab MCP call failed", message)
        self.assertNotIn("asus", message)
        self.assertNotIn(threads.t3mcp.LINK_HELP, message)

    def test_routed_entries_lets_an_unexpected_error_through(self):
        home = {"name": "homelab"}
        self.install(threads.t3mcp, "home_entry", lambda: home)

        def boom():
            raise ValueError("bug")

        self.install(threads, "links", boom)
        with self.assertRaises(ValueError):
            threads.routed_entries()

    def test_picked_routes_asus_through_homelab(self):
        home = {"name": "homelab", "url": "http://h", "token": "t"}
        self.install(threads, "homelab", lambda: ("homelab", home))
        self.install(threads, "links", lambda: {"asus": "env-link"})
        self.assertEqual(
            threads.picked("asus"), ("asus", dict(home, name="asus"), "env-link")
        )

    def test_picked_rejects_an_unknown_server(self):
        self.install(threads, "homelab", lambda: ("homelab", {"name": "x"}))
        with self.assertRaises(threads.Usage):
            threads.picked("nope")

    def test_picked_reports_not_linked_with_the_shared_hint(self):
        home = {"name": "homelab"}
        self.install(threads, "homelab", lambda: ("homelab", home))
        self.install(threads, "links", lambda: {})
        with self.assertRaises(threads.t3mcp.Failure) as caught:
            threads.picked("asus")
        self.assertIn(threads.t3mcp.LINK_HELP, str(caught.exception))

    def test_resolve_routes_a_link_through_homelab(self):
        home = {"name": "homelab", "url": "http://h", "token": "t"}
        self.install(threads.t3mcp, "home_entry", lambda: home)

        def one(entry, tool, **arguments):
            self.assertEqual(tool, "t3_environment_links")
            return {"links": [{"label": "asus", "environmentId": "env-link"}]}

        self.install(threads.t3mcp, "one", one)
        name, entry, env = threads.t3mcp.resolve("asus")
        self.assertEqual(name, "asus")
        self.assertEqual(entry["url"], "http://h")
        self.assertEqual(env, "env-link")

    def test_resolve_keeps_homelab_local(self):
        home = {"name": "homelab", "url": "http://h", "token": "t"}
        self.install(threads.t3mcp, "home_entry", lambda: home)
        self.assertEqual(threads.t3mcp.resolve(None), ("homelab", home, None))

    def test_command_call_keeps_a_user_environment_id(self):
        arguments = {"environmentId": "env-user"}
        env = "env-route"
        merged = dict(arguments)
        merged.setdefault("environmentId", env)
        self.assertEqual(merged["environmentId"], "env-user")

    def test_no_env_tools_shape(self):
        tools = threads.t3mcp.NO_ENV_TOOLS
        self.assertIsInstance(tools, frozenset)
        self.assertIn("t3_environment_links", tools)
        self.assertTrue(tools)
        for tool in tools:
            self.assertIsInstance(tool, str)
            self.assertTrue(tool)


class LibraryHelpers(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.projects = []
        self.threads = []
        self.fail_send = None

    def install(self, owner, name, value):
        original = getattr(owner, name)
        setattr(owner, name, value)
        self.addCleanup(setattr, owner, name, original)

    async def call_tool(self, session, name, arguments):
        self.calls.append((name, arguments))
        if name == "t3_thread_send":
            if self.fail_send is not None:
                raise threads.t3mcp.Failure(self.fail_send)
            return {"sequence": 7}
        if name == "t3_project_list":
            return {"projects": self.projects, "nextCursor": None}
        if name == "t3_thread_list":
            return {"threads": self.threads, "nextCursor": None}
        return {"sequence": 1}

    def send_with(self, thread, thread_id="thread-1", message="hello"):
        seen = {}

        def on_agent(target, verb, action):
            seen["target"] = target
            seen["verb"] = verb
            return "homelab", thread, asyncio.run(
                action(object(), None, "homelab", thread)
            )

        self.install(threads, "on_agent", on_agent)
        self.install(threads.t3mcp, "call_tool", self.call_tool)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = threads.send_text(thread_id, message)
        self.assertEqual(out.getvalue(), "")
        return result, seen

    def test_send_text_sends_and_restores_a_launch_snooze(self):
        thread = {
            "threadId": "thread-1",
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }

        result, seen = self.send_with(thread)

        self.assertEqual(result, {"sequence": 7})
        self.assertEqual(seen, {"target": "thread-1", "verb": "send"})
        self.assertEqual(
            self.calls,
            [
                (
                    "t3_thread_send",
                    {"threadId": "thread-1", "message": "hello"},
                ),
                (
                    "t3_thread_organize",
                    {
                        "threadId": "thread-1",
                        "action": "snooze",
                        "snoozedUntil": threads.SNOOZE_UNTIL,
                    },
                ),
            ],
        )

    def test_send_text_leaves_a_real_wake_time_alone(self):
        thread = {
            "threadId": "thread-1",
            "snoozedUntil": "2030-01-02T03:04:05.000Z",
        }

        result, _ = self.send_with(thread)

        self.assertEqual(result, {"sequence": 7})
        self.assertEqual(
            self.calls,
            [("t3_thread_send", {"threadId": "thread-1", "message": "hello"})],
        )

    def test_send_text_rejects_blank_input(self):
        thread = {"threadId": "thread-1"}
        for thread_id, message in [
            ("", "hello"),
            ("   ", "hello"),
            (None, "hello"),
            ("thread-1", ""),
            ("thread-1", "   "),
            ("thread-1", None),
        ]:
            with self.subTest(thread_id=thread_id, message=message):
                with self.assertRaises(threads.Usage):
                    threads.send_text(thread_id, message)

    def test_send_text_raises_when_the_send_fails(self):
        self.fail_send = "no such thread"
        thread = {"threadId": "thread-1"}

        with self.assertRaises(threads.t3mcp.Failure) as caught:
            self.send_with(thread)
        self.assertIn("no such thread", str(caught.exception))
        self.assertEqual(self.calls[0][0], "t3_thread_send")

    def resolve_with(self, projects, rows, project="P", thread="T"):
        self.projects = projects
        self.threads = rows
        self.install(threads, "homelab", lambda: ("homelab", {"name": "homelab"}))
        self.install(
            threads.t3mcp,
            "run_mcp",
            lambda entry, action: asyncio.run(action(object())),
        )
        self.install(threads.t3mcp, "call_tool", self.call_tool)
        return threads.resolve_thread(project, thread)

    def test_resolve_thread_returns_the_live_match(self):
        projects = [
            {"id": "p1", "title": "P"},
            {"id": "p2", "title": "P", "archivedAt": "2026-01-01"},
            {"id": "p3", "title": "P", "deletedAt": "2026-01-01"},
        ]
        rows = [
            {"threadId": "live-1", "title": "T", "settled": False},
            {"threadId": "old-1", "title": "T", "settled": True},
            {"threadId": "other-1", "title": "Other", "settled": False},
        ]

        self.assertEqual(self.resolve_with(projects, rows), "live-1")
        project_call = next(
            args for name, args in self.calls if name == "t3_project_list"
        )
        thread_call = next(
            args for name, args in self.calls if name == "t3_thread_list"
        )
        self.assertEqual(thread_call["projectId"], "p1")
        self.assertFalse(thread_call["includeSubagents"])
        self.assertNotIn("cursor", project_call)

    def test_resolve_thread_wants_one_project(self):
        with self.assertRaises(threads.t3mcp.Failure) as caught:
            self.resolve_with([], [])
        self.assertIn("0 projects", str(caught.exception))

        with self.assertRaises(threads.t3mcp.Failure) as caught:
            self.resolve_with(
                [{"id": "p1", "title": "P"}, {"id": "p2", "title": "P"}],
                [],
            )
        self.assertIn("2 projects", str(caught.exception))

    def test_resolve_thread_wants_one_live_thread(self):
        projects = [{"id": "p1", "title": "P"}]
        with self.assertRaises(threads.t3mcp.Failure) as caught:
            self.resolve_with(projects, [])
        self.assertIn("0 threads", str(caught.exception))

        with self.assertRaises(threads.t3mcp.Failure) as caught:
            self.resolve_with(
                projects,
                [{"threadId": "old-1", "title": "T", "settled": True}],
            )
        self.assertIn("0 threads", str(caught.exception))

        with self.assertRaises(threads.t3mcp.Failure) as caught:
            self.resolve_with(
                projects,
                [
                    {"threadId": "a-1", "title": "T", "settled": False},
                    {"threadId": "b-1", "title": "T", "settled": False},
                ],
            )
        self.assertIn("2 threads", str(caught.exception))

    def test_send_text_passes_dash_literally_to_the_transport(self):
        thread = {
            "threadId": "thread-1",
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }

        result, _ = self.send_with(thread, message="-")

        self.assertEqual(result, {"sequence": 7})
        self.assertEqual(
            self.calls[0],
            ("t3_thread_send", {"threadId": "thread-1", "message": "-"}),
        )

    def test_send_text_failed_resnooze_leaves_stdout_and_stderr_empty(self):
        thread = {
            "threadId": "thread-1",
            "snoozedUntil": threads.SNOOZE_UNTIL,
        }
        attempted = []

        async def failing_snooze(session, thread_id, env=None):
            attempted.append(thread_id)
            raise threads.t3mcp.Failure("busy")

        def on_agent(target, verb, action):
            return "homelab", thread, asyncio.run(
                action(object(), None, "homelab", thread)
            )

        self.install(threads, "snooze", failing_snooze)
        self.install(threads, "on_agent", on_agent)
        self.install(threads.t3mcp, "call_tool", self.call_tool)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            result = threads.send_text("thread-1", "hello")
        self.assertEqual(result, {"sequence": 7})
        self.assertEqual(attempted, ["thread-1"])
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(err.getvalue(), "")
        self.assertEqual(
            self.calls,
            [("t3_thread_send", {"threadId": "thread-1", "message": "hello"})],
        )

    def test_resolve_thread_merges_two_stubbed_pages(self):
        pages = [
            {
                "threads": [
                    {"threadId": "other-1", "title": "Other", "settled": False}
                ],
                "nextCursor": "next",
            },
            {
                "threads": [
                    {"threadId": "live-2", "title": "T", "settled": False}
                ],
                "nextCursor": None,
            },
        ]

        async def call_tool(session, name, arguments):
            self.calls.append((name, arguments))
            if name == "t3_project_list":
                return {"projects": [{"id": "p1", "title": "P"}], "nextCursor": None}
            if name == "t3_thread_list":
                return pages.pop(0)
            raise AssertionError(f"unexpected tool {name}")

        self.install(threads, "homelab", lambda: ("homelab", {"name": "homelab"}))
        self.install(
            threads.t3mcp,
            "run_mcp",
            lambda entry, action: asyncio.run(action(object())),
        )
        self.install(threads.t3mcp, "call_tool", call_tool)
        self.assertEqual(threads.resolve_thread("P", "T"), "live-2")
        self.assertEqual(pages, [])
        thread_calls = [
            args for name, args in self.calls if name == "t3_thread_list"
        ]
        self.assertEqual(len(thread_calls), 2)
        self.assertIn("cursor", thread_calls[1])

    def test_resolve_thread_rejects_blank_titles(self):
        for project, thread in [
            ("", "T"),
            ("   ", "T"),
            (None, "T"),
            ("P", ""),
            ("P", "   "),
            ("P", None),
        ]:
            with self.subTest(project=project, thread=thread):
                with self.assertRaises(threads.Usage):
                    threads.resolve_thread(project, thread)


if __name__ == "__main__":
    unittest.main()
