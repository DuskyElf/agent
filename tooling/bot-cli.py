"""One bot's Discord, addressed by readable channel names.

    bot-cli BOT list-channels
    bot-cli BOT CHANNEL send [MSG|-] [--reply-to ID] [--file PATH]
    bot-cli BOT CHANNEL read [--limit N=10{1..}] [--before ID]

BOT is the bot running the command, the one the message is posted as.
CHANNEL is the readable name routes.json records for a channel, such as
`bot-manager`, with or without a leading #; a numeric channel id still
works. `list-channels` prints the channels BOT can post in, its own
channel first, then its groups. `send` posts one message to CHANNEL, as a
reply when --reply-to names a message id, and each --file PATH is
uploaded with that message. `read` prints recent messages in CHANNEL with
ids, authors, times and reply refs, and local paths for image attachments.

A channel is named by people, never by a snowflake: `bot-manager`, `taskie`,
`taskie-bots`. The bot file records the same names, so what you read in your
state file is what you type here.

This command is a thin standard-library client. The default backend is
the imported discord module, which answers over the bot service socket.
Pass another object with channel_send and channel_read to point it
elsewhere, as the tests do; channel_list and handle_for resolve the
readable names, and channel_reply_context lets bot-cli quote a reply
target and add a jump link. Local checks run before any backend call, in
the same words as the discord CLI.

Webhook sends cannot make Discord replies. When the service refuses a
native reply, bot-cli posts the text as a normal message with a quote of
the target and its Discord jump link. When the target text cannot be
read, it posts the link alone, or the reply unchanged when no link exists.
"""

import argparse
import sys

import channels as channels_lib

import discord as default_backend

sys.dont_write_bytecode = True

# What every message names. One tool, one name, however it is called.
PROG = "bot-cli"

# The two verbs a channel form takes.
VERBS = ("send", "read")


def stdin_text():
    """stdin to end of input, minus the one trailing newline a heredoc adds."""
    text = sys.stdin.read()
    if text.endswith("\n"):
        text = text[:-1]
    return text


def one_line(text):
    return " ".join(str(text).split())


def do_send(backend, handle, text, reply_to, file_paths):
    """The backend answer for one send, with no printing."""
    return backend.channel_send(handle, text, reply_to, file_paths)


def do_read(backend, handle, limit, before):
    """The backend answer for one read, with no printing."""
    return backend.channel_read(handle, limit, before)


def backend_error(exc):
    return one_line(str(exc) or f"{PROG}: the backend refused the request")[:300]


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


def trim_to_units(text, limit):
    """The longest prefix of text within limit Discord characters."""
    if unit_len(text) <= limit:
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if unit_len(text[:mid]) <= limit:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo]


def reply_quote(source, url, reply):
    """(text, trimmed) for a webhook fallback within Discord's limit."""
    source = source if isinstance(source, str) else ""
    url = url.strip() if isinstance(url, str) else ""
    if any(char.isspace() for char in url):
        url = ""

    def compose(quoted, answer):
        blocks = []
        if quoted.strip():
            blocks.append("\n".join(f"> {line}" for line in quoted.splitlines()))
        if url:
            blocks.append(f"^ {url}")
        if not blocks:
            return answer
        return "\n".join(blocks) + "\n\n" + answer

    full = compose(source, reply)
    limit = default_backend.MAX_SEND_CHARS
    if unit_len(full) <= limit:
        return full, False

    lo, hi = 0, len(source)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if unit_len(compose(source[:mid], reply)) <= limit:
            lo = mid
        else:
            hi = mid - 1
    source = source[:lo]
    text = compose(source, reply)
    if unit_len(text) <= limit:
        return text, True

    fixed = compose("", "")
    reply = trim_to_units(reply, max(limit - unit_len(fixed), 0))
    return fixed + reply, True


def report_send(answer):
    """Print the send id on stdout, or one refusal on stderr, and exit 0 or 1."""
    if not isinstance(answer, dict) or not answer.get("ok"):
        if isinstance(answer, dict):
            print(default_backend.refused(answer, "send"), file=sys.stderr)
        else:
            print(f"{PROG}: the backend answer was malformed", file=sys.stderr)
        return 1
    print(answer.get("id") or "")
    return 0


def send_quoted_reply(args, backend, paths, reply_to):
    """Post a refused reply with the target's quote and jump link."""
    source, url = "", ""
    lookup = getattr(backend, "channel_reply_context", None)
    if callable(lookup):
        try:
            source, url = lookup(args.handle, reply_to)
        except Exception:  # noqa: BLE001
            source, url = "", ""
    text, trimmed = reply_quote(source, url, args.msg)
    if trimmed:
        print(f"{PROG}: trimmed the text to fit the quote and link", file=sys.stderr)
    problem = default_backend.send_problem(text, paths)
    if problem:
        print(problem, file=sys.stderr)
        return 1
    answer, error = post_send(backend, args.handle, text, None, paths)
    if error:
        print(error, file=sys.stderr)
        return 1
    return report_send(answer)


def resolve_channel(backend, channel):
    """(channel id, route entry, None) for a readable name or id, or the refusal.

    The readable name comes from the service routes, the same data the
    forwarded line labels with, so a bot addresses the channel it was woken
    from. A numeric channel id resolves too, as a fallback.
    """
    try:
        found = channels_lib.channel_entry(backend.channel_list(), channel)
    except default_backend.ServiceDown as exc:
        return None, None, str(exc)
    except Exception as exc:  # noqa: BLE001
        return None, None, backend_error(exc)
    if found is None:
        return None, None, f"{PROG}: unknown channel {channel!r}"
    cid, entry = found
    return cid, entry if isinstance(entry, dict) else {}, None


def list_lines(actor, channels):
    """One line per channel: its name, its kind and its bots.

    With an actor, only the channels it can post in: its own channel first,
    then its groups by name.
    """
    rows = []
    for cid, entry in channels.items():
        if not isinstance(entry, dict):
            continue
        members = entry.get("bots") if isinstance(entry.get("bots"), list) else []
        if actor is not None and actor not in members:
            continue
        name = channels_lib.channel_name(cid, entry)
        kind = entry.get("kind") or "bot"
        rows.append(((0 if kind == "bot" else 1), name,
                     f"#{name} {kind} {','.join(members) if members else '-'}"))
    return [line for _, _, line in sorted(rows)]


def command_list_channels(actor, backend=None):
    """Print the channels, narrowed to the ones one bot can post in."""
    backend = backend if backend is not None else default_backend
    try:
        channels = backend.channel_list()
    except default_backend.ServiceDown as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001
        print(backend_error(exc), file=sys.stderr)
        return 1
    for line in list_lines(actor, channels):
        print(line)
    return 0


def command_send(args, backend=None):
    backend = backend if backend is not None else default_backend
    text = args.msg
    if text == "-":
        text = stdin_text()
        args.msg = text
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
        return send_quoted_reply(args, backend, paths, reply_to)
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
            print(f"{PROG}: the backend answer was malformed", file=sys.stderr)
        return 1
    for warning in answer.get("warnings") or []:
        print(warning, file=sys.stderr)
    for line in answer.get("lines") or []:
        print(line)
    return 0


def add_send_flags(parser):
    """The flags a send takes, after the message."""
    parser.add_argument("msg", nargs="?", default="",
                        help="the message text, or - to read it from stdin "
                             "minus one trailing newline; may be left out when --file is given")
    parser.add_argument("--reply-to",
                        help="a message id to reply to, quoted with a jump link on webhook channels")
    parser.add_argument("--file", action="append", metavar="PATH",
                        help="a file to upload with the message, repeatable")
    return parser


def add_read_flags(parser):
    """The flags a read takes."""
    parser.add_argument("--limit", type=default_backend.limit_of, default=10,
                        help="messages wanted, 1 or more (default 10)")
    parser.add_argument("--before", help="a message id to read before")
    return parser


def send_parser(actor, channel):
    return add_send_flags(argparse.ArgumentParser(
        prog=f"{PROG} {actor} {channel} send",
        description=f"post a message to #{channel} as {actor}"))


def read_parser(actor, channel):
    return add_read_flags(argparse.ArgumentParser(
        prog=f"{PROG} {actor} {channel} read",
        description=f"print recent messages in #{channel}"))


def verb_of(tail):
    """(verb, rest) for a tail starting with send or read, else ("", tail)."""
    if tail and tail[0] in VERBS:
        return tail[0], tail[1:]
    return "", tail


def usage_note(actor=None, channel=None):
    """The usage note for a form that cannot be read, exit code 2."""
    if actor is None:
        print(f"{PROG}: needs a bot name, then a channel and a verb", file=sys.stderr)
    elif channel is None:
        print(f"{PROG}: {actor} needs list-channels, or a channel and a verb",
              file=sys.stderr)
    else:
        print(f"{PROG}: {actor} {channel} needs send or read", file=sys.stderr)
    print(f"usage: {PROG} BOT list-channels", file=sys.stderr)
    print(f"       {PROG} BOT CHANNEL send [MSG|-] [--reply-to ID] [--file PATH]",
          file=sys.stderr)
    print(f"       {PROG} BOT CHANNEL read [--limit N] [--before ID]",
          file=sys.stderr)
    return 2


def command_channel(argv, backend):
    """`BOT list-channels`, `BOT CHANNEL send` and `BOT CHANNEL read`."""
    rest = list(argv)
    if len(rest) == 2 and rest[1] == "list-channels":
        return command_list_channels(rest[0], backend)
    if len(rest) == 1:
        return usage_note(rest[0])
    if len(rest) == 2:
        return usage_note(rest[0], rest[1])
    if len(rest) < 3:
        return usage_note()
    actor, channel = rest[0], rest[1]
    verb, tail = verb_of(rest[2:])
    if not verb:
        return usage_note(actor, channel)
    parser = send_parser(actor, channel) if verb == "send" else read_parser(actor, channel)
    args = parser.parse_args(tail)
    cid, entry, error = resolve_channel(backend, channel)
    if error:
        print(error, file=sys.stderr)
        return 1
    if verb == "send":
        members = entry.get("bots") if isinstance(entry.get("bots"), list) else []
        if actor not in members:
            print(f"{PROG}: {actor!r} is not in "
                  f"{channels_lib.channel_name(cid, entry)!r}", file=sys.stderr)
            return 1
        try:
            args.handle = backend.handle_for(cid, actor)
        except Exception as exc:  # noqa: BLE001
            print(backend_error(exc), file=sys.stderr)
            return 1
        return command_send(args, backend)
    # A read needs the channel itself, never a webhook name.
    args.handle = cid
    return command_read(args, backend)


def main(argv=None, backend=None):
    backend = backend if backend is not None else default_backend
    return command_channel(list(sys.argv[1:] if argv is None else argv), backend)


if __name__ == "__main__":
    raise SystemExit(main())
