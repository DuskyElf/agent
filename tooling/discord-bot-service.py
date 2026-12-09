"""IPC interface. One JSON object per line on ipc.sock, one reply object
per line. Every reply carries ok True or False, failures add a one-line
error. discord.py speaks this protocol; nothing else should have to.

    {"op": "send", "text", "files", "reply_to", "channel", "bot"}
        -> {"ok": True, "id"}
    {"op": "read", "limit", "before", "channel"}
        -> {"ok": True, "lines", "warnings"}
    {"op": "reply.context", "reply_to", "channel"}
        -> {"ok": True, "text", "url"}
    {"op": "provision.ensure_category", "name"} -> {"ok": True, "id"}
    {"op": "provision.create_channel", "name", "kind"} -> {"ok": True, "id"}
    {"op": "provision.delete_channel", "channel"} -> {"ok": True}
    {"op": "provision.rename_channel", "channel", "name"}
        -> {"ok": True, "old_name"}
    {"op": "provision.ensure_webhook", "channel", "name", "avatar_b64"}
        -> {"ok": True}
    {"op": "provision.rename_webhook", "channel", "old_name", "new_name"}
        -> {"ok": True}
    {"op": "provision.webhook_avatar", "channel", "name"}
        -> {"ok": True, "avatar_b64"}
    {"op": "provision.delete_webhook", "channel", "name"} -> {"ok": True}
    {"op": "registry.register_channel", "channel", "command"} -> {"ok": True}
    {"op": "registry.unregister_channel", "channel"} -> {"ok": True}
    {"op": "registry.register_mention", "name", "command"} -> {"ok": True}
    {"op": "registry.unregister_mention", "name"} -> {"ok": True}
    {"op": "registry.list"} -> {"ok": True, "channels", "mentions"}
    {"op": "routes.channels"} -> {"ok": True, "channels"}

text is the target message's content, or "" when history cannot read it.
url is its Discord jump link, built from the message's guild or
DISCORD_GUILD_ID plus the channel and message ids, or "" when an id is
unknown. A send refused because webhooks cannot reply also carries
"code": "reply_unsupported" beside its error line.

kind is bot or group. channel is required for provision calls and for
send and read. Unknown ops fail naming the op.

Keep the Discord guild gateway connected. This service stays on."

    discord-bot-service

One process owns one gateway connection: for the user it runs the
channel command then any mention commands, and for webhook or bot posts
only the mentions. It never posts command output to Discord.
It also answers the `discord` client over a unix socket in the state dir
(ipc.sock, newline-delimited JSON, one request and one response per
line): `send` posts one message through the channel bot webhook, `read`
prints recent messages with ids, authors, times, reply refs and local
image paths.

The bot watches guild channels for one user, plus mentions from other
bots. Secrets live in ~/.pi/user/discord/keys.env, read on every
request:

    DISCORD_BOT_TOKEN=...
    DISCORD_USER_ID=...

Set DISCORD_KEYS to read another file. A missing file, or a missing or
empty value, fails with one line naming the file. The gateway loop instead
logs that line and retries, so the service waits for the user to add
secrets while its socket answers.

discord-commands.json in notes/state maps
channel ids and mention names to bash commands; a corrupt file loads as
empty and writes are atomic. A user message runs its channel command with
`sh -c`, the message text on stdin, then each named mention once. A
webhook or bot post runs only the named mentions, never the channel
command, and a bot's mention of itself is skipped. Each message the
fan-out handles also logs one stderr line with its channel and message
ids, the tags of what ran or failed, and what was skipped and why, never
the message text; an unregistered mention appears there as a count,
because its name came from the body. A failed run logs one line. One
forwarder runs at a time per state
dir: a second one exits naming the lock. State lives in
~/.pi/agent/.tmp/discord, or DISCORD_STATE elsewhere. Each post that
reaches Discord also stamps replies.json with that bot's last reply time,
which bots.py reads to decide whether a message wakes the bot with fresh
context.
"""

import argparse
import asyncio
import base64
import errno
import fcntl
import json
import logging
import os
import re
import socketserver
import struct
import sys
import threading
import time
import zlib
from types import SimpleNamespace

# This file sits next to discord.py, which is the thin client, so its own
# directory shadows the discord.py library on sys.path. Hide that directory
# just for the library import, then put it back for the sibling tools.
_here = os.path.dirname(os.path.abspath(__file__))
_saved_path = sys.path[:]
sys.path[:] = [entry for entry in _saved_path if os.path.abspath(entry or ".") != _here]
try:
    import discord
finally:
    sys.path[:] = _saved_path

import io
import subprocess

import channels as channels_lib

def keys_file():
    return os.path.expanduser(os.environ.get("DISCORD_KEYS") or "~/.pi/user/discord/keys.env")


def state_dir():
    return os.path.expanduser(os.environ.get("DISCORD_STATE") or "~/.pi/agent/.tmp/discord")


def ipc_path():
    return os.path.join(state_dir(), "ipc.sock")
IDLE_DEFAULT_SECONDS = 600
MAX_SEND_CHARS = 2000
MAX_SEND_FILES = 10
AVATAR_MAX_BYTES = 7 * 1024 * 1024
BOTS_CATEGORY = "Bots"
GROUPS_CATEGORY = "Groups"


class DiscordFailed(Exception):
    pass


def one_line(text):
    return " ".join(str(text).split())


def read_keys():
    """(token, user_id) or raise DiscordFailed with one line naming the file."""
    values = {}
    keys = keys_file()
    try:
        with open(keys, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                name, _, value = line.partition("=")
                values[name.strip().removeprefix("export ")] = value.strip().strip("'\"")
    except (OSError, UnicodeDecodeError):
        raise DiscordFailed(f"discord: no secrets at {keys}")
    token = values.get("DISCORD_BOT_TOKEN", "")
    user_id = values.get("DISCORD_USER_ID", "")
    if not token or not user_id:
        raise DiscordFailed(f"discord: DISCORD_BOT_TOKEN or DISCORD_USER_ID missing in {keys}")
    return token, user_id


CALL_TIMEOUT = 30

_gateway = {"client": None, "loop": None}


def remember_gateway(client):
    """Point IPC threads at this connected client and its running loop."""
    _gateway["client"] = client
    _gateway["loop"] = asyncio.get_running_loop()


def _nested_detail(node):
    """The first message in nested library errors, or ""."""
    if isinstance(node, dict):
        if isinstance(node.get("message"), str):
            return one_line(node["message"])
        for value in node.values():
            found = _nested_detail(value)
            if found:
                return found
    elif isinstance(node, list):
        for value in node:
            found = _nested_detail(value)
            if found:
                return found
    return ""


def library_refusal(exc):
    """The one-line discord refusal for a library failure."""
    status = getattr(exc, "status", None)
    if status is not None:
        raw = getattr(exc, "text", "") or ""
        if not isinstance(raw, str):
            raw = str(raw)
        lines = raw.splitlines()
        base = one_line(lines[0]) if lines else ""
        errors = getattr(exc, "_errors", None)
        detail = _nested_detail(errors) if errors else ""
        if not detail and len(lines) > 1:
            detail = one_line(" ".join(lines[1:]))
        combined = " ".join(part for part in [base, detail] if part)
        if not combined:
            combined = one_line(raw)
        return DiscordFailed(
            f"discord: HTTP {status} {combined}".strip()[:300])
    return DiscordFailed(f"discord: {one_line(exc)}"[:300] or "discord: the request failed")


def run_gateway(make_coro):
    """Await make_coro(client) on the gateway loop, waiting bounded.

    Called from IPC handler threads; the gateway owns the connection.
    Library errors become the one-line discord refusal.
    """
    client = _gateway.get("client")
    loop = _gateway.get("loop")
    if client is None or loop is None or not loop.is_running():
        raise DiscordFailed("discord: the gateway is not connected")
    future = asyncio.run_coroutine_threadsafe(make_coro(client), loop)
    try:
        return future.result(timeout=CALL_TIMEOUT)
    except TimeoutError:
        future.cancel()
        raise DiscordFailed("discord: Discord timed out")
    except discord.HTTPException as exc:
        raise library_refusal(exc)
    except discord.DiscordException as exc:
        raise library_refusal(exc)


def read_file(path):
    """The bytes of one file, or DiscordFailed naming it."""
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except OSError as exc:
        raise DiscordFailed(f"discord: cannot read {path}: {one_line(exc)}"[:300])


def read_files(paths):
    """[(filename, bytes)] for the --file paths, or raise DiscordFailed."""
    return [(os.path.basename(path) or "file", read_file(path)) for path in paths]


def channel_problem(channel):
    """The one-line refusal for a channel id, or "" when it is usable."""
    if not isinstance(channel, str) or not channel.strip():
        return "discord: channel needs an id"
    if not channel.strip().isdigit():
        return "discord: channel must be a channel id"
    return ""


def reply_problem(reply_to):
    """The one-line refusal for a reply id, or "" when it is usable."""
    if reply_to is None:
        return ""
    if (not isinstance(reply_to, str) or not reply_to.strip().isdigit()
            or int(reply_to.strip()) < 1):
        return "discord: reply_to must be a message id"
    return ""


def send_problem(text, paths, channel=None, bot=None):
    """The one-line refusal for this send, or "" when it may go."""
    if channel is not None:
        if not isinstance(channel, str) or not channel.strip():
            return "discord: channel needs an id"
        if not channel.strip().isdigit():
            return "discord: channel must be a channel id"
    if bot is not None:
        if not isinstance(bot, str) or not bot.strip():
            return "discord: --as needs a bot name"
    if bot is not None and channel is None:
        return "discord: --as needs --channel"
    if not text.strip() and not paths:
        return "discord: send needs a message or a file"
    if len(text.encode("utf-16-le")) // 2 > MAX_SEND_CHARS:
        return f"discord: message is {len(text)} characters, Discord takes {MAX_SEND_CHARS}"
    if len(paths) > MAX_SEND_FILES:
        return f"discord: {len(paths)} files, Discord takes {MAX_SEND_FILES} with one message"
    return ""


def format_message(message):
    author = getattr(message, "author", None)
    # The library calls the poster's name `name`; `username` was never an
    # attribute, so webhook and bot posts fell through to "?". This is the
    # same name the watcher forwards as DISCORD_AUTHOR, so a read shows who
    # the forward line would name.
    name = (getattr(author, "name", None)
            or getattr(author, "global_name", None) or "?")
    reference = getattr(message, "reference", None)
    reply = getattr(reference, "message_id", None) or "none"
    if reply == "none":
        resolved = getattr(message, "referenced_message", None)
        reply = getattr(resolved, "id", None) or "none"
    stamp = getattr(message, "created_at", "")
    stamp = stamp.isoformat() if hasattr(stamp, "isoformat") else stamp
    text = one_line(getattr(message, "content", None) or "")
    return f"[{getattr(message, 'id', '?')}] {name} {stamp} (reply to {reply}): {text}"


IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp")
ATTACHMENTS_MAX_BYTES = 100 * 1024 * 1024


def is_image_attachment(att):
    content_type = (getattr(att, "content_type", None) or "").lower()
    if content_type.startswith("image/"):
        return True
    return (getattr(att, "filename", None) or "").lower().endswith(IMAGE_EXTS)


def attachments_dir():
    directory = os.path.join(state_dir(), "attachments")
    os.makedirs(state_dir(), mode=0o700, exist_ok=True)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    return os.path.abspath(directory)


def safe_attachment_name(filename):
    base = (filename or "").replace("\\", "/").split("/")[-1].strip()
    if not base or base in (".", ".."):
        return "file"
    return base


def fetch_attachment_bytes(attachment):
    """The bytes of one attachment through the gateway loop."""
    return run_gateway(lambda _client: attachment.read())


def prune_attachments(directory, keep=()):
    """Delete oldest files in directory until total bytes fit the cap.

    Oldest mtime first. Paths in keep are never deleted; when a kept
    file alone exceeds the cap it is kept and pruning stops. Only
    regular files directly inside directory are touched. Failures print
    one stderr line and never raise.
    """
    try:
        base = os.path.abspath(directory)
        if isinstance(keep, str):
            keep_set = {os.path.abspath(keep)}
        else:
            keep_set = {os.path.abspath(path) for path in keep}
        entries = []
        total = 0
        for name in os.listdir(base):
            full = os.path.abspath(os.path.join(base, name))
            if os.path.dirname(full) != base:
                continue
            try:
                stat = os.stat(full)
            except OSError:
                continue
            if not os.path.isfile(full):
                continue
            total += stat.st_size
            entries.append((stat.st_mtime, stat.st_size, full))
        if total <= ATTACHMENTS_MAX_BYTES:
            return
        entries.sort()
        failed = False
        for _, size, full in entries:
            if total <= ATTACHMENTS_MAX_BYTES:
                break
            if full in keep_set:
                continue
            try:
                os.remove(full)
            except OSError:
                failed = True
                continue
            total -= size
        if failed:
            print("discord: cannot prune some attachments", file=sys.stderr)
    except OSError as exc:
        print(f"discord: cannot prune attachments: {one_line(exc)}"[:300],
              file=sys.stderr)
    except Exception as exc:
        print(f"discord: cannot prune attachments: {one_line(exc)}"[:300],
              file=sys.stderr)


def local_image_paths(item, directory, warn):
    """Local paths for a message's image attachments, downloading as needed.

    Failures go into warn, so the IPC caller can print them as its own errors."""
    msg_id = getattr(item, "id", None) or "unknown"
    paths = []
    fresh = []
    attachments = getattr(item, "attachments", None) or []
    for idx, att in enumerate(attachments):
        if not is_image_attachment(att):
            continue
        name = safe_attachment_name(getattr(att, "filename", None))
        path = os.path.join(directory, f"{msg_id}-{idx}-{name}")
        if os.path.exists(path):
            paths.append(path)
            continue
        try:
            content = fetch_attachment_bytes(att)
        except Exception as exc:
            warn.append(f"discord: cannot save image for message {msg_id}: {one_line(exc)}"[:300])
            continue
        try:
            with open(path, "wb") as handle:
                handle.write(content)
            os.chmod(path, 0o600)
        except OSError as exc:
            warn.append(f"discord: cannot save image for message {msg_id}: {one_line(exc)}"[:300])
            continue
        paths.append(path)
        fresh.append(path)
    if fresh:
        prune_attachments(directory, fresh)
    return paths


async def read_channel_history(client, channel, limit, before=None, after=None):
    """Newest messages first from the API, returned oldest-first.

    oldest_first False asks for the newest N overall or the newest N before
    the cursor; the sort then prints them chronological. True would answer
    the oldest messages in the channel instead."""
    target = await client.fetch_channel(int(channel))
    kwargs = {"limit": limit, "oldest_first": False}
    if before:
        kwargs["before"] = discord.Object(id=int(before))
    if after:
        kwargs["after"] = discord.Object(id=int(after))
    items = [message async for message in target.history(**kwargs)]
    return sorted(items, key=lambda message: int(message.id))


def fetch_messages(channel, limit, before=None, after=None):
    return run_gateway(lambda client: read_channel_history(
        client, channel, limit, before=before, after=after))


def render_lines(items):
    """(lines, warnings) for fetched messages: one line plus image paths."""
    warnings = []
    try:
        directory = attachments_dir()
    except OSError as exc:
        warnings.append(f"discord: cannot use the attachments dir: {one_line(exc)}"[:300])
        directory = None
    lines = []
    for item in items:
        lines.append(format_message(item))
        if directory is None:
            continue
        for path in local_image_paths(item, directory, warnings):
            lines.append(f"  image: {path}")
    return lines, warnings


def read_channel_lines(channel_id, limit, before):
    """(lines, warnings) for `discord read --channel`."""
    read_keys()
    items = fetch_messages(channel_id, limit, before=before)
    return render_lines(items)


def reply_message_text(message):
    """The message content for a quote, or "" when it cannot be read."""
    if message is None:
        return ""
    try:
        content = getattr(message, "content", "")
    except Exception:  # noqa: BLE001
        return ""
    return content if isinstance(content, str) else ""


def reply_jump_url(channel_id, reply_to, message=None):
    """The Discord jump URL for one target, or "" when an id is unknown."""
    gid = ""
    if message is not None:
        guild = getattr(message, "guild", None)
        gid = (getattr(guild, "id", None)
               or getattr(message, "guild_id", None) or "")
    if not gid:
        gid = os.environ.get("DISCORD_GUILD_ID") or ""
    parts = (str(gid).strip(), str(channel_id).strip(), str(reply_to).strip())
    if not all(part.isdigit() for part in parts):
        return ""
    return "https://discord.com/channels/" + "/".join(parts)


def reply_context(channel_id, reply_to):
    """(text, url) for one id, from the newest message before id + 1.

    A failed history read leaves the client a jump link from the ids and
    no invented text.
    """
    message = None
    try:
        items = fetch_messages(channel_id, 1, before=str(int(reply_to) + 1))
    except Exception as exc:  # noqa: BLE001
        print(f"discord: cannot read reply context: {one_line(exc)}"[:300],
              file=sys.stderr)
    else:
        if items and str(items[0].id) == reply_to:
            message = items[0]
    return reply_message_text(message), reply_jump_url(channel_id, reply_to, message)


def lock_path():
    directory = state_dir()
    os.makedirs(directory, mode=0o700, exist_ok=True)
    return os.path.join(directory, "watch.lock")


def registry_path():
    """The registry file: notes/state, or the DISCORD_STATE override."""
    override = os.environ.get("DISCORD_STATE")
    if override:
        return os.path.join(state_dir(), "commands.json")
    return os.path.join(os.path.expanduser("~/.pi/agent/notes/state"),
                         "discord-commands.json")


def load_registry(path=None):
    """({"channels": {channel: command}, "mentions": {name: command}})."""
    path = path or registry_path()
    try:
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, UnicodeDecodeError):
        return {"channels": {}, "mentions": {}}
    if not isinstance(raw, dict):
        return {"channels": {}, "mentions": {}}
    raw_channels = raw.get("channels")
    channels = {}
    if isinstance(raw_channels, dict):
        for channel, command in raw_channels.items():
            if not isinstance(channel, str) or not channel.strip().isdigit():
                continue
            if not isinstance(command, str) or not command.strip():
                continue
            channels[channel.strip()] = command
    raw_mentions = raw.get("mentions")
    mentions = {}
    if isinstance(raw_mentions, dict):
        for name, command in raw_mentions.items():
            if not isinstance(name, str) or not name.strip():
                continue
            if not isinstance(command, str) or not command.strip():
                continue
            cleaned = name.strip()
            if cleaned.startswith("@"):
                cleaned = cleaned[1:].strip()
            if not cleaned:
                continue
            if len(cleaned.split()) != 1:
                continue
            mentions[cleaned] = command
    return {"channels": channels, "mentions": mentions}


def save_registry(data, path=None):
    path = path or registry_path()
    os.makedirs(os.path.dirname(path) or ".", mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle)
    os.replace(tmp, path)


def routes_path():
    return os.path.join(state_dir(), "routes.json")


def load_routes(path=None):
    """({"channels": {channel: {"bots": [...], "kind": ...}}, "bots": {...}})."""
    path = path or routes_path()
    try:
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, UnicodeDecodeError):
        return {"channels": {}, "bots": {}}
    if not isinstance(raw, dict):
        return {"channels": {}, "bots": {}}
    raw_channels = raw.get("channels", raw)
    if not isinstance(raw_channels, dict):
        raw_channels = {}
    channels = {}
    for channel, value in raw_channels.items():
        if channel == "bots":
            continue
        if not isinstance(channel, str) or not channel.strip().isdigit():
            continue
        cid = channel.strip()
        if isinstance(value, list):
            clean = [n.strip() for n in value
                     if isinstance(n, str) and n.strip()]
            if clean:
                channels[cid] = {"bots": clean, "kind": "bot"}
        elif isinstance(value, dict):
            raw_bots = value.get("bots", [])
            kind = value.get("kind", "bot")
            if kind not in ("bot", "group"):
                kind = "bot"
            if not isinstance(raw_bots, list):
                continue
            clean = [n.strip() for n in raw_bots
                     if isinstance(n, str) and n.strip()]
            if clean or kind == "group":
                seen = set()
                uniq = []
                for name in clean:
                    if name not in seen:
                        seen.add(name)
                        uniq.append(name)
                entry = {"bots": uniq, "kind": kind}
                stored = value.get("name")
                if isinstance(stored, str) and stored.strip():
                    entry["name"] = stored.strip()
                channels[cid] = entry
    raw_bots = raw.get("bots")
    bots = {}
    if isinstance(raw_bots, dict):
        for name, config in raw_bots.items():
            if not isinstance(name, str) or not name.strip():
                continue
            if not isinstance(config, dict):
                continue
            project = config.get("project")
            title = config.get("title")
            if not isinstance(project, str) or not project.strip():
                continue
            if not isinstance(title, str) or not title.strip():
                continue
            try:
                idle = int(config.get("idle_seconds", IDLE_DEFAULT_SECONDS))
            except (TypeError, ValueError):
                idle = IDLE_DEFAULT_SECONDS
            if idle <= 0:
                idle = IDLE_DEFAULT_SECONDS
            bots[name.strip()] = {
                "display_name": config.get("display_name")
                if isinstance(config.get("display_name"), str)
                and config.get("display_name").strip()
                else name.strip(),
                "project": project.strip(),
                "title": title.strip(),
                "idle_seconds": idle,
            }
    return {"channels": channels, "bots": bots}


def save_routes(routes, path=None):
    path = path or routes_path()
    os.makedirs(os.path.dirname(path) or ".", mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(routes, handle)
    os.replace(tmp, path)


def replies_path():
    return os.path.join(state_dir(), "replies.json")


_reply_lock = threading.Lock()


def load_replies(path=None):
    """{bot name: epoch seconds of its last successful reply}.

    bots.py reads this same file to decide whether the next message wakes
    that bot with fresh context, so keep the shape here and there in step.
    A missing or corrupt file reads as no reply yet.
    """
    path = path or replies_path()
    try:
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, UnicodeDecodeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    replies = {}
    for name, when in raw.items():
        if not isinstance(name, str) or not name.strip():
            continue
        if isinstance(when, bool) or not isinstance(when, (int, float)):
            continue
        replies[name.strip()] = float(when)
    return replies


def save_replies(replies, path=None):
    path = path or replies_path()
    os.makedirs(os.path.dirname(path) or ".", mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(replies, handle)
    os.replace(tmp, path)


def mark_reply(name, when=None):
    """Record one posted message as the bot's last reply.

    A send that reached Discord stays a success even when the clock cannot be
    written, so a write failure only prints one line, as every other failure
    in this module does. The IPC server answers on several threads, so the
    read and the write under one lock keep one bot's stamp from dropping
    another's.
    """
    with _reply_lock:
        replies = load_replies()
        replies[name] = time.time() if when is None else float(when)
        try:
            save_replies(replies)
        except OSError as exc:
            print(f"discord: cannot record the reply time: {one_line(exc)}"[:300],
                  file=sys.stderr)


def webhooks_path():
    return os.path.join(state_dir(), "webhooks.json")


def load_webhooks(path=None):
    """The webhook state from the state dir, empty on corrupt.

    Returns {"channels": {channel: {name: url}}, "names": {name: url}}.
    "names" holds entries written before webhooks were keyed by channel;
    it is only a read fallback. Never logs a URL.
    """
    path = path or webhooks_path()
    try:
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, UnicodeDecodeError):
        return {"channels": {}, "names": {}}
    if not isinstance(raw, dict):
        return {"channels": {}, "names": {}}
    channels = {}
    names = {}
    for key, value in raw.items():
        if key == "channels" and isinstance(value, dict):
            for channel, per in value.items():
                if not isinstance(channel, str) or not channel.strip().isdigit():
                    continue
                if not isinstance(per, dict):
                    continue
                clean = {}
                for name, url in per.items():
                    if isinstance(name, str) and name.strip() \
                            and isinstance(url, str) and url.strip():
                        clean[name.strip()] = url.strip()
                if clean:
                    channels[channel.strip()] = clean
        elif key == "names" and isinstance(value, dict):
            for name, url in value.items():
                if isinstance(name, str) and name.strip() \
                        and isinstance(url, str) and url.strip():
                    names[name.strip()] = url.strip()
        elif isinstance(key, str) and key.strip() \
                and isinstance(value, str) and value.strip():
            # The old flat {name: url} shape.
            names[key.strip()] = value.strip()
    return {"channels": channels, "names": names}


def save_webhooks(data, path=None):
    """Store webhook URLs with mode 0600. Never logs the URL."""
    path = path or webhooks_path()
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle)
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def guild_id():
    value = (os.environ.get("DISCORD_GUILD_ID") or "").strip()
    if not value:
        raise DiscordFailed("discord: DISCORD_GUILD_ID is missing")
    return value


def slugify(name):
    return re.sub(r"[^a-z0-9]+", "-", (name or "").strip().lower()).strip("-")


def valid_png(data):
    if len(data) < 8 or data[:8] != b"\x89PNG\r\n\x1a\n":
        return False
    offset = 8
    found_ihdr = False
    found_iend = False
    idat = b""
    try:
        while offset + 8 <= len(data):
            (length,) = struct.unpack(">I", data[offset:offset + 4])
            ctype = data[offset + 4:offset + 8]
            offset += 8
            if offset + length + 4 > len(data):
                return False
            chunk = data[offset:offset + length]
            if ctype == b"IHDR":
                if found_ihdr or length != 13:
                    return False
                width, height, depth, color, _, _, _ = struct.unpack(">IIBBBBB", chunk)
                if width == 0 or height == 0:
                    return False
                if depth not in (1, 2, 4, 8, 16) or color not in (0, 2, 3, 4, 6):
                    return False
                found_ihdr = True
            elif ctype == b"IDAT":
                idat += chunk
            elif ctype == b"IEND":
                if length != 0:
                    return False
                found_iend = True
                offset += length + 4
                break
            elif not found_ihdr:
                return False
            offset += length + 4
    except (struct.error, ValueError):
        return False
    if not found_ihdr or not found_iend:
        return False
    if idat:
        try:
            zlib.decompress(idat)
        except zlib.error:
            return False
    return True


def decode_avatar(avatar_b64):
    """Avatar bytes for a base64 webhook avatar, validated before any call."""
    if avatar_b64 is None:
        return None
    if not isinstance(avatar_b64, str) or not avatar_b64.strip():
        raise DiscordFailed("discord: avatar is not a decodable PNG")
    try:
        data = base64.b64decode(avatar_b64.strip(), validate=True)
    except Exception:
        raise DiscordFailed("discord: avatar is not a decodable PNG")
    if len(data) > AVATAR_MAX_BYTES:
        raise DiscordFailed("discord: avatar is larger than 7 MB")
    if not valid_png(data):
        raise DiscordFailed("discord: avatar is not a decodable PNG")
    return data


async def gateway_guild(client, guild):
    """One guild object through the gateway client, cached or fetched."""
    found = client.get_guild(int(guild))
    if found is None:
        found = await client.fetch_guild(int(guild))
    return found


async def find_guild_channel(client, guild, matches):
    """(guild, channel_or_None) for the first guild channel where matches holds."""
    found = await gateway_guild(client, guild)
    for item in await found.fetch_channels():
        if matches(item):
            return found, item
    return found, None


async def _ensure_guild_category(client, guild, want):
    """The id of this category, creating it when missing."""
    found, match = await find_guild_channel(
        client, guild,
        lambda item: getattr(item, "type", None) == discord.ChannelType.category
        and getattr(item, "name", None) == want)
    if match is not None:
        return str(match.id)
    return str((await found.create_category(want)).id)


def provision_ensure_category(guild, name):
    if not isinstance(name, str) or not name.strip():
        raise DiscordFailed("discord: category needs a name")
    want = name.strip()
    return run_gateway(lambda client: _ensure_guild_category(client, guild, want))


def provision_create_channel(guild, name, category):
    slug = slugify(name) if isinstance(name, str) else ""
    if not slug:
        raise DiscordFailed("discord: channel name is empty")
    parent = category.strip() if isinstance(category, str) else ""
    if not parent:
        raise DiscordFailed("discord: category needs an id")
    return run_gateway(lambda client: _create_guild_channel(client, guild, slug, parent))


async def _create_guild_channel(client, guild, slug, parent):
    found = await gateway_guild(client, guild)
    if not parent.isdigit():
        parent = await _ensure_guild_category(client, found.id, parent)
    _, category = await find_guild_channel(
        client, found.id, lambda item: str(item.id) == parent)
    if category is None:
        raise DiscordFailed(f"discord: unknown category {parent}")
    return str((await found.create_text_channel(slug, category=category)).id)


def _check_channel_id(cid):
    if not isinstance(cid, str) or not cid.strip():
        raise DiscordFailed("discord: channel needs an id")
    if not cid.strip().isdigit():
        raise DiscordFailed("discord: channel must be a channel id")
    return cid.strip()


def provision_delete_channel(cid):
    want = _check_channel_id(cid)
    run_gateway(lambda client: _delete_library_channel(client, want))


async def _delete_library_channel(client, want):
    try:
        target = await client.fetch_channel(int(want))
    except discord.NotFound:
        return
    try:
        await target.delete()
    except discord.NotFound:
        pass


def provision_rename_channel(cid, name):
    """Rename a channel, returning its previous name."""
    want = _check_channel_id(cid)
    slug = slugify(name) if isinstance(name, str) else ""
    if not slug:
        raise DiscordFailed("discord: channel name is empty")
    return run_gateway(lambda client: _rename_library_channel(client, want, slug))


async def _rename_library_channel(client, want, slug):
    try:
        target = await client.fetch_channel(int(want))
    except discord.NotFound:
        raise DiscordFailed(f"discord: unknown channel {want}")
    old = getattr(target, "name", None) or ""
    if old != slug:
        await target.edit(name=slug)
    return old


async def fetch_channel_with_webhooks(client, channel):
    """The (channel, webhooks) pair for one channel id."""
    target = await client.fetch_channel(int(channel))
    return target, await target.webhooks()


async def _webhook_avatar_bytes(hook):
    """The avatar bytes a webhook already has, or None.

    Discord hands back an Asset, while tests and old callers may hold raw
    bytes. A failed read is treated as no avatar so an update may still run.
    """
    avatar = getattr(hook, "avatar", None)
    if avatar is None:
        return None
    if isinstance(avatar, (bytes, bytearray)):
        return bytes(avatar)
    read = getattr(avatar, "read", None)
    if read is None:
        return None
    try:
        return await read()
    except Exception:
        return None


def provision_ensure_webhook(channel, wname, avatar_b64):
    want_channel = _check_channel_id(channel)
    if not isinstance(wname, str) or not wname.strip():
        raise DiscordFailed("discord: webhook needs a name")
    want = wname.strip()
    avatar_data = decode_avatar(avatar_b64)
    hook_id, url = run_gateway(
        lambda client: _ensure_library_webhook(client, want_channel, want, avatar_data))
    if url:
        state = load_webhooks()
        state["channels"].setdefault(want_channel, {})[want] = url
        # A name-only entry that is this same webhook is now recorded by
        # channel; drop it so a re-provision leaves nothing stale behind.
        if state["names"].get(want) == url:
            del state["names"][want]
        save_webhooks(state)
    return hook_id


async def _ensure_library_webhook(client, want_channel, want, avatar_data):
    """The (id, url) of this webhook, creating or updating its avatar."""
    target, hooks = await fetch_channel_with_webhooks(client, want_channel)
    for hook in hooks:
        if getattr(hook, "name", None) == want:
            # Existing webhooks used to keep whatever avatar they were made
            # with. Update only when the wanted bytes differ.
            if avatar_data is not None \
                    and await _webhook_avatar_bytes(hook) != avatar_data:
                await hook.edit(avatar=avatar_data)
            return str(hook.id), getattr(hook, "url", None)
    created = await target.create_webhook(name=want, avatar=avatar_data)
    if not getattr(created, "url", None):
        raise DiscordFailed("discord: the webhook answer was malformed")
    return str(created.id), created.url


def provision_webhook_avatar(channel, wname):
    """The base64 avatar an existing webhook already has, or None."""
    want_channel = _check_channel_id(channel)
    if not isinstance(wname, str) or not wname.strip():
        raise DiscordFailed("discord: webhook needs a name")
    return run_gateway(
        lambda client: _read_library_webhook_avatar(client, want_channel, wname.strip()))


async def _read_library_webhook_avatar(client, want_channel, want):
    try:
        _, hooks = await fetch_channel_with_webhooks(client, want_channel)
    except discord.NotFound:
        return None
    for hook in hooks:
        if getattr(hook, "name", None) == want:
            data = await _webhook_avatar_bytes(hook)
            if not data:
                return None
            return base64.b64encode(data).decode("ascii")
    return None


def provision_delete_webhook(channel, wname):
    want_channel = _check_channel_id(channel)
    if not isinstance(wname, str) or not wname.strip():
        raise DiscordFailed("discord: webhook needs a name")
    want = wname.strip()
    deleted_url = run_gateway(
        lambda client: _delete_library_webhook(client, want_channel, want))
    state = load_webhooks()
    per = state["channels"].get(want_channel, {})
    per.pop(want, None)
    if not per:
        state["channels"].pop(want_channel, None)
    # Only the legacy entry for this same webhook is stale.
    if deleted_url and state["names"].get(want) == deleted_url:
        del state["names"][want]
    save_webhooks(state)


async def _delete_library_webhook(client, want_channel, want):
    """Delete this webhook, returning its url when one was deleted."""
    try:
        _, hooks = await fetch_channel_with_webhooks(client, want_channel)
    except discord.NotFound:
        return None
    deleted = None
    for hook in hooks:
        if getattr(hook, "name", None) == want:
            try:
                await hook.delete()
                deleted = getattr(hook, "url", None)
            except discord.NotFound:
                continue
    return deleted


def provision_rename_webhook(channel, old, new):
    """Rename one channel webhook, moving its stored URL with it."""
    want_channel = _check_channel_id(channel)
    for label, value in (("old", old), ("new", new)):
        if not isinstance(value, str) or not value.strip():
            raise DiscordFailed(f"discord: webhook {label} name needs a name")
    return run_gateway(lambda client: _rename_library_webhook(
        client, want_channel, old.strip(), new.strip()))


async def _rename_library_webhook(client, want_channel, old, new):
    try:
        _, hooks = await fetch_channel_with_webhooks(client, want_channel)
    except discord.NotFound:
        raise DiscordFailed(f"discord: unknown channel {want_channel}")
    olds = [hook for hook in hooks if getattr(hook, "name", None) == old]
    dups = [hook for hook in hooks if getattr(hook, "name", None) == new]
    if not olds:
        if dups:
            # A past ensure already made the new name; adopt it instead of
            # failing, so a retry after a half-moved rename still lands.
            _move_webhook_state(want_channel, old, new, getattr(dups[0], "url", None))
            return str(dups[0].id)
        raise DiscordFailed(f"discord: unknown webhook {old!r}"[:300])
    hook = olds[0]
    if old != new:
        await hook.edit(name=new)
        for extra in olds[1:] + dups:
            try:
                await extra.delete()
            except discord.NotFound:
                continue
    _move_webhook_state(want_channel, old, new, getattr(hook, "url", None))
    return str(hook.id)


def _move_webhook_state(channel, old, new, url):
    """Move one webhook URL from the old name to the new one. Never logs it.

    The surviving webhook's own URL wins. A deleted duplicate's stored URL
    must never stand in for it.
    """
    state = load_webhooks()
    per = state["channels"].get(str(channel), {})
    stored = per.pop(old, None)
    kept = (url or "") or (stored or "")
    if kept:
        per[new] = kept
    if per:
        state["channels"][str(channel)] = per
    else:
        state["channels"].pop(str(channel), None)
    if old in state["names"]:
        state["names"][new] = state["names"].pop(old)
    save_webhooks(state)


def channel_bots(routes, channel_id):
    """The bot list for one channel, old bare-list shape included."""
    entry = routes.get("channels", {}).get(str(channel_id))
    if entry is None:
        return []
    if isinstance(entry, list):
        return [n for n in entry if isinstance(n, str) and n.strip()]
    if isinstance(entry, dict):
        raw = entry.get("bots", [])
        if isinstance(raw, list):
            return [n for n in raw if isinstance(n, str) and n.strip()]
    return []


COMMAND_TIMEOUT = 120
MENTION_TRAILING = ",.!?:;)]}>"
MENTION_LEADING = "([{<'"


def mention_tokens(text):
    """Every @name in first-seen order, deduped, for one message."""
    found = []
    seen = set()
    for token in (text or "").split():
        stripped = token.lstrip(MENTION_LEADING)
        for idx, char in enumerate(stripped):
            if char != "@":
                continue
            if idx > 0 and stripped[idx - 1].isalnum():
                continue
            core = stripped[idx + 1:].split("@")[0].rstrip(MENTION_TRAILING)
            if not core or core in seen:
                continue
            seen.add(core)
            found.append(core)
    return found


def mention_command(mentions, token):
    """(key, command) for a mention token, exact first then case-insensitive.

    Discord matches a typed mention without regard to case while the registry
    key keeps the bot's own casing, so @SuperBot must still reach `superbot`.
    A folded draw between two keys settles on the earlier name, never on
    dict order.
    """
    if token in mentions:
        return token, mentions[token]
    folded = token.casefold()
    for key in sorted(mentions):
        if key.casefold() == folded:
            return key, mentions[key]
    return None, None


GATEWAY_WAIT = 15


def guild_intents():
    intents = discord.Intents.none()
    intents.guilds = True
    intents.guild_messages = True
    intents.message_content = True
    return intents


class Watcher:
    """Registry runner for guild messages.

    Blocking command runs stay in sync methods, which run in worker
    threads; the gateway client holds the async glue.
    """

    def __init__(self, user_id):
        self.user_int = int(user_id)
        self.listening = False
        self.log_prefix = "discord: service"

    def text_of(self, message):
        text = (message.content or "").strip()
        if text:
            return text
        names = [getattr(att, "filename", None) or "file" for att in (message.attachments or [])]
        if names:
            return "[attachments: %s]" % ", ".join(names[:5])
        return ""

    def run_one(self, command, text, channel_id, msg_id, author, replied_to,
                reply_text="", mention=""):
        """Run one registry command. Never raises; failures log one line.

        DISCORD_AUTHOR is the poster's name, the one a forwarded line shows
        as @author, and DISCORD_REPLY_TEXT is the text of the message being
        replied to, or "" when it could not be read.
        """
        env = dict(os.environ)
        env.update({"DISCORD_CHANNEL": str(channel_id),
                    "DISCORD_MSG_ID": str(msg_id),
                    "DISCORD_AUTHOR": str(author),
                    "DISCORD_REPLY_TO": str(replied_to or "none"),
                    "DISCORD_REPLY_TEXT": reply_text or "",
                    "DISCORD_MENTION": mention or ""})
        try:
            proc = subprocess.run(["sh", "-c", command],
                                  input=text.encode("utf-8"), env=env,
                                  timeout=COMMAND_TIMEOUT,
                                  stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL)
        except Exception as exc:
            print(f"{self.log_prefix}: command failed for {channel_id}: {one_line(exc)}",
                  file=sys.stderr)
            return False
        if proc.returncode != 0:
            print(f"{self.log_prefix}: command failed for {channel_id} "
                  f"with exit {proc.returncode}", file=sys.stderr)
            return False
        return True

    def log_fanout(self, channel_id, msg_id, fired, failed, skipped):
        """One stderr line per message: its ids, what ran, what was skipped."""
        parts = [f"channel={channel_id}", f"msg={msg_id}",
                 "ran=" + (",".join(fired) or "none")]
        if failed:
            parts.append("failed=" + ",".join(failed))
        if skipped:
            parts.append("skipped=" + "; ".join(skipped))
        print(f"{self.log_prefix}: message " + one_line(" ".join(parts)),
              file=sys.stderr)

    def run_for(self, message, channel_id):
        """Run the user's channel command then mentions, or a bot's mentions."""
        author = getattr(message, "author", None)
        bot_post = (getattr(message, "webhook_id", None) is not None
                    or getattr(author, "bot", False))
        from_user = (not bot_post
                     and getattr(author, "id", None) == self.user_int)
        if not from_user and not bot_post:
            return []
        text = self.text_of(message)
        if not text:
            return []
        ref = getattr(message, "reference", None)
        replied_to = str(getattr(ref, "message_id", None) or "none")
        # The service already holds the author's name; a forwarded line shows
        # it so the bot knows who spoke, not just which account id.
        name = str(getattr(author, "name", "") or "").strip()
        reply_text = getattr(message, "reply_text", None) or ""
        registry = load_registry()
        mentions = registry.get("mentions", {})
        fired = []
        failed = []
        skipped = []
        unknown = 0

        def run(tag, command, mention=""):
            if self.run_one(command, text, str(channel_id), str(message.id),
                            name, replied_to, reply_text, mention):
                fired.append(tag)
                return True
            failed.append(tag)
            return False

        # A user's message runs the channel command, which fans out to every
        # member. A bot's message runs only its mentions, so a bot has to ask
        # for another bot by name; without that rule bots would answer each
        # other in a loop.
        channel_cmd = registry.get("channels", {}).get(str(channel_id))
        fanned_out = False
        if channel_cmd:
            if from_user:
                fanned_out = run(f"channel:{channel_id}", channel_cmd)
            else:
                skipped.append("channel command (bot post)")
        # A mention inside a channel the fan-out already reached would wake
        # that bot twice for one message. The reach check folds case like the
        # registry lookup, since neither follows the typed casing.
        reached = {name.casefold() for name in channel_members(channel_id)} \
            if fanned_out else set()
        own = str(getattr(author, "name", "") or "").strip()
        for token in mention_tokens(text):
            if bot_post and token.casefold() == own.casefold():
                # The poster's own name, not the body, so it can be named.
                skipped.append(f"self mention {one_line(own)}")
                continue
            if token.casefold() in reached:
                skipped.append(f"mention:{token} (in the channel fan-out)")
                continue
            key, cmd = mention_command(mentions, token)
            if cmd is None:
                unknown += 1
                continue
            run(f"mention:{key}", cmd, token)
        if unknown:
            # The name itself came from the body, so only count it.
            skipped.append(f"unknown mentions {unknown}")
        self.log_fanout(channel_id, message.id, fired, failed, skipped)
        return fired

    def handle_group(self, message, channel_id):
        """Run one guild message: a user's command and mentions, a bot's mentions."""
        return self.run_for(message, str(channel_id))


class WatchClient(discord.Client):
    """The gateway listener: user messages and bot mentions in."""

    def __init__(self, watcher):
        super().__init__(intents=guild_intents())
        self.watcher = watcher

    async def guarded(self, fn, *arg):
        """Run blocking watcher IO one at a time across the event loop."""
        lock = getattr(self, "_io_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._io_lock = lock
        async with lock:
            return await asyncio.to_thread(fn, *arg)

    async def setup_hook(self):
        remember_gateway(self)

    async def on_ready(self):
        watcher = self.watcher
        print(f"{watcher.log_prefix}: listens to guilds", file=sys.stderr)
        watcher.listening = True

    async def on_message(self, message):
        await self.route_message(message)

    async def reply_text_of(self, message, channel):
        """The text of the message this one replies to, "" when unreadable.

        The gateway usually attaches the referenced message. When it does not,
        the reference is fetched, and a failed fetch is no text rather than a
        failed command.
        """
        referenced = getattr(message, "referenced_message", None)
        if referenced is not None:
            return getattr(referenced, "content", "") or ""
        message_id = getattr(getattr(message, "reference", None), "message_id", None)
        fetch = getattr(channel, "fetch_message", None)
        if not message_id or fetch is None:
            return ""
        try:
            found = await fetch(int(message_id))
        except Exception:
            return ""
        return getattr(found, "content", "") or ""

    async def route_message(self, message):
        watcher = self.watcher
        channel = getattr(message, "channel", None)
        channel_id = str(getattr(channel, "id", "") or "")
        if not getattr(message, "id", None) or not channel_id:
            return
        author = getattr(message, "author", None)
        author_id = getattr(author, "id", None)
        if self.user is not None and author_id == self.user.id:
            return
        snapshot = SimpleNamespace(id=message.id, content=message.content,
                                   attachments=message.attachments,
                                   reference=message.reference,
                                   reply_text=await self.reply_text_of(message, channel),
                                   author=SimpleNamespace(
                                       id=author_id,
                                       name=getattr(author, "name", ""),
                                       bot=getattr(author, "bot", False)),
                                   webhook_id=getattr(message, "webhook_id", None))
        await self.guarded(watcher.handle_group, snapshot, channel_id)


def webhook_env_key(bot_name):
    return "DISCORD_WEBHOOK_" + "".join(
        char if char.isalnum() else "_" for char in bot_name.upper())


def webhook_url(bot_name, channel=None):
    """The webhook URL: the channel's entry, then env, then a legacy name.

    Never logs the URL.
    """
    state = load_webhooks()
    if channel is not None:
        url = state["channels"].get(str(channel), {}).get(bot_name)
        if url:
            return url
    env = os.environ.get(webhook_env_key(bot_name), "")
    if env:
        return env
    return state["names"].get(bot_name, "")


async def send_webhook_message(client, url, display_name, text, channel=None, uploads=None):
    """Post text through one webhook, returns its id. Never logs the URL."""
    hook = discord.Webhook.from_url(url, client=client)
    kwargs = {}
    if display_name:
        kwargs["username"] = display_name
    if uploads:
        kwargs["files"] = [discord.File(io.BytesIO(data), filename=name)
                            for name, data in uploads]
    if channel is None:
        message = await hook.send(text, wait=True, **kwargs)
        return str(message.id) if message is not None else ""
    try:
        target = await client.fetch_channel(int(channel))
    except Exception:
        message = await hook.send(text, wait=True, **kwargs)
        return str(message.id) if message is not None else ""
    try:
        typing_cm = target.typing()
    except Exception:
        message = await hook.send(text, wait=True, **kwargs)
        return str(message.id) if message is not None else ""
    try:
        await typing_cm.__aenter__()
    except Exception:
        message = await hook.send(text, wait=True, **kwargs)
        return str(message.id) if message is not None else ""
    try:
        message = await hook.send(text, wait=True, **kwargs)
    finally:
        try:
            await typing_cm.__aexit__(None, None, None)
        except Exception:
            pass
    return str(message.id) if message is not None else ""


def post_webhook(url, display_name, text, channel=None, uploads=None):
    """Post text through a bot webhook, returns its id. Never logs the URL."""
    return run_gateway(lambda client: send_webhook_message(
        client, url, display_name, text, channel, uploads))


def route_send(channel, bot, text, files):
    """Post through the mapped bot webhook for a routed channel."""
    routes = load_routes()
    names = channel_bots(routes, str(channel))
    if not names:
        return {"ok": False, "error": f"discord: channel {channel} not configured"}
    if bot:
        if bot not in names:
            return {"ok": False, "error": f"discord: channel {channel} not configured"}
        chosen = bot
    else:
        chosen = names[0]
    config = routes["bots"].get(chosen)
    if config is None:
        return {"ok": False, "error": f"discord: bot {chosen} not configured"}
    try:
        uploads = read_files(files) if files else []
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}
    url = webhook_url(chosen, channel)
    if not url:
        return {"ok": False, "error": f"discord: no webhook for bot {chosen!r}"}
    try:
        message_id = post_webhook(
            url, config["display_name"], text, str(channel), uploads
        )
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}
    mark_reply(chosen)
    return {"ok": True, "id": message_id}


def ipc_send(request):
    """Post one message for the thin client, answering with its id."""
    text = request.get("text") or ""
    paths = request.get("files") or []
    reply_to = request.get("reply_to") or None
    channel = request.get("channel")
    bot = request.get("bot")
    if (not isinstance(text, str) or not isinstance(paths, list)
            or not all(isinstance(path, str) for path in paths)):
        return {"ok": False, "error": "discord: the send request was malformed"}
    problem = send_problem(text, paths, channel, bot)
    if problem:
        return {"ok": False, "error": problem}
    problem = reply_problem(reply_to)
    if problem:
        return {"ok": False, "error": problem}
    if channel is None:
        return {"ok": False, "error": "discord: channel needs an id"}
    if reply_to is not None:
        return {"ok": False, "error": "discord: reply_to is not supported on bot channels",
                "code": "reply_unsupported"}
    try:
        read_keys()
        name = bot.strip() if isinstance(bot, str) else bot
        return route_send(channel.strip(), name, text, paths)
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_read(request):
    """The lines `discord read` prints, for the thin client."""
    before = request.get("before") or None
    if before is not None:
        if not isinstance(before, str) or not before.strip().isdigit():
            return {"ok": False, "error": "discord: before must be a message id"}
        before = before.strip()
    channel = request.get("channel")
    if channel is not None:
        problem = channel_problem(channel)
        if problem:
            return {"ok": False, "error": problem}
    try:
        limit = int(request.get("limit", 10))
    except (TypeError, ValueError):
        return {"ok": False, "error": "discord: limit must be a whole number"}
    if limit < 1:
        return {"ok": False, "error": "discord: limit must be 1 or more"}
    if channel is None:
        return {"ok": False, "error": "discord: channel needs an id"}
    try:
        lines, warnings = read_channel_lines(channel.strip(), limit, before)
        return {"ok": True, "lines": lines, "warnings": warnings}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_reply_context(request):
    """Look up one reply target's text and jump URL for the client."""
    channel = request.get("channel")
    problem = channel_problem(channel)
    if problem:
        return {"ok": False, "error": problem}
    problem = reply_problem(request.get("reply_to"))
    if problem:
        return {"ok": False, "error": problem}
    reply_to = str(int(request["reply_to"].strip()))
    text, url = reply_context(channel.strip(), reply_to)
    return {"ok": True, "text": text, "url": url}


def ipc_provision_ensure_category(request):
    name = request.get("name")
    if not isinstance(name, str) or not name.strip():
        return {"ok": False, "error": "discord: category needs a name"}
    try:
        read_keys()
        guild = guild_id()
        return {"ok": True, "id": provision_ensure_category(guild, name.strip())}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_provision_create_channel(request):
    name = request.get("name")
    kind = request.get("kind")
    if not isinstance(name, str) or not name.strip():
        if not slugify(name if isinstance(name, str) else ""):
            return {"ok": False, "error": "discord: channel name is empty"}
        return {"ok": False, "error": "discord: channel name is empty"}
    if kind not in ("bot", "group"):
        return {"ok": False, "error": "discord: kind must be bot or group"}
    try:
        read_keys()
        guild = guild_id()
        category = BOTS_CATEGORY if kind == "bot" else GROUPS_CATEGORY
        category_id = provision_ensure_category(guild, category)
        return {"ok": True,
                "id": provision_create_channel(guild, name, category_id)}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_provision_delete_channel(request):
    cid = request.get("id")
    if not isinstance(cid, str) or not cid.strip():
        return {"ok": False, "error": "discord: channel needs an id"}
    if not cid.strip().isdigit():
        return {"ok": False, "error": "discord: channel must be a channel id"}
    try:
        read_keys()
        provision_delete_channel(cid.strip())
        return {"ok": True}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_provision_ensure_webhook(request):
    channel = request.get("channel")
    wname = request.get("name")
    avatar_b64 = request.get("avatar_b64")
    if avatar_b64 is not None and not isinstance(avatar_b64, str):
        return {"ok": False, "error": "discord: avatar is not a decodable PNG"}
    if not isinstance(channel, str) or not channel.strip():
        return {"ok": False, "error": "discord: channel needs an id"}
    if not channel.strip().isdigit():
        return {"ok": False, "error": "discord: channel must be a channel id"}
    if not isinstance(wname, str) or not wname.strip():
        return {"ok": False, "error": "discord: webhook needs a name"}
    try:
        decode_avatar(avatar_b64)
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}
    try:
        read_keys()
        provision_ensure_webhook(channel.strip(), wname.strip(), avatar_b64)
        return {"ok": True}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_provision_webhook_avatar(request):
    channel = request.get("channel")
    wname = request.get("name")
    if not isinstance(channel, str) or not channel.strip():
        return {"ok": False, "error": "discord: channel needs an id"}
    if not channel.strip().isdigit():
        return {"ok": False, "error": "discord: channel must be a channel id"}
    if not isinstance(wname, str) or not wname.strip():
        return {"ok": False, "error": "discord: webhook needs a name"}
    try:
        read_keys()
        avatar_b64 = provision_webhook_avatar(channel.strip(), wname.strip())
        return {"ok": True, "avatar_b64": avatar_b64}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_provision_delete_webhook(request):
    channel = request.get("channel")
    wname = request.get("name")
    if not isinstance(channel, str) or not channel.strip():
        return {"ok": False, "error": "discord: channel needs an id"}
    if not channel.strip().isdigit():
        return {"ok": False, "error": "discord: channel must be a channel id"}
    if not isinstance(wname, str) or not wname.strip():
        return {"ok": False, "error": "discord: webhook needs a name"}
    try:
        read_keys()
        provision_delete_webhook(channel.strip(), wname.strip())
        return {"ok": True}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_provision_rename_channel(request):
    channel = request.get("channel")
    name = request.get("name")
    if not isinstance(channel, str) or not channel.strip():
        return {"ok": False, "error": "discord: channel needs an id"}
    if not channel.strip().isdigit():
        return {"ok": False, "error": "discord: channel must be a channel id"}
    if not isinstance(name, str) or not name.strip():
        return {"ok": False, "error": "discord: channel name is empty"}
    try:
        read_keys()
        old_name = provision_rename_channel(channel.strip(), name.strip())
        return {"ok": True, "old_name": old_name}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_provision_rename_webhook(request):
    channel = request.get("channel")
    old = request.get("old_name")
    new = request.get("new_name")
    if not isinstance(channel, str) or not channel.strip():
        return {"ok": False, "error": "discord: channel needs an id"}
    if not channel.strip().isdigit():
        return {"ok": False, "error": "discord: channel must be a channel id"}
    if not isinstance(old, str) or not old.strip():
        return {"ok": False, "error": "discord: webhook old name needs a name"}
    if not isinstance(new, str) or not new.strip():
        return {"ok": False, "error": "discord: webhook new name needs a name"}
    try:
        read_keys()
        provision_rename_webhook(channel.strip(), old.strip(), new.strip())
        return {"ok": True}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def clean_registry_name(value):
    """Stripped mention name, or "" for a blank or malformed value."""
    if not isinstance(value, str):
        return ""
    cleaned = value.strip()
    if cleaned.startswith("@"):
        cleaned = cleaned[1:].strip()
    if not cleaned or len(cleaned.split()) != 1:
        return ""
    return cleaned


def ipc_registry_register_channel(request):
    channel = request.get("channel")
    command = request.get("command")
    if not isinstance(channel, str) or not channel.strip():
        return {"ok": False, "error": "discord: channel needs an id"}
    cid = channel.strip()
    if not cid.isdigit():
        return {"ok": False, "error": "discord: channel must be a channel id"}
    if not isinstance(command, str) or not command.strip():
        return {"ok": False, "error": "discord: command needs a command"}
    registry = load_registry()
    registry["channels"][cid] = command.strip()
    save_registry(registry)
    return {"ok": True}


def ipc_registry_unregister_channel(request):
    channel = request.get("channel")
    if not isinstance(channel, str) or not channel.strip():
        return {"ok": False, "error": "discord: channel needs an id"}
    cid = channel.strip()
    if not cid.isdigit():
        return {"ok": False, "error": "discord: channel must be a channel id"}
    registry = load_registry()
    registry["channels"].pop(cid, None)
    save_registry(registry)
    return {"ok": True}


def ipc_registry_register_mention(request):
    name = clean_registry_name(request.get("name"))
    command = request.get("command")
    if not name:
        if not isinstance(request.get("name"), str) or not str(request.get("name")).strip():
            return {"ok": False, "error": "discord: name needs a name"}
        return {"ok": False, "error": "discord: name must be a single word"}
    if not isinstance(command, str) or not command.strip():
        return {"ok": False, "error": "discord: command needs a command"}
    registry = load_registry()
    registry["mentions"][name] = command.strip()
    save_registry(registry)
    return {"ok": True}


def ipc_registry_unregister_mention(request):
    name = clean_registry_name(request.get("name"))
    if not name:
        if not isinstance(request.get("name"), str) or not str(request.get("name")).strip():
            return {"ok": False, "error": "discord: name needs a name"}
        return {"ok": False, "error": "discord: name must be a single word"}
    registry = load_registry()
    registry["mentions"].pop(name, None)
    save_registry(registry)
    return {"ok": True}


def ipc_registry_list(request):
    registry = load_registry()
    return {"ok": True, "channels": dict(registry.get("channels", {})),
            "mentions": dict(registry.get("mentions", {}))}


def channel_members(channel_id):
    """The bot names routed to one channel, empty when routes has none."""
    return channel_bots(load_routes(), str(channel_id))


def channels_answer(routes):
    """The routes channels, each with the readable name it is addressed by.

    The name is resolved here, beside the routing data, so bot-cli and the
    forwarded line cannot disagree about what a channel is called.
    """
    found = {}
    for cid, entry in routes.get("channels", {}).items():
        bots = channel_bots(routes, cid)
        found[cid] = {"name": channels_lib.channel_name(cid, entry),
                      "kind": entry.get("kind", "bot"),
                      "bots": bots}
    return found


def ipc_routes_channels(request):
    return {"ok": True, "channels": channels_answer(load_routes())}


def handle_request(request):
    """One reply for one request object, whatever goes wrong inside."""
    if not isinstance(request, dict):
        return {"ok": False, "error": "discord: the request was not an object"}
    try:
        if request.get("op") == "send":
            return ipc_send(request)
        if request.get("op") == "read":
            return ipc_read(request)
        if request.get("op") == "reply.context":
            return ipc_reply_context(request)
        if request.get("op") == "registry.register_channel":
            return ipc_registry_register_channel(request)
        if request.get("op") == "registry.unregister_channel":
            return ipc_registry_unregister_channel(request)
        if request.get("op") == "registry.register_mention":
            return ipc_registry_register_mention(request)
        if request.get("op") == "registry.unregister_mention":
            return ipc_registry_unregister_mention(request)
        if request.get("op") == "registry.list":
            return ipc_registry_list(request)
        if request.get("op") == "routes.channels":
            return ipc_routes_channels(request)
        if request.get("op") == "provision.ensure_category":
            return ipc_provision_ensure_category(request)
        if request.get("op") == "provision.create_channel":
            return ipc_provision_create_channel(request)
        if request.get("op") == "provision.delete_channel":
            return ipc_provision_delete_channel(request)
        if request.get("op") == "provision.rename_channel":
            return ipc_provision_rename_channel(request)
        if request.get("op") == "provision.ensure_webhook":
            return ipc_provision_ensure_webhook(request)
        if request.get("op") == "provision.rename_webhook":
            return ipc_provision_rename_webhook(request)
        if request.get("op") == "provision.webhook_avatar":
            return ipc_provision_webhook_avatar(request)
        if request.get("op") == "provision.delete_webhook":
            return ipc_provision_delete_webhook(request)
        return {"ok": False, "error": f"discord: unknown op {one_line(request.get('op'))!r}"[:300]}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:
        return {"ok": False, "error": f"discord: {one_line(exc)}"[:300]}


class IpcServer:
    """The send/read socket: newline-delimited JSON, one line back per line."""

    def __init__(self, path):
        self.path = path
        self.server = None

    def start(self):
        try:
            os.unlink(self.path)
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise DiscordFailed(f"discord: cannot replace {self.path}: {one_line(exc)}"[:300])

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                for line in self.rfile:
                    try:
                        request = json.loads(line)
                    except ValueError:
                        reply = {"ok": False, "error": "discord: the request was not JSON"}
                    else:
                        reply = handle_request(request)
                    self.wfile.write(json.dumps(reply).encode("utf-8") + b"\n")
                    self.wfile.flush()

        self.server = socketserver.ThreadingUnixStreamServer(self.path, Handler)
        self.server.daemon_threads = True
        os.chmod(self.path, 0o600)
        threading.Thread(target=self.server.serve_forever, name="ipc", daemon=True).start()


def command_service():
    logging.getLogger("discord").setLevel(logging.WARNING)
    lock_file = lock_path()
    try:
        lock = open(lock_file, "a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        if exc.errno == errno.EWOULDBLOCK:
            print(f"discord: another forwarder holds {lock_file}", file=sys.stderr)
        else:
            print(f"discord: cannot lock {lock_file}: {one_line(exc)}"[:200], file=sys.stderr)
        return 1
    ipc = IpcServer(ipc_path())
    try:
        ipc.start()
    except (DiscordFailed, OSError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(f"discord: service answers on {ipc.path}", file=sys.stderr)
    log_prefix = "discord: service"
    secrets_logged = False

    while True:
        try:
            token, user_id = read_keys()
            user_int = int(user_id)
        except DiscordFailed as exc:
            if not secrets_logged:
                print(str(exc), file=sys.stderr)
                print(f"{log_prefix}: waits for secrets, retrying", file=sys.stderr)
                secrets_logged = True
            time.sleep(GATEWAY_WAIT)
            continue
        except ValueError:
            if not secrets_logged:
                print(f"discord: DISCORD_USER_ID is not a user id in {keys_file()}, retrying",
                      file=sys.stderr)
                secrets_logged = True
            time.sleep(GATEWAY_WAIT)
            continue
        secrets_logged = False
        watcher = Watcher(user_int)
        try:
            WatchClient(watcher).run(token)
        except discord.LoginFailure:
            print(f"{log_prefix}: the token was rejected, retrying", file=sys.stderr)
            time.sleep(60)
            continue
        except Exception as exc:
            print(f"{log_prefix}: {one_line(exc)}"[:200], file=sys.stderr)
            time.sleep(GATEWAY_WAIT)
            continue
        time.sleep(GATEWAY_WAIT)


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="discord-bot-service",
        description="Keep the Discord guild gateway open and answer the discord client over ipc.sock.",
    )
    parser.parse_args(argv)
    return command_service()


if __name__ == "__main__":
    sys.exit(main())
