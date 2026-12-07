#!/usr/bin/env python3
"""Tests for the service's pure helpers and request routing, no network.

    python3 tooling/test-discord-service.py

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
WRAPPER = os.path.join(os.path.dirname(HERE), "bin", "discord-bot-service")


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
    path = os.path.join(HERE, "discord-bot-service.py")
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
    check("channel read is a stub", tool.handle_request(
        {"op": "read", "limit": 10, "channel": "123"}),
        {"ok": False, "error": "discord: channel 123 not configured"})
    check("read bad channel", tool.handle_request(
        {"op": "read", "limit": 10, "channel": "general"}),
        {"ok": False, "error": "discord: channel must be a channel id"})
    check("read numeric channel", tool.handle_request(
        {"op": "read", "limit": 10, "channel": 5})["ok"],
        False)

    thin_path = os.path.join(HERE, "discord.py")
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

    failures = 0
    for name, got, wanted in checks:
        ok = got == wanted
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}, wanted {wanted!r}")
        failures += not ok
    print(f"{len(checks)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
