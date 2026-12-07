"""Send and read through one bot handle.

    bot-cli send HANDLE MSG [--reply-to ID] [--file PATH ...]
    bot-cli read HANDLE [--limit N=10{1..}] [--before ID]

HANDLE is the opaque handle the `bots` command recorded in the bot file
under notes/state/bots. `send` posts one message through that handle, as
a reply when --reply-to names a message id. Each --file PATH is
uploaded with that one message. `read` prints recent messages through
that handle with ids, authors, times and reply refs, and local paths for
image attachments.

This command is a thin standard-library client. The default backend is
the imported discord module, which answers over the bot service socket.
Pass another object with channel_send and channel_read to point it
elsewhere, as the tests do. Local checks run before any backend call, in
the same words as the discord CLI.
"""

import argparse
import sys

import discord as default_backend

sys.dont_write_bytecode = True


def one_line(text):
    return " ".join(str(text).split())


def do_send(backend, handle, text, reply_to, file_paths):
    """The backend answer for one send, with no printing."""
    return backend.channel_send(handle, text, reply_to, file_paths)


def do_read(backend, handle, limit, before):
    """The backend answer for one read, with no printing."""
    return backend.channel_read(handle, limit, before)


def backend_error(exc):
    return one_line(str(exc) or "bot-cli: the backend refused the request")[:300]


def command_send(args, backend=None):
    backend = backend if backend is not None else default_backend
    text = args.msg
    paths = args.file or []
    problem = default_backend.send_problem(text, paths)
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
    try:
        answer = do_send(backend, args.handle, text, args.reply_to or None, paths)
    except default_backend.ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001
        print(backend_error(exc), file=sys.stderr)
        return 1
    if not isinstance(answer, dict) or not answer.get("ok"):
        if isinstance(answer, dict):
            print(default_backend.refused(answer, "send"), file=sys.stderr)
        else:
            print("bot-cli: the backend answer was malformed", file=sys.stderr)
        return 1
    print(answer.get("id") or "")
    return 0


def command_read(args, backend=None):
    backend = backend if backend is not None else default_backend
    try:
        answer = do_read(backend, args.handle, args.limit, args.before or None)
    except default_backend.ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001
        print(backend_error(exc), file=sys.stderr)
        return 1
    if not isinstance(answer, dict) or not answer.get("ok"):
        if isinstance(answer, dict):
            print(default_backend.refused(answer, "read"), file=sys.stderr)
        else:
            print("bot-cli: the backend answer was malformed", file=sys.stderr)
        return 1
    for warning in answer.get("warnings") or []:
        print(warning, file=sys.stderr)
    for line in answer.get("lines") or []:
        print(line)
    return 0


def main(argv=None, backend=None):
    backend = backend if backend is not None else default_backend
    parser = argparse.ArgumentParser(prog="bot-cli",
                                     description="Send and read through one bot handle.")
    sub = parser.add_subparsers(dest="command", required=True)

    send = sub.add_parser("send", help="post a message through the handle")
    send.add_argument("handle", help="the opaque handle from the bot file")
    send.add_argument("msg", nargs="?", default="",
                      help="the message text, may be left out when --file is given")
    send.add_argument("--reply-to", help="a message id to reply to")
    send.add_argument("--file", action="append", metavar="PATH",
                      help="a file to upload with the message, repeatable")

    read = sub.add_parser("read", help="print recent messages through the handle")
    read.add_argument("handle", help="the opaque handle from the bot file")
    read.add_argument("--limit", type=default_backend.limit_of, default=10,
                      help="messages wanted, 1 or more (default 10)")
    read.add_argument("--before", help="a message id to read before")

    args = parser.parse_args(argv)
    if args.command == "send":
        return command_send(args, backend)
    return command_read(args, backend)


if __name__ == "__main__":
    raise SystemExit(main())
