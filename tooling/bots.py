"""Bot and channel config for the Discord group chats. Stdlib only.

    bots list
    bots create NAME --channel ID [--display NAME] [--project P] [--title T] [--idle S]
    bots retire NAME
    bots group CHANNEL --add BOT
    bots group CHANNEL --remove BOT

`list` prints one line per bot with its channels from routes.json.
`create` adds the bot, maps the channel, and creates notes/state/bots/NAME.md
from a two-line seed when missing. `retire` unmaps the bot everywhere and
leaves the state file as history. `group --add` and `--remove` edit one
channel's membership. All writes stay under the state dir (routes.json) and
the bots dir (NAME.md files). No network, no secrets.
"""

import argparse
import json
import os
import sys

sys.dont_write_bytecode = True

IDLE_DEFAULT_SECONDS = 600
PROJECT_DEFAULT = "homelab agent"


def state_dir():
    return os.path.expanduser(os.environ.get("DISCORD_STATE") or "~/.pi/agent/.tmp/discord")


def agent_root():
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def bots_dir():
    override = os.environ.get("BOTS_DIR")
    if override:
        return os.path.expanduser(override)
    return os.path.join(agent_root(), "notes", "state", "bots")


def routes_path():
    return os.path.join(state_dir(), "routes.json")


def load_routes(path=None):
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
    for channel, names in raw_channels.items():
        if channel == "bots":
            continue
        if not isinstance(channel, str) or not channel.strip().isdigit():
            continue
        if not isinstance(names, list):
            continue
        clean = [n.strip() for n in names if isinstance(n, str) and n.strip()]
        if clean:
            channels[channel.strip()] = clean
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


def fail(message):
    print(message, file=sys.stderr)
    return 1


def valid_name(name):
    return isinstance(name, str) and bool(name.strip()) and not any(
        char.isspace() for char in name.strip()
    )


def valid_channel(channel):
    return isinstance(channel, str) and bool(channel.strip()) and channel.strip().isdigit()


def bot_channels(routes, name):
    found = []
    for channel, names in routes["channels"].items():
        if name in names:
            found.append(channel)
    return sorted(found, key=int)


def command_list(_args):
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
    return 0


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


def command_create(args):
    name = (args.name or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    channel = (args.channel or "").strip()
    if not valid_channel(channel):
        return fail("bots: channel must be a channel id")
    display = (args.display or name).strip() or name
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
    routes["bots"][name] = {
        "display_name": display,
        "project": project,
        "title": title,
        "idle_seconds": idle,
    }
    members = routes["channels"].get(channel, [])
    members.append(name)
    routes["channels"][channel] = members
    save_routes(routes)
    seed_bot_file(name)
    return 0


def command_retire(args):
    name = (args.name or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    routes = load_routes()
    if name not in routes["bots"]:
        return fail(f"bots: unknown bot {name!r}")
    del routes["bots"][name]
    for channel in list(routes["channels"]):
        members = [member for member in routes["channels"][channel] if member != name]
        if members:
            routes["channels"][channel] = members
        else:
            del routes["channels"][channel]
    save_routes(routes)
    return 0


def command_group(args):
    channel = (args.channel or "").strip()
    if not valid_channel(channel):
        return fail("bots: channel must be a channel id")
    if (args.add is None) == (args.remove is None):
        return fail("bots: group needs --add BOT or --remove BOT")
    name = ((args.add if args.add is not None else args.remove) or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    routes = load_routes()
    if name not in routes["bots"]:
        return fail(f"bots: unknown bot {name!r}")
    members = list(routes["channels"].get(channel, []))
    if args.add is not None:
        if name in members:
            return fail(f"bots: bot {name!r} already in channel {channel!r}")
        members.append(name)
        routes["channels"][channel] = members
        save_routes(routes)
        return 0
    if name in members:
        members = [member for member in members if member != name]
        if members:
            routes["channels"][channel] = members
        elif channel in routes["channels"]:
            del routes["channels"][channel]
        save_routes(routes)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog="bots", description="Map bots to Discord channels.")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list", help="print bots plus channels from routes.json")

    create = sub.add_parser("create", help="add a bot and map a channel")
    create.add_argument("name", help="the bot name")
    create.add_argument("--channel", required=True, help="a channel id to map")
    create.add_argument("--display", help="the webhook display name (default NAME)")
    create.add_argument("--project", help="the agent project (default homelab agent)")
    create.add_argument("--title", help="the agent thread title (default NAME)")
    create.add_argument("--idle", help="idle seconds before a nudge (default 600)")

    retire = sub.add_parser("retire", help="unmap a bot everywhere, keep its file")
    retire.add_argument("name", help="the bot name")

    group = sub.add_parser("group", help="edit one channel's membership")
    group.add_argument("channel", help="a channel id")
    group.add_argument("--add", help="a bot name to add")
    group.add_argument("--remove", help="a bot name to remove")

    args = parser.parse_args(argv)
    if args.command == "list":
        return command_list(args)
    if args.command == "create":
        return command_create(args)
    if args.command == "retire":
        return command_retire(args)
    return command_group(args)


if __name__ == "__main__":
    raise SystemExit(main())
