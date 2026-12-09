#!/usr/bin/env python3
"""Tests for the bots CLI over the abstract backend, stdlib only, no network.

    python3 tooling/tests/test-bots.py

Every case points DISCORD_STATE and BOTS_DIR at temp dirs and injects a fake
backend plus fake threads recording calls and returning canned answers, and a
fake avatar tool writing deterministic bytes for each name and variant. Covers
create provisioning then starting a thread then registering both commands plus routes
plus file plus ids, the generated default avatar plus its variant pick, an
explicit avatar file skipping the generator, a failing generator creating
nothing, thread failure rolling back the channel, avatar bytes
handed through, retire unregistering both with the file kept, group create
registering the notify command plus add plus remove plus retire roundtrips,
notify fanning out per member with stdin text while one failure never blocks
the rest, manual refresh reloading the light model through configure before
re-sending the bot task with fresh context and confirming on stdout, refresh
stopping when the model or configure fails, duplicate plus unknown plus
non-group refusals, silent remove of a non-member, blank names, and old plus
new routes shapes. No network and no secrets.
"""

import asyncio
import base64
import contextlib
import datetime
import functools
import importlib.util
import io
import json
import os
import re
import sys
import tempfile

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)

import discord as discord_backend


class FakeThreads:
    """Canned thread ids, every start, configure and send recorded."""

    def __init__(self):
        self.start_calls = []
        self.send_calls = []
        self.call_calls = []
        self.model_calls = []
        self.retitle_calls = []
        self.events = []
        self.threads = {}
        self.failures = set()
        self.configure_failure = None
        self.retitle_error = None
        self.machine = "homelab"

    def start_thread(self, project, title, task, heavy=False):
        self.start_calls.append((project, title, task, heavy))
        key = (project, title)
        if key in self.threads:
            return self.threads[key]
        if project == "homelab agent":
            return f"tid-{title.strip()}"
        raise RuntimeError(f"found 0 projects titled {project!r}")

    def model_for(self, machine, heavy):
        self.model_calls.append((machine, heavy))
        path = os.environ["THREADS_MODELS"]
        key = f"{machine.upper()}_{'HEAVY' if heavy else 'LIGHT'}"
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                name, equals, value = line.strip().partition("=")
                if equals and name == key:
                    provider, _, model = value.partition("/")
                    return {"provider": provider, "model": model}
        raise RuntimeError(f"{path} has no {key}")

    async def call(self, session, tool, arguments, env=None):
        self.call_calls.append((tool, arguments, env))
        self.events.append(("configure", tool, arguments))
        if self.configure_failure is not None:
            raise self.configure_failure
        return {"ok": True}

    async def retitle(self, session, thread_id, title, env=None):
        self.retitle_calls.append((thread_id, title))
        if self.retitle_error is not None:
            raise self.retitle_error
        return {"threadId": thread_id}

    def on_agent(self, target, verb, action):
        thread = {"threadId": target}
        return (
            self.machine,
            thread,
            asyncio.run(action(object(), None, self.machine, thread)),
        )

    def send_text(self, thread_id, message, fresh=False):
        self.send_calls.append((thread_id, message, fresh))
        self.events.append(("send", thread_id, fresh))
        if thread_id in self.failures:
            raise RuntimeError("threads: the send was refused")
        return {"ok": True}


def load(fake_threads=None):
    if fake_threads is not None:
        sys.modules["threads"] = fake_threads
    path = os.path.join(TOOLING, "bots.py")
    spec = importlib.util.spec_from_file_location("bots_tool", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fake_png(name, variant):
    return b"\x89PNG-fake-" + f"{name}/{variant}".encode("utf-8")


class FakeAvatar:
    """Deterministic PNG bytes per name and variant, every call recorded."""

    def __init__(self):
        self.calls = []
        self.failure = None

    def __call__(self, name, variant, path):
        self.calls.append((name, variant))
        if self.failure is not None:
            raise self.failure
        with open(path, "wb") as handle:
            handle.write(fake_png(name, variant))


AVATAR = FakeAvatar()

# The fixed arrival stamp every forward line below carries, so the expected
# lines stay exact while live lines carry the current local time.
FIXED_ARRIVAL = "09 Dec 11:40"


def run_cli(tool, argv, backend, threads_mod=None, stdin_text=None, avatar_mod=None):
    out = io.StringIO()
    err = io.StringIO()
    saved_out, saved_err, saved_stdin = sys.stdout, sys.stderr, sys.stdin
    sys.stdout, sys.stderr = out, err
    if stdin_text is not None:
        sys.stdin = io.StringIO(stdin_text)
    try:
        code = tool.main(argv, backend, threads_mod,
                         AVATAR if avatar_mod is None else avatar_mod)
    finally:
        sys.stdout, sys.stderr, sys.stdin = saved_out, saved_err, saved_stdin
    return code, out.getvalue(), err.getvalue()


def notify_group(fake):
    """The group channel id a FakeBackend made for the last group create."""
    return str(fake.next_id)


class FakeBackend:
    """Canned handles in the real backend shape, every call recorded."""

    def __init__(self):
        self.calls = []
        self.next_id = 1000
        self.avatars = {}
        self.channel_names = {}
        self.failures = {}

    def create_channel(self, name, avatar=None):
        assert isinstance(name, str) and name.strip(), f"bad name {name!r}"
        assert avatar is None or isinstance(avatar, bytes)
        self.calls.append(("create_channel", name, avatar))
        self.next_id += 1
        return str(self.next_id)

    def create_group(self, name):
        assert isinstance(name, str) and name.strip(), f"bad name {name!r}"
        self.calls.append(("create_group", name))
        self.next_id += 1
        return str(self.next_id)

    def delete_channel(self, channel, name=None):
        assert isinstance(channel, str) and channel.strip()
        assert name is None or (isinstance(name, str) and name.strip())
        self.calls.append(("delete_channel", channel, name))
        return None

    def delete_group(self, group):
        assert isinstance(group, str) and group.strip()
        self.calls.append(("delete_group", group))
        return None

    def group_add_bot(self, group, name, avatar=None):
        assert isinstance(group, str) and group.strip()
        assert isinstance(name, str) and name.strip()
        assert avatar is None or isinstance(avatar, bytes)
        self.calls.append(("group_add_bot", group, name, avatar))
        return None

    def bot_avatar(self, channel, name):
        assert isinstance(channel, str) and channel.strip()
        assert isinstance(name, str) and name.strip()
        self.calls.append(("bot_avatar", channel, name))
        return self.avatars.get((channel, name))

    def group_remove_bot(self, group, name):
        assert isinstance(group, str) and group.strip()
        assert isinstance(name, str) and name.strip()
        self.calls.append(("group_remove_bot", group, name))
        return None

    def register_channel(self, channel, command):
        assert isinstance(channel, str) and channel.strip()
        assert isinstance(command, str) and command.strip()
        self.calls.append(("register_channel", channel, command))
        return None

    def unregister_channel(self, channel):
        assert isinstance(channel, str) and channel.strip()
        self.calls.append(("unregister_channel", channel))
        return None

    def register_mention(self, name, command):
        assert isinstance(name, str) and name.strip()
        assert isinstance(command, str) and command.strip()
        self.calls.append(("register_mention", name, command))
        return None

    def unregister_mention(self, name):
        assert isinstance(name, str) and name.strip()
        self.calls.append(("unregister_mention", name))
        return None

    def rename_channel(self, channel, name):
        assert isinstance(channel, str) and channel.strip()
        assert isinstance(name, str) and name.strip()
        if "rename_channel" in self.failures:
            raise RuntimeError(self.failures.pop("rename_channel"))
        self.calls.append(("rename_channel", channel, name))
        old = self.channel_names.get(channel, channel)
        self.channel_names[channel] = name
        return old

    def rename_channel_bot(self, channel, old, new):
        assert isinstance(channel, str) and channel.strip()
        assert isinstance(old, str) and old.strip()
        assert isinstance(new, str) and new.strip()
        if "rename_channel_bot" in self.failures:
            raise RuntimeError(self.failures.pop("rename_channel_bot"))
        self.calls.append(("rename_channel_bot", channel, old, new))
        return None


def main():
    fakes = FakeThreads()
    tool = load(fakes)
    checks = []

    def check(name, got, wanted):
        checks.append((name, got, wanted))

    check("backend has no http", hasattr(tool, "api_request"), False)
    for word in ("urllib", "API", "BOTS_CATEGORY", "GROUPS_CATEGORY",
                 "webhook", "guild", "token"):
        try:
            with open(os.path.join(TOOLING, "bots.py"), encoding="utf-8") as handle:
                text = handle.read().lower()
        except OSError:
            text = ""
        check(f"bots.py names no {word}", word.lower() in text, False)
    check("threads used for threads", "start_thread" in text, True)
    check("notify verb exists", "notify" in text, True)

    # The real pick has to draw from the three styles the tool draws, and walk
    # them rather than pin one. A fake random keeps the test deterministic.
    class FakeRandom:
        """Returns each variant in turn and records the pool it was offered."""

        def __init__(self):
            self.pools = []

        def choice(self, pool):
            self.pools.append(tuple(pool))
            return pool[(len(self.pools) - 1) % len(pool)]

    real_picker = tool.pick_avatar_variant
    real_random = tool.random
    check("avatar variants are the three drawn styles",
          tool.AVATAR_VARIANTS, ("beam", "bauhaus", "ring"))
    shuffler = FakeRandom()
    tool.random = shuffler
    try:
        picks = [tool.pick_avatar_variant() for _ in range(3)]
    finally:
        tool.random = real_random
    check("the pick draws from the three styles", shuffler.pools,
          [("beam", "bauhaus", "ring")] * 3)
    check("the pick walks the styles", picks, ["beam", "bauhaus", "ring"])
    # Every create below runs on one fixed pick, so the expected bytes are known.
    tool.pick_avatar_variant = lambda: "ring"
    # Pin the arrival stamp: live lines carry the current local time, and
    # every expected line below names this one instead.
    real_forward = tool.forward_line
    tool.forward_line = functools.partial(real_forward, at=FIXED_ARRIVAL)

    with tempfile.TemporaryDirectory() as tmp:
        state = os.path.join(tmp, "discord")
        bots = os.path.join(tmp, "bots")
        models = os.path.join(tmp, "models.env")
        with open(models, "w", encoding="utf-8") as handle:
            handle.write("HOMELAB_LIGHT=pi/light\nHOMELAB_HEAVY=pi/heavy\n")
        os.environ["DISCORD_STATE"] = state
        os.environ["BOTS_DIR"] = bots
        os.environ["THREADS_MODELS"] = models
        os.environ.pop("DISCORD_KEYS", None)
        os.environ.pop("DISCORD_GUILD_ID", None)
        fake = FakeBackend()
        try:
            code, out, _ = run_cli(tool, ["list"], fake, fakes)
            check("empty list ok", code, 0)
            check("empty list prints nothing", out, "")

            code, out, err = run_cli(tool, ["create", "helper"], fake, fakes)
            check("create ok", code, 0)
            check("create prints the channel name", out.strip(), "helper")
            routes = tool.load_routes()
            bot_cid = [cid for cid, entry in routes["channels"].items()
                       if entry.get("bots") == ["helper"]][0]
            check("create keeps the channel id for routing", bot_cid.isdigit(), True)
            kinds = [c[0] for c in fake.calls]
            check("create starts thread", fakes.start_calls[-1][:2], ("homelab agent", "helper"))
            check("create launches the heavy model", fakes.start_calls[-1][3], True)
            task = fakes.start_calls[-1][2]
            check("create task names bots.md", "notes/bots.md" in task, True)
            check("create task calls bots.md the system prompt",
                  ("notes/bots.md" in task, "system prompt" in task), (True, True))
            check("create task drops threads.md", "notes/threads.md" in task, False)
            check("create task names the state file",
                  "notes/state/bots/helper.md" in task, True)
            check("create task names bot", "helper" in task, True)
            check("create provisions", "create_channel" in kinds, True)
            check("create registers channel", "register_channel" in kinds, True)
            check("create registers mention", "register_mention" in kinds, True)
            reg_channel = [c for c in fake.calls if c[0] == "register_channel"][0]
            reg_mention = [c for c in fake.calls if c[0] == "register_mention"][0]
            check("create channel command", reg_channel[2],
                  tool.notify_channel_command("helper"))
            check("the registration names the channel, not its id",
                  bot_cid in reg_channel[2], False)
            check("create mention command", reg_mention[2], tool.notify_mention_command("helper"))
            check("create channel id", reg_channel[1], bot_cid)
            check("create mention name", reg_mention[1], "helper")
            check("create draws the default avatar", fake.calls[0][2], fake_png("helper", "ring"))
            check("create hands the bot name and pick to the tool",
                  AVATAR.calls[-1], ("helper", "ring"))
            check("create stores the readable channel name",
                  routes["channels"].get(bot_cid),
                  {"bots": ["helper"], "kind": "bot", "name": "helper"})
            check("create stores thread", routes["bots"]["helper"].get("thread_id"), "tid-helper")
            check("create defaults project",
                  routes["bots"]["helper"]["project"], "homelab agent")
            check("create defaults title", routes["bots"]["helper"]["title"], "helper")
            check("create defaults idle", routes["bots"]["helper"]["idle_seconds"], 600)
            check("create stores the avatar for every channel",
                  routes["bots"]["helper"].get("avatar_b64"),
                  base64.b64encode(fake_png("helper", "ring")).decode("ascii"))
            seed = os.path.join(bots, "helper.md")
            check("create seeds state file", os.path.exists(seed), True)
            with open(seed, encoding="utf-8") as handle:
                body = handle.read()
            check("file records the channel name",
                  json.loads(tool._RECORD_RE.search(body).group(1)),
                  {"channel": "helper", "thread_id": "tid-helper"})
            check("file records no channel id", bot_cid in body, False)

            before = len(fake.calls)
            starts = len(fakes.start_calls)
            code, _, err = run_cli(tool, ["create", "helper"], fake, fakes)
            check("duplicate create refused", code, 1)
            check("duplicate create one line", len(err.strip().splitlines()), 1)
            check("duplicate makes no backend call", len(fake.calls), before)
            check("duplicate starts no thread", len(fakes.start_calls), starts)

            class FailingStart:
                def start_thread(self, project, title, task):
                    raise RuntimeError("homelab refused the launch")
                def send_text(self, thread_id, message, fresh=False):
                    raise AssertionError("must not send")

            failing = FailingStart()
            before = len(fake.calls)
            code, _, err = run_cli(tool, ["create", "ghost2"], fake, failing)
            check("thread failure refused", code, 1)
            check("thread failure one line", len(err.strip().splitlines()), 1)
            kinds = [c[0] for c in fake.calls[before:]]
            check("thread failure rolls back channel",
                  kinds, ["create_channel", "register_channel", "register_mention",
                           "unregister_mention", "unregister_channel", "delete_channel"])
            check("thread failure stores nothing",
                  "ghost2" in tool.load_routes()["bots"], False)
            check("thread failure seeds nothing",
                  os.path.exists(os.path.join(bots, "ghost2.md")), False)

            missing = os.path.join(tmp, "missing.png")
            before = len(fake.calls)
            drawn = len(AVATAR.calls)
            code, _, err = run_cli(tool, ["create", "ghost", "--avatar", missing], fake, fakes)
            check("missing avatar refused", code, 1)
            check("missing avatar one line", len(err.strip().splitlines()), 1)
            check("missing avatar before backend", len(fake.calls), before)
            check("explicit avatar skips the generator", len(AVATAR.calls), drawn)

            AVATAR.failure = RuntimeError("rsvg-convert: no such file")
            try:
                before = len(fake.calls)
                starts = len(fakes.start_calls)
                code, out, err = run_cli(tool, ["create", "ghost"], fake, fakes)
            finally:
                AVATAR.failure = None
            check("failed generator refused", code, 1)
            check("failed generator one line", len(err.strip().splitlines()), 1)
            check("failed generator names the tool", "avatar tool failed" in err, True)
            check("failed generator silent stdout", out, "")
            check("failed generator before backend", len(fake.calls), before)
            check("failed generator starts no thread", len(fakes.start_calls), starts)
            check("failed generator stores nothing",
                  "ghost" in tool.load_routes()["bots"], False)

            good = os.path.join(tmp, "good.bin")
            with open(good, "wb") as handle:
                handle.write(b"\x00\x01avatar-bytes\xff")
            drawn = len(AVATAR.calls)
            code, out, _ = run_cli(tool, ["create", "picbot", "--avatar", good], fake, fakes)
            check("avatar create ok", code, 0)
            check("avatar create prints its name", out.strip(), "picbot")
            pic_cid = [cid for cid, entry in tool.load_routes()["channels"].items()
                       if entry.get("bots") == ["picbot"]][0]
            check("avatar create keeps the channel id", pic_cid.isdigit(), True)
            check("avatar bytes handed through", fake.calls[-3][2], b"\x00\x01avatar-bytes\xff")
            check("avatar file skips the generator", len(AVATAR.calls), drawn)
            with open(os.path.join(bots, "picbot.md"), encoding="utf-8") as handle:
                pic_body = handle.read()
            check("avatar file records its channel name",
                  json.loads(tool._RECORD_RE.search(pic_body).group(1))["channel"],
                  "picbot")

            code, out, _ = run_cli(tool, ["group", "create", "team"], fake, fakes)
            check("group create ok", code, 0)
            check("group create prints its name", out.strip(), "team")
            group_cid = [cid for cid, entry in tool.load_routes()["channels"].items()
                         if entry.get("kind") == "group"][0]
            check("group create keeps the channel id", group_cid.isdigit(), True)
            check("group create calls backend", fake.calls[-2][0], "create_group")
            check("group create registers notify", fake.calls[-1][0], "register_channel")
            check("group notify command names the channel",
                  fake.calls[-1][2].endswith("notify --channel team"), True)
            check("group notify command carries no id",
                  group_cid in fake.calls[-1][2], False)
            check("group notify uses bin path", "bin/bots notify --channel" in fake.calls[-1][2], True)
            check("group notify command channel", fake.calls[-1][1], group_cid)
            routes = tool.load_routes()
            check("group empty membership",
                  routes["channels"].get(group_cid),
                  {"bots": [], "kind": "group", "name": "team"})

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", "team", "--add", "ghost"], fake, fakes)
            check("unknown group add refused", code, 1)
            check("unknown group add one line", len(err.strip().splitlines()), 1)
            check("unknown add before backend", len(fake.calls), before)

            code, _, _ = run_cli(tool, ["group", "team", "--add", "helper"], fake, fakes)
            check("group add ok", code, 0)
            check("group add calls backend", fake.calls[-1][0], "group_add_bot")
            check("group add reuses the bot avatar", fake.calls[-1][3],
                  fake_png("helper", "ring"))
            check("group add maps", tool.load_routes()["channels"][group_cid]["bots"],
                  ["helper"])
            with open(seed, encoding="utf-8") as handle:
                after_add = handle.read()
            record = json.loads(tool._RECORD_RE.search(after_add).group(1))
            check("file keeps channel and thread id after a group add",
                  {key: record.get(key) for key in ("channel", "thread_id")},
                  {"channel": "helper", "thread_id": "tid-helper"})
            check("file carries no groups after a group add",
                  "groups" in record, False)

            # Adding a member that is already there re-ensures its entry, so
            # the same command repairs a group webhook made without an avatar.
            fake.calls.clear()
            code, _, err = run_cli(tool, ["group", "team", "--add", "helper"], fake, fakes)
            check("re-adding a member is not a refusal", (code, err), (0, ""))
            check("re-adding re-ensures the entry", fake.calls[-1][0], "group_add_bot")
            check("re-adding keeps the avatar", fake.calls[-1][3],
                  fake_png("helper", "ring"))
            check("re-adding leaves one member",
                  tool.load_routes()["channels"][group_cid]["bots"], ["helper"])

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", "helper", "--add", "helper"], fake, fakes)
            check("group add to bot channel refused", code, 1)
            check("group add to bot channel one line", len(err.strip().splitlines()), 1)
            check("group add to bot channel names group", "not a group" in err, True)
            check("group add to bot before backend", len(fake.calls), before)

            code, out, _ = run_cli(tool, ["list"], fake, fakes)
            check("list names helper", "helper" in out, True)
            check("list shows the channel name", "channels=helper" in out, True)
            check("list shows the group name", "group team bots=helper" in out, True)
            check("list prints no channel ids", bot_cid in out or group_cid in out, False)

            # The service passes the poster's name and the replied-to text, so
            # a forward line reads like a chat line and never like a snowflake.
            os.environ["DISCORD_AUTHOR"] = "duskyelf"
            os.environ["DISCORD_MSG_ID"] = "m1"
            os.environ["DISCORD_REPLY_TO"] = "none"
            os.environ.pop("DISCORD_REPLY_TEXT", None)
            os.environ.pop("DISCORD_MENTION", None)
            fakes.send_calls.clear()
            code, out, err = run_cli(tool, ["notify", "--channel", group_cid], fake, fakes, "hello team")
            check("notify ok", code, 0)
            check("notify silent stdout", out, "")
            check("notify silent stderr", err, "")
            check("notify one send", len(fakes.send_calls), 1)
            check("notify thread", fakes.send_calls[0][0], "tid-helper")
            check("notify forward line", fakes.send_calls[0][1],
                  f"<from:discord> #team@duskyelf at {FIXED_ARRIVAL}: hello team")

            fakes.send_calls.clear()
            os.environ["DISCORD_REPLY_TO"] = "r9"
            os.environ["DISCORD_REPLY_TEXT"] = \
                "you accidentally replied in the group channel, not yours"
            code, _, _ = run_cli(tool, ["notify", "--channel", group_cid], fake, fakes, "sorry")
            check("reply shows the quoted excerpt", fakes.send_calls[0][1],
                  f"<from:discord> #team@duskyelf at {FIXED_ARRIVAL} "
                  '(reply to "you accidentally replied in the group channel, not yours"): sorry')
            # An excerpt cut on a word boundary: the quote stops at a space.
            check("long excerpts stop on a word",
                  tool.excerpt("word " * 40), ("word " * 12).strip() + "...")
            check("an excerpt that fits keeps every word",
                  tool.excerpt("short enough"), "short enough")
            check("an excerpt of only spaces is nothing", tool.excerpt("  \n "), None)
            check("an excerpt escapes quotes", tool.excerpt('say "hi" now'),
                  'say \\"hi\\" now')
            check("an excerpt flattens newlines", tool.excerpt("one\ntwo\r\nthree"),
                  "one two three")
            check("an unreadable reply has no excerpt", tool.excerpt(""), None)
            check("a reply that said none is quoted",
                  tool.forward_line("helper", "hi", "duskyelf", "none"),
                  f'<from:discord> #helper@duskyelf at {FIXED_ARRIVAL} (reply to "none"): hi')
            check("a reply the service could not read names that, unquoted",
                  tool.forward_line("helper", "hi", "duskyelf", ""),
                  f"<from:discord> #helper@duskyelf at {FIXED_ARRIVAL} (reply text unreadable): hi")
            check("no reply shows no parenthetical",
                  tool.forward_line("helper", "hi", "duskyelf"),
                  f"<from:discord> #helper@duskyelf at {FIXED_ARRIVAL}: hi")
            check("a missing author still labels", tool.forward_line("helper", "hi", ""),
                  f"<from:discord> #helper@unknown at {FIXED_ARRIVAL}: hi")
            live = real_forward("helper", "hi", "duskyelf")
            expected_stamp = datetime.datetime.now().astimezone().strftime("%d %b %H:%M")
            check("the live stamp is local time, day month hour minute",
                  (bool(re.match(r"^<from:discord> #helper@duskyelf at "
                                r"\d{2} [A-Z][a-z]{2} \d{2}:\d{2}: hi$",
                                live)),
                   expected_stamp in live), (True, True))
            os.environ.pop("DISCORD_REPLY_TEXT", None)

            code, _, _ = run_cli(tool, ["group", "team", "--add", "picbot"], fake, fakes)
            check("second member add ok", code, 0)
            fakes.failures.add("tid-picbot")
            fakes.send_calls.clear()
            os.environ["DISCORD_MSG_ID"] = "m2"
            os.environ["DISCORD_REPLY_TO"] = "r9"
            os.environ["DISCORD_REPLY_TEXT"] = "earlier"
            code, out, err = run_cli(tool, ["notify", "--channel", group_cid], fake, fakes, "hi all")
            check("notify skips failures with exit 1", code, 1)
            check("notify still sends other", len(fakes.send_calls), 2)
            check("notify first still helper", fakes.send_calls[0][0], "tid-helper")
            check("notify failure one line", len(err.strip().splitlines()), 1)
            check("notify failure names member", "picbot" in err, True)
            fakes.failures.clear()
            fakes.send_calls.clear()
            os.environ["DISCORD_MSG_ID"] = "m3"
            os.environ["DISCORD_REPLY_TO"] = "none"
            code, out, err = run_cli(tool, ["notify", "--mention", "helper"], fake, fakes, "hi mentioned")
            check("notify mention ok", code, 0)
            check("notify mention silent stdout", out, "")
            check("notify mention silent stderr", err, "")
            check("notify mention one send", len(fakes.send_calls), 1)
            check("notify mention target", fakes.send_calls[0][0], "tid-helper")
            check("notify mention forward line", fakes.send_calls[0][1],
                  f"<from:discord> #helper@duskyelf at {FIXED_ARRIVAL}: hi mentioned")
            # A mention carries the channel it came from, so the bot knows
            # where to answer even when the bot it names is not the channel.
            os.environ["DISCORD_CHANNEL"] = group_cid
            fakes.send_calls.clear()
            code, _, _ = run_cli(tool, ["notify", "--mention", "helper"], fake, fakes, "over here")
            check("mention names the channel it came from", fakes.send_calls[0][1],
                  f"<from:discord> #team@duskyelf at {FIXED_ARRIVAL}: over here")
            os.environ["DISCORD_CHANNEL"] = bot_cid

            # A reply 30 minutes old wakes that bot with fresh context in the
            # same thread: the bot task again, then the forward line. A reply
            # 29 minutes old, or none at all, keeps the session.
            class FakeClock:
                def __init__(self, now):
                    self.now = now
                def time(self):
                    return self.now

            real_time = tool.time
            replies_file = os.path.join(state, "replies.json")
            try:
                check("notify fresh window is 30 minutes",
                      tool.FRESH_WINDOW_SECONDS, 1800)
                clock = FakeClock(1_000_000.0)
                tool.time = clock
                with open(replies_file, "w", encoding="utf-8") as handle:
                    json.dump({"helper": clock.now - 1800, "picbot": clock.now - 1799}, handle)
                fakes.send_calls.clear()
                os.environ["DISCORD_MSG_ID"] = "m4"
                code, _, err = run_cli(tool, ["notify", "--channel", group_cid], fake, fakes, "still there")
                check("notify after idle ok", (code, err), (0, ""))
                check("notify after idle keeps thread ids",
                      [c[0] for c in fakes.send_calls], ["tid-helper", "tid-picbot"])
                old = [c for c in fakes.send_calls if c[0] == "tid-helper"][0]
                check("notify 30 minutes on asks for fresh context", old[2], True)
                check("fresh message is the bot task",
                      old[1].startswith(tool.bot_task("helper")), True)
                check("fresh message keeps the forward line", old[1].endswith(
                    f"\n\n<from:discord> #team@duskyelf at {FIXED_ARRIVAL}: still there"), True)
                check("fresh message names the bot", "`helper` bot" in old[1], True)
                young = [c for c in fakes.send_calls if c[0] == "tid-picbot"][0]
                check("notify 29 minutes keeps the session", young[2], False)
                check("kept session sends the forward line only", young[1],
                      f"<from:discord> #team@duskyelf at {FIXED_ARRIVAL}: still there")

                clock.now += 1
                fakes.send_calls.clear()
                code, _, _ = run_cli(tool, ["notify", "--channel", group_cid], fake, fakes, "again")
                check("notify a minute later wakes picbot too",
                      [(c[0], c[2]) for c in fakes.send_calls],
                      [("tid-helper", True), ("tid-picbot", True)])

                with open(replies_file, "w", encoding="utf-8") as handle:
                    json.dump({"helper": clock.now}, handle)
                fakes.send_calls.clear()
                code, _, _ = run_cli(tool, ["notify", "--mention", "picbot"], fake, fakes, "no reply yet")
                check("bot with no recorded reply keeps the session",
                      [(c[0], c[2]) for c in fakes.send_calls], [("tid-picbot", False)])

                with open(replies_file, "w", encoding="utf-8") as handle:
                    handle.write("not json")
                check("corrupt reply clock reads empty", tool.load_replies(), {})
                fakes.send_calls.clear()
                code, _, _ = run_cli(tool, ["notify", "--mention", "helper"], fake, fakes, "corrupt clock")
                check("corrupt reply clock sends normally",
                      [(c[0], c[2]) for c in fakes.send_calls], [("tid-helper", False)])
            finally:
                tool.time = real_time

            # A manual refresh goes through the bots command, not a raw
            # threads send --fresh: the new session needs the bot task again.
            starts = len(fakes.start_calls)
            fakes.send_calls.clear()
            fakes.call_calls.clear()
            fakes.model_calls.clear()
            fakes.events.clear()
            queued_line = (
                "bots: queued refresh for helper; "
                "it takes effect when the bot completes the current task.\n"
            )
            code, out, err = run_cli(
                tool, ["refresh", "helper", "--message", "check the state"], fake, fakes)
            check("refresh ok", code, 0)
            check("refresh confirmation", out, queued_line)
            check("refresh silent stderr", err, "")
            check("refresh configures one model", len(fakes.call_calls), 1)
            configure_tool, configure_args, configure_env = fakes.call_calls[0]
            check("refresh configures through T3", configure_tool, "t3_thread_configure")
            check("refresh configures the bot's thread",
                  configure_args["threadId"], "tid-helper")
            check("refresh reloads the heavy model",
                  configure_args["modelSelection"], {"provider": "pi", "model": "heavy"})
            check("refresh reads the bot machine's heavy key",
                  list(fakes.model_calls), [("homelab", True)])
            check("refresh leaves the machine routing to on_agent", configure_env, None)
            check("refresh configures before sending",
                  [(event[0], event[1]) for event in fakes.events],
                  [("configure", "t3_thread_configure"), ("send", "tid-helper")])
            check("refresh one send", len(fakes.send_calls), 1)
            check("refresh keeps the bot's thread", fakes.send_calls[0][0], "tid-helper")
            check("refresh asks for fresh context", fakes.send_calls[0][2], True)
            check("refresh sends the bot task then the reason", fakes.send_calls[0][1],
                  f"{tool.bot_task('helper')}\n\ncheck the state")
            check("refresh task names bots.md",
                  "notes/bots.md" in fakes.send_calls[0][1], True)
            check("refresh starts no thread", len(fakes.start_calls), starts)

            fakes.send_calls.clear()
            code, out, err = run_cli(tool, ["refresh", "helper"], fake, fakes)
            check("refresh default ok", (code, out, err), (0, queued_line, ""))
            check("refresh default reason", fakes.send_calls[0][1],
                  f"{tool.bot_task('helper')}\n\n{tool.MANUAL_REFRESH_MESSAGE}")

            fakes.send_calls.clear()
            code, out, err = run_cli(tool, ["refresh", "helper", "--message", "   "], fake, fakes)
            check("refresh blank message uses default", (code, out, err), (0, queued_line, ""))
            check("refresh blank message reason", fakes.send_calls[0][1],
                  f"{tool.bot_task('helper')}\n\n{tool.MANUAL_REFRESH_MESSAGE}")

            before = len(fakes.send_calls)
            code, out, err = run_cli(tool, ["refresh", "nobody"], fake, fakes)
            check("refresh unknown refused", code, 1)
            check("refresh unknown one line", len(err.strip().splitlines()), 1)
            check("refresh unknown silent stdout", out, "")
            check("refresh unknown sends nothing", len(fakes.send_calls), before)

            before = len(fakes.send_calls)
            code, out, err = run_cli(tool, ["refresh", "  "], fake, fakes)
            check("refresh blank name refused", code, 1)
            check("refresh blank name one line", len(err.strip().splitlines()), 1)
            check("refresh blank name silent stdout", out, "")
            check("refresh blank name sends nothing", len(fakes.send_calls), before)

            routes = tool.load_routes()
            saved_thread = routes["bots"]["helper"].pop("thread_id")
            tool.save_routes(routes)
            try:
                before = len(fakes.send_calls)
                code, out, err = run_cli(tool, ["refresh", "helper"], fake, fakes)
                check("refresh missing thread refused", code, 1)
                check("refresh missing thread one line", len(err.strip().splitlines()), 1)
                check("refresh missing thread silent stdout", out, "")
                check("refresh missing thread sends nothing", len(fakes.send_calls), before)
            finally:
                routes = tool.load_routes()
                routes["bots"]["helper"]["thread_id"] = saved_thread
                tool.save_routes(routes)

            fakes.failures.add("tid-helper")
            fakes.send_calls.clear()
            code, out, err = run_cli(tool, ["refresh", "helper"], fake, fakes)
            check("refresh send failure refused", code, 1)
            check("refresh send failure one line", len(err.strip().splitlines()), 1)
            check("refresh send failure silent stdout", out, "")
            check("refresh send failure still asked for fresh context",
                  [(c[0], c[2]) for c in fakes.send_calls], [("tid-helper", True)])
            fakes.failures.clear()

            fakes.configure_failure = RuntimeError("configure refused")
            fakes.send_calls.clear()
            code, out, err = run_cli(tool, ["refresh", "helper"], fake, fakes)
            check("refresh configure failure refused", code, 1)
            check("refresh configure failure one line", len(err.strip().splitlines()), 1)
            check("refresh configure failure names the error", "configure refused" in err, True)
            check("refresh configure failure silent stdout", out, "")
            check("refresh configure failure sends nothing",
                  list(fakes.send_calls), [])
            fakes.configure_failure = None

            with open(models, encoding="utf-8") as handle:
                saved_models = handle.read()
            with open(models, "w", encoding="utf-8") as handle:
                handle.write("HOMELAB_LIGHT=pi/light\n")
            fakes.send_calls.clear()
            code, out, err = run_cli(tool, ["refresh", "helper"], fake, fakes)
            check("refresh model failure refused", code, 1)
            check("refresh model failure one line", len(err.strip().splitlines()), 1)
            check("refresh model failure names the key", "HOMELAB_HEAVY" in err, True)
            check("refresh model failure silent stdout", out, "")
            check("refresh model failure sends nothing", list(fakes.send_calls), [])
            with open(models, "w", encoding="utf-8") as handle:
                handle.write(saved_models)

            before = len(fakes.send_calls)
            code, _, err = run_cli(tool, ["notify", "--mention", "helper", "--channel", group_cid], fake, fakes, "x")
            check("notify mention plus channel refused", code, 1)
            check("notify mention plus channel one line", len(err.strip().splitlines()), 1)
            check("notify mention plus channel sends nothing", len(fakes.send_calls), before)
            try:
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    tool.main(["notify", "--thread", "tid-direct"], fake, fakes)
                thread_code = "no-exit"
            except SystemExit as exc:
                thread_code = exc.code
            check("notify --thread rejected", thread_code, 2)
            check("notify --thread gone from source", "--thread" in open(os.path.join(TOOLING, "bots.py"), encoding="utf-8").read(), False)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["notify", "--channel", "99999"], fake, fakes, "hi")
            check("notify unknown refused", code, 1)
            check("notify unknown one line", len(err.strip().splitlines()), 1)
            check("notify unknown before backend", len(fake.calls), before)

            before = len(fake.calls)
            os.environ["DISCORD_MSG_ID"] = "m5"
            os.environ["DISCORD_REPLY_TO"] = "none"
            fakes.send_calls.clear()
            code, _, err = run_cli(tool, ["notify", "--channel", bot_cid], fake, fakes, "hi")
            check("bot channel notify ok", code, 0)
            check("bot channel notify names no group", "not a group" in err, False)
            check("notify non-group before backend", len(fake.calls), before)
            check("bot channel line names the bot channel", fakes.send_calls[0][1],
                  f"<from:discord> #helper@duskyelf at {FIXED_ARRIVAL}: hi")

            code, _, _ = run_cli(tool, ["group", "team", "--remove", "helper"], fake, fakes)
            check("group remove ok", code, 0)
            check("group remove calls backend", fake.calls[-1][0], "group_remove_bot")
            check("group remove names the bot", fake.calls[-1][2], "helper")
            check("group remove leaves picbot",
                  tool.load_routes()["channels"][group_cid]["bots"], ["picbot"])
            with open(seed, encoding="utf-8") as handle:
                after_remove = handle.read()
            check("file keeps channel and thread id after a group remove",
                  json.loads(tool._RECORD_RE.search(after_remove).group(1)),
                  {"channel": "helper", "thread_id": "tid-helper"})

            before = len(fake.calls)
            code, _, _ = run_cli(tool, ["group", "team", "--remove", "helper"], fake, fakes)
            check("remove non-member silent 0", code, 0)
            check("remove non-member no backend", len(fake.calls), before)

            # A bot made before routes kept avatars still gets its own style
            # in a group: recover it once from its channel webhook.
            routes = tool.load_routes()
            routes["bots"]["helper"].pop("avatar_b64", None)
            tool.save_routes(routes)
            recovered_b64 = base64.b64encode(fake_png("helper", "beam")).decode("ascii")
            fake.avatars[(bot_cid, "helper")] = recovered_b64
            code, _, _ = run_cli(tool, ["group", "team", "--add", "helper"], fake, fakes)
            check("group add recovers a missing avatar", code, 0)
            check("recovered avatar is passed", fake.calls[-1][3],
                  fake_png("helper", "beam"))
            check("recovered avatar is persisted",
                  tool.load_routes()["bots"]["helper"]["avatar_b64"], recovered_b64)
            code, _, _ = run_cli(tool, ["group", "team", "--remove", "helper"], fake, fakes)
            check("recovered member removes", code, 0)

            code, _, _ = run_cli(tool, ["group", "team", "--add", "helper"], fake, fakes)
            check("re-add ok", code, 0)
            code, out, _ = run_cli(tool, ["group", "create", "team2"], fake, fakes)
            check("second group ok", code, 0)
            group2 = out.strip()
            code, _, _ = run_cli(tool, ["group", group2, "--add", "helper"], fake, fakes)
            check("second add ok", code, 0)
            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", "retire", bot_cid], fake, fakes)
            check("group retire of bot channel refused", code, 1)
            check("group retire of bot channel one line", len(err.strip().splitlines()), 1)
            check("group retire of bot channel names group", "not a group" in err, True)
            check("group retire keeps bot mapping", bot_cid in tool.load_routes()["channels"], True)
            check("group retire of bot before backend", len(fake.calls), before)

            fake.calls.clear()
            code, _, _ = run_cli(tool, ["group", "retire", group_cid], fake, fakes)
            check("group retire ok", code, 0)
            check("group retire unregisters", ("unregister_channel", group_cid) in
                  [(c[0], c[1]) for c in fake.calls], True)
            check("group retire removes each member's entry first",
                  [(c[0], c[1], c[2]) for c in fake.calls
                   if c[0] == "group_remove_bot"],
                  [("group_remove_bot", group_cid, "picbot"),
                   ("group_remove_bot", group_cid, "helper")])
            check("group retire deletes", fake.calls[-1], ("delete_group", group_cid))
            check("group retire unmaps", group_cid in tool.load_routes()["channels"], False)
            with open(seed, encoding="utf-8") as handle:
                after_gretire = handle.read()
            record = json.loads(tool._RECORD_RE.search(after_gretire).group(1))
            check("group retire keeps channel and thread id in the file",
                  {key: record.get(key) for key in ("channel", "thread_id")},
                  {"channel": "helper", "thread_id": "tid-helper"})
            check("group retire carries no groups in the file",
                  "groups" in record, False)

            before_unreg = len([c for c in fake.calls if c[0].startswith("unregister")])
            code, _, _ = run_cli(tool, ["retire", "helper"], fake, fakes)
            check("retire ok", code, 0)
            new_unregs = [c for c in fake.calls if c[0].startswith("unregister")]
            check("retire unregisters channel",
                  ("unregister_channel", bot_cid) in [(c[0], c[1]) for c in new_unregs], True)
            check("retire unregisters mention",
                  ("unregister_mention", "helper") in [(c[0], c[1]) for c in new_unregs], True)
            check("retire deletes channel through backend",
                  any(c[0] == "delete_channel" for c in fake.calls[before_unreg:]), True)
            routes = tool.load_routes()
            check("retire drops bot", "helper" in routes["bots"], False)
            check("retire unmaps everywhere",
                  any("helper" in e.get("bots", [])
                      for e in routes["channels"].values()), False)
            check("retire keeps file", os.path.exists(seed), True)
            with open(seed, encoding="utf-8") as handle:
                after_retire = handle.read()
            check("retire clears the channel name",
                  json.loads(tool._RECORD_RE.search(after_retire).group(1))["channel"],
                  None)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["retire", "nobody"], fake, fakes)
            check("retire unknown refused", code, 1)
            check("retire unknown one line", len(err.strip().splitlines()), 1)
            check("retire unknown before backend", len(fake.calls), before)

            code, _, err = run_cli(tool, ["create", "  "], fake, fakes)
            check("empty slug refused", code, 1)
            check("empty slug one line", len(err.strip().splitlines()), 1)
            check("blank name hits slug line", "channel name is empty" in err, True)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["create", "bad name"], fake, fakes)
            check("spaced name refused", code, 1)
            check("spaced name one line", len(err.strip().splitlines()), 1)
            check("spaced name before backend", len(fake.calls), before)

            routes_path = os.path.join(state, "routes.json")
            with open(routes_path, "w", encoding="utf-8") as handle:
                json.dump({"channels": {"123": ["helper2"]},
                           "bots": {"helper2": {"display_name": "helper2",
                                                "project": "homelab agent",
                                                "title": "helper2",
                                                "idle_seconds": 600}}}, handle)
            check("old bare-list loads as bot",
                  tool.load_routes()["channels"].get("123"),
                  {"bots": ["helper2"], "kind": "bot"})
            with open(routes_path, "w", encoding="utf-8") as handle:
                json.dump({"channels": {"unknown:123": ["helper2"],
                           "124": ["helper2"]},
                           "bots": {"helper2": {"display_name": "helper2",
                                                "project": "homelab agent",
                                                "title": "helper2",
                                                "idle_seconds": 600}}}, handle)
            check("handle keys stay keyed by raw ids",
                  sorted(tool.load_routes()["channels"]), ["124"])
            check("bots.py builds no handles",
                  "encode_handle" in open(os.path.join(TOOLING, "bots.py"),
                                          encoding="utf-8").read(), False)

            # A rename moves a bot end to end: routes, registry, backend,
            # thread title and state file, with nothing half-moved.
            with open(routes_path, "w", encoding="utf-8") as handle:
                json.dump({"channels": {
                    "1001": {"bots": ["helper"], "kind": "bot",
                             "name": "helper"},
                    "1002": {"bots": ["other"], "kind": "bot",
                             "name": "other"},
                    "1003": {"bots": ["helper", "other"], "kind": "group",
                             "name": "team"}},
                    "bots": {
                        "helper": {"display_name": "helper",
                                   "project": "homelab agent", "title": "helper",
                                   "idle_seconds": 600,
                                   "thread_id": "tid-helper"},
                        "other": {"display_name": "other",
                                  "project": "homelab agent", "title": "other",
                                  "idle_seconds": 600,
                                  "thread_id": "tid-other"}}}, handle)
            helper_seed = os.path.join(bots, "helper.md")
            with open(helper_seed, "w", encoding="utf-8") as handle:
                handle.write("# helper\nNext: fill in your next step.\n")
            tool.write_bot_record("helper", "helper", "tid-helper")
            fake.channel_names = {"1001": "helper", "1002": "other"}
            fake.calls.clear()
            fakes.retitle_calls.clear()
            code, out, err = run_cli(tool, ["rename", "helper", "superbot"],
                                     fake, fakes)
            check("rename ok", (code, err), (0, ""))
            check("rename prints the new label", out.strip(), "superbot")
            check("rename retitles the thread", tuple(fakes.retitle_calls),
                  (("tid-helper", "superbot"),))
            kinds = [c[0] for c in fake.calls]
            check("rename touches the channel first",
                  kinds.index("rename_channel") < kinds.index("rename_channel_bot"),
                  True)
            check("rename touches the entry before the registry",
                  kinds.index("rename_channel_bot") < kinds.index("register_channel"),
                  True)
            check("rename renames the channel",
                  ("rename_channel", "1001", "superbot") in fake.calls, True)
            check("rename renames the bot entry",
                  ("rename_channel_bot", "1001", "helper", "superbot")
                  in fake.calls, True)
            check("rename renames the group entry too",
                  ("rename_channel_bot", "1003", "helper", "superbot")
                  in fake.calls, True)
            check("rename wakes the new task fresh",
                  any(tid == "tid-helper" and fresh
                      and "notes/state/bots/superbot.md" in message
                      for tid, message, fresh in fakes.send_calls), True)
            check("rename registers the new channel command",
                  ("register_channel", "1001",
                   tool.notify_channel_command("superbot")) in fake.calls, True)
            check("rename registers the new mention",
                  ("register_mention", "superbot",
                   tool.notify_mention_command("superbot")) in fake.calls, True)
            check("rename unregisters the old mention",
                  ("unregister_mention", "helper") in fake.calls, True)
            routes = tool.load_routes()
            check("rename moves the bot key",
                  ("helper" in routes["bots"], "superbot" in routes["bots"]),
                  (False, True))
            check("rename reads superbot everywhere",
                  (routes["bots"]["superbot"]["display_name"],
                   routes["bots"]["superbot"]["title"]),
                  ("superbot", "superbot"))
            check("rename keeps the thread", routes["bots"]["superbot"]["thread_id"],
                  "tid-helper")
            check("rename relabels the channel",
                  routes["channels"]["1001"]["name"], "superbot")
            check("rename leaves the other bot alone",
                  routes["channels"]["1002"],
                  {"bots": ["other"], "kind": "bot", "name": "other"})
            check("rename carries group membership",
                  routes["channels"]["1003"]["bots"], ["superbot", "other"])
            check("rename keeps the group name",
                  routes["channels"]["1003"]["name"], "team")
            check("rename moves the state file",
                  (os.path.exists(helper_seed),
                   os.path.exists(os.path.join(bots, "superbot.md"))),
                  (False, True))
            with open(os.path.join(bots, "superbot.md"),
                       encoding="utf-8") as handle:
                moved = handle.read()
            check("rename rewrites the file heading",
                  moved.splitlines()[0], "# superbot")
            check("rename keeps the file body",
                  "Next: fill in your next step." in moved, True)
            record = json.loads(tool._RECORD_RE.search(moved).group(1))
            check("rename rewrites the channel in the record",
                  (record["channel"], record["thread_id"]),
                  ("superbot", "tid-helper"))
            check("rename carries no groups in the record",
                  "groups" in record, False)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["rename", "helper", " "],
                                    fake, fakes)
            check("rename blank refused", code, 1)
            check("rename blank one line", len(err.strip().splitlines()), 1)
            check("rename blank before backend", len(fake.calls), before)
            check("rename blank names the need", "needs a new name" in err, True)
            code, _, err = run_cli(tool, ["rename", "superbot", "other"],
                                    fake, fakes)
            check("rename onto a name refused", code, 1)
            check("rename onto a name one line", len(err.strip().splitlines()), 1)
            check("rename onto a name before backend", len(fake.calls), before)
            check("rename onto a name names it", "'other'" in err, True)
            code, _, err = run_cli(tool, ["rename", "ghost", "superbot"],
                                    fake, fakes)
            check("rename unknown refused", code, 1)
            check("rename unknown one line", len(err.strip().splitlines()), 1)
            check("rename unknown before backend", len(fake.calls), before)
            check("rename unknown names it", "'ghost'" in err, True)

            # A failed step rolls every earlier step back and names the step.
            fake.failures["rename_channel_bot"] = "the entry refused"
            before_routes = tool.load_routes()
            code, _, err = run_cli(tool, ["rename", "other", "newbot"],
                                    fake, fakes)
            check("rename failure refused", code, 1)
            check("rename failure names the step",
                  ("rename the bot entry" in err, "the entry refused" in err),
                  (True, True))
            check("rename failure rolls the channel back",
                  fake.calls[-1], ("rename_channel", "1002", "other"))
            check("rename failure keeps routes",
                  tool.load_routes(), before_routes)
            check("rename failure keeps the old key",
                  ("other" in tool.load_routes()["bots"],
                   "newbot" in tool.load_routes()["bots"]), (True, False))
            check("rename failure keeps the state file",
                  os.path.exists(os.path.join(bots, "newbot.md")), False)
            fakes.retitle_calls.clear()
            fakes.retitle_error = RuntimeError("threads: the update was refused")
            code, _, err = run_cli(tool, ["rename", "other", "newbot"],
                                    fake, fakes)
            fakes.retitle_error = None
            check("rename thread failure refused", code, 1)
            check("rename thread failure names the step",
                  "retitle the thread" in err, True)
            check("rename thread failure unregisters the new mention",
                  ("unregister_mention", "newbot") in fake.calls, True)
            check("rename thread failure restores the old mention",
                  ("register_mention", "other",
                   tool.notify_mention_command("other")) in fake.calls, True)
            check("rename thread failure keeps routes",
                  tool.load_routes(), before_routes)
            fakes.failures.add("tid-other")
            code, _, err = run_cli(tool, ["rename", "other", "newbot"],
                                    fake, fakes)
            fakes.failures.discard("tid-other")
            check("rename wake failure refused", code, 1)
            check("rename wake failure names the step",
                  "wake the thread" in err, True)
            check("rename wake failure retitles back",
                  ("tid-other", "other") in tuple(fakes.retitle_calls), True)
            check("rename wake failure re-wakes the old task fresh",
                  any("Rename to `newbot` failed" in message and fresh
                      for _, message, fresh in fakes.send_calls), True)
            check("rename wake failure keeps routes",
                  tool.load_routes(), before_routes)
            with open(os.path.join(bots, "other.md"), "w",
                       encoding="utf-8") as handle:
                handle.write("# other\n")
            with open(os.path.join(bots, "newbot.md"), "w",
                       encoding="utf-8") as handle:
                handle.write("# newbot\n")
            before = len(fake.calls)
            code, _, err = run_cli(tool, ["rename", "other", "newbot"],
                                    fake, fakes)
            check("rename onto a state file refused", code, 1)
            check("rename onto a state file one line",
                  len(err.strip().splitlines()), 1)
            check("rename onto a state file before backend",
                  len(fake.calls), before)
            check("rename onto a state file names it", "already exists" in err,
                  True)
            os.remove(os.path.join(bots, "other.md"))
            os.remove(os.path.join(bots, "newbot.md"))

            # A channel name is the public form: readable, stable, and the
            # same one bot-cli and the forwarded line use.
            names = tool.channels_lib
            check("a new bot channel is named after the bot",
                  names.new_channel_name("helper"), "helper")
            check("a new group channel is slugged",
                  names.new_channel_name("Life Calendars"), "life-calendars")
            check("the bots bot answers in bot-manager",
                  names.new_channel_name("bots"), "bot-manager")
            check("a stored name wins", names.channel_name(
                "1", {"bots": ["helper"], "kind": "bot", "name": "desk"}), "desk")
            check("a bot channel without a name falls back to its bot",
                  names.channel_name("1", {"bots": ["helper"], "kind": "bot"}), "helper")
            check("the bots bot channel falls back to bot-manager",
                  names.channel_name("1", {"bots": ["bots"], "kind": "bot"}), "bot-manager")
            check("a group without a name falls back to its members",
                  names.channel_name("1", {"bots": ["taskie", "bots"], "kind": "group"}),
                  "taskie-bots")
            check("an empty channel falls back to its id",
                  names.channel_name("157", {"bots": [], "kind": "group"}), "157")
            with open(routes_path, "w", encoding="utf-8") as handle:
                json.dump({"channels": {
                    "123": {"bots": ["bots"], "kind": "bot", "name": "bot-manager"},
                    "124": {"bots": ["taskie", "bots"], "kind": "group",
                            "name": "taskie-bots"}},
                    "bots": {"picbot": {"display_name": "picbot",
                                        "project": "homelab agent",
                                        "title": "picbot",
                                        "idle_seconds": 600}}}, handle)
            loaded = tool.load_routes()["channels"]
            check("channels name in the routes answer",
                  names.channel_entry(loaded, "bot-manager")[0], "123")
            check("a leading # is ignored",
                  names.channel_entry(loaded, "#bot-manager")[0], "123")
            check("names compare case-insensitively",
                  names.channel_entry(loaded, "Bot-Manager")[0], "123")
            check("a channel id still resolves",
                  names.channel_entry(loaded, "124")[0], "124")
            check("an unknown name resolves to nothing",
                  names.channel_entry(loaded, "nowhere"), None)
            check("a name with a space is refused",
                  names.channel_entry(loaded, "taskie bots"), None)
            code, _, err = run_cli(tool, ["group", "nowhere", "--add", "picbot"], fake, fakes)
            check("an unknown group name is refused", code, 1)
            check("the refusal names the channel", "'nowhere'" in err, True)
            # An id still works as the fallback for a channel routes knows.
            code, _, err = run_cli(tool, ["group", "123", "--add", "picbot"], fake, fakes)
            check("a bot channel is still not a group", code, 1)
            check("the refusal says group", "not a group" in err, True)
        finally:
            tool.pick_avatar_variant = real_picker
            tool.forward_line = real_forward
            for key in ("DISCORD_STATE", "BOTS_DIR", "THREADS_MODELS", "DISCORD_KEYS",
                        "DISCORD_GUILD_ID", "DISCORD_MSG_ID", "DISCORD_REPLY_TO",
                        "DISCORD_MENTION"):
                os.environ.pop(key, None)
            sys.modules.pop("threads", None)

    failures = 0
    for name, got, wanted in checks:
        ok = got == wanted
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}, wanted {wanted!r}")
        failures += not ok
    print(f"{len(checks)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
