"""The user's day through one command: calendar events and Google to-dos.

    life today [--cal NAME] [--json]
    life week [--cal NAME] [--json]
    life next [--cal NAME] [--json]
    life calendars [--json]
    life add TITLE --when "YYYY-MM-DD HH:MM" --dur MINUTES [--repeat RULE]
                   [--cal NAME] [--json]
    life quick "Lunch with Kim tomorrow 12:00" [--cal NAME] [--json]
    life search QUERY [--cal NAME] [--json]
    life delete TITLE [--cal NAME] [--json]
    life free [--cal NAME] [--json]
    life reschedule TITLE --when "YYYY-MM-DD[ HH:MM]" [--dur MINUTES]
                          [--series] [--cal NAME] [--json]
    life tasks list [--list NAME] [--all] [--json]
    life tasks add TITLE [--for "YYYY-MM-DD[ HH:MM]"] [--due YYYY-MM-DD]
                         [--list NAME] [--json]
    life tasks complete TITLE [--list NAME] [--json]
    life tasks delete TITLE [--list NAME] [--json]
    life tasks reschedule TITLE --when "YYYY-MM-DD[ HH:MM]" [--list NAME] [--json]

--json works before or after the command. --cal repeats to name several
calendars, before or after the command and in both positions at once; add
and quick take at most one. A
--cal value is a calendar id (an email address) or a name from
`list_calendars`, resolved to an id first, and an empty --cal is a usage
mistake. Reads with no --cal cover every calendar; add and quick with no
--cal create on the primary calendar. `--list` takes one task list the same
way, by title or id. `calendars` lists what this account can see as
`summary  id`, since `--cal` takes either. `add --when` takes the absolute
`YYYY-MM-DD HH:MM` form, a relative day and time such as `tomorrow 15:00`,
or a bare time such as `18:00`, which means today at that time and tomorrow
when it already passed today: one day and one time, with no leftover text.
`--repeat` names the series kind: `daily`, `weekdays`, `weekly`, or `none`
for one event, which is the default. `quick` reads the same repeat words in
the sentence, so `yoga daily 18:00` repeats daily and the repeat words leave
the title the way `today` and `tomorrow` already do; two different repeat
words in one string is a usage mistake.

Calendar and to-dos are two backends with two vocabularies, and this tool
is the one place the user's day is asked about. An event is a block of time
with a start and an end; a to-do is a thing to do with a flexible day or a
deadline. The event commands sit at the top level, because that is what a
day question is about; the to-do commands sit under `tasks` so that one
verb never silently means two different things.

Events print one per line, `YYYY-MM-DD HH:MM-YYYY-MM-DD HH:MM  title`, with
a trailing `  [repeats]` when the event repeats.
To-dos print one per line, `[x] when  title  [repeats]`, where
`when` is the scheduled day with its time when there is one, `due DATE` for
a deadline, and `-` for a to-do with neither. With --json, a list answers
{"events": [...]}, {"tasks": [...]} or {"calendars": [...]}, a write
answers {"ok": true, ...},
and a failure answers {"error": ...}. An event's JSON carries whether it
repeats and the series id to patch for the whole series, which is the
recurring id when set and the event's own id otherwise. A to-do's JSON
also carries its task
list, whether it repeats, and its parent task id; sub-tasks come back flat,
after the top-level to-dos of their date group. Exit status is 0 when the work
finished, 1 when gwscli failed, when a policy block stopped it, or when
nothing matched a delete or a reschedule, and 2 for a usage mistake, which
never prints JSON.

Matching by title: `delete` and `tasks complete` take every match, because
that is the cleanup the user asked for, and say how many. `reschedule` moves
the earliest match from today on, because moving is about one thing; the
output names the new time, and `--series` moves the whole series by patching
its master instead of the one occurrence. A recurring task's whole
series is a delete
target too, but gwscli policy blocks `delete_task --deleteSeries`
(ACTION_BLOCKED), so the series ends by writing its recurrence an end date
and then deleting this occurrence, which is the closest the backend allows.
A finished occurrence is the exception: the backend refuses to end a series
from a completed task, so that occurrence is deleted alone and its series
keeps going.

A to-do with only a deadline keeps that kind of date, so `tasks reschedule`
moves its deadline; a clock time given with it rides on a scheduled date
beside it, which is how gwscli says to write a deadline that has a time.

`reschedule` moves one occurrence of a repeating event unless `--series` is
given, which moves the whole series to the new time with its rule untouched;
`update_event` has no repeat flag, so the series moves by patching the
master's start. An all-day event moves whole days: the
number of days is kept, `--when` says the first new day, and `--dur` is a
usage mistake there. A timed event keeps its time of day when `--when` names
only a day, and keeps its length unless `--dur` says otherwise.

`free` reads the day's events and computes the gaps of 30 minutes or more
between 08:00 and 20:00 itself; `suggest_time` wants attendee emails, which
this does not collect. Today, week and next skip events the user declined
and timed events that already started; free skips declined events but
counts ongoing ones as busy; search, delete and reschedule match declined
and started events too. search with no --cal is the primary calendar's
semantic search; with --cal it matches the title across the chosen
calendars, because `search_events` takes no calendar flag. delete and
search with --cal look a year either side of today; the primary search is
unbounded. Bounds are host-local; keep the host time zone on the calendar
zone.

Backend mapping (official gwscli, `calendar` and `tasks` services): events
read through `list_events`, which answers `recurrence` and
`recurringEventId` for a series, search through `search_events` or
`list_events`, writes through `create_event` with `--recurrenceData`,
`update_event` and `delete_event`. To-dos
read through `list_tasks` (filtered by task list, and by completion state
for --all), lists through `list_task_lists`, writes through `create_task`,
`update_task`, `complete_task` and `delete_task`. Task dates go with
--timeZone set to the host's IANA zone, because gwscli resolves them in UTC
otherwise. Reads page through every result. gwscli discovers its commands at
runtime and its output schema can change, so every gwscli flag and JSON field
this tool touches lives in GWS, and the `life` command names stay the stable
interface.

Writes can be approval-gated by Google Workspace policy. stdin stays closed
here, so an approval prompt gets end-of-file and the tool fails with the
command to run in a terminal instead of hanging. A read blocked by policy
(DLP screening, grounding) arrives as a tool-result envelope that is not the
response asked for; that is an error naming the block, never an empty list.
gwscli holds the OAuth token and is user-only; this tool never logs in. Set
it up from this host with SSH port forwarding, so the browser redirect back
to localhost reaches it (the host is headless): `gwscli auth setup
--oauth_client_file=<file>`, then `gwscli auth login --bundle=readonly`,
then `gwscli auth login <service>` once for calendar and once for tasks.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from collections import namedtuple
from datetime import datetime, timedelta


class GWS:
    """Every gwscli service, flag and JSON field this tool touches, in one place."""

    CALENDAR = "calendar"
    TASKS = "tasks"

    LIST_CALENDARS = "list_calendars"
    LIST_EVENTS = "list_events"
    SEARCH_EVENTS = "search_events"
    CREATE_EVENT = "create_event"
    UPDATE_EVENT = "update_event"
    DELETE_EVENT = "delete_event"
    LIST_TASK_LISTS = "list_task_lists"
    LIST_TASKS = "list_tasks"
    CREATE_TASK = "create_task"
    UPDATE_TASK = "update_task"
    COMPLETE_TASK = "complete_task"
    DELETE_TASK = "delete_task"

    F_CALENDAR_ID = "--calendarId"
    F_EVENT_ID = "--eventId"
    F_SUMMARY = "--summary"
    F_START = "--startTime"
    F_END = "--endTime"
    F_ALL_DAY = "--allDay"
    F_ORDER = "--orderBy"
    F_QUERY = "--query"
    F_PAGE_SIZE = "--pageSize"
    F_PAGE_TOKEN = "--pageToken"
    F_TASK_ID = "--taskId"
    F_TITLE = "--title"
    F_FILTER = "--filter"
    F_TASK_LIST_ID = "--taskListId"
    F_SCHEDULED_DATE = "--scheduledDate"
    F_SCHEDULED_TIME = "--scheduledTime"
    F_DEADLINE_DATE = "--deadlineDate"
    F_TIME_ZONE = "--timeZone"
    F_UPDATE_SERIES = "--updateSeries"
    F_RECURRENCE = "--recurrenceRule"
    F_RECURRENCE_DATA = "--recurrenceData"

    ORDER_START = "startTime"
    PAGE_EVENTS = "250"
    PAGE_TASKS = "100"
    PAGE_LISTS = "100"
    STATE_OPEN = ""
    STATE_COMPLETED = "COMPLETED"

    K_EVENTS = "events"
    K_CALENDARS = "calendars"
    K_TASKS = "tasks"
    K_LISTS = "taskLists"
    K_NEXT = "nextPageToken"
    K_ID = "id"
    K_SUMMARY = "summary"
    K_TITLE = "title"
    K_START = "start"
    K_END = "end"
    K_DATE = "date"
    K_DATETIME = "dateTime"
    K_ATTENDEES = "attendees"
    K_SELF = "self"
    K_RESPONSE = "responseStatus"
    K_COMPLETED = "completed"
    K_SCHEDULED_DATE = "scheduledDate"
    K_SCHEDULED_TIME = "scheduledTime"
    K_DEADLINE_DATE = "deadlineDate"
    K_TASK_LIST_ID = "taskListId"
    K_RECURRENCE = "recurrenceRule"
    K_RECURRENCE_LIST = "recurrence"
    K_RECURRING_ID = "recurringEventId"
    K_END_DATE = "endDate"
    K_COUNT_LIMIT = "countLimit"
    K_POSITION = "position"
    K_PARENT = "parentTaskId"
    K_STATE = "state"
    K_CONTENT = "content"
    K_TEXT = "text"
    K_IS_ERROR = "isError"
    K_ERROR = "error"
    K_CODE = "code"
    K_MESSAGE = "message"
    V_DECLINED = "declined"


DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
# A wall time inside an ISO timestamp: the date and HH:MM, no offset.
DT_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})")
QUICK_DATE_RE = re.compile(r"(\d{4}-\d{2}-\d{2})")
QUICK_TIME_RE = re.compile(r"(\d{1,2}):(\d{2})\s*([AaPp][Mm])?")
REPEAT_DAILY_RE = re.compile(r"(?i)\bevery\s+day\b|\bdaily\b")
REPEAT_WEEKDAYS_RE = re.compile(r"(?i)\bevery\s+weekday\b"
                                  r"|\bweekdays?\b")
REPEAT_WEEKLY_RE = re.compile(r"(?i)\bevery\s+week\b|\bweekly\b")
REPEAT_RULES = {
    "daily": "RRULE:FREQ=DAILY",
    "weekdays": "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
    "weekly": "RRULE:FREQ=WEEKLY",
}
REPEAT_RES = (
    ("daily", REPEAT_DAILY_RE),
    ("weekdays", REPEAT_WEEKDAYS_RE),
    ("weekly", REPEAT_WEEKLY_RE),
)

CALL_TIMEOUT = 60
DAY_START = (8, 0)
DAY_END = (20, 0)
SLOT = timedelta(minutes=30)
YEAR = 365

AUTH_WORDS = (
    "no valid cached token",
    "failed to obtain token",
    "auth login",
    "insufficient authentication scopes",
)
# The closed-stdin message this build prints ("confirmation required via
# stdin, but received empty or closed input ... [ALLOW_ONCE DENY_ONCE]"), and
# the prompt the Workspace docs show ("Allow this app to use ...?",
# "approval_choice", "allow once"), which a policy-shaped build can print.
APPROVAL_WORDS = (
    "allow this app",
    "approval_choice",
    "approval denied",
    "approval options",
    "confirmation required",
    "human-in-the-loop",
    "allow_once",
    "deny_once",
    "allow once",
)
BLOCK_WORDS = (
    "action_blocked",
    "blocked by policy",
    "policy block",
    "dlp",
    "data loss prevention",
    "grounding",
    "sensitive data",
)

_cal_cache = None
_list_cache = None


# ---- the backend, behind one door -----------------------------------------


def now():
    """Current local time; LIFE_NOW freezes it for tests."""
    override = os.environ.get("LIFE_NOW")
    if override:
        try:
            frozen = datetime.fromisoformat(override)
        except ValueError:
            raise RuntimeError("bad LIFE_NOW %r" % override)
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


def timeout():
    """Seconds one backend call may take; LIFE_TIMEOUT shortens it for tests."""
    raw = os.environ.get("LIFE_TIMEOUT", "").strip()
    if not raw:
        return CALL_TIMEOUT
    try:
        limit = float(raw)
    except ValueError:
        raise RuntimeError("bad LIFE_TIMEOUT %r" % raw)
    if limit <= 0:
        raise RuntimeError("bad LIFE_TIMEOUT %r" % raw)
    return limit


def service(command):
    """The gwscli service a command line names."""
    return command[1] if len(command) > 2 else GWS.CALENDAR


def action(command):
    """The gwscli action a command line names."""
    return command[2] if len(command) > 2 else "this action"


def run(*argv):
    """Run the backend and return its stdout, else raise.

    The one choke point that runs the backend. stdin stays closed so a
    human-in-the-loop prompt can never hang the tool, one call may take
    `timeout()` seconds, and every failure leaves here as one sentence.
    """
    command = [binary(), *argv]
    limit = timeout()
    try:
        proc = subprocess.run(
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            text=True,
            timeout=limit,
        )
    except OSError as exc:
        raise RuntimeError("could not run gwscli: %s" % exc) from exc
    except subprocess.TimeoutExpired:
        raise RuntimeError("gwscli timed out after %gs" % limit)
    if proc.returncode != 0:
        raise RuntimeError(failure(proc, command))
    return proc.stdout


def describe_error(answer):
    """The readable reason in a gwscli error answer, or "".

    A payload is a tool-result envelope with a `content` list of text parts,
    an `error` object with a code and a message, or text that holds either
    as JSON. All three arrive in practice, so all three are read here.
    """
    if isinstance(answer, str):
        text = answer.strip()
        if text.startswith("{"):
            try:
                return describe_error(json.loads(text))
            except json.JSONDecodeError:
                pass
        return " ".join(text.split())
    if not isinstance(answer, dict):
        return ""
    parts = []
    error = answer.get(GWS.K_ERROR)
    if isinstance(error, dict):
        code = str(error.get(GWS.K_CODE, "") or "")
        message = str(error.get(GWS.K_MESSAGE, "") or "")
        parts.append(" ".join(part for part in (code, message) if part))
    elif error:
        parts.append(str(error))
    content = answer.get(GWS.K_CONTENT)
    for item in content if isinstance(content, list) else []:
        if isinstance(item, dict) and item.get(GWS.K_TEXT):
            parts.append(describe_error(str(item[GWS.K_TEXT])))
    return " ".join(part for part in parts if part).strip()


def reason_error(text):
    """A failure sentence, naming a policy block when the backend says so."""
    detail = " ".join(str(text or "").split())
    lower = detail.lower()
    if any(word in lower for word in BLOCK_WORDS):
        return "gwscli blocked this by policy: %s" % (detail or "no reason given")
    return detail[:400] or "gwscli failed"


def failure(proc, command):
    """One sentence for a backend call that exited non-zero."""
    blob = (proc.stderr + "\n" + proc.stdout).lower()
    if any(word in blob for word in AUTH_WORDS):
        return ("gwscli needs auth; run `gwscli auth login --bundle=readonly` "
                "then `gwscli auth login %s`" % service(command))
    if any(word in blob for word in APPROVAL_WORDS):
        return ("gwscli needs approval for %s and stdin is closed; run "
                "`gwscli %s` in a terminal to approve it, then retry"
                % (action(command), " ".join(command[1:])))
    detail = ""
    for stream in (proc.stderr, proc.stdout):
        try:
            detail = describe_error(json.loads(stream))
        except json.JSONDecodeError:
            detail = ""
        if detail:
            break
    if not detail:
        # The last stderr line reads better than the first for CLI errors.
        lines = [line for line in proc.stderr.splitlines() if line.strip()]
        detail = " ".join(lines[-1].split()) if lines else "gwscli failed"
    return reason_error(detail)


def envelope_text(answer):
    """The text parts of a tool-result envelope, as one line."""
    parts = []
    content = answer.get(GWS.K_CONTENT)
    for item in content if isinstance(content, list) else []:
        if isinstance(item, dict) and item.get(GWS.K_TEXT):
            parts.append(str(item[GWS.K_TEXT]).strip())
    return " ".join(part for part in parts if part)


def parsed(body):
    """A backend answer as its JSON object, or an error.

    gwscli answers a successful read or write with the response object
    itself. A blocked or failed call can answer with a tool-result envelope
    instead, even with exit status 0, so an envelope is unwrapped and an
    error inside one is raised here: it must never be mistaken for an empty
    result further up.
    """
    try:
        data = json.loads(body)
    except json.JSONDecodeError as exc:
        raise RuntimeError("gwscli returned malformed JSON: %s" % exc) from exc
    if not isinstance(data, dict):
        raise RuntimeError("gwscli returned malformed JSON: expected an object")
    if data.get(GWS.K_IS_ERROR):
        raise RuntimeError(reason_error(describe_error(data)))
    if GWS.K_CONTENT in data:
        data = unwrap(data)
    if data.get(GWS.K_IS_ERROR) or GWS.K_ERROR in data:
        raise RuntimeError(reason_error(describe_error(data)))
    return data


def payload(*argv):
    """The backend's JSON object for one call, or an error."""
    return parsed(run(*argv))


def accept(*argv):
    """A write's answer, tolerating an empty body but never an error one.

    A delete answers with the deleted row, or with nothing at all on
    success, so only the exit status and a blocked envelope matter here.
    """
    body = run(*argv)
    if not body.strip():
        return {}
    return parsed(body)


def unwrap(data):
    """The response inside a tool-result envelope."""
    text = envelope_text(data)
    if not text:
        reason = reason_error(describe_error(data))
        raise RuntimeError(reason or "gwscli answered with an empty envelope")
    try:
        inner = json.loads(text)
    except json.JSONDecodeError:
        raise RuntimeError(reason_error(text))
    if not isinstance(inner, dict):
        raise RuntimeError(reason_error(text))
    return inner


def listed(data, key):
    """The list under KEY, or an error naming what came back instead."""
    chunk = data.get(key)
    if not isinstance(chunk, list):
        detail = describe_error(data)
        shape = detail or ("no %s in the response" % key)
        raise RuntimeError(
            reason_error("gwscli returned no %s: %s" % (key, shape)))
    return chunk


def fetch(argv, key, missing_ok=False):
    """Every page of a list-shaped response as one list.

    A missing KEY is an error naming what came back instead, because a
    blocked or malformed read must never look empty. Callers that know the
    backend omits KEY for a real empty result pass missing_ok.
    """
    items = []
    seen = set()
    token = None
    while True:
        page = list(argv)
        if token:
            page += [GWS.F_PAGE_TOKEN, token]
        data = payload(*page)
        if missing_ok and key not in data:
            chunk = []
        else:
            chunk = listed(data, key)
        items.extend(chunk)
        token = data.get(GWS.K_NEXT)
        if not token:
            return items
        if not isinstance(token, str):
            raise RuntimeError("gwscli returned malformed JSON: page token")
        if token in seen:
            raise RuntimeError("gwscli repeated a page token; giving up")
        seen.add(token)


# ---- time -----------------------------------------------------------------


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


def moment(value):
    """A start or end as a datetime, or None when it does not parse."""
    for shape in ("%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(value, shape)
        except (TypeError, ValueError):
            pass
    return None


def parse_absolute_when(value):
    """A `--when` value as an absolute datetime, or None."""
    try:
        return datetime.strptime(str(value).strip(), "%Y-%m-%d %H:%M")
    except (TypeError, ValueError):
        return None


def strip_quick_words(text):
    """TEXT without the date, time and day words quick reads."""
    text = QUICK_DATE_RE.sub(" ", text)
    text = QUICK_TIME_RE.sub(" ", text)
    text = re.sub(r"(?i)\btomorrow\b|\btoday\b", " ", text)
    return re.sub(r"\s+", " ", text).strip(" -,.")


Guess = namedtuple(
    "Guess", "day day_named clock time_written bad_date nine_oclock")


def guess(text, current):
    """A Guess from a short date/time phrase.

    day is the written date, today or tomorrow; day_named says one of
    those was written. clock is (hour, minute) when the written time
    exists, and time_written says an HH:MM token was there at all.
    bad_date says a written date does not exist. nine_oclock says a day
    with no time defaults to 09:00, which today alone does not: the next
    hour is better than a time already past.
    """
    lower = text.lower()
    date_hit = QUICK_DATE_RE.search(text)
    tomorrow = "tomorrow" in lower
    day_named = date_hit is not None or tomorrow or "today" in lower
    bad_date = False
    day = None
    if date_hit:
        try:
            day = datetime.strptime(date_hit.group(1), "%Y-%m-%d").date()
        except ValueError:
            bad_date = True
    if day is None:
        if tomorrow:
            day = (current + timedelta(days=1)).date()
        else:
            day = current.date()
    time_hit = QUICK_TIME_RE.search(text)
    clock = None
    if time_hit:
        hour = int(time_hit.group(1))
        minute = int(time_hit.group(2))
        meridiem = (time_hit.group(3) or "").lower()
        if meridiem == "pm" and hour < 12:
            hour += 12
        if meridiem == "am" and hour == 12:
            hour = 0
        if hour <= 23 and minute <= 59:
            clock = (hour, minute)
    return Guess(day, day_named, clock, time_hit is not None, bad_date,
                 date_hit is not None or tomorrow)


def guess_start(text, current):
    """The datetime quick guesses from TEXT, the way it always has."""
    found = guess(text, current)
    if found.clock is not None:
        start = datetime(found.day.year, found.day.month, found.day.day,
                         *found.clock)
        if not found.day_named and start <= current:
            start += timedelta(days=1)
        return start
    if found.nine_oclock or (found.time_written and found.day_named):
        return datetime(found.day.year, found.day.month, found.day.day, 9, 0)
    return current.replace(minute=0, second=0,
                           microsecond=0) + timedelta(hours=1)


def parse_add_when(value):
    """An `add --when` value as a datetime, or None.

    The absolute `YYYY-MM-DD HH:MM` form wins. Otherwise this is quick's
    words, restricted to one day (YYYY-MM-DD, today, tomorrow) and one
    time, or to one bare time, which means today at that time and
    tomorrow when it already passed. Leftover text, a repeated day or
    time, or a date mixed with today/tomorrow is a usage mistake, so a
    bad date never writes anything.
    """
    absolute = parse_absolute_when(value)
    if absolute is not None:
        return absolute
    text = str(value or "").strip()
    found = guess(text, now())
    if found.bad_date:
        return None
    if not found.day_named:
        # A bare time means today at that time, tomorrow past it.
        if (found.time_written and found.clock is not None
                and len(QUICK_TIME_RE.findall(text)) == 1
                and not QUICK_DATE_RE.search(text)):
            lower = text.lower()
            if "today" not in lower and "tomorrow" not in lower:
                cleaned = re.sub(r"(?i)\bat\b", " ", text)
                if not strip_quick_words(cleaned):
                    current = now()
                    start = datetime(current.year, current.month,
                                     current.day, *found.clock)
                    if start <= current:
                        start += timedelta(days=1)
                    return start
        return None
    if (not found.time_written or found.clock is None):
        return None
    if len(QUICK_DATE_RE.findall(text)) > 1:
        return None
    if len(QUICK_TIME_RE.findall(text)) != 1:
        return None
    lower = text.lower()
    if QUICK_DATE_RE.search(text) and ("today" in lower or "tomorrow" in lower):
        return None
    if "today" in lower and "tomorrow" in lower:
        return None
    # "tomorrow at 15:00" is how people say it; "at" is not leftover text.
    if strip_quick_words(re.sub(r"(?i)\bat\b", " ", text)):
        return None
    return datetime(found.day.year, found.day.month, found.day.day,
                    *found.clock)


def parse_day(value):
    """A date as `YYYY-MM-DD`, or None."""
    text = str(value or "").strip()
    if not DATE_RE.match(text):
        return None
    try:
        return datetime.strptime(text, "%Y-%m-%d").date()
    except ValueError:
        return None


def parse_slot(value):
    """`YYYY-MM-DD[ HH:MM]` as (datetime, time given), or None."""
    when = parse_absolute_when(value)
    if when is not None:
        return when, True
    day = parse_day(value)
    if day is None:
        return None
    return datetime(day.year, day.month, day.day), False


def iso(moment_):
    """A datetime as local ISO without offset, the shape gwscli reads."""
    return moment_.strftime("%Y-%m-%dT%H:%M:%S")


def zone():
    """The host's IANA time zone name, or "" when it cannot be named.

    gwscli resolves task dates in UTC unless told otherwise, so this is
    passed with every task date. TZ wins when it names a zone; otherwise
    the /etc/localtime symlink into the zoneinfo database does.
    """
    name = os.environ.get("TZ", "").strip().lstrip(":")
    if name and not name.startswith("/") and re.match(r"^[A-Za-z]", name):
        return name
    target = os.path.realpath("/etc/localtime")
    marker = "/zoneinfo/"
    if marker in target:
        return target.split(marker, 1)[1]
    return ""


# ---- events ---------------------------------------------------------------


def norm_event(obj, calendar):
    """A gwscli event as {start, end, title, calendar, id, repeats, series}."""
    if not isinstance(obj, dict):
        return {"start": "", "end": "", "title": "",
                "calendar": calendar, "id": "",
                "repeats": False, "series": ""}
    eid = str(obj.get(GWS.K_ID, "") or "")
    repeats = bool(obj.get(GWS.K_RECURRENCE_LIST)
                     or obj.get(GWS.K_RECURRING_ID))
    series = str(obj.get(GWS.K_RECURRING_ID, "") or "") or eid
    return {
        "start": endpoint(obj.get(GWS.K_START)),
        "end": endpoint(obj.get(GWS.K_END)),
        "title": str(obj.get(GWS.K_SUMMARY, "") or ""),
        "calendar": calendar,
        "id": eid,
        "repeats": repeats,
        "series": series,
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
        items = fetch([GWS.CALENDAR, GWS.LIST_CALENDARS,
                       GWS.F_PAGE_SIZE, GWS.PAGE_EVENTS], GWS.K_CALENDARS)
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
    return [by_key.get(str(name).lower(), (name, name)) for name in cal]


def events(start_iso, end_iso, cal):
    """(calendar id, raw event, event dict) triples across the calendars."""
    triples = []
    for label, cid in resolve_cals(cal):
        argv = [GWS.CALENDAR, GWS.LIST_EVENTS,
                GWS.F_START, start_iso, GWS.F_END, end_iso,
                GWS.F_ORDER, GWS.ORDER_START,
                GWS.F_PAGE_SIZE, GWS.PAGE_EVENTS]
        if cid:
            argv += [GWS.F_CALENDAR_ID, cid]
        # gwscli leaves "events" out of an empty day's answer.
        for obj in fetch(argv, GWS.K_EVENTS, missing_ok=True):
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


def day_start(day):
    """The datetime at 00:00 of a date."""
    return datetime(day.year, day.month, day.day)


def agenda(days, cal):
    """This many days of agenda starting today, as event dicts."""
    start = day_start(now().date())
    triples = events(iso(start), iso(start + timedelta(days=days)), cal)
    kept = drop_started(drop_declined(triples))
    return [event for _cid, _obj, event in kept]


def show_events(events_, as_json):
    if as_json:
        print(json.dumps({"events": events_}, indent=1))
        return
    for event in events_:
        when = event["start"]
        if event["start"] and event["end"]:
            when = "%s-%s" % (event["start"], event["end"])
        line = (("%s  %s" % (when, event["title"])).strip())
        if event.get("repeats"):
            line = (line + "  [repeats]").strip()
        print(line)


def matches(triples, needle):
    """The triples whose event title holds the needle, case-insensitively."""
    return [triple for triple in triples
            if triple[2]["id"] and needle in triple[2]["title"].lower()]


def create_event(title, start, end, cal, repeat="none"):
    """Create one event; return its id."""
    argv = [GWS.CALENDAR, GWS.CREATE_EVENT,
            GWS.F_SUMMARY, title,
            GWS.F_START, iso(start), GWS.F_END, iso(end)]
    if cal:
        _label, cid = resolve_cals([cal])[0]
        if cid:
            argv += [GWS.F_CALENDAR_ID, cid]
    if repeat != "none":
        argv += [GWS.F_RECURRENCE_DATA, REPEAT_RULES[repeat]]
    return str(payload(*argv).get(GWS.K_ID, "") or "")


def parse_quick(text):
    """A quick-add string as (title, start, end, repeat).

    Reads an optional date, an optional time, today and tomorrow, and
    one repeat kind: daily, weekdays or weekly with their every forms.
    The start is 30 minutes at the usual guess, and every matched token
    leaves the title. Two kinds in one string is a usage mistake.
    """
    found = [(name, exp) for name, exp in REPEAT_RES
             if exp.search(text)]
    if len(found) > 1:
        raise ValueError("two repeat words")
    repeat = found[0][0] if found else "none"
    current = now()
    start = guess_start(text, current)
    end = start + SLOT
    words = text
    for _name, exp in REPEAT_RES:
        words = exp.sub(" ", words)
    title = strip_quick_words(words)
    if not title:
        title = re.sub(r"\s+", " ", words).strip(" -,.")
    if not title:
        title = text.strip()
    return title, start, end, repeat


# ---- to-dos ---------------------------------------------------------------


def task_lists():
    """(by_key, ordered) from list_task_lists, cached per run.

    by_key maps every lowercased id and title to (title, id); ordered is
    the same pairs in server order.
    """
    global _list_cache
    if _list_cache is None:
        data = payload(GWS.TASKS, GWS.LIST_TASK_LISTS,
                       GWS.F_PAGE_SIZE, GWS.PAGE_LISTS)
        by_key = {}
        ordered = []
        for item in listed(data, GWS.K_LISTS):
            if not isinstance(item, dict):
                continue
            cid = str(item.get(GWS.K_ID, ""))
            title = str(item.get(GWS.K_TITLE, "") or cid)
            if not cid:
                continue
            ordered.append((title, cid))
            by_key[cid.lower()] = (title, cid)
            if title:
                by_key.setdefault(title.lower(), (title, cid))
        _list_cache = (by_key, ordered)
    return _list_cache


def resolve_list(name):
    """A --list value as (title, id); "" asks for every list."""
    text = str(name or "").strip()
    if not text:
        return "", ""
    by_key, _ordered = task_lists()
    return by_key.get(text.lower(), (text, text))


def norm_task(obj, listing):
    """A gwscli task as {title, when, due, list, id, done, repeats, parent}."""
    when = str(obj.get(GWS.K_SCHEDULED_DATE, "") or "")
    clock = str(obj.get(GWS.K_SCHEDULED_TIME, "") or "")[:5]
    if when and clock:
        when = "%s %s" % (when, clock)
    return {
        "title": str(obj.get(GWS.K_TITLE, "") or ""),
        "when": when,
        "due": str(obj.get(GWS.K_DEADLINE_DATE, "") or ""),
        "list": listing,
        "id": str(obj.get(GWS.K_ID, "") or ""),
        "done": bool(obj.get(GWS.K_COMPLETED)),
        "repeats": bool(obj.get(GWS.K_RECURRENCE)),
        "parent": str(obj.get(GWS.K_PARENT, "") or ""),
    }


def task_sort_key(row):
    """Done last, then scheduled days, then deadlines, then the app's order.

    Positions are only meaningful among siblings, so a sub-task sorts under
    its parent id instead of interleaving with the top-level to-dos.
    """
    _cid, raw, task = row
    when = task["when"]
    if when:
        group = 0
        day = when[:10]
        clock = when[11:]
    elif task["due"]:
        group = 1
        day = task["due"]
        clock = ""
    else:
        group = 2
        day = ""
        clock = ""
    position = raw.get(GWS.K_POSITION)
    parent = task["parent"]
    return (1 if task["done"] else 0, group, day, clock, task["list"],
            1 if parent else 0, parent,
            position if isinstance(position, int) else 0, task["title"])


def task_rows(state, list_id):
    """(task list id, raw task, task dict) rows for one completion state.

    gwscli returns uncompleted tasks unless the filter asks for COMPLETED,
    so STATE_OPEN sends no state filter, --all reads both states, and this
    is one state per call.
    """
    flt = {}
    if state:
        flt[GWS.K_STATE] = state
    if list_id:
        flt[GWS.K_TASK_LIST_ID] = list_id
    argv = [GWS.TASKS, GWS.LIST_TASKS, GWS.F_PAGE_SIZE, GWS.PAGE_TASKS]
    if flt:
        argv += [GWS.F_FILTER, json.dumps(flt)]
    labels = {cid: title for title, cid in task_lists()[1]}
    rows = []
    for obj in fetch(argv, GWS.K_TASKS):
        if not isinstance(obj, dict):
            continue
        cid = str(obj.get(GWS.K_TASK_LIST_ID, "") or list_id or "")
        rows.append((cid, obj, norm_task(obj, labels.get(cid, cid))))
    rows.sort(key=task_sort_key)
    return rows


def matching_tasks(rows, needle):
    """The rows whose title holds the needle, case-insensitively."""
    return [row for row in rows
            if row[2]["id"] and needle in row[2]["title"].lower()]


def show_tasks(rows, as_json):
    tasks = [task for _cid, _raw, task in rows]
    if as_json:
        print(json.dumps({"tasks": tasks}, indent=1))
        return
    if not tasks:
        print("no tasks")
        return
    for task in tasks:
        when = task["when"]
        if not when:
            when = "due %s" % task["due"] if task["due"] else "-"
        line = "%s%s  %s" % ("[x] " if task["done"] else "", when,
                            task["title"])
        if task["repeats"]:
            line += "  [repeats]"
        print(line)


def end_series(raw, task):
    """End-date a repeating task's series; return the occurrence id to delete.

    `delete_task --deleteSeries` is policy-blocked (ACTION_BLOCKED), so the
    series ends by writing an end date onto its recurrence and deleting this
    one occurrence, which a plain `delete_task` does. `update_task` answers
    with the current occurrence, whose id can differ from the one asked for,
    so the answer decides what to delete.
    """
    rule = dict(raw.get(GWS.K_RECURRENCE) or {})
    rule.pop(GWS.K_COUNT_LIMIT, None)
    rule[GWS.K_END_DATE] = str(raw.get(GWS.K_SCHEDULED_DATE, "") or "") \
        or now().date().isoformat()
    argv = [GWS.TASKS, GWS.UPDATE_TASK,
            GWS.F_TASK_ID, task["id"],
            GWS.F_UPDATE_SERIES,
            GWS.F_RECURRENCE, json.dumps(rule)]
    data = payload(*argv)
    return str(data.get(GWS.K_ID, "") or "") or task["id"]


# ---- reporting ------------------------------------------------------------


def report(as_json, answer, text):
    """One write, in the shape the caller asked for."""
    if as_json:
        print(json.dumps(answer))
        return
    print(text)


def usage_error(message):
    sys.stderr.write("life: %s\n" % message)
    return 2


# ---- event commands -------------------------------------------------------


def show_agenda(days, cal, as_json):
    found = agenda(days, cal)
    if not found and not as_json:
        print("nothing scheduled")
        return
    show_events(found, as_json)


def command_today(args):
    show_agenda(1, args.cal, args.json)
    return 0


def command_week(args):
    show_agenda(7, args.cal, args.json)
    return 0


def command_calendars(args):
    _by_key, ordered = cal_table()
    if args.json:
        print(json.dumps({"calendars": [
            {"summary": summary, "id": cid} for summary, cid in ordered]},
            indent=1))
        return 0
    for summary, cid in ordered:
        print("%s  %s" % (summary, cid))
    return 0


def command_next(args):
    current = now()
    triples = events(iso(current), iso(current + timedelta(days=7)), args.cal)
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


def command_add(args):
    if not args.title.strip():
        # An empty title would create a junk event in Google.
        return usage_error("add needs a non-empty title")
    if len(args.cal) > 1:
        return usage_error("add takes at most one --cal")
    start = parse_add_when(args.when)
    if start is None:
        return usage_error(
            'bad --when %r; want "YYYY-MM-DD HH:MM",'
            ' "tomorrow 15:00" or "18:00"' % args.when)
    try:
        end = start + timedelta(minutes=args.dur)
    except OverflowError:
        return usage_error("--dur %d is too large" % args.dur)
    cal = args.cal[0] if args.cal else ""
    created = create_event(args.title, start, end, cal,
                           args.repeat)
    output = "added %s" % args.title
    report(args.json, {"ok": True, "id": created, "output": output},
           output)
    return 0


def command_quick(args):
    if not args.text.strip():
        return usage_error("quick needs non-empty text")
    if len(args.cal) > 1:
        return usage_error("quick takes at most one --cal")
    try:
        title, start, end, repeat = parse_quick(args.text)
    except OverflowError:
        return usage_error("quick cannot place %r on the calendar"
                           % args.text)
    except ValueError:
        return usage_error("quick takes at most one repeat word")
    cal = args.cal[0] if args.cal else ""
    created = create_event(title, start, end, cal, repeat)
    output = "added %s" % title
    report(args.json, {"ok": True, "id": created, "output": output},
           output)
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
        triples = events(iso(current - timedelta(days=YEAR)),
                         iso(current + timedelta(days=YEAR)), args.cal)
        found = [event for _cid, _obj, event in triples
                 if needle in event["title"].lower()]
        found.sort(key=lambda event: (event["start"], event["title"]))
    else:
        items = fetch([GWS.CALENDAR, GWS.SEARCH_EVENTS,
                       GWS.F_QUERY, query], GWS.K_EVENTS)
        found = [norm_event(obj, "") for obj in items]
        found.sort(key=lambda event: (event["start"], event["title"]))
    show_events(found, args.json)
    return 0


def command_delete(args):
    query = args.title.strip()
    if not query:
        # An empty substring would match every event in the window.
        return usage_error("delete needs a non-empty title")
    current = now()
    # A year either side of today; the help says so.
    triples = events(iso(current - timedelta(days=YEAR)),
                     iso(current + timedelta(days=YEAR)), args.cal)
    found = matches(triples, query.lower())
    if not found:
        # Fail closed: deleting nothing on a typo should be loud, and a
        # no-match is not a usage mistake, so this stays exit 1. A
        # failure partway leaves earlier deletes done and reports the
        # backend error.
        raise RuntimeError("no events matching %r" % query)
    for cid, _obj, event in found:
        argv = [GWS.CALENDAR, GWS.DELETE_EVENT, GWS.F_EVENT_ID, event["id"]]
        if cid:
            argv += [GWS.F_CALENDAR_ID, cid]
        accept(*argv)
    output = "deleted %d event(s) matching %s" % (len(found), query)
    report(args.json, {"ok": True, "deleted": len(found), "output": output},
           output)
    return 0


def command_free(args):
    """Gaps of 30 minutes or more between 08:00 and 20:00 today."""
    day = now().date()
    bounds = [
        datetime(day.year, day.month, day.day, *DAY_START),
        datetime(day.year, day.month, day.day, *DAY_END),
    ]
    busy = []
    triples = events(iso(bounds[0]), iso(bounds[1]), args.cal)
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
        if start - cursor >= SLOT:
            free.append((cursor, start))
        cursor = max(cursor, end)
    if bounds[1] - cursor >= SLOT:
        free.append((cursor, bounds[1]))
    slots = [
        {
            "start": start.strftime("%Y-%m-%d %H:%M"),
            "end": end.strftime("%Y-%m-%d %H:%M"),
            "title": "free",
            "calendar": "",
            "id": "",
            "repeats": False,
            "series": "",
        }
        for start, end in free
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


def command_reschedule(args):
    title = args.title.strip()
    if not title:
        return usage_error("reschedule needs a non-empty title")
    if len(args.cal) > 1:
        return usage_error("reschedule takes at most one --cal")
    slot = parse_slot(args.when)
    if slot is None:
        # A bare time re-times to today at that time, tomorrow
        # past it, the way `add --when` reads it.
        bare = parse_add_when(args.when)
        if bare is not None:
            slot = (bare, True)
    if slot is None:
        return usage_error('bad --when %r; want "YYYY-MM-DD[ HH:MM]"'
                           ' or "HH:MM"' % args.when)
    moved, timed = slot
    first = day_start(now().date())
    triples = events(iso(first), iso(first + timedelta(days=YEAR)), args.cal)
    found = matches(triples, title.lower())
    if not found:
        raise RuntimeError("no events matching %r in the next year" % title)
    # Moving is about one thing: the earliest match from today on. The
    # output names the new time, and --json carries the id. With
    # --series the master's start moves, so the whole series re-times
    # with its rule untouched; without it one occurrence moves.
    cid, _obj, event = found[0]
    if args.series and not event.get("repeats"):
        return usage_error("%s does not repeat; move it without"
                           " --series" % event["title"])
    target = event["series"] if args.series else event["id"]
    argv = [GWS.CALENDAR, GWS.UPDATE_EVENT, GWS.F_EVENT_ID, target]
    if cid:
        argv += [GWS.F_CALENDAR_ID, cid]
    if DATE_RE.match(event["start"] or ""):
        if args.dur is not None:
            return usage_error("--dur does not apply to an all-day event")
        begun = parse_day(event["start"])
        if begun is None:
            raise RuntimeError("could not read the start of %r"
                               % event["title"])
        finish = parse_day(event["end"]) or begun + timedelta(days=1)
        span = max((finish - begun).days, 1)
        day = moved.date()
        try:
            last = day + timedelta(days=span)
        except (OverflowError, ValueError):
            return usage_error("--when %r leaves no room for %r"
                               % (args.when, event["title"]))
        argv += [GWS.F_START, day.isoformat(),
                 GWS.F_END, last.isoformat(),
                 GWS.F_ALL_DAY]
        output = "moved %s to %s" % (event["title"], day.isoformat())
    else:
        begin, finish = moment(event["start"]), moment(event["end"])
        if not timed and begin is not None:
            moved = moved.replace(hour=begin.hour, minute=begin.minute)
        try:
            if args.dur is not None:
                end = moved + timedelta(minutes=args.dur)
            elif begin is not None and finish is not None:
                end = moved + (finish - begin)
            else:
                end = moved + SLOT
        except (OverflowError, ValueError):
            if args.dur is not None:
                return usage_error(
                    "--when %r with --dur %d runs past the calendar"
                    % (args.when, args.dur))
            return usage_error("--when %r leaves no room for %r"
                               % (args.when, event["title"]))
        argv += [GWS.F_START, iso(moved), GWS.F_END, iso(end)]
        output = "moved %s to %s" % (event["title"],
                                     moved.strftime("%Y-%m-%d %H:%M"))
    payload(*argv)
    report(args.json, {"ok": True, "id": target, "output": output},
           output)
    return 0


# ---- to-do commands -------------------------------------------------------


def command_tasks_list(args):
    _label, cid = resolve_list(args.list)
    rows = task_rows(GWS.STATE_OPEN, cid)
    if args.all:
        rows += task_rows(GWS.STATE_COMPLETED, cid)
        rows.sort(key=task_sort_key)
    show_tasks(rows, args.json)
    return 0


def command_tasks_add(args):
    title = args.title.strip()
    if not title:
        return usage_error("tasks add needs a non-empty title")
    slot = None
    if args.scheduled is not None:
        slot = parse_slot(args.scheduled)
        if slot is None:
            return usage_error('bad --for %r; want "YYYY-MM-DD[ HH:MM]"'
                               % args.scheduled)
    due = None
    if args.due is not None:
        due = parse_day(args.due)
        if due is None:
            return usage_error('bad --due %r; want "YYYY-MM-DD"' % args.due)
    _label, cid = resolve_list(args.list)
    argv = [GWS.TASKS, GWS.CREATE_TASK, GWS.F_TITLE, title]
    if cid:
        argv += [GWS.F_TASK_LIST_ID, cid]
    if slot is not None:
        when, timed = slot
        argv += [GWS.F_SCHEDULED_DATE, when.strftime("%Y-%m-%d")]
        if timed:
            argv += [GWS.F_SCHEDULED_TIME, when.strftime("%H:%M:00")]
    if due:
        argv += [GWS.F_DEADLINE_DATE, due.isoformat()]
    if slot is not None or due is not None:
        name = zone()
        if name:
            argv += [GWS.F_TIME_ZONE, name]
    created = str(payload(*argv).get(GWS.K_ID, "") or "")
    output = "added %s" % title
    report(args.json, {"ok": True, "id": created, "output": output}, output)
    return 0


def command_tasks_complete(args):
    query = args.title.strip()
    if not query:
        return usage_error("tasks complete needs a non-empty title")
    _label, cid = resolve_list(args.list)
    found = matching_tasks(task_rows(GWS.STATE_OPEN, cid), query.lower())
    if not found:
        raise RuntimeError("no tasks matching %r" % query)
    for _cid, _raw, task in found:
        accept(GWS.TASKS, GWS.COMPLETE_TASK, GWS.F_TASK_ID, task["id"])
    output = "completed %d task(s) matching %s" % (len(found), query)
    report(args.json, {"ok": True, "completed": len(found), "output": output},
           output)
    return 0


def command_tasks_delete(args):
    query = args.title.strip()
    if not query:
        return usage_error("tasks delete needs a non-empty title")
    _label, cid = resolve_list(args.list)
    # Deleting finds finished to-dos too: cleaning one up after ticking it
    # off is the same request, and a miss here would read as a typo.
    rows = (task_rows(GWS.STATE_OPEN, cid)
            + task_rows(GWS.STATE_COMPLETED, cid))
    found = matching_tasks(rows, query.lower())
    if not found:
        raise RuntimeError("no tasks matching %r" % query)
    ended = 0
    for _cid, raw, task in found:
        target = task["id"]
        if task["repeats"] and not task["done"]:
            target = end_series(raw, task)
            ended += 1
        accept(GWS.TASKS, GWS.DELETE_TASK, GWS.F_TASK_ID, target)
    output = "deleted %d task(s) matching %s" % (len(found), query)
    if ended:
        output += " and ended %d repeating series" % ended
    answer = {"ok": True, "deleted": len(found), "output": output}
    if ended:
        answer["ended"] = ended
    report(args.json, answer, output)
    return 0


def command_tasks_reschedule(args):
    query = args.title.strip()
    if not query:
        return usage_error("tasks reschedule needs a non-empty title")
    slot = parse_slot(args.when)
    if slot is None:
        return usage_error('bad --when %r; want "YYYY-MM-DD[ HH:MM]"'
                           % args.when)
    when, timed = slot
    _label, cid = resolve_list(args.list)
    found = matching_tasks(task_rows(GWS.STATE_OPEN, cid), query.lower())
    if not found:
        raise RuntimeError("no tasks matching %r" % query)
    # Moving is about one thing: the first match in reading order.
    _cid, _raw, task = found[0]
    day = when.strftime("%Y-%m-%d")
    clock = when.strftime("%H:%M:00")
    scheduled, deadline = bool(task["when"]), bool(task["due"])
    argv = [GWS.TASKS, GWS.UPDATE_TASK, GWS.F_TASK_ID, task["id"]]
    # Every date kind the to-do already has moves with it, so no stale day
    # is left behind. A to-do with only a deadline keeps its deadline,
    # which gwscli updates in place, and a clock time given with it rides
    # on a scheduled date beside the deadline, the way gwscli asks for a
    # deadline that has a time.
    if scheduled or timed or not deadline:
        argv += [GWS.F_SCHEDULED_DATE, day]
        if timed:
            argv += [GWS.F_SCHEDULED_TIME, clock]
    if deadline:
        argv += [GWS.F_DEADLINE_DATE, day]
    if deadline and not scheduled:
        output = "moved %s's deadline to %s" % (task["title"], day)
        if timed:
            output += ", reminder at %s" % when.strftime("%H:%M")
    elif deadline:
        output = "moved %s to %s and its deadline" % (
            task["title"],
            when.strftime("%Y-%m-%d %H:%M" if timed else "%Y-%m-%d"))
    else:
        output = "moved %s to %s" % (
            task["title"],
            when.strftime("%Y-%m-%d %H:%M" if timed else "%Y-%m-%d"))
    name = zone()
    if name:
        argv += [GWS.F_TIME_ZONE, name]
    payload(*argv)
    report(args.json, {"ok": True, "id": task["id"], "output": output}, output)
    return 0


# ---- the command line -----------------------------------------------------


def positive_int(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a whole number of minutes")
    if number <= 0:
        raise argparse.ArgumentTypeError("must be above zero")
    return number


def add_common(sub):
    """--json after the command; SUPPRESS keeps the global value."""
    sub.add_argument("--json", action="store_true",
                     default=argparse.SUPPRESS,
                     help="print machine-readable output")
    sub.add_argument("--cal", action="append", default=argparse.SUPPRESS,
                     metavar="NAME",
                     help="only this calendar; repeat for several")


def add_json(sub):
    sub.add_argument("--json", action="store_true",
                     default=argparse.SUPPRESS,
                     help="print machine-readable output")


def add_list(sub):
    sub.add_argument("--list", metavar="NAME",
                     help="only this task list (a title or an id)")


def build_parser():
    parser = argparse.ArgumentParser(
        prog="life",
        description="Calendar events and to-dos through gwscli.",
    )
    parser.add_argument("--json", action="store_true",
                        help="print machine-readable output")
    parser.add_argument("--cal", action="append", default=argparse.SUPPRESS,
                        dest="pre_cal", metavar="NAME",
                        help="only this calendar; repeat to name several")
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

    cals = commands.add_parser("calendars",
                               help="list the available calendars")
    cals.set_defaults(handler=command_calendars)
    add_json(cals)

    add = commands.add_parser(
        "add", help="add a detailed event, once or repeating",
        description="Add an event. --when takes YYYY-MM-DD HH:MM, "
                    "tomorrow 15:00, or a bare 18:00 for today at that "
                    "time, tomorrow past it. --repeat writes the series: "
                    "daily, weekdays, weekly, or none.")
    add.add_argument("title")
    add.add_argument("--when", required=True,
                     help='"YYYY-MM-DD HH:MM", "tomorrow 15:00",'
                     ' or "18:00"')
    add.add_argument("--dur", type=positive_int, required=True,
                     help="minutes")
    add.add_argument("--repeat", default="none",
                     choices=["none", "daily", "weekdays",
                              "weekly"],
                     help="series kind; none is one event")
    add.set_defaults(handler=command_add)
    add_common(add)

    quick = commands.add_parser(
        "quick", help="add an event from a short guess, once or "
        "repeating",
        description="Add an event from a guess. Reads a date, a time, "
                    "today and tomorrow, plus daily, weekdays, weekly, "
                    "every day, every weekday and every week, which leave "
                    "the title; two kinds is a usage mistake.")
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
                    "approval-gated delete fails with the command to run "
                    "instead.",
    )
    delete.add_argument("title", help="substring of the event titles to delete")
    delete.set_defaults(handler=command_delete)
    add_common(delete)

    free = commands.add_parser("free", help="free slots of 30m or more today")
    free.set_defaults(handler=command_free)
    add_common(free)

    move = commands.add_parser(
        "reschedule",
        help="move one event, or a whole series with --series",
        description="Move one event. TEXT is a case-insensitive "
                    "substring; the earliest match from today on moves. "
                    "One occurrence moves; --series patches the master "
                    "so the series re-times with its rule untouched. A "
                    "timed event keeps its length unless --dur says "
                    "otherwise, and keeps its time of day when --when "
                    "names only a day. An all-day event moves whole days, "
                    "keeping how many. Exits 1 when nothing matches.",
    )
    move.add_argument("title", help="substring of the event title to move")
    move.add_argument("--when", required=True,
                      help='"YYYY-MM-DD[ HH:MM]", or "HH:MM" for today,'
                      ' tomorrow past it')
    move.add_argument("--dur", type=positive_int, help="minutes")
    move.add_argument("--series", action="store_true",
                      help="move the whole series, not one occurrence")
    move.set_defaults(handler=command_reschedule)
    add_common(move)

    tasks = commands.add_parser("tasks", help="to-dos on Google Tasks")
    jobs = tasks.add_subparsers(dest="todo", required=True)

    listing = jobs.add_parser(
        "list",
        help="list open to-dos",
        description="List to-dos from every task list, or from one. Open "
                    "to-dos come first in date order, then to-dos with only "
                    "a deadline, then the rest, with sub-tasks after the "
                    "top-level ones and siblings in the app's order; "
                    "finished ones come last with --all.",
    )
    listing.add_argument("--all", action="store_true",
                         help="include finished to-dos")
    listing.set_defaults(handler=command_tasks_list)
    add_list(listing)
    add_json(listing)

    todo_add = jobs.add_parser(
        "add",
        help="add a to-do",
        description="Add a to-do. --for names the day it is for, with an "
                    "optional time that also reminds at that time; --due "
                    "names the day it is due by. Both is fine: work on it "
                    "Friday, done by Sunday.",
    )
    todo_add.add_argument("title")
    todo_add.add_argument("--for", dest="scheduled", metavar="WHEN",
                          help='"YYYY-MM-DD" or "YYYY-MM-DD HH:MM"')
    todo_add.add_argument("--due", metavar="DATE", help="YYYY-MM-DD")
    todo_add.set_defaults(handler=command_tasks_add)
    add_list(todo_add)
    add_json(todo_add)

    todo_done = jobs.add_parser(
        "complete",
        help="mark to-dos done whose title contains the text",
        description="Mark every open to-do whose title contains TEXT, "
                    "case-insensitively, as done. Exits 1 when nothing "
                    "matches.",
    )
    todo_done.add_argument("title")
    todo_done.set_defaults(handler=command_tasks_complete)
    add_list(todo_done)
    add_json(todo_done)

    todo_delete = jobs.add_parser(
        "delete",
        help="delete to-dos whose title contains the text",
        description="Delete every to-do whose title contains TEXT, finished "
                    "ones included. A repeating to-do ends its series: the "
                    "recurrence gets an end date, then this occurrence is "
                    "deleted, because gwscli blocks whole-series deletes. A "
                    "finished occurrence is deleted alone and its series "
                    "keeps going, because the backend cannot end a series "
                    "from a completed task. Exits 1 when nothing matches.",
    )
    todo_delete.add_argument("title")
    todo_delete.set_defaults(handler=command_tasks_delete)
    add_list(todo_delete)
    add_json(todo_delete)

    todo_move = jobs.add_parser(
        "reschedule",
        help="move the first to-do whose title contains the text",
        description="Move one open to-do to a new day. A time keeps its "
                    "clock time when --when names only a day. A repeating "
                    "to-do moves this occurrence, not the series. Exits 1 "
                    "when nothing matches.",
    )
    todo_move.add_argument("title")
    todo_move.add_argument("--when", required=True,
                           help='"YYYY-MM-DD" or "YYYY-MM-DD HH:MM"')
    todo_move.set_defaults(handler=command_tasks_reschedule)
    add_list(todo_move)
    add_json(todo_move)

    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    args.cal = [str(name).strip() for name in
                getattr(args, "pre_cal", []) + getattr(args, "cal", [])]
    for name in args.cal:
        if not name:
            sys.stderr.write("life: --cal needs a name\n")
            return 2
    if getattr(args, "list", None) is not None and not args.list.strip():
        sys.stderr.write("life: --list needs a name\n")
        return 2
    if args.command == "tasks" and args.cal:
        # --cal is global so it parses here too, but it says nothing about
        # a to-do; ignoring it would silently list every task list.
        sys.stderr.write("life: --cal does not apply to to-dos\n")
        return 2
    if args.command == "calendars" and args.cal:
        # Every calendar is the point of listing them.
        sys.stderr.write("life: --cal does not apply to calendars\n")
        return 2
    try:
        return args.handler(args)
    except RuntimeError as exc:
        if args.json:
            print(json.dumps({"error": str(exc)}))
        else:
            sys.stderr.write("life: %s\n" % exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
