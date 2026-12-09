"""Bot and group channel provisioning over the abstract backend. Uses owned
    sibling imports threads and discord, no third-party code.

    bots list
    bots create NAME [--avatar A.png] [--project P] [--title T] [--idle S]
    bots rename OLD NEW
    bots retire NAME
    bots refresh NAME [--message MSG]
    bots group create NAME
    bots group retire CHANNEL
    bots group CHANNEL --add BOT
    bots group CHANNEL --remove BOT
    bots notify --channel CHANNEL
    bots notify --mention NAME

`list` prints one line per bot plus one line per group channel, each channel
by its readable name. `CHANNEL` is that name, e.g. `bot-manager`; a numeric
channel id still resolves, for a channel routes never named.
`create` provisions one bot channel through the backend, launches the bot
thread on the heavy model, registers
`bots notify --channel CHANNEL` for the channel plus `bots notify --mention
NAME` for the bot mention, starts a snoozed thread through threads whose
first message names notes/bots.md as the system prompt, then maps its
channel id in routes.json and seeds notes/state/bots/NAME.md when missing.
The seed file also records the thread id and the channel name, which is a note for the bot to read: routes.json stays the routing
truth. `retire` unregisters
the channel plus the mention, deletes the bot channel through the backend,
unmaps the bot everywhere, and keeps the state file as history.
`group create` provisions one group channel with empty membership, records
its readable name, and registers `bin/bots notify --channel CHANNEL` for it.
`group retire` deletes the group channel. `group CHANNEL --add/--remove`
edits one group channel membership through the backend, gives the group
entry the same avatar as the bot's own channel. Adding a bot that is already a member re-ensures its entry
instead of refusing, so the same command repairs a group entry made without
an avatar. `notify` is run by the service for one channel
message: it reads the text on stdin and sends one forward line per thread.
`--channel CHANNEL` fans out to every member of that channel, `--mention
NAME` sends to the named bot with the channel read from DISCORD_CHANNEL at
fire time. A bot's own message runs only its mentions, so one bot wakes
another by asking for it by name. Both modes build the same forward line,
`<from:discord> #CHANNEL@AUTHOR at AT (reply to "QUOTE"): text`, where
CHANNEL is the channel's readable name and AUTHOR is DISCORD_AUTHOR, the
poster's name. AT is the local time the line is built, like 09 Dec 11:52,
minute precision. QUOTE is a short one-line excerpt of the replied-to
message, from DISCORD_REPLY_TEXT, and is left out with its bracket when
this is no reply. A reply whose text could not be read carries
(reply text unreadable) instead of a quote. One failure never blocks
the rest.
A member whose last reply is 30 minutes old or older is woken with fresh
context: the same thread id, the bot task again, then the forward line.
The service records that reply time in replies.json after each post, so
the clock survives a restart of either side.
`refresh` resolves NAME's thread from routes.json, reloads the thread's
model from models.env, then sends `bot_task(NAME)` plus the refresh reason
with `fresh=True`, so the new session still gets `notes/bots.md` as its
system prompt. Bots must use it for a manual refresh instead of raw
`threads send ID MSG --fresh`, which omits that prompt.
On success it prints one confirmation line to stdout. On failure it prints
nothing there and still reports the error in one line on stderr.
Unknown bots fail in one line, removing a non-member stays silent. `create` reads an explicit `--avatar` file as bytes locally and
hands them to the backend; without one it draws a 128px PNG with the local
`avatar` tool from the bot name and a random style out of beam, bauhaus and
ring, so a new bot never keeps Discord's placeholder. Uses owned siblings
threads and discord, no third-party code.
"""

import argparse
import base64
import copy
import datetime
import json
import os
import random
import re
import subprocess
import sys
import tempfile
import time

import threads as threads_lib

import channels as channels_lib

import discord as discord_backend

sys.dont_write_bytecode = True

IDLE_DEFAULT_SECONDS = 600
# The styles the local avatar tool draws. Which one a new bot gets is picked
# here, at create time, so the tool itself stays a plain function of its input.
AVATAR_VARIANTS = ("beam", "bauhaus", "ring")
AVATAR_TIMEOUT_SECONDS = 60
PROJECT_DEFAULT = "homelab agent"
# A reply this long ago makes the next message wake the thread with fresh
# context. The bot's state file hands the work over, so its chat history is
# the only thing dropped.
FRESH_WINDOW_SECONDS = 1800
MANUAL_REFRESH_MESSAGE = "Manual refresh."

_RECORD_RE = re.compile(r"<!--\s*bots-handles:\s*(\{.*?\})\s*-->", re.DOTALL)


class BotsFailed(Exception):
    pass


_KEEP = object()


def one_line(text):
    return " ".join(str(text).split())


def fail(message):
    print(one_line(message), file=sys.stderr)
    return 1


def state_dir():
    return os.path.expanduser(os.environ.get("DISCORD_STATE") or "~/.pi/agent/.tmp/discord")


def bots_dir():
    override = os.environ.get("BOTS_DIR")
    if override:
        return os.path.expanduser(override)
    return os.path.expanduser(os.path.join("~", ".pi", "agent", "notes", "state", "bots"))


def routes_path():
    return os.path.join(state_dir(), "routes.json")


def replies_path():
    return os.path.join(state_dir(), "replies.json")


def bot_path(name):
    return os.path.join(bots_dir(), f"{name}.md")


def load_routes(path=None):
    """({"channels": {cid: {"bots": [...], "kind": ...}}, "bots": {...}}).

    Accepts the old bare-list channel shape as kind bot. Keys are raw
    channel ids for gateway matching. Each bot entry holds display name,
    project, title, idle seconds, and the thread id from create.
    """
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
        if not isinstance(channel, str) or not channel.strip():
            continue
        if not channel.strip().isdigit():
            continue
        cid = channel.strip()
        if isinstance(value, list):
            clean = [n.strip() for n in value if isinstance(n, str) and n.strip()]
            if clean:
                channels[cid] = {"bots": clean, "kind": "bot"}
        elif isinstance(value, dict):
            raw_bots = value.get("bots", [])
            kind = value.get("kind", "bot")
            if kind not in ("bot", "group"):
                kind = "bot"
            if not isinstance(raw_bots, list):
                continue
            clean = [n.strip() for n in raw_bots if isinstance(n, str) and n.strip()]
            if clean or kind == "group":
                seen = set()
                uniq = []
                for name in clean:
                    if name not in seen:
                        seen.add(name)
                        uniq.append(name)
                entry = {"bots": uniq, "kind": kind}
                name = channels_lib.stored_name(value)
                if name:
                    entry["name"] = name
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
            display = config.get("display_name")
            if not isinstance(display, str) or not display.strip():
                display = name.strip()
            entry = {
                "display_name": display.strip(),
                "project": project.strip(),
                "title": title.strip(),
                "idle_seconds": idle,
            }
            thread_id = config.get("thread_id")
            if isinstance(thread_id, str) and thread_id.strip():
                entry["thread_id"] = thread_id.strip()
            stored_avatar = config.get("avatar_b64")
            if avatar_bytes_from_b64(stored_avatar) is not None:
                entry["avatar_b64"] = stored_avatar.strip()
            bots[name.strip()] = entry
    return {"channels": channels, "bots": bots}


def save_routes(routes, path=None):
    path = path or routes_path()
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(routes, handle)
    os.replace(tmp, path)


def load_replies(path=None):
    """{bot name: epoch seconds of its last successful reply}.

    The service writes this file after each posted message, so the answer is
    the same in either process and after a restart. A missing or corrupt file
    reads as no reply yet, which never forces fresh context.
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


def needs_fresh_context(replies, name, now=None):
    """True when this bot replied FRESH_WINDOW_SECONDS ago or longer.

    A bot with no recorded reply keeps the context its thread started with.
    """
    when = replies.get(name)
    if when is None:
        return False
    now = time.time() if now is None else now
    return now - when >= FRESH_WINDOW_SECONDS


def valid_name(name):
    return isinstance(name, str) and bool(name.strip()) and not any(
        char.isspace() for char in name.strip()
    )


def valid_channel(channel):
    return isinstance(channel, str) and bool(channel.strip()) and channel.strip().isdigit()


def channel_bots(routes, channel_id):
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


def bot_channel_name(routes, name):
    """The readable name of a bot's own channel, or None."""
    for cid in bot_channels(routes, name):
        entry = routes["channels"][cid]
        if entry.get("kind") == "bot":
            return channels_lib.channel_name(cid, entry)
    return None


def bot_group_names(routes, name):
    """The readable names of the group channels one bot is in."""
    return sorted(channels_lib.channel_name(cid, routes["channels"][cid])
                  for cid in bot_channels(routes, name)
                  if routes["channels"][cid].get("kind") == "group")


def bot_channels(routes, name):
    found = []
    for channel, entry in routes["channels"].items():
        if name in channel_bots(routes, channel):
            found.append(channel)
    return sorted(found, key=channels_lib.channel_order)


def read_avatar_bytes(path):
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except OSError as exc:
        raise BotsFailed(f"bots: cannot read avatar {path}: {one_line(exc)}"[:300])


def avatar_b64_from_bytes(avatar):
    """The one stored form of a bot's avatar bytes."""
    if not isinstance(avatar, (bytes, bytearray)):
        return None
    return base64.b64encode(bytes(avatar)).decode("ascii")


def avatar_bytes_from_b64(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        return base64.b64decode(value.strip(), validate=True)
    except Exception:
        return None


def bot_avatar_b64(routes, name, backend):
    """A bot's avatar bytes in base64, from routes or its own channel.

    Bots made before routes kept the avatar still have it on their bot
    channel, so read it there once and reuse the same style in every
    channel afterwards.
    """
    config = routes.get("bots", {}).get(name)
    if isinstance(config, dict):
        stored = config.get("avatar_b64")
        if isinstance(stored, str) and stored.strip():
            return stored.strip()
    for cid in bot_channels(routes, name):
        if routes["channels"][cid].get("kind") != "bot":
            continue
        try:
            recovered = backend.bot_avatar(cid, name)
        except Exception:
            continue
        if isinstance(recovered, str) and recovered.strip():
            return recovered.strip()
    return None


def pick_avatar_variant():
    """One of AVATAR_VARIANTS, a fresh pick for each new bot."""
    return random.choice(AVATAR_VARIANTS)


def avatar_error(detail):
    """The one line every avatar failure prints."""
    return BotsFailed(f"bots: the avatar tool failed: {one_line(detail)}"[:300])


def render_avatar(name, variant, avatar_mod=None):
    """PNG bytes for NAME, drawn by the local avatar tool.

    avatar_mod replaces the tool call in tests: it takes (name, variant,
    out_path) and writes the PNG itself.
    """
    avatar_mod = avatar_mod or write_avatar_file
    with tempfile.TemporaryDirectory(prefix="bots-avatar-") as outdir:
        path = os.path.join(outdir, "avatar.png")
        try:
            avatar_mod(name, variant, path)
        except BotsFailed:
            raise
        except Exception as exc:  # noqa: BLE001 - one line whatever it was
            raise avatar_error(exc)
        return read_avatar_bytes(path)


def write_avatar_file(name, variant, path):
    """Run the avatar tool once, leaving a 128px PNG at PATH."""
    tool = os.path.expanduser("~/.pi/agent/bin/avatar")
    try:
        done = subprocess.run(
            [tool, name, "--variant", variant, "--out", path],
            capture_output=True,
            text=True,
            timeout=AVATAR_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise BotsFailed(f"bots: cannot run the avatar tool: {one_line(exc)}"[:300])
    if done.returncode != 0:
        raise avatar_error(done.stderr or f"exit {done.returncode}")


def read_bot_record(name):
    """{"channel": name_or_None, "thread_id": id}.

    The record is the comment `bots` writes at the end of the bot file: a
    note for the bot to read, never the routing truth. routes.json holds
    that, which is why every write rebuilds the record from routes. A file
    written before channels had names still holds handles here; the next
    write replaces them.
    """
    found = {"channel": None, "thread_id": None}
    try:
        with open(bot_path(name), encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError):
        return found
    match = _RECORD_RE.search(text)
    if not match:
        return found
    try:
        raw = json.loads(match.group(1))
    except ValueError:
        return found
    if not isinstance(raw, dict):
        return found
    channel = raw.get("channel")
    if isinstance(channel, str) and channel.strip():
        found["channel"] = channel.strip()
    thread_id = raw.get("thread_id")
    if isinstance(thread_id, str) and thread_id.strip():
        found["thread_id"] = thread_id.strip()
    return found


def write_bot_record(name, channel, thread_id=_KEEP):
    """Record this bot's channel name and its thread id."""
    path = bot_path(name)
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, mode=0o700, exist_ok=True)
    try:
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError):
        text = f"# {name}\nNext: fill in your next step.\n"
    previous = {"thread_id": None}
    match = _RECORD_RE.search(text)
    if match:
        try:
            raw = json.loads(match.group(1))
            if isinstance(raw, dict):
                if isinstance(raw.get("thread_id"), str) and raw["thread_id"].strip():
                    previous["thread_id"] = raw["thread_id"].strip()
        except ValueError:
            pass
    if thread_id is _KEEP:
        thread_id = previous["thread_id"]
    text = _RECORD_RE.sub("", text).rstrip() + "\n"
    payload = {"channel": channel}
    if isinstance(thread_id, str) and thread_id.strip():
        payload["thread_id"] = thread_id.strip()
    text += "\n<!-- bots-handles: " + json.dumps(payload) + " -->\n"
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.replace(tmp, path)


def seed_bot_file(name):
    directory = bots_dir()
    os.makedirs(directory, mode=0o700, exist_ok=True)
    path = os.path.join(directory, f"{name}.md")
    if os.path.exists(path):
        return
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(f"# {name}\nNext: fill in your next step.\n")
    os.replace(tmp, path)


def backend_error(exc):
    return one_line(str(exc) or "bots: the backend refused the request")[:300]


def notify_channel_command(channel):
    return f"{os.path.expanduser('~/.pi/agent/bin/bots')} notify --channel {channel.strip()}"


def notify_mention_command(name):
    return f"{os.path.expanduser('~/.pi/agent/bin/bots')} notify --mention {name.strip()}"


def bot_task(name):
    """The one message that makes a thread a bot.

    t3_thread_launch takes no system prompt (probed live 2026-12-08: its input
    schema has no such field), so this message carries it. The bot task names
    notes/bots.md as the system prompt and points at the state file.
    start_bot_thread sends it first, and a fresh-context wake sends it again so
    the new session starts the same way.
    """
    return (
        "Read `notes/bots.md` as your system prompt. "
        f"You are the `{name}` bot. `notes/state/bots/{name}.md` is your state file"
    )


def bot_wake_message(name, text):
    """One message that starts a fresh session with the bot task and text."""
    return f"{bot_task(name)}\n\n{text}"


def start_bot_thread(project, title, name, threads_mod=None):
    """A fresh snoozed thread for the bot; its id, or raise BotsFailed.

    Every bot launches heavy: a bot answers in a chat and then works on its
    job, and the light model is for one-shot CLI work, not a conversation.
    """
    threads_mod = threads_mod if threads_mod is not None else threads_lib
    try:
        thread_id = threads_mod.start_thread(project, title, bot_task(name), heavy=True)
    except Exception as exc:
        raise BotsFailed(f"bots: cannot start thread: {one_line(exc)}"[:300])
    if not isinstance(thread_id, str) or not thread_id.strip():
        raise BotsFailed("bots: the thread answer was malformed")
    return thread_id.strip()


def is_unknown_error(exc):
    text = one_line(exc).lower()
    return ("unknown" in text or "not found" in text or "404" in text
            or "bad handle" in text or "no such" in text)


def command_list(_args, backend=None):
    routes = load_routes()
    for name in sorted(routes["bots"]):
        config = routes["bots"][name]
        labels = [channel_label(routes, cid) for cid in bot_channels(routes, name)]
        print(
            f"{name} display={config['display_name']} "
            f"project={config['project']} title={config['title']} "
            f"idle={config['idle_seconds']} "
            f"channels={','.join(labels) if labels else '-'}"
        )
    groups = [(channel_label(routes, cid), channel_bots(routes, cid))
              for cid, entry in routes["channels"].items()
              if entry.get("kind") == "group"]
    for label, members in sorted(groups):
        print(f"group {label} bots={','.join(members) if members else '-'}")
    return 0


def command_create(args, backend=None, threads_mod=None, avatar_mod=None):
    backend = backend if backend is not None else discord_backend
    threads_mod = threads_mod if threads_mod is not None else threads_lib
    name = (args.name or "").strip()
    slug = channels_lib.slugify(name)
    if not slug:
        return fail("bots: channel name is empty")
    if not valid_name(name):
        return fail("bots: bot needs a name")
    project = (args.project or PROJECT_DEFAULT).strip() or PROJECT_DEFAULT
    title = (args.title or name).strip() or name
    try:
        idle = int(args.idle if args.idle is not None else IDLE_DEFAULT_SECONDS)
    except (TypeError, ValueError):
        return fail("bots: idle must be a whole number of seconds")
    if idle <= 0:
        return fail("bots: idle must be 1 or more seconds")
    routes = load_routes()
    if name in routes["bots"]:
        return fail(f"bots: bot {name!r} already exists")
    # An explicit file wins. Without one the bot gets a generated picture, so
    # every new bot has an avatar instead of Discord's placeholder.
    try:
        if getattr(args, "avatar", None):
            avatar = read_avatar_bytes(args.avatar)
        else:
            avatar = render_avatar(name, pick_avatar_variant(), avatar_mod)
    except BotsFailed as exc:
        return fail(str(exc))
    channel = channels_lib.new_channel_name(name)
    try:
        cid = backend.create_channel(name, avatar=avatar)
    except Exception as exc:
        return fail(backend_error(exc))
    if not isinstance(cid, str) or not cid.strip():
        return fail("bots: the backend answer was malformed")
    cid = cid.strip()
    if not valid_channel(cid):
        return fail("bots: the backend answer was malformed")
    channel_command = notify_channel_command(channel)
    try:
        backend.register_channel(cid, channel_command)
    except Exception as exc:
        try:
            backend.delete_channel(cid, name)
        except Exception:
            pass
        return fail(backend_error(exc))
    try:
        backend.register_mention(name, notify_mention_command(name))
    except Exception as exc:
        try:
            backend.unregister_channel(cid)
        except Exception:
            pass
        try:
            backend.delete_channel(cid, name)
        except Exception:
            pass
        return fail(backend_error(exc))
    try:
        thread_id = start_bot_thread(project, title, name, threads_mod)
    except BotsFailed as exc:
        try:
            backend.unregister_mention(name)
        except Exception:
            pass
        try:
            backend.unregister_channel(cid)
        except Exception:
            pass
        try:
            backend.delete_channel(cid, name)
        except Exception:
            pass
        return fail(str(exc))
    try:
        routes = load_routes()
        routes["bots"][name] = {
            "display_name": name,
            "project": project,
            "title": title,
            "idle_seconds": idle,
            "thread_id": thread_id,
        }
        avatar_b64 = avatar_b64_from_bytes(avatar)
        if avatar_b64:
            routes["bots"][name]["avatar_b64"] = avatar_b64
        routes["channels"][cid] = {"bots": [name], "kind": "bot", "name": channel}
        save_routes(routes)
        seed_bot_file(name)
        write_bot_record(name, channel, thread_id)
    except Exception as exc:
        try:
            backend.unregister_mention(name)
        except Exception:
            pass
        try:
            backend.unregister_channel(cid)
        except Exception:
            pass
        try:
            backend.delete_channel(cid, name)
        except Exception:
            pass
        return fail(backend_error(exc))
    print(channel)
    return 0


def command_retire(args, backend=None, threads_mod=None):
    backend = backend if backend is not None else discord_backend
    _ = threads_mod if threads_mod is not None else threads_lib
    name = (args.name or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    routes = load_routes()
    if name not in routes["bots"]:
        return fail(f"bots: unknown bot {name!r}")
    owned = [
        cid for cid, entry in routes["channels"].items()
        if entry.get("kind") == "bot" and name in entry.get("bots", [])
    ]
    grouped = [
        cid for cid, entry in routes["channels"].items()
        if entry.get("kind") == "group" and name in entry.get("bots", [])
    ]
    try:
        for cid in owned:
            backend.unregister_channel(cid)
        backend.unregister_mention(name)
    except Exception as exc:
        return fail(backend_error(exc))
    for cid in owned:
        try:
            backend.delete_channel(cid, name)
        except Exception as exc:
            if is_unknown_error(exc):
                continue
            return fail(backend_error(exc))
    try:
        for cid in grouped:
            backend.group_remove_bot(cid, name)
    except Exception as exc:
        return fail(backend_error(exc))
    routes = load_routes()
    for cid in list(routes["channels"]):
        entry = routes["channels"][cid]
        members = [m for m in entry.get("bots", []) if m != name]
        if entry.get("kind") == "group":
            entry["bots"] = members
        elif members:
            entry["bots"] = members
        else:
            del routes["channels"][cid]
    routes["bots"].pop(name, None)
    save_routes(routes)
    write_bot_record(name, None)
    return 0


def retitle_bot_thread(threads_mod, thread_id, title):
    """Rename a bot thread through the threads library; raise BotsFailed."""

    async def action(session, env, machine, thread):
        return await threads_mod.retitle(session, thread_id, title, env)

    try:
        threads_mod.on_agent(thread_id, "rename", action)
    except Exception as exc:  # noqa: BLE001 - one line whatever it was
        raise BotsFailed(f"bots: cannot retitle thread: {one_line(exc)}"[:300])
    return None


def command_rename(args, backend=None, threads_mod=None):
    backend = backend if backend is not None else discord_backend
    threads_mod = threads_mod if threads_mod is not None else threads_lib
    old = (args.old or "").strip() if isinstance(args.old, str) else ""
    new = (args.new or "").strip() if isinstance(args.new, str) else ""
    if not valid_name(new):
        return fail("bots: rename needs a new name")
    if not channels_lib.slugify(new):
        return fail("bots: channel name is empty")
    routes = load_routes()
    if old not in routes["bots"]:
        return fail(f"bots: unknown bot {old!r}")
    if new in routes["bots"]:
        return fail(f"bots: bot {new!r} already exists")
    config = routes["bots"][old]
    thread_id = config.get("thread_id")
    if not isinstance(thread_id, str) or not thread_id.strip():
        return fail(f"bots: cannot rename {old!r}: missing thread")
    thread_id = thread_id.strip()
    old_title = config.get("title")
    if not isinstance(old_title, str) or not old_title.strip():
        old_title = old
    owned = [cid for cid, entry in routes["channels"].items()
             if entry.get("kind") == "bot" and old in entry.get("bots", [])]
    if not owned:
        return fail(f"bots: cannot rename {old!r}: no channel")
    grouped = [cid for cid, entry in routes["channels"].items()
               if entry.get("kind") == "group" and old in entry.get("bots", [])]
    if os.path.exists(bot_path(new)) and os.path.exists(bot_path(old)):
        return fail(f"bots: cannot rename {old!r}: state file for {new!r} "
                      "already exists")
    new_label = channels_lib.new_channel_name(new)
    old_commands = {cid: notify_channel_command(channel_label(routes, cid))
                    for cid in owned}
    new_channel_command = notify_channel_command(new_label)
    old_mention_command = notify_mention_command(old)
    new_mention_command = notify_mention_command(new)
    # Every remote step below records its undo, so a later failure rolls the
    # earlier ones back and the bot is never half-renamed. The fresh wake is
    # the last remote step: a live session keeps the task it started with,
    # so the renamed bot must restart on the new task before the commit,
    # or a queued wake recreates the old state file as a ghost. Local file
    # writes are the commit point and run last.
    finished = []
    step = "rename the channel"
    old_names = {}
    try:
        for cid in owned:
            old_names[cid] = backend.rename_channel(cid, new_label)
            finished.append(("channel", cid))
        step = "rename the bot entry"
        for cid in owned + grouped:
            backend.rename_channel_bot(cid, old, new)
            finished.append(("entry", cid))
        step = "update the registry"
        for cid in owned:
            backend.unregister_channel(cid)
            backend.register_channel(cid, new_channel_command)
            finished.append(("registry-channel", cid))
        backend.register_mention(new, new_mention_command)
        finished.append(("mention",))
        backend.unregister_mention(old)
        step = "retitle the thread"
        retitle_bot_thread(threads_mod, thread_id, new)
        finished.append(("thread",))
        step = "wake the thread"
        threads_mod.send_text(thread_id, bot_wake_message(
            new, f"Renamed from `{old}` to `{new}`."), fresh=True)
    except BotsFailed as exc:
        rollback_rename(backend, threads_mod, finished, old_names,
                        old_commands, old_mention_command, new,
                        old, old_title, thread_id)
        return fail(f"bots: cannot rename {old!r}: {step}: {one_line(exc)}"[:300])
    except Exception as exc:  # noqa: BLE001 - one line whatever it was
        rollback_rename(backend, threads_mod, finished, old_names,
                        old_commands, old_mention_command, new,
                        old, old_title, thread_id)
        return fail(f"bots: cannot rename {old!r}: {step}: {backend_error(exc)}"[:300])
    step = "save the routes"
    try:
        renamed = copy.deepcopy(routes)
        entry = renamed["bots"].pop(old)
        entry["display_name"] = new
        entry["title"] = new
        renamed["bots"][new] = entry
        for cid, channel in renamed["channels"].items():
            members = channel.get("bots", [])
            if old in members:
                channel["bots"] = [new if name == old else name for name in members]
            if cid in owned:
                channel["name"] = new_label
        save_routes(renamed)
        step = "move the state file"
        move_bot_file(old, new)
        write_bot_record(new, new_label, thread_id)
    except Exception as exc:  # noqa: BLE001 - rollback restores remote state
        rollback_rename(backend, threads_mod, finished, old_names,
                        old_commands, old_mention_command, new,
                        old, old_title, thread_id)
        try:
            if os.path.exists(bot_path(new)) and not os.path.exists(bot_path(old)):
                os.replace(bot_path(new), bot_path(old))
        except OSError:
            pass
        try:
            save_routes(routes)
        except Exception:
            pass
        return fail(f"bots: cannot rename {old!r}: {step}: {backend_error(exc)}"[:300])
    print(new_label)
    return 0


def rollback_rename(backend, threads_mod, finished, old_names, old_commands,
                    old_mention_command, new, old, old_title, thread_id):
    """Undo finished rename steps, newest first; best effort, silent."""
    for step in reversed(finished):
        try:
            if step[0] == "thread":
                retitle_bot_thread(threads_mod, thread_id, old_title)
                threads_mod.send_text(
                    thread_id,
                    bot_wake_message(old, f"Rename to `{new}` failed."),
                    fresh=True)
            elif step[0] == "mention":
                try:
                    backend.unregister_mention(new)
                except Exception:
                    pass
                backend.register_mention(old, old_mention_command)
            elif step[0] == "registry-channel":
                backend.register_channel(step[1], old_commands[step[1]])
            elif step[0] == "entry":
                backend.rename_channel_bot(step[1], new, old)
            elif step[0] == "channel":
                backend.rename_channel(step[1], old_names.get(step[1], old))
        except Exception:
            pass


def move_bot_file(old, new):
    """Move a bot state file, rewriting its `# OLD` heading when it has one."""
    old_path = bot_path(old)
    new_path = bot_path(new)
    try:
        with open(old_path, encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError):
        return
    lines = text.splitlines(keepends=True)
    if lines and lines[0].strip() == f"# {old}":
        lines[0] = f"# {new}\n"
        text = "".join(lines)
        tmp = old_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(tmp, old_path)
    os.replace(old_path, new_path)


# What a forwarded line opens with. The send is what wakes a thread; this
# only says where the message came from, so every bot sees the same header
# whoever wrote it, and a bot's own message never looks like a person's.
FORWARD_SOURCE = "<from:discord>"


# How much of a quoted message a forward line shows before the ellipsis.
EXCERPT_CHARS = 60


def excerpt(text, limit=EXCERPT_CHARS):
    """A one-line quote-safe clip of a message, or None when unreadable.

    Newlines collapse, the clip ends on a word boundary, and quotes are
    escaped after the cut so the closing backslash cannot be separated from
    its quote. None means there was no text to show, which reads differently
    from a message that said the word none.
    """
    flat = one_line(text) if isinstance(text, str) else ""
    if not flat:
        return None
    if len(flat) > limit:
        cut = flat[:limit]
        if " " in cut:
            cut = cut.rsplit(" ", 1)[0]
        flat = cut + "..."
    return flat.replace('"', '\\"')


def forward_line(label, text, author, reply_text=None, at=None):
    """The one line a bot thread wakes on.

    `<from:discord> #bot-manager@duskyelf at 09 Dec 11:40
    (reply to "you accidentally..."): text`. The send wakes the thread,
    the marker says the message came from discord, the label says which
    channel it came from, the author says who wrote it, the stamp says when
    the line was built, in local time as day month hour minute, and the excerpt
    replaces the ids a bot cannot read. reply_text is None when this is not
    a reply, and then the line carries no bracket at all. at pins the stamp
    in tests; live it is the current local time, minute precision.
    """
    stamp = (at if at is not None else datetime.datetime.now().astimezone()
             .strftime("%d %b %H:%M"))
    head = f"{FORWARD_SOURCE} #{label}@{one_line(author) or 'unknown'} at {stamp}"
    if reply_text is not None:
        quote = excerpt(reply_text)
        if quote:
            head = f"{head} (reply to \"{quote}\")"
        else:
            # A reply whose text could not be read names that, unquoted,
            # so it never reads as a message that said the word none.
            head = f"{head} (reply text unreadable)"
    return f"{head}: {text}"


def channel_label(routes, cid):
    """The readable channel name for one routes channel id."""
    entry = routes.get("channels", {}).get(str(cid))
    return channels_lib.channel_name(cid, entry if entry is not None else {})


def reply_excerpt_env():
    """The replied-to text for the forward line, None when this is no reply.

    The service sets DISCORD_REPLY_TO to the id of the message being replied
    to, or none, and DISCORD_REPLY_TEXT to its text when it could read it.
    """
    replied_to = (os.environ.get("DISCORD_REPLY_TO") or "").strip()
    if not replied_to or replied_to == "none":
        return None
    return os.environ.get("DISCORD_REPLY_TEXT") or ""


def command_notify(args, threads_mod=None, stdin=None):
    threads_mod = threads_mod if threads_mod is not None else threads_lib
    raw_channel = getattr(args, "channel", None)
    raw_mention = getattr(args, "mention", None)
    cid = (raw_channel or "").strip() if isinstance(raw_channel, str) else ""
    mention = (raw_mention or "").strip() if isinstance(raw_mention, str) else ""
    picked = [value for value in (cid, mention) if value]
    if len(picked) != 1:
        return fail("bots: notify needs --channel CHANNEL or --mention NAME")
    try:
        source = stdin if stdin is not None else sys.stdin
        text = source.read()
    except Exception as exc:
        return fail(backend_error(exc))
    text = (text or "").strip()
    if not text:
        return 0
    author = (os.environ.get("DISCORD_AUTHOR") or "").strip() or "unknown"
    reply_text = reply_excerpt_env()
    routes = load_routes()
    if cid:
        found = channels_lib.channel_entry(routes["channels"], cid)
        if found is None:
            return fail(f"bots: unknown channel {cid!r}")
        channel, entry = found
        members = channel_bots(routes, channel)
        label = channels_lib.channel_name(channel, entry)
    else:
        if not valid_name(mention):
            return fail("bots: bot needs a name")
        if mention not in routes["bots"]:
            return fail(f"bots: unknown bot {mention!r}")
        # A mention can come from any channel, so label that one when routes
        # knows it and fall back to the bot name otherwise.
        origin = (os.environ.get("DISCORD_CHANNEL") or "").strip()
        members = [mention]
        found = channels_lib.channel_entry(routes["channels"], origin)
        label = channels_lib.channel_name(*found) if found else mention
    line = forward_line(label, text, author, reply_text)
    failures = 0
    now = time.time()
    replies = load_replies()
    for member in members:
        config = routes["bots"].get(member)
        thread_id = config.get("thread_id") if isinstance(config, dict) else None
        if not isinstance(thread_id, str) or not thread_id.strip():
            print(f"bots: cannot notify {member!r}: missing thread", file=sys.stderr)
            failures += 1
            continue
        fresh = needs_fresh_context(replies, member, now)
        message = bot_wake_message(member, line) if fresh else line
        try:
            threads_mod.send_text(thread_id.strip(), message, fresh=fresh)
        except Exception as exc:
            print(f"bots: cannot notify {member!r}: {one_line(exc)}"[:300], file=sys.stderr)
            failures += 1
    return 1 if failures else 0


def reload_model(threads_mod, thread_id):
    """Point the thread at this machine's launch model before a fresh send.

    A refresh's fresh send restarts the session but keeps the model the thread
    launched with, so refresh reads models.env again. Bots launch heavy, so a
    refresh asks for the heavy model too, or it would quietly downgrade the
    bot. model_for owns the file format, on_agent the routing.
    """

    async def action(session, env, machine, thread):
        selection = threads_mod.model_for(machine, heavy=True)
        return await threads_mod.call(
            session,
            "t3_thread_configure",
            {"threadId": thread["threadId"], "modelSelection": selection},
            env,
        )

    return threads_mod.on_agent(thread_id, "refresh", action)


def command_refresh(args, threads_mod=None):
    threads_mod = threads_mod if threads_mod is not None else threads_lib
    name = (args.name or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    reason = one_line(args.message or MANUAL_REFRESH_MESSAGE).strip() or MANUAL_REFRESH_MESSAGE
    routes = load_routes()
    config = routes["bots"].get(name)
    if not isinstance(config, dict):
        return fail(f"bots: unknown bot {name!r}")
    thread_id = config.get("thread_id")
    if not isinstance(thread_id, str) or not thread_id.strip():
        return fail(f"bots: cannot refresh {name!r}: missing thread")
    message = bot_wake_message(name, reason)
    target = thread_id.strip()
    try:
        reload_model(threads_mod, target)
        threads_mod.send_text(target, message, fresh=True)
    except Exception as exc:
        return fail(f"bots: cannot refresh {name!r}: {one_line(exc)}"[:300])
    print(f"bots: queued refresh for {name}; it takes effect when the bot completes the current task.")
    return 0


def command_group(args, backend=None):
    backend = backend if backend is not None else discord_backend
    target = (args.target or "").strip()
    value = (args.value or "").strip() if args.value else ""
    if target in ("create", "retire"):
        if args.add is not None or args.remove is not None:
            return fail("bots: group create and retire take no --add or --remove")
        if not value:
            return fail(f"bots: group {target} needs a value")
        if target == "create":
            return group_create(value, backend)
        return group_retire(value, backend)
    if value:
        return fail("bots: group needs --add BOT or --remove BOT")
    if (args.add is None) == (args.remove is None):
        return fail("bots: group needs --add BOT or --remove BOT")
    name = ((args.add if args.add is not None else args.remove) or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    routes = load_routes()
    if name not in routes["bots"]:
        return fail(f"bots: unknown bot {name!r}")
    found = channels_lib.channel_entry(routes["channels"], target)
    if found is None:
        return fail(f"bots: unknown channel {target!r}")
    cid, entry = found
    if entry.get("kind") != "group":
        return fail(f"bots: channel {target!r} is not a group channel")
    members = list(entry.get("bots", []))
    label = channels_lib.channel_name(cid, entry)
    if args.add is not None:
        # A member that is already here is re-ensured rather than refused:
        # the same call repairs a group entry made without the bot's avatar.
        avatar_b64 = bot_avatar_b64(routes, name, backend)
        try:
            backend.group_add_bot(cid, name, avatar_bytes_from_b64(avatar_b64))
        except Exception as exc:
            return fail(backend_error(exc))
        if avatar_b64:
            routes["bots"][name]["avatar_b64"] = avatar_b64
        if name not in members:
            members.append(name)
            entry["bots"] = members
        save_routes(routes)
        write_bot_record(name, bot_channel_name(routes, name))
        return 0
    if name in members:
        try:
            backend.group_remove_bot(cid, name)
        except Exception as exc:
            return fail(backend_error(exc))
        entry["bots"] = [m for m in members if m != name]
        save_routes(routes)
        write_bot_record(name, bot_channel_name(routes, name))
    return 0


def group_create(name, backend=None):
    backend = backend if backend is not None else discord_backend
    name = (name or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    slug = channels_lib.slugify(name)
    if not slug:
        return fail("bots: channel name is empty")
    try:
        gid = backend.create_group(name)
    except Exception as exc:
        return fail(backend_error(exc))
    if not isinstance(gid, str) or not gid.strip():
        return fail("bots: the backend answer was malformed")
    gid = gid.strip()
    channel = channels_lib.new_channel_name(name)
    try:
        backend.register_channel(gid, notify_channel_command(channel))
    except Exception as exc:
        try:
            backend.delete_group(gid)
        except Exception:
            pass
        return fail(backend_error(exc))
    routes = load_routes()
    routes["channels"][gid] = {"bots": [], "kind": "group", "name": channel}
    save_routes(routes)
    print(channel)
    return 0


def group_retire(target, backend=None):
    backend = backend if backend is not None else discord_backend
    target = (target or "").strip()
    routes = load_routes()
    found = channels_lib.channel_entry(routes["channels"], target)
    if found is None:
        return fail(f"bots: unknown channel {target!r}")
    cid, entry = found
    if entry.get("kind") != "group":
        return fail(f"bots: channel {target!r} is not a group channel")
    try:
        backend.unregister_channel(cid)
    except Exception as exc:
        return fail(backend_error(exc))
    # The channel's own entries go before the channel: a deleted channel
    # leaves the recorded URLs behind otherwise.
    members = channel_bots(routes, cid)
    try:
        for member in members:
            backend.group_remove_bot(cid, member)
    except Exception as exc:
        return fail(backend_error(exc))
    try:
        backend.delete_group(cid)
    except Exception as exc:
        return fail(backend_error(exc))
    routes["channels"].pop(cid, None)
    save_routes(routes)
    for member in members:
        write_bot_record(member, bot_channel_name(routes, member))
    return 0


def main(argv=None, backend=None, threads_mod=None, avatar_mod=None):
    backend = backend if backend is not None else discord_backend
    threads_mod = threads_mod if threads_mod is not None else threads_lib
    parser = argparse.ArgumentParser(prog="bots", description="Provision bots and group channels.")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list", help="print bots plus group channels from routes.json")

    create = sub.add_parser("create", help="provision a bot channel plus backend entry")
    create.add_argument("name", help="the bot name")
    create.add_argument("--avatar", help="a file handed to the backend as the avatar bytes (default: drawn by the avatar tool)")
    create.add_argument("--project", help="the agent project (default homelab agent)")
    create.add_argument("--title", help="the agent thread title (default NAME)")
    create.add_argument("--idle", help="idle seconds before a nudge (default 600)")

    rename = sub.add_parser("rename", help="move a bot to a new name")
    rename.add_argument("old", help="the bot name now")
    rename.add_argument("new", help="the bot name wanted")

    retire = sub.add_parser("retire", help="delete the bot channel, keep its file")
    retire.add_argument("name", help="the bot name")

    refresh = sub.add_parser(
        "refresh", help="reload the model, then queue a fresh-context refresh with the bot task"
    )
    refresh.add_argument("name", help="the bot name")
    refresh.add_argument(
        "--message", help=f"why the manual refresh happened (default {MANUAL_REFRESH_MESSAGE})"
    )

    group = sub.add_parser(
        "group",
        help="group create NAME, group retire CHANNEL, group CHANNEL --add BOT, group CHANNEL --remove BOT")
    group.add_argument("target", help="create, retire, or a channel name",
                       metavar="CHANNEL|create|retire")
    group.add_argument("value", nargs="?", help="NAME for create, channel for retire",
                       metavar="NAME|CHANNEL")
    group.add_argument("--add", help="a bot name to add")
    group.add_argument("--remove", help="a bot name to remove")

    notify = sub.add_parser("notify", help="service-run: fan out one channel message to member threads")
    notify.add_argument("--channel", required=False, default=None,
                        help="a channel name to fan out")
    notify.add_argument("--mention", required=False, default=None, help="a bot name to send to")

    args = parser.parse_args(argv)
    if args.command == "list":
        return command_list(args, backend)
    if args.command == "create":
        return command_create(args, backend, threads_mod, avatar_mod)
    if args.command == "rename":
        return command_rename(args, backend, threads_mod)
    if args.command == "retire":
        return command_retire(args, backend, threads_mod)
    if args.command == "refresh":
        return command_refresh(args, threads_mod)
    if args.command == "notify":
        return command_notify(args, threads_mod)
    return command_group(args, backend)


if __name__ == "__main__":
    raise SystemExit(main())
