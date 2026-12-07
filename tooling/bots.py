"""Bot and group channel provisioning for the Discord group chats. Stdlib only.

    bots list
    bots create NAME [--avatar A.png] [--project P] [--title T] [--idle S]
    bots retire NAME
    bots group create NAME
    bots group retire ID
    bots group ID --add BOT
    bots group ID --remove BOT

`list` prints one line per bot plus one line per group channel.
`create` provisions the channel under the Bots category plus its webhook,
maps it in routes.json, stores the webhook URL in webhooks.json, and seeds
notes/state/bots/NAME.md when missing. `retire` deletes the bot channel,
unmaps the bot everywhere, drops its webhook URL, and keeps the state file.
`group create` provisions a group channel under the Groups category with
empty membership. `group retire` deletes the group channel. `group ID
--add/--remove` edits one group channel membership. Unknown bots and
duplicate adds fail in one line. Removing a non-member stays silent.
No third-party imports. Discord calls go through one urllib helper.
"""

import argparse
import base64
import json
import os
import re
import struct
import sys
import urllib.error
import urllib.request
import zlib

sys.dont_write_bytecode = True

API = "https://discord.com/api/v10"
IDLE_DEFAULT_SECONDS = 600
PROJECT_DEFAULT = "homelab agent"
AVATAR_MAX_BYTES = 7 * 1024 * 1024
BOTS_CATEGORY = "Bots"
GROUPS_CATEGORY = "Groups"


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


def webhooks_path():
    return os.path.join(state_dir(), "webhooks.json")


def keys_file():
    return os.path.expanduser(os.environ.get("DISCORD_KEYS") or "~/.pi/user/discord/keys.env")


def guild_id():
    value = (os.environ.get("DISCORD_GUILD_ID") or "").strip()
    if not value:
        raise BotsFailed("bots: DISCORD_GUILD_ID is missing")
    return value


def read_keys():
    """(token, user_id) or raise BotsFailed with the service line."""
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
        raise BotsFailed(f"discord: no secrets at {keys}")
    token = values.get("DISCORD_BOT_TOKEN", "")
    user_id = values.get("DISCORD_USER_ID", "")
    if not token or not user_id:
        raise BotsFailed(f"discord: DISCORD_BOT_TOKEN or DISCORD_USER_ID missing in {keys}")
    return token, user_id


def load_routes(path=None):
    """({"channels": {cid: {"bots": [...], "kind": ...}}, "bots": {...}}).

    Accepts the old bare-list channel shape as kind bot.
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
        if not isinstance(channel, str) or not channel.strip().isdigit():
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


def load_webhooks(path=None):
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
        if isinstance(name, str) and name.strip() and isinstance(url, str) and url.strip():
            clean[name.strip()] = url.strip()
    return clean


def save_webhooks(data, path=None):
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
    return sorted(found, key=int)


def field_error(node):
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


def api_request(method, path, token, payload=None, timeout=30):
    """One Discord call over stdlib urllib. Returns the decoded JSON."""
    url = API + path
    data = None
    headers = {"Authorization": f"Bot {token}", "User-Agent": "pi-agent-bots/1"}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read()
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read().decode("utf-8", "replace")
        except Exception:
            raw = ""
        try:
            parsed = json.loads(raw) if raw else {}
        except ValueError:
            parsed = {}
        if isinstance(parsed, dict):
            message = one_line(str(parsed.get("message") or ""))
            detail = " ".join(filter(None, [message, field_error(parsed.get("errors"))]))
        else:
            detail = one_line(raw)
        raise BotsFailed(f"discord: HTTP {exc.code} {detail.strip()}"[:300])
    except OSError as exc:
        raise BotsFailed(f"discord: {one_line(exc)}"[:300])
    if not body:
        return {}
    try:
        decoded = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise BotsFailed("discord: the answer was malformed")
    return decoded if isinstance(decoded, dict) else {"items": decoded}


def list_guild_channels(token, guild):
    answer = api_request("GET", f"/guilds/{guild}/channels", token)
    if isinstance(answer, dict) and isinstance(answer.get("items"), list):
        return answer["items"]
    if isinstance(answer, list):
        return answer
    return []


def ensure_category(token, guild, name):
    try:
        channels = list_guild_channels(token, guild)
    except BotsFailed:
        raise
    except Exception as exc:
        raise BotsFailed(f"discord: {one_line(exc)}"[:300])
    for item in channels:
        if isinstance(item, dict) and item.get("type") == 4 and item.get("name") == name:
            if str(item.get("id") or "").isdigit():
                return str(item["id"])
    created = api_request("POST", f"/guilds/{guild}/channels", token,
                          {"name": name, "type": 4})
    cid = str(created.get("id") or "")
    if not cid.isdigit():
        raise BotsFailed("discord: the category answer was malformed")
    return cid


def create_text_channel(token, guild, slug, parent_id):
    created = api_request("POST", f"/guilds/{guild}/channels", token,
                          {"name": slug, "type": 0, "parent_id": parent_id})
    cid = str(created.get("id") or "")
    if not cid.isdigit():
        raise BotsFailed("discord: the channel answer was malformed")
    return created


def delete_channel(token, cid):
    try:
        api_request("DELETE", f"/channels/{cid}", token)
    except BotsFailed as exc:
        if "HTTP 404" in str(exc):
            return
        raise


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


def avatar_data_uri(path):
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError as exc:
        raise BotsFailed(f"bots: cannot read avatar {path}: {one_line(exc)}"[:300])
    if len(data) > AVATAR_MAX_BYTES:
        raise BotsFailed("bots: avatar is larger than 7 MB")
    if not valid_png(data):
        raise BotsFailed("bots: avatar is not a decodable PNG")
    return "data:image/png;base64," + base64.b64encode(data).decode("ascii")


def create_webhook(token, cid, display_name, avatar_uri=None):
    payload = {"name": display_name}
    if avatar_uri:
        payload["avatar"] = avatar_uri
    answer = api_request("POST", f"/channels/{cid}/webhooks", token, payload)
    url = answer.get("url") if isinstance(answer, dict) else ""
    if not url and isinstance(answer, dict) and answer.get("id") and answer.get("token"):
        url = f"https://discord.com/api/webhooks/{answer['id']}/{answer['token']}"
    if not url:
        raise BotsFailed("discord: the webhook answer was malformed")
    return answer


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
    groups = sorted(
        (cid for cid, entry in routes["channels"].items() if entry.get("kind") == "group"),
        key=int,
    )
    for cid in groups:
        members = channel_bots(routes, cid)
        print(f"group {cid} bots={','.join(members) if members else '-'}")
    return 0


def command_create(args):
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
    avatar_uri = None
    if getattr(args, "avatar", None):
        try:
            avatar_uri = avatar_data_uri(args.avatar)
        except BotsFailed as exc:
            return fail(str(exc))
    routes = load_routes()
    if name in routes["bots"]:
        return fail(f"bots: bot {name!r} already exists")
    try:
        guild = guild_id()
    except BotsFailed as exc:
        return fail(str(exc))
    try:
        token, _ = read_keys()
    except BotsFailed as exc:
        return fail(str(exc))
    try:
        parent = ensure_category(token, guild, BOTS_CATEGORY)
        created = create_text_channel(token, guild, slug, parent)
        cid = str(created["id"])
        hook = create_webhook(token, cid, name, avatar_uri)
        url = hook.get("url") or (
            f"https://discord.com/api/webhooks/{hook['id']}/{hook['token']}"
            if hook.get("id") and hook.get("token") else ""
        )
        if not url:
            raise BotsFailed("discord: the webhook answer was malformed")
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
    hooks = load_webhooks()
    hooks[name] = url
    save_webhooks(hooks)
    seed_bot_file(name)
    print(cid)
    return 0


def command_retire(args):
    name = (args.name or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    routes = load_routes()
    if name not in routes["bots"]:
        return fail(f"bots: unknown bot {name!r}")
    try:
        token, _ = read_keys()
    except BotsFailed as exc:
        return fail(str(exc))
    owned = [
        cid for cid, entry in routes["channels"].items()
        if entry.get("kind") == "bot" and name in entry.get("bots", [])
    ]
    try:
        for cid in owned:
            delete_channel(token, cid)
    except BotsFailed as exc:
        return fail(str(exc))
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
    hooks = load_webhooks()
    hooks.pop(name, None)
    save_webhooks(hooks)
    return 0


def command_group(args):
    target = (args.target or "").strip()
    value = (args.value or "").strip() if args.value else ""
    if target in ("create", "retire"):
        if args.add is not None or args.remove is not None:
            return fail("bots: group create and retire take no --add or --remove")
        if not value:
            return fail(f"bots: group {target} needs a value")
        if target == "create":
            return group_create(value)
        return group_retire(value)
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
        members.append(name)
        entry["bots"] = members
        save_routes(routes)
        return 0
    if name in members:
        members = [m for m in members if m != name]
        if entry.get("kind") == "group":
            entry["bots"] = members
        elif members:
            entry["bots"] = members
        else:
            del routes["channels"][cid]
        save_routes(routes)
    return 0


def group_create(name):
    name = (name or "").strip()
    if not valid_name(name):
        return fail("bots: bot needs a name")
    slug = slugify(name)
    if not slug:
        return fail("bots: channel name is empty")
    try:
        guild = guild_id()
    except BotsFailed as exc:
        return fail(str(exc))
    try:
        token, _ = read_keys()
    except BotsFailed as exc:
        return fail(str(exc))
    try:
        parent = ensure_category(token, guild, GROUPS_CATEGORY)
        created = create_text_channel(token, guild, slug, parent)
        cid = str(created["id"])
    except BotsFailed as exc:
        return fail(str(exc))
    routes = load_routes()
    routes["channels"][cid] = {"bots": [], "kind": "group"}
    save_routes(routes)
    print(cid)
    return 0


def group_retire(cid):
    cid = (cid or "").strip()
    if not valid_channel(cid):
        return fail("bots: channel must be a channel id")
    routes = load_routes()
    if cid not in routes["channels"]:
        return fail(f"bots: unknown channel {cid!r}")
    if routes["channels"][cid].get("kind") != "group":
        return fail(f"bots: channel {cid!r} is not a group channel")
    try:
        token, _ = read_keys()
    except BotsFailed as exc:
        return fail(str(exc))
    try:
        delete_channel(token, cid)
    except BotsFailed as exc:
        return fail(str(exc))
    routes = load_routes()
    routes["channels"].pop(cid, None)
    save_routes(routes)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog="bots", description="Provision bots and group channels.")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list", help="print bots plus group channels from routes.json")

    create = sub.add_parser("create", help="provision a bot channel plus webhook")
    create.add_argument("name", help="the bot name")
    create.add_argument("--avatar", help="a PNG file for the webhook avatar")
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
        return command_list(args)
    if args.command == "create":
        return command_create(args)
    if args.command == "retire":
        return command_retire(args)
    return command_group(args)


if __name__ == "__main__":
    raise SystemExit(main())
