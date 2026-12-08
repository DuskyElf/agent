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
import contextlib
import importlib.util
import io
import json
import os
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
        self.events = []
        self.threads = {}
        self.failures = set()
        self.configure_failure = None
        self.machine = "homelab"

    def start_thread(self, project, title, task):
        self.start_calls.append((project, title, task))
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


def encode_handle(cid, name):
    return discord_backend._encode_handle(cid, name)


class FakeBackend:
    """Canned handles in the real backend shape, every call recorded."""

    def __init__(self):
        self.calls = []
        self.next_id = 1000

    def create_channel(self, name, avatar=None):
        assert isinstance(name, str) and name.strip(), f"bad name {name!r}"
        assert avatar is None or isinstance(avatar, bytes)
        self.calls.append(("create_channel", name, avatar))
        self.next_id += 1
        return encode_handle(str(self.next_id), name.strip())

    def create_group(self, name):
        assert isinstance(name, str) and name.strip(), f"bad name {name!r}"
        self.calls.append(("create_group", name))
        self.next_id += 1
        return str(self.next_id)

    def delete_channel(self, handle):
        assert isinstance(handle, str) and handle.strip()
        self.calls.append(("delete_channel", handle))
        return None

    def delete_group(self, group):
        assert isinstance(group, str) and group.strip()
        self.calls.append(("delete_group", group))
        return None

    def group_add_bot(self, group, name, avatar=None):
        assert isinstance(group, str) and group.strip()
        assert isinstance(name, str) and name.strip()
        self.calls.append(("group_add_bot", group, name))
        return encode_handle(group.strip(), name.strip())

    def group_remove_bot(self, group, handle):
        assert isinstance(group, str) and group.strip()
        assert isinstance(handle, str) and handle.strip()
        self.calls.append(("group_remove_bot", group, handle))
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
            bot_cid = out.strip()
            check("create prints channel id", bot_cid.isdigit(), True)
            kinds = [c[0] for c in fake.calls]
            check("create starts thread", fakes.start_calls[-1][:2], ("homelab agent", "helper"))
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
            check("create channel command", reg_channel[2], tool.notify_channel_command(bot_cid))
            check("create mention command", reg_mention[2], tool.notify_mention_command("helper"))
            check("create channel id", reg_channel[1], bot_cid)
            check("create mention name", reg_mention[1], "helper")
            check("create draws the default avatar", fake.calls[0][2], fake_png("helper", "ring"))
            check("create hands the bot name and pick to the tool",
                  AVATAR.calls[-1], ("helper", "ring"))
            routes = tool.load_routes()
            check("create routes kind bot",
                  routes["channels"].get(bot_cid), {"bots": ["helper"], "kind": "bot"})
            check("create stores thread", routes["bots"]["helper"].get("thread_id"), "tid-helper")
            check("create defaults project",
                  routes["bots"]["helper"]["project"], "homelab agent")
            check("create defaults title", routes["bots"]["helper"]["title"], "helper")
            check("create defaults idle", routes["bots"]["helper"]["idle_seconds"], 600)
            seed = os.path.join(bots, "helper.md")
            check("create seeds state file", os.path.exists(seed), True)
            with open(seed, encoding="utf-8") as handle:
                body = handle.read()
            check("file records channel handle", encode_handle(bot_cid, "helper") in body, True)
            check("file records thread", "tid-helper" in body, True)
            check("file records channel id", bot_cid in body, True)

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
            pic_cid = out.strip()
            check("avatar create channel", pic_cid.isdigit(), True)
            check("avatar bytes handed through", fake.calls[-3][2], b"\x00\x01avatar-bytes\xff")
            check("avatar file skips the generator", len(AVATAR.calls), drawn)
            with open(os.path.join(bots, "picbot.md"), encoding="utf-8") as handle:
                pic_body = handle.read()
            check("avatar file records handle",
                  encode_handle(pic_cid, "picbot") in pic_body, True)

            code, out, _ = run_cli(tool, ["group", "create", "team"], fake, fakes)
            check("group create ok", code, 0)
            group_cid = out.strip()
            check("group create prints id", group_cid.isdigit(), True)
            check("group create calls backend", fake.calls[-2][0], "create_group")
            check("group create registers notify", fake.calls[-1][0], "register_channel")
            check("group notify command names channel",
                  group_cid in fake.calls[-1][2] and "notify --channel" in fake.calls[-1][2], True)
            check("group notify uses bin path", "bin/bots notify --channel" in fake.calls[-1][2], True)
            check("group notify command channel", fake.calls[-1][1], group_cid)
            routes = tool.load_routes()
            check("group empty membership",
                  routes["channels"].get(group_cid), {"bots": [], "kind": "group"})

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", group_cid, "--add", "ghost"], fake, fakes)
            check("unknown group add refused", code, 1)
            check("unknown group add one line", len(err.strip().splitlines()), 1)
            check("unknown add before backend", len(fake.calls), before)

            code, _, _ = run_cli(tool, ["group", group_cid, "--add", "helper"], fake, fakes)
            check("group add ok", code, 0)
            check("group add calls backend", fake.calls[-1][0], "group_add_bot")
            check("group add maps", tool.load_routes()["channels"][group_cid]["bots"],
                  ["helper"])
            with open(seed, encoding="utf-8") as handle:
                after_add = handle.read()
            check("file records group handle",
                  encode_handle(group_cid, "helper") in after_add, True)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", group_cid, "--add", "helper"], fake, fakes)
            check("duplicate group add refused", code, 1)
            check("duplicate group add one line", len(err.strip().splitlines()), 1)
            check("duplicate add before backend", len(fake.calls), before)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", bot_cid, "--add", "helper"], fake, fakes)
            check("group add to bot channel refused", code, 1)
            check("group add to bot channel one line", len(err.strip().splitlines()), 1)
            check("group add to bot channel names group", "not a group" in err, True)
            check("group add to bot before backend", len(fake.calls), before)

            code, out, _ = run_cli(tool, ["list"], fake, fakes)
            check("list names helper", "helper" in out, True)
            check("list shows channel", bot_cid in out, True)
            check("list shows group", f"group {group_cid}" in out, True)

            os.environ["DISCORD_MSG_ID"] = "m1"
            os.environ["DISCORD_REPLY_TO"] = "none"
            os.environ.pop("DISCORD_MENTION", None)
            fakes.send_calls.clear()
            code, out, err = run_cli(tool, ["notify", "--channel", group_cid], fake, fakes, "hello team")
            check("notify ok", code, 0)
            check("notify silent stdout", out, "")
            check("notify silent stderr", err, "")
            check("notify one send", len(fakes.send_calls), 1)
            check("notify thread", fakes.send_calls[0][0], "tid-helper")
            check("notify forward line", fakes.send_calls[0][1],
                  f"[<@820957214264000513> from {group_cid}]"
                  "[message_id: m1][replied_to: none]: hello team")

            code, _, _ = run_cli(tool, ["group", group_cid, "--add", "picbot"], fake, fakes)
            check("second member add ok", code, 0)
            fakes.failures.add("tid-picbot")
            fakes.send_calls.clear()
            os.environ["DISCORD_MSG_ID"] = "m2"
            os.environ["DISCORD_REPLY_TO"] = "r9"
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
                  "[<@820957214264000513> from helper]"
                  "[message_id: m3][replied_to: none]: hi mentioned")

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
                    f"\n\n[<@820957214264000513> from {group_cid}]"
                    "[message_id: m4][replied_to: none]: still there"), True)
                check("fresh message names the bot", "`helper` bot" in old[1], True)
                young = [c for c in fakes.send_calls if c[0] == "tid-picbot"][0]
                check("notify 29 minutes keeps the session", young[2], False)
                check("kept session sends the forward line only", young[1],
                      f"[<@820957214264000513> from {group_cid}]"
                      "[message_id: m4][replied_to: none]: still there")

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
            check("refresh reloads the light model",
                  configure_args["modelSelection"], {"provider": "pi", "model": "light"})
            check("refresh reads the bot machine's light key",
                  list(fakes.model_calls), [("homelab", False)])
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
                handle.write("HOMELAB_HEAVY=pi/heavy\n")
            fakes.send_calls.clear()
            code, out, err = run_cli(tool, ["refresh", "helper"], fake, fakes)
            check("refresh model failure refused", code, 1)
            check("refresh model failure one line", len(err.strip().splitlines()), 1)
            check("refresh model failure names the key", "HOMELAB_LIGHT" in err, True)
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
            check("bot channel line names the bot", fakes.send_calls[0][1],
                  "[<@820957214264000513> from helper]"
                  "[message_id: m5][replied_to: none]: hi")

            code, _, _ = run_cli(tool, ["group", group_cid, "--remove", "helper"], fake, fakes)
            check("group remove ok", code, 0)
            check("group remove calls backend", fake.calls[-1][0], "group_remove_bot")
            check("group remove leaves picbot",
                  tool.load_routes()["channels"][group_cid]["bots"], ["picbot"])
            with open(seed, encoding="utf-8") as handle:
                after_remove = handle.read()
            check("file drops group handle",
                  encode_handle(group_cid, "helper") in after_remove, False)
            check("file keeps channel handle",
                  encode_handle(bot_cid, "helper") in after_remove, True)

            before = len(fake.calls)
            code, _, _ = run_cli(tool, ["group", group_cid, "--remove", "helper"], fake, fakes)
            check("remove non-member silent 0", code, 0)
            check("remove non-member no backend", len(fake.calls), before)

            code, _, _ = run_cli(tool, ["group", group_cid, "--add", "helper"], fake, fakes)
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

            code, _, _ = run_cli(tool, ["group", "retire", group_cid], fake, fakes)
            check("group retire ok", code, 0)
            check("group retire unregisters", ("unregister_channel", group_cid) in
                  [(c[0], c[1]) for c in fake.calls], True)
            check("group retire deletes", fake.calls[-1], ("delete_group", group_cid))
            check("group retire unmaps", group_cid in tool.load_routes()["channels"], False)
            with open(seed, encoding="utf-8") as handle:
                after_gretire = handle.read()
            check("group retire drops handle from file",
                  group_cid in after_gretire, False)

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
            check("retire clears channel handle",
                  encode_handle(bot_cid, "helper") in after_retire, False)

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
            check("short handle reads its channel",
                  tool.cid_from_handle(encode_handle("124", "helper2")), "124")
            try:
                tool.cid_from_handle("unknown:123")
                strict_err = ""
            except Exception as exc:  # noqa: BLE001
                strict_err = str(exc)
            check("unknown prefix refused in one line",
                  ("malformed" in strict_err, len(strict_err.splitlines())), (True, 1))
        finally:
            tool.pick_avatar_variant = real_picker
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
