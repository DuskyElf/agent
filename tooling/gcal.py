"""Show and change Google Calendar events through gwscli.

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
take at most one. A --cal value is a calendar id (an email address) or a
name shown by `list_calendars`; names are resolved to ids first, and an
empty --cal is rejected. Reads with no --cal cover every calendar, the
way the old backend did, except search with no --cal, which uses the
primary-only semantic search the CLI offers; pass --cal to search
chosen calendars by title instead. Add and quick with no --cal target
the primary calendar.

Prints one event per line: `YYYY-MM-DD HH:MM-YYYY-MM-DD HH:MM  title`. With --json,
prints {"events": [...]} where each event has
{start, end, title, calendar, id}. Exit status is 0 when the work
finished, 1 when gwscli failed ({"error": ...} with --json) or when
delete matches nothing, and 2 for a usage mistake, which never prints
JSON.

Backend mapping (official gwscli, `calendar` service): today and week
read through `list_events`, next reads the first upcoming event,
add creates through `create_event`, quick does the same from a small
local parse of date words and HH:MM because gwscli has no
natural-language quick-add, search reads through `search_events` on the
primary calendar and through `list_events` across the chosen calendars
when --cal is given (search_events takes no calendar flag), delete
lists matches by title substring then calls `delete_event` per event,
and free computes gaps locally from `list_events` because
`suggest_time` requires attendee emails, which free does not collect.
Today, week and next skip events the user declined and timed events
that already started; free skips declined events but counts ongoing
ones as busy; search and delete match declined and started events too.
Search with --cal and delete look a year either side of today; the
primary search is unbounded. Bounds are
host-local; keep the host time zone on the calendar zone. Reads page
through every result.

Limits carried over from the CLI: `delete_event` has no noninteractive
flag and destructive actions can ask for stdin approval, but stdin
stays closed here, so an approval-gated delete fails with a clear
error instead of asking or hanging. gwscli discovers commands at
runtime and its output schema can change; every gwscli flag and JSON
field this tool touches lives in GWS below, and the gcal command names
stay the stable interface.

gwscli holds the OAuth token; it is user-only and this tool never logs
in. Before this answers anything, run from this host with SSH port
forwarding so the browser redirect back to localhost reaches it (the
host is headless): `gwscli auth setup
--oauth_client_file=<file>`, then `gwscli auth login --bundle=readonly`
and `gwscli auth login calendar`.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta


class GWS:
    """Every gwscli flag and JSON field this tool touches, in one place."""

    SERVICE = "calendar"
    LIST_CALENDARS = "list_calendars"
    LIST_EVENTS = "list_events"
    SEARCH_EVENTS = "search_events"
    CREATE_EVENT = "create_event"
    DELETE_EVENT = "delete_event"
    F_CALENDAR_ID = "--calendarId"
    F_START = "--startTime"
    F_END = "--endTime"
    F_ORDER = "--orderBy"
    F_PAGE_SIZE = "--pageSize"
    F_PAGE_TOKEN = "--pageToken"
    F_FULLTEXT = "--fullText"
    F_QUERY = "--query"
    F_SUMMARY = "--summary"
    F_EVENT_ID = "--eventId"
    ORDER_START = "startTime"
    PAGE_SIZE = "250"
    K_EVENTS = "events"
    K_CALENDARS = "calendars"
    K_NEXT = "nextPageToken"
    K_ID = "id"
    K_SUMMARY = "summary"
    K_START = "start"
    K_END = "end"
    K_DATE = "date"
    K_DATETIME = "dateTime"
    K_ATTENDEES = "attendees"
    K_SELF = "self"
    K_RESPONSE = "responseStatus"
    V_DECLINED = "declined"


DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
# A wall time inside an ISO timestamp: the date and HH:MM, no offset.
DT_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})")
QUICK_DATE_RE = re.compile(r"(\d{4}-\d{2}-\d{2})")
QUICK_TIME_RE = re.compile(r"(\d{1,2}):(\d{2})\s*([AaPp][Mm])?")

_cal_cache = None


def now():
    """Current local time; GCAL_NOW freezes it for tests."""
    override = os.environ.get("GCAL_NOW")
    if override:
        try:
            frozen = datetime.fromisoformat(override)
        except ValueError:
            raise RuntimeError("bad GCAL_NOW %r" % override)
        if frozen.tzinfo is not None:
            frozen = frozen.astimezone().replace(tzinfo=None)
        return frozen
    return datetime.now()


def binary():
    """The gwscli binary: $GWSCLI from the nix wrapper, nothing else."""
    path = os.environ.get("GWSCLI")
    if path:
        return path
    raise RuntimeError("gwscli is not installed; rebuild with `build`")


def run_gws(*argv):
    """Run the backend and return stdout, else raise.

    The one choke point that runs the backend. Stdin stays closed so a
    human-in-the-loop prompt can never hang the tool; approval waits
    surface as backend errors instead.
    """
    try:
        proc = subprocess.run(
            [binary(), *argv],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            text=True,
            timeout=60,
        )
    except OSError as exc:
        raise RuntimeError("could not run gwscli: %s" % exc) from exc
    except subprocess.TimeoutExpired:
        raise RuntimeError("gwscli timed out after 60 seconds")
    if proc.returncode != 0:
        # The last stderr line reads better than the first for CLI errors.
        lines = [line for line in proc.stderr.splitlines() if line.strip()]
        detail = " ".join(lines[-1].split()) if lines else "gwscli failed"
        blob = (proc.stderr + "\n" + proc.stdout).lower()
        if (
            "no valid cached token" in blob
            or "failed to obtain token" in blob
            or "auth login" in blob
            or "insufficient authentication scopes" in blob
        ):
            detail = ("gwscli needs auth; run `gwscli auth login "
                      "--bundle=readonly` then `gwscli auth login calendar`")
        elif (
            "approval" in blob
            or "allow once" in blob
            or "human-in-the-loop" in blob
            or "confirmation" in blob
        ):
            detail = ("gwscli asked for delete approval; stdin is closed "
                      "so it cannot be approved here")
        raise RuntimeError(detail[:300])
    return proc.stdout


def run_json(*argv):
    """Run the backend and parse its JSON object output, else raise."""
    try:
        data = json.loads(run_gws(*argv))
    except json.JSONDecodeError as exc:
        raise RuntimeError("gwscli returned malformed JSON: %s" % exc) from exc
    if isinstance(data, dict):
        return data
    raise RuntimeError("gwscli returned malformed JSON: expected an object")


def collect(argv, key):
    """Every page of a list-shaped response as one list."""
    items = []
    seen = set()
    token = None
    while True:
        page = list(argv)
        if token:
            page += [GWS.F_PAGE_TOKEN, token]
        data = run_json(*page)
        items.extend(data.get(key, []) or [])
        token = data.get(GWS.K_NEXT)
        if not token:
            return items
        if not isinstance(token, str):
            raise RuntimeError("gwscli returned malformed JSON: page token")
        if token in seen:
            raise RuntimeError("gwscli repeated a page token; giving up")
        seen.add(token)


def wall(value):
    """An ISO timestamp as `YYYY-MM-DD HH:MM`; a date alone stays a date."""
    text = str(value or "").strip()
    if DATE_RE.match(text):
        return text
    match = DT_RE.match(text)
    if match:
        return "%s %s" % (match.group(1), match.group(2))
    text = text.replace("T", " ")
    return text[:16] if len(text) >= 16 else text


def endpoint(part):
    """One start/end half of an event as local `YYYY-MM-DD HH:MM` text."""
    if not isinstance(part, dict):
        return ""
    if part.get(GWS.K_DATETIME):
        raw = str(part[GWS.K_DATETIME]).strip()
        try:
            parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError:
            return wall(raw)
        if parsed.tzinfo is not None:
            parsed = parsed.astimezone().replace(tzinfo=None)
        return parsed.strftime("%Y-%m-%d %H:%M")
    if part.get(GWS.K_DATE):
        return str(part[GWS.K_DATE]).strip()[:10]
    return ""


def norm_event(obj, calendar):
    """A gwscli event as {start, end, title, calendar, id}."""
    if not isinstance(obj, dict):
        return {"start": "", "end": "", "title": "",
                "calendar": calendar, "id": ""}
    return {
        "start": endpoint(obj.get(GWS.K_START)),
        "end": endpoint(obj.get(GWS.K_END)),
        "title": str(obj.get(GWS.K_SUMMARY, "") or ""),
        "calendar": calendar,
        "id": str(obj.get(GWS.K_ID, "") or ""),
    }


def declined(obj):
    """True when the user declined this event."""
    attendees = obj.get(GWS.K_ATTENDEES, []) if isinstance(obj, dict) else []
    for attendee in attendees or []:
        if (
            isinstance(attendee, dict)
            and attendee.get(GWS.K_SELF)
            and attendee.get(GWS.K_RESPONSE) == GWS.V_DECLINED
        ):
            return True
    return False


def cal_table():
    """(by_key, all_cals) from list_calendars, cached per run.

    by_key maps every lowercased id and name to (summary, id); all_cals
    is the same pairs in server order for reads with no --cal.
    """
    global _cal_cache
    if _cal_cache is None:
        items = collect([GWS.SERVICE, GWS.LIST_CALENDARS,
                         GWS.F_PAGE_SIZE, GWS.PAGE_SIZE], GWS.K_CALENDARS)
        by_key = {}
        ordered = []
        for item in items:
            if not isinstance(item, dict):
                continue
            cid = str(item.get(GWS.K_ID, ""))
            summary = str(item.get(GWS.K_SUMMARY, "") or cid)
            if not cid:
                continue
            ordered.append((summary, cid))
            by_key[cid.lower()] = (summary, cid)
            if summary:
                by_key.setdefault(summary.lower(), (summary, cid))
        _cal_cache = (by_key, ordered)
    return _cal_cache


def resolve_cals(cal):
    """--cal values as (calendar label, id) pairs; every calendar when empty."""
    by_key, ordered = cal_table()
    if not cal:
        return list(ordered)
    pairs = []
    for name in cal:
        pairs.append(by_key.get(str(name).lower(), (name, name)))
    return pairs


def iso(moment):
    """A datetime as local ISO without offset, the shape gwscli reads."""
    return moment.strftime("%Y-%m-%dT%H:%M:%S")


def list_range(start_iso, end_iso, cal):
    """(calendar id, raw event, event dict) triples across the calendars."""
    triples = []
    for label, cid in resolve_cals(cal):
        argv = [GWS.SERVICE, GWS.LIST_EVENTS,
                GWS.F_START, start_iso, GWS.F_END, end_iso,
                GWS.F_ORDER, GWS.ORDER_START,
                GWS.F_PAGE_SIZE, GWS.PAGE_SIZE]
        if cid:
            argv += [GWS.F_CALENDAR_ID, cid]
        for obj in collect(argv, GWS.K_EVENTS):
            triples.append((cid, obj, norm_event(obj, label)))
    triples.sort(key=lambda triple: (triple[2]["start"], triple[2]["title"]))
    return triples


def drop_declined(triples):
    """Triples without the events the user declined."""
    return [triple for triple in triples if not declined(triple[1])]


def drop_started(triples):
    """Triples without timed events that already started; all-day rows stay."""
    current = now()
    kept = []
    for triple in triples:
        start_text = triple[2]["start"] or ""
        if " " in start_text:
            start = moment(start_text)
            if start is not None and start <= current:
                continue
        kept.append(triple)
    return kept


def agenda(days, cal):
    """This many days of agenda starting today, as event dicts."""
    today = now().date()
    start = datetime(today.year, today.month, today.day)
    triples = list_range(iso(start), iso(start + timedelta(days=days)), cal)
    return [event for _cid, _obj, event in drop_started(drop_declined(triples))]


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
    """A start or end as a datetime, or None when it does not parse."""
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
    current = now()
    triples = list_range(iso(current), iso(current + timedelta(days=7)), args.cal)
    kept = [event for _cid, _obj, event
            in drop_started(drop_declined(triples))]
    if not kept:
        if args.json:
            print(json.dumps({"events": []}, indent=1))
        else:
            print("no upcoming events")
        return 0
    event = kept[0]
    if args.json:
        print(json.dumps({"events": [event]}, indent=1))
        return 0
    start = moment(event["start"])
    if start is None:
        print(("%s  %s" % (event["start"], event["title"])).strip())
        return 0
    minutes = int((start - now()).total_seconds() // 60)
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


def parse_quick(text):
    """A quick-add string as (title, start, end); 30 minutes at the guess.

    gwscli has no natural-language quick-add, so this reads an optional
    YYYY-MM-DD, an optional HH:MM with optional am/pm, and the words
    today and tomorrow. A bare date means 09:00 that day; a bare
    tomorrow means 09:00 tomorrow; neither date nor time means the next
    full hour. A time with no date that already passed rolls to
    tomorrow, unless the day was named. An invalid time with a named day
    keeps the day at 09:00. The matched tokens leave the title.
    """
    current = now()
    lower = text.lower()
    date_hit = QUICK_DATE_RE.search(text)
    if date_hit:
        try:
            day = datetime.strptime(date_hit.group(1), "%Y-%m-%d").date()
        except ValueError:
            day = None
    else:
        day = None
    explicit_tomorrow = "tomorrow" in lower
    explicit_today = "today" in lower
    explicit = date_hit is not None or explicit_tomorrow or explicit_today
    if day is None:
        if explicit_tomorrow:
            day = (current + timedelta(days=1)).date()
        else:
            day = current.date()
    time_hit = QUICK_TIME_RE.search(text)
    if time_hit:
        hour = int(time_hit.group(1))
        minute = int(time_hit.group(2))
        meridiem = (time_hit.group(3) or "").lower()
        if meridiem == "pm" and hour < 12:
            hour += 12
        if meridiem == "am" and hour == 12:
            hour = 0
        if hour > 23 or minute > 59:
            if explicit:
                start = datetime(day.year, day.month, day.day, 9, 0)
            else:
                start = current.replace(minute=0, second=0,
                                        microsecond=0) + timedelta(hours=1)
        else:
            start = datetime(day.year, day.month, day.day, hour, minute)
            if not explicit and start <= current:
                start += timedelta(days=1)
    elif date_hit is not None or explicit_tomorrow:
        start = datetime(day.year, day.month, day.day, 9, 0)
    else:
        start = current.replace(minute=0, second=0,
                                microsecond=0) + timedelta(hours=1)
    end = start + timedelta(minutes=30)
    title = QUICK_DATE_RE.sub(" ", text)
    title = QUICK_TIME_RE.sub(" ", title)
    title = re.sub(r"(?i)\btomorrow\b|\btoday\b", " ", title)
    title = re.sub(r"\s+", " ", title).strip(" -,.")
    if not title:
        title = text.strip()
    return title, start, end


def create(title, start, end, cal):
    """Create one event; return the created event's id."""
    argv = [GWS.SERVICE, GWS.CREATE_EVENT,
            GWS.F_SUMMARY, title,
            GWS.F_START, iso(start), GWS.F_END, iso(end)]
    if cal:
        _label, cid = resolve_cals([cal])[0]
        if cid:
            argv += [GWS.F_CALENDAR_ID, cid]
    data = run_json(*argv)
    return str(data.get(GWS.K_ID, "") or "")


def parse_when(value):
    try:
        return datetime.strptime(value, "%Y-%m-%d %H:%M")
    except ValueError:
        return None


def command_add(args):
    if not args.title.strip():
        # An empty title would create a junk event in Google.
        return usage_error("add needs a non-empty title")
    if len(args.cal) > 1:
        return usage_error("add takes at most one --cal")
    start = parse_when(args.when)
    if start is None:
        return usage_error("bad --when %r; want \"YYYY-MM-DD HH:MM\"" % args.when)
    try:
        end = start + timedelta(minutes=args.dur)
    except OverflowError:
        return usage_error("--dur %d is too large" % args.dur)
    cal = args.cal[0] if args.cal else ""
    created = create(args.title, start, end, cal)
    if args.json:
        print(json.dumps({"ok": True, "id": created,
                          "output": "added %s" % args.title}))
    else:
        print("added %s" % args.title)
    return 0


def command_quick(args):
    if not args.text.strip():
        return usage_error("quick needs non-empty text")
    if len(args.cal) > 1:
        return usage_error("quick takes at most one --cal")
    title, start, end = parse_quick(args.text)
    cal = args.cal[0] if args.cal else ""
    created = create(title, start, end, cal)
    if args.json:
        print(json.dumps({"ok": True, "id": created,
                          "output": "added %s" % title}))
    else:
        print("added %s" % title)
    return 0


def command_search(args):
    query = args.query.strip()
    if not query:
        return usage_error("search needs a non-empty query")
    needle = query.lower()
    if args.cal:
        # search_events takes no calendar flag, so read the chosen
        # calendars and match the title substring client-side within a
        # year either side of today.
        current = now()
        triples = list_range(iso(current - timedelta(days=365)),
                             iso(current + timedelta(days=365)), args.cal)
        events = [event for _cid, _obj, event in triples
                  if needle in event["title"].lower()]
        events.sort(key=lambda event: (event["start"], event["title"]))
    else:
        items = collect([GWS.SERVICE, GWS.SEARCH_EVENTS,
                         GWS.F_QUERY, query], GWS.K_EVENTS)
        events = [norm_event(obj, "") for obj in items]
        events.sort(key=lambda event: (event["start"], event["title"]))
    show(events, args.json)
    return 0


def command_delete(args):
    query = args.title.strip()
    if not query:
        # An empty substring would match every event in the window.
        return usage_error("delete needs a non-empty title")
    needle = query.lower()
    current = now()
    # A year either side of today; the help says so.
    triples = list_range(iso(current - timedelta(days=365)),
                         iso(current + timedelta(days=365)), args.cal)
    matches = [(cid, event) for cid, _obj, event in triples
               if event["id"] and needle in event["title"].lower()]
    if not matches:
        # Fail closed: deleting nothing on a typo should be loud, and a
        # no-match is not a usage mistake, so this stays exit 1. A
        # failure partway leaves earlier deletes done and reports the
        # backend error.
        raise RuntimeError("no events matching %r" % query)
    for cid, event in matches:
        # Delete answers with the event, or nothing at all on success;
        # either way only the exit status matters here.
        argv = [GWS.SERVICE, GWS.DELETE_EVENT,
                GWS.F_EVENT_ID, event["id"]]
        if cid:
            argv += [GWS.F_CALENDAR_ID, cid]
        run_gws(*argv)
    output = "deleted %d event(s) matching %s" % (len(matches), query)
    if args.json:
        print(json.dumps({"ok": True, "deleted": len(matches),
                          "output": output}))
    else:
        print(output)
    return 0


def command_free(args):
    """Gaps of 30 minutes or more between 08:00 and 20:00 today."""
    day = now().date()
    bounds = [
        datetime(day.year, day.month, day.day, 8, 0),
        datetime(day.year, day.month, day.day, 20, 0),
    ]
    busy = []
    triples = list_range(iso(bounds[0]), iso(bounds[1]), args.cal)
    # Declined events do not block the day, but ongoing ones do.
    for _cid, _obj, event in drop_declined(triples):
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
    parser = argparse.ArgumentParser(prog="gcal", description="Google Calendar via gwscli.")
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

    quick = commands.add_parser("quick", help="add from a short date and time guess")
    quick.add_argument("text")
    quick.set_defaults(handler=command_quick)
    add_common(quick)

    search = commands.add_parser(
        "search",
        help="search events",
        description="Search events. Without --cal this is the semantic "
                    "primary-calendar search; with --cal it matches the "
                    "title substring across the chosen calendars.",
    )
    search.add_argument("query")
    search.set_defaults(handler=command_search)
    add_common(search)

    delete = commands.add_parser(
        "delete",
        help="delete events whose title contains the text",
        description="Delete every event whose title contains TEXT, across the "
                    "selected calendars within a year either side of today, "
                    "without asking. The match is a case-insensitive "
                    "substring, so prefer a long exact title. Exits 1 when "
                    "nothing matches. gwscli can ask for approval on stdin "
                    "for deletes; this tool keeps stdin closed, so an "
                    "approval-gated delete fails with a clear error instead "
                    "of asking.",
    )
    delete.add_argument("title", help="substring of the event titles to delete")
    delete.set_defaults(handler=command_delete)
    add_common(delete)

    free = commands.add_parser("free", help="free slots of 30m or more today")
    free.set_defaults(handler=command_free)
    add_common(free)

    args = parser.parse_args(argv)
    args.cal = [str(name).strip() for name in
                getattr(args, "pre_cal", []) + getattr(args, "cal", [])]
    for name in args.cal:
        if not name:
            sys.stderr.write("gcal: --cal needs a name\n")
            return 2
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
