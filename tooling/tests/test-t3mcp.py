#!/usr/bin/env python3
"""Tests for t3mcp.py that need no T3 server and no network.

    python3 tooling/tests/test-t3mcp.py

Pins the one config entry this client reads, the thread session T3's own
environment provides, how a label resolves through homelab's links, the
servers view, and that a tool which takes no environment id never receives
one. Every test points config_path at a temporary file, so
the real ~/.pi/user/t3mcp/config.json is never read.

t3mcp needs httpx and mcp, so this re-executes itself under the built
wrapper's interpreter when the one it started with cannot. Build the wrapper
first (`build`); without it the script stops with an import error.
"""

import argparse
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

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)
WRAPPER = os.path.join(os.path.dirname(TOOLING), "bin", "t3mcp")


def wrapper_python():
    """The interpreter the built wrapper runs, which has httpx and mcp."""
    try:
        with open(WRAPPER, encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return None
    match = re.search(r"^exec (\S+python\S*) ", text, re.MULTILINE)
    return match.group(1) if match else None


def reexec_as_wrapper_python():
    """Re-run under the wrapper's interpreter when httpx is missing."""
    if os.environ.get("T3MCP_TEST_REEXEC"):
        return
    try:
        import httpx  # noqa: F401

        return
    except ImportError:
        pass
    python = wrapper_python()
    if python:
        os.environ["T3MCP_TEST_REEXEC"] = "1"
        os.execv(python, [python, os.path.abspath(__file__), *sys.argv[1:]])
    sys.exit("build the wrapper first: tooling/build/build")


reexec_as_wrapper_python()
import httpx  # noqa: E402,F401  (the wrapper's interpreter provides it)
import t3mcp  # noqa: E402
from mcp.types import CallToolResult, TextContent  # noqa: E402

HOME_ENTRY = {
    "name": "homelab",
    "url": "http://homelab:3773",
    "token": "test-token",
    "token_source": "config",
}


def load_threads():
    """threads.py, imported next to t3mcp so its route helpers can be tested."""
    spec = importlib.util.spec_from_file_location(
        "threads_tool", os.path.join(TOOLING, "threads.py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


threads = load_threads()


class Installs(unittest.TestCase):
    """The one stub installer every test class here inherits."""

    def install(self, owner, name, value):
        original = getattr(owner, name)
        setattr(owner, name, value)
        self.addCleanup(setattr, owner, name, original)


class ConfigFile(Installs):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = pathlib.Path(self.directory.name).resolve() / "config.json"
        self.install(t3mcp, "config_path", lambda: self.path)

    def write(self, payload):
        self.path.write_text(json.dumps(payload))

    def test_the_flat_shape_is_what_the_file_holds(self):
        self.write({"url": "http://elsewhere:3773", "token": "flat-token"})

        self.assertEqual(
            t3mcp.home_entry(),
            {
                "name": "homelab",
                "url": "http://elsewhere:3773",
                "token": "flat-token",
                "token_source": "config",
            },
        )

    def test_a_missing_url_falls_back_to_localhost(self):
        self.write({"token": "flat-token"})

        self.assertEqual(t3mcp.home_entry()["url"], t3mcp.DEFAULT_URL)

    def test_the_older_servers_shape_still_reads_its_homelab_entry(self):
        self.write(
            {
                "default": "homelab",
                "servers": {
                    "homelab": {
                        "url": "http://old:3773",
                        "token": "old-token",
                        "access": "full-access",
                        "expiresAt": "2026-12-06T00:00:00Z",
                    }
                },
            }
        )

        self.assertEqual(
            t3mcp.home_entry(),
            {
                "name": "homelab",
                "url": "http://old:3773",
                "token": "old-token",
                "token_source": "config",
            },
        )

    def test_a_missing_file_names_the_path_and_the_url(self):
        with self.assertRaises(t3mcp.Failure) as caught:
            t3mcp.home_entry()

        message = str(caught.exception)
        self.assertIn(str(self.path), message)
        self.assertIn(t3mcp.DEFAULT_URL, message)
        self.assertIn("MCP bearer token", message)

    def test_a_file_without_a_token_is_refused(self):
        self.write({"url": "http://elsewhere:3773"})

        with self.assertRaises(t3mcp.Failure) as caught:
            t3mcp.home_entry()

        message = str(caught.exception)
        self.assertIn(str(self.path), message)
        self.assertIn("http://elsewhere:3773", message)

    def test_a_file_that_is_not_an_object_is_refused(self):
        self.write(["homelab"])

        with self.assertRaises(t3mcp.Failure) as caught:
            t3mcp.home_entry()

        self.assertIn(str(self.path), str(caught.exception))

    def test_a_homelab_entry_that_is_not_an_object_is_refused(self):
        self.write({"servers": {"homelab": 5}})

        with self.assertRaises(t3mcp.Failure) as caught:
            t3mcp.home_entry()

        message = str(caught.exception)
        self.assertIn(str(self.path), message)
        self.assertIn("homelab entry", message)

    def test_a_url_that_is_not_text_is_refused(self):
        self.write({"url": 5, "token": "flat-token"})

        with self.assertRaises(t3mcp.Failure) as caught:
            t3mcp.home_entry()

        message = str(caught.exception)
        self.assertIn(str(self.path), message)
        self.assertNotIn(t3mcp.DEFAULT_URL, message)

    def test_a_token_that_is_not_text_is_refused(self):
        self.write({"url": "http://elsewhere:3773", "token": 5})

        with self.assertRaises(t3mcp.Failure) as caught:
            t3mcp.home_entry()

        message = str(caught.exception)
        self.assertIn(str(self.path), message)
        self.assertIn("MCP bearer token", message)

    def test_broken_json_names_the_path(self):
        self.path.write_text("{not json")

        with self.assertRaises(t3mcp.Failure) as caught:
            t3mcp.home_entry()

        self.assertIn(str(self.path), str(caught.exception))


class ThreadEnvironment(unittest.TestCase):
    """The thread session comes only from T3's own variables."""

    KEYS = ("T3_MCP_URL", "T3_MCP_BEARER_TOKEN", "T3CODE_THREAD_ID")

    def setUp(self):
        saved = {key: os.environ.get(key) for key in self.KEYS}

        def restore():
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value

        self.addCleanup(restore)
        for key in self.KEYS:
            os.environ.pop(key, None)

    def test_no_variables_is_no_session(self):
        self.assertIsNone(t3mcp.thread_entry())
        self.assertIsNone(t3mcp.thread_id())

    def test_the_url_loses_the_endpoint_run_mcp_appends(self):
        os.environ["T3_MCP_URL"] = "http://127.0.0.1:3773/mcp"
        os.environ["T3_MCP_BEARER_TOKEN"] = "thread-token"
        os.environ["T3CODE_THREAD_ID"] = "mcp:launch:abc"

        self.assertEqual(
            t3mcp.thread_entry(),
            {
                "name": "thread",
                "url": "http://127.0.0.1:3773",
                "token": "thread-token",
                "token_source": "thread",
            },
        )
        self.assertEqual(t3mcp.thread_id(), "mcp:launch:abc")

    def test_a_url_without_the_suffix_passes_through(self):
        os.environ["T3_MCP_URL"] = "http://127.0.0.1:3773"
        os.environ["T3_MCP_BEARER_TOKEN"] = "thread-token"

        self.assertEqual(t3mcp.thread_entry()["url"], "http://127.0.0.1:3773")

    def test_a_missing_token_is_no_session(self):
        os.environ["T3_MCP_URL"] = "http://127.0.0.1:3773/mcp"

        self.assertIsNone(t3mcp.thread_entry())

    def test_a_missing_url_is_no_session(self):
        os.environ["T3_MCP_BEARER_TOKEN"] = "thread-token"

        self.assertIsNone(t3mcp.thread_entry())

    def test_an_empty_value_counts_as_missing(self):
        os.environ["T3_MCP_URL"] = ""
        os.environ["T3_MCP_BEARER_TOKEN"] = "thread-token"
        os.environ["T3CODE_THREAD_ID"] = ""

        self.assertIsNone(t3mcp.thread_entry())
        self.assertIsNone(t3mcp.thread_id())


class ExpiredMessage(Installs):
    def test_the_config_token_points_at_the_config_file(self):
        message = t3mcp.expired_message(dict(HOME_ENTRY))

        self.assertIn("may have expired", message)
        self.assertIn(str(t3mcp.config_path()), message)

    def test_a_linked_label_keeps_the_config_wording(self):
        # resolve() renames homelab's entry for a link and keeps its token.
        entry = dict(HOME_ENTRY, name="asus")

        message = t3mcp.expired_message(entry)

        self.assertIn("may have expired", message)
        self.assertIn(str(t3mcp.config_path()), message)

    def test_the_thread_token_names_a_fresh_run_instead(self):
        entry = {
            "name": "thread",
            "url": "http://127.0.0.1:3773",
            "token": "thread-token",
            "token_source": "thread",
        }

        message = t3mcp.expired_message(entry)

        self.assertIn("thread's own MCP token was refused", message)
        self.assertIn("new run gets a fresh one", message)
        self.assertNotIn(str(t3mcp.config_path()), message)


class Resolve(Installs):
    def setUp(self):
        self.install(t3mcp, "home_entry", lambda: dict(HOME_ENTRY))

    def stub_links(self, links):
        def one(entry, tool, **arguments):
            self.assertEqual(tool, "t3_environment_links")
            return {"environmentId": "env-homelab", "links": links}

        self.install(t3mcp, "one", one)

    def test_homelab_opens_its_own_session(self):
        self.assertEqual(t3mcp.resolve(None), ("homelab", HOME_ENTRY, None))
        self.assertEqual(t3mcp.resolve("homelab"), ("homelab", HOME_ENTRY, None))

    def test_a_linked_label_rides_homelabs_session(self):
        self.stub_links(
            [
                {
                    "label": "asus",
                    "status": "reachable",
                    "access": "full-access",
                    "environmentId": "env-asus",
                }
            ]
        )

        name, entry, env = t3mcp.resolve("asus")

        self.assertEqual(name, "asus")
        self.assertEqual(entry, dict(HOME_ENTRY, name="asus"))
        self.assertEqual(env, "env-asus")

    def test_an_unlisted_label_raises_not_linked(self):
        self.stub_links([])

        with self.assertRaises(t3mcp.Failure) as caught:
            t3mcp.resolve("asus")

        message = str(caught.exception)
        self.assertIn("asus is not linked to homelab", message)
        self.assertIn(t3mcp.LINK_HELP, message)


def call(command, arguments):
    """One command run with its stdout and stderr captured."""
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        status = command(arguments)
    return status, out.getvalue(), err.getvalue()


class Servers(Installs):
    def setUp(self):
        self.install(t3mcp, "home_entry", lambda: dict(HOME_ENTRY))

    def payload(self, payload):
        def one(entry, tool, **arguments):
            self.assertEqual(tool, "t3_environment_links")
            return payload

        self.install(t3mcp, "one", one)

    def test_homelab_comes_first_then_each_link(self):
        self.payload(
            {
                "environmentId": "env-homelab",
                "links": [
                    {
                        "label": "asus",
                        "status": "reachable",
                        "access": "full-access",
                        "environmentId": "env-asus",
                    },
                    {
                        "label": "vps",
                        "status": "unreachable",
                        "access": "read-only",
                        "environmentId": "env-vps",
                        "lastError": "timed out",
                    },
                ],
            }
        )

        status, out, err = call(t3mcp.command_servers, None)

        self.assertEqual(status, 0)
        self.assertEqual(
            out.splitlines(),
            [
                "* homelab\tlocal\tenv-homelab",
                "  asus\treachable, full-access\tenv-asus",
                "  vps\tunreachable, read-only, last error: timed out\tenv-vps",
            ],
        )
        self.assertEqual(err, "")

    def test_no_links_says_so_on_stderr(self):
        self.payload({"environmentId": "env-homelab", "links": []})

        status, out, err = call(t3mcp.command_servers, None)

        self.assertEqual(status, 0)
        self.assertEqual(out, "* homelab\tlocal\tenv-homelab\n")
        self.assertEqual(err, "no linked environments\n")


class FakeSession:
    """A session that records each tool call and answers with an empty body."""

    def __init__(self, seen):
        self.seen = seen

    async def call_tool(self, name, arguments, read_timeout_seconds=None):
        self.seen.append((name, arguments))
        return CallToolResult(content=[TextContent(type="text", text="{}")])


class CommandCall(Installs):
    def setUp(self):
        self.seen = []
        self.install(t3mcp, "home_entry", lambda: dict(HOME_ENTRY))
        self.install(
            t3mcp,
            "run_mcp",
            lambda entry, action: asyncio.run(action(FakeSession(self.seen))),
        )
        self.install(
            t3mcp,
            "one",
            lambda entry, tool, **arguments: {
                "links": [{"label": "asus", "environmentId": "env-asus"}]
            },
        )

    def run_call(self, tool, arguments=None, server=None):
        return call(
            t3mcp.command_call,
            argparse.Namespace(tool=tool, arguments=arguments, server=server),
        )

    def test_a_linked_call_carries_the_environment_id(self):
        status, _, _ = self.run_call("t3_thread_list", "{}", "asus")

        self.assertEqual(status, 0)
        self.assertEqual(self.seen, [("t3_thread_list", {"environmentId": "env-asus"})])

    def test_a_local_call_carries_none(self):
        self.run_call("t3_thread_list", "{}")

        self.assertEqual(self.seen, [("t3_thread_list", {})])

    def test_a_tool_without_an_environment_is_sent_as_is(self):
        status, _, err = self.run_call("t3_environment_links", None, "asus")

        self.assertEqual(status, 0)
        self.assertEqual(self.seen, [("t3_environment_links", {})])
        self.assertIn("takes no environment id", err)

    def test_a_user_environment_id_wins_over_the_route(self):
        self.run_call("t3_link_issue", '{"environmentId": "env-user"}', "asus")

        self.assertEqual(
            self.seen, [("t3_link_issue", {"environmentId": "env-user"})]
        )


class NoEnvTools(Installs):

    def test_threads_never_add_an_environment_id(self):
        for tool in t3mcp.NO_ENV_TOOLS:
            self.assertEqual(threads.args_for("env-asus", tool, {}), {})
            arguments = threads.args_for("env-asus", tool, {"limit": 1})
            self.assertEqual(arguments, {"limit": 1})

    def test_threads_call_sends_none(self):
        seen = []

        async def call_tool(session, name, arguments):
            seen.append((name, arguments))
            return {}

        self.install(t3mcp, "call_tool", call_tool)
        for tool in sorted(t3mcp.NO_ENV_TOOLS):
            asyncio.run(threads.call(object(), tool, {"limit": 1}, "env-asus"))

        self.assertEqual(seen, [(tool, {"limit": 1}) for tool in sorted(t3mcp.NO_ENV_TOOLS)])

    def test_the_shared_shape(self):
        self.assertIsInstance(t3mcp.NO_ENV_TOOLS, frozenset)
        self.assertIn("t3_environment_links", t3mcp.NO_ENV_TOOLS)


class Parser(unittest.TestCase):
    def status(self, argv):
        """The status main returns, or the code argparse exits with."""
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(
            io.StringIO()
        ):
            try:
                return t3mcp.main(argv)
            except SystemExit as exit:
                return exit.code

    def test_the_pairing_verbs_are_gone(self):
        for verb in ("pair", "unpair", "default"):
            self.assertEqual(self.status([verb, "homelab"]), 2)

    def test_help_lists_servers_tools_and_call(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as caught:
                t3mcp.main(["--help"])

        self.assertEqual(caught.exception.code, 0)
        text = out.getvalue()
        for verb in ("servers", "tools", "call"):
            self.assertIn(verb, text)
        self.assertNotIn("unpair", text)
        self.assertIn("nothing to pair", text)

    def test_an_unknown_verb_exits_2(self):
        self.assertEqual(self.status(["teleport"]), 2)


if __name__ == "__main__":
    unittest.main()
