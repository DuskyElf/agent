#!/usr/bin/env python3
"""Tests for the registry runner service, fakes only, no network.

    python3 tooling/tests/test-discord-service.py

Registry files, the runner env plus stdin contract, mention scanning,
gateway bridging and handle_request need no secrets and open no socket:
handle_request only reaches Discord through run_gateway, and every case
below patches run_gateway with a fake client or drives the small async
workers with asyncio, so nothing touches the network. The service
imports the discord library, so this script re-executes itself under
the built wrapper's interpreter when the one it started with cannot
import it. Build the wrappers first (`build`).
"""

import importlib.util
import asyncio
import base64
import contextlib
import io
import json
import os
import re
import struct
import sys
import tempfile
import threading
import zlib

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
        import discord  # noqa: F401
        # The thin client in tooling/ shares the name; only the real
        # library carries Client. Without it, run under the wrapper.
        if not hasattr(discord, "Client"):
            raise ImportError
    except ImportError:
        python = wrapper_python()
        if python:
            os.environ["DISCORD_SERVICE_TEST_REEXEC"] = "1"
            os.execv(python, [python, os.path.abspath(__file__), *sys.argv[1:]])


def load():
    # The reexec probe above may have cached the thin client under the
    # discord name; drop it so the service imports the real library.
    sys.modules.pop("discord", None)
    path = os.path.join(TOOLING, "discord-bot-service.py")
    spec = importlib.util.spec_from_file_location("discord_bot_service_tool", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeAuthor:
    def __init__(self, username="dusky", global_name=None):
        self.username = username
        self.global_name = global_name


class FakeAttachment:
    def __init__(self, filename="pic.png", content_type="image/png", data=b"img"):
        self.filename = filename
        self.content_type = content_type
        self._data = data

    async def read(self):
        if isinstance(self._data, Exception):
            raise self._data
        return self._data


class FakeReference:
    def __init__(self, message_id):
        self.message_id = message_id


class FakeMessage:
    def __init__(self, id, content="hello", author=None, attachments=(),
                 reference=None, referenced_message=None,
                 created_at="2026-12-07T00:00:00+00:00"):
        self.id = id
        self.content = content
        self.author = author or FakeAuthor()
        self.attachments = list(attachments)
        self.reference = reference
        self.referenced_message = referenced_message
        self.created_at = created_at


class FakeTyping:
    async def __aenter__(self):
        return None

    async def __aexit__(self, *exc):
        return False


class FakeChannel:
    def __init__(self, id, name=None, type=None, messages=(), webhooks=(),
                 typing_error=None, category=None):
        self.id = id
        self.name = name
        self.type = type
        self.category = category
        self._messages = list(messages)
        self._webhooks = list(webhooks)
        self.typing_error = typing_error
        self.sent = []
        self.history_kwargs = None
        self.deleted = False
        self.created_webhooks = []

    def typing(self):
        if self.typing_error is not None:
            raise self.typing_error
        return FakeTyping()

    async def send(self, content=None, **kwargs):
        self.sent.append({"content": content, **kwargs})
        return FakeMessage(900 + len(self.sent), content=content or "")

    async def history(self, **kwargs):
        self.history_kwargs = kwargs
        ordered = sorted(self._messages, key=lambda message: int(message.id),
                         reverse=not kwargs.get("oldest_first", False))
        before = kwargs.get("before")
        if before is not None:
            ordered = [message for message in ordered
                       if int(message.id) < int(before.id)]
        for message in ordered[:kwargs.get("limit", 100)]:
            yield message

    async def webhooks(self):
        return list(self._webhooks)

    async def create_webhook(self, *, name, avatar=None, reason=None):
        hook = FakeWebhook(700 + len(self.created_webhooks),
                           name, f"https://example.test/{name}", avatar=avatar)
        self.created_webhooks.append(hook)
        self._webhooks.append(hook)
        return hook

    async def delete(self):
        self.deleted = True


class FakeUser:
    def __init__(self, id, dm_channel=None):
        self.id = id
        self.dm_channel = dm_channel

    async def create_dm(self):
        self.dm_channel = FakeChannel(999)
        return self.dm_channel


class FakeGuild:
    def __init__(self, id, channels=()):
        self.id = id
        self._channels = list(channels)
        self.created_categories = []
        self.created_text = []

    async def fetch_channels(self):
        return list(self._channels)

    async def create_category(self, name, **kwargs):
        from discord import ChannelType
        cat = FakeChannel(300 + len(self.created_categories),
                          name=name, type=ChannelType.category)
        self.created_categories.append(cat)
        self._channels.append(cat)
        return cat

    async def create_text_channel(self, name, *, category=None, **kwargs):
        from discord import ChannelType
        made = FakeChannel(400 + len(self.created_text),
                           name=name, type=ChannelType.text, category=category)
        self.created_text.append((name, category))
        self._channels.append(made)
        return made


class FakeWebhook:
    def __init__(self, id, name, url, avatar=None):
        self.id = id
        self.name = name
        self.url = url
        self.avatar = avatar
        self.deleted = False
        self.sent = []

    async def delete(self):
        self.deleted = True

    async def send(self, content=None, *, username=None, wait=False, **kwargs):
        self.sent.append({"content": content, "username": username})
        if wait:
            return FakeMessage(800, content=content or "")
        return None


class FakeClient:
    def __init__(self, users=None, channels=None, guilds=None):
        self.users = users or {}
        self.channels = {str(key): value for key, value in (channels or {}).items()}
        self.guilds = {str(key): value for key, value in (guilds or {}).items()}
        self.calls = []

    def get_guild(self, guild_id):
        return self.guilds.get(str(guild_id))

    async def fetch_user(self, user_id):
        self.calls.append(("fetch_user", user_id))
        if user_id not in self.users:
            raise _not_found("Unknown User")
        return self.users[user_id]

    async def fetch_channel(self, channel_id):
        self.calls.append(("fetch_channel", channel_id))
        if str(channel_id) not in self.channels:
            raise _not_found("Unknown Channel")
        return self.channels[str(channel_id)]

    async def fetch_guild(self, guild_id):
        self.calls.append(("fetch_guild", guild_id))
        if str(guild_id) not in self.guilds:
            raise _not_found("Unknown Guild")
        return self.guilds[str(guild_id)]


def _not_found(text):
    from types import SimpleNamespace as _NS
    import discord
    return discord.NotFound(_NS(status=404, reason="Not Found"), text)


def _http_error(cls, status, text):
    from types import SimpleNamespace as _NS
    return cls(_NS(status=status, reason="Reason"), text)


def make_png():
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00\xff\x00\x00")

    def chunk(ctype, data):
        return (struct.pack(">I", len(data)) + ctype + data
                + struct.pack(">I", zlib.crc32(ctype + data) & 0xffffffff))

    return sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def main():
    reexec_as_wrapper_python()
    tool = load()
    import discord
    checks = []

    def check(name, got, wanted):
        checks.append((name, got, wanted))

    check("no agents import", hasattr(tool, "agents"), False)
    check("no t3mcp import", hasattr(tool, "t3mcp"), False)
    check("no httpx import", hasattr(tool, "httpx"), False)
    check("no hand-built client", hasattr(tool, "client"), False)
    check("no discord_error shaper", hasattr(tool, "discord_error"), False)
    check("no field_error shaper", hasattr(tool, "field_error"), False)
    check("no list_guild_channels", hasattr(tool, "list_guild_channels"), False)
    check("no list_webhooks", hasattr(tool, "list_webhooks"), False)
    check("no deliver", hasattr(tool, "deliver"), False)
    check("no resolve_heartbeat", hasattr(tool, "resolve_heartbeat"), False)
    check("no load_retry", hasattr(tool, "load_retry"), False)
    check("no save_retry", hasattr(tool, "save_retry"), False)
    check("no backoff", hasattr(tool, "backoff"), False)
    check("no forward_text", hasattr(tool, "forward_text"), False)
    check("no load_manager", hasattr(tool, "load_manager"), False)
    check("command timeout is 120", tool.COMMAND_TIMEOUT, 120)
    check("call timeout is 30", tool.CALL_TIMEOUT, 30)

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
            check("override registry keeps old name",
                  tool.registry_path(),
                  os.path.join(tmp, "commands.json"))
            saved_home = os.environ.get("HOME")
            del os.environ["DISCORD_STATE"]
            try:
                os.environ["HOME"] = tmp
                check("default registry lives in notes/state",
                      tool.registry_path(),
                      os.path.join(tmp, ".pi/agent/notes/state",
                                     "discord-commands.json"))
            finally:
                os.environ["DISCORD_STATE"] = tmp
                if saved_home is None:
                    del os.environ["HOME"]
                else:
                    os.environ["HOME"] = saved_home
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
    _orig_run_gateway = tool.run_gateway
    try:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DISCORD_STATE"] = tmp
            tool.read_keys = lambda: ("tok", "111")

            def use_fake(client):
                tool.run_gateway = lambda make_coro: asyncio.run(make_coro(client))

            dm_channel = FakeChannel(999)
            fake = FakeClient(users={111: FakeUser(111, dm_channel=dm_channel)},
                              channels={"999": dm_channel})
            use_fake(fake)

            check("DM channel resolves without cache", tool.open_dm_channel("111"), "999")
            with open(os.path.join(tmp, "dm_channel"), encoding="utf-8") as handle:
                check("DM channel caches the answer", handle.read(), "111 999\n")
            check("DM channel reuses the cache", tool.open_dm_channel("111"), "999")
            check("DM channel cache skips the gateway",
                  list(fake.calls), [("fetch_user", 111)])

            reply = tool.handle_request({"op": "send", "text": "hi", "files": []})
            check("DM send posts to the cached DM", reply, {"ok": True, "id": "901"})
            check("DM send text", dm_channel.sent[0]["content"], "hi")
            check("DM send default has no reference",
                  "reference" in dm_channel.sent[0], False)

            reply = tool.handle_request({"op": "send", "text": "yo", "files": [],
                                         "reply_to": "55"})
            check("DM send answers with the id", reply, {"ok": True, "id": "902"})
            check("DM send passes reply_to",
                  (dm_channel.sent[1]["reference"].message_id,
                   dm_channel.sent[1]["reference"].channel_id), (55, 999))

            with tempfile.TemporaryDirectory() as up:
                first = os.path.join(up, "a.txt")
                second = os.path.join(up, "b.bin")
                with open(first, "wb") as handle:
                    handle.write(b"one")
                with open(second, "wb") as handle:
                    handle.write(b"two")
                reply = tool.handle_request({"op": "send", "text": "", "files": [first, second]})
                check("DM send with files answers", reply, {"ok": True, "id": "903"})
                sent_files = dm_channel.sent[2]["files"]
                check("DM send uploads names",
                      [item.filename for item in sent_files], ["a.txt", "b.bin"])
                check("DM send uploads bytes",
                      [item.fp.read() for item in sent_files], [b"one", b"two"])

            dm_channel.typing_error = RuntimeError("typing down")
            reply = tool.handle_request({"op": "send", "text": "hi", "files": []})
            check("DM send survives typing errors", reply, {"ok": True, "id": "904"})
            dm_channel.typing_error = None

            other = FakeChannel(123, messages=[
                FakeMessage(6, content="second"),
                FakeMessage(5, content="hello",
                            attachments=[FakeAttachment("pic.png", "image/png", b"PNGDATA"),
                                         FakeAttachment("note.txt", "text/plain", b"x")]),
            ])
            fake.channels["123"] = other
            reply = tool.handle_request({"op": "read", "limit": 10})
            check("DM read uses the cached channel",
                  dm_channel.history_kwargs is not None, True)
            reply = tool.handle_request({"op": "read", "limit": 10, "channel": "123"})
            check("channel read uses the given id",
                  other.history_kwargs is not None, True)
            check("channel read is oldest first", reply,
                  {"ok": True,
                   "lines": ["[5] dusky 2026-12-07T00:00:00+00:00 (reply to none): hello",
                             f"  image: {os.path.join(tmp, 'attachments', '5-0-pic.png')}",
                             "[6] dusky 2026-12-07T00:00:00+00:00 (reply to none): second"],
                   "warnings": []})
            with open(os.path.join(tmp, "attachments", "5-0-pic.png"), "rb") as handle:
                check("channel read saves the image", handle.read(), b"PNGDATA")
            check("channel read passes the limit", other.history_kwargs["limit"], 10)

            reply = tool.handle_request({"op": "read", "limit": 5, "channel": "123",
                                         "before": "42"})
            check("channel read passes before",
                  other.history_kwargs["before"].id, 42)
            window = FakeChannel(125, messages=[
                FakeMessage(3, content="three"),
                FakeMessage(1, content="one"),
                FakeMessage(5, content="five"),
                FakeMessage(2, content="two"),
                FakeMessage(4, content="four"),
            ])
            fake.channels["125"] = window
            reply = tool.handle_request({"op": "read", "limit": 3, "channel": "125"})
            check("default read asks newest first",
                  window.history_kwargs["oldest_first"], False)
            check("default read returns newest three chronological",
                  reply["lines"],
                  ["[3] dusky 2026-12-07T00:00:00+00:00 (reply to none): three",
                   "[4] dusky 2026-12-07T00:00:00+00:00 (reply to none): four",
                   "[5] dusky 2026-12-07T00:00:00+00:00 (reply to none): five"])
            reply = tool.handle_request({"op": "read", "limit": 2, "channel": "125",
                                         "before": "4"})
            check("before read returns newest two before the cursor",
                  reply["lines"],
                  ["[2] dusky 2026-12-07T00:00:00+00:00 (reply to none): two",
                   "[3] dusky 2026-12-07T00:00:00+00:00 (reply to none): three"])

            failing = FakeChannel(124, messages=[
                FakeMessage(7, content="with broken image",
                            attachments=[FakeAttachment("bad.png", "image/png",
                                                        RuntimeError("boom"))]),
            ])
            fake.channels["124"] = failing
            reply = tool.handle_request({"op": "read", "limit": 10, "channel": "124"})
            check("broken image warns", reply,
                  {"ok": True,
                   "lines": ["[7] dusky 2026-12-07T00:00:00+00:00 (reply to none): with broken image"],
                   "warnings": ["discord: cannot save image for message 7: boom"]})

            try:
                check("bad user id names the keys file",
                      asyncio.run(tool.fetch_dm_channel_id(fake, "abc")),
                      "unreachable")
            except tool.DiscordFailed as exc:
                check("bad user id names the keys file", str(exc),
                      f"discord: DISCORD_USER_ID is not a user id in {tool.keys_file()}")

            through = FakeChannel(999)
            fake2 = FakeClient(users={111: FakeUser(111, dm_channel=None)},
                               channels={"999": through})
            use_fake(fake2)
            os.remove(os.path.join(tmp, "dm_channel"))
            check("DM channel opens through create_dm",
                  tool.open_dm_channel("111"), "999")
            check("DM channel create_dm ran",
                  fake2.users[111].dm_channel.id, 999)
    finally:
        tool.read_keys = _orig_read_keys
        tool.run_gateway = _orig_run_gateway
        if _orig_state is None:
            os.environ.pop("DISCORD_STATE", None)
        else:
            os.environ["DISCORD_STATE"] = _orig_state

    try:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DISCORD_STATE"] = tmp
            os.environ["DISCORD_GUILD_ID"] = "9"
            tool.read_keys = lambda: ("tok", "111")

            def use_fake(client):
                tool.run_gateway = lambda make_coro: asyncio.run(make_coro(client))

            guild = FakeGuild("9", channels=[
                FakeChannel(31, name="Bots", type=discord.ChannelType.category),
            ])
            fake = FakeClient(guilds={"9": guild},
                              channels={"31": guild._channels[0]})
            use_fake(fake)

            check("existing category returns its id",
                  tool.provision_ensure_category("9", "Bots"), "31")
            check("existing category creates nothing", list(guild.created_categories), [])
            check("created category returns its id",
                  tool.provision_ensure_category("9", "Groups"), "300")
            check("created category caches",
                  tool.provision_ensure_category("9", "Groups"), "300")
            check("blank category refused", tool.handle_request(
                {"op": "provision.ensure_category", "name": "  "}),
                {"ok": False, "error": "discord: category needs a name"})

            channel = guild._channels[0]
            fake.channels["31"] = channel
            made = tool.provision_create_channel("9", "My Bot!", "31")
            check("created channel returns its id", made, "400")
            check("created channel slugifies", guild.created_text[0][0], "my-bot")
            check("created channel lands in the category",
                  guild.created_text[0][1], channel)
            check("created channel by category name",
                  tool.provision_create_channel("9", "Feed", "Groups"), "401")
            try:
                tool.provision_create_channel("9", "Feed", "99")
                check("unknown category raises", "no raise", "DiscordFailed")
            except tool.DiscordFailed as exc:
                check("unknown category raises", str(exc), "discord: unknown category 99")
            check("blank channel name refused", tool.handle_request(
                {"op": "provision.create_channel", "name": "!!!", "kind": "bot"}),
                {"ok": False, "error": "discord: channel name is empty"})
            check("bad kind refused", tool.handle_request(
                {"op": "provision.create_channel", "name": "feed", "kind": "x"}),
                {"ok": False, "error": "discord: kind must be bot or group"})

            target = FakeChannel(123)
            fake.channels["123"] = target
            check("delete channel ok", tool.provision_delete_channel("123"), None)
            check("delete channel ran", target.deleted, True)
            check("delete missing channel ok", tool.provision_delete_channel("999"), None)
            check("delete channel blank refused", tool.handle_request(
                {"op": "provision.delete_channel", "id": " "}),
                {"ok": False, "error": "discord: channel needs an id"})

            hook_channel = FakeChannel(55, webhooks=[
                FakeWebhook(71, "helper", "https://example.test/helper"),
            ])
            fake.channels["55"] = hook_channel
            check("existing webhook returns its id",
                  tool.provision_ensure_webhook("55", "helper", None), "71")
            check("existing webhook saves its url",
                  tool.load_webhooks(), {"helper": "https://example.test/helper"})
            avatar_b64 = base64.b64encode(make_png()).decode("ascii")
            check("created webhook returns its id",
                  tool.provision_ensure_webhook("55", "newbot", avatar_b64), "700")
            check("created webhook sets the avatar at creation",
                  hook_channel.created_webhooks[0].avatar, make_png())
            check("created webhook saves its url",
                  tool.load_webhooks()["newbot"], "https://example.test/newbot")
            before_calls = len(fake.calls)
            check("bad avatar fails before any call", tool.handle_request(
                {"op": "provision.ensure_webhook", "channel": "55",
                 "name": "x", "avatar_b64": "!!!"}),
                {"ok": False, "error": "discord: avatar is not a decodable PNG"})
            check("bad avatar makes no gateway call", len(fake.calls), before_calls)
            check("non-string avatar refused", tool.handle_request(
                {"op": "provision.ensure_webhook", "channel": "55",
                 "name": "x", "avatar_b64": 7}),
                {"ok": False, "error": "discord: avatar is not a decodable PNG"})
            check("delete webhook blank name", tool.handle_request(
                {"op": "provision.delete_webhook", "channel": "55", "name": " "}),
                {"ok": False, "error": "discord: webhook needs a name"})

            tool.save_webhooks({"helper": "https://example.test/helper",
                                "other": "https://example.test/other"})
            hook_channel._webhooks.append(FakeWebhook(72, "other", "https://example.test/other"))
            tool.provision_delete_webhook("55", "helper")
            check("delete webhook removes it",
                  [(hook.name, hook.deleted) for hook in hook_channel._webhooks],
                  [("helper", True), ("newbot", False), ("other", False)])
            check("delete webhook drops its state",
                  tool.load_webhooks(),
                  {"other": "https://example.test/other"})
            tool.provision_delete_webhook("404", "other")
            check("delete webhook on a missing channel still drops state",
                  tool.load_webhooks(), {})
    finally:
        tool.read_keys = _orig_read_keys
        tool.run_gateway = _orig_run_gateway
        os.environ.pop("DISCORD_GUILD_ID", None)
        if _orig_state is None:
            os.environ.pop("DISCORD_STATE", None)
        else:
            os.environ["DISCORD_STATE"] = _orig_state

    try:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DISCORD_STATE"] = tmp
            tool.read_keys = lambda: ("tok", "111")

            def use_fake(client):
                tool.run_gateway = lambda make_coro: asyncio.run(make_coro(client))

            use_fake(FakeClient())
            tool.save_routes({"channels": {"123": {"bots": ["helper"], "kind": "bot"}},
                              "bots": {"helper": {"display_name": "Helper",
                                                 "project": "proj", "title": "desk",
                                                 "idle_seconds": 600}}})
            check("unknown channel not configured",
                  tool.route_send("999", None, "hi", []),
                  {"ok": False, "error": "discord: channel 999 not configured"})
            check("files need the DM",
                  tool.route_send("123", None, "hi", ["a.txt"]),
                  {"ok": False, "error": "discord: files need the DM"})
            check("bot outside the channel refused",
                  tool.route_send("123", "other", "hi", []),
                  {"ok": False, "error": "discord: channel 123 not configured"})
            tool.save_routes({"channels": {"123": {"bots": ["helper"], "kind": "bot"}},
                              "bots": {}})
            check("bot without config refused",
                  tool.route_send("123", "helper", "hi", []),
                  {"ok": False, "error": "discord: bot helper not configured"})
            tool.save_routes({"channels": {"123": {"bots": ["helper"], "kind": "bot"}},
                              "bots": {"helper": {"display_name": "Helper",
                                                 "project": "proj", "title": "desk",
                                                 "idle_seconds": 600}}})
            check("bot without webhook refused",
                  tool.route_send("123", None, "hi", []),
                  {"ok": False, "error": "discord: no webhook for bot 'helper'"})
            tool.save_webhooks({"helper": "https://discord.com/api/webhooks/1/abc"})
            orig_from_url = discord.Webhook.from_url
            sent_hook = FakeWebhook(800, "helper", "https://discord.com/api/webhooks/1/abc")
            discord.Webhook.from_url = lambda url, **kwargs: sent_hook
            try:
                reply = tool.handle_request({"op": "send", "text": "hi", "files": [],
                                             "channel": "123"})
                check("routed send answers with the id", reply, {"ok": True, "id": "800"})
                check("routed send overrides the username",
                      list(sent_hook.sent), [{"content": "hi", "username": "Helper"}])
                check("direct webhook send answers",
                      tool.post_webhook("https://discord.com/api/webhooks/1/abc",
                                        "", "yo"), "800")
                check("direct webhook send keeps no username",
                      sent_hook.sent[-1], {"content": "yo", "username": None})
            finally:
                discord.Webhook.from_url = orig_from_url
            check("corrupt webhooks load empty",
                  (lambda: (open(os.path.join(tmp, "webhooks.json"), "w").write("nope"),
                             tool.load_webhooks())[1])(), {})
    finally:
        tool.read_keys = _orig_read_keys
        tool.run_gateway = _orig_run_gateway
        if _orig_state is None:
            os.environ.pop("DISCORD_STATE", None)
        else:
            os.environ["DISCORD_STATE"] = _orig_state

    check("HTTP refusal keeps the one-line shape",
          str(tool.library_refusal(
              _http_error(discord.Forbidden, 403, "Missing Permissions"))),
          "discord: HTTP 403 Missing Permissions")
    check("HTTP refusal without text names the status",
          str(tool.library_refusal(_http_error(discord.NotFound, 404, ""))),
          "discord: HTTP 404")
    check("plain refusal names the error",
          str(tool.library_refusal(discord.ClientException("broken"))),
          "discord: broken")

    _saved_gateway = dict(tool._gateway)
    _saved_timeout = tool.CALL_TIMEOUT
    loop = asyncio.new_event_loop()
    thread = threading.Thread(target=loop.run_forever, daemon=True)
    thread.start()
    try:
        tool._gateway["client"] = FakeClient()
        tool._gateway["loop"] = loop

        async def _ok(client):
            return "v"

        check("gateway call returns the value",
              tool.run_gateway(lambda client: _ok(client)), "v")

        async def _boom_http(client):
            raise _http_error(discord.HTTPException, 429, "slow down")

        try:
            tool.run_gateway(lambda client: _boom_http(client))
            check("gateway maps HTTP errors", "no raise", "DiscordFailed")
        except tool.DiscordFailed as exc:
            check("gateway maps HTTP errors", str(exc), "discord: HTTP 429 slow down")

        async def _boom_plain(client):
            raise discord.ClientException("broken")

        try:
            tool.run_gateway(lambda client: _boom_plain(client))
            check("gateway maps library errors", "no raise", "DiscordFailed")
        except tool.DiscordFailed as exc:
            check("gateway maps library errors", str(exc), "discord: broken")

        tool.CALL_TIMEOUT = 0.05

        async def _slow(client):
            await asyncio.sleep(0.3)
            return "late"

        try:
            tool.run_gateway(lambda client: _slow(client))
            check("gateway waits bounded", "no raise", "DiscordFailed")
        except tool.DiscordFailed as exc:
            check("gateway waits bounded", str(exc), "discord: Discord timed out")

        async def _remember(client):
            tool.remember_gateway(client)
            return "ok"

        tool._gateway["client"] = None
        tool._gateway["loop"] = None
        check("remember points IPC at the loop",
              asyncio.run(_remember("self")), "ok")
        check("remember keeps the client", tool._gateway["client"], "self")
        check("remember keeps a running loop",
              tool._gateway["loop"].is_running(), False)

        tool._gateway["client"] = None
        tool._gateway["loop"] = None
        try:
            tool.run_gateway(lambda client: _ok(client))
            check("missing gateway refuses", "no raise", "DiscordFailed")
        except tool.DiscordFailed as exc:
            check("missing gateway refuses", str(exc),
                  "discord: the gateway is not connected")
    finally:
        tool._gateway.update(_saved_gateway)
        tool.CALL_TIMEOUT = _saved_timeout
        loop.call_soon_threadsafe(loop.stop)
        thread.join(timeout=5)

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
            check("corrupt routes load empty",
                  (lambda: (open(os.path.join(tmp, "routes.json"), "w").write("nope"),
                             tool.load_routes())[1])(),
                  {"channels": {}, "bots": {}})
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
