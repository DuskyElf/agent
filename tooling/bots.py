"""Bot and group channel provisioning over the abstract backend. Stdlib only.

    bots list
    bots create NAME [--avatar A.png] [--project P] [--title T] [--idle S]
    bots retire NAME
    bots group create NAME
    bots group retire ID
    bots group ID --add BOT
    bots group ID --remove BOT

`list` prints one line per bot plus one line per group channel.
`create` provisions one bot channel through the backend, maps its channel
id in routes.json, and seeds notes/state/bots/NAME.md when missing. The
seed file also records the opaque channel handle. `retire` deletes the bot
channel through the backend, unmaps the bot everywhere, and keeps the state
file as history. `group create` provisions one group channel with empty
membership. `group retire` deletes the group channel. `group ID
--add/--remove` edits one group channel membership through the backend and
records each group handle in the bot file. Unknown bots and duplicate adds
fail in one line. Removing a non-member stays silent. Avatar files are read
as bytes locally and handed to the backend. No third-party imports.
"""

import argparse
import base64
import json
import os
import re
import sys

import discord as discord_backend

sys.dont_write_bytecode = True

IDLE_DEFAULT_SECONDS = 600
PROJECT_DEFAULT = "homelab agent"

_HANDLES_RE = re.compile(r"<!--\s*bots-handles:\s*(\{.*?\})\s*-->", re.DOTALL)


class BotsFailed(Exception):
    pass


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


def bot_path(name):
    return os.path.join(bots_dir(), f"{name}.md")


def load_routes(path=None):
    """({"channels": {cid: {"bots": [...], "kind": ...}}, "bots": {...}}).

    Accepts the old bare-list channel shape as kind bot. Keys are raw
    channel ids for gateway matching.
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
            bots[name.strip()] = {
                "display_name": display.strip(),
                "project": project.strip(),
                "title": title.strip(),
                "idle_seconds": idle,
            }
    return {"channels": channels, "bots": bots}


def save_routes(routes, path=None):
    path = path or routes_path()
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(routes, handle)
    os.replace(tmp, path)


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
    """The routing id for an opaque backend handle."""
    if isinstance(handle, str) and handle.strip():
        text = handle.strip()
        if text.isdigit():
            return text
        if ":" not in text and "/" not in text and not any(
            part.isspace() for part in text
        ):
            try:
                pad = "=" * (-len(text) % 4)
                cid, _ = json.loads(base64.urlsafe_b64decode(text + pad))
                if isinstance(cid, str) and cid.strip().isdigit():
                    return cid.strip()
            except Exception:
                pass
    raise BotsFailed("bots: the backend answer was malformed")


def read_avatar_bytes(path):
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except OSError as exc:
        raise BotsFailed(f"bots: cannot read avatar {path}: {one_line(exc)}"[:300])


def read_bot_handles(name):
    """{"channel": handle_or_None, "groups": {gid: handle}} from the bot file."""
    found = {"channel": None, "groups": {}}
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
    return found


def write_bot_handles(name, channel, groups):
    path = bot_path(name)
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, mode=0o700, exist_ok=True)
    try:
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError):
        text = f"# {name}\nNext: fill in your next step.\n"
    text = _HANDLES_RE.sub("", text).rstrip() + "\n"
    payload = {"channel": channel, "groups": dict(groups)}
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


def command_create(args, backend=None):
    backend = backend or discord_backend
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
    avatar = None
    if getattr(args, "avatar", None):
        try:
            avatar = read_avatar_bytes(args.avatar)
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
    routes = load_routes()
    routes["bots"][name] = {
        "display_name": name,
        "project": project,
        "title": title,
        "idle_seconds": idle,
    }
    routes["channels"][cid] = {"bots": [name], "kind": "bot"}
    save_routes(routes)
    seed_bot_file(name)
    stored = read_bot_handles(name)
    write_bot_handles(name, handle, stored["groups"])
    print(cid)
    return 0


def command_retire(args, backend=None):
    backend = backend or discord_backend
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
    try:
        for cid in owned:
            target = stored["channel"] if stored["channel"] and cid_from_handle(
                stored["channel"]) == cid else cid
            backend.delete_channel(target)
        for cid, entry in routes["channels"].items():
            if entry.get("kind") != "group" or name not in entry.get("bots", []):
                continue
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
    write_bot_handles(name, None, stored["groups"])
    return 0


def command_group(args, backend=None):
    backend = backend or discord_backend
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
    backend = backend or discord_backend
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
    routes = load_routes()
    routes["channels"][gid] = {"bots": [], "kind": "group"}
    save_routes(routes)
    print(gid)
    return 0


def group_retire(cid, backend=None):
    backend = backend or discord_backend
    cid = (cid or "").strip()
    if not valid_channel(cid):
        return fail("bots: channel must be a channel id")
    routes = load_routes()
    if cid not in routes["channels"]:
        return fail(f"bots: unknown channel {cid!r}")
    if routes["channels"][cid].get("kind") != "group":
        return fail(f"bots: channel {cid!r} is not a group channel")
    try:
        backend.delete_group(cid)
    except Exception as exc:
        return fail(backend_error(exc))
    routes = load_routes()
    routes["channels"].pop(cid, None)
    save_routes(routes)
    drop_group_from_files(cid)
    return 0


def main(argv=None, backend=None):
    backend = backend or discord_backend
    parser = argparse.ArgumentParser(prog="bots", description="Provision bots and group channels.")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list", help="print bots plus group channels from routes.json")

    create = sub.add_parser("create", help="provision a bot channel plus backend entry")
    create.add_argument("name", help="the bot name")
    create.add_argument("--avatar", help="a file handed to the backend as the avatar bytes")
    create.add_argument("--project", help="the agent project (default homelab agent)")
    create.add_argument("--title", help="the agent thread title (default NAME)")
    create.add_argument("--idle", help="idle seconds before a nudge (default 600)")

    retire = sub.add_parser("retire", help="delete the bot channel, keep its file")
    retire.add_argument("name", help="the bot name")

    group = sub.add_parser("group", help="group create NAME, group retire ID, group ID --add BOT, group ID --remove BOT")
    group.add_argument("target", help="create, retire, or a channel id", metavar="ID|create|retire")
    group.add_argument("value", nargs="?", help="NAME for create, channel id for retire", metavar="NAME|ID")
    group.add_argument("--add", help="a bot name to add")
    group.add_argument("--remove", help="a bot name to remove")

    args = parser.parse_args(argv)
    if args.command == "list":
        return command_list(args, backend)
    if args.command == "create":
        return command_create(args, backend)
    if args.command == "retire":
        return command_retire(args, backend)
    return command_group(args, backend)


if __name__ == "__main__":
    raise SystemExit(main())
