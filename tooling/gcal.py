"""Show and change Google Calendar events through gcalcli.

    gcal today [--cal NAME] [--json]
    gcal week [--cal NAME] [--json]
    gcal next [--cal NAME] [--json]
    gcal add TITLE --when "YYYY-MM-DD HH:MM" --dur MINUTES [--cal NAME] [--json]
    gcal quick "Lunch with Kim tomorrow 12:00" [--cal NAME] [--json]
    gcal search QUERY [--cal NAME] [--json]
    gcal delete TITLE [--cal NAME] [--json]
    gcal free [--cal NAME] [--json]

--json and --cal work before or after the command. --cal repeats to name
several calendars, in either or both positions at once; add and quick
take at most one.

Prints one event per line: `YYYY-MM-DD HH:MM-HH:MM  title`. With --json,
prints {"events": [...]} where each event has
{start, end, title, calendar, id}. Exit status is 0 when the work
finished, 1 when gcalcli failed ({"error": ...} with --json), and 2 for
a usage mistake, which never prints JSON. gcalcli holds the OAuth token;
run `gcalcli init` once before this answers anything.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime, timedelta

# Columns gcalcli's --tsv prints for the details this tool asks for.
DETAIL_FLAGS = ["--details", "id", "--details", "time",
                "--details", "title", "--details", "calendar"]
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def binary():
    """The gcalcli binary: $GCALCLI from the nix wrapper, else PATH."""
    for candidate in (os.environ.get("GCALCLI"), shutil.which("gcalcli")):
        if candidate:
            return candidate
    raise RuntimeError("gcalcli is not installed; rebuild with `build`")


def cal_args(cal):
    """One --calendar per name; placed after the subcommand, where gcalcli reads it."""
    args = []
    for name in cal or []:
        args += ["--calendar", name]
    return args


def run_gcalcli(*argv):
    """Run gcalcli with no color and return its stdout, else raise."""
    try:
        proc = subprocess.run(
            [binary(), "--nocolor", *argv],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            text=True,
            timeout=60,
        )
    except OSError as exc:
        raise RuntimeError("could not run gcalcli: %s" % exc) from exc
    except subprocess.TimeoutExpired:
        raise RuntimeError("gcalcli timed out after 60 seconds")
    if proc.returncode != 0:
        # gcalcli dies with a traceback when it cannot authenticate, so the
        # last line (the exception) reads better than the first.
        lines = [line for line in proc.stderr.splitlines() if line.strip()]
        detail = " ".join(lines[-1].split()) if lines else "gcalcli failed"
        blob = proc.stderr.lower()
        if "eof when reading a line" in detail.lower() and (
            "oauth" in blob or "setupauth" in blob or "client_id" in blob
        ):
            detail = "gcalcli needs OAuth; run `gcalcli init` once"
        raise RuntimeError(detail[:300])
    return proc.stdout


def combine(date, clock):
    """A TSV date plus time as one display string; date alone for all-day rows."""
    date, clock = date.strip(), clock.strip()
    if DATE_RE.match(date) and clock:
        return "%s %s" % (date, clock)
    return date


def parse_agenda(text):
    """Events from `agenda --tsv` or `search --tsv`, one dict per row.

    The first row may be a header naming the columns; otherwise rows are
    read positionally as id, start_date, start_time, end_date, end_time,
    title, calendar. A row that fits neither shape is kept as a bare title
    so a format change shows up as output instead of silence.
    """
    events = []
    columns = None
    first = True
    for line in text.splitlines():
        if not line.strip():
            continue
        fields = [field.strip() for field in line.rstrip("\n").split("\t")]
        if first:
            first = False
            if "start_date" in fields or fields[0] == "id":
                columns = fields
                continue
            if len(fields) == 7 and DATE_RE.match(fields[1]):
                columns = ["id", "start_date", "start_time",
                           "end_date", "end_time", "title", "calendar"]
            elif len(fields) == 5 and DATE_RE.match(fields[0]):
                pass  # default shape, no header to record
            elif "\t" in line:
                # A structured first row in neither known shape: a renamed
                # header, not data. Bare titles have no tabs and are kept.
                continue
        if columns is None and len(fields) == 7 and DATE_RE.match(fields[1]):
            columns = ["id", "start_date", "start_time",
                       "end_date", "end_time", "title", "calendar"]
        if columns is not None and len(fields) == len(columns):
            row = dict(zip(columns, fields))
            events.append(
                {
                    "start": combine(row.get("start_date", ""), row.get("start_time", "")),
                    "end": combine(row.get("end_date", ""), row.get("end_time", "")),
                    "title": row.get("title", ""),
                    "calendar": row.get("calendar", ""),
                    "id": row.get("id", ""),
                }
            )
        elif len(fields) == 5 and DATE_RE.match(fields[0]):
            events.append(
                {
                    "start": combine(fields[0], fields[1]),
                    "end": combine(fields[2], fields[3]),
                    "title": fields[4],
                    "calendar": "",
                    "id": "",
                }
            )
        else:
            events.append(
                {"start": "", "end": "", "title": line.strip(),
                 "calendar": "", "id": ""}
            )
    return events


def agenda(days, cal):
    """This many days of agenda starting today, as event dicts."""
    today = datetime.now().date()
    out = run_gcalcli(
        "agenda",
        *cal_args(cal),
        "--tsv",
        *DETAIL_FLAGS,
        "--nostarted",
        "--nodeclined",
        today.isoformat(),
        (today + timedelta(days=days)).isoformat(),
    )
    return parse_agenda(out)


def show(events, as_json):
    if as_json:
        print(json.dumps({"events": events}, indent=1))
        return
    for event in events:
        when = event["start"]
        if event["start"] and event["end"]:
            when = "%s-%s" % (event["start"], event["end"])
        print(("%s  %s" % (when, event["title"])).strip())


def moment(value):
    """A TSV start or end as a datetime, or None when it does not parse."""
    for shape in ("%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(value, shape)
        except ValueError:
            pass
    return None


def command_today(args):
    show(agenda(1, args.cal), args.json)
    return 0


def command_week(args):
    show(agenda(7, args.cal), args.json)
    return 0


def command_next(args):
    events = agenda(7, args.cal)
    if not events:
        if args.json:
            print(json.dumps({"events": []}, indent=1))
        else:
            print("no upcoming events")
        return 0
    event = events[0]
    if args.json:
        print(json.dumps({"events": [event]}, indent=1))
        return 0
    start = moment(event["start"])
    if start is None:
        print(("%s  %s" % (event["start"], event["title"])).strip())
        return 0
    minutes = int((start - datetime.now()).total_seconds() // 60)
    if minutes <= 0:
        due = "now"
    elif minutes < 60:
        due = "in %dm" % minutes
    elif minutes < 24 * 60:
        due = "in %dh%02dm" % (minutes // 60, minutes % 60)
    else:
        due = "in %dd%dh" % (minutes // 1440, (minutes % 1440) // 60)
    print(("%s  %s  %s" % (event["start"], event["title"], due)).strip())
    return 0


def command_add(args):
    if len(args.cal) > 1:
        return usage_error("add takes at most one --cal")
    out = run_gcalcli(
        "add",
        *cal_args(args.cal),
        "--title",
        args.title,
        "--when",
        args.when,
        "--duration",
        str(args.dur),
        "--noprompt",
    )
    if args.json:
        print(json.dumps({"ok": True, "output": out.strip()}))
    elif out.strip():
        print(out.strip())
    else:
        print("added %s" % args.title)
    return 0


def command_quick(args):
    if len(args.cal) > 1:
        return usage_error("quick takes at most one --cal")
    out = run_gcalcli("quick", *cal_args(args.cal), args.text)
    if args.json:
        print(json.dumps({"ok": True, "output": out.strip()}))
    elif out.strip():
        print(out.strip())
    else:
        print("added %s" % args.text)
    return 0


def command_search(args):
    out = run_gcalcli("search", *cal_args(args.cal), "--tsv", *DETAIL_FLAGS, args.query)
    show(parse_agenda(out), args.json)
    return 0


def command_delete(args):
    out = run_gcalcli("delete", *cal_args(args.cal), args.title, "--iamaexpert")
    if args.json:
        print(json.dumps({"ok": True, "output": out.strip()}))
    elif out.strip():
        print(out.strip())
    else:
        print("deleted %s" % args.title)
    return 0


def command_free(args):
    """Gaps of 30 minutes or more between 08:00 and 20:00 today."""
    day = datetime.now().date()
    bounds = [
        datetime(day.year, day.month, day.day, 8, 0),
        datetime(day.year, day.month, day.day, 20, 0),
    ]
    busy = []
    for event in agenda(1, args.cal):
        if DATE_RE.match(event["start"] or ""):
            # A date-only row is an all-day event: the whole window is busy.
            busy.append((bounds[0], bounds[1]))
            continue
        start, end = moment(event["start"]), moment(event["end"])
        if start is None or end is None:
            continue
        # Clamp to the day window, so a multi-day all-day block marks the
        # day busy instead of pushing the cursor past the bounds.
        start, end = max(start, bounds[0]), min(end, bounds[1])
        if end <= start:
            continue
        busy.append((start, end))
    busy.sort()
    free = []
    cursor = bounds[0]
    for start, end in busy:
        if start - cursor >= timedelta(minutes=30):
            free.append((cursor, start))
        cursor = max(cursor, end)
    if bounds[1] - cursor >= timedelta(minutes=30):
        free.append((cursor, bounds[1]))
    slots = [
        {
            "start": s.strftime("%Y-%m-%d %H:%M"),
            "end": e.strftime("%Y-%m-%d %H:%M"),
            "title": "free",
            "calendar": "",
            "id": "",
        }
        for s, e in free
    ]
    if args.json:
        print(json.dumps({"events": slots}, indent=1))
        return 0
    if not slots:
        print("no free slots today")
        return 0
    for slot in slots:
        print("%s-%s  free" % (slot["start"], slot["end"]))
    return 0


def usage_error(message):
    sys.stderr.write("gcal: %s\n" % message)
    return 2


def positive_int(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a whole number of minutes")
    if number <= 0:
        raise argparse.ArgumentTypeError("must be above zero")
    return number


def add_common(sub):
    """--json and --cal after the command; SUPPRESS keeps the global values."""
    sub.add_argument("--json", action="store_true",
                     default=argparse.SUPPRESS, help="print machine-readable output")
    sub.add_argument("--cal", action="append", default=argparse.SUPPRESS,
                     metavar="NAME", help="only this calendar; repeat for several")


def main(argv=None):
    parser = argparse.ArgumentParser(prog="gcal", description="Google Calendar via gcalcli.")
    parser.add_argument("--json", action="store_true", help="print machine-readable output")
    parser.add_argument(
        "--cal",
        action="append",
        default=argparse.SUPPRESS,
        dest="pre_cal",
        metavar="NAME",
        help="only this calendar; repeat to name several",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    today = commands.add_parser("today", help="today's agenda")
    today.set_defaults(handler=command_today)
    add_common(today)

    week = commands.add_parser("week", help="the next seven days")
    week.set_defaults(handler=command_week)
    add_common(week)

    nxt = commands.add_parser("next", help="the next upcoming event")
    nxt.set_defaults(handler=command_next)
    add_common(nxt)

    add = commands.add_parser("add", help="add a detailed event")
    add.add_argument("title")
    add.add_argument("--when", required=True, help='"YYYY-MM-DD HH:MM"')
    add.add_argument("--dur", type=positive_int, required=True, help="minutes")
    add.set_defaults(handler=command_add)
    add_common(add)

    quick = commands.add_parser("quick", help="add from natural language")
    quick.add_argument("text")
    quick.set_defaults(handler=command_quick)
    add_common(quick)

    search = commands.add_parser("search", help="search event titles")
    search.add_argument("query")
    search.set_defaults(handler=command_search)
    add_common(search)

    delete = commands.add_parser(
        "delete",
        help="delete every event whose title contains the text, no asking",
        description="Delete every event whose title contains TEXT, across the "
                    "selected calendars, without asking. The match is a "
                    "case-insensitive substring, so prefer a long exact title.",
    )
    delete.add_argument("title", help="substring of the event titles to delete")
    delete.set_defaults(handler=command_delete)
    add_common(delete)

    free = commands.add_parser("free", help="free slots of 30m or more today")
    free.set_defaults(handler=command_free)
    add_common(free)

    args = parser.parse_args(argv)
    args.cal = getattr(args, "pre_cal", []) + getattr(args, "cal", [])
    try:
        return args.handler(args)
    except RuntimeError as exc:
        if args.json:
            print(json.dumps({"error": str(exc)}))
        else:
            sys.stderr.write("gcal: %s\n" % exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
