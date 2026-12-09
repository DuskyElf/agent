"""Backend interface. bots.py and bot-cli.py import this module and call only
these functions, never the transport underneath. A future backend speaks
the same names with its own channels.

    channel = create_group(name)
    channel = create_channel(name, avatar=None)
    delete_group(channel)
    delete_channel(channel, name)
    rename_channel(channel, name) -> old name
    rename_channel_bot(channel, old, new)
    group_add_bot(group, name, avatar=None)
    group_remove_bot(group, name)
    avatar_b64 = bot_avatar(channel, name)
    answer = channel_send(handle, text, reply_to=None, file_paths=None)
    answer = channel_read(handle, limit=10, before=None)
    text, url = channel_reply_context(handle, reply_to)
    handle = handle_for(channel_id, webhook_name)
    channels = channel_list()
    register_channel(channel, command)
    unregister_channel(channel)
    register_mention(name, command)
    unregister_mention(name)
    answer = list_registrations()

Channels travel as ids and bot names; only the send path needs a handle,
and `handle_for` builds one. A handle is the channel id in base36, a dot,
then the webhook name; the name may contain dots, so split at the first
one. Handles written before that format are base64 JSON and still decode.
Parsing stays in this module, and an unknown handle fails in one line.

`channel_list` is the routes channel map the service routes with, each
entry carrying the readable `name` a human uses, its `kind` and its bots.
Service errors raise RuntimeError, a dead service raises ServiceDown. No
function here prints.

Talk to a channel through the bot service.

    discord send --channel CID [MSG] [--reply-to ID] [--file PATH ...]
    discord read --channel CID [--limit N=10{1..}] [--before ID]

`send` posts one message to the channel, as a reply when --reply-to names a
Discord message id. Each --file PATH is uploaded with that one message,
up to MAX_SEND_FILES of them. `read` prints recent channel messages with ids,
authors, times and reply refs, and local paths for image attachments.

This command is a thin standard-library client. `discord-bot-service`
holds the gateway connection and the Discord endpoint, and answers over a
unix socket in the state dir: one JSON request per line, one JSON
response per line. File paths travel absolute, the service reads them.

The socket is $DISCORD_STATE/ipc.sock, or ~/.pi/agent/.tmp/discord/ipc.sock
when DISCORD_STATE is unset, the same state dir the service uses. When
nothing answers there this command fails in about two seconds and names
the unit that starts the service.
"""

import argparse
import base64
import json
import os
import socket
import sys

MAX_SEND_CHARS = 2000
MAX_SEND_FILES = 10
CONNECT_TIMEOUT = 2
REPLY_TIMEOUT = 120
SERVICE_DOWN = ("discord: service is down, start it with "
                "`systemctl --user start discord-heartbeat-bridge`")


class ServiceDown(Exception):
    pass


class ReplyUnsupported(RuntimeError):
    """The send was refused because this channel posts through a webhook."""
    pass


def state_dir():
    return os.path.expanduser(os.environ.get("DISCORD_STATE") or "~/.pi/agent/.tmp/discord")


def ipc_path():
    return os.path.join(state_dir(), "ipc.sock")


def one_line(text):
    return " ".join(str(text).split())


def send_problem(text, paths, channel=None, bot=None):
    """The one-line refusal for this send, or "" when it may go.

    The service runs the same checks again; this one keeps the error fast
    and identical whether or not the service is up.
    """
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


def reply_problem(reply_to):
    """The one-line refusal for a reply id, or "" when it is usable."""
    if reply_to is None:
        return ""
    if (not isinstance(reply_to, str) or not reply_to.strip().isdigit()
            or int(reply_to.strip()) < 1):
        return "discord: reply_to must be a message id"
    return ""


def limit_of(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a whole number")
    if number < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return number


def exchange(request):
    """The service's answer to one request, or raise ServiceDown."""
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(CONNECT_TIMEOUT)
    try:
        try:
            sock.connect(ipc_path())
        except OSError:
            raise ServiceDown(SERVICE_DOWN)
        sock.settimeout(REPLY_TIMEOUT)
        try:
            sock.sendall(json.dumps(request).encode("utf-8") + b"\n")
            reply = b""
            while not reply.endswith(b"\n"):
                chunk = sock.recv(65536)
                if not chunk:
                    break
                reply += chunk
        except OSError as exc:
            raise ServiceDown(f"discord: the service stopped: {one_line(exc)}"[:300])
    finally:
        sock.close()
    try:
        answer = json.loads(reply)
    except ValueError:
        raise ServiceDown("discord: the service answered with something that is not JSON")
    if not isinstance(answer, dict):
        raise ServiceDown("discord: the service answered with something that is not JSON")
    return answer


def refused(answer, what):
    """The service's error line, or a fallback when it sent none."""
    return answer.get("error") or f"discord: the service refused the {what}"


def _send_request(text, reply_to, files, channel=None, bot=None):
    """One send request through the service, returning its answer dict."""
    cid = _need_channel_id(channel)
    request = {"op": "send", "text": text, "reply_to": reply_to,
               "files": list(files), "channel": cid}
    if bot is not None:
        request["bot"] = bot
    return exchange(request)


def _read_request(limit, before, channel=None):
    """One read request through the service, returning its answer dict."""
    cid = _need_channel_id(channel)
    request = {"op": "read", "limit": limit, "before": before,
               "channel": cid}
    return exchange(request)


def _provision(request):
    """One provision request, returning the answer or raising its error."""
    answer = exchange(request)
    if not answer.get("ok"):
        raise RuntimeError(refused(answer, request.get("op") or "request"))
    return answer


_BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz"


def _base36(number):
    if number <= 0:
        raise ValueError("base36 needs a positive number")
    digits = []
    while number:
        number, remainder = divmod(number, 36)
        digits.append(_BASE36[remainder])
    return "".join(reversed(digits))


def _from_base36(text):
    value = 0
    if not text:
        raise ValueError("empty base36")
    for char in text.lower():
        index = _BASE36.find(char)
        if index < 0:
            raise ValueError(f"bad base36 {text!r}")
        value = value * 36 + index
    return value


def _bad_handle(handle):
    raise RuntimeError(f"discord: bad handle {handle!r}"[:300])


def _webhook_name(name):
    webhook = str(name).strip() if name is not None else ""
    if not webhook or any(part.isspace() for part in webhook):
        raise RuntimeError(f"discord: bad webhook name {name!r}"[:300])
    return webhook


def _encode_handle(channel_id, name):
    cid = str(channel_id).strip()
    if not cid.isdigit() or int(cid) <= 0:
        raise RuntimeError(f"discord: bad channel id {channel_id!r}"[:300])
    return f"{_base36(int(cid))}.{_webhook_name(name)}"


def _split_handle(handle):
    """(channel_id, name_or_None) for a short handle, old handle, or channel id."""
    if not isinstance(handle, str) or not handle.strip():
        _bad_handle(handle)
    text = handle.strip()
    if any(part.isspace() for part in text):
        _bad_handle(handle)
    if text.isdigit():
        return text, None
    if "." in text:
        prefix, _, name = text.partition(".")
        try:
            cid = _from_base36(prefix)
        except ValueError:
            cid = 0
        if cid <= 0 or not name:
            _bad_handle(handle)
        return str(cid), name
    if ":" not in text and "/" not in text:
        # Handles written before the short format: base64 JSON [cid, name].
        pad = "=" * (-len(text) % 4)
        try:
            cid, name = json.loads(base64.urlsafe_b64decode(text + pad))
            if isinstance(cid, str) and isinstance(name, str):
                if cid.strip().isdigit() and name.strip():
                    return cid.strip(), name.strip()
        except Exception:
            pass
    _bad_handle(handle)


def _avatar_b64(avatar):
    if avatar is None:
        return None
    if not isinstance(avatar, (bytes, bytearray)):
        raise RuntimeError("discord: avatar is not bytes")
    return base64.b64encode(bytes(avatar)).decode("ascii")


def create_channel(name, avatar=None):
    """Provision a bot channel plus its webhook, returning the channel id."""
    avatar_b64 = _avatar_b64(avatar)
    stripped = _webhook_name(name)
    made = _provision({"op": "provision.create_channel",
                       "name": name, "kind": "bot"})
    cid = made.get("id")
    if not isinstance(cid, str) or not cid.strip().isdigit():
        raise RuntimeError("discord: the channel answer was malformed")
    cid = cid.strip()
    _provision({"op": "provision.ensure_webhook", "channel": cid,
                "name": stripped, "avatar_b64": avatar_b64})
    return cid


def create_group(name):
    """Provision a group channel, returning its channel id."""
    made = _provision({"op": "provision.create_channel",
                       "name": name, "kind": "group"})
    cid = made.get("id")
    if not isinstance(cid, str) or not cid.strip().isdigit():
        raise RuntimeError("discord: the channel answer was malformed")
    return cid.strip()


def delete_channel(channel, name):
    """Delete a bot channel and its webhook, quiet about what is already gone."""
    cid = _need_channel_id(channel)
    _provision({"op": "provision.delete_webhook", "channel": cid,
                "name": _webhook_name(name)})
    _provision({"op": "provision.delete_channel", "id": cid})
    return None


def delete_group(group):
    """Delete a group channel, tolerating what is already gone."""
    group = _need_channel_id(group)
    _provision({"op": "provision.delete_channel", "id": group})
    return None


def group_add_bot(group, name, avatar=None):
    """Ensure one group webhook, at the bot's own avatar when given."""
    group = _need_channel_id(group)
    avatar_b64 = _avatar_b64(avatar)
    stripped = _webhook_name(name)
    _provision({"op": "provision.ensure_webhook", "channel": group,
                "name": stripped, "avatar_b64": avatar_b64})
    return None


def bot_avatar(channel, name):
    """The base64 avatar an existing webhook has, or None."""
    cid = _need_channel_id(channel)
    stripped = _webhook_name(name)
    answer = _provision({"op": "provision.webhook_avatar", "channel": cid,
                         "name": stripped})
    avatar_b64 = answer.get("avatar_b64")
    if not isinstance(avatar_b64, str) or not avatar_b64.strip():
        return None
    return avatar_b64.strip()


def group_remove_bot(group, name):
    """Remove one bot's webhook from a group, tolerating what is already gone."""
    group = _need_channel_id(group)
    _provision({"op": "provision.delete_webhook",
                "channel": group, "name": _webhook_name(name)})
    return None


def rename_channel(channel, name):
    """Rename a channel, returning its previous name."""
    cid = _need_channel_id(channel)
    wanted = str(name).strip() if isinstance(name, str) else ""
    if not wanted:
        raise RuntimeError("discord: channel name is empty")
    answer = _provision({"op": "provision.rename_channel",
                         "channel": cid, "name": wanted})
    old_name = answer.get("old_name")
    if not isinstance(old_name, str):
        raise RuntimeError("discord: the channel answer was malformed")
    return old_name


def rename_channel_bot(channel, old, new):
    """Rename one bot's entry in a channel, moving its stored URL with it."""
    cid = _need_channel_id(channel)
    answer = _provision({"op": "provision.rename_webhook", "channel": cid,
                         "old_name": _webhook_name(old), "new_name": _webhook_name(new)})
    return None


def _need_channel_id(channel):
    """Stripped channel id, or raise the service's one-line refusal."""
    if not isinstance(channel, str) or not channel.strip():
        raise RuntimeError("discord: channel needs an id")
    cid = channel.strip()
    if not cid.isdigit():
        raise RuntimeError("discord: channel must be a channel id")
    return cid


def _need_registry_command(command):
    """The untouched command, or raise the service's one-line refusal."""
    if not isinstance(command, str) or not command.strip():
        raise RuntimeError("discord: command needs a command")
    return command


def _need_registry_name(name):
    """Stripped mention name, one leading @ removed, or raise the service's one-line refusal."""
    if not isinstance(name, str) or not name.strip():
        raise RuntimeError("discord: name needs a name")
    cleaned = name.strip()
    if cleaned.startswith("@"):
        cleaned = cleaned[1:].strip()
    if not cleaned:
        raise RuntimeError("discord: name needs a name")
    return cleaned


def register_channel(channel, command):
    """Run channel messages with command, returning None."""
    cid = _need_channel_id(channel)
    _need_registry_command(command)
    _provision({"op": "registry.register_channel",
                "channel": cid, "command": command})
    return None


def unregister_channel(channel):
    """Stop running channel messages, returning None."""
    cid = _need_channel_id(channel)
    _provision({"op": "registry.unregister_channel", "channel": cid})
    return None


def register_mention(name, command):
    """Run @name mentions with command, returning None."""
    clean = _need_registry_name(name)
    _need_registry_command(command)
    _provision({"op": "registry.register_mention",
                "name": clean, "command": command})
    return None


def unregister_mention(name):
    """Stop running @name mentions, returning None."""
    clean = _need_registry_name(name)
    _provision({"op": "registry.unregister_mention", "name": clean})
    return None


def list_registrations():
    """The service's {ok, channels, mentions} answer."""
    answer = exchange({"op": "registry.list"})
    if not answer.get("ok"):
        raise RuntimeError(refused(answer, "registrations"))
    if not isinstance(answer.get("channels"), dict) or not isinstance(
            answer.get("mentions"), dict):
        raise RuntimeError("discord: the registrations answer was malformed")
    return answer


def handle_for(channel, bot):
    """The handle for a channel id and the webhook name to post as."""
    return _encode_handle(channel, bot)


def channel_list():
    """{channel id: {"name", "kind", "bots"}} from the service routes."""
    answer = exchange({"op": "routes.channels"})
    if not answer.get("ok"):
        raise RuntimeError(refused(answer, "channels"))
    channels = answer.get("channels")
    if not isinstance(channels, dict):
        raise RuntimeError("discord: the channels answer was malformed")
    return channels


def channel_send(handle, text, reply_to=None, file_paths=None):
    """Post one message through a handle, returning the service answer."""
    if not isinstance(handle, str) or not handle.strip():
        raise RuntimeError("discord: channel needs an id")
    cid, name = _split_handle(handle)
    files = [os.path.abspath(path) for path in (file_paths or [])]
    answer = _send_request(text, reply_to, files, cid, name)
    if not answer.get("ok"):
        if answer.get("code") == "reply_unsupported":
            raise ReplyUnsupported(refused(answer, "send"))
        raise RuntimeError(refused(answer, "send"))
    return answer


def channel_reply_context(handle, reply_to):
    """(text, url) for one reply id: quoted content and its jump link."""
    if not isinstance(handle, str) or not handle.strip():
        raise RuntimeError("discord: channel needs an id")
    problem = reply_problem(reply_to)
    if problem:
        raise RuntimeError(problem)
    cid, _ = _split_handle(handle)
    answer = exchange({"op": "reply.context", "channel": cid,
                       "reply_to": reply_to.strip()})
    if not answer.get("ok"):
        raise RuntimeError(refused(answer, "reply context"))
    text = answer.get("text")
    url = answer.get("url")
    if not isinstance(text, str) or not isinstance(url, str):
        raise RuntimeError("discord: the reply context answer was malformed")
    return text, url.strip()


def channel_read(handle, limit=10, before=None):
    """Read recent messages through a handle, returning the service answer."""
    if not isinstance(handle, str) or not handle.strip():
        raise RuntimeError("discord: channel needs an id")
    cid, _ = _split_handle(handle)
    answer = _read_request(limit, before, cid)
    if not answer.get("ok"):
        raise RuntimeError(refused(answer, "read"))
    return answer


def command_register_channel(args):
    command = " ".join(getattr(args, "cmd", None) or [])
    try:
        register_channel(args.channel, command)
    except ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except RuntimeError as exc:
        print(one_line(str(exc))[:300], file=sys.stderr)
        return 1
    return 0


def command_unregister_channel(args):
    try:
        unregister_channel(args.channel)
    except ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except RuntimeError as exc:
        print(one_line(str(exc))[:300], file=sys.stderr)
        return 1
    return 0


def command_register_mention(args):
    command = " ".join(getattr(args, "cmd", None) or [])
    try:
        register_mention(args.name, command)
    except ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except RuntimeError as exc:
        print(one_line(str(exc))[:300], file=sys.stderr)
        return 1
    return 0


def command_unregister_mention(args):
    try:
        unregister_mention(args.name)
    except ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except RuntimeError as exc:
        print(one_line(str(exc))[:300], file=sys.stderr)
        return 1
    return 0


def command_registrations(_args):
    try:
        answer = list_registrations()
    except ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except RuntimeError as exc:
        print(one_line(str(exc))[:300], file=sys.stderr)
        return 1
    channels = answer.get("channels") or {}
    mentions = answer.get("mentions") or {}

    def channel_key(cid):
        if isinstance(cid, str) and cid.isdigit():
            return (0, int(cid))
        return (1, str(cid))
    for cid in sorted(channels, key=channel_key):
        print(f"channel {cid} {channels[cid]}")
    for name in sorted(mentions):
        print(f"mention {name} {mentions[name]}")
    return 0


def command_send(args):
    text = args.msg
    paths = args.file or []
    channel = getattr(args, "channel", None)
    bot = getattr(args, "as_bot", None)
    if channel is None and bot is None:
        print("discord: channel needs an id", file=sys.stderr)
        return 1
    problem = send_problem(text, paths, channel, bot)
    if problem:
        print(problem, file=sys.stderr)
        return 1
    for path in paths:
        try:
            with open(path, "rb"):
                pass
        except OSError as exc:
            print(f"discord: cannot read {path}: {one_line(exc)}"[:300], file=sys.stderr)
            return 1
    files = [os.path.abspath(path) for path in paths]
    try:
        answer = _send_request(text, args.reply_to or None, files, channel, bot)
    except ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except RuntimeError as exc:
        print(one_line(str(exc))[:300], file=sys.stderr)
        return 1
    if not answer.get("ok"):
        print(refused(answer, "send"), file=sys.stderr)
        return 1
    print(answer.get("id") or "")
    return 0


def command_read(args):
    channel = getattr(args, "channel", None)
    if not isinstance(channel, str) or not channel.strip():
        print("discord: channel needs an id", file=sys.stderr)
        return 1
    if not channel.strip().isdigit():
        print("discord: channel must be a channel id", file=sys.stderr)
        return 1
    try:
        answer = _read_request(args.limit, args.before or None, channel)
    except ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except RuntimeError as exc:
        print(one_line(str(exc))[:300], file=sys.stderr)
        return 1
    if not answer.get("ok"):
        print(refused(answer, "read"), file=sys.stderr)
        return 1
    for warning in answer.get("warnings") or []:
        print(warning, file=sys.stderr)
    for line in answer.get("lines") or []:
        print(line)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog="discord", description="Send to and read a channel.")
    sub = parser.add_subparsers(dest="command", required=True)

    send = sub.add_parser("send", help="post a message to the channel")
    send.add_argument("msg", nargs="?", default="", help="the message text, may be left out when --file is given")
    send.add_argument("--reply-to",
                      help="a Discord message id to reply to, quoted with a jump link on webhook channels")
    send.add_argument("--channel", help="a channel id to post to")
    send.add_argument("--as", dest="as_bot", help="the bot name to post as with --channel")
    send.add_argument("--file", action="append", metavar="PATH",
                      help=f"a file to upload with the message, repeatable, {MAX_SEND_FILES} at most")

    read = sub.add_parser("read", help="print recent channel messages")
    read.add_argument("--limit", type=limit_of, default=10, help="messages wanted, 1 or more (default 10)")
    read.add_argument("--before", help="a Discord message id to read before")
    read.add_argument("--channel", help="a channel id to read")

    reg_channel = sub.add_parser("register-channel", help="run one channel with a bash command")
    reg_channel.add_argument("channel", help="a channel id to run")
    reg_channel.add_argument("cmd", nargs="+", metavar="COMMAND", help="the bash command for channel messages")

    unreg_channel = sub.add_parser("unregister-channel", help="stop running one channel")
    unreg_channel.add_argument("channel", help="a channel id to stop running")

    reg_mention = sub.add_parser("register-mention", help="run one @name with a bash command")
    reg_mention.add_argument("name", help="the mention name to run")
    reg_mention.add_argument("cmd", nargs="+", metavar="COMMAND", help="the bash command for @name mentions")

    unreg_mention = sub.add_parser("unregister-mention", help="stop running one @name")
    unreg_mention.add_argument("name", help="the mention name to stop running")

    sub.add_parser("registrations", help="print channel then mention commands")

    args = parser.parse_args(argv)
    if args.command == "send":
        return command_send(args)
    if args.command == "read":
        return command_read(args)
    if args.command == "register-channel":
        return command_register_channel(args)
    if args.command == "unregister-channel":
        return command_unregister_channel(args)
    if args.command == "register-mention":
        return command_register_mention(args)
    if args.command == "unregister-mention":
        return command_unregister_mention(args)
    return command_registrations(args)


if __name__ == "__main__":
    sys.exit(main())
