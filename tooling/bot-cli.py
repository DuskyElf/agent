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
elsewhere, as the tests do. A backend that also has
channel_reply_context lets bot-cli name the sender in a text marker.
Local checks run before any backend call, in the same words as the
discord CLI.

Webhook sends cannot make Discord replies. When the service refuses a
native reply, bot-cli posts the text as a normal message with a short
marker naming the earlier sender or the message id.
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


def post_send(backend, handle, text, reply_to, paths):
    """(answer, error line) for one send, with no printing."""
    try:
        return do_send(backend, handle, text, reply_to, paths), ""
    except default_backend.ReplyUnsupported:
        raise
    except default_backend.ServiceDown as exc:
        return None, str(exc)
    except Exception as exc:  # noqa: BLE001
        return None, backend_error(exc)


def unit_len(text):
    """Discord characters: a surrogate pair counts as two."""
    return len(text.encode("utf-16-le")) // 2


def fit_marked_text(marker, text):
    """Keep one text plus its marker inside Discord's character limit."""
    limit = default_backend.MAX_SEND_CHARS
    while unit_len(marker + text) > limit and text:
        text = text[:-1]
    return marker + text


def reply_marker(backend, handle, reply_to):
    """Visible marker, or None when history says the id is not in this channel."""
    state, sender = "unavailable", ""
    lookup = getattr(backend, "channel_reply_context", None)
    if callable(lookup):
        try:
            state, sender = lookup(handle, reply_to)
        except Exception:  # noqa: BLE001
            state, sender = "unavailable", ""
    if state == "missing":
        return None
    if state == "found":
        name = one_line(sender).replace("@", "")[:60]
        if name:
            return f"[reply to {name}] "
    return f"[reply to {reply_to}] "


def report_send(answer):
    """Print the send id on stdout, or one refusal on stderr, and exit 0 or 1."""
    if not isinstance(answer, dict) or not answer.get("ok"):
        if isinstance(answer, dict):
            print(default_backend.refused(answer, "send"), file=sys.stderr)
        else:
            print("bot-cli: the backend answer was malformed", file=sys.stderr)
        return 1
    print(answer.get("id") or "")
    return 0


def send_marked_reply(args, backend, paths, reply_to):
    """Post a refused reply as one normal message with a visible marker."""
    marker = reply_marker(backend, args.handle, reply_to)
    if marker is None:
        print("bot-cli: reply-to message is not in this channel", file=sys.stderr)
        return 1
    text = fit_marked_text(marker, args.msg)
    if text != marker + args.msg:
        print("bot-cli: trimmed the text to fit the reply marker", file=sys.stderr)
    problem = default_backend.send_problem(text, paths)
    if problem:
        print(problem, file=sys.stderr)
        return 1
    answer, error = post_send(backend, args.handle, text, None, paths)
    if error:
        print(error, file=sys.stderr)
        return 1
    return report_send(answer)


def command_send(args, backend=None):
    backend = backend if backend is not None else default_backend
    text = args.msg
    paths = args.file or []
    problem = default_backend.send_problem(text, paths)
    if problem:
        print(problem, file=sys.stderr)
        return 1
    reply_to = args.reply_to or None
    if reply_to is not None:
        problem = default_backend.reply_problem(reply_to)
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
        answer, error = post_send(backend, args.handle, text, reply_to, paths)
    except default_backend.ReplyUnsupported as exc:
        if reply_to is None:
            print(backend_error(exc), file=sys.stderr)
            return 1
        return send_marked_reply(args, backend, paths, reply_to)
    if error:
        print(error, file=sys.stderr)
        return 1
    return report_send(answer)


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
