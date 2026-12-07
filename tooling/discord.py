"""Talk to the user's Discord DM through the bot service.

    discord send [MSG] [--reply-to ID] [--file PATH ...]
    discord read [--limit N=10{1..}] [--before ID]

`send` posts one message to the DM, as a reply when --reply-to names a
Discord message id. Each --file PATH is uploaded with that one message,
up to MAX_SEND_FILES of them. `read` prints recent DM messages with ids,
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


def command_send(args):
    text = args.msg
    paths = args.file or []
    channel = getattr(args, "channel", None)
    bot = getattr(args, "as_bot", None)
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
    request = {"op": "send", "text": text, "reply_to": args.reply_to or None,
               "files": [os.path.abspath(path) for path in paths]}
    if channel is not None:
        request["channel"] = channel
    if bot is not None:
        request["bot"] = bot
    try:
        answer = exchange(request)
    except ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    if not answer.get("ok"):
        print(refused(answer, "send"), file=sys.stderr)
        return 1
    print(answer.get("id") or "")
    return 0


def command_read(args):
    channel = getattr(args, "channel", None)
    request = {"op": "read", "limit": args.limit, "before": args.before or None}
    if channel is not None:
        request["channel"] = channel
    try:
        answer = exchange(request)
    except ServiceDown as exc:
        print(str(exc), file=sys.stderr)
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
    parser = argparse.ArgumentParser(prog="discord", description="Send to and read the user's Discord DM.")
    sub = parser.add_subparsers(dest="command", required=True)

    send = sub.add_parser("send", help="post a message to the DM")
    send.add_argument("msg", nargs="?", default="", help="the message text, may be left out when --file is given")
    send.add_argument("--reply-to", help="a Discord message id to reply to")
    send.add_argument("--channel", help="a channel id to post to instead of the DM")
    send.add_argument("--as", dest="as_bot", help="the bot name to post as with --channel")
    send.add_argument("--file", action="append", metavar="PATH",
                      help=f"a file to upload with the message, repeatable, {MAX_SEND_FILES} at most")

    read = sub.add_parser("read", help="print recent DM messages")
    read.add_argument("--limit", type=limit_of, default=10, help="messages wanted, 1 or more (default 10)")
    read.add_argument("--before", help="a Discord message id to read before")
    read.add_argument("--channel", help="a channel id to read instead of the DM")

    args = parser.parse_args(argv)
    if args.command == "send":
        return command_send(args)
    return command_read(args)


if __name__ == "__main__":
    sys.exit(main())
