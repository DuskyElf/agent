#!/usr/bin/env python3
"""Tests for the bot-cli channel client, stdlib only, no network.

    python3 tooling/tests/test-bot-cli.py

Every case injects a fake backend with channel_send, channel_read,
channel_list and handle_for and records calls. Covers the acting bot's
channel forms (list-channels, CHANNEL send, CHANNEL read) with readable
names, a numeric id and an unknown name, the bot outside a channel, send
ok with stdout id and empty stderr, send failure as one line exit 1, local
refusals before any backend call, webhook reply fallbacks with a quote and
jump link, quote-first trimming, read lines to stdout plus warnings to
stderr, helpers with no printing, and bad flags exiting 2. No network and
no secrets.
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

    def __init__(self, reply_exception=None):
        self.calls = []
        self.reply_exception = reply_exception
        self.unsupported_reply = False
        self.context_answer = ("", "")
        self.send_answer = {"ok": True, "id": "m1"}
        self.read_answer = {"ok": True, "lines": ["[1] me now (reply to none): hi"],
                            "warnings": ["discord: cannot save image for message 1: HTTP 404"]}
        self.channels = {
            "123": {"name": "bot-manager", "kind": "bot", "bots": ["bots"]},
            "124": {"name": "taskie", "kind": "bot", "bots": ["taskie"]},
            "125": {"name": "taskie-bots", "kind": "group", "bots": ["taskie", "bots"]},
        }

    def channel_list(self):
        self.calls.append(("channels",))
        return self.channels

    def handle_for(self, channel, bot):
        self.calls.append(("handle_for", channel, bot))
        return f"{channel}.{bot}"

    def channel_send(self, handle, text, reply_to=None, file_paths=None):
        self.calls.append(("send", handle, text, reply_to, list(file_paths or [])))
        if self.unsupported_reply and reply_to is not None:
            raise self.reply_exception("discord: reply_to is not supported on bot channels")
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

    def channel_reply_context(self, handle, reply_to):
        self.calls.append(("context", handle, reply_to))
        return self.context_answer


def run_cli(tool, argv, backend, stdin_words=None):
    out = io.StringIO()
    err = io.StringIO()
    saved_out, saved_err, saved_in = sys.stdout, sys.stderr, sys.stdin
    sys.stdout, sys.stderr = out, err
    if stdin_words is not None:
        sys.stdin = io.StringIO(stdin_words)
    try:
        code = tool.main(argv, backend)
    finally:
        sys.stdout, sys.stderr, sys.stdin = saved_out, saved_err, saved_in
    return code, out.getvalue(), err.getvalue()


def run_cli_stdin(tool, argv, backend, words):
    return run_cli(tool, argv, backend, words)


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

    # The acting bot's own channel, by readable name.
    code, out, err = run_cli(tool, ["bots", "bot-manager", "send", "hello"], fake)
    check("channel send ok exit", code, 0)
    check("channel send stdout id", out.strip(), "m1")
    check("channel send stderr empty", err, "")
    check("channel send resolves the name",
          [call for call in fake.calls if call[0] == "channels"], [("channels",)])
    check("channel send posts as the actor",
          fake.calls[-2:], [("handle_for", "123", "bots"),
                            ("send", "123.bots", "hello", None, [])])

    # The channel name may carry a #, and a numeric id still resolves.
    fake.calls.clear()
    code, out, _ = run_cli(tool, ["bots", "#bot-manager", "send", "hi"], fake)
    check("a leading # is accepted", (code, out.strip()), (0, "m1"))
    check("a leading # sends to the same channel", fake.calls[-1][:2],
          ("send", "123.bots"))
    fake.calls.clear()
    code, _, _ = run_cli(tool, ["bots", "125", "send", "in the group"], fake)
    check("a numeric channel id sends too", (code, fake.calls[-1][:4]),
          (0, ("send", "125.bots", "in the group", None)))
    check("a group send resolves the actor",
          [call for call in fake.calls if call[0] == "handle_for"],
          [("handle_for", "125", "bots")])

    # `-` reads the message from stdin, whole, minus one trailing newline.
    fake.calls.clear()
    code, out, err = run_cli_stdin(tool, ["bots", "bot-manager", "send", "-"], fake,
        "the value is `jn8c8guve8fa1ke7irk44outac` and $HOME is literal\n")
    check("stdin send ok exit", code, 0)
    check("stdin send stdout id", out.strip(), "m1")
    check("stdin send stderr empty", err, "")
    sends = [call for call in fake.calls if call[0] == "send"]
    check("stdin send reaches backend once", len(sends), 1)
    check("stdin send keeps backticks and dollars verbatim", sends[0][2],
          "the value is `jn8c8guve8fa1ke7irk44outac` and $HOME is literal")

    fake.calls.clear()
    code, out, _ = run_cli_stdin(tool, ["bots", "bot-manager", "send", "-"], fake,
        "first line\n\nthird line\n")
    check("multi-line stdin ok exit", code, 0)
    sends = [call for call in fake.calls if call[0] == "send"]
    check("multi-line stdin keeps inner newlines", sends[0][2],
          "first line\n\nthird line")

    fake.calls.clear()
    code, out, err = run_cli_stdin(
        tool, ["bots", "bot-manager", "send", "-"], fake, "")
    check("empty stdin refused", code, 1)
    check("empty stdin names the need", err.strip(),
          "discord: send needs a message or a file")
    check("empty stdin reaches no send",
          [call for call in fake.calls if call[0] == "send"], [])

    fake.calls.clear()
    code, out, err = run_cli_stdin(
        tool, ["bots", "bot-manager", "send", "-", "--file", os.path.abspath(__file__)],
        fake, "")
    check("empty stdin with a file is allowed", code, 0)
    sends = [call for call in fake.calls if call[0] == "send"]
    check("empty stdin with a file sends empty text", [send[2] for send in sends], [""])

    # The positional message still posts, backticks and dollars untouched.
    fake.calls.clear()
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "the value is `abc` and $HOME stays"],
        fake)
    check("positional message still posts", (code, out.strip(), err), (0, "m1", ""))
    check("positional message passes through verbatim", fake.calls[-1][2],
          "the value is `abc` and $HOME stays")

    # A reply on a webhook channel falls back to the quoted post.
    fake.calls.clear()
    unsupported = FakeBackend(tool.default_backend.ReplyUnsupported)
    unsupported.unsupported_reply = True
    code, _, _ = run_cli(tool, ["bots", "bot-manager", "send", "hi", "--reply-to", "999"],
                         unsupported)
    check("channel reply falls back like the handle form", code, 0)
    check("the fallback posts without the reply id",
          [call for call in unsupported.calls if call[0] == "send"][-1][:4],
          ("send", "123.bots", "hi", None))

    # A channel the bot is not in, or one routes never heard of, is refused
    # before any send.
    fake.calls.clear()
    code, _, err = run_cli(tool, ["taskie", "bot-manager", "send", "hi"], fake)
    check("a bot outside the channel is refused", code, 1)
    check("the refusal names the bot and channel",
          ("'taskie'" in err, "'bot-manager'" in err), (True, True))
    check("a refused send reaches no send", [c[0] for c in fake.calls], ["channels"])
    fake.calls.clear()
    code, _, err = run_cli(tool, ["bots", "nowhere", "send", "hi"], fake)
    check("an unknown channel is refused", code, 1)
    check("the refusal names the unknown channel", "'nowhere'" in err, True)
    check("an unknown channel reaches no send", [c[0] for c in fake.calls], ["channels"])

    # Reading needs the channel only, never a webhook name.
    fake.calls.clear()
    code, out, err = run_cli(tool, ["taskie", "taskie-bots", "read", "--limit", "5"], fake)
    check("channel read ok exit", code, 0)
    check("channel read lines", out.splitlines(), ["[1] me now (reply to none): hi"])
    check("channel read warnings", err.splitlines(),
          ["discord: cannot save image for message 1: HTTP 404"])
    check("channel read asks for the channel",
          fake.calls[-1], ("read", "125", 5, None))

    # list-channels narrows to the actor, own channel first, or shows them all.
    fake.calls.clear()
    code, out, _ = run_cli(tool, ["bots", "list-channels"], fake)
    check("list-channels ok exit", code, 0)
    check("list-channels names the bot channels", out.splitlines(),
          ["#bot-manager bot bots", "#taskie-bots group taskie,bots"])
    code, out, _ = run_cli(tool, ["taskie", "list-channels"], fake)
    check("list-channels narrows to the actor", out.splitlines(),
          ["#taskie bot taskie", "#taskie-bots group taskie,bots"])

    fake.calls.clear()
    code, out, err = run_cli(tool, ["bots", "bot-manager", "send", "hello"], fake)
    check("send ok exit", code, 0)
    check("send ok stdout id", out.strip(), "m1")
    check("send ok stderr empty", err, "")
    check("send reaches backend", fake.calls[-1][:4], ("send", "123.bots", "hello", None))
    check("no reply makes one ordinary send", [call[0] for call in fake.calls],
          ["channels", "handle_for", "send"])
    check("no reply adds no marker", fake.calls[-1][2], "hello")

    native_fake = FakeBackend(tool.default_backend.ReplyUnsupported)
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "hello", "--reply-to", "999"], native_fake)
    check("native reply exits 0", code, 0)
    check("native reply keeps its id", native_fake.calls[-1][:4],
          ("send", "123.bots", "hello", "999"))
    check("native reply skips context lookup", [call[0] for call in native_fake.calls],
          ["channels", "handle_for", "send"])

    jump = ("https://discord.com/channels/1579463152360497155/"
            "1579759082838036560/1579808191552950314")
    source = ("ohhh --reply-to doesn't work Hmmm.. webhooks can't reply ? "
              "need bot for that huh")
    wanted = f"> {source}\n^ {jump}\n\nxyz"
    reply_fake = FakeBackend(tool.default_backend.ReplyUnsupported)
    reply_fake.unsupported_reply = True
    reply_fake.context_answer = (source, jump)
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "xyz", "--reply-to", "1579808191552950314"],
        reply_fake)
    check("bot channel reply exits 0", code, 0)
    check("bot channel reply keeps id", out.strip(), "m1")
    check("bot channel reply stderr empty", err, "")
    replies = [call for call in reply_fake.calls if call[0] != "channels"
               and call[0] != "handle_for"]
    check("bot channel lookup uses the id", replies[1],
          ("context", "123.bots", "1579808191552950314"))
    check("bot channel first send asks for native reply", replies[0][:4],
          ("send", "123.bots", "xyz", "1579808191552950314"))
    check("bot channel falls back to quote plus link", replies[2][:4],
          ("send", "123.bots", wanted, None))
    check("bot channel fallback makes two sends",
          len([call for call in reply_fake.calls if call[0] == "send"]), 2)

    reply_fake.calls.clear()
    reply_fake.context_answer = ("first\nsecond", jump)
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "xyz", "--reply-to", "123456"], reply_fake)
    check("each source line gets a quote line", reply_fake.calls[-1][2],
          f"> first\n> second\n^ {jump}\n\nxyz")

    reply_fake.calls.clear()
    reply_fake.context_answer = ("", jump)
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "xyz", "--reply-to", "123456"], reply_fake)
    check("unreadable source keeps only the link", reply_fake.calls[-1][2],
          f"^ {jump}\n\nxyz")

    reply_fake.calls.clear()
    reply_fake.context_answer = ("", "")
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "xyz", "--reply-to", "123456"], reply_fake)
    check("empty context posts the reply unchanged", reply_fake.calls[-1][2], "xyz")
    check("empty context stderr empty", err, "")

    reply_fake.calls.clear()
    reply_fake.context_answer = ("q" * 2100, jump)
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "xyz", "--reply-to", "123456"], reply_fake)
    trimmed = reply_fake.calls[-1][2]
    check("long quote still posts", code, 0)
    check("long quote fits the limit", tool.unit_len(trimmed) <= 2000, True)
    check("long quote keeps the link", f"^ {jump}" in trimmed, True)
    check("long quote still quotes", trimmed.startswith("> "), True)
    check("long quote keeps the reply", trimmed.endswith("\n\nxyz"), True)
    check("long quote says it trimmed", "trimmed" in err, True)

    reply_fake.calls.clear()
    reply_fake.context_answer = ("", jump)
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "z" * 1990, "--reply-to", "123456"], reply_fake)
    trimmed = reply_fake.calls[-1][2]
    check("long reply still posts with a link", code, 0)
    check("long reply fits the limit", tool.unit_len(trimmed) <= 2000, True)
    check("long reply keeps the link", trimmed.startswith(f"^ {jump}\n\n"), True)
    check("long reply says it trimmed", "trimmed" in err, True)

    reply_fake.calls.clear()
    reply_fake.context_answer = (source, jump)
    reply_fake.send_answer = {"ok": False, "error": "discord: send refused"}
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "old question", "--reply-to", "123456"], reply_fake)
    check("failed fallback refuses", code, 1)
    check("failed fallback one line", len(err.strip().splitlines()), 1)
    check("failed fallback names the refusal", "send refused" in err, True)
    reply_fake.send_answer = {"ok": True, "id": "m1"}

    bad_id_fake = FakeBackend(tool.default_backend.ReplyUnsupported)
    bad_id_fake.unsupported_reply = True
    code, out, err = run_cli(
        tool, ["bots", "bot-manager", "send", "hello", "--reply-to", "not-an-id"], bad_id_fake)
    check("malformed reply id refuses", code, 1)
    check("malformed reply id names it", "reply" in err.lower(), True)
    check("malformed reply id is one line", len(err.strip().splitlines()), 1)
    check("malformed reply id sends nothing",
          [call for call in bad_id_fake.calls if call[0] == "send"], [])

    fake.calls.clear()
    fake.send_answer = {"ok": False, "error": "discord: send needs a message or a file"}
    code, out, err = run_cli(tool, ["bots", "bot-manager", "send", "hello"], fake)
    check("send failure exit", code, 1)
    check("send failure one line", len(err.strip().splitlines()), 1)
    check("send failure names send", "send" in err, True)
    fake.send_answer = {"ok": True, "id": "m1"}

    for argv, name in ((["bots", "bot-manager", "send", ""], "empty send"),
                       (["bots", "bot-manager", "send", "x" * 2001], "over-limit send"),
                       (["bots", "bot-manager", "send", ""] + ["--file", "/tmp/a"] * 11,
                        "too many files")):
        fake.calls.clear()
        code, _, err = run_cli(tool, argv, fake)
        check(f"{name} refused", code, 1)
        check(f"{name} one line", len(err.strip().splitlines()), 1)
        check(f"{name} before backend",
              [call for call in fake.calls if call[0] == "send"], [])

    fake.calls.clear()
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        answer = tool.do_send(fake, "123.bots", "hi", None, [])
    check("helper send returns answer", answer, {"ok": True, "id": "m1"})
    check("helper send prints nothing", (out.getvalue(), err.getvalue()), ("", ""))
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        answer = tool.do_read(fake, "123", 10, None)
    check("helper read returns answer", answer, fake.read_answer)
    check("helper read prints nothing", (out.getvalue(), err.getvalue()), ("", ""))

    fake.calls.clear()
    code, out, err = run_cli(tool, ["bots", "bot-manager", "read"], fake)
    check("read ok exit", code, 0)
    check("read stdout lines", out.splitlines(), ["[1] me now (reply to none): hi"])
    check("read stderr warnings", err.splitlines(),
          ["discord: cannot save image for message 1: HTTP 404"])
    check("read reaches backend", fake.calls[-1], ("read", "123", 10, None))

    fake.calls.clear()
    fake.read_answer = {"ok": False, "error": "discord: limit must be 1 or more"}
    code, _, err = run_cli(tool, ["bots", "bot-manager", "read"], fake)
    check("read failure exit", code, 1)
    check("read failure one line", len(err.strip().splitlines()), 1)
    fake.read_answer = {"ok": True, "lines": [], "warnings": []}

    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        for argv in (["send"], ["read"], ["bots", "bot-manager", "read", "--limit", "0"],
                     ["bots", "bot-manager", "read", "--limit", "soon"], ["frobnicate", "HANDLE1"],
                     ["bots"], ["bots", "bot-manager"],
                     ["bots", "bot-manager", "frobnicate"],
                     ["bots", "bot-manager", "send", "--limit", "5"],
                     ["bots", "bot-manager", "send", "-", "--limit", "5"]):
            try:
                code = tool.main(argv, fake)
            except SystemExit as exc:
                code = exc.code
            check(f"bad flags {argv} exit 2", code, 2)

    # A usage note names what is actually missing.
    for argv, first_line in (
            ([], "bot-cli: needs a bot name, then a channel and a verb"),
            (["taskie"], "bot-cli: taskie needs list-channels, or a channel and a verb"),
            (["taskie", "bot-manager"], "bot-cli: taskie bot-manager needs send or read"),
            (["taskie", "bot-manager", "frobnicate"],
             "bot-cli: taskie bot-manager needs send or read")):
        code, _, err = run_cli(tool, argv, fake)
        check(f"usage for {argv}", (code, err.splitlines()[0]), (2, first_line))
        check(f"usage for {argv} shows every form",
              ("BOT list-channels" in err, "BOT CHANNEL send" in err,
               "BOT CHANNEL read" in err), (True, True, True))

    with open(os.path.join(TOOLING, "bot-cli.py"), encoding="utf-8") as handle:
        source = handle.read()
    check("default backend is discord", "import discord" in source, True)
    check("mirrors refusal words",
          discord.send_problem("", []) in source or "send_problem" in source, True)
    check("docstring shows the channel forms",
          ("bot-cli BOT CHANNEL send" in source,
           "bot-cli BOT CHANNEL read" in source,
           "bot-cli BOT list-channels" in source), (True, True, True))
    check("msg help says - reads stdin", "or - to read it from stdin" in source, True)
    check("msg help says one newline goes", "minus one trailing newline" in source, True)
    check("usage says MSG|-", "[MSG|-]" in source, True)
    check("reply-to help says message id", "a message id to reply to" in source, True)
    check("reply-to help says jump link", "jump link on webhook channels" in source, True)
    check("reply-to help drops transport", "Discord message id" in source, False)
    check("old marker is gone", "[reply to " in source, False)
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
