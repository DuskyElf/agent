"""Bridge the user's Discord DM and the heartbeat thread.

    discord send MSG [--reply-to ID]   post MSG to the DM, as a reply
    discord read [--limit N=10{1..}] [--before ID]
    discord watch [--poll S=15]

`send` posts one message to the DM, as a reply when --reply-to names a
Discord message id. `read` prints recent DM messages with ids, authors,
times and reply refs, for agent context. `watch` polls the DM and
forwards each new message authored by the user into the heartbeat thread
with `agents send`, so the heartbeat answers back through `discord send`.
The bot's own messages are ignored. This command never posts T3 text to
Discord.

The bot talks to one user in a DM. Secrets live in
~/.pi/user/discord/keys.env, read on every run:

    DISCORD_BOT_TOKEN=...
    DISCORD_USER_ID=...

Set DISCORD_KEYS to read another file. A missing file, or a missing or empty
value, fails with one line naming the file. Watch instead logs that line and
retries on the next poll, so the service waits for the user to add secrets.

The DM channel is opened with POST users/@me/channels and cached in the
state dir, so one send or read costs one DM open at most. `watch` resolves
the heartbeat thread on every send by exact title match (`heartbeat`) in
the homelab agent project, never a similar name. It records a message only
after T3 accepts the send; a refused send is spooled to a retry file and
retried with backoff, dropped with one log line after 48 tries. The first
successful read only records the newest id, so old DM history is never
injected into the thread. One watch runs at a time per state dir: a second
one exits naming the lock. State lives in ~/.pi/agent/.tmp/discord, or
DISCORD_STATE elsewhere. There is no gateway library, polling only.
"""

import argparse
import fcntl
import json
import os
import subprocess
import sys
import time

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
MAX_ATTEMPTS = 48
FETCH_PAGE = 50
FETCH_PAGES = 6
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


def discord_error(response):
    try:
        body = response.json()
    except ValueError:
        detail = one_line(response.text)
    else:
        detail = body.get("message") if isinstance(body, dict) else None
        detail = detail or one_line(str(body))
    return f"discord: HTTP {response.status_code} {detail}"[:300]


def command_send(args):
    token, user_id = read_keys()
    text = args.msg
    if not text.strip():
        print("discord: send needs a message", file=sys.stderr)
        return 1
    if len(text.encode("utf-16-le")) // 2 > MAX_SEND_CHARS:
        print(f"discord: message is {len(text)} characters, Discord takes {MAX_SEND_CHARS}", file=sys.stderr)
        return 1
    try:
        channel = open_dm_channel(token, user_id)
    except DiscordFailed as exc:
        print(str(exc), file=sys.stderr)
        return 1
    payload = {"content": text}
    if args.reply_to:
        payload["message_reference"] = {"message_id": args.reply_to}
    with client(token) as http:
        try:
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


def format_message(item):
    author = item.get("author") or {}
    name = author.get("global_name") or author.get("username") or "?"
    reply = ((item.get("message_reference") or {}).get("message_id")
             or (item.get("referenced_message") or {}).get("id") or "none")
    text = one_line(item.get("content") or "")
    return f"[{item.get('id')}] {name} {item.get('timestamp')} (reply to {reply}): {text}"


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
    for item in items:
        print(format_message(item))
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


def fetch_new(token, channel, last_id):
    """Messages after last_id, oldest first, across a few pages.

    One page holds 50; a stall can leave more than that waiting, so follow the
    `after` cursor until a short page, at most FETCH_PAGES pages.
    """
    items = []
    after = last_id
    for _ in range(FETCH_PAGES):
        try:
            page = fetch_messages(token, channel, FETCH_PAGE, after=after)
        except DiscordFailed:
            if items:
                break
            raise
        if not page:
            break
        items += page
        if len(page) < FETCH_PAGE:
            break
        after = page[-1].get("id")
    return items


def command_watch(args):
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
    pending = load_retry(retry_path)
    saved_channel, last_id = load_baseline(last_path)
    secrets_logged = False
    dm_logged = False

    def drain():
        """Retry spooled sends. Needs no Discord secrets, only T3."""
        nonlocal pending
        now = time.time()
        due = [item for item in pending if item.get("next_try", 0) <= now]
        pending = [item for item in pending if item.get("next_try", 0) > now]
        for item in due:
            try:
                deliver(item["id"], item.get("replied_to", "none"), item.get("text", ""))
            except DiscordFailed as exc:
                print(f"{log_prefix}: {exc}", file=sys.stderr)
                item["attempts"] = item.get("attempts", 0) + 1
                if item["attempts"] >= MAX_ATTEMPTS:
                    print(f"{log_prefix}: drops {item['id']} after {MAX_ATTEMPTS} tries",
                          file=sys.stderr)
                else:
                    item["next_try"] = time.time() + backoff(item["attempts"])
                    pending.append(item)
            else:
                print(f"{log_prefix}: retried {item['id']}", file=sys.stderr)
        if pending:
            save_retry(retry_path, pending)
        elif os.path.exists(retry_path):
            try:
                os.remove(retry_path)
            except OSError:
                pass

    while True:
        drain()

        try:
            token, user_id = read_keys()
        except DiscordFailed as exc:
            if not secrets_logged:
                print(str(exc), file=sys.stderr)
                print("discord: watch waits for secrets, retrying", file=sys.stderr)
                secrets_logged = True
            time.sleep(args.poll)
            continue
        secrets_logged = False
        try:
            channel = open_dm_channel(token, user_id)
        except DiscordFailed as exc:
            if not dm_logged:
                print(f"{log_prefix}: {exc}", file=sys.stderr)
                print("discord: watch waits for the DM, retrying", file=sys.stderr)
                dm_logged = True
            time.sleep(args.poll)
            continue
        dm_logged = False
        if channel != saved_channel:
            saved_channel, last_id = channel, None

        try:
            if last_id is None:
                items = fetch_messages(token, channel, 10)
            elif last_id == "*":
                items = fetch_messages(token, channel, 100)
            else:
                items = fetch_new(token, channel, last_id)
        except DiscordFailed as exc:
            print(f"{log_prefix}: {exc}", file=sys.stderr)
            time.sleep(args.poll)
            continue

        if last_id is None:
            # Baseline: record the newest id without delivering, so history
            # already in the DM never reaches the thread. An empty
            # DM records "*", so the next read delivers what arrived.
            save_baseline(last_path, channel, items[-1]["id"] if items else "*")
            last_id = load_baseline(last_path)[1]
            time.sleep(args.poll)
            continue

        for item in items:
            msg_id = item.get("id")
            if not msg_id:
                continue
            author = item.get("author") or {}
            text = ""
            if str(author.get("id") or "") == user_id:
                text = (item.get("content") or "").strip()
                if not text:
                    names = [att.get("filename") or "file"
                             for att in (item.get("attachments") or [])
                             if isinstance(att, dict)]
                    if names:
                        text = "[attachments: %s]" % ", ".join(names[:5])
            if not text:
                last_id = msg_id
                save_baseline(last_path, channel, last_id)
                continue
            ref = item.get("message_reference") or {}
            replied_to = ref.get("message_id") or "none"
            try:
                deliver(msg_id, replied_to, text)
            except DiscordFailed as exc:
                print(f"{log_prefix}: {exc}", file=sys.stderr)
                pending.append({"id": msg_id, "replied_to": replied_to,
                                "text": text, "attempts": 0,
                                "next_try": time.time() + backoff(0)})
                save_retry(retry_path, pending)
            last_id = msg_id
            save_baseline(last_path, channel, last_id)

        time.sleep(args.poll)


def limit_of(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a whole number")
    if number < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return number


def poll_of(value):
    try:
        number = float(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a number of seconds")
    if number <= 0:
        raise argparse.ArgumentTypeError("must be above zero")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(prog="discord", description="Bridge the user's Discord DM and the heartbeat thread.")
    sub = parser.add_subparsers(dest="command", required=True)

    send = sub.add_parser("send", help="post a message to the DM")
    send.add_argument("msg", help="the message text")
    send.add_argument("--reply-to", help="a Discord message id to reply to")

    read = sub.add_parser("read", help="print recent DM messages")
    read.add_argument("--limit", type=limit_of, default=10, help="messages wanted, 1 or more (default 10)")
    read.add_argument("--before", help="a Discord message id to read before")

    watch = sub.add_parser("watch", help="forward new DM messages to the heartbeat thread")
    watch.add_argument("--poll", type=poll_of, default=15, help="seconds between polls (default 15)")
    args = parser.parse_args(argv)

    try:
        if args.command == "send":
            return command_send(args)
        if args.command == "read":
            return command_read(args)
        return command_watch(args)
    except DiscordFailed as exc:
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
