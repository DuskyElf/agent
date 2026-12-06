"""Bridge the user's Discord DM and the heartbeat thread.

    discord send [MSG] [--reply-to ID] [--file PATH ...]
    discord profile [--file PATH] [--name NAME]
    discord read [--limit N=10{1..}] [--before ID]
    discord watch

`send` flashes the typing hint, then posts one message to the DM, as a
reply when --reply-to names a Discord message id. Each --file PATH is
uploaded with that one message, up to MAX_SEND_FILES of them, in a
multipart body that keeps the text and the reply in payload_json.
`read` prints recent DM messages with ids, authors, times and reply refs,
downloading image attachments and printing local paths, for agent
context. `profile` owns users/@me: with no flag it prints the bot's
username and avatar hash from GET, with --file and --name it sets them in
one PATCH and prints a line per field. `avatar --file PATH` is the older
name of that same call.
`watch` listens to the DM over the Discord gateway and forwards each new
message authored by the user into the heartbeat thread with `agents send`,
so the heartbeat answers back through `discord send`. The bot's own
messages are ignored. This command never posts T3 text to Discord.

The bot talks to one user in a DM. Secrets live in
~/.pi/user/discord/keys.env, read on every run:

    DISCORD_BOT_TOKEN=...
    DISCORD_USER_ID=...

Set DISCORD_KEYS to read another file. A missing file, or a missing or empty
value, fails with one line naming the file. Watch instead logs that line and
retries, so the service waits for the user to add secrets.

For send and read the DM channel is opened with POST users/@me/channels
and cached in the state dir; watch resolves it through the library
instead, with fetch_user and create_dm. `watch` resolves
the heartbeat thread on every send by exact title match (`heartbeat`) in
the homelab agent project, never a similar name. It records a message only
after T3 accepts the send; a refused send is spooled to a retry file and
retried with backoff, dropped with one log line after 48 tries. A dropped
gateway connection resumes or re-identifies, then fills the gap from the
DM history, so nothing is missed or doubled: delivery is keyed on last_id.
The first successful read only records the newest id, so old DM history is
never injected into the thread. One watch runs at a time per state dir: a
second one exits naming the lock. State lives in ~/.pi/agent/.tmp/discord,
or DISCORD_STATE elsewhere.
"""

import argparse
import asyncio
import base64
import fcntl
import json
import logging
import os
import struct
import subprocess
import sys
import time
import zlib
from types import SimpleNamespace

# This file is discord.py, so its own directory shadows the discord.py
# library on sys.path. Hide that directory just for the library import,
# then put it back for the sibling tools.
_here = os.path.dirname(os.path.abspath(__file__))
_saved_path = sys.path[:]
sys.path[:] = [entry for entry in _saved_path if os.path.abspath(entry or ".") != _here]
try:
    import discord
    from discord.ext import tasks
finally:
    sys.path[:] = _saved_path

import httpx

import t3mcp

def keys_file():
    return os.path.expanduser(os.environ.get("DISCORD_KEYS") or "~/.pi/user/discord/keys.env")


def state_dir():
    return os.path.expanduser(os.environ.get("DISCORD_STATE") or "~/.pi/agent/.tmp/discord")
API = "https://discord.com/api/v10"
HEARTBEAT_TITLE = "heartbeat"
HEARTBEAT_PROJECT = "homelab agent"
BIN = os.path.expanduser("~/.pi/agent/bin/agents")
MAX_SEND_CHARS = 2000
MAX_SEND_FILES = 10
# Discord caps the avatar field at 10 MB of base64, four thirds the PNG, so a
# PNG under 7 MB always fits and larger ones are refused before they are read.
MAX_AVATAR_BYTES = 7 * 1024 * 1024
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
MAX_ATTEMPTS = 48
RETRY_BASE_SECONDS = 30
RETRY_MAX_SECONDS = 600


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


def command_send(args):
    token, user_id = read_keys()
    text = args.msg
    paths = args.file or []
    if not text.strip() and not paths:
        print("discord: send needs a message or a file", file=sys.stderr)
        return 1
    if len(text.encode("utf-16-le")) // 2 > MAX_SEND_CHARS:
        print(f"discord: message is {len(text)} characters, Discord takes {MAX_SEND_CHARS}", file=sys.stderr)
        return 1
    if len(paths) > MAX_SEND_FILES:
        print(f"discord: {len(paths)} files, Discord takes {MAX_SEND_FILES} with one message", file=sys.stderr)
        return 1
    try:
        uploads = read_files(paths)
        channel = open_dm_channel(token, user_id)
    except DiscordFailed as exc:
        print(str(exc), file=sys.stderr)
        return 1
    payload = {"content": text}
    if args.reply_to:
        payload["message_reference"] = {"message_id": args.reply_to}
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
            print(f"discord: {one_line(exc)}"[:300], file=sys.stderr)
            return 1
    if response.status_code not in (200, 201):
        print(discord_error(response), file=sys.stderr)
        return 1
    try:
        body = response.json()
        msg_id = body.get("id", "") if isinstance(body, dict) else ""
    except ValueError:
        msg_id = ""
    print(msg_id)
    return 0


ADAM7 = ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2))
CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
DEPTHS = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}


def raw_bytes(width, height, depth, colour, interlace):
    """The length the image data unzips to under this header, or None.

    One filter byte per row, then the row's samples packed to bytes. Adam7
    splits the rows into seven passes when the header asks for it.
    """
    channels = CHANNELS.get(colour)
    if channels is None:
        return None
    bits = channels * depth
    total = 0
    for x0, y0, dx, dy in ADAM7 if interlace else ((0, 0, 1, 1),):
        wide = 0 if width <= x0 else (width - x0 + dx - 1) // dx
        tall = 0 if height <= y0 else (height - y0 + dy - 1) // dy
        if wide and tall:
            total += tall * (1 + (wide * bits + 7) // 8)
    return total


def png_ok(blob):
    """True for a PNG whose chunks check out and whose image data unzips.

    Discord answers 200 and empties the avatar when the bytes carry the
    signature but do not decode, so the check happens before the PATCH. The
    header must come first with legal depths and methods, IEND must appear,
    every chunk CRC must match, and the unzipped image data must be exactly as
    long as the header promises, for every colour type and bit depth,
    interlaced or not, and never more than that. Bytes after IEND are ignored,
    as decoders do. `test-discord.py` covers each refusal.
    """
    if not blob.startswith(PNG_MAGIC):
        return False
    pos, image, expected, ended = len(PNG_MAGIC), b"", None, False
    while pos + 8 <= len(blob):
        length, tag = struct.unpack(">I4s", blob[pos:pos + 8])
        data = blob[pos + 8:pos + 8 + length]
        stop = pos + 12 + length
        if stop > len(blob) or struct.unpack(">I", blob[stop - 4:stop])[0] != zlib.crc32(tag + data) & 0xFFFFFFFF:
            return False
        if pos == len(PNG_MAGIC) and tag != b"IHDR":
            return False
        if tag == b"IHDR":
            if length != 13:
                return False
            width, height, depth, colour, compression, filtering, interlace = struct.unpack(">IIBBBBB", data)
            if compression or filtering or interlace > 1 or depth not in DEPTHS.get(colour, ()):
                return False
            expected = raw_bytes(width, height, depth, colour, interlace) if width and height else None
            if expected is None:
                return False
        elif tag == b"IDAT":
            image += data
        elif tag == b"IEND":
            ended = True
            pos = stop
            break
        pos = stop
    if not ended or not image:
        return False
    try:
        return len(zlib.decompressobj().decompress(image, expected + 1)) == expected
    except zlib.error:
        return False


def command_profile(args):
    token, _ = read_keys()
    path = args.file
    name = getattr(args, "name", None)
    if name is not None and not name.strip():
        print("discord: --name is empty", file=sys.stderr)
        return 1
    fields = {}
    if name is not None:
        fields["username"] = name
    if path:
        try:
            size = os.path.getsize(path)
        except OSError:
            size = 0  # read_file below names the real failure
        if size > MAX_AVATAR_BYTES:
            print(f"discord: {path} is {size} bytes, over this tool's {MAX_AVATAR_BYTES} byte avatar limit", file=sys.stderr)
            return 1
        try:
            blob = read_file(path)
        except DiscordFailed as exc:
            print(str(exc), file=sys.stderr)
            return 1
        if not png_ok(blob):
            print(f"discord: {path} is not a PNG that decodes", file=sys.stderr)
            return 1
        fields["avatar"] = "data:image/png;base64," + base64.b64encode(blob).decode("ascii")
    with client(token) as http:
        try:
            response = http.patch("/users/@me", json=fields) if fields else http.get("/users/@me")
        except httpx.HTTPError as exc:
            print(f"discord: {one_line(exc)}"[:300], file=sys.stderr)
            return 1
    if response.status_code != 200:
        print(discord_error(response), file=sys.stderr)
        return 1
    try:
        body = response.json()
    except ValueError:
        body = {}
    body = body if isinstance(body, dict) else {}
    if "avatar" in fields and not body.get("avatar"):
        print(f"discord: Discord did not take {path}, the avatar is now empty, set it again", file=sys.stderr)
        return 1
    wanted = set(fields) or {"username", "avatar"}
    if "username" in wanted:
        print(f"username {body.get('username') or 'unknown'}")
    if "avatar" in wanted:
        source = f" from {path}" if fields else ""
        print(f"avatar {body.get('avatar') or 'none'}{source}")
    return 0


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


def local_image_paths(token, item, directory):
    """Local paths for a message's image attachments, downloading as needed."""
    msg_id = item.get("id") or "unknown"
    paths = []
    fresh = []
    attachments = item.get("attachments") or []
    for idx, att in enumerate(attachments):
        if not isinstance(att, dict) or not is_image_attachment(att):
            continue
        url = att.get("url")
        if not url:
            print(f"discord: cannot save image for message {msg_id}: missing url",
                  file=sys.stderr)
            continue
        name = safe_attachment_name(att.get("filename"))
        path = os.path.join(directory, f"{msg_id}-{idx}-{name}")
        if os.path.exists(path):
            paths.append(path)
            continue
        try:
            content = fetch_attachment_bytes(token, url)
        except (httpx.HTTPError, DiscordFailed) as exc:
            print(f"discord: cannot save image for message {msg_id}: {one_line(exc)}"[:300],
                  file=sys.stderr)
            continue
        try:
            with open(path, "wb") as handle:
                handle.write(content)
            os.chmod(path, 0o600)
        except OSError as exc:
            print(f"discord: cannot save image for message {msg_id}: {one_line(exc)}"[:300],
                  file=sys.stderr)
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


def command_read(args):
    token, user_id = read_keys()
    try:
        channel = open_dm_channel(token, user_id)
    except DiscordFailed as exc:
        print(str(exc), file=sys.stderr)
        return 1
    try:
        items = fetch_messages(token, channel, args.limit, before=args.before)
    except DiscordFailed as exc:
        print(str(exc), file=sys.stderr)
        return 1
    try:
        directory = attachments_dir()
    except OSError as exc:
        print(f"discord: cannot use the attachments dir: {one_line(exc)}"[:300],
              file=sys.stderr)
        directory = None
    for item in items:
        print(format_message(item))
        if directory is None:
            continue
        for path in local_image_paths(token, item, directory):
            print(f"  image: {path}")
    return 0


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
        clean.append({"id": str(item["id"]), "replied_to": str(item.get("replied_to", "none")),
                      "text": str(item.get("text", "")), "attempts": max(0, attempts),
                      "next_try": next_try})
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


def resolve_heartbeat():
    """The heartbeat thread id by exact title match, or raise DiscordFailed."""
    config = t3mcp.load_config()
    entry = (config.get("servers") or {}).get("homelab")
    if entry is None:
        raise DiscordFailed("discord: homelab is not paired")
    entry = dict(entry, name="homelab")

    def lookup(session):
        async def run():
            projects = []
            cursor = None
            while True:
                query = {"limit": 100}
                if cursor is not None:
                    query["cursor"] = cursor
                page = await t3mcp.call_tool(session, "t3_project_list", query)
                for project in page.get("projects") or []:
                    if not project.get("deletedAt") and not project.get("archivedAt"):
                        projects.append(project)
                cursor = page.get("nextCursor")
                if cursor is None:
                    return projects

        return run()

    projects = t3mcp.run_mcp(entry, lookup)
    matches = [p for p in projects if p.get("title") == HEARTBEAT_PROJECT]
    if len(matches) != 1:
        raise DiscordFailed(f"discord: found {len(matches)} projects titled {HEARTBEAT_PROJECT!r}, want 1")
    project_id = matches[0]["id"]

    def lookup_threads(session):
        async def run():
            threads = []
            cursor = None
            while True:
                query = {"limit": 100, "projectId": project_id, "includeSubagents": False}
                if cursor is not None:
                    query["cursor"] = cursor
                page = await t3mcp.call_tool(session, "t3_thread_list", query)
                threads += page.get("threads") or []
                cursor = page.get("nextCursor")
                if cursor is None:
                    return threads

        return run()

    threads = t3mcp.run_mcp(entry, lookup_threads)
    matches = [t for t in threads if t.get("title") == HEARTBEAT_TITLE and not t.get("settled")]
    if len(matches) != 1:
        raise DiscordFailed(f"discord: found {len(matches)} threads titled {HEARTBEAT_TITLE!r}, want 1")
    return matches[0]["threadId"]


def forward_text(msg_id, replied_to, text):
    return f"[message from discord][{msg_id}][replied_to:{replied_to}]: {text}"


def deliver(msg_id, replied_to, text):
    """Send one message to the heartbeat thread. Raise DiscordFailed when refused."""
    try:
        thread_id = resolve_heartbeat()
    except (t3mcp.Failure, DiscordFailed) as exc:
        raise DiscordFailed(f"discord: cannot reach the heartbeat thread: {one_line(exc)}"[:300])
    try:
        done = subprocess.run(
            [BIN, "send", thread_id, forward_text(msg_id, replied_to, text)],
            capture_output=True, text=True, timeout=120,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise DiscordFailed(f"discord: agents send failed: {one_line(exc)}"[:300])
    if done.returncode != 0:
        detail = one_line(done.stderr or done.stdout or f"exit {done.returncode}")
        raise DiscordFailed(f"discord: agents send failed: {detail}"[:300])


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
        self.log_prefix = "discord: watch"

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
        """File one user message."""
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

    def drain(self):
        """Retry spooled sends. Needs no Discord secrets, only T3."""
        now = time.time()
        due = [item for item in self.pending if item.get("next_try", 0) <= now]
        self.pending = [item for item in self.pending if item.get("next_try", 0) > now]
        for item in due:
            try:
                deliver(item["id"], item.get("replied_to", "none"), item.get("text", ""))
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
        if str(getattr(message.channel, "id", "")) != watcher.channel_id or not message.id:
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


def command_watch(args):
    logging.getLogger("discord").setLevel(logging.WARNING)
    lock_path, last_path, retry_path = state_paths()
    try:
        lock = open(lock_path, "a")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        import errno
        if exc.errno == errno.EWOULDBLOCK:
            print(f"discord: another watch holds {lock_path}", file=sys.stderr)
        else:
            print(f"discord: cannot lock {lock_path}: {one_line(exc)}"[:200], file=sys.stderr)
        return 1
    log_prefix = "discord: watch"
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
                print("discord: watch waits for secrets, retrying", file=sys.stderr)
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
        if watcher.listening:
            dm_error = None
        if watcher.dm_error and watcher.dm_error != dm_error:
            print(f"{log_prefix}: {watcher.dm_error}, retrying", file=sys.stderr)
            dm_error = watcher.dm_error
        saved_channel, last_id = watcher.channel_id, watcher.last_id
        time.sleep(GATEWAY_WAIT)


def limit_of(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a whole number")
    if number < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(prog="discord", description="Bridge the user's Discord DM and the heartbeat thread.")
    sub = parser.add_subparsers(dest="command", required=True)

    send = sub.add_parser("send", help="post a message to the DM")
    send.add_argument("msg", nargs="?", default="", help="the message text, may be left out when --file is given")
    send.add_argument("--reply-to", help="a Discord message id to reply to")
    send.add_argument("--file", action="append", metavar="PATH",
                      help=f"a file to upload with the message, repeatable, {MAX_SEND_FILES} at most")

    profile = sub.add_parser("profile", help="print the bot's profile, or set its picture, username, or both")
    profile.add_argument("--file", metavar="PATH", help="the PNG to set as the profile picture")
    profile.add_argument("--name", metavar="NAME",
                         help="the username to set, Discord allows about two changes an hour")

    avatar = sub.add_parser("avatar", help="set the bot's profile picture, the older name of profile --file")
    avatar.add_argument("--file", required=True, metavar="PATH", help="the PNG to set")

    read = sub.add_parser("read", help="print recent DM messages")
    read.add_argument("--limit", type=limit_of, default=10, help="messages wanted, 1 or more (default 10)")
    read.add_argument("--before", help="a Discord message id to read before")

    sub.add_parser("watch", help="listen to the DM and forward new messages to the heartbeat thread")
    args = parser.parse_args(argv)

    try:
        if args.command == "send":
            return command_send(args)
        if args.command == "avatar":
            args.command = "profile"
        if args.command == "profile":
            return command_profile(args)
        if args.command == "read":
            return command_read(args)
        return command_watch(args)
    except DiscordFailed as exc:
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
