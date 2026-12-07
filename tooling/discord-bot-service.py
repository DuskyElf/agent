"""IPC interface. One JSON object per line on ipc.sock, one reply object
per line. Every reply carries ok True or False, failures add a one-line
error. discord.py speaks this protocol; nothing else should have to.

    {"op": "send", "text", "files", "reply_to", "channel", "bot"}
        -> {"ok": True, "id"}
    {"op": "read", "limit", "before", "channel"}
        -> {"ok": True, "lines", "warnings"}
    {"op": "provision.ensure_category", "name"} -> {"ok": True, "id"}
    {"op": "provision.create_channel", "name", "kind"} -> {"ok": True, "id"}
    {"op": "provision.delete_channel", "channel"} -> {"ok": True}
    {"op": "provision.ensure_webhook", "channel", "name", "avatar_b64"}
        -> {"ok": True}
    {"op": "provision.delete_webhook", "channel", "name"} -> {"ok": True}
    {"op": "registry.register_channel", "channel", "command"} -> {"ok": True}
    {"op": "registry.unregister_channel", "channel"} -> {"ok": True}
    {"op": "registry.register_mention", "name", "command"} -> {"ok": True}
    {"op": "registry.unregister_mention", "name"} -> {"ok": True}
    {"op": "registry.list"} -> {"ok": True, "channels", "mentions"}

kind is bot or group. channel is required for provision calls and for
send and read outside the DM. Unknown ops fail naming the op.

Keep the Discord DM gateway connected. This service stays on."

    discord-bot-service

One process owns one gateway connection: it runs a registry bash command
for each new message authored by the user, and the bot's own messages
are ignored. It never posts command output to Discord.
It also answers the `discord` client over a unix socket in the state dir
(ipc.sock, newline-delimited JSON, one request and one response per
line): `send` posts one message to the DM, `read` prints recent messages
with ids, authors, times, reply refs and local image paths.

The bot talks to one user in a DM. Secrets live in
~/.pi/user/discord/keys.env, read on every request:

    DISCORD_BOT_TOKEN=...
    DISCORD_USER_ID=...

Set DISCORD_KEYS to read another file. A missing file, or a missing or
empty value, fails with one line naming the file. The gateway loop instead
logs that line and retries, so the service waits for the user to add
secrets while its socket answers.

The DM channel is opened through the gateway client and cached in the
state dir; `send` and `read` use the cache, the gateway resolves it
through the library instead, with fetch_user and create_dm. discord-commands.json
in notes/state maps
channel ids and mention names to bash commands; a corrupt file loads as
empty and writes are atomic. A user message runs its channel command with
`sh -c`, the message text on stdin, then each named mention once. A failed
run logs one line and the baseline still advances. A dropped
gateway connection resumes or re-identifies, then fills the gap from the
DM history, so nothing is missed or doubled: delivery is keyed on last_id.
The first successful read only records the newest id, so old DM history
never runs a command. One forwarder runs at a time per state
dir: a second one exits naming the lock. State lives in
~/.pi/agent/.tmp/discord, or DISCORD_STATE elsewhere.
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


def dm_channel_path():
    try:
        directory = state_dir()
        os.makedirs(directory, mode=0o700, exist_ok=True)
    except OSError as exc:
        raise DiscordFailed(f"discord: cannot use the state dir: {one_line(exc)}"[:300])
    return os.path.join(directory, "dm_channel")


def open_dm_channel(user_id):
    """The DM channel id with the user, cached in the state dir.

    Reads the cached id when it names this user, else opens the DM
    through the gateway client and caches the answer.
    """
    path = dm_channel_path()
    try:
        with open(path, encoding="utf-8") as handle:
            parts = handle.read().split()
        if len(parts) == 2 and parts[0] == user_id and parts[1].isdigit():
            return parts[1]
    except (OSError, UnicodeDecodeError):
        pass
    channel = run_gateway(lambda client: fetch_dm_channel_id(client, user_id))
    try:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            handle.write(f"{user_id} {channel}\n")
        os.replace(tmp, path)
    except OSError as exc:
        raise DiscordFailed(f"discord: cannot cache the DM channel: {one_line(exc)}"[:300])
    return channel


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


async def fetch_dm_channel_id(client, user_id):
    """The DM channel id with the user over the gateway connection."""
    try:
        wanted = int(user_id)
    except (TypeError, ValueError):
        raise DiscordFailed(f"discord: DISCORD_USER_ID is not a user id in {keys_file()}")
    user = await client.fetch_user(wanted)
    channel = user.dm_channel
    if channel is None:
        channel = await user.create_dm()
    return str(channel.id)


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


async def send_channel_message(client, channel, text, reply_to, uploads):
    """Post one message through the gateway client, returns its id."""
    target = await client.fetch_channel(int(channel))
    kwargs = {}
    if uploads:
        kwargs["files"] = [discord.File(io.BytesIO(data), filename=name)
                            for name, data in uploads]
    if reply_to:
        kwargs["reference"] = discord.MessageReference(
            message_id=int(reply_to), channel_id=int(target.id))
    try:
        typing_cm = target.typing()
    except Exception:
        message = await target.send(text, **kwargs)
        return str(message.id)
    try:
        await typing_cm.__aenter__()
    except Exception:
        message = await target.send(text, **kwargs)
        return str(message.id)
    try:
        message = await target.send(text, **kwargs)
    finally:
        try:
            await typing_cm.__aexit__(None, None, None)
        except Exception:
            pass
    return str(message.id)


def post_message(channel, text, reply_to, uploads):
    """Post one DM message, returns its id. Raise DiscordFailed when refused."""
    return run_gateway(lambda client: send_channel_message(
        client, channel, text, reply_to, uploads))


def format_message(message):
    author = getattr(message, "author", None)
    name = getattr(author, "global_name", None) or getattr(author, "username", None) or "?"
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


def read_lines(limit, before):
    """(lines, warnings) for `discord read`: message lines plus image paths.

    Warnings are the one-line errors the old read printed to the caller;
    the thin client prints them to its own stderr."""
    _, user_id = read_keys()
    channel = open_dm_channel(user_id)
    items = fetch_messages(channel, limit, before=before)
    return render_lines(items)


def read_channel_lines(channel_id, limit, before):
    """(lines, warnings) for `discord read --channel`: same shape as the DM read."""
    read_keys()
    items = fetch_messages(channel_id, limit, before=before)
    return render_lines(items)


def state_paths():
    directory = state_dir()
    os.makedirs(directory, mode=0o700, exist_ok=True)
    return (os.path.join(directory, "watch.lock"), os.path.join(directory, "last_id"))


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


def load_baseline(path):
    """(dm_channel, last_id) of the newest delivered message, or (None, None).

    `last_id` is a snowflake, or "*" when a baseline read found an empty
    DM: the next read delivers everything it sees. A corrupt file or a
    bad id resets to none, which baselines again instead of failing requests.
    """
    try:
        with open(path, encoding="utf-8") as handle:
            parts = handle.read().split()
    except (OSError, UnicodeDecodeError):
        return None, None
    if len(parts) != 2 or not parts[0] or (parts[1] != "*" and not parts[1].isdigit()):
        return None, None
    return parts[0], parts[1]


def save_baseline(path, channel, value):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(f"{channel} {value}\n")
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
                channels[cid] = {"bots": uniq, "kind": kind}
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


def webhooks_path():
    return os.path.join(state_dir(), "webhooks.json")


def load_webhooks(path=None):
    """{bot: url} from the state dir, empty on corrupt. Never logs the URL."""
    path = path or webhooks_path()
    try:
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, UnicodeDecodeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    clean = {}
    for name, url in raw.items():
        if isinstance(name, str) and name.strip() \
                and isinstance(url, str) and url.strip():
            clean[name.strip()] = url.strip()
    return clean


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


async def fetch_channel_with_webhooks(client, channel):
    """The (channel, webhooks) pair for one channel id."""
    target = await client.fetch_channel(int(channel))
    return target, await target.webhooks()


def provision_ensure_webhook(channel, wname, avatar_b64):
    want_channel = _check_channel_id(channel)
    if not isinstance(wname, str) or not wname.strip():
        raise DiscordFailed("discord: webhook needs a name")
    want = wname.strip()
    avatar_data = decode_avatar(avatar_b64)
    hook_id, url = run_gateway(
        lambda client: _ensure_library_webhook(client, want_channel, want, avatar_data))
    if url:
        hooks = load_webhooks()
        hooks[want] = url
        save_webhooks(hooks)
    return hook_id


async def _ensure_library_webhook(client, want_channel, want, avatar_data):
    """The (id, url) of this webhook, creating it with the avatar when missing."""
    target, hooks = await fetch_channel_with_webhooks(client, want_channel)
    for hook in hooks:
        if getattr(hook, "name", None) == want:
            return str(hook.id), getattr(hook, "url", None)
    created = await target.create_webhook(name=want, avatar=avatar_data)
    if not getattr(created, "url", None):
        raise DiscordFailed("discord: the webhook answer was malformed")
    return str(created.id), created.url


def provision_delete_webhook(channel, wname):
    want_channel = _check_channel_id(channel)
    if not isinstance(wname, str) or not wname.strip():
        raise DiscordFailed("discord: webhook needs a name")
    want = wname.strip()
    run_gateway(lambda client: _delete_library_webhook(client, want_channel, want))
    hooks = load_webhooks()
    if want in hooks:
        del hooks[want]
        save_webhooks(hooks)


async def _delete_library_webhook(client, want_channel, want):
    try:
        _, hooks = await fetch_channel_with_webhooks(client, want_channel)
    except discord.NotFound:
        return
    for hook in hooks:
        if getattr(hook, "name", None) == want:
            try:
                await hook.delete()
            except discord.NotFound:
                continue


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


def mention_names(text, mentions):
    """Mention names in first-seen order, deduped, for one message."""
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
            if core in mentions:
                seen.add(core)
                found.append(core)
    return found


GATEWAY_WAIT = 15


def dm_intents():
    intents = discord.Intents.none()
    intents.dm_messages = True
    return intents


class Watcher:
    """Delivery state for one watch run: baseline plus registry runner.

    Blocking IO (command runs, baseline files) stays in sync
    methods, which run in worker threads; the gateway client holds the
    async glue.
    """

    def __init__(self, user_id, channel_id, last_id, last_path):
        self.user_int = int(user_id)
        self.channel_id = channel_id or ""
        self.last_id = last_id
        self.last_path = last_path
        self.listening = False
        self.dm_error = None
        self.log_prefix = "discord: service"

    def use_channel(self, channel_id):
        """Track the resolved DM, re-baselining when it changed."""
        if channel_id != self.channel_id:
            self.channel_id = channel_id
            self.last_id = None

    def advance(self, message):
        self.last_id = str(message.id)
        save_baseline(self.last_path, self.channel_id, self.last_id)

    def record_baseline(self, newest):
        save_baseline(self.last_path, self.channel_id,
                      str(newest) if newest is not None else "*")
        self.last_id = load_baseline(self.last_path)[1]

    def text_of(self, message):
        text = (message.content or "").strip()
        if text:
            return text
        names = [getattr(att, "filename", None) or "file" for att in (message.attachments or [])]
        if names:
            return "[attachments: %s]" % ", ".join(names[:5])
        return ""

    def run_one(self, command, text, channel_id, msg_id, author, replied_to, mention=""):
        """Run one registry command. Never raises; failures log one line."""
        env = dict(os.environ)
        env.update({"DISCORD_CHANNEL": str(channel_id),
                    "DISCORD_MSG_ID": str(msg_id),
                    "DISCORD_AUTHOR": str(author),
                    "DISCORD_REPLY_TO": str(replied_to or "none"),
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

    def run_for(self, message, channel_id):
        """Run the channel command plus any mention commands. Returns fired tags."""
        if getattr(message, "webhook_id", None) is not None:
            return []
        author = getattr(message, "author", None)
        if getattr(author, "bot", False):
            return []
        if getattr(author, "id", None) != self.user_int:
            return []
        text = self.text_of(message)
        if not text:
            return []
        ref = getattr(message, "reference", None)
        replied_to = getattr(ref, "message_id", None) or "none"
        registry = load_registry()
        fired = []
        channel_cmd = registry.get("channels", {}).get(str(channel_id))
        if channel_cmd:
            self.run_one(channel_cmd, text, str(channel_id), str(message.id),
                         self.user_int, str(replied_to), "")
            fired.append(f"channel:{channel_id}")
        for name in mention_names(text, registry.get("mentions", {})):
            cmd = registry["mentions"].get(name)
            if not cmd:
                continue
            self.run_one(cmd, text, str(channel_id), str(message.id),
                         self.user_int, str(replied_to), name)
            fired.append(f"mention:{name}")
        return fired

    def handle_user(self, message):
        """Run one DM user message, advancing the baseline either way."""
        try:
            return self.run_for(message, self.channel_id)
        finally:
            self.advance(message)

    def handle_group(self, message, channel_id):
        """Run one user message from any other channel. No baseline here."""
        return self.run_for(message, str(channel_id))


class WatchClient(discord.Client):
    """The gateway listener: user messages in, nothing else."""

    def __init__(self, watcher):
        super().__init__(intents=dm_intents())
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
        try:
            user = await self.fetch_user(watcher.user_int)
            channel = user.dm_channel or await user.create_dm()
        except discord.NotFound:
            watcher.dm_error = "cannot find that user"
            await self.close()
            return
        except discord.HTTPException as exc:
            watcher.dm_error = f"cannot open the DM: {one_line(exc)}"[:200]
            await self.close()
            return
        watcher.use_channel(str(channel.id))
        try:
            await self.catch_up(channel)
        except (discord.HTTPException, OSError) as exc:
            watcher.dm_error = f"cannot read the DM: {one_line(exc)}"[:200]
            await self.close()
            return
        print(f"{watcher.log_prefix}: listens to the DM", file=sys.stderr)
        watcher.listening = True

    async def catch_up(self, channel):
        """Baseline on first run, else run what arrived while away."""
        watcher = self.watcher
        if watcher.last_id is None:
            # Baseline: record the newest id without running, so history
            # already in the DM never runs a command. An empty
            # DM records "*", so the next read runs what arrived.
            recent = [message async for message in channel.history(limit=10)]
            newest = max((int(message.id) for message in recent), default=None)
            await self.guarded(watcher.record_baseline, newest)
            return
        if watcher.last_id == "*":
            items = [message async for message in
                     channel.history(limit=100, oldest_first=True)]
        else:
            items = []
            after = discord.Object(id=int(watcher.last_id))
            for _ in range(3):
                page = [message async for message in
                        channel.history(limit=100, after=after, oldest_first=True)]
                if not page:
                    break
                items += page
                if len(page) < 100:
                    break
                after = discord.Object(id=int(page[-1].id))
        for message in items:
            await self.route_message(message)

    async def on_message(self, message):
        await self.route_message(message)

    async def route_message(self, message):
        watcher = self.watcher
        channel_id = str(getattr(message.channel, "id", ""))
        if not message.id or not channel_id:
            return
        if channel_id != watcher.channel_id:
            author = getattr(message, "author", None)
            author_id = getattr(author, "id", None)
            if self.user is not None and author_id == self.user.id:
                return
            snapshot = SimpleNamespace(id=message.id, content=message.content,
                                       attachments=message.attachments,
                                       reference=message.reference,
                                       author=SimpleNamespace(
                                           id=author_id,
                                           bot=getattr(author, "bot", False)),
                                       webhook_id=getattr(message, "webhook_id", None))
            await self.guarded(watcher.handle_group, snapshot, channel_id)
            return
        if (watcher.last_id and watcher.last_id != "*"
                and int(message.id) <= int(watcher.last_id)):
            return
        if self.user is not None and message.author.id == self.user.id:
            await self.guarded(watcher.advance, message)
            return
        snapshot = SimpleNamespace(id=message.id, content=message.content,
                                   attachments=message.attachments,
                                   reference=message.reference,
                                   author=SimpleNamespace(
                                       id=getattr(message.author, "id", None),
                                       bot=getattr(message.author, "bot", False)),
                                   webhook_id=getattr(message, "webhook_id", None))
        await self.guarded(watcher.handle_user, snapshot)


def webhook_env_key(bot_name):
    return "DISCORD_WEBHOOK_" + "".join(
        char if char.isalnum() else "_" for char in bot_name.upper())


def webhook_url(bot_name):
    """The webhook URL: env first, then webhooks.json. Never logs the URL."""
    env = os.environ.get(webhook_env_key(bot_name), "")
    if env:
        return env
    return load_webhooks().get(bot_name, "")


async def send_webhook_message(client, url, display_name, text, channel=None):
    """Post text through one webhook, returns its id. Never logs the URL."""
    hook = discord.Webhook.from_url(url, client=client)
    kwargs = {}
    if display_name:
        kwargs["username"] = display_name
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


def post_webhook(url, display_name, text, channel=None):
    """Post text through a bot webhook, returns its id. Never logs the URL."""
    return run_gateway(lambda client: send_webhook_message(
        client, url, display_name, text, channel))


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
    if files:
        return {"ok": False, "error": "discord: files need the DM"}
    url = webhook_url(chosen)
    if not url:
        return {"ok": False, "error": f"discord: no webhook for bot {chosen!r}"}
    try:
        return {"ok": True, "id": post_webhook(url, config["display_name"], text, str(channel))}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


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
    if reply_to is not None:
        if not isinstance(reply_to, str) or not reply_to.strip().isdigit():
            return {"ok": False, "error": "discord: reply_to must be a message id"}
        reply_to = reply_to.strip()
    if channel is not None:
        name = bot.strip() if isinstance(bot, str) else bot
        return route_send(channel.strip(), name, text, paths)
    try:
        _, user_id = read_keys()
        uploads = read_files(paths)
        channel = open_dm_channel(user_id)
        return {"ok": True, "id": post_message(channel, text, reply_to, uploads)}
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
        if not isinstance(channel, str) or not channel.strip():
            return {"ok": False, "error": "discord: channel needs an id"}
        if not channel.strip().isdigit():
            return {"ok": False, "error": "discord: channel must be a channel id"}
    try:
        limit = int(request.get("limit", 10))
    except (TypeError, ValueError):
        return {"ok": False, "error": "discord: limit must be a whole number"}
    if limit < 1:
        return {"ok": False, "error": "discord: limit must be 1 or more"}
    if channel is not None:
        try:
            lines, warnings = read_channel_lines(channel.strip(), limit, before)
            return {"ok": True, "lines": lines, "warnings": warnings}
        except DiscordFailed as exc:
            return {"ok": False, "error": str(exc)}
    try:
        lines, warnings = read_lines(limit, before)
        return {"ok": True, "lines": lines, "warnings": warnings}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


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


def handle_request(request):
    """One reply for one request object, whatever goes wrong inside."""
    if not isinstance(request, dict):
        return {"ok": False, "error": "discord: the request was not an object"}
    try:
        if request.get("op") == "send":
            return ipc_send(request)
        if request.get("op") == "read":
            return ipc_read(request)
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
        if request.get("op") == "provision.ensure_category":
            return ipc_provision_ensure_category(request)
        if request.get("op") == "provision.create_channel":
            return ipc_provision_create_channel(request)
        if request.get("op") == "provision.delete_channel":
            return ipc_provision_delete_channel(request)
        if request.get("op") == "provision.ensure_webhook":
            return ipc_provision_ensure_webhook(request)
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
    lock_path, last_path = state_paths()
    try:
        lock = open(lock_path, "a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        if exc.errno == errno.EWOULDBLOCK:
            print(f"discord: another forwarder holds {lock_path}", file=sys.stderr)
        else:
            print(f"discord: cannot lock {lock_path}: {one_line(exc)}"[:200], file=sys.stderr)
        return 1
    ipc = IpcServer(ipc_path())
    try:
        ipc.start()
    except (DiscordFailed, OSError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(f"discord: service answers on {ipc.path}", file=sys.stderr)
    log_prefix = "discord: service"
    saved_channel, last_id = load_baseline(last_path)
    secrets_logged = False
    dm_error = None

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
        watcher = Watcher(user_int, saved_channel, last_id, last_path)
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
        finally:
            # The file is the authority: a worker thread may persist a
            # newer id after this snapshot, so reload from disk. The
            # in-memory copy is only a fallback for a file that never
            # parses, which atomic replaces make near-impossible.
            saved = load_baseline(last_path)
            if saved != (None, None):
                saved_channel, last_id = saved
            else:
                saved_channel, last_id = watcher.channel_id, watcher.last_id
        if watcher.listening:
            dm_error = None
        if watcher.dm_error and watcher.dm_error != dm_error:
            print(f"{log_prefix}: {watcher.dm_error}, retrying", file=sys.stderr)
            dm_error = watcher.dm_error
        time.sleep(GATEWAY_WAIT)


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="discord-bot-service",
        description="Keep the Discord DM gateway open and answer the discord client over ipc.sock.",
    )
    parser.parse_args(argv)
    return command_service()


if __name__ == "__main__":
    sys.exit(main())
