"""Bot and group channel provisioning over the abstract backend. Uses owned
    sibling imports threads and discord, no third-party code.

    bots list
    bots create NAME [--avatar A.png] [--project P] [--title T] [--idle S]
    bots retire NAME
    bots refresh NAME [--message MSG]
    bots group create NAME
    bots group retire ID
    bots group ID --add BOT
    bots group ID --remove BOT
    bots notify --channel CID
    bots notify --mention NAME

`list` prints one line per bot plus one line per group channel.
`create` provisions one bot channel through the backend, registers
`bots notify --channel CID` for the channel plus `bots notify --mention NAME`
for the bot mention, starts a snoozed thread through threads whose first
message names notes/bots.md as the system prompt, then maps its
channel id in routes.json and seeds notes/state/bots/NAME.md when missing.
The seed file also records the thread id, the channel id, and the
channel handles. `retire` unregisters
the channel plus the mention, deletes the bot channel through the backend,
unmaps the bot everywhere, and keeps the state file as history.
`group create` provisions one group channel with empty membership and
registers `bin/bots notify --channel CID` for it. `group retire` deletes
the group channel. `group ID --add/--remove` edits one group channel
membership through the backend and records each group handle in the bot
file. `notify` is run by the service for one channel message: it reads the
text on stdin and sends one forward line per thread. `--channel CID` fans
out to every member of that channel, `--mention NAME` sends to the named
bot with the channel read from DISCORD_CHANNEL at fire time. Both modes
build the same forward line, `[<@820957214264000513> from LABEL][message_id:
M][replied_to: R]: text`, where LABEL is the channel's bot name, the mention
name, or the channel id for a group, and one failure never blocks the rest.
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
Unknown bots and duplicate adds fail in one line, removing a non-member
stays silent. `create` reads an explicit `--avatar` file as bytes locally and
hands them to the backend; without one it draws a 128px PNG with the local
`avatar` tool from the bot name and a random style out of beam, bauhaus and
ring, so a new bot never keeps Discord's placeholder. Uses owned siblings
threads and discord, no third-party code.
"""

import argparse
import json
import os
import random
import re
import subprocess
import sys
import tempfile
import time

import threads as threads_lib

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

_HANDLES_RE = re.compile(r"<!--\s*bots-handles:\s*(\{.*?\})\s*-->", re.DOTALL)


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


def slugify(name):
    return re.sub(r"[^a-z0-9]+", "-", (name or "").strip().lower()).strip("-")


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


def channel_kind(routes, channel_id):
    entry = routes.get("channels", {}).get(str(channel_id))
    if isinstance(entry, dict) and entry.get("kind") in ("bot", "group"):
        return entry["kind"]
    return "bot"


def bot_channels(routes, name):
    found = []
    for channel, entry in routes["channels"].items():
        if name in channel_bots(routes, channel):
            found.append(channel)
    def sort_key(cid):
        return (0, int(cid)) if cid.isdigit() else (1, cid)
    return sorted(found, key=sort_key)


def cid_from_handle(handle):
    """The routing id inside a backend handle."""
    try:
        return discord_backend.cid_from_handle(handle)
    except Exception:
        raise BotsFailed("bots: the backend answer was malformed") from None


def read_avatar_bytes(path):
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except OSError as exc:
        raise BotsFailed(f"bots: cannot read avatar {path}: {one_line(exc)}"[:300])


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


def read_bot_handles(name):
    """{"channel": handle_or_None, "groups": {gid: handle}, ...} from the bot file."""
    found = {"channel": None, "groups": {}, "thread_id": None, "channel_id": None}
    try:
        with open(bot_path(name), encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError):
        return found
    match = _HANDLES_RE.search(text)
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
    groups = raw.get("groups")
    if isinstance(groups, dict):
        for gid, item in groups.items():
            if isinstance(gid, str) and gid.strip() and isinstance(item, str) and item.strip():
                found["groups"][gid.strip()] = item.strip()
    thread_id = raw.get("thread_id")
    if isinstance(thread_id, str) and thread_id.strip():
        found["thread_id"] = thread_id.strip()
    channel_id = raw.get("channel_id")
    if isinstance(channel_id, str) and channel_id.strip():
        found["channel_id"] = channel_id.strip()
    return found


def write_bot_handles(name, channel, groups, thread_id=_KEEP, channel_id=_KEEP):
    path = bot_path(name)
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, mode=0o700, exist_ok=True)
    try:
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError):
        text = f"# {name}\nNext: fill in your next step.\n"
    previous = {"thread_id": None, "channel_id": None}
    match = _HANDLES_RE.search(text)
    if match:
        try:
            raw = json.loads(match.group(1))
            if isinstance(raw, dict):
                if isinstance(raw.get("thread_id"), str) and raw["thread_id"].strip():
                    previous["thread_id"] = raw["thread_id"].strip()
                if isinstance(raw.get("channel_id"), str) and raw["channel_id"].strip():
                    previous["channel_id"] = raw["channel_id"].strip()
        except ValueError:
            pass
    if thread_id is _KEEP:
        thread_id = previous["thread_id"]
    if channel_id is _KEEP:
        channel_id = previous["channel_id"]
    text = _HANDLES_RE.sub("", text).rstrip() + "\n"
    payload = {"channel": channel, "groups": dict(groups)}
    if isinstance(thread_id, str) and thread_id.strip():
        payload["thread_id"] = thread_id.strip()
    if isinstance(channel_id, str) and channel_id.strip():
        payload["channel_id"] = channel_id.strip()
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


def drop_group_from_files(gid):
    try:
        names = [entry[:-3] for entry in os.listdir(bots_dir()) if entry.endswith(".md")]
    except OSError:
        return
    for name in names:
        stored = read_bot_handles(name)
        if gid in stored["groups"]:
            del stored["groups"][gid]
            write_bot_handles(name, stored["channel"], stored["groups"])


def backend_error(exc):
    return one_line(str(exc) or "bots: the backend refused the request")[:300]


def notify_channel_command(channel_id):
    return f"{os.path.expanduser('~/.pi/agent/bin/bots')} notify --channel {channel_id.strip()}"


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
    """A fresh snoozed thread for the bot; its id, or raise BotsFailed."""
    threads_mod = threads_mod if threads_mod is not None else threads_lib
    try:
        thread_id = threads_mod.start_thread(project, title, bot_task(name))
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
        channels = bot_channels(routes, name)
        print(
            f"{name} display={config['display_name']} "
            f"project={config['project']} title={config['title']} "
            f"idle={config['idle_seconds']} "
            f"channels={','.join(channels) if channels else '-'}"
        )
    groups = sorted(
        (cid for cid, entry in routes["channels"].items() if entry.get("kind") == "group"),
        key=lambda cid: (0, int(cid)) if cid.isdigit() else (1, cid),
    )
    for cid in groups:
        members = channel_bots(routes, cid)
        print(f"group {cid} bots={','.join(members) if members else '-'}")
    return 0


def command_create(args, backend=None, threads_mod=None, avatar_mod=None):
    backend = backend if backend is not None else discord_backend
    threads_mod = threads_mod if threads_mod is not None else threads_lib
    name = (args.name or "").strip()
    slug = slugify(name)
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
    try:
        handle = backend.create_channel(name, avatar=avatar)
    except Exception as exc:
        return fail(backend_error(exc))
    if not isinstance(handle, str) or not handle.strip():
        return fail("bots: the backend answer was malformed")
    handle = handle.strip()
    try:
        cid = cid_from_handle(handle)
    except BotsFailed as exc:
        return fail(str(exc))
    channel_command = notify_channel_command(cid)
    try:
        backend.register_channel(cid, channel_command)
    except Exception as exc:
        try:
            backend.delete_channel(handle)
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
            backend.delete_channel(handle)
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
            backend.delete_channel(handle)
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
        routes["channels"][cid] = {"bots": [name], "kind": "bot"}
        save_routes(routes)
        seed_bot_file(name)
        stored = read_bot_handles(name)
        write_bot_handles(name, handle, stored["groups"], thread_id, cid)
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
            backend.delete_channel(handle)
        except Exception:
            pass
        return fail(backend_error(exc))
    print(cid)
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
    stored = read_bot_handles(name)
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
        target = cid
        try:
            if stored["channel"] and cid_from_handle(stored["channel"]) == cid:
                target = stored["channel"]
        except BotsFailed:
            target = cid
        try:
            backend.delete_channel(target)
        except Exception as exc:
            if is_unknown_error(exc):
                continue
            return fail(backend_error(exc))
    try:
        for cid in grouped:
            target = stored["groups"].get(cid, name)
            backend.group_remove_bot(cid, target)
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
    stored = read_bot_handles(name)
    kept = {gid: handle for gid, handle in stored["groups"].items() if gid not in grouped}
    write_bot_handles(name, None, kept, stored["thread_id"], stored["channel_id"])
    return 0


# The fixed mention a forwarded line opens with, so every bot sees the same
# header whoever the Discord author was.
FORWARD_MENTION = "<@820957214264000513>"


def forward_line(label, text, msg_id, replied_to):
    return (
        f"[{FORWARD_MENTION} from {label}]"
        f"[message_id: {msg_id}][replied_to: {replied_to}]: {text}"
    )


def channel_label(routes, cid):
    """The bot name for a bot channel, else the channel id."""
    names = channel_bots(routes, cid)
    if channel_kind(routes, cid) == "bot" and names:
        return names[0]
    return cid


def command_notify(args, threads_mod=None, stdin=None):
    threads_mod = threads_mod if threads_mod is not None else threads_lib
    raw_channel = getattr(args, "channel", None)
    raw_mention = getattr(args, "mention", None)
    cid = (raw_channel or "").strip() if isinstance(raw_channel, str) else ""
    mention = (raw_mention or "").strip() if isinstance(raw_mention, str) else ""
    picked = [value for value in (cid, mention) if value]
    if len(picked) != 1:
        return fail("bots: notify needs --channel CID or --mention NAME")
    try:
        source = stdin if stdin is not None else sys.stdin
        text = source.read()
    except Exception as exc:
        return fail(backend_error(exc))
    text = (text or "").strip()
    if not text:
        return 0
    msg_id = (os.environ.get("DISCORD_MSG_ID") or "none").strip() or "none"
    replied_to = (os.environ.get("DISCORD_REPLY_TO") or "none").strip() or "none"
    routes = load_routes()
    if cid:
        if not valid_channel(cid):
            return fail("bots: channel must be a channel id")
        if cid not in routes["channels"]:
            return fail(f"bots: unknown channel {cid!r}")
        members = list(channel_bots(routes, cid))
        label = channel_label(routes, cid)
    else:
        if not valid_name(mention):
            return fail("bots: bot needs a name")
        if mention not in routes["bots"]:
            return fail(f"bots: unknown bot {mention!r}")
        _ = (os.environ.get("DISCORD_CHANNEL") or "").strip()
        members = [mention]
        label = mention
    line = forward_line(label, text, msg_id, replied_to)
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
    launched with, so refresh reads models.env again. Bots launch light, so ask
    for the light model. model_for owns the file format, on_agent the routing.
    """

    async def action(session, env, machine, thread):
        selection = threads_mod.model_for(machine, heavy=False)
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
    cid = target
    if value:
        return fail("bots: group needs --add BOT or --remove BOT")
    if not valid_channel(cid):
        return fail("bots: channel must be a channel id")
    if (args.add is None) == (args.remove is None):
        return fail("bots: group needs --add BOT or --remove BOT")
    name = ((args.add if args.add is not None else args.remove) or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    routes = load_routes()
    if name not in routes["bots"]:
        return fail(f"bots: unknown bot {name!r}")
    if cid not in routes["channels"]:
        return fail(f"bots: unknown channel {cid!r}")
    entry = routes["channels"][cid]
    if entry.get("kind") != "group":
        return fail(f"bots: channel {cid!r} is not a group channel")
    members = list(entry.get("bots", []))
    if args.add is not None:
        if name in members:
            return fail(f"bots: bot {name!r} already in channel {cid!r}")
        try:
            handle = backend.group_add_bot(cid, name)
        except Exception as exc:
            return fail(backend_error(exc))
        if not isinstance(handle, str) or not handle.strip():
            return fail("bots: the backend answer was malformed")
        members.append(name)
        entry["bots"] = members
        save_routes(routes)
        stored = read_bot_handles(name)
        groups = dict(stored["groups"])
        groups[cid] = handle.strip()
        write_bot_handles(name, stored["channel"], groups)
        return 0
    if name in members:
        stored = read_bot_handles(name)
        target_handle = stored["groups"].get(cid, name)
        try:
            backend.group_remove_bot(cid, target_handle)
        except Exception as exc:
            return fail(backend_error(exc))
        members = [m for m in members if m != name]
        entry["bots"] = members
        save_routes(routes)
        groups = dict(stored["groups"])
        groups.pop(cid, None)
        write_bot_handles(name, stored["channel"], groups)
    return 0


def group_create(name, backend=None):
    backend = backend if backend is not None else discord_backend
    name = (name or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    slug = slugify(name)
    if not slug:
        return fail("bots: channel name is empty")
    try:
        gid = backend.create_group(name)
    except Exception as exc:
        return fail(backend_error(exc))
    if not isinstance(gid, str) or not gid.strip():
        return fail("bots: the backend answer was malformed")
    gid = gid.strip()
    try:
        backend.register_channel(gid, notify_channel_command(gid))
    except Exception as exc:
        try:
            backend.delete_group(gid)
        except Exception:
            pass
        return fail(backend_error(exc))
    routes = load_routes()
    routes["channels"][gid] = {"bots": [], "kind": "group"}
    save_routes(routes)
    print(gid)
    return 0


def group_retire(cid, backend=None):
    backend = backend if backend is not None else discord_backend
    cid = (cid or "").strip()
    if not valid_channel(cid):
        return fail("bots: channel must be a channel id")
    routes = load_routes()
    if cid not in routes["channels"]:
        return fail(f"bots: unknown channel {cid!r}")
    if routes["channels"][cid].get("kind") != "group":
        return fail(f"bots: channel {cid!r} is not a group channel")
    try:
        backend.unregister_channel(cid)
    except Exception as exc:
        return fail(backend_error(exc))
    try:
        backend.delete_group(cid)
    except Exception as exc:
        return fail(backend_error(exc))
    routes = load_routes()
    routes["channels"].pop(cid, None)
    save_routes(routes)
    drop_group_from_files(cid)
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

    retire = sub.add_parser("retire", help="delete the bot channel, keep its file")
    retire.add_argument("name", help="the bot name")

    refresh = sub.add_parser(
        "refresh", help="reload the model, then queue a fresh-context refresh with the bot task"
    )
    refresh.add_argument("name", help="the bot name")
    refresh.add_argument(
        "--message", help=f"why the manual refresh happened (default {MANUAL_REFRESH_MESSAGE})"
    )

    group = sub.add_parser("group", help="group create NAME, group retire ID, group ID --add BOT, group ID --remove BOT")
    group.add_argument("target", help="create, retire, or a channel id", metavar="ID|create|retire")
    group.add_argument("value", nargs="?", help="NAME for create, channel id for retire", metavar="NAME|ID")
    group.add_argument("--add", help="a bot name to add")
    group.add_argument("--remove", help="a bot name to remove")

    notify = sub.add_parser("notify", help="service-run: fan out one channel message to member threads")
    notify.add_argument("--channel", required=False, default=None, help="a channel id to fan out")
    notify.add_argument("--mention", required=False, default=None, help="a bot name to send to")

    args = parser.parse_args(argv)
    if args.command == "list":
        return command_list(args, backend)
    if args.command == "create":
        return command_create(args, backend, threads_mod, avatar_mod)
    if args.command == "retire":
        return command_retire(args, backend, threads_mod)
    if args.command == "refresh":
        return command_refresh(args, threads_mod)
    if args.command == "notify":
        return command_notify(args, threads_mod)
    return command_group(args, backend)


if __name__ == "__main__":
    raise SystemExit(main())
