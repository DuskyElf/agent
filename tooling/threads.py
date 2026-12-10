"""Orchestrate T3 Code threads through homelab's one MCP session.

Homelab is the single entry point. asus answers through its linked
environment id, so homelab needs only its own token; pass --server asus to
work there.

    threads ps [--project P] [--limit N{1..}] [--search Q] [--include-settled]
    threads activity [--minutes N{1..}]
    threads projects [list]
    threads projects add PATH [--title T] [--create] [--server homelab*|asus]
    threads projects remove PROJECT [--force] [--server homelab*|asus]
    threads start TITLE [--task T|-] [--project P|--scratch*] [--server homelab*|asus]
                          [--heavy] [--mode LEVEL] [--wait] [--notify-me CMD]
    threads schedule ID PROMPT SCHEDULE [--project P] [--server homelab*|asus]
                          [--wait] [--word]
    threads schedule --list [--project P]
    threads schedule --cancel ID
    threads schedule --disable ID
    threads schedule --enable ID
    threads wait ID [--timeout S=120{>0}]
    threads read ID [--limit N=10{1..100}] [--no-toolcalls] [--full[=C{1..20000}]]
    threads send ID [MSG|-] [--fresh] [--wait] [--notify-me CMD]
    threads notify-me ID -- CMD
    threads notify-me --list
    threads notify-me --cancel ID
    threads stop ID [--reason R]
    threads settle ID [--reopen]
    threads snooze ID
    threads inbox ID

A value reads N=10 for its default, {1..100} for the range the tool accepts,
{1..} for no upper bound, {>0} for above zero, * for the default choice of a
set, and [=C] for a value the flag takes only if you write it. read cuts each
item at 2000 characters, 20000 with --full, and --full=C anywhere between.

An id is a thread id prefix on its own, a prefix with its machine as
machine/prefix, or a t3-thread:// link. A prefix without a machine is tried on
homelab first, then asus; 8 characters are enough.

A launch asks for one of the models each machine lists in
~/.pi/user/threads/models.env. `start` reads MACHINE_LIGHT, or MACHINE_HEAVY
with --heavy. tooling/examples/models.example explains the file.

`notify-me` asks the local watcher daemon to run CMD once when a thread's run
ends. CMD is everything after `--`, stored as one shell command string. Quote
shell syntax as one argument. The CLI returns as soon as the daemon accepts
it; it never waits or polls. Start
and send take the same command with `--notify-me CMD` and stay non-blocking.
On completion the daemon runs CMD through `sh -c` with the final message on
stdin and THREAD_ID, THREAD_MACHINE, THREAD_TITLE, THREAD_STATUS,
THREAD_LINK, THREAD_RUN_ID and THREAD_NOTIFY_ID in the environment. A
`notify-me` command registered for an already-finished thread fires once on
the daemon's next tick. A start or send registration waits for the run it
dispatched, so the brief idle snapshot before a run appears does not count as
completion. A terminal status counts even if the daemon missed the running
state. A failed command is logged in one line and removed, never retried.
`notify-me --list` shows registrations without their commands, and
`notify-me --cancel ID` removes one. State lives in
~/.pi/agent/.tmp/threads with a 0600 registry.

`activity` prints the newest user-authored item across homelab and asus: its age,
the machine and short thread id, and the item's time, as in
`4m homelab/5835a98d 2026-11-29T06:15:41.484Z`. It reads the newest three
top-level threads and ten items of each, newest first. A machine that fails is named on
stderr and the other still answers; when neither has a user item the line is
`unknown`. `--minutes N` prints `fresh` or `stale` for that many minutes in
place of the age, which is the presence probe a scheduled run uses.

`projects` lists every project on both machines. `projects add PATH` registers
a directory, defaults the title to its name, and creates it with --create when
it is missing; otherwise PATH must exist on the target machine, and a path for
another machine must be absolute. `projects remove PROJECT` deletes the
registration and leaves the folder on disk; a project that still has threads
needs --force to delete it.

`schedule` binds an existing thread to a T3 scheduled task, titled
by the file stem. Prompt files usually live in
~/.pi/agent/notes/schedules/. ID is the thread to bind, required first.
SCHEDULE is one token: 30m or 1h30m for an interval, 09:00 for every day
at the machine's local time, mon-fri@09:00 or mon,wed,fri@18:00 for chosen
weekdays, and 2026-12-01T09:00:00+05:30 for a single run. The prompt path
resolves against the thread's own project workspaceRoot on that server,
and an absolute path passes through. The task stores an absolute pointer
to PROMPT, so editing the file changes the next run, and freshSession makes
every run start a new provider session. The command builds the exact
schedule_task arguments with the existing parsers, title from the file
stem, prompt text from pointer_prompt for that thread id, the parsed
schedule object, freshSession true, bindToCurrentThread true, enabled
true, plus scheduledTaskId when a same-title task already exists in that
project. A same title bound to a different thread is refused, cancel it
first. When ID is the thread this command itself runs in and T3 gave the
process a thread MCP session (T3_MCP_URL and T3_MCP_BEARER_TOKEN) with its
T3CODE_THREAD_ID, it calls schedule_task in that session directly with the
same arguments and prints the bound task and its link at once, so --wait
has nothing to poll. Any other target, and a process missing any of the
three, keeps the message path. The command sends the target thread one
message telling it to call schedule_task with exactly those arguments and
report back, mode auto so an idle or snoozed thread starts, and prints the
thread link on send. --wait
polls the project's task list for up to 18 seconds because the target thread
cannot answer while the send request is queued on it. It reports the bound
thread, or says the task will bind on that thread's next run. --list shows
every task with its short id, and --cancel TITLE, a short id, or a full id
deletes one and leaves its thread alone, so the same thread can schedule again.
--disable pauses one by title or id and --enable resumes it; both keep its
prompt, schedule, title and thread binding and flip enabled only.

    threads schedule abc12345 notes/schedules/morning-brief.md 09:00


Every launch asks T3 to snooze the thread, so it stays out of the user's inbox
until `threads inbox` wakes it. T3 still surfaces a pending approval. ps reads a
live run as working even while snoozed, and send restores a launch's own snooze
after the run is dispatched when T3 permits it. `snooze` does the same for any
thread. A scheduled run's pointer names its thread and asks the thread to run
`threads snooze ID` when it finishes, because T3 wakes a thread on each scheduled
message.

Every verb takes --json for its tool payloads. Exit status is 0 when the work
finished, 1 when the command failed or a waited run did not finish, 2 for a
usage mistake, and 3 when a waited thread is still running. A delivered start
or send whose follow-up snooze fails warns and keeps that status.

t3mcp carries the tools this script does not wrap.
"""

import argparse
import asyncio
import concurrent.futures
import json
import os
import re
import shlex
import socket
import sys
import time
import urllib.parse
import uuid
from datetime import datetime, timezone
from pathlib import Path

import t3mcp

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2
EXIT_RUNNING = 3

MACHINES = ("homelab", "asus")
DEFAULT_MACHINE = "homelab"
WAIT_SECONDS = 120
# A send wakes the thread, and task creation follows in seconds. A stopped
# thread can only bind on its next run, so polling longer just holds the CLI.
SCHEDULE_WAIT_SECONDS = 18
SCHEDULE_POLL_SECONDS = 2
TAIL_CHARS = 2000
# T3 has no snooze without a wake time, so a launched thread asks for a date no
# run will outlast. `threads inbox` wakes it early. The date also blocks T3's
# usage-limit auto-resume: a launched thread that hits a limit waits for an
# inbox call, not for the reset.
SNOOZE_UNTIL = "9999-12-31T23:59:59.000Z"
# The read schema's maximum, the size T3 cuts a tool result at.
FULL_CHARS = 20000
# One activity page, the most items a read can print.
READ_ITEMS = 100
# A presence probe reads the newest few threads and a page of each, enough to
# find the last user message without walking a whole server.
ACTIVITY_THREADS = 3
ACTIVITY_ITEMS = 10
# Pages per thread the activity probe walks back before giving up. A busy
# thread can push a user message past one page, and one page was the bug.
ACTIVITY_PAGES = 5
# The activity item types that T3's work log treats as hideable tool calls.
# A subagent stays out: its item carries the delegate's answer.
TOOL_TYPES = {
    "command_execution",
    "file_change",
    "file_search",
    "web_search",
    "dynamic_tool",
}
# A run in one of these states has ended; a missing status counts as ended too.
FINISHED_STATUSES = (None, "completed", "idle")
# beforePosition reads the tail of a thread when it is past the newest item.
END = 2**31 - 1
SHORT = 8
# Messages and rerun hints spell out the full path of both binaries, so they
# work in a shell that never ran through Pi. The prefix is literal, not derived
# from __file__, because this file runs from a store path and the path a person
# can type is the symlink in ~/.pi/agent/bin.
BIN = "~/.pi/agent/bin"
SELF = BIN + "/threads"
# The watcher owns this directory and its 0600 registry. An override is only
# for tests and other local runs, never for public output.
NOTIFY_STATE = Path.home() / ".pi" / "agent" / ".tmp" / "threads"
MODELS_FILE = Path.home() / ".pi" / "user" / "threads" / "models.env"
# Sources, not binaries: the example files stay in the working tree.
MODELS_EXAMPLE = "~/.pi/agent/tooling/examples/models.example"
# T3's own floor for an interval schedule.
MIN_EVERY_MS = 60_000
# Sunday is 0 in T3's weekday list; the names are the short form a person types.
WEEKDAYS = ("sun", "mon", "tue", "wed", "thu", "fri", "sat")
WEEKDAY_NUMBERS = {name: number for number, name in enumerate(WEEKDAYS)}
INTERVAL = re.compile(r"(\d+)([smhd])")
CLOCK = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")
RUN_AT = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$"
)
# T3 runs an unbound schedule in a worktree from the default branch, so the
# pointer names both the project root and the run's own checkout.
SCHEDULE_HELP = (
    "SCHEDULE is 30m or 1h30m for an interval, 09:00 for every day at "
    "homelab's local time, mon-fri@09:00 or mon,wed,fri@18:00 for "
    "weekdays, or 2026-12-01T09:00:00+05:30 for one run"
)
# A task that is created disabled while its first run binds a thread carries
# this phrase in its pointer. A later threads schedule sees it and repairs the
# setup even though the task is disabled.
SETUP_MARKER = "threads schedule is still setting up this task"


class Usage(Exception):
    """A mistake in a flag or a target; exit status 2."""


class Miss:
    """This machine has no thread for that prefix."""


class Failed:
    """A call that found its thread and then failed; do not try another machine."""

    def __init__(self, error):
        self.error = error


class Problem:
    """A lookup that needs narrowing before anything can run."""

    def __init__(self, message):
        self.message = message


_LINKS: dict[str, str] | None = None


def links() -> dict[str, str]:
    """Homelab's label to environment id map, cached per process.

    The one cache over t3mcp.link_ids; routed_entries and picked both read
    this, so the payload is parsed once per process.
    """
    global _LINKS
    if _LINKS is None:
        _, home = homelab()
        _LINKS = t3mcp.link_ids(home)
    return _LINKS


def routed_entries() -> list[tuple[str, dict | None, str | None]]:
    """Both machines as (name, entry, env) triples.

    Entry is always the session a call opens on and env carries the link,
    never hidden inside the entry. Homelab is the only session there is, so
    asus rides it plus its own environment id. A lookup that fails is
    homelab failing, so its error propagates as homelab's own; only an
    answer that names no asus link leaves asus without an entry.
    """
    home = t3mcp.home_entry()
    env = links().get("asus")
    if not env:
        return [(DEFAULT_MACHINE, home, None), ("asus", None, None)]
    return [(DEFAULT_MACHINE, home, None), ("asus", dict(home, name="asus"), env)]


def unlinked(states: list[tuple[str, dict | None, str | None]]) -> list[tuple[str, str]]:
    """The machines links() did not name, each with its not-linked text."""
    return [
        (name, str(t3mcp.not_linked(name)))
        for name, entry, _ in states
        if entry is None
    ]


def args_for(env: str | None, tool: str, arguments: dict) -> dict:
    """The arguments with the route's environment id added, never overwriting.

    Library injection lives here plus call below; CLI injection lives in
    t3mcp.resolve plus t3mcp.command_call. Tools that take no environment id
    never carry one, and a user value (link and unlink take it as their
    target) always wins.
    """
    if not env or tool in t3mcp.NO_ENV_TOOLS:
        return arguments
    if "environmentId" in arguments:
        return arguments
    return {**arguments, "environmentId": env}


async def call(session, tool: str, arguments: dict, env: str | None = None):
    """Run one tool with the route's environment id added first."""
    return await t3mcp.call_tool(session, tool, args_for(env, tool, arguments))


def picked(server: str | None) -> tuple[str, dict, str | None]:
    """The one machine a verb works on as (name, entry, env).

    Entry is the session it opens on; env is the link it routes with. asus
    rides homelab's session through its linked environment id, so a label
    homelab does not list is not reachable at all.
    """
    if server is not None and server not in MACHINES:
        raise Usage(f"{server} is not a machine threads drives; use homelab or asus")
    name = server or DEFAULT_MACHINE
    _, entry = homelab()
    if name == DEFAULT_MACHINE:
        return DEFAULT_MACHINE, entry, None
    env = links().get(name)
    if not env:
        raise t3mcp.not_linked(name)
    return name, dict(entry, name=name), env


def homelab() -> tuple[str, dict]:
    """The homelab entry every call opens on; schedule uses it to find the target."""
    return DEFAULT_MACHINE, t3mcp.home_entry()


def spread(action, routes: list[tuple[str, dict, str | None]]) -> list:
    """Run action(name, entry, env) on every machine at once."""

    def attempt(route):
        name, entry, env = route
        try:
            return action(name, entry, env)
        except t3mcp.Failure as error:
            return error
        except Exception as error:  # noqa: BLE001 - one machine must not sink the rest
            return t3mcp.Failure(f"{type(error).__name__}: {error}")

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(routes)) as pool:
        answers = list(pool.map(attempt, routes))
    return [(name, answer) for (name, _, _), answer in zip(routes, answers)]


def bare(thread_id: str) -> str:
    """The id without the mcp: prefix that would shadow a uuid."""
    return thread_id.removeprefix("mcp:")


def tail(thread_id: str) -> str:
    """The unique part of an id: its last segment, with %3A read as a colon.

    Worktree ids end in a run ordinal (thread:mcp:A:B:0), so a one-character
    last segment takes the segment before it too.
    """
    segments = urllib.parse.unquote(bare(thread_id)).rsplit(":", 2)
    if len(segments) > 1 and len(segments[-1]) < SHORT:
        return ":".join(segments[-2:])
    return segments[-1]


def short(thread_id: str, width: int = SHORT) -> str:
    """The 8 characters a command takes back, from the unique part of the id."""
    return tail(thread_id)[:width]


def label(machine: str, thread_id: str) -> str:
    return f"{machine}/{short(thread_id)}"


def table(rows: list[tuple]) -> list[str]:
    """One aligned text line per row."""
    if not rows:
        return []
    widths = [max(len(str(part)) for part in column) for column in zip(*rows)]
    return [
        "  ".join(str(part).ljust(width) for part, width in zip(row, widths)).rstrip()
        for row in rows
    ]


def model_of(thread: dict) -> str:
    provider = thread.get("providerInstanceId")
    model = thread.get("model")
    if provider and model:
        return f"{provider}/{model}"
    return provider or "-"


# The run statuses that mean work is still open. The list carries no flag for
# a pending approval or question, including a child's, so a run waiting on the
# user reads working here until it ends.
WORKING_STATUSES = {"preparing", "queued", "starting", "running", "waiting"}


def state_of(thread: dict) -> str:
    """The status printed for a thread: working, snoozed, inbox, or settled.

    A live run reads working even when the thread is snoozed. Snoozing hides
    a thread from the user, it does not stop the run.
    """
    if thread.get("settled"):
        return "settled"
    if thread.get("status") in WORKING_STATUSES:
        return "working"
    if thread.get("snoozed"):
        return "snoozed"
    return "inbox"


def projects_of(payload: dict) -> list[dict]:
    return [
        project
        for project in payload.get("projects") or []
        if not project.get("deletedAt") and not project.get("archivedAt")
    ]


def pick_project(projects: list[dict], query: str, machine: str) -> tuple[dict | None, str | None]:
    """The project a name or path substring names, or a message with the choices."""
    needle = query.strip().lower()
    if needle.endswith("/") and needle != "/":
        needle = needle[:-1]

    def exact(project: dict) -> bool:
        if (project.get("title") or "").strip().lower() == needle:
            return True
        root = (project.get("workspaceRoot") or "").rstrip("/").lower()
        return bool(root) and root == needle.rstrip("/")

    matches = [
        project
        for project in projects
        if needle in (project.get("title") or "").lower()
        or needle in (project.get("workspaceRoot") or "").lower()
    ]
    exact_matches = [project for project in matches if exact(project)]
    if len(exact_matches) == 1:
        return exact_matches[0], None
    if len(matches) == 1:
        return matches[0], None
    if not matches:
        return None, (
            f"no project on {machine} matches {query!r}; it has:\n"
            + "\n".join(
                f"  {project.get('title')}  {project.get('workspaceRoot')}"
                for project in projects
            )
        )
    return None, (
        f"{len(matches)} projects on {machine} match {query!r}:\n"
        + "\n".join(
            f"  {project.get('title')}  {project.get('workspaceRoot')}"
            for project in matches
        )
        + "\npass more of the name or path"
    )


def parse_weekdays(text: str) -> list[int] | None:
    """The weekday numbers a list or range names, or None for every day."""
    names = text.strip().lower()
    if not names:
        raise Usage("@ needs a weekday list before it; write mon-fri@09:00")
    if names in ("daily", "all", "everyday", "every-day"):
        return None
    if names == "weekdays":
        names = "mon-fri"
    elif names == "weekends":
        names = "sat,sun"
    days = set()
    for part in names.split(","):
        part = part.strip()
        start, dash, end = part.partition("-")
        if dash:
            if start not in WEEKDAY_NUMBERS or end not in WEEKDAY_NUMBERS:
                raise Usage(f"{part!r} is not a weekday range; use mon-fri")
            number = WEEKDAY_NUMBERS[start]
            stop = WEEKDAY_NUMBERS[end]
            while True:
                days.add(number)
                if number == stop:
                    break
                number = (number + 1) % 7
        else:
            if part not in WEEKDAY_NUMBERS:
                raise Usage(f"{part!r} is not a weekday; use mon, tue, and the rest")
            days.add(WEEKDAY_NUMBERS[part])
    ordered = sorted(days)
    return None if len(ordered) == 7 else ordered


def parse_every(text: str) -> int | None:
    """The milliseconds an interval such as 1h30m names, or None."""
    if not re.fullmatch(r"(?:\d+[smhd])+", text):
        return None
    units = {"s": 1_000, "m": 60_000, "h": 3_600_000, "d": 86_400_000}
    return sum(int(number) * units[unit] for number, unit in INTERVAL.findall(text))


def parse_clock(text: str) -> str | None:
    """A local HH:MM time, zero-padded, or None."""
    match = CLOCK.match(text.strip())
    if match is None:
        return None
    return f"{int(match.group(1)):02d}:{match.group(2)}"


def parse_run_at(text: str) -> str | None:
    """An ISO date, time and offset normalized for T3, or None."""
    raw = text.strip()
    if RUN_AT.match(raw) is None:
        return None
    try:
        when = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if when.tzinfo is None:
        return None
    return when.isoformat(timespec="seconds")


def parse_schedule(text: str) -> dict:
    """The T3 schedule object a compact token names."""
    raw = text.strip()
    if raw.startswith("once@"):
        run_at = parse_run_at(raw.removeprefix("once@"))
        if run_at is None:
            raise Usage(f"{raw[5:]!r} is not an ISO time with an offset; {SCHEDULE_HELP}")
        return {"type": "once", "runAt": run_at}
    if "@" in raw:
        names, _, clock_text = raw.partition("@")
        clock = parse_clock(clock_text)
        if clock is None:
            raise Usage(f"{clock_text!r} is not a time; write 09:00")
        days = parse_weekdays(names)
        schedule = {"type": "fixed_time", "timeOfDay": clock}
        if days is not None:
            schedule["weekdays"] = days
        return schedule
    clock = parse_clock(raw)
    if clock is not None:
        return {"type": "fixed_time", "timeOfDay": clock}
    run_at = parse_run_at(raw)
    if run_at is not None:
        return {"type": "once", "runAt": run_at}
    every = parse_every(raw)
    if every is not None:
        if every < MIN_EVERY_MS:
            raise Usage(f"{raw} is less than a minute; T3's floor is 1m")
        return {"type": "interval", "everyMs": every}
    raise Usage(f"{text!r} is not a schedule; {SCHEDULE_HELP}")


def duration_text(milliseconds: int) -> str:
    """A compact duration such as 30m or 1h30m."""
    seconds = max(0, int(milliseconds)) // 1000
    parts = []
    for unit, size in (("d", 86_400), ("h", 3_600), ("m", 60), ("s", 1)):
        if seconds >= size:
            parts.append(f"{seconds // size}{unit}")
            seconds %= size
    return "".join(parts) or "0s"


def weekdays_text(days: list[int] | None) -> str:
    """The short text for a weekday list, with runs written as ranges."""
    ordered = sorted(set(days or []))
    if not ordered or len(ordered) == 7:
        return "daily"
    if ordered == [1, 2, 3, 4, 5]:
        return "weekdays"
    if ordered == [0, 6]:
        return "weekends"
    parts = []
    index = 0
    while index < len(ordered):
        end = index
        while end + 1 < len(ordered) and ordered[end + 1] == ordered[end] + 1:
            end += 1
        if end - index >= 2:
            parts.append(f"{WEEKDAYS[ordered[index]]}-{WEEKDAYS[ordered[end]]}")
            index = end + 1
        else:
            parts.append(WEEKDAYS[ordered[index]])
            index += 1
    return ",".join(parts)


def schedule_text(schedule: dict) -> str:
    """One readable line for a T3 schedule object."""
    kind = schedule.get("type")
    if kind == "interval":
        return f"every {duration_text(schedule.get('everyMs') or 0)}"
    if kind == "fixed_time":
        return f"{weekdays_text(schedule.get('weekdays'))} {schedule.get('timeOfDay') or '?'}"
    if kind == "once":
        return f"once {schedule.get('runAt') or '?'}"
    if kind == "webhook":
        return "webhook"
    return kind or "?"


def moment(iso: str | None) -> datetime | None:
    """A stored ISO time as an aware datetime, or None."""
    if not iso:
        return None
    try:
        when = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return when if when.tzinfo is not None else when.replace(tzinfo=timezone.utc)


def relative_time(iso: str | None) -> str:
    """How far away a stored time is, in one short unit, or due or ?."""
    when = moment(iso)
    if when is None:
        return "?"
    seconds = (when - datetime.now(timezone.utc)).total_seconds()
    if seconds <= 0:
        return "due"
    for unit, size in (("d", 86_400), ("h", 3_600), ("m", 60)):
        if seconds >= size:
            return f"{int(seconds // size)}{unit}"
    return "<1m"


def age_text(iso: str | None) -> str:
    """How long ago a stored time was, in one short unit, or ?."""
    when = moment(iso)
    if when is None:
        return "?"
    seconds = max(0.0, (datetime.now(timezone.utc) - when).total_seconds())
    for unit, size in (("d", 86_400), ("h", 3_600), ("m", 60)):
        if seconds >= size:
            return f"{int(seconds // size)}{unit}"
    return "<1m"


def next_text(iso: str | None) -> str:
    """A next run as a UTC date and minute, or -."""
    when = moment(iso)
    return f"{when.astimezone(timezone.utc):%Y-%m-%d %H:%M}Z" if when else "-"


def schedule_cell(task: dict | None) -> str:
    """The ps cell for a thread's schedule, or - when it has none."""
    if not task:
        return "-"
    text = schedule_text(task.get("schedule") or {})
    if SETUP_MARKER in (task.get("prompt") or ""):
        return f"{text} (setup failed)"
    if task.get("blockedByPolicy"):
        return f"{text} (blocked)"
    if not task.get("enabled", True):
        return f"{text} (paused)"
    marks = []
    if task.get("lastRunStatus") == "failed":
        marks.append("failed")
    if task.get("nextRunAt"):
        distance = relative_time(task["nextRunAt"])
        marks.append("due" if distance == "due" else f"in {distance}")
    return f"{text} ({', '.join(marks)})" if marks else text


def repo_root(path: Path) -> Path | None:
    """The main checkout a path belongs to, following a worktree's .git file.

    T3 runs a scheduled thread in a worktree, so the current directory is often
    not under the project root. The worktree's .git file names the main
    checkout's .git directory, which gives the project root back.
    """
    for directory in (path, *path.parents):
        marker = directory / ".git"
        try:
            if marker.is_dir():
                return directory
            if not marker.is_file():
                continue
            text = marker.read_text(errors="replace").strip()
        except OSError:
            return None
        if not text.startswith("gitdir:"):
            return None
        gitdir = Path(text.removeprefix("gitdir:").strip())
        if not gitdir.is_absolute():
            gitdir = (directory / gitdir).resolve()
        parts = gitdir.parts
        if ".git" not in parts:
            return None
        index = len(parts) - 1 - parts[::-1].index(".git")
        if "worktrees" not in parts[index + 1 :]:
            return None
        return Path(*parts[:index])
    return None


def project_by_cwd(projects: list[dict], cwd: Path, machine: str) -> tuple[dict | None, str | None]:
    """The live project whose root contains cwd or its main checkout."""
    here = cwd.resolve()
    places = [here]
    main = repo_root(here)
    if main is not None and main != here:
        places.append(main)
    roots = []
    for project in projects:
        root = project.get("workspaceRoot")
        if not root:
            continue
        path = Path(root).expanduser().resolve()
        if any(place == path or path in place.parents for place in places):
            roots.append((len(path.parts), project))
    if not roots:
        return None, (
            f"no project on {machine} contains {here}; pass --project with a "
            "project name or path"
        )
    roots.sort(key=lambda pair: pair[0], reverse=True)
    return roots[0][1], None


def prompt_path(raw: str, root: Path) -> Path:
    """The absolute prompt file a project-relative path names."""
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = root / path
    return path.resolve()


def pointer_names(path: Path) -> str:
    """The prefix that identifies a task's prompt pointer."""
    return f"Read `{path}` "


def pointer_prompt(
    path: Path,
    root: Path,
    thread_id: str | None = None,
    once: bool = False,
    setup: bool = False,
) -> str:
    """The first message a scheduled run gets: a pointer and its re-snooze rule."""
    text = (
        f"{pointer_names(path)}and carry out what it says. It is the source of truth; "
        f"read it before acting. The project root is `{root}`; T3 runs an unbound "
        "task in a worktree, which is the working directory."
    )
    if once:
        text += " This is a one-time scheduled run."
    elif thread_id:
        text += (
            f" This is scheduled thread {thread_id}. After the prompt's work, run "
            f"`{SELF} snooze {thread_id}` unless you need the user; if you do, run "
            f"`{SELF} inbox {thread_id}`."
        )
    elif setup:
        text += (
            " This is a scheduled run; threads schedule is still setting up this "
            "task and snoozes the thread."
        )
    else:
        text += " This is a scheduled run."
    return text


def title_matches(tasks: list[dict], title: str, project_id: str) -> list[dict]:
    """The tasks in one project with this title, case aside."""
    needle = title.strip().lower()
    return [
        task
        for task in tasks
        if task.get("projectId") == project_id
        and (task.get("title") or "").lower() == needle
    ]


def bound_to_thread(task: dict | None, thread_id: str) -> bool:
    """Whether a task names this thread as its binding."""
    bound = (task or {}).get("boundThreadId")
    return bool(bound) and bare(bound) == bare(thread_id)


def bound_elsewhere(task: dict | None, thread_id: str) -> str | None:
    """The binding of a task held by another thread, if it has one."""
    bound = (task or {}).get("boundThreadId")
    if bound and not bound_to_thread(task, thread_id):
        return bound
    return None


async def scheduled_tasks_titled(
    session, project_id: str, title: str, env: str | None = None
) -> list[dict]:
    """The project's tasks with this title, as the server lists them now."""
    payload = await call(
        session, "list_scheduled_tasks", {"projectId": project_id}, env
    )
    return title_matches(payload.get("tasks") or [], title, project_id)


async def wait_for_bound_task(
    session,
    project_id: str,
    title: str,
    thread_id: str,
    env: str | None = None,
):
    """Return the title's bound task, a foreign binding, its last match, or None."""
    deadline = time.monotonic() + SCHEDULE_WAIT_SECONDS
    matches = []
    while True:
        matches = await scheduled_tasks_titled(session, project_id, title, env)
        for match in matches:
            if bound_to_thread(match, thread_id) or bound_elsewhere(match, thread_id):
                return match
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return matches[0] if matches else None
        await asyncio.sleep(min(SCHEDULE_POLL_SECONDS, remaining))


def task_matches(
    tasks: list[dict], wanted: str, project_id: str | None = None
) -> list[dict]:
    """The tasks a title, case aside, prefers; then a full id or 8-char short id."""
    needle = wanted.strip().lower()
    wanted_id = wanted.strip()
    candidates = [
        task
        for task in tasks
        if project_id is None or task.get("projectId") == project_id
    ]
    by_title = [
        task for task in candidates if (task.get("title") or "").lower() == needle
    ]
    if by_title:
        return by_title
    if wanted_id.startswith("scheduled-task:"):
        return [
            task for task in candidates if task.get("scheduledTaskId") == wanted_id
        ]
    if re.fullmatch(r"[0-9a-f]{8}", needle):
        return [
            task
            for task in candidates
            if (task.get("scheduledTaskId") or "").rsplit(":", 1)[-1].startswith(
                needle
            )
        ]
    return []


def task_short(task_id: str) -> str:
    """The 8 characters a --list row prints for a scheduled task id."""
    return task_id.rsplit(":", 1)[-1][:SHORT]


RUNTIME_MODES = [
    "read-only",
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
]


def access_mode(requested: str | None) -> str:
    """The runtime mode to ask for, full access by default."""
    mode = requested or "full-access"
    if mode not in RUNTIME_MODES:
        raise Usage(
            f"{mode} is not a runtime mode; use one of {', '.join(RUNTIME_MODES)}"
        )
    if mode == "read-only":
        raise Usage(
            "T3 has no read-only launch mode; the lowest is approval-required"
        )
    return mode


def read_models(path: Path) -> dict[str, str]:
    """Every NAME=value in the models file, read at every launch.

    The rules match search's keys file: skip blank lines and # comments,
    accept an export prefix and quotes around a value. An empty value is kept,
    so model_for can tell a missing key from one that names nothing.
    """
    models = {}
    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                name, _, value = line.partition("=")
                models[name.strip().removeprefix("export ")] = value.strip().strip("'\"")
    except FileNotFoundError:
        create = "" if path.parent.exists() else f"create {path.parent} and "
        raise t3mcp.Failure(
            f"no models file at {path}; {create}copy {MODELS_EXAMPLE} to {path}"
        )
    except (OSError, UnicodeDecodeError) as error:
        raise t3mcp.Failure(f"could not read {path}: {error}")
    return models


def model_for(machine: str, heavy: bool) -> dict:
    """The provider and model a launch asks for on this machine.

    start reads MACHINE_LIGHT, or MACHINE_HEAVY with --heavy.
    """
    path = Path(os.environ.get("THREADS_MODELS") or MODELS_FILE).expanduser()
    key = f"{machine.upper()}_{'HEAVY' if heavy else 'LIGHT'}"
    value = read_models(path).get(key)
    if value is None:
        raise t3mcp.Failure(
            f"{path} has no {key}; {MODELS_EXAMPLE} lists the start keys"
        )
    if not value:
        raise t3mcp.Failure(f"{path}: {key} is empty; {MODELS_EXAMPLE} shows the shape")
    provider, slash, model = value.partition("/")
    if not slash or not provider or not model:
        raise t3mcp.Failure(
            f"{path}: {key}={value!r} is not provider/model; "
            f"{MODELS_EXAMPLE} shows the shape"
        )
    return {"provider": provider, "model": model}


def text_of(value: str | None) -> str | None:
    """A flag's text, or stdin for -."""
    return sys.stdin.read() if value == "-" else value


def one_line(text: str) -> str:
    """Collapse a transport error's whitespace so it prints as one line."""
    return " ".join(text.split())


def notify_state_dir() -> Path:
    """The watcher's state directory, overridable only for local runs."""
    override = os.environ.get("THREADS_NOTIFY_STATE_DIR")
    return Path(override) if override else NOTIFY_STATE


def notify_socket() -> Path:
    return notify_state_dir() / "notify.sock"


def notify_request(op: str, **payload) -> dict:
    """One newline-delimited JSON request to the local watcher daemon.

    The daemon owns the registry, so this client only sends a request and
    reads one reply. Nothing here polls T3, runs the command, or prints the
    command string.
    """
    path = notify_socket()
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(2)
            connection.connect(str(path))
            connection.sendall((json.dumps({"op": op, **payload}) + "\n").encode())
            with connection.makefile("rb") as stream:
                line = stream.readline()
    except OSError as error:
        raise t3mcp.Failure(
            f"threads-notify-service is not answering at {path}: {error}"
        )
    try:
        answer = json.loads(line)
    except ValueError as error:
        raise t3mcp.Failure(f"threads-notify-service sent a bad reply: {error}")
    if not isinstance(answer, dict) or not answer.get("ok"):
        detail = answer.get("error") if isinstance(answer, dict) else None
        raise t3mcp.Failure(one_line(str(detail or "unknown watcher error")))
    return answer


def notify_register(target: str, command: str, wait_for_working: bool = False) -> str:
    """Ask the daemon to watch target and return the registration id.

    A start or send registers before its run is visible. wait_for_working
    keeps that registration from firing on the idle snapshot T3 can show in
    the moment between dispatch and the run.
    """
    if not isinstance(target, str) or not target.strip():
        raise Usage("notify-me needs a thread id")
    if not isinstance(command, str) or not command.strip():
        raise Usage("notify-me needs a command")
    return notify_request(
        "register",
        target=target.strip(),
        command=command,
        waitForWorking=bool(wait_for_working),
    )["id"]


def register_requested(args, target: str):
    """Return a watcher failure, or None after registering the command."""
    if not args.notify_me:
        return None
    try:
        notify_register(target, args.notify_me, wait_for_working=True)
    except t3mcp.Failure as error:
        # The launch or send is already delivered. The caller keeps its own
        # snooze and wait path and folds this miss into the exit status.
        return error
    return None


def command_notify(args) -> int:
    """Register, list, or cancel completion notifications."""
    if args.list:
        if args.id is not None or args.command or args.cancel is not None:
            raise Usage("notify-me --list takes no id, command, or --cancel")
        answer = notify_request("list")
        rows = [
            (
                item["id"][:SHORT],
                item["target"],
                item["state"],
                item["createdAt"],
            )
            for item in answer.get("registrations") or []
        ]
        if not rows:
            print("no completion notifications")
        else:
            for line in table(rows):
                print(line)
        return EXIT_OK
    if args.cancel is not None:
        if args.id is not None or args.command:
            raise Usage("notify-me --cancel ID takes no command")
        answer = notify_request("cancel", id=args.cancel)
        print(f"cancelled completion notification {answer['id'][:SHORT]}")
        return EXIT_OK
    if args.id is None:
        raise Usage("notify-me needs ID -- CMD, --list, or --cancel ID")
    if (
        not getattr(args, "notify_has_separator", False)
        and args.command
        and args.command[0] in ("--list", "--cancel")
    ):
        raise Usage("notify-me options go before ID; --list and --cancel are reserved")
    if not args.command:
        raise Usage("notify-me needs -- followed by a command")
    # One quoted argument is the shell text the user wrote. Several words are
    # joined with quoting so their argument boundaries survive.
    command = args.command[0] if len(args.command) == 1 else shlex.join(args.command)
    registration = notify_register(args.id, command)
    print(f"registered completion notification {registration[:SHORT]} for {args.id}")
    return EXIT_OK


def item_line(item: dict) -> str:
    kind = item.get("type") or "item"
    name = {"user_message": "user", "assistant_message": "assistant"}.get(kind, kind)
    text = (item.get("text") or item.get("title") or "").strip()
    if item.get("textTruncated"):
        text += " [...]"
    return f"{name}: {text}"


def print_items(items: list[dict]) -> None:
    for item in items:
        print(item_line(item))


def split_thread_ref(raw: str) -> tuple[str | None, str]:
    """A thread reference as an optional machine plus a prefix.

    Strips a t3-thread:// link to its last segment (dropping a markdown
    closing paren) and then an optional machine/ prefix. Shared by route
    and the schedule ID so `asus/abc` resolves on asus without --server.
    """
    text = raw.strip()
    if "t3-thread://" in text:
        # The printed link is markdown, so drop the closing paren too.
        text = text.split("t3-thread://", 1)[1].rstrip("/)").rsplit("/", 1)[-1]
    head, separator, rest = text.partition("/")
    if separator and head in MACHINES:
        return head, rest.strip()
    return None, text.strip()


def route(target: str) -> tuple[list[tuple[str, dict, str | None, str]], bool]:
    """The machines to try for an id as (name, entry, env, prefix) quads."""
    machine, prefix = split_thread_ref(target)
    entries = [(name, entry, env) for name, entry, env in routed_entries() if entry is not None]
    known = {name: (entry, env) for name, entry, env in entries}
    if machine is not None:
        if machine in known:
            entry, env = known[machine]
            return [(machine, entry, env, prefix)], True
        raise t3mcp.not_linked(machine)
    if "/" in prefix:
        head, _, _ = prefix.partition("/")
        raise Usage(f"{head} is not a machine threads drives; use homelab or asus")
    return [(name, entry, env, prefix) for name, entry, env in entries], False


def ambiguous(machine: str, prefix: str, matches: list[dict], verb: str) -> str:
    """The candidates behind a prefix, and the command that settles it."""
    width = SHORT
    longest = max(len(tail(thread["threadId"])) for thread in matches)
    while width < longest and len({short(thread["threadId"], width) for thread in matches}) < len(
        matches
    ):
        width += 1
    candidates = [short(thread["threadId"], width) for thread in matches]
    lines = [f"{len(matches)} threads on {machine} match {prefix}:"]
    lines += [
        f"  {machine}/{candidate}  {thread.get('title') or '(untitled)'}"
        for candidate, thread in zip(candidates[:10], matches[:10])
    ]
    if len(candidates) > 10:
        lines.append(f"  and {len(candidates) - 10} more")
    # send reads its text from stdin, so this rerun cannot send a stray word.
    rest = " -" if verb == "send" else ""
    lines.append(f"rerun as: {SELF} {verb} {machine}/{candidates[0]}{rest}")
    return "\n".join(lines)


async def threads_of(session, arguments: dict, limit: int | None = None) -> dict:
    """Every page of a thread list, merged into the first page's payload.

    An offset cursor can repeat or skip a thread when another moves between
    pages; ids already seen are dropped, a skip cannot be recovered. With a
    limit, stop once it is met.
    """
    threads = []
    seen = set()
    cursor = None
    merged = None
    while True:
        query = dict(arguments)
        if cursor is not None:
            query["cursor"] = cursor
        page = await t3mcp.call_tool(session, "t3_thread_list", query)
        if merged is None:
            # Keep the server's own fields, currentThreadId included.
            merged = dict(page)
        for thread in page.get("threads") or []:
            if thread["threadId"] in seen:
                continue
            seen.add(thread["threadId"])
            threads.append(thread)
        if limit is not None and len(threads) >= limit:
            break
        cursor = page.get("nextCursor")
        if cursor is None:
            break
    merged["threads"] = threads[:limit] if limit is not None else threads
    merged["nextCursor"] = None
    # The payload is whole pages merged; say how many threads it carries.
    merged["total"] = len(merged["threads"])
    return merged


async def all_threads(session, env: str | None = None) -> list[dict]:
    """Every thread on a server, across projects, pages and subagents."""
    payload = await threads_of(
        session,
        args_for(env, "t3_thread_list", {"allProjects": True, "includeSubagents": True, "limit": 100}),
    )
    return payload["threads"]


async def projects_on(session, env: str | None = None) -> list[dict]:
    """Every project the server lists, archived ones included."""
    projects = []
    seen = set()
    cursor = None
    while True:
        query = {"limit": 100}
        if cursor is not None:
            query["cursor"] = cursor
        page = await call(session, "t3_project_list", query, env)
        for project in page.get("projects") or []:
            if project["id"] in seen:
                continue
            seen.add(project["id"])
            projects.append(project)
        cursor = page.get("nextCursor")
        if cursor is None:
            return projects


async def resolve(session, env: str | None, machine: str, prefix: str, verb: str):
    """The thread a prefix names on this machine: (thread, problem), a miss is both None."""
    wanted = prefix.removeprefix("mcp:")
    matches = [
        thread
        for thread in await all_threads(session, env)
        if bare(thread["threadId"]).startswith(wanted)
        or tail(thread["threadId"]).startswith(wanted)
    ]
    if not matches:
        return None, None
    if len(matches) > 1:
        return None, Problem(ambiguous(machine, wanted, matches, verb))
    return matches[0], None


async def inside(session, env: str | None, machine: str, prefix: str, verb: str, action):
    """Resolve the prefix and run action in this machine's session."""
    thread, problem = await resolve(session, env, machine, prefix, verb)
    if problem is not None:
        return problem
    if thread is None:
        return Miss()
    try:
        return thread, await action(session, env, machine, thread)
    except t3mcp.Failure as error:
        # It found the thread; another machine cannot hold the same one.
        return Failed(t3mcp.Failure(f"{machine}: {error}"))
    except Exception as error:  # noqa: BLE001 - resolved here, so keep it here
        return Failed(
            t3mcp.Failure(f"{machine} failed: {one_line(t3mcp.describe_error(error))}")
        )


def on_agent(target: str, verb: str, action) -> tuple[str, dict, object]:
    """Run action in the one session of the machine that has this thread."""
    tries, fixed = route(target)
    problems = []
    failed = False
    for machine, entry, env, prefix in tries:

        def attempt(session, machine=machine, env=env, prefix=prefix):
            return inside(session, env, machine, prefix, verb, action)

        try:
            answer = t3mcp.run_mcp(entry, attempt)
        except t3mcp.Failure as error:
            if fixed:
                raise
            failed = True
            problems.append(str(error))
            continue
        if isinstance(answer, Failed):
            raise answer.error
        if isinstance(answer, Problem):
            raise Usage(answer.message)
        if isinstance(answer, Miss):
            problems.append(f"no thread on {machine} matches {prefix}")
            continue
        thread, value = answer
        return machine, thread, value
    if failed:
        raise t3mcp.Failure("\n".join(problems))
    raise Usage("\n".join(problems))


async def last_activity(session, thread_id: str, env: str | None = None) -> list[dict]:
    """The newest activity item worth printing, skipping a run's final checkpoint.

    T3 appends a checkpoint whose text is the changed-file summary, which says
    nothing on its own, so the item before it is the one that explains a stop.
    """
    payload = await call(
        session,
        "t3_thread_read",
        {
            "threadId": thread_id,
            "view": "activity",
            "limit": 5,
            "maxCharsPerItem": TAIL_CHARS,
            "beforePosition": END,
        },
    )
    items = [
        item for item in payload.get("items") or [] if item.get("type") != "checkpoint"
    ]
    return items[-1:]


async def newest_user_item(session, env: str | None = None) -> dict | None:
    """This server's newest user message, from its newest three top-level threads.

    A page runs oldest to newest, so scan it from its end. A busy thread can
    push the newest user message past one page of agent items, so walk back
    up to ACTIVITY_PAGES pages, stopping at the first user item. A subagent is
    left out, as it is in the inbox: its parent thread carries the work that
    matters.
    """
    page = await call(
        session,
        "t3_thread_list",
        {"allProjects": True, "includeSubagents": False, "limit": ACTIVITY_THREADS},
        env,
    )
    newest = None
    for thread in (page.get("threads") or [])[:ACTIVITY_THREADS]:
        item = await newest_user_in_thread(session, thread["threadId"], env)
        if item is None:
            continue
        when = moment(item.get("updatedAt"))
        if when is not None and (newest is None or when > newest["when"]):
            newest = {
                "threadId": thread["threadId"],
                "itemId": item.get("itemId"),
                "at": item.get("updatedAt"),
                "when": when,
            }
    return newest


async def newest_user_in_thread(session, thread_id: str, env: str | None = None):
    """One thread's newest user item, walking back a bounded number of pages."""
    position = END
    for _ in range(ACTIVITY_PAGES):
        payload = await call(
            session,
            "t3_thread_read",
            {
                "threadId": thread_id,
                "view": "activity",
                "limit": ACTIVITY_ITEMS,
                "maxCharsPerItem": 1,
                "beforePosition": position,
            },
            env,
        )
        items = payload.get("items") or []
        for item in reversed(items):
            if item.get("createdBy") == "user":
                return item
        earlier = payload.get("earlierPosition")
        if earlier is None or earlier == position or not items:
            return None
        position = earlier
    return None


async def wait_run(session, thread_id: str, seconds: float, env: str | None = None):
    """Wait for the run within the deadline, then read what to print.

    The server ends one wait at 45 seconds, so a longer deadline takes more
    than one call. A wait that hands back `next` is asking to end the turn,
    not for another wait.

    A run still open shows its last activity item, so a timeout says what the
    thread is doing. A finished run shows its last answer, or its last activity
    item when it gave none, so a failed or stopped run still shows why.
    """
    deadline = time.monotonic() + seconds
    while True:
        remaining = max(1.0, deadline - time.monotonic())
        waited = await call(
            session,
            "t3_thread_wait",
            {"threadId": thread_id, "timeoutMs": int(remaining * 1000)},
            env,
        )
        if not waited.get("timedOut") or waited.get("next"):
            break
        if time.monotonic() >= deadline:
            break
    if waited.get("timedOut") or waited.get("status") not in FINISHED_STATUSES:
        return waited, await last_activity(session, thread_id, env)
    payload = await call(
        session,
        "t3_thread_read",
        {
            "threadId": thread_id,
            "view": "messages",
            "limit": 10,
            "maxCharsPerItem": TAIL_CHARS,
            "beforePosition": END,
        },
        env,
    )
    items = payload.get("items") or []
    assistant = [item for item in items if item.get("type") == "assistant_message"]
    run_id = waited.get("runId")
    if run_id:
        assistant = [item for item in assistant if item.get("runId") == run_id]
    if assistant:
        return waited, assistant[-1:]
    return waited, await last_activity(session, thread_id, env)


def exit_of(waited: dict | None, error=None, notify_error=None) -> int:
    """The exit status a waited run deserves, with a watcher miss included."""
    if error is not None or notify_error is not None:
        return EXIT_FAILED
    if waited is None:
        return EXIT_OK
    if waited.get("timedOut"):
        return EXIT_RUNNING
    return EXIT_OK if waited.get("status") in FINISHED_STATUSES else EXIT_FAILED


def report_wait(
    machine: str,
    thread_id: str,
    waited: dict,
    items: list[dict],
) -> int:
    """Print a run that was waited for and return its exit status."""
    running = bool(waited.get("timedOut"))
    status = waited.get("status") or "done"
    print(f"{label(machine, thread_id)}  {'still running' if running else status}")
    print_items(items)
    return exit_of(waited)


def fetch_threads(name: str, entry: dict, env: str | None, args):
    """One machine's threads on every page, and its project titles.

    Name labels messages, entry opens the session, env routes the tools.
    A project miss comes back as a Problem. Subagents stay out, because the
    inbox lists only top-level threads and their parent carries their work.
    """
    # One page holds 100; a limit only needs that many rows from each machine,
    # and no limit pages through every unsettled thread.
    page_size = min(args.limit, 100) if args.limit else 100
    arguments = {"limit": page_size, "includeSubagents": False}
    if not args.include_settled:
        arguments["settled"] = False
    if args.search:
        arguments["titleContains"] = args.search
    arguments = args_for(env, "t3_thread_list", arguments)

    async def load(session):
        title_error = None
        try:
            projects = await projects_on(session, env)
        except t3mcp.Failure as error:
            # Without a title a thread still lists; only --project needs the list.
            if args.project is not None:
                raise
            projects = []
            title_error = str(error)
        titles = {
            project["id"]: project.get("title") or ""
            for project in projects
            if not project.get("deletedAt")
        }
        if args.project is None:
            arguments["allProjects"] = True
        else:
            live = projects_of({"projects": projects})
            # allProjects would override projectId on the server.
            project, problem = pick_project(live, args.project, name)
            if problem is not None:
                return Problem(problem)
            arguments["projectId"] = project["id"]
        page = await threads_of(session, arguments, args.limit)
        scheduled, scheduled_error = [], None
        task_arguments = {}
        if "projectId" in arguments:
            task_arguments["projectId"] = arguments["projectId"]
        try:
            payload = await call(
                session, "list_scheduled_tasks", task_arguments, env
            )
            scheduled = payload.get("tasks") or []
        except t3mcp.Failure as error:
            # A thread still lists when the schedule tool is unavailable.
            scheduled_error = str(error)
        page["scheduledTasks"] = scheduled
        if title_error is not None:
            page["projectError"] = title_error
        if scheduled_error is not None:
            page["scheduledError"] = scheduled_error
        return page, titles

    return t3mcp.run_mcp(entry, load)


def command_ps(args) -> int:
    if args.project is not None and not args.project.strip():
        raise Usage("--project needs a name or path")
    states = routed_entries()
    routes = [(name, entry, env) for name, entry, env in states if entry is not None]
    answers = spread(lambda name, entry, env: fetch_threads(name, entry, env, args), routes)
    found, problems, payload, misses = [], [], {}, []
    scheduled = {}
    answered = False
    for name, answer in answers:
        if isinstance(answer, Problem):
            payload[name] = {"error": answer.message}
            misses.append(answer.message)
            problems.append((name, "no project", "-", "", "", "no match"))
            continue
        if isinstance(answer, t3mcp.Failure):
            payload[name] = {"error": str(answer)}
            problems.append((name, "no answer", "-", "", "", "-"))
            continue
        page, titles = answer
        payload[name] = page
        if page.get("projectError"):
            print(
                f"threads: {name}: project titles unavailable: {page['projectError']}",
                file=sys.stderr,
            )
        if page.get("scheduledError"):
            print(
                f"threads: {name}: schedules unavailable: {page['scheduledError']}",
                file=sys.stderr,
            )
        for task in page.get("scheduledTasks") or []:
            if task.get("boundThreadId"):
                scheduled[(name, bare(task["boundThreadId"]))] = task
        answered = True
        for thread in page.get("threads") or []:
            found.append((thread.get("updatedAt") or "", name, thread, titles))
    for name, message in unlinked(states):
        problems.append((name, "not linked", "-", "", "", t3mcp.LINK_HELP))
        payload[name] = {"error": message}
    found.sort(key=lambda row: row[0], reverse=True)
    rows = [
        (
            label(name, thread["threadId"]),
            state_of(thread),
            schedule_cell(scheduled.get((name, bare(thread["threadId"])))),
            titles.get(thread.get("projectId")) or "-",
            model_of(thread),
            thread.get("title") or "(untitled)",
        )
        for _, name, thread, titles in (found[: args.limit] if args.limit else found)
    ]
    rows += problems
    failed = any(isinstance(answer, t3mcp.Failure) for _, answer in answers)
    if misses and not answered and not failed:
        # Every machine that answered had no such project, so no row can help.
        if args.json:
            print(json.dumps(payload, indent=2, ensure_ascii=False))
            return EXIT_USAGE
        raise Usage("\n\n".join(misses))
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK if answered else EXIT_FAILED
    for name, answer in answers:
        if isinstance(answer, Problem):
            print(f"threads: {answer.message}", file=sys.stderr)
        elif isinstance(answer, t3mcp.Failure):
            print(f"threads: {answer}", file=sys.stderr)
    for line in table(rows):
        print(line)
    if not found and answered:
        empty = "no threads" if args.include_settled else "no unsettled threads"
        print(f"{empty} in {args.project}" if args.project else empty)
    return EXIT_OK if answered else EXIT_FAILED


def command_activity(args) -> int:
    states = routed_entries()
    routes = [(name, entry, env) for name, entry, env in states if entry is not None]
    failures = unlinked(states)
    payload = {name: {"error": message} for name, message in failures}

    def check(name, entry, env):

        async def load(session):
            return await newest_user_item(session, env)

        return t3mcp.run_mcp(entry, load)

    answers = spread(check, routes) if routes else []
    newest = None
    for name, answer in answers:
        if isinstance(answer, t3mcp.Failure):
            failures.append((name, str(answer)))
            payload[name] = {"error": str(answer)}
            continue
        if answer is None:
            payload[name] = None
            continue
        seconds = max(0.0, (datetime.now(timezone.utc) - answer["when"]).total_seconds())
        payload[name] = {
            "threadId": answer["threadId"],
            "itemId": answer["itemId"],
            "at": answer["at"],
            "ageSeconds": int(seconds),
        }
        if newest is None or answer["when"] > newest[1]["when"]:
            newest = (name, answer, seconds)

    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK

    for name, message in failures:
        where = "" if name in message else f"{name}: "
        print(f"threads: {where}{message}", file=sys.stderr)
    if newest is None:
        print("unknown")
        return EXIT_OK

    machine, found, seconds = newest
    if args.minutes is not None:
        state = "fresh" if seconds <= args.minutes * 60 else "stale"
    else:
        state = age_text(found["at"])
    print(f"{state} {label(machine, found['threadId'])} {found['at']}")
    return EXIT_OK


def command_projects(args) -> int:
    states = routed_entries()
    routes = [(name, entry, env) for name, entry, env in states if entry is not None]

    def check(name, entry, env):

        async def load(session):
            return await projects_on(session, env)

        return t3mcp.run_mcp(entry, load)

    answers = spread(check, routes)
    payload, rows, empty, notes = {}, [], [], []
    answered = False
    for name, answer in answers:
        if isinstance(answer, t3mcp.Failure):
            payload[name] = {"error": str(answer)}
            print(f"threads: {answer}", file=sys.stderr)
            continue
        projects = projects_of({"projects": answer})
        payload[name] = {"projects": projects}
        answered = True
        if not projects:
            empty.append(name)
            continue
        rows += [
            (name, project.get("title") or "", project.get("workspaceRoot") or "")
            for project in projects
        ]
    for name, message in unlinked(states):
        payload[name] = {"error": message}
        notes.append(message)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK if answered else EXIT_FAILED
    for note in notes:
        print(f"threads: {note}", file=sys.stderr)
    for line in table(rows):
        print(line)
    for name in empty:
        print(f"{name} has no projects")
    return EXIT_OK if answered else EXIT_FAILED


def local_machine() -> str | None:
    """The fixed machine this CLI runs on, or None when the hostname says nothing."""
    name = socket.gethostname().split(".")[0].lower()
    return name if name in MACHINES else None


def project_root(machine: str, path: str, create: bool) -> Path:
    """The workspace root to register, checked only on this CLI's machine.

    A path for another machine, or for one this hostname does not name, is used
    as given, so it has to be absolute; only T3 there can say whether it exists.
    """
    here = local_machine()
    if machine != here:
        root = Path(path)
        if not root.is_absolute():
            note = "" if here else "; this host is not homelab or asus"
            raise Usage(f"PATH must be absolute for {machine}{note}")
        return root
    root = Path(path).expanduser()
    if not root.is_absolute():
        root = Path.cwd() / root
    root = root.resolve()
    if root.exists() and not root.is_dir():
        raise Usage(f"{root} is not a directory")
    if not root.exists() and not create:
        raise Usage(f"no directory at {root}; pass --create to make it")
    return root


def command_project_add(args) -> int:
    """Register a directory on one machine as a project."""
    machine, entry, env = picked(args.server)
    if not args.path.strip():
        raise Usage("PATH is empty")
    root = project_root(machine, args.path, args.create)
    if args.title is None:
        title = root.name
        if not title:
            raise Usage(f"{root} has no name; pass --title")
    else:
        title = args.title.strip()
        if not title:
            raise Usage("--title is empty")
    arguments = {"title": title, "workspaceRoot": str(root)}
    if args.create:
        arguments["createWorkspaceRootIfMissing"] = True
    project = t3mcp.one(
        entry, "t3_project_create", **args_for(env, "t3_project_create", arguments)
    )
    if args.json:
        print(json.dumps(project, indent=2, ensure_ascii=False))
        return EXIT_OK
    print(
        f"added {machine} project {project.get('title') or title}  "
        f"{project.get('workspaceRoot') or root}"
    )
    return EXIT_OK


def command_project_remove(args) -> int:
    """Delete one machine's project registration; the folder stays."""
    machine, entry, env = picked(args.server)
    if not args.project.strip():
        raise Usage("PROJECT is empty")

    async def remove(session):
        projects = [
            project
            for project in await projects_on(session, env)
            if not project.get("deletedAt")
        ]
        project, problem = pick_project(projects, args.project, machine)
        if problem is not None:
            return Problem(problem)
        arguments = {"projectId": project["id"]}
        if args.force:
            arguments["force"] = True
        deleted = await call(session, "t3_project_delete", arguments, env)
        return deleted, project

    answer = t3mcp.run_mcp(entry, remove)
    if isinstance(answer, Problem):
        raise Usage(answer.message)
    deleted, project = answer
    if args.json:
        print(json.dumps(deleted, indent=2, ensure_ascii=False))
        return EXIT_OK
    print(
        f"removed {machine} project {project.get('title') or project['id']}  "
        f"{project.get('workspaceRoot') or ''}".rstrip()
    )
    return EXIT_OK


def started_line(machine: str, started: dict) -> str:
    return (
        f"started {label(machine, started['threadId'])}  {started.get('link') or ''}"
    ).rstrip()


async def snooze(session, thread_id: str, env: str | None = None) -> dict:
    """Hide a thread from the user until `threads inbox` wakes it."""
    return await call(
        session,
        "t3_thread_organize",
        {
            "threadId": thread_id,
            "action": "snooze",
            "snoozedUntil": SNOOZE_UNTIL,
        },
        env,
    )


async def retitle(session, thread_id: str, title: str, env: str | None = None) -> dict:
    """Rename a thread's title; the update answer.

    The rename action is the live one: t3_thread_update takes
    {"action": "rename", "title": ...}, confirmed against the tool schema
    2026-12-09 (its other action is regenerate_title).
    """
    return await call(
        session,
        "t3_thread_update",
        {
            "threadId": thread_id,
            "action": "rename",
            "title": title,
        },
        env,
    )


def start_arguments(machine, title, task, project, heavy, mode):
    """t3_thread_launch arguments; raises Usage on a blank project or task."""
    arguments = {
        "title": title,
        "modelSelection": model_for(machine, heavy),
        "clientRequestId": str(uuid.uuid4()),
    }
    arguments["runtimeMode"] = mode
    if project is not None and not project.strip():
        raise Usage("--project needs a name or path")
    if task is not None:
        text = text_of(task)
        if not text.strip():
            raise Usage("--task read nothing; leave it out to start an idle thread")
        arguments["message"] = text
    return arguments


async def launch_snoozed(session, env, machine, arguments, project,
                         on_started=None):
    """Launch one thread and snooze it; (started, warning_or_None).

    on_started runs with the launch answer before the snooze, so the cli
    can print the id before anything that can hang. A project pick miss
    raises Usage; only the snooze stays a warning.
    """
    if project:
        projects = projects_of({"projects": await projects_on(session, env)})
        picked_project, problem = pick_project(projects, project, machine)
        if problem is not None:
            raise Usage(problem)
        arguments["projectId"] = picked_project["id"]
    else:
        arguments["scratch"] = True
    started = await call(session, "t3_thread_launch", arguments, env)
    if on_started is not None:
        on_started(started)
    warning = None
    try:
        await snooze(session, started["threadId"], env)
    except t3mcp.Failure as error:
        warning = t3mcp.Failure(
            f"could not snooze {label(machine, started['threadId'])}: {error}"
        )
    return started, warning


def start_thread(project, title, task=None, server=None, heavy=False, mode=None):
    """Launch a snoozed thread and return its id.

    project names the T3 project, or None for scratch; task is the first
    message, or None for an idle thread. A snooze failure raises, because
    callers ask for the thread snoozed.
    """
    machine, entry, env = picked(server)
    arguments = start_arguments(
        machine, title, task, project, heavy, access_mode(mode)
    )

    async def launch(session):
        started, warning = await launch_snoozed(
            session, env, machine, arguments, project
        )
        if warning is not None:
            raise warning
        return started

    return t3mcp.run_mcp(entry, launch)["threadId"]


def command_start(args) -> int:
    machine, entry, env = picked(args.server)
    mode = access_mode(args.mode)
    arguments = start_arguments(
        machine, args.title, args.task, args.project, args.heavy, mode
    )
    notify_error = None

    def announce(started):
        nonlocal notify_error
        if not args.json:
            # The id must reach stdout before anything that can hang.
            print(started_line(machine, started), flush=True)
        if args.notify_me:
            target = f"{machine}/{started['threadId']}"
            notify_error = register_requested(args, target)

    async def launch(session):
        try:
            started, warning = await launch_snoozed(
                session, env, machine, arguments, args.project, announce
            )
        except Usage as error:
            return Problem(str(error))
        if not args.wait:
            return started, None, [], None, warning
        try:
            waited, items = await wait_run(
                session, started["threadId"], WAIT_SECONDS, env
            )
        except t3mcp.Failure as error:
            return (
                started,
                None,
                [],
                t3mcp.Failure(f"wait failed: {error}"),
                warning,
            )
        return started, waited, items, None, warning

    answer = t3mcp.run_mcp(entry, launch)
    if isinstance(answer, Problem):
        raise Usage(answer.message)
    started, waited, items, error, warning = answer
    if args.json:
        payload = {"launch": started}
        if notify_error is not None:
            payload["notifyError"] = str(notify_error)
        if waited is not None:
            payload.update({"wait": waited, "items": items})
        if warning is not None:
            payload["snoozeError"] = str(warning)
        if error is not None:
            payload["error"] = str(error)
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return exit_of(waited, error, notify_error)
    if warning is not None:
        print(f"threads: {warning}", file=sys.stderr)
    if error is not None:
        print(f"threads: {error}", file=sys.stderr)
        return EXIT_FAILED
    if notify_error is not None:
        print(f"threads: {notify_error}", file=sys.stderr)
    if not args.wait:
        return EXIT_FAILED if notify_error is not None else EXIT_OK
    status = report_wait(machine, started["threadId"], waited, items)
    return EXIT_FAILED if notify_error is not None else status


def command_wait(args) -> int:
    async def action(session, env, machine, thread):
        return await wait_run(session, thread["threadId"], args.timeout, env)

    try:
        machine, thread, (waited, items) = on_agent(args.id, "wait", action)
    except Usage as error:
        raise t3mcp.Failure(str(error))
    if args.json:
        print(
            json.dumps(
                {"wait": waited, "items": items}, indent=2, ensure_ascii=False
            )
        )
        return exit_of(waited)
    return report_wait(machine, thread["threadId"], waited, items)


def command_read(args) -> int:
    cap = args.full if args.full is not None else TAIL_CHARS
    # Reading the server's maximum gives a filtered read the best chance of
    # filling --limit; a single page is all it looks at.
    fetch = READ_ITEMS if args.no_toolcalls else args.limit

    async def action(session, env, machine, thread):
        return await call(
            session,
            "t3_thread_read",
            {
                "threadId": thread["threadId"],
                "view": "activity",
                "limit": fetch,
                "maxCharsPerItem": cap,
                "beforePosition": END,
            },
            env,
        )

    _, _, payload = None, None, None
    try:
        _, _, payload = on_agent(args.id, "read", action)
    except Usage as error:
        raise t3mcp.Failure(str(error))
    if args.no_toolcalls:
        kept = [
            item
            for item in payload.get("items") or []
            if item.get("type") not in TOOL_TYPES
        ]
        payload["items"] = kept[-args.limit :]
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    print_items(payload.get("items") or [])
    return EXIT_OK


def send_arguments(thread, message, fresh):
    """t3_thread_send arguments for one message into a resolved thread.

    fresh asks for a new provider session, keeping the thread id; the flag
    travels as freshContext, as the schema names it. `command_send --fresh`
    and `send_text(fresh=True)` both come through here.
    """
    arguments = {"threadId": thread["threadId"], "message": message}
    if fresh:
        arguments["freshContext"] = True
    return arguments


def send_text(thread_id: str, message: str, fresh: bool = False) -> dict:
    """Deliver one message through the same path as `command_send`.

    No flag parsing, no printing, no waiting: on_agent resolves the id to
    its machine and thread, then the action sends through t3_thread_send and
    restores the launch's own indefinite snooze, as the command does. fresh
    drops the earlier context like `command_send --fresh`, keeping the same
    thread id. "-" stays a literal message here, never stdin. A failed
    re-snooze stays silent because the message is already delivered; the
    command only warns there too, and a library call has nowhere to warn. A
    failed send, or an unknown id, raises t3mcp.Failure.
    """
    if not isinstance(thread_id, str) or not thread_id.strip():
        raise Usage("send_text needs a thread id")
    if not isinstance(message, str) or not message.strip():
        raise Usage("send_text needs a message; it read nothing")

    async def action(session, env, machine, thread):
        arguments = send_arguments(thread, message, fresh)
        sent = await call(session, "t3_thread_send", arguments, env)
        if thread.get("snoozedUntil") == SNOOZE_UNTIL:
            try:
                await snooze(session, thread["threadId"], env)
            except t3mcp.Failure:
                pass
        return sent

    _, _, sent = on_agent(thread_id, "send", action)
    return sent


def resolve_thread(project_title: str, thread_title: str) -> str:
    """The thread id for an exact project plus title match, on homelab only.

    The threads-module version of discord-bot-service's resolve_heartbeat:
    homelab's entry opens the session, projects_on and threads_of page the
    lists, and anything but one live match raises. Only live projects count
    (not deleted, not archived) and only unsettled threads count. A blank title
    is Usage; zero or repeat matches for the project or the thread raise
    t3mcp.Failure.
    """
    if not isinstance(project_title, str) or not project_title.strip():
        raise Usage("resolve_thread needs a project title")
    if not isinstance(thread_title, str) or not thread_title.strip():
        raise Usage("resolve_thread needs a thread title")
    _, entry = homelab()

    def lookup(session):
        async def run():
            projects = [
                project
                for project in await projects_on(session)
                if not project.get("deletedAt") and not project.get("archivedAt")
            ]
            matches = [p for p in projects if p.get("title") == project_title]
            if len(matches) != 1:
                raise t3mcp.Failure(
                    f"found {len(matches)} projects titled {project_title!r}, want 1"
                )
            page = await threads_of(
                session,
                {
                    "projectId": matches[0]["id"],
                    "includeSubagents": False,
                    "limit": 100,
                },
            )
            threads = [
                thread
                for thread in page.get("threads") or []
                if thread.get("title") == thread_title and not thread.get("settled")
            ]
            if len(threads) != 1:
                raise t3mcp.Failure(
                    f"found {len(threads)} threads titled {thread_title!r} "
                    f"in project {project_title!r}, want 1"
                )
            return threads[0]["threadId"]

        return run()

    return t3mcp.run_mcp(entry, lookup)


def command_send(args) -> int:
    if args.message is None and sys.stdin.isatty():
        raise Usage("send needs a message: pass MSG, or - to read stdin")
    message = text_of(args.message)
    if message is None:
        message = sys.stdin.read()
    if not message.strip():
        raise Usage("send needs a message; it read nothing")
    notify_error = None

    async def action(session, env, machine, thread):
        nonlocal notify_error
        arguments = send_arguments(thread, message, args.fresh)
        # A send dispatches a run, and dispatch wakes the thread. Restore only
        # the launch's own indefinite snooze: a real wake time belongs to the
        # user or to T3's limit recovery, and re-snoozing would clobber it.
        mine = thread.get("snoozedUntil") == SNOOZE_UNTIL
        sent = await call(session, "t3_thread_send", arguments, env)
        if not args.json:
            # The id must reach stdout before anything that can hang.
            print(f"sent {label(machine, thread['threadId'])}", flush=True)
        if args.notify_me:
            target = f"{machine}/{thread['threadId']}"
            notify_error = register_requested(args, target)
        warning = None
        if mine:
            try:
                await snooze(session, thread["threadId"], env)
            except t3mcp.Failure as error:
                warning = t3mcp.Failure(
                    f"sent {label(machine, thread['threadId'])} but could not "
                    f"snooze it: {error}"
                )
        if not args.wait:
            return sent, None, [], None, warning
        try:
            waited, items = await wait_run(
                session, thread["threadId"], WAIT_SECONDS, env
            )
        except t3mcp.Failure as error:
            return (
                sent,
                None,
                [],
                t3mcp.Failure(f"wait failed: {error}"),
                warning,
            )
        return sent, waited, items, None, warning

    machine, thread, (sent, waited, items, error, warning) = on_agent(
        args.id, "send", action
    )
    if args.json:
        payload = {"send": sent}
        if notify_error is not None:
            payload["notifyError"] = str(notify_error)
        if waited is not None:
            payload.update({"wait": waited, "items": items})
        if warning is not None:
            payload["snoozeError"] = str(warning)
        if error is not None:
            payload["error"] = str(error)
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return exit_of(waited, error, notify_error)
    if warning is not None:
        print(f"threads: {warning}", file=sys.stderr)
    if error is not None:
        print(f"threads: {error}", file=sys.stderr)
        return EXIT_FAILED
    if notify_error is not None:
        print(f"threads: {notify_error}", file=sys.stderr)
    if not args.wait:
        return EXIT_FAILED if notify_error is not None else EXIT_OK
    status = report_wait(machine, thread["threadId"], waited, items)
    return EXIT_FAILED if notify_error is not None else status


def command_stop(args) -> int:
    async def action(session, env, machine, thread):
        arguments = {"threadId": thread["threadId"], "stop": True}
        if args.reason:
            arguments["reason"] = args.reason
        return await call(session, "t3_thread_interrupt", arguments, env)

    machine, thread, payload = on_agent(args.id, "stop", action)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    if payload.get("status") == "no_active_run":
        print(f"nothing was running on {label(machine, thread['threadId'])}")
    else:
        print(f"stopped {label(machine, thread['threadId'])}")
    return EXIT_OK


def command_settle(args) -> int:
    action_name = "unsettle" if args.reopen else "settle"

    async def action(session, env, machine, thread):
        return await call(
            session,
            "t3_thread_organize",
            {"threadId": thread["threadId"], "action": action_name},
            env,
        )

    machine, thread, payload = on_agent(args.id, "settle", action)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    print(f"{'reopened' if args.reopen else 'settled'} {label(machine, thread['threadId'])}")
    return EXIT_OK


def command_snooze(args) -> int:
    async def action(session, env, machine, thread):
        return await snooze(session, thread["threadId"], env)

    machine, thread, payload = on_agent(args.id, "snooze", action)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    print(f"snoozed {label(machine, thread['threadId'])}")
    return EXIT_OK


def command_inbox(args) -> int:
    async def action(session, env, machine, thread):
        if thread.get("settled"):
            # A settled thread stays out of the inbox, so reopen it first.
            await call(
                session,
                "t3_thread_organize",
                {"threadId": thread["threadId"], "action": "unsettle"},
                env,
            )
        return await call(
            session,
            "t3_thread_organize",
            {"threadId": thread["threadId"], "action": "unsnooze"},
            env,
        )

    machine, thread, payload = on_agent(args.id, "inbox", action)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    print(f"in the inbox {label(machine, thread['threadId'])}")
    return EXIT_OK


def task_summary(task: dict, thread_id: str, fallback_link: str) -> dict:
    """How a bound task reads: its own fields, the thread and link as fallbacks."""
    return {
        "scheduledTaskId": task.get("scheduledTaskId"),
        "boundThreadId": task.get("boundThreadId") or thread_id,
        "nextRunAt": task.get("nextRunAt"),
        "link": task.get("link") or fallback_link,
        "title": task.get("title") or "",
    }


def report_scheduled(machine: str, summary: dict) -> None:
    """The bound-task line and link both schedule paths print."""
    bound = summary["boundThreadId"]
    print(f"scheduled {label(machine, bound)}  {summary['title']}".rstrip())
    if summary["link"]:
        print(summary["link"])


def command_schedule(args) -> int:
    """Bind an existing thread to a scheduled task, or list, cancel, pause or resume."""
    modes = [
        ("--list", args.list),
        ("--cancel", args.cancel is not None),
        ("--disable", args.disable is not None),
        ("--enable", args.enable is not None),
    ]
    chosen = [name for name, on in modes if on]
    if len(chosen) > 1:
        raise Usage(f"{' and '.join(chosen)} are separate; pick one")
    if args.word and chosen:
        raise Usage(f"{chosen[0]} takes no --word")
    if args.list:
        return command_schedule_list(args)
    if args.cancel is not None:
        return command_schedule_cancel(args)
    if args.disable is not None:
        return command_schedule_set_enabled(args, False)
    if args.enable is not None:
        return command_schedule_set_enabled(args, True)
    thread_ref = args.id
    if thread_ref is None or args.prompt is None or args.schedule is None:
        raise Usage("schedule needs ID PROMPT and SCHEDULE, or --list / --cancel ID")
    if not thread_ref.strip():
        raise Usage("ID needs a thread id")
    if not args.prompt.strip():
        raise Usage("PROMPT needs a file")
    schedule = parse_schedule(args.schedule)
    if schedule["type"] == "once":
        when = moment(schedule["runAt"])
        if when is not None and when <= datetime.now(timezone.utc):
            raise Usage(f"{schedule['runAt']} is not in the future")
    thread_machine, thread_prefix = split_thread_ref(thread_ref)
    machine, entry, env = picked(thread_machine or args.server)
    # The thread this command runs in, when T3 gave it a session. Only a target
    # that is this same thread takes the direct path; every other target keeps
    # the message path, so a stray session never hijacks it.
    self_entry = t3mcp.thread_entry()
    self_id = t3mcp.thread_id()

    async def setup(session):
        raw_ref = thread_ref.strip()
        prefix = thread_prefix
        if not prefix:
            return Problem("ID needs a thread id")
        thread, problem = await resolve(session, env, machine, prefix, "schedule")
        if problem is not None:
            return Problem(problem.message)
        if thread is None:
            return Problem(f"no thread on {machine} matches {raw_ref}")
        if thread.get("settled"):
            return Problem(
                f"thread {label(machine, thread['threadId'])} is settled; "
                "start a fresh thread first"
            )
        try:
            live = await projects_on(session, env)
        except t3mcp.Failure as error:
            return Problem(str(error))
        projects = projects_of({"projects": live})
        if args.project is not None:
            if not args.project.strip():
                return Problem("--project needs a name or path")
            project, problem = pick_project(projects, args.project, machine)
            if problem is not None:
                return Problem(problem)
        else:
            pid = thread.get("projectId")
            project = next(
                (item for item in projects if item.get("id") == pid), None
            )
            if project is None:
                return Problem(
                    f"no project on {machine} holds thread "
                    f"{label(machine, thread['threadId'])}; pass --project"
                )
        root_text = project.get("workspaceRoot")
        if not root_text:
            return Problem(f"no project root on {machine} for {project.get('title') or project.get('id')}")
        root = Path(root_text).expanduser().resolve()
        raw_prompt = args.prompt.strip()
        path = prompt_path(raw_prompt, root)
        title = Path(raw_prompt).stem.strip()
        if not title:
            return Problem("PROMPT needs a file name; it has no stem")
        thread_id = bare(thread["threadId"])
        prompt = title if args.word else pointer_prompt(path, root, thread_id)
        arguments = {
            "projectId": project["id"],
            "title": title,
            "prompt": prompt,
            "schedule": schedule,
            "freshSession": True,
            "bindToCurrentThread": True,
            "enabled": True,
        }
        matches = await scheduled_tasks_titled(
            session, project["id"], title, env
        )
        if len(matches) > 1:
            return Problem(
                f"{len(matches)} scheduled tasks in "
                f"{project.get('title') or project['id']} are titled {title!r}; "
                "cancel one first"
            )
        elsewhere = bound_elsewhere(matches[0] if matches else None, thread_id)
        if elsewhere:
            return Problem(
                f"task {title!r} is already bound to "
                f"{label(machine, elsewhere)}; cancel it first"
            )
        if matches:
            arguments["scheduledTaskId"] = matches[0]["scheduledTaskId"]
        if self_entry and self_id and bare(thread["threadId"]) == bare(self_id):
            return project, thread, arguments, None, True
        text = (
            "Call schedule_task with exactly these arguments "
            "and report back the scheduledTaskId and nextRunAt:\n"
            + json.dumps(arguments, ensure_ascii=False)
        )
        sent = await call(
            session,
            "t3_thread_send",
            {"threadId": thread["threadId"], "message": text, "mode": "auto"},
            env,
        )
        return project, thread, arguments, sent, False

    answer = t3mcp.run_mcp(entry, setup)
    if isinstance(answer, Problem):
        raise Usage(answer.message)
    project, thread, arguments, sent, direct = answer
    thread_id = thread["threadId"]
    if direct:
        # No fallback to the message path: a failed direct call is reported as
        # the tool's own Failure, never retried through an agent. The session is
        # this thread's own, so the call carries no environment id.
        task = t3mcp.run_mcp(
            self_entry,
            lambda session: call(session, "schedule_task", arguments),
        )
        if not isinstance(task, dict):
            raise t3mcp.Failure(
                f"schedule_task: unexpected answer {one_line(str(task))}"
            )
        # schedule_task returns no link today, so the thread's own link stands
        # in, the same fallback the --wait report uses.
        summary = task_summary(task, thread_id, thread.get("link") or "")
        if args.json:
            print(
                json.dumps(
                    {
                        "threadId": thread_id,
                        "projectId": project["id"],
                        "taskArguments": arguments,
                        "task": {
                            key: summary[key]
                            for key in (
                                "scheduledTaskId",
                                "boundThreadId",
                                "nextRunAt",
                                "link",
                            )
                        },
                    },
                    indent=2,
                    ensure_ascii=False,
                )
            )
            return EXIT_OK
        report_scheduled(machine, summary)
        return EXIT_OK
    link = ""
    if isinstance(sent, dict):
        link = sent.get("link") or ""
    link = link or thread.get("link") or ""
    if args.json:
        print(
            json.dumps(
                {
                    "threadId": thread_id,
                    "projectId": project["id"],
                    "taskArguments": arguments,
                    "send": sent,
                },
                indent=2,
                ensure_ascii=False,
            )
        )
        if not args.wait:
            return EXIT_OK
    else:
        print(f"sent {label(machine, thread_id)}")
        if link:
            print(link)
        if not args.wait:
            return EXIT_OK

    async def follow(session):
        return await wait_for_bound_task(
            session, project["id"], arguments["title"], thread_id, env
        )

    found = t3mcp.run_mcp(entry, follow)
    title = arguments["title"]
    elsewhere = bound_elsewhere(found, thread_id)
    if elsewhere:
        raise Usage(
            f"task {title!r} is bound to {label(machine, elsewhere)}; cancel it first"
        )
    if args.json:
        print(json.dumps({"task": found}, indent=2, ensure_ascii=False))
        return EXIT_OK
    thread_label = label(machine, thread_id)
    if bound_to_thread(found, thread_id):
        report_scheduled(machine, task_summary(found, thread_id, link))
        return EXIT_OK
    if found is None:
        print(
            f"no task titled {title!r} appeared in {SCHEDULE_WAIT_SECONDS}s; "
            f"{thread_label} may still bind it in this run, or on its next run"
        )
    else:
        print(
            f"task {title!r} exists without a binding to {thread_label}; "
            "it may bind in this run, or on its next run"
        )
    return EXIT_OK



def command_schedule_list(args) -> int:
    """Every task on homelab, soonest first."""
    if args.id is not None or args.prompt is not None or args.schedule is not None:
        raise Usage("--list takes no ID PROMPT or SCHEDULE")
    if args.project is not None and not args.project.strip():
        raise Usage("--project needs a name or path")
    machine, entry = homelab()
    env = None

    async def load(session):
        title_error = None
        try:
            all_projects = await projects_on(session, env)
        except t3mcp.Failure as error:
            # Without a title a task still lists; only --project needs the list.
            if args.project is not None:
                raise
            all_projects = []
            title_error = str(error)
        titles = {
            project["id"]: project.get("title") or ""
            for project in all_projects
            if not project.get("deletedAt")
        }
        arguments = {}
        if args.project is not None:
            project, problem = pick_project(
                projects_of({"projects": all_projects}), args.project, machine
            )
            if problem is not None:
                return Problem(problem)
            arguments["projectId"] = project["id"]
        tasks = (
            await call(session, "list_scheduled_tasks", arguments, env)
        ).get("tasks") or []
        return tasks, titles, title_error

    answer = t3mcp.run_mcp(entry, load)
    if isinstance(answer, Problem):
        raise Usage(answer.message)
    tasks, titles, title_error = answer
    if title_error:
        print(
            f"threads: project titles unavailable: {title_error}", file=sys.stderr
        )
    rows = []
    for task in sorted(
        tasks,
        key=lambda task: (task.get("nextRunAt") or "9999", task.get("title") or ""),
    ):
        if SETUP_MARKER in (task.get("prompt") or ""):
            state = "setup failed"
        elif task.get("blockedByPolicy"):
            state = "blocked"
        elif not task.get("enabled", True):
            state = "paused"
        elif task.get("lastRunStatus") == "failed":
            state = "failed"
        elif task.get("lastRunStatus") == "running":
            state = "running"
        else:
            state = "ready"
        rows.append(
            (
                task_short(task.get("scheduledTaskId") or ""),
                task.get("title") or "(untitled)",
                schedule_text(task.get("schedule") or {}),
                next_text(task.get("nextRunAt")),
                state,
                short(task["boundThreadId"]) if task.get("boundThreadId") else "-",
                titles.get(task.get("projectId")) or "-",
            )
        )
    if args.json:
        print(json.dumps({"tasks": tasks}, indent=2, ensure_ascii=False))
        return EXIT_OK
    if not rows:
        print("no scheduled tasks")
        return EXIT_OK
    rows.insert(
        0, ("task", "title", "schedule", "next", "state", "thread", "project")
    )
    for line in table(rows):
        print(line)
    return EXIT_OK


def command_schedule_cancel(args) -> int:
    """Delete a homelab schedule by title or id and leave its thread alone."""
    if args.id is not None or args.prompt is not None or args.schedule is not None:
        raise Usage("--cancel takes a task title or id, not ID PROMPT or SCHEDULE")
    if args.project is not None and args.project.strip():
        raise Usage("--cancel looks a task up by title or id; leave --project out")
    wanted = args.cancel.strip()
    if not wanted:
        raise Usage("--cancel needs a title or task id")
    _, entry = homelab()
    env = None
    tasks = t3mcp.one(entry, "list_scheduled_tasks").get("tasks") or []
    matches = task_matches(tasks, wanted)
    if not matches:
        raise Usage(f"no scheduled task matches {wanted!r}")
    if len(matches) > 1:
        lines = [f"{len(matches)} scheduled tasks match {wanted!r}:"]
        lines += [
            f"  {task.get('scheduledTaskId')}  {task.get('title')}"
            for task in matches
        ]
        lines.append("pass a short id to choose one")
        raise Usage("\n".join(lines))
    task = matches[0]

    async def remove(session):
        return await call(
            session,
            "delete_scheduled_task",
            {"scheduledTaskId": task["scheduledTaskId"]},
            env,
        )

    deleted = t3mcp.run_mcp(entry, remove)
    if args.json:
        print(
            json.dumps(
                {"deleted": deleted, "task": task},
                indent=2,
                ensure_ascii=False,
            )
        )
        return EXIT_OK
    print(
        f"cancelled {task.get('scheduledTaskId')}  {task.get('title') or ''}".rstrip()
    )
    return EXIT_OK


def command_schedule_set_enabled(args, enabled: bool) -> int:
    """Pause or resume a homelab schedule by title or id and keep its task.

    The update echoes the listed task's title, prompt and schedule and flips
    enabled only. schedule_task keeps whatever the update leaves out, so the
    thread binding stays as it was; a task with no binding gains none.
    """
    verb = "--enable" if enabled else "--disable"
    word = "resumed" if enabled else "paused"
    if args.id is not None or args.prompt is not None or args.schedule is not None:
        raise Usage(f"{verb} takes a task title or id, not ID PROMPT or SCHEDULE")
    if args.project is not None and args.project.strip():
        raise Usage(f"{verb} looks a task up by title or id; leave --project out")
    wanted = (args.enable if enabled else args.disable).strip()
    if not wanted:
        raise Usage(f"{verb} needs a title or task id")
    _, entry = homelab()
    env = None
    tasks = t3mcp.one(entry, "list_scheduled_tasks").get("tasks") or []
    matches = task_matches(tasks, wanted)
    if not matches:
        raise Usage(f"no scheduled task matches {wanted!r}")
    if len(matches) > 1:
        lines = [f"{len(matches)} scheduled tasks match {wanted!r}:"]
        lines += [
            f"  {task.get('scheduledTaskId')}  {task.get('title')}"
            for task in matches
        ]
        lines.append("pass a short id to choose one")
        raise Usage("\n".join(lines))
    task = matches[0]
    arguments = {
        "scheduledTaskId": task["scheduledTaskId"],
        "enabled": enabled,
    }
    for key in ("title", "prompt", "schedule"):
        if key in task:
            arguments[key] = task[key]

    async def update(session):
        return await call(session, "schedule_task", arguments, env)

    updated = t3mcp.run_mcp(entry, update)
    if args.json:
        print(
            json.dumps(
                {"updated": updated, "task": task},
                indent=2,
                ensure_ascii=False,
            )
        )
        return EXIT_OK
    print(
        f"{word} {task.get('scheduledTaskId')}  {task.get('title') or ''}".rstrip()
    )
    return EXIT_OK


def positive(text: str) -> int:
    """An argparse count that has to be 1 or more."""
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return value


def activity_items(text: str) -> int:
    """An argparse count of activity items, up to one page."""
    value = positive(text)
    if value > READ_ITEMS:
        raise argparse.ArgumentTypeError(f"{READ_ITEMS} at most")
    return value


def chars(text: str) -> int:
    """An argparse count of characters, up to the tool result cap."""
    value = positive(text)
    if value > FULL_CHARS:
        raise argparse.ArgumentTypeError(f"{FULL_CHARS} at most")
    return value


def seconds(text: str) -> float:
    """An argparse duration that has to be above zero."""
    value = float(text)
    if value <= 0:
        raise argparse.ArgumentTypeError("must be more than 0")
    return value


def parse(argv: list[str]):
    """Parse the command line, reading - for a thread id from stdin."""
    parser = build_parser()
    args = parser.parse_args(argv)
    args.notify_has_separator = "--" in argv
    if getattr(args, "id", None) == "-":
        args.id = sys.stdin.read().strip()
    if getattr(args, "id", None) is not None and not args.id.strip():
        raise Usage("the id read nothing; pass one, or pipe it to -")
    return args


def add_notify_option(parser: argparse.ArgumentParser) -> None:
    """The one completion-registration flag start and send share."""
    parser.add_argument(
        "--notify-me",
        metavar="CMD",
        help="run CMD once when the thread finishes, without waiting here",
    )


def add_launch_options(parser: argparse.ArgumentParser) -> None:
    """The flags start takes."""
    parser.add_argument("title")
    parser.add_argument("--task", help="first prompt, or - for stdin")
    where = parser.add_mutually_exclusive_group()
    where.add_argument("--project", help="project to work in, by name or path")
    where.add_argument("--scratch", action="store_true", help="no project; the default")
    parser.add_argument(
        "--server",
        choices=MACHINES,
        default=DEFAULT_MACHINE,
        help="machine to start it on; homelab is the default",
    )
    parser.add_argument(
        "--heavy", action="store_true", help="use this machine's heavy model"
    )
    parser.add_argument(
        "--mode",
        choices=RUNTIME_MODES,
        help="runtime mode; full access is the default, and approval-required "
        "is the lowest because T3 has no read-only launch",
    )
    parser.add_argument("--wait", action="store_true", help="wait for the first run")
    add_notify_option(parser)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="threads",
        description="Orchestrate T3 Code threads through homelab's one MCP "
        "session, which reaches asus through its link.",
        epilog="Exit status is 0 when the work finished, 1 when the command "
        "failed or a waited run did not finish, 2 for a usage mistake, and 3 "
        "when a waited thread is still running. A snooze warning after a "
        "delivered start or send does not change that status.",
    )
    parser.add_argument("--json", action="store_true", help="print the tool payloads")
    # The same flag again, so it works after the verb too; SUPPRESS keeps the
    # top-level True when only --json before the verb is given.
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--json", action="store_true", default=argparse.SUPPRESS,
        help="print the tool payloads",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    ps_parser = commands.add_parser(
        "ps",
        parents=[common],
        help="unsettled threads on both machines, newest update first",
        description="Unsettled top-level threads on homelab and asus, newest update "
        "first, with the project each one is in. A row reads working while its "
        "run is live, snoozed when the thread is snoozed, and inbox otherwise. "
        "A schedule column shows a bound task's cadence and next run. "
        "--include-settled also shows settled.",
    )
    ps_parser.add_argument("--project", help="only this project, by name or path")
    ps_parser.add_argument(
        "--limit", type=positive, help="show only this many threads; all by default"
    )
    ps_parser.add_argument("--search", help="only titles containing this text")
    ps_parser.add_argument(
        "--include-settled", action="store_true", help="include settled threads"
    )
    ps_parser.set_defaults(handler=command_ps)

    activity_parser = commands.add_parser(
        "activity",
        parents=[common],
        help="the newest user message on either machine",
        description="Print the newest user-authored item across homelab and asus "
        "as its age, machine and short thread id, and time. A machine that "
        "fails is named on stderr and the other still answers; with no user "
        "item the line is unknown. --minutes N prints fresh or stale for that "
        "many minutes in place of the age.",
    )
    activity_parser.add_argument(
        "--minutes",
        type=positive,
        metavar="N",
        help="print fresh or stale instead of the age",
    )
    activity_parser.set_defaults(handler=command_activity)

    projects_parser = commands.add_parser(
        "projects",
        parents=[common],
        help="list, add, or remove projects",
        description="List every project on both machines, or register a directory "
        "as a project with `projects add PATH`. `projects remove PROJECT` deletes "
        "the registration and leaves the folder on disk.",
    )
    project_commands = projects_parser.add_subparsers(dest="project_command")
    project_commands.add_parser(
        "list", parents=[common], help="every project on both machines"
    )
    projects_parser.set_defaults(handler=command_projects)

    project_add_parser = project_commands.add_parser(
        "add",
        parents=[common],
        help="register a directory as a project",
        description="Register a directory on one machine, titled by its name "
        "unless --title is given. PATH must exist on the target machine unless "
        "--create makes it, and must be absolute for another machine.",
    )
    project_add_parser.add_argument("path")
    project_add_parser.add_argument(
        "--title", help="project title; the folder name by default"
    )
    project_add_parser.add_argument(
        "--create", action="store_true", help="make PATH when it is missing"
    )
    project_add_parser.add_argument(
        "--server",
        choices=MACHINES,
        default=DEFAULT_MACHINE,
        help="machine to register it on; homelab is the default",
    )
    project_add_parser.set_defaults(handler=command_project_add)

    project_remove_parser = project_commands.add_parser(
        "remove",
        parents=[common],
        help="delete a project registration; the folder stays",
        description="Delete a project registration on one machine. The folder on "
        "disk stays. A project that still has threads needs --force to delete it.",
    )
    project_remove_parser.add_argument(
        "project", help="project to remove, by name or path"
    )
    project_remove_parser.add_argument(
        "--force", action="store_true", help="remove even when the project has threads"
    )
    project_remove_parser.add_argument(
        "--server",
        choices=MACHINES,
        default=DEFAULT_MACHINE,
        help="machine to remove it from; homelab is the default",
    )
    project_remove_parser.set_defaults(handler=command_project_remove)

    start_parser = commands.add_parser(
        "start",
        parents=[common],
        help="start a thread that asks to be snoozed and print its id",
        description="Start a thread and print its id. It asks T3 to snooze it, "
        "out of the user's inbox, until `threads inbox` wakes it. T3 still "
        "surfaces a pending approval. It uses the light model unless --heavy. "
        "--notify-me registers a command for the thread's completion and does "
        "not wait for the run.",
    )
    add_launch_options(start_parser)
    start_parser.set_defaults(handler=command_start)

    # Schedule uses ID for two domains. The positional ID is a thread ref.
    # The --cancel, --disable and --enable IDs are scheduled task titles,
    # short ids, or full ids.
    schedule_parser = commands.add_parser(
        "schedule",
        parents=[common],
        help="bind a thread to a prompt file on a schedule",
        description="Bind the thread at ID to the file at PROMPT as a T3 "
        "scheduled task, titled by the file stem. The prompt path resolves "
        "against the thread's own project workspaceRoot, and an absolute "
        "path passes through. The thread binds itself with "
        "bindToCurrentThread, so the command sends it the exact "
        "schedule_task arguments; when ID is the thread the command runs in, "
        "it calls schedule_task there directly instead. --wait polls "
        "the task list instead of waiting on the thread's own run, and "
        "returns at once on the direct path. Re-running the same title in "
        "the same project updates the task. --list shows tasks with their "
        "short ids, and --cancel deletes one by title or id. --disable pauses "
        "one by title or id and --enable resumes it; both keep its prompt, "
        "schedule, title and thread binding and flip enabled only. --word "
        "makes the task prompt the file stem alone, the wake word a bot's own "
        "schedule uses, instead of the pointer text.",
        epilog=f"{SCHEDULE_HELP}. Ex: threads schedule abc12345 "
        "notes/schedules/morning-brief.md 09:00.",
    )
    schedule_parser.add_argument(
        "id",
        nargs="?",
        help="thread to bind, by id prefix with optional machine",
    )
    schedule_parser.add_argument(
        "prompt",
        nargs="?",
        help="prompt file, relative to the thread project root",
    )
    schedule_parser.add_argument(
        "schedule",
        nargs="?",
        help="30m, 1h30m, 09:00, mon-fri@09:00, or 2026-12-01T09:00:00+05:30",
    )
    schedule_parser.add_argument(
        "--project",
        help="project for the prompt file and task; the thread project by default",
    )
    schedule_parser.add_argument(
        "--server",
        choices=MACHINES,
        default=DEFAULT_MACHINE,
        help="machine holding the thread; homelab is the default",
    )
    schedule_parser.add_argument(
        "--wait",
        action="store_true",
        help="poll for the task, then report; returns at once on the direct path",
    )
    schedule_parser.add_argument(
        "--list", action="store_true", help="list scheduled tasks"
    )
    schedule_parser.add_argument(
        "--cancel",
        metavar="ID",
        help="delete a task by title, short id, or full id",
    )
    schedule_parser.add_argument(
        "--disable",
        metavar="ID",
        help="pause a task by title, short id, or full id; "
        "keeps its prompt, schedule, title and thread",
    )
    schedule_parser.add_argument(
        "--enable",
        metavar="ID",
        help="resume a task by title, short id, or full id; "
        "keeps its prompt, schedule, title and thread",
    )
    schedule_parser.add_argument(
        "--word",
        action="store_true",
        help="wake a bot with the word alone: the task prompt is the file stem",
    )
    schedule_parser.set_defaults(handler=command_schedule)

    wait_parser = commands.add_parser(
        "wait",
        parents=[common],
        help="wait for a thread and print its answer",
        description="Wait for a thread's run to finish, then print its last "
        "answer. A timeout prints the last activity item instead and exits 3.",
    )
    wait_parser.add_argument("id")
    wait_parser.add_argument(
        "--timeout",
        type=seconds,
        default=WAIT_SECONDS,
        help=f"seconds to wait (default {WAIT_SECONDS:g})",
    )
    wait_parser.set_defaults(handler=command_wait)

    read_parser = commands.add_parser(
        "read",
        parents=[common],
        help="print a thread's activity, oldest first",
        description="Print a thread's activity trail, oldest first, with its "
        "messages, reasoning, commands and the rest. --no-toolcalls leaves out "
        "commands and other tool calls.",
    )
    read_parser.add_argument("id")
    read_parser.add_argument(
        "--limit",
        type=activity_items,
        default=10,
        help=f"items to print, {READ_ITEMS} at most (default 10)",
    )
    read_parser.add_argument(
        "--no-toolcalls",
        action="store_true",
        help="leave out tool calls; keep reasoning and approvals",
    )
    read_parser.add_argument(
        "--full",
        type=chars,
        nargs="?",
        const=FULL_CHARS,
        default=None,
        metavar="C",
        help=f"do not cut long items: each carries {TAIL_CHARS} characters "
        f"without this, {FULL_CHARS} with it bare, or --full=C up to "
        f"{FULL_CHARS}",
    )
    read_parser.set_defaults(handler=command_read)

    send_parser = commands.add_parser(
        "send",
        parents=[common],
        help="give a thread more work",
        description="Send a message and print the thread id. --notify-me CMD "
        "registers a one-shot completion command and does not wait for the run.",
    )
    send_parser.add_argument("id")
    send_parser.add_argument("message", nargs="?", help="text, or - for stdin")
    send_parser.add_argument("--fresh", action="store_true", help="drop the earlier context")
    send_parser.add_argument("--wait", action="store_true", help="wait for the run")
    add_notify_option(send_parser)
    send_parser.set_defaults(handler=command_send)

    notify_parser = commands.add_parser(
        "notify-me",
        parents=[common],
        help="run a command when a thread finishes, without waiting here",
        description="Register CMD to run once when ID's current run finishes. "
        "CMD is everything after `--`, stored as one shell command string; "
        "quote shell syntax as one argument. "
        "The local watcher writes a 0600 registry under "
        "~/.pi/agent/.tmp/threads and runs CMD through sh -c with the final "
        "message on stdin and THREAD_* variables in the environment. A thread "
        "already done fires once on the next tick. --list shows registrations "
        "without their commands, and --cancel ID removes one.",
    )
    notify_parser.add_argument("id", nargs="?", help="thread id prefix, with an optional machine")
    notify_parser.add_argument(
        "command", nargs=argparse.REMAINDER, help="-- followed by the shell command to run once"
    )
    notify_parser.add_argument("--list", action="store_true", help="list registrations")
    notify_parser.add_argument(
        "--cancel", metavar="ID", help="cancel a registration by id prefix"
    )
    notify_parser.set_defaults(handler=command_notify)

    stop_parser = commands.add_parser(
        "stop", parents=[common], help="stop a thread's running turn"
    )
    stop_parser.add_argument("id")
    stop_parser.add_argument("--reason", help="why it stopped")
    stop_parser.set_defaults(handler=command_stop)

    settle_parser = commands.add_parser(
        "settle", parents=[common], help="take a finished thread off the list"
    )
    settle_parser.add_argument("id")
    settle_parser.add_argument("--reopen", action="store_true", help="put it back")
    settle_parser.set_defaults(handler=command_settle)

    snooze_parser = commands.add_parser(
        "snooze",
        parents=[common],
        help="hide a thread from the inbox until `threads inbox` wakes it",
        description="Snooze a thread with the far-future wake time a launch uses. "
        "A scheduled run's pointer asks it to run this at the end, because T3 "
        "wakes a thread on each scheduled message.",
    )
    snooze_parser.add_argument("id")
    snooze_parser.set_defaults(handler=command_snooze)

    inbox_parser = commands.add_parser(
        "inbox",
        parents=[common],
        help="wake a thread into the user's inbox",
        description="Unsnooze a thread, reopening it if settled, so it shows in "
        "the user's inbox. Launches start snoozed; this is how a thread asks for "
        "the user's attention.",
    )
    inbox_parser.add_argument("id")
    inbox_parser.set_defaults(handler=command_inbox)

    return parser


def main(argv: list[str]) -> int:
    try:
        args = parse(argv)
        status = args.handler(args)
        # Flush here: a reader that closed the pipe must fail inside the try,
        # not in the interpreter's shutdown flush.
        sys.stdout.flush()
        return status
    except Usage as error:
        print(f"threads: {error}", file=sys.stderr)
        return EXIT_USAGE
    except t3mcp.Failure as error:
        print(f"threads: {error}", file=sys.stderr)
        return EXIT_FAILED
    except BrokenPipeError:
        # The reader closed the pipe, as head does; say nothing more.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        return 0
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
