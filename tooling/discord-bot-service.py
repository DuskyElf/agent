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

kind is bot or group. channel is required for provision calls and for
send and read outside the DM. Unknown ops fail naming the op.

Keep the Discord DM and the heartbeat thread connected. This service stays on."

    discord-bot-service

One process owns one gateway connection: it forwards each new DM message
authored by the user into the heartbeat thread with `agents send`, and
the bot's own messages are ignored. It never posts T3 text to Discord.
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

The DM channel is opened with POST users/@me/channels and cached in the
state dir; `send` and `read` use the cache, the gateway resolves it through
the library instead, with fetch_user and create_dm. The heartbeat thread
is resolved on every forward by exact title match (`heartbeat`) in the
homelab agent project, never a similar name. A message is recorded only
after T3 accepts the send; a refused send is spooled to a retry file and
retried with backoff, dropped with one log line after 48 tries. A dropped
gateway connection resumes or re-identifies, then fills the gap from the
DM history, so nothing is missed or doubled: delivery is keyed on last_id.
The first successful read only records the newest id, so old DM history is
never injected into the thread. One forwarder runs at a time per state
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
    from discord.ext import tasks
finally:
    sys.path[:] = _saved_path

import httpx

import agents
import t3mcp

def keys_file():
    return os.path.expanduser(os.environ.get("DISCORD_KEYS") or "~/.pi/user/discord/keys.env")


def state_dir():
    return os.path.expanduser(os.environ.get("DISCORD_STATE") or "~/.pi/agent/.tmp/discord")


def ipc_path():
    return os.path.join(state_dir(), "ipc.sock")
API = "https://discord.com/api/v10"
HEARTBEAT_TITLE = "heartbeat"
HEARTBEAT_PROJECT = "homelab agent"
IDLE_TIMEOUT = 600
IDLE_DEFAULT_SECONDS = 600
MAX_SEND_CHARS = 2000
MAX_SEND_FILES = 10
MAX_ATTEMPTS = 48
RETRY_BASE_SECONDS = 30
RETRY_MAX_SECONDS = 600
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


def open_dm_channel(token, user_id):
    """The DM channel id with the user, cached in the state dir.

    Reads the cached id when it names this user, else opens the DM with
    POST users/@me/channels and caches the answer.
    """
    path = dm_channel_path()
    try:
        with open(path, encoding="utf-8") as handle:
            parts = handle.read().split()
        if len(parts) == 2 and parts[0] == user_id and parts[1].isdigit():
            return parts[1]
    except (OSError, UnicodeDecodeError):
        pass
    with client(token) as http:
        try:
            response = http.post("/users/@me/channels", json={"recipient_id": user_id})
        except httpx.HTTPError as exc:
            raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code not in (200, 201):
        raise DiscordFailed(discord_error(response))
    try:
        body = response.json()
    except ValueError:
        raise DiscordFailed("discord: the DM answer was malformed")
    channel = body.get("id") if isinstance(body, dict) else None
    if not channel:
        raise DiscordFailed("discord: the DM answer was malformed")
    try:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            handle.write(f"{user_id} {channel}\n")
        os.replace(tmp, path)
    except OSError as exc:
        raise DiscordFailed(f"discord: cannot cache the DM channel: {one_line(exc)}"[:300])
    return channel


def client(token):
    return httpx.Client(
        base_url=API,
        headers={"Authorization": f"Bot {token}", "User-Agent": "pi-agent-discord/1"},
        timeout=30,
    )


def field_error(node):
    """The first message in Discord's nested field errors, or ""."""
    if isinstance(node, dict):
        if isinstance(node.get("message"), str):
            return one_line(node["message"])
        node = list(node.values())
    if isinstance(node, list):
        for value in node:
            found = field_error(value)
            if found:
                return found
    return ""


def discord_error(response):
    try:
        body = response.json()
    except ValueError:
        detail = one_line(response.text)
    else:
        body = body if isinstance(body, dict) else {"message": body}
        message = one_line(str(body.get("message") or ""))
        detail = " ".join(filter(None, [message, field_error(body.get("errors"))]))
    return f"discord: HTTP {response.status_code} {detail.strip()}"[:300]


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


def post_message(token, channel, text, reply_to, uploads):
    """Post one DM message, returns its id. Raise DiscordFailed when refused."""
    payload = {"content": text}
    if reply_to:
        payload["message_reference"] = {"message_id": reply_to}
    with client(token) as http:
        try:
            http.post(f"/channels/{channel}/typing")
        except Exception:
            pass
        try:
            if uploads:
                form = {"payload_json": (None, json.dumps(payload))}
                for index, upload in enumerate(uploads):
                    form[f"files[{index}]"] = upload
                response = http.post(f"/channels/{channel}/messages", files=form)
            else:
                response = http.post(f"/channels/{channel}/messages", json=payload)
        except httpx.HTTPError as exc:
            raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code not in (200, 201):
        raise DiscordFailed(discord_error(response))
    try:
        body = response.json()
    except ValueError:
        return ""
    return body.get("id", "") if isinstance(body, dict) else ""


def format_message(item):
    author = item.get("author") or {}
    name = author.get("global_name") or author.get("username") or "?"
    reply = ((item.get("message_reference") or {}).get("message_id")
             or (item.get("referenced_message") or {}).get("id") or "none")
    text = one_line(item.get("content") or "")
    return f"[{item.get('id')}] {name} {item.get('timestamp')} (reply to {reply}): {text}"


IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp")
ATTACHMENTS_MAX_BYTES = 100 * 1024 * 1024


def is_image_attachment(att):
    content_type = (att.get("content_type") or "").lower()
    if content_type.startswith("image/"):
        return True
    return (att.get("filename") or "").lower().endswith(IMAGE_EXTS)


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


def fetch_attachment_bytes(token, url):
    with httpx.Client(timeout=30) as plain:
        response = plain.get(url)
    if response.status_code in (401, 403):
        with client(token) as authed:
            response = authed.get(url)
    if response.status_code != 200:
        raise DiscordFailed(f"HTTP {response.status_code}")
    return response.content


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


def local_image_paths(token, item, directory, warn):
    """Local paths for a message's image attachments, downloading as needed.

    Failures go into warn, so the IPC caller can print them as its own errors."""
    msg_id = item.get("id") or "unknown"
    paths = []
    fresh = []
    attachments = item.get("attachments") or []
    for idx, att in enumerate(attachments):
        if not isinstance(att, dict) or not is_image_attachment(att):
            continue
        url = att.get("url")
        if not url:
            warn.append(f"discord: cannot save image for message {msg_id}: missing url")
            continue
        name = safe_attachment_name(att.get("filename"))
        path = os.path.join(directory, f"{msg_id}-{idx}-{name}")
        if os.path.exists(path):
            paths.append(path)
            continue
        try:
            content = fetch_attachment_bytes(token, url)
        except (httpx.HTTPError, DiscordFailed) as exc:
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


def fetch_messages(token, channel, limit, before=None, after=None):
    params = {"limit": limit}
    if before:
        params["before"] = before
    if after:
        params["after"] = after
    with client(token) as http:
        try:
            response = http.get(f"/channels/{channel}/messages", params=params)
        except httpx.HTTPError as exc:
            raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code != 200:
        raise DiscordFailed(discord_error(response))
    try:
        items = response.json()
    except ValueError:
        raise DiscordFailed("discord: the DM answered with a malformed message list")
    if not isinstance(items, list):
        raise DiscordFailed("discord: the DM answered with a malformed message list")
    return sorted(items, key=lambda item: int(item.get("id") or 0))


def render_lines(token, items):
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
        for path in local_image_paths(token, item, directory, warnings):
            lines.append(f"  image: {path}")
    return lines, warnings


def read_lines(limit, before):
    """(lines, warnings) for `discord read`: message lines plus image paths.

    Warnings are the one-line errors the old read printed to the caller;
    the thin client prints them to its own stderr."""
    token, user_id = read_keys()
    channel = open_dm_channel(token, user_id)
    items = fetch_messages(token, channel, limit, before=before)
    return render_lines(token, items)


def read_channel_lines(channel_id, limit, before):
    """(lines, warnings) for `discord read --channel`: same shape as the DM read."""
    token, _ = read_keys()
    items = fetch_messages(token, channel_id, limit, before=before)
    return render_lines(token, items)


def state_paths():
    directory = state_dir()
    os.makedirs(directory, mode=0o700, exist_ok=True)
    return (os.path.join(directory, "watch.lock"), os.path.join(directory, "last_id"),
            os.path.join(directory, "retry.json"))


def load_retry(path):
    """Pending spooled sends, skipping corrupt entries instead of crashing."""
    try:
        with open(path, encoding="utf-8") as handle:
            pending = json.load(handle)
    except (OSError, ValueError, UnicodeDecodeError):
        return []
    if not isinstance(pending, list):
        return []
    clean = []
    for item in pending:
        if not isinstance(item, dict) or not item.get("id"):
            continue
        try:
            attempts = int(item.get("attempts", 0))
            next_try = float(item.get("next_try", 0))
        except (TypeError, ValueError):
            continue
        entry = {"id": str(item["id"]), "replied_to": str(item.get("replied_to", "none")),
                 "text": str(item.get("text", "")), "attempts": max(0, attempts),
                 "next_try": next_try}
        project = item.get("project")
        title = item.get("title")
        if isinstance(project, str) and project.strip() and isinstance(title, str) and title.strip():
            entry["project"] = project.strip()
            entry["title"] = title.strip()
        clean.append(entry)
    return clean


def save_retry(path, pending):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(pending, handle)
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


def manager_path():
    return os.path.join(state_dir(), "manager.json")


def last_activity_path():
    return os.path.join(state_dir(), "last_activity.json")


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


def list_guild_channels(token, guild):
    with client(token) as http:
        try:
            response = http.get(f"/guilds/{guild}/channels")
        except httpx.HTTPError as exc:
            raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code != 200:
        raise DiscordFailed(discord_error(response))
    try:
        body = response.json()
    except ValueError:
        return []
    if isinstance(body, dict) and isinstance(body.get("items"), list):
        return body["items"]
    if isinstance(body, list):
        return body
    return []


def provision_ensure_category(token, guild, name):
    if not isinstance(name, str) or not name.strip():
        raise DiscordFailed("discord: category needs a name")
    want = name.strip()
    for item in list_guild_channels(token, guild):
        if isinstance(item, dict) and item.get("type") == 4 and item.get("name") == want:
            if str(item.get("id") or "").isdigit():
                return str(item["id"])
    with client(token) as http:
        try:
            response = http.post(f"/guilds/{guild}/channels",
                                 json={"name": want, "type": 4})
        except httpx.HTTPError as exc:
            raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code not in (200, 201):
        raise DiscordFailed(discord_error(response))
    try:
        body = response.json()
    except ValueError:
        raise DiscordFailed("discord: the category answer was malformed")
    cid = body.get("id") if isinstance(body, dict) else None
    if not isinstance(cid, str) or not cid.isdigit():
        if isinstance(cid, int):
            return str(cid)
        raise DiscordFailed("discord: the category answer was malformed")
    return str(cid)


def provision_create_channel(token, guild, name, category):
    slug = slugify(name) if isinstance(name, str) else ""
    if not slug:
        raise DiscordFailed("discord: channel name is empty")
    parent = category.strip() if isinstance(category, str) else ""
    if not parent:
        raise DiscordFailed("discord: category needs an id")
    if not parent.isdigit():
        parent = provision_ensure_category(token, guild, parent)
    with client(token) as http:
        try:
            response = http.post(f"/guilds/{guild}/channels",
                                 json={"name": slug, "type": 0, "parent_id": parent})
        except httpx.HTTPError as exc:
            raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code not in (200, 201):
        raise DiscordFailed(discord_error(response))
    try:
        body = response.json()
    except ValueError:
        raise DiscordFailed("discord: the channel answer was malformed")
    cid = body.get("id") if isinstance(body, dict) else None
    if isinstance(cid, int):
        return str(cid)
    if not isinstance(cid, str) or not cid.isdigit():
        raise DiscordFailed("discord: the channel answer was malformed")
    return str(cid)


def _check_channel_id(cid):
    if not isinstance(cid, str) or not cid.strip():
        raise DiscordFailed("discord: channel needs an id")
    if not cid.strip().isdigit():
        raise DiscordFailed("discord: channel must be a channel id")
    return cid.strip()


def provision_delete_channel(token, cid):
    want = _check_channel_id(cid)
    with client(token) as http:
        try:
            response = http.delete(f"/channels/{want}")
        except httpx.HTTPError as exc:
            raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code == 404:
        return
    if response.status_code not in (200, 201, 204):
        raise DiscordFailed(discord_error(response))


def list_webhooks(token, channel):
    with client(token) as http:
        try:
            response = http.get(f"/channels/{channel}/webhooks")
        except httpx.HTTPError as exc:
            raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code != 200:
        raise DiscordFailed(discord_error(response))
    try:
        body = response.json()
    except ValueError:
        return []
    if isinstance(body, dict) and isinstance(body.get("items"), list):
        return body["items"]
    if isinstance(body, list):
        return body
    return []


def provision_ensure_webhook(token, channel, wname, avatar_b64):
    want_channel = _check_channel_id(channel)
    if not isinstance(wname, str) or not wname.strip():
        raise DiscordFailed("discord: webhook needs a name")
    want = wname.strip()
    avatar_data = decode_avatar(avatar_b64)
    avatar_uri = None
    if avatar_data is not None:
        avatar_uri = "data:image/png;base64," + base64.b64encode(avatar_data).decode("ascii")
    for item in list_webhooks(token, want_channel):
        if isinstance(item, dict) and item.get("name") == want:
            url = item.get("url") or ""
            if not url and item.get("id") and item.get("token"):
                url = f"https://discord.com/api/webhooks/{item['id']}/{item['token']}"
            if url:
                hooks = load_webhooks()
                hooks[want] = url
                save_webhooks(hooks)
            return str(item.get("id") or "")
    payload = {"name": want}
    if avatar_uri:
        payload["avatar"] = avatar_uri
    with client(token) as http:
        try:
            response = http.post(f"/channels/{want_channel}/webhooks", json=payload)
        except httpx.HTTPError as exc:
            raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code not in (200, 201):
        raise DiscordFailed(discord_error(response))
    try:
        body = response.json()
    except ValueError:
        raise DiscordFailed("discord: the webhook answer was malformed")
    if not isinstance(body, dict):
        raise DiscordFailed("discord: the webhook answer was malformed")
    url = body.get("url") or ""
    if not url and body.get("id") and body.get("token"):
        url = f"https://discord.com/api/webhooks/{body['id']}/{body['token']}"
    if not url:
        raise DiscordFailed("discord: the webhook answer was malformed")
    hooks = load_webhooks()
    hooks[want] = url
    save_webhooks(hooks)
    return str(body.get("id") or "")


def provision_delete_webhook(token, channel, wname):
    want_channel = _check_channel_id(channel)
    if not isinstance(wname, str) or not wname.strip():
        raise DiscordFailed("discord: webhook needs a name")
    want = wname.strip()
    found = []
    try:
        items = list_webhooks(token, want_channel)
    except DiscordFailed as exc:
        if "HTTP 404" in str(exc):
            items = []
        else:
            raise
    for item in items:
        if isinstance(item, dict) and item.get("name") == want:
            wid = str(item.get("id") or "")
            if wid.isdigit():
                found.append(wid)
    for wid in found:
        with client(token) as http:
            try:
                response = http.delete(f"/webhooks/{wid}")
            except httpx.HTTPError as exc:
                raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
        if response.status_code == 404:
            continue
        if response.status_code not in (200, 201, 204):
            raise DiscordFailed(discord_error(response))
    hooks = load_webhooks()
    if want in hooks:
        del hooks[want]
        save_webhooks(hooks)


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


def load_manager(path=None):
    """{"project": ..., "title": ...} for the DM, defaults keep today working."""
    path = path or manager_path()
    try:
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, UnicodeDecodeError):
        return {"project": HEARTBEAT_PROJECT, "title": HEARTBEAT_TITLE}
    if not isinstance(raw, dict):
        return {"project": HEARTBEAT_PROJECT, "title": HEARTBEAT_TITLE}
    project = raw.get("project")
    title = raw.get("title")
    if not isinstance(project, str) or not project.strip():
        project = HEARTBEAT_PROJECT
    if not isinstance(title, str) or not title.strip():
        title = HEARTBEAT_TITLE
    return {"project": project.strip(), "title": title.strip()}


def load_last_activity(path=None):
    """{channel: timestamp}, skipping corrupt entries instead of crashing."""
    path = path or last_activity_path()
    try:
        with open(path, encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, UnicodeDecodeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    clean = {}
    for channel, when in raw.items():
        if not isinstance(channel, str) or not channel.strip():
            continue
        try:
            clean[channel.strip()] = float(when)
        except (TypeError, ValueError):
            continue
    return clean


def save_last_activity(data, path=None):
    path = path or last_activity_path()
    os.makedirs(os.path.dirname(path) or ".", mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle)
    os.replace(tmp, path)


def record_activity(channel_id, now=None, path=None):
    data = load_last_activity(path)
    stamp = now if now is not None else time.time()
    data[str(channel_id)] = float(stamp)
    save_last_activity(data, path)
    return float(stamp)


def idle_exceeded(channel_id, now=None, timeout=IDLE_TIMEOUT, path=None):
    """True when the channel stayed quiet longer than timeout seconds."""
    data = load_last_activity(path)
    last = data.get(str(channel_id))
    if last is None:
        return False
    stamp = now if now is not None else time.time()
    return (float(stamp) - float(last)) > timeout


def resolve_heartbeat(project=None, title=None):
    """The DM thread id by exact project plus title match, or raise DiscordFailed."""
    manager = load_manager()
    want_project = project or manager["project"]
    want_title = title or manager["title"]
    try:
        return agents.resolve_thread(want_project, want_title)
    except DiscordFailed:
        raise
    except Exception as exc:
        raise DiscordFailed(f"discord: cannot reach the heartbeat thread: {one_line(exc)}"[:300])


def forward_text(msg_id, replied_to, text):
    return f"[message from discord][{msg_id}][replied_to:{replied_to}]: {text}"


def deliver(msg_id, replied_to, text, project=None, title=None):
    """Send one message to the DM thread (or a bot thread). Raise DiscordFailed."""
    manager = load_manager()
    want_project = project or manager["project"]
    want_title = title or manager["title"]
    try:
        thread_id = agents.resolve_thread(want_project, want_title)
    except DiscordFailed:
        raise
    except Exception as exc:
        raise DiscordFailed(f"discord: cannot reach the heartbeat thread: {one_line(exc)}"[:300])
    try:
        agents.send_text(thread_id, forward_text(msg_id, replied_to, text))
    except DiscordFailed:
        raise
    except Exception as exc:
        raise DiscordFailed(f"discord: agents send failed: {one_line(exc)}"[:300])


def backoff(attempts):
    return min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2**attempts)


GATEWAY_WAIT = 15
DRAIN_EVERY = 30


def dm_intents():
    intents = discord.Intents.none()
    intents.dm_messages = True
    return intents


class Watcher:
    """Delivery state for one watch run: baseline and spool.

    Blocking IO (T3 sends, baseline and spool files) stays in sync
    methods, which run in worker threads; the gateway client holds the
    async glue.
    """

    def __init__(self, user_id, channel_id, last_id, last_path, retry_path):
        self.user_int = int(user_id)
        self.channel_id = channel_id or ""
        self.last_id = last_id
        self.last_path = last_path
        self.retry_path = retry_path
        self.pending = load_retry(retry_path)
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

    def handle_user(self, message):
        """File one DM user message."""
        text = self.text_of(message)
        if not text:
            self.advance(message)
            return
        ref = getattr(message, "reference", None)
        replied_to = getattr(ref, "message_id", None) or "none"
        try:
            deliver(str(message.id), str(replied_to), text)
        except DiscordFailed as exc:
            print(f"{self.log_prefix}: {exc}", file=sys.stderr)
            self.pending.append({"id": str(message.id), "replied_to": str(replied_to),
                                 "text": text, "attempts": 0,
                                 "next_try": time.time() + backoff(0)})
            save_retry(self.retry_path, self.pending)
        self.advance(message)

    def handle_group(self, message, channel_id):
        """Fan out one user message to each mapped bot thread. Returns bot names."""
        if getattr(message, "webhook_id", None) is not None:
            return []
        author = getattr(message, "author", None)
        if getattr(author, "bot", False):
            return []
        if getattr(author, "id", None) != self.user_int:
            return []
        routes = load_routes()
        names = channel_bots(routes, str(channel_id))
        if not names:
            return []
        text = self.text_of(message)
        record_activity(str(channel_id))
        if not text:
            return []
        ref = getattr(message, "reference", None)
        replied_to = getattr(ref, "message_id", None) or "none"
        delivered = []
        seen = set()
        for name in names:
            if name in seen:
                continue
            seen.add(name)
            config = routes["bots"].get(name)
            if config is None:
                continue
            try:
                deliver(str(message.id), str(replied_to), text,
                        config["project"], config["title"])
            except DiscordFailed as exc:
                print(f"{self.log_prefix}: {exc}", file=sys.stderr)
                self.pending.append({"id": str(message.id),
                                     "replied_to": str(replied_to),
                                     "text": text, "attempts": 0,
                                     "next_try": time.time() + backoff(0),
                                     "project": config["project"],
                                     "title": config["title"]})
                save_retry(self.retry_path, self.pending)
                continue
            delivered.append(name)
        return delivered

    def drain(self):
        """Retry spooled sends. Needs no Discord secrets, only T3."""
        now = time.time()
        due = [item for item in self.pending if item.get("next_try", 0) <= now]
        self.pending = [item for item in self.pending if item.get("next_try", 0) > now]
        for item in due:
            try:
                deliver(item["id"], item.get("replied_to", "none"), item.get("text", ""),
                        item.get("project"), item.get("title"))
            except DiscordFailed as exc:
                print(f"{self.log_prefix}: {exc}", file=sys.stderr)
                item["attempts"] = item.get("attempts", 0) + 1
                if item["attempts"] >= MAX_ATTEMPTS:
                    print(f"{self.log_prefix}: drops {item['id']} after {MAX_ATTEMPTS} tries",
                          file=sys.stderr)
                else:
                    item["next_try"] = time.time() + backoff(item["attempts"])
                    self.pending.append(item)
            else:
                print(f"{self.log_prefix}: retried {item['id']}", file=sys.stderr)
        if self.pending:
            save_retry(self.retry_path, self.pending)
        elif os.path.exists(self.retry_path):
            try:
                os.remove(self.retry_path)
            except OSError:
                pass


class WatchClient(discord.Client):
    """The gateway listener: user messages in, nothing else."""

    def __init__(self, watcher):
        super().__init__(intents=dm_intents())
        self.watcher = watcher

    async def setup_hook(self):
        self.drain_loop.start()
        await self.guarded(self.watcher.drain)

    async def guarded(self, fn, *arg):
        """Run blocking watcher IO one at a time across the event loop."""
        lock = getattr(self, "_io_lock", None)
        if lock is None:
            lock = asyncio.Lock()
            self._io_lock = lock
        async with lock:
            return await asyncio.to_thread(fn, *arg)

    @tasks.loop(seconds=DRAIN_EVERY)
    async def drain_loop(self):
        await self.guarded(self.watcher.drain)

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
        """Baseline on first run, else deliver what arrived while away."""
        watcher = self.watcher
        if watcher.last_id is None:
            # Baseline: record the newest id without delivering, so history
            # already in the DM never reaches the thread. An empty
            # DM records "*", so the next read delivers what arrived.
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
            names = channel_bots(load_routes(), channel_id)
            if not names:
                return
            if getattr(message, "webhook_id", None) is not None:
                return
            author_id = getattr(getattr(message, "author", None), "id", None)
            if self.user is not None and author_id == self.user.id:
                return
            if author_id != watcher.user_int:
                return
            snapshot = SimpleNamespace(id=message.id, content=message.content,
                                       attachments=message.attachments,
                                       reference=message.reference,
                                       author=SimpleNamespace(id=author_id),
                                       webhook_id=None)
            await self.guarded(watcher.handle_group, snapshot, channel_id)
            return
        if (watcher.last_id and watcher.last_id != "*"
                and int(message.id) <= int(watcher.last_id)):
            return
        if self.user is not None and message.author.id == self.user.id:
            await self.guarded(watcher.advance, message)
            return
        if message.author.id == watcher.user_int:
            snapshot = SimpleNamespace(id=message.id, content=message.content,
                                       attachments=message.attachments,
                                       reference=message.reference)
            await self.guarded(watcher.handle_user, snapshot)
            return
        await self.guarded(watcher.advance, message)


def webhook_env_key(bot_name):
    return "DISCORD_WEBHOOK_" + "".join(
        char if char.isalnum() else "_" for char in bot_name.upper())


def webhook_url(bot_name):
    """The webhook URL: env first, then webhooks.json. Never logs the URL."""
    env = os.environ.get(webhook_env_key(bot_name), "")
    if env:
        return env
    return load_webhooks().get(bot_name, "")


def post_webhook(url, display_name, text):
    """Post text through a bot webhook, returns its id. Never logs the URL."""
    payload = {"content": text}
    if display_name:
        payload["username"] = display_name
    try:
        with httpx.Client(timeout=30) as http:
            response = http.post(url, json=payload)
    except httpx.HTTPError as exc:
        raise DiscordFailed(f"discord: {one_line(exc)}"[:300])
    if response.status_code not in (200, 201, 204):
        raise DiscordFailed(discord_error(response))
    try:
        body = response.json()
    except ValueError:
        return ""
    return body.get("id", "") if isinstance(body, dict) else ""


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
        return {"ok": True, "id": post_webhook(url, config["display_name"], text)}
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
    if channel is not None:
        name = bot.strip() if isinstance(bot, str) else bot
        return route_send(channel.strip(), name, text, paths)
    try:
        token, user_id = read_keys()
        uploads = read_files(paths)
        channel = open_dm_channel(token, user_id)
        return {"ok": True, "id": post_message(token, channel, text, reply_to, uploads)}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_read(request):
    """The lines `discord read` prints, for the thin client."""
    before = request.get("before") or None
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
        token, _ = read_keys()
        guild = guild_id()
        return {"ok": True, "id": provision_ensure_category(token, guild, name.strip())}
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
        token, _ = read_keys()
        guild = guild_id()
        category = BOTS_CATEGORY if kind == "bot" else GROUPS_CATEGORY
        category_id = provision_ensure_category(token, guild, category)
        return {"ok": True,
                "id": provision_create_channel(token, guild, name, category_id)}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def ipc_provision_delete_channel(request):
    cid = request.get("id")
    if not isinstance(cid, str) or not cid.strip():
        return {"ok": False, "error": "discord: channel needs an id"}
    if not cid.strip().isdigit():
        return {"ok": False, "error": "discord: channel must be a channel id"}
    try:
        token, _ = read_keys()
        provision_delete_channel(token, cid.strip())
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
        token, _ = read_keys()
        provision_ensure_webhook(token, channel.strip(), wname.strip(), avatar_b64)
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
        token, _ = read_keys()
        provision_delete_webhook(token, channel.strip(), wname.strip())
        return {"ok": True}
    except DiscordFailed as exc:
        return {"ok": False, "error": str(exc)}


def handle_request(request):
    """One reply for one request object, whatever goes wrong inside."""
    if not isinstance(request, dict):
        return {"ok": False, "error": "discord: the request was not an object"}
    try:
        if request.get("op") == "send":
            return ipc_send(request)
        if request.get("op") == "read":
            return ipc_read(request)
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
    lock_path, last_path, retry_path = state_paths()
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
        watcher = Watcher(user_int, saved_channel, last_id, last_path, retry_path)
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
