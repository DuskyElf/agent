#!/usr/bin/env python3
"""Tests for the service's pure helpers and request routing, no network.

    python3 tooling/tests/test-discord-service.py

backoff, the retry/baseline files, forward_text and handle_request need
no secrets and open no socket: handle_request only reaches the network
through valid send/read ops, and every case below stays short of that.
The service imports the discord library, httpx and t3mcp, so this script
re-executes itself under the built wrapper's interpreter when the one it
started with cannot import them. Build the wrappers first (`build`).
"""

import importlib.util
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

    check("backoff starts at 30", tool.backoff(0), 30)
    check("backoff doubles", tool.backoff(1), 60)
    check("backoff caps at 600", tool.backoff(20), 600)
    check("forward text", tool.forward_text("9", "none", "hi"),
          "[message from discord][9][replied_to:none]: hi")

    with tempfile.TemporaryDirectory() as tmp:
        retry = os.path.join(tmp, "retry.json")
        check("empty spool", tool.load_retry(retry), [])
        pending = [{"id": "9", "replied_to": "none", "text": "hi",
                    "attempts": 2, "next_try": 7.0}]
        tool.save_retry(retry, pending)
        check("spool roundtrip", tool.load_retry(retry), pending)
        with open(retry, "w", encoding="utf-8") as handle:
            handle.write("not json")
        check("corrupt spool loads empty", tool.load_retry(retry), [])
        with open(retry, "w", encoding="utf-8") as handle:
            json.dump([{"noid": True}, {"id": "8", "attempts": "soon"}], handle)
        check("bad spool entries are skipped", tool.load_retry(retry), [])

        last = os.path.join(tmp, "last_id")
        check("no baseline", tool.load_baseline(last), (None, None))
        tool.save_baseline(last, "chan", "123")
        check("baseline roundtrip", tool.load_baseline(last), ("chan", "123"))
        tool.save_baseline(last, "chan", "*")
        check("empty-DM baseline", tool.load_baseline(last), ("chan", "*"))
        with open(last, "w", encoding="utf-8") as handle:
            handle.write("garbage\n")
        check("corrupt baseline re-baselines", tool.load_baseline(last), (None, None))

    check("non-object request", tool.handle_request([1])["error"],
          "discord: the request was not an object")
    check("unknown op", tool.handle_request({"op": "watch"})["error"],
          "discord: unknown op 'watch'")
    check("read limit word", tool.handle_request({"op": "read", "limit": "soon"})["error"],
          "discord: limit must be a whole number")
    check("read limit zero", tool.handle_request({"op": "read", "limit": 0})["error"],
          "discord: limit must be 1 or more")
    check("send malformed", tool.handle_request({"op": "send", "text": 1, "files": []})["ok"],
          False)
    check("send over limit", tool.handle_request(
        {"op": "send", "text": "x" * 2001, "files": []}),
        {"ok": False, "error": "discord: message is 2001 characters, Discord takes 2000"})
    check("send needs text or file", tool.handle_request(
        {"op": "send", "text": "  ", "files": []}),
        {"ok": False, "error": "discord: send needs a message or a file"})
    check("bad channel id", tool.handle_request(
        {"op": "send", "text": "hi", "files": [], "channel": "general"}),
        {"ok": False, "error": "discord: channel must be a channel id"})
    check("numeric channel type", tool.handle_request(
        {"op": "send", "text": "hi", "files": [], "channel": 123})["ok"],
        False)
    check("numeric bot type", tool.handle_request(
        {"op": "send", "text": "hi", "files": [],
         "channel": "123", "bot": 7})["ok"],
        False)
    check("bot without channel", tool.handle_request(
        {"op": "send", "text": "hi", "files": [], "bot": "helper"}),
        {"ok": False, "error": "discord: --as needs --channel"})
    check("channel send is a stub", tool.handle_request(
        {"op": "send", "text": "hi", "files": [],
         "channel": "123", "bot": "helper"}),
        {"ok": False, "error": "discord: channel 123 not configured"})
    check("route_send stub", tool.route_send("123", "helper", "hi", []),
        {"ok": False, "error": "discord: channel 123 not configured"})
    check("read bad channel", tool.handle_request(
        {"op": "read", "limit": 10, "channel": "general"}),
        {"ok": False, "error": "discord: channel must be a channel id"})
    check("read numeric channel", tool.handle_request(
        {"op": "read", "limit": 10, "channel": 5})["ok"],
        False)
    _orig_read_keys = tool.read_keys
    _orig_fetch_messages = tool.fetch_messages
    _orig_attachments_dir = tool.attachments_dir
    _orig_local_paths = tool.local_image_paths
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
        reply = tool.handle_request({"op": "read", "limit": 10, "channel": "123"})
        check("channel read uses given id", seen.get("channel"), "123")
        check("channel read formats like DM", reply,
              {"ok": True, "lines": [tool.format_message(item)], "warnings": []})
        with_image = {"id": "6", "author": {"username": "dusky"},
                      "timestamp": "2026-12-07T00:01:00+00:00",
                      "content": "pic",
                      "attachments": [{"filename": "a.png"}]}

        def _fake_fetch_image(token, channel, limit, before=None, after=None):
            assert channel == "123"
            return [with_image]

        tool.fetch_messages = _fake_fetch_image
        tool.local_image_paths = lambda token, entry, directory, warn: ["/tmp/attach/6-0-a.png"]
        reply = tool.handle_request({"op": "read", "limit": 10, "channel": "123"})
        check("channel read appends image paths", reply,
              {"ok": True,
               "lines": [tool.format_message(with_image), "  image: /tmp/attach/6-0-a.png"],
               "warnings": []})
    finally:
        tool.read_keys = _orig_read_keys
        tool.fetch_messages = _orig_fetch_messages
        tool.attachments_dir = _orig_attachments_dir
        tool.local_image_paths = _orig_local_paths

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
    for channel, bot in [(None, None), ("123", None), ("123", "helper"),
                          ("general", None), ("", None), ("123", "  "), (None, "helper")]:
        check(f"channel check agrees on {channel!r}/{bot!r}",
              thin.send_problem("hi", [], channel, bot),
              tool.send_problem("hi", [], channel, bot))

    warn = []
    item = {"id": "9", "attachments": [{"filename": "a.png"}]}
    with tempfile.TemporaryDirectory() as tmp:
        check("missing url warns, no network", tool.local_image_paths("tok", item, tmp, warn), [])
    check("missing url warning", warn,
          ["discord: cannot save image for message 9: missing url"])

    from types import SimpleNamespace as _NS
    _orig_send = tool.agents.send_text
    _orig_resolve = tool.agents.resolve_thread
    _orig_httpx_client = tool.httpx.Client
    _orig_state = os.environ.get("DISCORD_STATE")
    _calls = []

    def _fake_resolve(project, title):
        _calls.append(("resolve", project, title))
        return f"thread:{project}/{title}"

    def _fake_send(thread_id, message):
        _calls.append(("send", thread_id, message))
        return {"ok": True}

    tool.agents.resolve_thread = _fake_resolve
    tool.agents.send_text = _fake_send
    try:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DISCORD_STATE"] = tmp
            _calls.clear()
            tool.deliver("9", "none", "hi")
            check("DM default resolves heartbeat",
                  [c for c in _calls if c[0] == "resolve"],
                  [("resolve", "homelab agent", "heartbeat")])
            check("DM default sends forward text",
                  [c for c in _calls if c[0] == "send"],
                  [("send", "thread:homelab agent/heartbeat",
                    "[message from discord][9][replied_to:none]: hi")])
            with open(os.path.join(tmp, "manager.json"), "w", encoding="utf-8") as handle:
                json.dump({"project": "proj", "title": "desk"}, handle)
            _calls.clear()
            tool.deliver("9", "none", "hi")
            check("DM manager override",
                  [c for c in _calls if c[0] == "resolve"],
                  [("resolve", "proj", "desk")])
            with open(os.path.join(tmp, "manager.json"), "w", encoding="utf-8") as handle:
                handle.write("not json")
            check("corrupt manager falls back", tool.load_manager(),
                  {"project": "homelab agent", "title": "heartbeat"})
            if os.path.exists(os.path.join(tmp, "manager.json")):
                os.remove(os.path.join(tmp, "manager.json"))
            with open(os.path.join(tmp, "routes.json"), "w", encoding="utf-8") as handle:
                handle.write("not json")
            check("corrupt routes load empty", tool.load_routes(),
                  {"channels": {}, "bots": {}})
            check("unknown channel not configured",
                  tool.route_send("999", None, "hi", []),
                  {"ok": False, "error": "discord: channel 999 not configured"})
            tool.save_routes({"channels": {"123": {"bots": ["helper"], "kind": "bot"}},
                              "bots": {"helper": {"display_name": "Helper",
                                                 "project": "proj", "title": "desk",
                                                 "idle_seconds": 600}}})
            check("routes roundtrip channels",
                  tool.load_routes()["channels"], {"123": {"bots": ["helper"],
                                                              "kind": "bot"}})
            check("routes default idle",
                  tool.load_routes()["bots"]["helper"]["idle_seconds"], 600)
            with open(os.path.join(tmp, "routes.json"), "w", encoding="utf-8") as handle:
                json.dump({"channels": {"124": ["helper"]},
                           "bots": {"helper": {"display_name": "Helper",
                                                "project": "proj", "title": "desk",
                                                "idle_seconds": 600}}}, handle)
            check("old bare-list loads as bot",
                  tool.load_routes()["channels"].get("124"),
                  {"bots": ["helper"], "kind": "bot"})
            tool.save_routes({"channels": {"125": {"bots": [], "kind": "group"}},
                              "bots": {"helper": {"display_name": "Helper",
                                                 "project": "proj", "title": "desk",
                                                 "idle_seconds": 600}}})
            check("group empty loads",
                  tool.load_routes()["channels"].get("125"),
                  {"bots": [], "kind": "group"})
            check("channel_bots reads new shape",
                  tool.channel_bots(tool.load_routes(), "125"), [])
            tool.save_routes({"channels": {"123": {"bots": ["helper"], "kind": "bot"}},
                              "bots": {"helper": {"display_name": "Helper",
                                                 "project": "proj", "title": "desk",
                                                 "idle_seconds": 600}}})
            os.environ["DISCORD_WEBHOOK_HELPER"] = "https://example.invalid/hook"
            seen = {}

            class _Resp:
                status_code = 200

                def json(self):
                    return {"id": "m1"}

            class _FakeClient:
                def __init__(self, *args, **kwargs):
                    pass

                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return False

                def post(self, url, json=None):
                    seen["url"] = url
                    seen["payload"] = json
                    return _Resp()

            tool.httpx.Client = _FakeClient
            try:
                reply = tool.route_send("123", None, "hi", [])
            finally:
                tool.httpx.Client = _orig_httpx_client
            check("webhook send ok", reply, {"ok": True, "id": "m1"})
            check("webhook payload carries display name",
                  (seen.get("payload") or {}).get("username"), "Helper")
            check("webhook URL stays out of payload",
                  "example.invalid" in json.dumps(seen.get("payload") or {}), False)
            del os.environ["DISCORD_WEBHOOK_HELPER"]
            check("missing webhook names bot, hides URL",
                  tool.route_send("123", None, "hi", []),
                  {"ok": False, "error": "discord: no webhook for bot 'helper'"})
            with open(os.path.join(tmp, "webhooks.json"), "w", encoding="utf-8") as handle:
                json.dump({"helper": "https://example.invalid/file-hook"}, handle)
            tool.httpx.Client = _FakeClient
            try:
                reply = tool.route_send("123", None, "hi", [])
            finally:
                tool.httpx.Client = _orig_httpx_client
            check("webhook file fallback ok", reply, {"ok": True, "id": "m1"})
            check("webhook file url used", seen.get("url"),
                  "https://example.invalid/file-hook")
            os.remove(os.path.join(tmp, "webhooks.json"))
            os.environ["DISCORD_WEBHOOK_HELPER"] = "https://example.invalid/hook"
            check("webhook files need the DM",
                  tool.route_send("123", None, "hi", ["a"]),
                  {"ok": False, "error": "discord: files need the DM"})
            tool.save_routes({"channels": {"456": {"bots": ["one", "two"], "kind": "group"}},
                              "bots": {"one": {"display_name": "One",
                                               "project": "proj", "title": "t1",
                                               "idle_seconds": 600},
                                       "two": {"display_name": "Two",
                                               "project": "proj", "title": "t2",
                                               "idle_seconds": 600}}})
            last_path = os.path.join(tmp, "last_id")
            retry_path = os.path.join(tmp, "retry.json")
            watcher = tool.Watcher(111, "dm1", None, last_path, retry_path)
            msg = _NS(id="7", content="hello", attachments=[],
                      reference=None, author=_NS(id=111))
            _calls.clear()
            delivered = watcher.handle_group(msg, "456")
            check("group fans out once per bot", sorted(delivered), ["one", "two"])
            check("group sends once per bot",
                  sorted(c[1] for c in _calls if c[0] == "send"),
                  ["thread:proj/t1", "thread:proj/t2"])
            stranger = _NS(id="8", content="hello", attachments=[],
                           reference=None, author=_NS(id=999))
            _calls.clear()
            check("group ignores non-user", watcher.handle_group(stranger, "456"), [])
            check("group non-user sends nothing",
                  [c for c in _calls if c[0] == "send"], [])
            bot_msg = _NS(id="8b", content="hello", attachments=[],
                          reference=None, author=_NS(id=222, bot=True),
                          webhook_id=None)
            _calls.clear()
            check("group ignores bot author", watcher.handle_group(bot_msg, "456"), [])
            check("group bot author sends nothing",
                  [c for c in _calls if c[0] == "send"], [])
            hook_msg = _NS(id="8h", content="hello", attachments=[],
                           reference=None, author=_NS(id=111), webhook_id="w1")
            _calls.clear()
            check("group ignores webhook", watcher.handle_group(hook_msg, "456"), [])
            check("group webhook sends nothing",
                  [c for c in _calls if c[0] == "send"], [])
            _calls.clear()
            before_activity = tool.load_last_activity()
            check("group unknown channel ignored", watcher.handle_group(msg, "999"), [])
            check("group unknown sends nothing",
                  [c for c in _calls if c[0] == "send"], [])
            check("group unknown records no activity",
                  tool.load_last_activity(), before_activity)
            check("group fan-out records activity", "456" in tool.load_last_activity(), True)
            tool.save_routes({"channels": {"456": {"bots": ["one", "one", "two"], "kind": "group"}},
                              "bots": {"one": {"display_name": "One",
                                               "project": "proj", "title": "t1",
                                               "idle_seconds": 600},
                                       "two": {"display_name": "Two",
                                               "project": "proj", "title": "t2",
                                               "idle_seconds": 600}}})
            _calls.clear()
            check("group dedupes bots",
                  sorted(watcher.handle_group(msg, "456")), ["one", "two"])
            check("group dedupe sends once per bot",
                  sorted(c[1] for c in _calls if c[0] == "send"),
                  ["thread:proj/t1", "thread:proj/t2"])
            tool.save_routes({"channels": {"456": {"bots": ["one", "two"], "kind": "group"}},
                              "bots": {"one": {"display_name": "One",
                                               "project": "proj", "title": "t1",
                                               "idle_seconds": 600},
                                       "two": {"display_name": "Two",
                                               "project": "proj", "title": "t2",
                                               "idle_seconds": 600}}})

            def _fail_one(thread_id, message):
                _calls.append(("send", thread_id, message))
                if thread_id == "thread:proj/t1":
                    raise RuntimeError("down")
                return {"ok": True}

            tool.agents.send_text = _fail_one
            watcher.pending = []
            if os.path.exists(retry_path):
                os.remove(retry_path)
            _calls.clear()
            one_fail = _NS(id="20", content="hello", attachments=[],
                           reference=None, author=_NS(id=111), webhook_id=None)
            check("failing bot does not block other",
                  watcher.handle_group(one_fail, "456"), ["two"])
            check("failing bot still sends good bot",
                  "thread:proj/t2" in [c[1] for c in _calls if c[0] == "send"], True)
            spooled = tool.load_retry(retry_path)
            check("failing bot spools one retry", len(spooled), 1)
            check("failing bot spool keeps thread",
                  (spooled[0].get("project"), spooled[0].get("title")), ("proj", "t1"))
            check("failing bot spool text", spooled[0].get("text"), "hello")
            tool.agents.send_text = _fake_send
            watcher.pending = []
            if os.path.exists(retry_path):
                os.remove(retry_path)
            dm_watcher = tool.Watcher(111, "dm1", "100", last_path, retry_path)
            _calls.clear()
            dm_watcher.handle_user(_NS(id="30", content="hi dm", attachments=[],
                                       reference=None))
            check("DM still resolves heartbeat",
                  [c for c in _calls if c[0] == "resolve"],
                  [("resolve", "homelab agent", "heartbeat")])
            check("DM still sends forward text",
                  [c for c in _calls if c[0] == "send"],
                  [("send", "thread:homelab agent/heartbeat",
                    "[message from discord][30][replied_to:none]: hi dm")])
            check("DM advances baseline", tool.load_baseline(last_path), ("dm1", "30"))
            tool.record_activity("456", now=1000.0)
            check("idle inside window", tool.idle_exceeded("456", now=1599.0), False)
            check("idle boundary exact", tool.idle_exceeded("456", now=1600.0), False)
            check("idle past timeout", tool.idle_exceeded("456", now=1601.0), True)
            _calls.clear()
            tool.deliver("10", "none", "again", "proj", "t1")
            first = [c[1] for c in _calls if c[0] == "send"]
            _calls.clear()
            tool.deliver("11", "none", "later", "proj", "t1")
            check("wake reuses the same thread",
                  [c[1] for c in _calls if c[0] == "send"], first)

            def _boom(thread_id, message):
                raise RuntimeError("down")

            tool.agents.send_text = _boom
            try:
                tool.deliver("12", "none", "hi")
            except tool.DiscordFailed as exc:
                err = str(exc)
            else:
                err = ""
            check("deliver maps send errors",
                  err.startswith("discord: agents send failed:"), True)
            tool.agents.send_text = _fake_send
    finally:
        tool.agents.send_text = _orig_send
        tool.agents.resolve_thread = _orig_resolve
        tool.httpx.Client = _orig_httpx_client
        if _orig_state is None:
            os.environ.pop("DISCORD_STATE", None)
        else:
            os.environ["DISCORD_STATE"] = _orig_state
        os.environ.pop("DISCORD_WEBHOOK_HELPER", None)

    failures = 0
    for name, got, wanted in checks:
        ok = got == wanted
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}, wanted {wanted!r}")
        failures += not ok
    print(f"{len(checks)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
