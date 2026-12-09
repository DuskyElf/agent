#!/usr/bin/env python3
"""Tests for the registry runner service, fakes only, no network.

    python3 tooling/tests/test-discord-service.py

Registry files, the runner env plus stdin contract, mention scanning,
bot and webhook mention dispatch, the one-line fan-out log, gateway
bridging, reply context text and URLs, and handle_request need no
secrets and open no socket:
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
    # The real library names the poster `name`; `global_name` is the
    # display name. A webhook post carries the bot name in `name`.
    def __init__(self, name="dusky", global_name=None):
        self.name = name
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
                 created_at="2026-12-07T00:00:00+00:00", guild=None):
        self.id = id
        self.content = content
        self.author = author or FakeAuthor()
        self.attachments = list(attachments)
        self.reference = reference
        self.referenced_message = referenced_message
        self.created_at = created_at
        self.guild = guild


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

    async def edit(self, **kwargs):
        if "name" in kwargs:
            self.name = kwargs["name"]
        return self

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
    def __init__(self, id):
        self.id = id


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
        self.edits = []
        self.sent = []

    async def edit(self, **kwargs):
        if "avatar" in kwargs:
            self.avatar = kwargs["avatar"]
            self.edits.append(kwargs["avatar"])
        if "name" in kwargs:
            self.name = kwargs["name"]
        return self

    async def delete(self):
        self.deleted = True

    async def send(self, content=None, *, username=None, wait=False, **kwargs):
        payload = []
        for item in kwargs.get("files", []):
            try:
                item.fp.seek(0)
                payload.append((item.filename, item.fp.read()))
            except Exception:
                payload.append((getattr(item, "filename", "?"), b""))
        self.sent.append({"content": content, "username": username, "files": payload})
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

    check("no threads import", hasattr(tool, "threads"), False)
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
    check("no DM open", hasattr(tool, "open_dm_channel"), False)
    check("no DM cache", hasattr(tool, "dm_channel_path"), False)
    check("no DM fetch", hasattr(tool, "fetch_dm_channel_id"), False)
    check("no baseline load", hasattr(tool, "load_baseline"), False)
    check("no baseline save", hasattr(tool, "save_baseline"), False)
    check("no DM intents", hasattr(tool, "dm_intents"), False)
    check("guild intents present", hasattr(tool, "guild_intents"), True)
    check("no state paths", hasattr(tool, "state_paths"), False)
    check("lock path present", hasattr(tool, "lock_path"), True)
    check("no DM read", hasattr(tool, "read_lines"), False)
    intents = tool.guild_intents()
    check("guild intent guilds", bool(intents.guilds), True)
    check("guild intent messages", bool(intents.guild_messages), True)
    check("guild intent content", bool(intents.message_content), True)
    check("no DM messages intent", bool(intents.dm_messages), False)
    check("command timeout is 120", tool.COMMAND_TIMEOUT, 120)
    check("call timeout is 30", tool.CALL_TIMEOUT, 30)

    from types import SimpleNamespace as _NS

    _orig_state = os.environ.get("DISCORD_STATE")
    _orig_run = tool.subprocess.run
    _orig_log_fanout = tool.Watcher.log_fanout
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

            for label, text, want in [
                ("mention plain", "@helper hi", ["helper"]),
                ("mention trailing comma", "hey @helper, done", ["helper"]),
                ("mention trailing bang", "@helper! hi", ["helper"]),
                ("mention trailing period", "hey @helper. done", ["helper"]),
                ("mention dedupes", "@helper @helper! @helper,", ["helper"]),
                ("mention bare at silent", "@ hi", []),
                ("mention needs at", "helper hi", []),
                ("mention two names order", "@two @one", ["two", "one"]),
                ("mention colon strips", "@helper: hi", ["helper"]),
                ("mention semicolon strips", "@helper; hi", ["helper"]),
                ("mention unknown kept for the count", "@ghost hi", ["ghost"]),
            ]:
                check(label, tool.mention_tokens(text), want)

            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": {"helper": "echo mention"}})
            # Fan-out logging has its own cases below; keep the rest quiet.
            real_fanout = _orig_log_fanout
            tool.Watcher.log_fanout = lambda *args: None
            calls = []

            def _fake_run(cmd, input=None, env=None, timeout=None,
                          stdout=None, stderr=None):
                calls.append({"cmd": cmd, "input": input,
                              "env": dict(env or {}), "timeout": timeout})
                return _NS(returncode=0)

            tool.subprocess.run = _fake_run
            watcher = tool.Watcher(111)
            check("watcher has no DM state", hasattr(watcher, "last_id"), False)
            check("watcher has no DM error", hasattr(watcher, "dm_error"), False)
            check("watcher has no handle_user", hasattr(watcher, "handle_user"), False)
            msg = _NS(id="7", content="hello", attachments=[],
                      reference=None, author=_NS(id=111, bot=False, name="duskyelf"),
                      webhook_id=None)
            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": {"helper": "echo mention"}})
            calls.clear()
            fired = watcher.handle_group(msg, "123")
            check("user message runs channel", fired, ["channel:123"])
            check("channel cmd", calls[0]["cmd"], ["sh", "-c", "echo chan"])
            check("channel stdin", calls[0]["input"], b"hello")
            check("channel env", (calls[0]["env"].get("DISCORD_CHANNEL"),
                                  calls[0]["env"].get("DISCORD_MSG_ID"),
                                  calls[0]["env"].get("DISCORD_AUTHOR"),
                                  calls[0]["env"].get("DISCORD_REPLY_TO"),
                                  calls[0]["env"].get("DISCORD_REPLY_TEXT"),
                                  calls[0]["env"].get("DISCORD_MENTION")),
                  ("123", "7", "duskyelf", "none", "", ""))
            check("channel timeout", calls[0]["timeout"], 120)

            ref_msg = _NS(id="8", content="hi", attachments=[],
                          reference=_NS(message_id="99"),
                          reply_text="you accidentally replied in the group channel",
                          author=_NS(id=111, bot=False, name="duskyelf"),
                          webhook_id=None)
            calls.clear()
            watcher.handle_group(ref_msg, "123")
            check("reply_to passes through",
                  calls[0]["env"].get("DISCORD_REPLY_TO"), "99")
            check("the replied-to text passes through",
                  calls[0]["env"].get("DISCORD_REPLY_TEXT"),
                  "you accidentally replied in the group channel")
            calls.clear()
            watcher.handle_group(_NS(id="9", content="hi", attachments=[],
                                    reference=None,
                                    author=_NS(id=111, bot=False, name="duskyelf"),
                                    webhook_id=None), "123")
            check("no reply passes empty reply text",
                  calls[0]["env"].get("DISCORD_REPLY_TEXT"), "")
            check("the author is a name, never an id",
                  calls[0]["env"].get("DISCORD_AUTHOR"), "duskyelf")

            calls.clear()
            fired = watcher.handle_group(_NS(id="16", content="@helper hi",
                                            attachments=[], reference=None,
                                            author=_NS(id=111, bot=False),
                                            webhook_id=None), "123")
            check("user message runs channel and mention",
                  fired, ["channel:123", "mention:helper"])
            check("user message runs both commands", len(calls), 2)

            non_user = _NS(id="11", content="hello", attachments=[],
                           reference=None, author=_NS(id=999, bot=False),
                           webhook_id=None)
            calls.clear()
            watcher.handle_group(non_user, "123")
            check("non-user never triggers", list(calls), [])

            # Webhook and bot posts wake other bots by mention, never the
            # channel command, and never themselves.
            mentions = {"helper": "echo mention", "bots": "echo bots"}
            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": mentions})

            def _post(msg_id, content, name, webhook_id):
                return _NS(id=msg_id, content=content, attachments=[],
                           reference=None,
                           author=_NS(id=222, name=name, bot=True),
                           webhook_id=webhook_id)

            for label, post, want in [
                ("webhook mention", _post("9", "@helper hi", "bots", "w1"),
                 ["helper"]),
                ("webhook self mention",
                 _post("17", "@bots hi @helper", "bots", "w1"), ["helper"]),
                ("webhook unknown mention",
                 _post("18", "@ghost hi", "bots", "w1"), []),
                ("bot author mention", _post("19", "@helper hi", "taskie", None),
                 ["helper"]),
            ]:
                calls.clear()
                fired = watcher.handle_group(post, "123")
                check(label, fired, [f"mention:{name}" for name in want])
                check(f"{label} runs mentions only",
                      [c["cmd"] for c in calls],
                      [["sh", "-c", mentions[name]] for name in want])
                check(f"{label} env",
                      [c["env"].get("DISCORD_MENTION") for c in calls], want)

            # Discord matches a typed mention without regard to case while
            # the registry key keeps the bot's own casing.
            check("mention lookup keeps the exact key",
                  tool.mention_command({"superbot": "echo sb"}, "superbot"),
                  ("superbot", "echo sb"))
            check("mention lookup folds the typed case",
                  tool.mention_command({"superbot": "echo sb"}, "SuperBot"),
                  ("superbot", "echo sb"))
            check("mention lookup settles a folded draw by name",
                  tool.mention_command({"bbb": "echo b", "AAA": "echo a"}, "aAa"),
                  ("AAA", "echo a"))
            check("mention lookup misses",
                  tool.mention_command({"superbot": "echo sb"}, "ghost"),
                  (None, None))
            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": {"superbot": "echo superbot"}})
            calls.clear()
            fired = watcher.handle_group(
                _post("22", "@SuperBot hi", "taskie", None), "123")
            check("a differently cased mention still fires", fired,
                  ["mention:superbot"])
            check("the typed mention reaches its command",
                  [c["env"].get("DISCORD_MENTION") for c in calls],
                  ["SuperBot"])
            tool.save_routes({"channels": {
                "123": {"bots": ["superbot"], "kind": "group",
                        "name": "team"}}, "bots": {}})
            calls.clear()
            fired = watcher.handle_group(_NS(id="23", content="@SuperBot hi",
                                            attachments=[], reference=None,
                                            author=_NS(id=111, bot=False,
                                                       name="duskyelf"),
                                            webhook_id=None), "123")
            check("a folded mention in the fan-out is skipped", fired,
                  ["channel:123"])
            if os.path.exists(tool.routes_path()):
                os.remove(tool.routes_path())
            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": mentions})

            # A mention inside a channel the fan-out already reached is the
            # same wake twice, so the channel command stands in for it.
            tool.save_routes({"channels": {
                "123": {"bots": ["helper", "bots"], "kind": "group",
                        "name": "team"}}, "bots": {}})
            calls.clear()
            fired = watcher.handle_group(_NS(id="20", content="@helper hi",
                                            attachments=[], reference=None,
                                            author=_NS(id=111, bot=False,
                                                       name="duskyelf"),
                                            webhook_id=None), "123")
            check("a mention already in the fan-out is skipped", fired,
                  ["channel:123"])
            check("the fan-out alone ran", [c["cmd"] for c in calls],
                  [["sh", "-c", "echo chan"]])
            checks_cover = tool.channel_members("123")
            check("the channel members are the bots in routes", checks_cover,
                  ["helper", "bots"])
            check("an unknown channel has no members",
                  tool.channel_members("999"), [])
            # A mention of a bot outside the channel still runs on its own.
            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": {"helper": "echo mention",
                                             "bot-manager": "echo outside"}})
            calls.clear()
            fired = watcher.handle_group(_NS(id="21", content="@bot-manager hi",
                                            attachments=[], reference=None,
                                            author=_NS(id=111, bot=False,
                                                       name="duskyelf"),
                                            webhook_id=None), "123")
            check("a mention outside the channel still runs", fired,
                  ["channel:123", "mention:bot-manager"])
            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": mentions})
            # Back to no routes at all, which is what the rest of the run
            # expects when it asserts the channel has no members.
            if os.path.exists(tool.routes_path()):
                os.remove(tool.routes_path())

            # One stderr line per message: ids, what ran, what was skipped,
            # and never the message text.
            tool.Watcher.log_fanout = real_fanout

            def _logged(msg):
                buf = io.StringIO()
                with contextlib.redirect_stderr(buf):
                    watcher.handle_group(msg, "123")
                return buf.getvalue()

            logged = _logged(_NS(id="30", content="zzbodyzz @helper hi",
                                 attachments=[], reference=None,
                                 author=_NS(id=111, bot=False), webhook_id=None))
            check("user fanout logs one line", len(logged.splitlines()), 1)
            check("user fanout log has ids",
                  ("channel=123" in logged, "msg=30" in logged), (True, True))
            check("user fanout log has what ran",
                  "ran=channel:123,mention:helper" in logged, True)
            check("user fanout log hides the text", "zzbodyzz" in logged, False)

            logged = _logged(_post("31", "zzbodyzz @bots @ghost @helper",
                                   "bots", "w1"))
            check("bot fanout logs one line", len(logged.splitlines()), 1)
            check("bot fanout log has ids",
                  ("channel=123" in logged, "msg=31" in logged), (True, True))
            check("bot fanout log has what ran",
                  "ran=mention:helper" in logged, True)
            check("bot fanout log gives skip reasons",
                  ("channel command (bot post)" in logged,
                   "self mention bots" in logged,
                   "unknown mentions 1" in logged), (True, True, True))
            check("bot fanout log hides the text", "zzbodyzz" in logged, False)

            # An unregistered mention name is body text, so only its count
            # reaches the journal.
            logged = _logged(_post("33", "@user:hunter2 @nodename hi",
                                   "bots", "w1"))
            check("unknown names stay out of the log",
                  ("hunter2" in logged, "nodename" in logged), (False, False))
            check("unknown names counted", "unknown mentions 2" in logged, True)

            # A bot mentioning itself is a self mention even when its own
            # name is not registered.
            tool.save_registry({"channels": {}, "mentions": {"helper": "echo m"}})
            logged = _logged(_post("34", "@bots hi", "bots", "w1"))
            check("unregistered self mention named",
                  ("self mention bots" in logged, "unknown mentions" in logged),
                  (True, False))
            check("self mention runs nothing", "ran=none" in logged, True)
            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": mentions})

            tool.Watcher.log_fanout = lambda *args: None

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
            calls.clear()
            first_fired = watcher.handle_group(_NS(id="14", content="@one hi",
                                                  attachments=[], reference=None,
                                                  author=_NS(id=111, bot=False),
                                                  webhook_id=None), "111")
            group_fired = watcher.handle_group(_NS(id="15", content="@two hi",
                                                    attachments=[], reference=None,
                                                    author=_NS(id=111, bot=False),
                                                    webhook_id=None), "456")
            check("mention fires in one channel", first_fired, ["mention:one"])
            check("mention fires in any channel", group_fired, ["mention:two"])

            tool.save_registry({"channels": {"123": "echo fail"},
                                "mentions": {"helper": "echo m"}})

            def _fail_run(cmd, input=None, env=None, timeout=None,
                          stdout=None, stderr=None):
                calls.append({"cmd": cmd, "env": dict(env or {})})
                return _NS(returncode=1)

            tool.subprocess.run = _fail_run
            tool.Watcher.log_fanout = real_fanout
            fail_watcher = tool.Watcher(111)
            calls.clear()
            buf = io.StringIO()
            with contextlib.redirect_stderr(buf):
                fired = fail_watcher.handle_group(
                    _NS(id="20", content="@helper hi", attachments=[],
                        reference=None, author=_NS(id=111, bot=False),
                        webhook_id=None), "123")
            logged = buf.getvalue()
            check("failing run logs one line per command",
                  len([line for line in logged.splitlines()
                       if "command failed" in line]), 2)
            check("failing run still tries mention", len(calls), 2)
            check("failed commands logged as failed",
                  ("failed=channel:123,mention:helper" in logged,
                   "ran=none" in logged), (True, True))
            tool.Watcher.log_fanout = lambda *args: None

            def _boom(cmd, input=None, env=None, timeout=None,
                      stdout=None, stderr=None):
                raise TimeoutError("timed out")

            tool.subprocess.run = _boom
            boom_watcher = tool.Watcher(111)
            buf = io.StringIO()
            with contextlib.redirect_stderr(buf):
                boom_watcher.handle_group(_NS(id="21", content="hi", attachments=[],
                                             reference=None,
                                             author=_NS(id=111, bot=False),
                                             webhook_id=None), "123")
            check("timeout logs one line",
                  "command failed" in buf.getvalue(), True)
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
            # The channel names bot-cli addresses are resolved here, beside
            # the routing data, so labels and commands cannot disagree.
            tool.save_routes({"channels": {
                "123": {"bots": ["bots"], "kind": "bot", "name": "bot-manager"},
                "124": {"bots": [], "kind": "group", "name": "taskie"}},
                "bots": {}})
            check("routes channels carry readable names",
                  tool.handle_request({"op": "routes.channels"})["channels"],
                  {"123": {"name": "bot-manager", "kind": "bot", "bots": ["bots"]},
                   "124": {"name": "taskie", "kind": "group", "bots": []}})
            check("a channel without a stored name falls back",
                  tool.channels_answer({"channels": {
                      "9": {"bots": ["helper"], "kind": "bot"}}}),
                  {"9": {"name": "helper", "kind": "bot", "bots": ["helper"]}})
            check("the bots bot channel falls back to bot-manager",
                  tool.channels_answer({"channels": {
                      "9": {"bots": ["bots"], "kind": "bot"}}})["9"]["name"],
                  "bot-manager")
            check("non-object request", tool.handle_request([1])["error"],
                  "discord: the request was not an object")
            check("unknown op", tool.handle_request({"op": "watch"})["error"],
                  "discord: unknown op 'watch'")
    finally:
        tool.subprocess.run = _orig_run
        tool.Watcher.log_fanout = _orig_log_fanout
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
    check("reply on a bot channel carries a code", tool.handle_request(
        {"op": "send", "text": "hi", "files": [], "channel": "123",
         "reply_to": "42"}),
        {"ok": False,
         "error": "discord: reply_to is not supported on bot channels",
         "code": "reply_unsupported"})
    check("reply context rejects a word id", tool.handle_request(
        {"op": "reply.context", "channel": "123", "reply_to": "soon"}),
        {"ok": False, "error": "discord: reply_to must be a message id"})
    check("reply context rejects a bad channel", tool.handle_request(
        {"op": "reply.context", "channel": "general", "reply_to": "42"}),
        {"ok": False, "error": "discord: channel must be a channel id"})

    _orig_read_keys = tool.read_keys
    _orig_run_gateway = tool.run_gateway
    try:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DISCORD_STATE"] = tmp
            tool.read_keys = lambda: ("tok", "111")

            def use_fake(client):
                tool.run_gateway = lambda make_coro: asyncio.run(make_coro(client))

            fake = FakeClient(channels={})
            use_fake(fake)

            check("send without channel refused", tool.handle_request(
                {"op": "send", "text": "hi", "files": []}),
                {"ok": False, "error": "discord: channel needs an id"})
            check("read without channel refused", tool.handle_request(
                {"op": "read", "limit": 10}),
                {"ok": False, "error": "discord: channel needs an id"})
            check("no baseline file written", any(
                name in ("last_id", "dm_channel") for name in os.listdir(tmp)),
                False)
            check("no DM helpers on watcher",
                  hasattr(tool.Watcher(111), "handle_user"), False)

            watcher = tool.Watcher(111)
            client = tool.WatchClient(watcher)
            check("watch client has no catch_up",
                  hasattr(client, "catch_up"), False)
            called = []
            async def _fail_fetch(user_id):
                called.append(user_id)
                raise AssertionError("must not resolve the user")
            client.fetch_user = _fail_fetch
            buf = io.StringIO()
            with contextlib.redirect_stderr(buf):
                asyncio.run(client.on_ready())
            check("ready marks listening", watcher.listening, True)
            check("ready resolves nobody", list(called), [])
            check("ready announces guilds", "guilds" in buf.getvalue(), True)

            tool.save_registry({"channels": {"123": "echo chan"},
                                "mentions": {} })
            ran = []
            orig_run_one = tool.Watcher.run_one
            def _record(self, command, text, channel_id, *rest, **kw):
                ran.append((command, text, str(channel_id)))
                return True
            tool.Watcher.run_one = _record
            guild_watcher = tool.Watcher(111)
            guild_client = tool.WatchClient(guild_watcher)
            async def _direct(fn, *arg):
                return fn(*arg)
            guild_client.guarded = _direct
            guild_client._connection = _NS(user=None)
            good = _NS(id="77", content="hello",
                        channel=_NS(id="123"), attachments=[],
                        reference=None, author=_NS(id=111, bot=False, name="duskyelf"),
                        webhook_id=None)
            buf = io.StringIO()
            with contextlib.redirect_stderr(buf):
                asyncio.run(guild_client.route_message(good))
            check("guild message dispatches to run_for", list(ran),
                  [("echo chan", "hello", "123")])

            # A reply carries the text it answers: the gateway copy when it is
            # there, a fetch of the reference when it is not, and nothing when
            # the fetch fails.
            async def _reply_text(message):
                return await guild_client.reply_text_of(message, message.channel)
            reply = _NS(id="79", content="sorry",
                        channel=_NS(id="123"), attachments=[],
                        reference=_NS(message_id="99"),
                        referenced_message=_NS(id="99", content="you replied in the group"),
                        author=_NS(id=111, bot=False, name="duskyelf"),
                        webhook_id=None)
            check("a reply quotes the gateway copy",
                  asyncio.run(_reply_text(reply)), "you replied in the group")
            fetched = []

            class _FetchingChannel:
                def __init__(self, fail=False):
                    self.fail = fail
                async def fetch_message(self, message_id):
                    fetched.append(message_id)
                    if self.fail:
                        raise RuntimeError("HTTP 404")
                    return _NS(id=message_id, content="the original text")

            reply.channel = _FetchingChannel()
            reply.referenced_message = None
            fetched.clear()
            check("a reply fetches the reference it cannot see",
                  asyncio.run(_reply_text(reply)), "the original text")
            check("the fetch asks for the reference id", list(fetched), [99])
            reply.channel = _FetchingChannel(fail=True)
            check("a reply that cannot be fetched quotes nothing",
                  asyncio.run(_reply_text(reply)), "")
            plain = _NS(id="80", content="hello", channel=_NS(id="123"),
                        attachments=[], reference=None,
                        referenced_message=None,
                        author=_NS(id=111, bot=False, name="duskyelf"),
                        webhook_id=None)
            check("a plain message quotes nothing",
                  asyncio.run(_reply_text(plain)), "")
            check("guild message logs its fanout",
                  ("channel=123" in buf.getvalue(),
                   "msg=77" in buf.getvalue()), (True, True))
            ran.clear()
            guild_client._connection = _NS(user=_NS(id=999))
            own = _NS(id="78", content="hello",
                       channel=_NS(id="123"), attachments=[],
                       reference=None, author=_NS(id=999, bot=False),
                       webhook_id=None)
            asyncio.run(guild_client.route_message(own))
            check("own message never dispatches", list(ran), [])
            tool.Watcher.run_one = orig_run_one

            other = FakeChannel(123, messages=[
                FakeMessage(6, content="second"),
                FakeMessage(5, content="hello",
                            attachments=[FakeAttachment("pic.png", "image/png", b"PNGDATA"),
                                         FakeAttachment("note.txt", "text/plain", b"x")]),
            ])
            fake.channels["123"] = other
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
            # A bot's post carries its readable name, the same name a
            # forward line would show, never "?".
            bots_channel = FakeChannel(126, messages=[
                FakeMessage(11, content="@taskie go",
                            author=FakeAuthor(name="taskie")),
            ])
            fake.channels["126"] = bots_channel
            check("a bot post reads with its name",
                  tool.handle_request({"op": "read", "limit": 10,
                                       "channel": "126"})["lines"],
                  ["[11] taskie 2026-12-07T00:00:00+00:00 (reply to none): @taskie go"])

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

            guild_id = "1579463152360497155"
            channel_id = "1579759082838036560"
            target = "1579808191552950314"
            jump = (f"https://discord.com/channels/{guild_id}/"
                    f"{channel_id}/{target}")
            source = ("ohhh --reply-to doesn't work\n"
                      "Hmmm.. webhooks can't reply ? need bot for that huh")
            saved_guild = os.environ.get("DISCORD_GUILD_ID")
            try:
                os.environ.pop("DISCORD_GUILD_ID", None)
                context_channel = FakeChannel(channel_id, messages=[
                    FakeMessage(int(target), content=source,
                                guild=_NS(id=guild_id)),
                ])
                fake.channels[channel_id] = context_channel
                reply = tool.handle_request({"op": "reply.context",
                                             "channel": channel_id,
                                             "reply_to": target})
                check("reply context returns text and jump url", reply,
                      {"ok": True, "text": source, "url": jump})
                check("reply context asks for one message",
                      context_channel.history_kwargs["limit"], 1)
                check("reply context asks just before the target",
                      context_channel.history_kwargs["before"].id, int(target) + 1)

                blank_channel = FakeChannel(127, messages=[
                    FakeMessage(8, content=None, guild=_NS(id=guild_id)),
                ])
                fake.channels["127"] = blank_channel
                check("reply context invents no text",
                      tool.handle_request({"op": "reply.context", "channel": "127",
                                           "reply_to": "8"}),
                      {"ok": True, "text": "",
                       "url": f"https://discord.com/channels/{guild_id}/127/8"})

                no_guild = FakeChannel(128, messages=[FakeMessage(10, content="hi")])
                fake.channels["128"] = no_guild
                check("reply context without a guild has no url",
                      tool.handle_request({"op": "reply.context", "channel": "128",
                                           "reply_to": "10"}),
                      {"ok": True, "text": "hi", "url": ""})

                os.environ["DISCORD_GUILD_ID"] = guild_id
                check("reply context misses an absent id",
                      tool.handle_request({"op": "reply.context",
                                           "channel": channel_id,
                                           "reply_to": "9"}),
                      {"ok": True, "text": "",
                       "url": f"https://discord.com/channels/{guild_id}/{channel_id}/9"})
                history_errors = io.StringIO()
                with contextlib.redirect_stderr(history_errors):
                    unavailable = tool.handle_request({"op": "reply.context",
                                                       "channel": "999",
                                                       "reply_to": "5"})
                check("reply context degrades when history fails", unavailable,
                      {"ok": True, "text": "",
                       "url": f"https://discord.com/channels/{guild_id}/999/5"})
                check("failed history says why",
                      history_errors.getvalue().startswith("discord: cannot read reply context:"),
                      True)
                check("failed history warning is one line",
                      len(history_errors.getvalue().strip().splitlines()), 1)
                check("reply context accepts leading zeroes",
                      tool.handle_request({"op": "reply.context",
                                           "channel": channel_id,
                                           "reply_to": f"000{target}"}),
                      {"ok": True, "text": source, "url": jump})
            finally:
                if saved_guild is None:
                    os.environ.pop("DISCORD_GUILD_ID", None)
                else:
                    os.environ["DISCORD_GUILD_ID"] = saved_guild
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
            check("existing webhook saves its url by channel",
                  tool.load_webhooks(),
                  {"channels": {"55": {"helper": "https://example.test/helper"}},
                   "names": {}})
            avatar_b64 = base64.b64encode(make_png()).decode("ascii")
            check("existing webhook gains a new avatar in place",
                  tool.provision_ensure_webhook("55", "helper", avatar_b64), "71")
            check("existing webhook avatar updated",
                  hook_channel._webhooks[0].avatar, make_png())
            check("existing webhook edits once", hook_channel._webhooks[0].edits,
                  [make_png()])
            check("same avatar returns the same id",
                  tool.provision_ensure_webhook("55", "helper", avatar_b64), "71")
            check("same avatar does not edit again",
                  len(hook_channel._webhooks[0].edits), 1)
            check("created webhook returns its id",
                  tool.provision_ensure_webhook("55", "newbot", avatar_b64), "700")
            check("created webhook sets the avatar at creation",
                  hook_channel.created_webhooks[0].avatar, make_png())
            check("created webhook saves its url by channel",
                  tool.load_webhooks()["channels"]["55"]["newbot"],
                  "https://example.test/newbot")
            check("webhook avatar reads back",
                  tool.provision_webhook_avatar("55", "helper"), avatar_b64)
            check("missing webhook avatar is None",
                  tool.provision_webhook_avatar("55", "absent"), None)
            # The same bot in another channel keeps its own webhook, the
            # bug where a group overwrote the bot channel.
            other_channel = FakeChannel(66, webhooks=[
                FakeWebhook(73, "helper", "https://example.test/group-helper"),
            ])
            fake.channels["66"] = other_channel
            tool.provision_ensure_webhook("66", "helper", avatar_b64)
            check("bot channel webhook is not replaced",
                  tool.load_webhooks()["channels"]["55"]["helper"],
                  "https://example.test/helper")
            check("group webhook is stored separately",
                  tool.load_webhooks()["channels"]["66"]["helper"],
                  "https://example.test/group-helper")
            # A name-only entry that is the same webhook becomes stale once
            # the channel entry exists; one for another url is kept.
            tool.save_webhooks({"channels": {},
                                "names": {"helper": "https://example.test/helper"}})
            tool.provision_ensure_webhook("55", "helper", None)
            check("matching legacy entry is dropped", tool.load_webhooks(),
                  {"channels": {"55": {"helper": "https://example.test/helper"}},
                   "names": {}})
            tool.save_webhooks({"channels": {},
                                "names": {"helper": "https://example.test/elsewhere"}})
            tool.provision_ensure_webhook("55", "helper", None)
            check("different legacy entry is kept",
                  tool.load_webhooks()["names"],
                  {"helper": "https://example.test/elsewhere"})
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

            tool.save_webhooks({"channels": {"55": {
                                    "helper": "https://example.test/helper",
                                    "newbot": "https://example.test/newbot"}},
                                "names": {"helper": "https://example.test/helper",
                                          "other": "https://example.test/other"}})
            hook_channel._webhooks.append(FakeWebhook(72, "other", "https://example.test/other"))
            tool.provision_delete_webhook("55", "helper")
            check("delete webhook removes it",
                  [(hook.name, hook.deleted) for hook in hook_channel._webhooks],
                  [("helper", True), ("newbot", False), ("other", False)])
            check("delete webhook drops only its channel entry",
                  tool.load_webhooks(),
                  {"channels": {"55": {"newbot": "https://example.test/newbot"}},
                   "names": {"other": "https://example.test/other"}})
            tool.provision_delete_webhook("404", "other")
            check("delete webhook on a missing channel keeps the legacy fallback",
                  tool.load_webhooks(),
                  {"channels": {"55": {"newbot": "https://example.test/newbot"}},
                   "names": {"other": "https://example.test/other"}})
            # Renaming a channel edits the Discord name and reports the old
            # one, so a rollback can put it back.
            rename_channel = FakeChannel(77, name="bot-manager")
            fake.channels["77"] = rename_channel
            check("rename channel returns the old name",
                  tool.provision_rename_channel("77", "superbot"),
                  "bot-manager")
            check("rename channel edits the name",
                  rename_channel.name, "superbot")
            check("rename channel with the same name is a no-op",
                  tool.provision_rename_channel("77", "superbot"), "superbot")
            check("rename channel slugifies",
                  tool.provision_rename_channel("77", "Super Bot"), "superbot")
            check("rename channel stores the slug", rename_channel.name,
                  "super-bot")
            for bad in ("!!!", "   "):
                try:
                    tool.provision_rename_channel("77", bad)
                    line = ""
                except Exception as exc:  # noqa: BLE001
                    line = str(exc)
                check(f"rename channel {bad!r} is one line", line,
                      "discord: channel name is empty")
            try:
                tool.provision_rename_channel("404", "superbot")
                line = ""
            except Exception as exc:  # noqa: BLE001
                line = str(exc)
            check("rename channel on a missing channel names it", line,
                  "discord: unknown channel 404")
            check("rename channel blanks the id", tool.handle_request(
                {"op": "provision.rename_channel", "channel": " ",
                 "name": "superbot"}),
                {"ok": False, "error": "discord: channel needs an id"})
            check("rename channel blanks the name", tool.handle_request(
                {"op": "provision.rename_channel", "channel": "77",
                 "name": "  "}),
                {"ok": False, "error": "discord: channel name is empty"})
            check("rename channel answers the old name", tool.handle_request(
                {"op": "provision.rename_channel", "channel": "77",
                 "name": "superbot"}),
                {"ok": True, "old_name": "super-bot"})
            # Renaming a bot entry edits the webhook in place, so the stored
            # URL survives, and a stale duplicate never stays behind.
            hook_channel = FakeChannel(78, name="superbot", webhooks=[
                FakeWebhook(71, "bots", "https://example.test/bots"),
            ])
            fake.channels["78"] = hook_channel
            tool.save_webhooks({"channels": {"78": {
                                    "bots": "https://example.test/bots"}},
                                "names": {}})
            check("rename entry returns the hook id",
                  tool.provision_rename_webhook("78", "bots", "superbot"),
                  "71")
            check("rename entry edits the name",
                  hook_channel._webhooks[0].name, "superbot")
            check("rename entry moves the stored url", tool.load_webhooks(),
                  {"channels": {"78": {
                      "superbot": "https://example.test/bots"}},
                   "names": {}})
            hook_channel._webhooks.append(
                FakeWebhook(72, "bots", "https://example.test/dup"))
            tool.save_webhooks({"channels": {"78": {
                                    "bots": "https://example.test/bots"}},
                                "names": {}})
            tool.provision_rename_webhook("78", "bots", "superbot")
            check("rename entry drops the stale duplicate",
                  [(hook.name, hook.deleted) for hook in hook_channel._webhooks],
                  [("superbot", True), ("superbot", False)])
            check("rename entry keeps the survivor url", tool.load_webhooks(),
                  {"channels": {"78": {
                      "superbot": "https://example.test/dup"}},
                   "names": {}})
            fake.channels["80"] = FakeChannel(80, webhooks=[])
            try:
                tool.provision_rename_webhook("80", "ghost", "superbot")
                line = ""
            except Exception as exc:  # noqa: BLE001
                line = str(exc)
            check("rename entry on a missing name names it", line,
                  "discord: unknown webhook 'ghost'")
            # A past ensure that already made the new name adopts it, so a
            # retry after a half-moved rename still lands.
            adopt_channel = FakeChannel(79, webhooks=[
                FakeWebhook(73, "superbot", "https://example.test/sb"),
            ])
            fake.channels["79"] = adopt_channel
            tool.save_webhooks({"channels": {}, "names": {}})
            check("rename entry adopts the made name",
                  tool.provision_rename_webhook("79", "bots", "superbot"),
                  "73")
            check("rename entry stores the adopted url", tool.load_webhooks(),
                  {"channels": {"79": {
                      "superbot": "https://example.test/sb"}},
                   "names": {}})
            check("rename entry blanks the channel", tool.handle_request(
                {"op": "provision.rename_webhook", "channel": "general",
                 "old_name": "bots", "new_name": "superbot"}),
                {"ok": False, "error": "discord: channel must be a channel id"})
            check("rename entry blanks the old name", tool.handle_request(
                {"op": "provision.rename_webhook", "channel": "78",
                 "old_name": "  ", "new_name": "superbot"}),
                {"ok": False,
                 "error": "discord: webhook old name needs a name"})
            check("rename entry blanks the new name", tool.handle_request(
                {"op": "provision.rename_webhook", "channel": "78",
                 "old_name": "bots", "new_name": "  "}),
                {"ok": False,
                 "error": "discord: webhook new name needs a name"})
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
            tool.save_webhooks({"channels": {"123": {
                                    "helper": "https://discord.com/api/webhooks/1/abc"}},
                                "names": {}})
            orig_from_url = discord.Webhook.from_url
            sent_hook = FakeWebhook(800, "helper", "https://discord.com/api/webhooks/1/abc")
            group_hook = FakeWebhook(801, "helper", "https://discord.com/api/webhooks/2/def")
            hooks_by_url = {sent_hook.url: sent_hook, group_hook.url: group_hook}
            discord.Webhook.from_url = lambda url, **kwargs: hooks_by_url.get(url, sent_hook)
            try:
                reply = tool.handle_request({"op": "send", "text": "hi", "files": [],
                                             "channel": "123"})
                check("routed send answers with the id", reply, {"ok": True, "id": "800"})
                check("routed send overrides the username",
                      list(sent_hook.sent), [{"content": "hi", "username": "Helper", "files": []}])
                # The same bot in a group has its own webhook. A send for the
                # group must never use the bot channel's webhook.
                bot_config = {"display_name": "Helper", "project": "proj",
                              "title": "desk", "idle_seconds": 600}
                tool.save_routes({"channels": {
                                      "123": {"bots": ["helper"], "kind": "bot"},
                                      "124": {"bots": ["helper"], "kind": "group"}},
                                  "bots": {"helper": bot_config}})
                tool.save_webhooks({"channels": {
                                        "123": {"helper": sent_hook.url},
                                        "124": {"helper": group_hook.url}},
                                    "names": {}})
                sent_hook.sent.clear()
                group_hook.sent.clear()
                check("group send answers",
                      tool.route_send("124", None, "group hi", []),
                      {"ok": True, "id": "800"})
                check("group send uses the group webhook",
                      [m["content"] for m in group_hook.sent], ["group hi"])
                check("group send leaves the bot channel alone", list(sent_hook.sent), [])
                # Old name-only entries still deliver until re-provisioned.
                tool.save_webhooks({"channels": {},
                                    "names": {"helper": sent_hook.url}})
                sent_hook.sent.clear()
                check("legacy name-only entry still delivers",
                      tool.route_send("123", None, "legacy", []),
                      {"ok": True, "id": "800"})
                check("legacy send uses the name webhook",
                      sent_hook.sent[-1]["content"], "legacy")
                # A channel entry wins over the same bot's legacy entry.
                tool.save_webhooks({"channels": {"123": {"helper": group_hook.url}},
                                    "names": {"helper": sent_hook.url}})
                group_hook.sent.clear()
                tool.route_send("123", None, "channel wins", [])
                check("channel entry wins over legacy",
                      [m["content"] for m in group_hook.sent], ["channel wins"])
                tool.save_routes({"channels": {"123": {"bots": ["helper"], "kind": "bot"}},
                                  "bots": {"helper": bot_config}})
                tool.save_webhooks({"channels": {
                                        "123": {"helper": sent_hook.url}},
                                    "names": {}})
                sent_hook.sent.clear()
                check("direct webhook send answers",
                      tool.post_webhook("https://discord.com/api/webhooks/1/abc",
                                        "", "yo"), "800")
                check("direct webhook send keeps no username",
                      sent_hook.sent[-1], {"content": "yo", "username": None, "files": []})
                with open(os.path.join(tmp, "a.txt"), "wb") as handle:
                    handle.write(b"hello-one")
                with open(os.path.join(tmp, "b.bin"), "wb") as handle:
                    handle.write(b"hello-two")
                sent_hook.sent.clear()
                reply = tool.route_send("123", None, "hi",
                                          [os.path.join(tmp, "a.txt")])
                check("webhook send with one file answers", reply, {"ok": True, "id": "800"})
                check("webhook send with one file posts name and bytes",
                      sent_hook.sent[-1]["files"], [("a.txt", b"hello-one")])
                sent_hook.sent.clear()
                reply = tool.route_send("123", None, "hi",
                                          [os.path.join(tmp, "a.txt"),
                                           os.path.join(tmp, "b.bin")])
                check("webhook send with two files answers", reply, {"ok": True, "id": "800"})
                check("webhook send with two files posts names and bytes",
                      sent_hook.sent[-1]["files"],
                      [("a.txt", b"hello-one"), ("b.bin", b"hello-two")])
                gateway_calls = []
                counting_run = tool.run_gateway
                def _counting(make_coro):
                    gateway_calls.append(True)
                    return counting_run(make_coro)
                tool.run_gateway = _counting
                try:
                    missing = os.path.join(tmp, "nope.txt")
                    reply = tool.route_send("123", None, "hi", [missing])
                finally:
                    tool.run_gateway = counting_run
                check("missing file refuses", reply["ok"], False)
                check("missing file names the path", missing in reply["error"], True)
                check("missing file is one line", "\n" not in reply["error"], True)
                check("missing file makes no gateway call", gateway_calls, [])
                sent_hook.sent.clear()
                reply = tool.route_send("123", None, "hi", [])
                check("text-only webhook send answers", reply, {"ok": True, "id": "800"})
                check("text-only webhook sends unchanged",
                      sent_hook.sent[-1], {"content": "hi", "username": "Helper", "files": []})

                # The reply clock bots.py reads to wake a bot with fresh
                # context: written after a post that reached Discord, never
                # after one that did not.
                class FakeClock:
                    def __init__(self, now):
                        self.now = now
                    def time(self):
                        return self.now

                real_time = tool.time
                clock = FakeClock(5000.0)
                tool.time = clock
                try:
                    if os.path.exists(os.path.join(tmp, "replies.json")):
                        os.remove(os.path.join(tmp, "replies.json"))
                    check("no reply clock before a send", tool.load_replies(), {})
                    tool.route_send("123", None, "clocked", [])
                    check("a posted reply records its time",
                          tool.load_replies(), {"helper": 5000.0})
                    # bots.load_replies reads this exact shape: a bot name to a
                    # plain epoch number, never milliseconds.
                    with open(os.path.join(tmp, "replies.json"), encoding="utf-8") as handle:
                        check("the clock file bots.py reads is plain epoch seconds",
                              json.load(handle), {"helper": 5000.0})
                    clock.now = 5300.0
                    tool.save_routes({"channels": {"123": {"bots": ["helper"], "kind": "bot"},
                                                   "124": {"bots": ["other"], "kind": "bot"}},
                                      "bots": {"helper": {"display_name": "Helper",
                                                         "project": "proj", "title": "desk",
                                                         "idle_seconds": 600},
                                               "other": {"display_name": "Other",
                                                         "project": "proj", "title": "desk",
                                                         "idle_seconds": 600}}})
                    tool.save_webhooks({"channels": {
                                            "123": {"helper": "https://discord.com/api/webhooks/1/abc"},
                                            "124": {"other": "https://discord.com/api/webhooks/2/abc"}},
                                        "names": {}})
                    tool.route_send("124", None, "other clock", [])
                    check("each bot keeps its own reply time",
                          tool.load_replies(), {"helper": 5000.0, "other": 5300.0})
                    # The IPC server answers on several threads, so two posts
                    # can land together. Neither stamp may drop the other.
                    tool.save_replies({})
                    barrier = threading.Barrier(2)

                    def stamp(name):
                        barrier.wait()
                        tool.mark_reply(name, 6000.0)

                    stampers = [threading.Thread(target=stamp, args=(who,))
                                for who in ("first", "second")]
                    for thread in stampers:
                        thread.start()
                    for thread in stampers:
                        thread.join()
                    check("concurrent posts keep both reply times",
                          tool.load_replies(), {"first": 6000.0, "second": 6000.0})
                    tool.save_replies({"helper": 5000.0, "other": 5300.0})
                    orig_post = tool.post_webhook

                    def boom(*_args, **_kwargs):
                        raise tool.DiscordFailed("discord: the post was refused")

                    tool.post_webhook = boom
                    try:
                        refused = tool.route_send("123", None, "nope", [])
                    finally:
                        tool.post_webhook = orig_post
                    check("a refused post records nothing",
                          (refused["ok"], tool.load_replies()["helper"]), (False, 5000.0))
                    orig_save = tool.save_replies

                    def unwritable(_replies, _path=None):
                        raise OSError("read-only")

                    tool.save_replies = unwritable
                    try:
                        with contextlib.redirect_stderr(io.StringIO()):
                            still_sent = tool.route_send("123", None, "unclocked", [])
                    finally:
                        tool.save_replies = orig_save
                    check("an unrecorded reply still sends",
                          still_sent, {"ok": True, "id": "800"})
                    with open(os.path.join(tmp, "replies.json"), "w", encoding="utf-8") as handle:
                        handle.write("nope")
                    check("corrupt reply clock loads empty", tool.load_replies(), {})
                finally:
                    tool.time = real_time
            finally:
                discord.Webhook.from_url = orig_from_url
            check("corrupt webhooks load empty",
                  (lambda: (open(os.path.join(tmp, "webhooks.json"), "w").write("nope"),
                             tool.load_webhooks())[1])(),
                  {"channels": {}, "names": {}})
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
