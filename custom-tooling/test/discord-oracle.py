#!/usr/bin/env python3
"""The Python spec as an oracle for the custom-tooling Discord port.

    <wrapper-python> discord-oracle.py ops WORLD.json STATE_DIR
    <wrapper-python> discord-oracle.py fanout WORLD.json STATE_DIR

Runs tooling/discord-bot-service.py itself, with the fake Discord client its own
test suite builds, over the world the stub API serves. It prints JSON: the ipc
answers, the state files it wrote, the fan-out commands it ran with their env,
and the stderr lines it logged. The port is compared against this, so the oracle
says what the python service would have done with the same guild, the same
messages and the same registry.

No network, no secrets: read_keys and run_gateway are replaced, the token is a
made-up string, and DISCORD_STATE points at a throwaway directory.
"""

import asyncio
import hashlib
import importlib.util
import io
import json
import os
import sys
from contextlib import redirect_stderr
from types import SimpleNamespace

sys.dont_write_bytecode = True


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class OracleWebhook:
    """A webhook whose url and token are the ones Discord hands out."""

    def __init__(self, hook_id, name, avatar=None, message_ids=None):
        self.id = str(hook_id)
        self.name = name
        self.token = "tok-%s" % hook_id
        self.url = "https://discord.com/api/webhooks/%s/%s" % (self.id, self.token)
        self.avatar = avatar
        self.deleted = False
        self.edits = []
        self.sent = []
        self.message_ids = message_ids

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
        uploads = []
        for item in kwargs.get("files", []):
            item.fp.seek(0)
            data = item.fp.read()
            uploads.append([item.filename, hashlib.sha1(data).hexdigest()[:8], len(data)])
        self.sent.append({"content": content, "username": username, "files": uploads})
        if not wait:
            return None
        message_id = self.message_ids.pop(0) if self.message_ids else "800"
        return SimpleNamespace(id=str(message_id), content=content or "")


class World:
    """The guild, channels, webhooks and messages both sides act on."""

    def __init__(self, tool, world, state, fakes):
        self.tool = tool
        self.fakes = fakes
        self.world = world
        self.state = state
        self.message_ids = list(world.get("message_ids") or [])
        self.created_categories = 0
        self.created_text = 0
        self.created_hooks = 0
        self.channels = {}
        self.hooks = {}
        self.hooks_by_url = {}
        self.guild = None
        self.client = None
        self.attach_data = world.get("files") or {}

    def build(self):
        import discord

        fakes = self.fakes
        guild = fakes.FakeGuild(str((self.world.get("guild") or {}).get("id") or "9"))
        self.guild = guild
        for cid, entry in (self.world.get("channels") or {}).items():
            ctype = entry.get("type", 0)
            channel = fakes.FakeChannel(
                int(cid), name=entry.get("name"),
                type=discord.ChannelType.category if ctype == 4 else discord.ChannelType.text)
            self.channels[str(cid)] = channel
            guild._channels.append(channel)
        for cid, hooks in (self.world.get("webhooks") or {}).items():
            target = self.channels.get(str(cid))
            if target is None:
                continue
            for item in hooks:
                hook = OracleWebhook(item["id"], item["name"], message_ids=self.message_ids)
                target._webhooks.append(hook)
                self.hooks[str(item["id"])] = hook
                self.hooks_by_url[hook.url] = hook
        for cid, items in (self.world.get("messages") or {}).items():
            target = self.channels.get(str(cid))
            if target is None:
                continue
            for item in items:
                target._messages.append(fakes.FakeMessage(
                    int(item["id"]), content=item.get("content"),
                    author=fakes.FakeAuthor(
                        name=(item.get("author") or {}).get("username"),
                        global_name=(item.get("author") or {}).get("global_name")),
                    attachments=[fakes.FakeAttachment(
                        att.get("filename"), att.get("content_type"),
                        self.attach_data.get(att.get("filename", ""), {}).get("text", "").encode())
                        for att in item.get("attachments") or []],
                    reference=SimpleNamespace(message_id=item["reference"]["message_id"])
                    if item.get("reference") else None,
                    referenced_message=SimpleNamespace(**item["referenced_message"])
                    if item.get("referenced_message") else None,
                    created_at=item.get("timestamp") or "2026-12-07T00:00:00+00:00"))
        self.client = fakes.FakeClient(guilds={str(guild.id): guild},
                                       channels=dict(self.channels))
        return self

    def patch(self):
        tool = self.tool
        client = self.client
        world = self

        async def create_webhook(channel, *, name, avatar=None, reason=None):
            world.created_hooks += 1
            hook = OracleWebhook(700 + world.created_hooks - 1, name, avatar=avatar,
                                 message_ids=world.message_ids)
            channel.created_webhooks.append(hook)
            channel._webhooks.append(hook)
            return hook

        async def create_category(guild_self, name, **_kwargs):
            import discord

            world.created_categories += 1
            made = self.fakes.FakeChannel(300 + world.created_categories - 1, name=name,
                                          type=discord.ChannelType.category)
            self.guild.created_categories.append(made)
            self.guild._channels.append(made)
            return made

        async def create_text_channel(guild_self, name, *, category=None, **_kwargs):
            import discord

            world.created_text += 1
            made = self.fakes.FakeChannel(400 + world.created_text - 1, name=name,
                                          type=discord.ChannelType.text, category=category)
            self.created_text_channels = getattr(self, "created_text_channels", [])
            self.created_text_channels.append((name, category))
            self.guild._channels.append(made)
            self.channels[str(made.id)] = wrap(made)
            client.channels[str(made.id)] = made
            return made

        def wrap(channel):
            def made(name, avatar=None, reason=None):
                return create_webhook(channel, name=name, avatar=avatar)

            channel.create_webhook = made
            return channel

        for channel in self.channels.values():
            wrap(channel)
        self.guild.create_category = (lambda name, **kw: create_category(self.guild, name, **kw))
        self.guild.create_text_channel = (
            lambda name, *, category=None, **kw: create_text_channel(self.guild, name, category=category, **kw))

        tool.read_keys = lambda: ("stub-token", "111")
        tool.run_gateway = lambda make_coro: asyncio.run(make_coro(client))

    def patch_webhooks(self):
        import discord

        def from_url(url, **_kwargs):
            if url in self.hooks_by_url:
                return self.hooks_by_url[url]
            hook = OracleWebhook(900 + len(self.hooks_by_url), "adhoc", message_ids=self.message_ids)
            self.hooks_by_url[url] = hook
            return hook

        original = discord.Webhook.from_url
        discord.Webhook.from_url = from_url
        return original

    def seed(self):
        seed = self.world.get("seed") or {}
        if "routes" in seed:
            self.tool.save_routes(seed["routes"])
        if "webhooks" in seed:
            self.tool.save_webhooks(seed["webhooks"])
        if "commands" in seed:
            self.tool.save_registry(seed["commands"])


def read_json(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def state_files(state):
    out = {}
    for name in ("webhooks.json", "replies.json", "commands.json", "routes.json"):
        path = os.path.join(state, name)
        if os.path.exists(path):
            out[name] = read_json(path)
    return out


def run_ops(tool, world, state, fakes):
    built = World(tool, world, state, fakes).build()
    built.patch()
    original = built.patch_webhooks()
    stderr = io.StringIO()
    answers = []
    try:
        built.seed()
        with redirect_stderr(stderr):
            for request in world.get("ops") or []:
                answers.append(tool.handle_request(request))
    finally:
        import discord
        discord.Webhook.from_url = original
    return {"answers": answers, "stderr": stderr.getvalue().splitlines(),
            "files": state_files(state)}


def run_fanout(tool, world, state, fakes):
    built = World(tool, world, state, fakes).build()
    built.patch()
    built.seed()
    runs = []
    real_run = tool.subprocess.run

    def fake_run(cmd, input=None, env=None, timeout=None, stdout=None, stderr=None):
        env = dict(env or {})
        runs.append([
            env.get("DISCORD_CHANNEL", ""),
            env.get("DISCORD_MSG_ID", ""),
            env.get("DISCORD_AUTHOR", ""),
            env.get("DISCORD_REPLY_TO", ""),
            env.get("DISCORD_MENTION", ""),
            env.get("DISCORD_REPLY_TEXT", ""),
            (input or b"").decode("utf-8"),
        ])
        return SimpleNamespace(returncode=0)

    tool.subprocess.run = fake_run
    stderr = io.StringIO()
    fired = []
    try:
        watcher = tool.Watcher(int(world.get("user_id") or 111))
        with redirect_stderr(stderr):
            for item in world.get("fanout") or []:
                message = SimpleNamespace(
                    id=item["id"], content=item.get("content") or "",
                    attachments=[SimpleNamespace(filename=name)
                                 for name in item.get("attachment_names") or []],
                    reference=SimpleNamespace(message_id=item["reference"])
                    if item.get("reference") else None,
                    reply_text=item.get("reply_text") or "",
                    author=SimpleNamespace(id=item.get("author_id"),
                                           name=item.get("author_name"),
                                           bot=bool(item.get("author_bot"))),
                    webhook_id=item.get("webhook_id"))
                fired.append(watcher.handle_group(message, item["channel"]))
    finally:
        tool.subprocess.run = real_run
    return {"runs": runs, "fired": fired, "stderr": stderr.getvalue().splitlines()}


def main():
    mode, world_path, state = sys.argv[1], sys.argv[2], sys.argv[3]
    here = os.path.dirname(os.path.abspath(__file__))
    repo = os.path.dirname(os.path.dirname(here))
    tooling = os.path.join(repo, "tooling")
    sys.path.insert(0, tooling)
    world = read_json(world_path)
    os.environ["DISCORD_STATE"] = state
    os.environ["DISCORD_GUILD_ID"] = str((world.get("guild") or {}).get("id") or "9")
    tool = load_module("discord_bot_service_oracle",
                       os.path.join(tooling, "discord-bot-service.py"))
    fakes = load_module("discord_bot_service_fakes",
                        os.path.join(tooling, "tests", "test-discord-service.py"))
    if mode == "ops":
        result = run_ops(tool, world, state, fakes)
    elif mode == "fanout":
        result = run_fanout(tool, world, state, fakes)
    else:
        raise SystemExit("oracle takes ops or fanout")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
