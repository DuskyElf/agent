#!/usr/bin/env python3
"""Tests for the registry runner service, stubs only, no network.

    python3 tooling/tests/test-discord-service.py

Registry files, the runner env plus stdin contract, mention scanning and
handle_request need no secrets and open no socket: handle_request only
reaches the network through valid send/read ops, and every case below
stays short of that with stubs. The service imports the discord library
and httpx, so this script re-executes itself under the built wrapper's
interpreter when the one it started with cannot import them. Build the
wrappers first (`build`).
"""

import importlib.util
import io
import contextlib
import json
import os
import re
import sys
import tempfile

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)
WRAPPER = os.path.join(os.path.dirname(TOOLING), "bin", "discord-bot-service")


def wrapper_python():
    try:
        with open(WRAPPER, encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return None
    match = re.search(r"^exec (\S+python\S*) ", text, re.MULTILINE)
    return match.group(1) if match else None


def reexec_as_wrapper_python():
    if os.environ.get("DISCORD_SERVICE_TEST_REEXEC"):
        return
    try:
        import httpx  # noqa: F401
    except ImportError:
        python = wrapper_python()
        if python:
            os.environ["DISCORD_SERVICE_TEST_REEXEC"] = "1"
            os.execv(python, [python, os.path.abspath(__file__), *sys.argv[1:]])


def load():
    path = os.path.join(TOOLING, "discord-bot-service.py")
    spec = importlib.util.spec_from_file_location("discord_bot_service_tool", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main():
    reexec_as_wrapper_python()
    tool = load()
    checks = []

    def check(name, got, wanted):
        checks.append((name, got, wanted))

    check("no agents import", hasattr(tool, "agents"), False)
    check("no t3mcp import", hasattr(tool, "t3mcp"), False)
    check("no deliver", hasattr(tool, "deliver"), False)
    check("no resolve_heartbeat", hasattr(tool, "resolve_heartbeat"), False)
    check("no load_retry", hasattr(tool, "load_retry"), False)
    check("no save_retry", hasattr(tool, "save_retry"), False)
    check("no backoff", hasattr(tool, "backoff"), False)
    check("no forward_text", hasattr(tool, "forward_text"), False)
    check("no load_manager", hasattr(tool, "load_manager"), False)
    check("command timeout is 120", tool.COMMAND_TIMEOUT, 120)

    from types import SimpleNamespace as _NS

    _orig_state = os.environ.get("DISCORD_STATE")
    _orig_run = tool.subprocess.run
    try:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DISCORD_STATE"] = tmp
            check("empty registry", tool.load_registry(),
                  {"channels": {}, "mentions": {}})
            tool.save_registry({"channels": {"123": "echo hi"},
                                "mentions": {"helper": "echo mention"}})
            check("registry roundtrip", tool.load_registry(),
                  {"channels": {"123": "echo hi"},
                   "mentions": {"helper": "echo mention"}})
            with open(os.path.join(tmp, "commands.json"), "w", encoding="utf-8") as handle:
                handle.write("not json")
            check("corrupt registry loads empty", tool.load_registry(),
                  {"channels": {}, "mentions": {}})
            with open(os.path.join(tmp, "commands.json"), "w", encoding="utf-8") as handle:
                json.dump({"channels": {"abc": "x", "124": "", "125": 7},
                           "mentions": {"": "y", "bad name": "z", "ok": 7}}, handle)
            check("bad registry entries skipped", tool.load_registry(),
                  {"channels": {}, "mentions": {}})
            with open(os.path.join(tmp, "commands.json"), "w", encoding="utf-8") as handle:
                handle.write("[1,2]")
            check("non-dict registry loads empty", tool.load_registry(),
                  {"channels": {}, "mentions": {}})

            check("mention plain", tool.mention_names("@helper hi", {"helper": "c"}),
                  ["helper"])
            check("mention trailing comma",
                  tool.mention_names("hey @helper, done", {"helper": "c"}), ["helper"])
            check("mention trailing bang",
                  tool.mention_names("@helper! hi", {"helper": "c"}), ["helper"])
            check("mention trailing period",
                  tool.mention_names("hey @helper. done", {"helper": "c"}), ["helper"])
            check("mention dedupes",
                  tool.mention_names("@helper @helper! @helper,", {"helper": "c"}),
                  ["helper"])
            check("mention unknown silent",
                  tool.mention_names("@ghost hi", {"helper": "c"}), [])
            check("mention bare at silent",
                  tool.mention_names("@ hi", {"helper": "c"}), [])
            check("mention needs at",
                  tool.mention_names("helper hi", {"helper": "c"}), [])
            check("mention two names order",
                  tool.mention_names("@two @one", {"one": "a", "two": "b"}),
                  ["two", "one"])
            check("mention colon strips",
                  tool.mention_names("@helper: hi", {"helper": "c"}), ["helper"])
            check("mention semicolon strips",
                  tool.mention_names("@helper; hi", {"helper": "c"}), ["helper"])

            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": {"helper": "echo mention"}})
            calls = []

            def _fake_run(cmd, input=None, env=None, timeout=None,
                          stdout=None, stderr=None):
                calls.append({"cmd": cmd, "input": input,
                              "env": dict(env or {}), "timeout": timeout})
                return _NS(returncode=0)

            tool.subprocess.run = _fake_run
            last_path = os.path.join(tmp, "last_id")
            watcher = tool.Watcher(111, "123", None, last_path)
            msg = _NS(id="7", content="hello", attachments=[],
                      reference=None, author=_NS(id=111, bot=False),
                      webhook_id=None)
            calls.clear()
            fired = watcher.handle_user(msg)
            check("user message runs channel", fired, ["channel:123"])
            check("channel cmd", calls[0]["cmd"], ["sh", "-c", "echo chan"])
            check("channel stdin", calls[0]["input"], b"hello")
            check("channel env", (calls[0]["env"].get("DISCORD_CHANNEL"),
                                  calls[0]["env"].get("DISCORD_MSG_ID"),
                                  calls[0]["env"].get("DISCORD_AUTHOR"),
                                  calls[0]["env"].get("DISCORD_REPLY_TO"),
                                  calls[0]["env"].get("DISCORD_MENTION")),
                  ("123", "7", "111", "none", ""))
            check("channel timeout", calls[0]["timeout"], 120)
            check("channel advances baseline", tool.load_baseline(last_path),
                  ("123", "7"))

            ref_msg = _NS(id="8", content="hi", attachments=[],
                          reference=_NS(message_id="99"),
                          author=_NS(id=111, bot=False), webhook_id=None)
            calls.clear()
            watcher.handle_user(ref_msg)
            check("reply_to passes through",
                  calls[0]["env"].get("DISCORD_REPLY_TO"), "99")

            for label, bad in [
                ("webhook", _NS(id="9", content="hello", attachments=[],
                                reference=None, author=_NS(id=111, bot=False),
                                webhook_id="w1")),
                ("bot", _NS(id="10", content="hello", attachments=[],
                            reference=None, author=_NS(id=111, bot=True),
                            webhook_id=None)),
                ("non-user", _NS(id="11", content="hello", attachments=[],
                                 reference=None, author=_NS(id=999, bot=False),
                                 webhook_id=None)),
            ]:
                calls.clear()
                watcher.handle_user(bad)
                check(f"{label} never triggers", list(calls), [])

            tool.save_registry({"channels": {}, "mentions": {}})
            calls.clear()
            check("unknown channel silent",
                  watcher.handle_group(_NS(id="12", content="hello", attachments=[],
                                           reference=None,
                                           author=_NS(id=111, bot=False),
                                           webhook_id=None), "999"), [])
            check("unknown channel runs nothing", list(calls), [])

            tool.save_registry({"channels": {}, "mentions": {"helper": "echo m"}})
            calls.clear()
            fired = watcher.handle_group(_NS(id="13", content="@helper hi @helper!",
                                             attachments=[], reference=None,
                                             author=_NS(id=111, bot=False),
                                             webhook_id=None), "999")
            check("mention dedupes to one run", fired, ["mention:helper"])
            check("mention runs once", len(calls), 1)
            check("mention env", calls[0]["env"].get("DISCORD_MENTION"), "helper")
            check("mention stdin", calls[0]["input"], b"@helper hi @helper!")
            check("mention channel env", calls[0]["env"].get("DISCORD_CHANNEL"),
                  "999")

            tool.save_registry({"channels": {},
                                "mentions": {"one": "echo one", "two": "echo two"}})
            dm_watcher = tool.Watcher(111, "123", None,
                                      os.path.join(tmp, "last_dm"))
            calls.clear()
            dm_fired = dm_watcher.handle_user(_NS(id="14", content="@one hi",
                                                  attachments=[], reference=None,
                                                  author=_NS(id=111, bot=False),
                                                  webhook_id=None))
            group_fired = watcher.handle_group(_NS(id="15", content="@two hi",
                                                    attachments=[], reference=None,
                                                    author=_NS(id=111, bot=False),
                                                    webhook_id=None), "456")
            check("mention fires in DM", dm_fired, ["mention:one"])
            check("mention fires in any channel", group_fired, ["mention:two"])

            tool.save_registry({"channels": {"123": "echo fail"},
                                "mentions": {"helper": "echo m"}})

            def _fail_run(cmd, input=None, env=None, timeout=None,
                          stdout=None, stderr=None):
                calls.append({"cmd": cmd, "env": dict(env or {})})
                return _NS(returncode=1)

            tool.subprocess.run = _fail_run
            fail_path = os.path.join(tmp, "last_fail")
            fail_watcher = tool.Watcher(111, "123", None, fail_path)
            calls.clear()
            buf = io.StringIO()
            with contextlib.redirect_stderr(buf):
                fired = fail_watcher.handle_user(
                    _NS(id="20", content="@helper hi", attachments=[],
                        reference=None, author=_NS(id=111, bot=False),
                        webhook_id=None))
            logged = buf.getvalue()
            check("failing run logs one line",
                  ("command failed" in logged and len(logged.strip().splitlines()) >= 1),
                  True)
            check("failing run still tries mention", len(calls), 2)
            check("failing run advances baseline",
                  tool.load_baseline(fail_path), ("123", "20"))

            def _boom(cmd, input=None, env=None, timeout=None,
                      stdout=None, stderr=None):
                raise TimeoutError("timed out")

            tool.subprocess.run = _boom
            boom_path = os.path.join(tmp, "last_boom")
            boom_watcher = tool.Watcher(111, "123", None, boom_path)
            buf = io.StringIO()
            with contextlib.redirect_stderr(buf):
                boom_watcher.handle_user(_NS(id="21", content="hi", attachments=[],
                                             reference=None,
                                             author=_NS(id=111, bot=False),
                                             webhook_id=None))
            check("timeout logs one line",
                  "command failed" in buf.getvalue(), True)
            check("timeout advances baseline",
                  tool.load_baseline(boom_path), ("123", "21"))
            tool.subprocess.run = _fake_run

            check("register channel ok",
                  tool.handle_request({"op": "registry.register_channel",
                                       "channel": "123", "command": "echo hi"}),
                  {"ok": True})
            check("register channel visible",
                  tool.handle_request({"op": "registry.list"}),
                  {"ok": True, "channels": {"123": "echo hi"},
                   "mentions": {"helper": "echo m"}})
            check("register channel blank",
                  tool.handle_request({"op": "registry.register_channel",
                                       "channel": "  ", "command": "echo hi"}),
                  {"ok": False, "error": "discord: channel needs an id"})
            check("register channel non-digit",
                  tool.handle_request({"op": "registry.register_channel",
                                       "channel": "abc", "command": "echo hi"}),
                  {"ok": False, "error": "discord: channel must be a channel id"})
            check("register channel blank command",
                  tool.handle_request({"op": "registry.register_channel",
                                       "channel": "123", "command": "  "}),
                  {"ok": False, "error": "discord: command needs a command"})
            check("unregister channel ok",
                  tool.handle_request({"op": "registry.unregister_channel",
                                       "channel": "123"}),
                  {"ok": True})
            check("unregister channel blank",
                  tool.handle_request({"op": "registry.unregister_channel",
                                       "channel": ""}),
                  {"ok": False, "error": "discord: channel needs an id"})
            check("register mention ok",
                  tool.handle_request({"op": "registry.register_mention",
                                       "name": "helper", "command": "echo m"}),
                  {"ok": True})
            check("register mention blank name",
                  tool.handle_request({"op": "registry.register_mention",
                                       "name": "  ", "command": "echo m"}),
                  {"ok": False, "error": "discord: name needs a name"})
            check("register mention multi-word",
                  tool.handle_request({"op": "registry.register_mention",
                                       "name": "bad name", "command": "echo m"}),
                  {"ok": False, "error": "discord: name must be a single word"})
            check("register mention blank command",
                  tool.handle_request({"op": "registry.register_mention",
                                       "name": "helper", "command": ""}),
                  {"ok": False, "error": "discord: command needs a command"})
            check("unregister mention ok",
                  tool.handle_request({"op": "registry.unregister_mention",
                                       "name": "helper"}),
                  {"ok": True})
            check("unregister mention blank",
                  tool.handle_request({"op": "registry.unregister_mention",
                                       "name": " "}),
                  {"ok": False, "error": "discord: name needs a name"})
            check("non-object request", tool.handle_request([1])["error"],
                  "discord: the request was not an object")
            check("unknown op", tool.handle_request({"op": "watch"})["error"],
                  "discord: unknown op 'watch'")
    finally:
        tool.subprocess.run = _orig_run
        if _orig_state is None:
            os.environ.pop("DISCORD_STATE", None)
        else:
            os.environ["DISCORD_STATE"] = _orig_state

    check("send over limit", tool.handle_request(
        {"op": "send", "text": "x" * 2001, "files": []}),
        {"ok": False, "error": "discord: message is 2001 characters, Discord takes 2000"})
    check("send needs text or file", tool.handle_request(
        {"op": "send", "text": "  ", "files": []}),
        {"ok": False, "error": "discord: send needs a message or a file"})
    check("bad channel id", tool.handle_request(
        {"op": "send", "text": "hi", "files": [], "channel": "general"}),
        {"ok": False, "error": "discord: channel must be a channel id"})
    check("read bad channel", tool.handle_request(
        {"op": "read", "limit": 10, "channel": "general"}),
        {"ok": False, "error": "discord: channel must be a channel id"})
    check("read limit word", tool.handle_request({"op": "read", "limit": "soon"})["error"],
          "discord: limit must be a whole number")

    _orig_read_keys = tool.read_keys
    _orig_fetch = tool.fetch_messages
    _orig_attachments = tool.attachments_dir
    _orig_local = tool.local_image_paths
    _orig_open_dm = tool.open_dm_channel
    _orig_post = tool.post_message
    try:
        item = {"id": "5", "author": {"username": "dusky"},
                "timestamp": "2026-12-07T00:00:00+00:00",
                "content": "hello", "attachments": []}
        seen = {}

        def _fake_fetch(token, channel, limit, before=None, after=None):
            seen["channel"] = channel
            seen["limit"] = limit
            seen["before"] = before
            assert token == "tok"
            return [item]

        tool.read_keys = lambda: ("tok", "111")
        tool.fetch_messages = _fake_fetch
        tool.attachments_dir = lambda: "/tmp/attach"
        tool.local_image_paths = lambda token, entry, directory, warn: []
        tool.open_dm_channel = lambda token, user: "999"
        reply = tool.handle_request({"op": "read", "limit": 10})
        check("DM read uses cached channel", seen.get("channel"), "999")
        check("DM read formats", reply,
              {"ok": True, "lines": [tool.format_message(item)], "warnings": []})
        reply = tool.handle_request({"op": "read", "limit": 10, "channel": "123"})
        check("channel read uses given id", seen.get("channel"), "123")

        tool.read_keys = lambda: ("tok", "111")
        tool.open_dm_channel = lambda token, user: "999"
        tool.post_message = lambda token, channel, text, reply_to, uploads: (
            seen.update({"send_channel": channel, "send_text": text}) or "m9")
        reply = tool.handle_request({"op": "send", "text": "hi", "files": []})
        check("DM send posts to cached DM", reply, {"ok": True, "id": "m9"})
        check("DM send channel", seen.get("send_channel"), "999")
        check("DM send text", seen.get("send_text"), "hi")
    finally:
        tool.read_keys = _orig_read_keys
        tool.fetch_messages = _orig_fetch
        tool.attachments_dir = _orig_attachments
        tool.local_image_paths = _orig_local
        tool.open_dm_channel = _orig_open_dm
        tool.post_message = _orig_post

    thin_path = os.path.join(TOOLING, "discord.py")
    thin_spec = importlib.util.spec_from_file_location("discord_thin_tool", thin_path)
    thin = importlib.util.module_from_spec(thin_spec)
    thin_spec.loader.exec_module(thin)
    check("state dir agrees", thin.state_dir(), tool.state_dir())
    check("socket path agrees", thin.ipc_path(), tool.ipc_path())
    check("one line agrees", thin.one_line(" a\n b "), tool.one_line(" a\n b "))
    for text, paths in [("", []), ("hi", []), ("x" * 2001, []), ("", ["a"] * 11)]:
        check(f"send check agrees on {text[:4]!r}/{len(paths)} files",
              thin.send_problem(text, paths), tool.send_problem(text, paths))

    with tempfile.TemporaryDirectory() as tmp:
        os.environ["DISCORD_STATE"] = tmp
        try:
            tool.save_routes({"channels": {"123": {"bots": ["helper"], "kind": "bot"}},
                              "bots": {"helper": {"display_name": "Helper",
                                                 "project": "proj", "title": "desk",
                                                 "idle_seconds": 600}}})
            check("routes roundtrip",
                  tool.load_routes()["channels"], {"123": {"bots": ["helper"],
                                                              "kind": "bot"}})
            check("unknown channel not configured",
                  tool.route_send("999", None, "hi", []),
                  {"ok": False, "error": "discord: channel 999 not configured"})
        finally:
            if _orig_state is None:
                os.environ.pop("DISCORD_STATE", None)
            else:
                os.environ["DISCORD_STATE"] = _orig_state

    failures = 0
    for name, got, wanted in checks:
        ok = got == wanted
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}, wanted {wanted!r}")
        failures += not ok
    print(f"{len(checks)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
