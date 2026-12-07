#!/usr/bin/env python3
"""Tests for the bot-cli handle client, stdlib only, no network.

    python3 tooling/tests/test-bot-cli.py

Every case injects a fake backend with channel_send and channel_read and
records calls. Covers send ok with stdout id and empty stderr, send
failure as one line exit 1, local refusals before any backend call,
read lines to stdout plus warnings to stderr, helpers with no printing,
and bad flags exiting 2. No network and no secrets.
"""

import contextlib
import importlib.util
import io
import os
import sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)


def load(name):
    path = os.path.join(TOOLING, f"{name}.py")
    spec = importlib.util.spec_from_file_location(f"{name}_tool", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeBackend:
    """Canned answers in the discord backend shape, every call recorded."""

    def __init__(self):
        self.calls = []
        self.send_answer = {"ok": True, "id": "m1"}
        self.read_answer = {"ok": True, "lines": ["[1] me now (reply to none): hi"],
                            "warnings": ["discord: cannot save image for message 1: HTTP 404"]}

    def channel_send(self, handle, text, reply_to=None, file_paths=None):
        self.calls.append(("send", handle, text, reply_to, list(file_paths or [])))
        answer = self.send_answer
        if not isinstance(answer, dict) or not answer.get("ok"):
            raise RuntimeError(answer.get("error") if isinstance(answer, dict)
                               else "bot-cli: the backend answer was malformed")
        return answer

    def channel_read(self, handle, limit=10, before=None):
        self.calls.append(("read", handle, limit, before))
        answer = self.read_answer
        if not isinstance(answer, dict) or not answer.get("ok"):
            raise RuntimeError(answer.get("error") if isinstance(answer, dict)
                               else "bot-cli: the backend answer was malformed")
        return answer


def run_cli(tool, argv, backend):
    out = io.StringIO()
    err = io.StringIO()
    saved_out, saved_err = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    try:
        code = tool.main(argv, backend)
    finally:
        sys.stdout, sys.stderr = saved_out, saved_err
    return code, out.getvalue(), err.getvalue()


def main():
    tool = load("bot-cli")
    discord = load("discord")
    checks = []

    def check(name, got, wanted):
        checks.append((name, got, wanted))

    try:
        with open(os.path.join(TOOLING, "bot-cli.py"), encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        text = ""
    lowered = text.lower()
    for word in ("urllib", "httpx", "requests", "websocket"):
        check(f"bot-cli imports no {word}", word in lowered, False)
    check("helpers exist", hasattr(tool, "do_send") and hasattr(tool, "do_read"), True)

    fake = FakeBackend()
    code, out, err = run_cli(tool, ["send", "HANDLE1", "hello"], fake)
    check("send ok exit", code, 0)
    check("send ok stdout id", out.strip(), "m1")
    check("send ok stderr empty", err, "")
    check("send reaches backend", fake.calls[-1][:4], ("send", "HANDLE1", "hello", None))

    fake.calls.clear()
    fake.send_answer = {"ok": False, "error": "discord: send needs a message or a file"}
    code, out, err = run_cli(tool, ["send", "HANDLE1", "hello"], fake)
    check("send failure exit", code, 1)
    check("send failure one line", len(err.strip().splitlines()), 1)
    check("send failure names send", "send" in err, True)
    fake.send_answer = {"ok": True, "id": "m1"}

    for argv, name in ((["send", "HANDLE1", ""], "empty send"),
                       (["send", "HANDLE1", "x" * 2001], "over-limit send"),
                       (["send", "HANDLE1", ""] + ["--file", "/tmp/a"] * 11,
                        "too many files")):
        fake.calls.clear()
        code, _, err = run_cli(tool, argv, fake)
        check(f"{name} refused", code, 1)
        check(f"{name} one line", len(err.strip().splitlines()), 1)
        check(f"{name} before backend", list(fake.calls), [])

    fake.calls.clear()
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        answer = tool.do_send(fake, "HANDLE1", "hi", None, [])
    check("helper send returns answer", answer, {"ok": True, "id": "m1"})
    check("helper send prints nothing", (out.getvalue(), err.getvalue()), ("", ""))
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        answer = tool.do_read(fake, "HANDLE1", 10, None)
    check("helper read returns answer", answer, fake.read_answer)
    check("helper read prints nothing", (out.getvalue(), err.getvalue()), ("", ""))

    fake.calls.clear()
    code, out, err = run_cli(tool, ["read", "HANDLE1"], fake)
    check("read ok exit", code, 0)
    check("read stdout lines", out.splitlines(), ["[1] me now (reply to none): hi"])
    check("read stderr warnings", err.splitlines(),
          ["discord: cannot save image for message 1: HTTP 404"])
    check("read reaches backend", fake.calls[-1], ("read", "HANDLE1", 10, None))

    fake.calls.clear()
    fake.read_answer = {"ok": False, "error": "discord: limit must be 1 or more"}
    code, _, err = run_cli(tool, ["read", "HANDLE1"], fake)
    check("read failure exit", code, 1)
    check("read failure one line", len(err.strip().splitlines()), 1)
    fake.read_answer = {"ok": True, "lines": [], "warnings": []}

    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        for argv in (["send"], ["read"], ["read", "HANDLE1", "--limit", "0"],
                     ["read", "HANDLE1", "--limit", "soon"], ["frobnicate", "HANDLE1"]):
            try:
                tool.main(argv, fake)
                code = None
            except SystemExit as exc:
                code = exc.code
            check(f"bad flags {argv} exit 2", code, 2)

    with open(os.path.join(TOOLING, "bot-cli.py"), encoding="utf-8") as handle:
        source = handle.read()
    check("default backend is discord", "import discord" in source, True)
    check("mirrors refusal words",
          discord.send_problem("", []) in source or "send_problem" in source, True)
    check("reply-to help says message id", "a message id to reply to" in source, True)
    check("reply-to help drops transport", "Discord message id" in source, False)
    check("before help says message id", "a message id to read before" in source, True)
    with open(os.path.join(TOOLING, "discord.py"), encoding="utf-8") as handle:
        discord_source = handle.read()
    check("discord help keeps transport", "a Discord message id to reply to" in discord_source, True)

    failures = 0
    for name, got, wanted in checks:
        ok = got == wanted
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}, wanted {wanted!r}")
        failures += not ok
    print(f"{len(checks)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
