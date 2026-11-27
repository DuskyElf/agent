"""Orchestrate T3 Code agents on homelab and asus.

    agents ps [--project P] [--limit N{1..}] [--search Q] [--include-settled]
    agents projects
    agents start TITLE [--task T|-] [--project P|--scratch*] [--server homelab*|asus]
                          [--heavy] [--mode LEVEL] [--wait]
    agents code TITLE [--task T|-] [--project P|--scratch*] [--server homelab*|asus]
                          [--heavy] [--mode LEVEL] [--wait]
    agents wait ID [--timeout S=120{>0}]
    agents read ID [--limit N=10{1..100}] [--no-toolcalls] [--full[=C{1..20000}]]
    agents send ID [MSG|-] [--fresh] [--wait]
    agents stop ID [--reason R]
    agents settle ID [--reopen]
    agents inbox ID

A value reads N=10 for its default, {1..100} for the range the tool accepts,
{1..} for no upper bound, {>0} for above zero, * for the default choice of a
set, and [=C] for a value the flag takes only if you write it. read cuts each
item at 2000 characters, 20000 with --full, and --full=C anywhere between.

An id is a thread id prefix on its own, a prefix with its machine as
machine/prefix, or a t3-thread:// link. A prefix without a machine is tried on
homelab first, then asus; 8 characters are enough.

A launch asks for one of the models each machine lists in
~/.pi/user/agents/models.env: the light one unless --heavy is given.
`start` reads MACHINE_LIGHT and MACHINE_HEAVY, launching the machine's default
provider. `code` reads MACHINE_CODE_LIGHT and MACHINE_CODE_HEAVY and launches
the OpenCode provider, the harness that runs the checkout's opencodeBTW config.
models.example explains the file.

Every launch asks T3 to snooze the thread, so it stays out of the user's inbox
until `agents inbox` wakes it. T3 still surfaces a pending approval. ps reads a
live run as working even while snoozed, and send restores a launch's own snooze
after the run is dispatched when T3 permits it.

Every verb takes --json for its tool payloads. Exit status is 0 when the work
finished, 1 when the command failed or a waited run did not finish, 2 for a
usage mistake, and 3 when a waited thread is still running. A delivered start
or send whose follow-up snooze fails warns and keeps that status.

t3mcp carries the tools this script does not wrap.
"""

import argparse
import concurrent.futures
import json
import os
import sys
import time
import urllib.parse
import uuid
from pathlib import Path

import t3mcp

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2
EXIT_RUNNING = 3

MACHINES = ("homelab", "asus")
DEFAULT_MACHINE = "homelab"
WAIT_SECONDS = 120
TAIL_CHARS = 2000
# T3 has no snooze without a wake time, so a launched agent asks for a date no
# run will outlast. `agents inbox` wakes it early. The date also blocks T3's
# usage-limit auto-resume: a launched agent that hits a limit waits for an
# inbox call, not for the reset.
SNOOZE_UNTIL = "9999-12-31T23:59:59.000Z"
# The read schema's maximum, the size T3 cuts a tool result at.
FULL_CHARS = 20000
# One activity page, the most items a read can print.
READ_ITEMS = 100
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
SELF = BIN + "/agents"
T3MCP = BIN + "/t3mcp"
MODELS_FILE = Path.home() / ".pi" / "user" / "agents" / "models.env"
# Sources, not binaries: the example files stay in the working tree.
MODELS_EXAMPLE = "~/.pi/agent/tooling/models.example"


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


def machine_states() -> list[tuple[str, dict | None]]:
    """Both fixed machines in order, each with its pairing entry or None.

    Names in the t3mcp config that are neither homelab nor asus are ignored,
    because those two are the only machines this script drives.
    """
    servers = t3mcp.load_config().get("servers", {})
    return [
        (name, dict(servers[name], name=name) if name in servers else None)
        for name in MACHINES
    ]


def unpaired() -> t3mcp.Failure:
    """The failure when neither fixed machine is paired."""
    return t3mcp.Failure(
        f"no machines are paired yet; run `{T3MCP} pair NAME --url URL` first"
    )


def pairings() -> list[tuple[str, dict]]:
    """The paired machines among the two fixed names, homelab first."""
    entries = [(name, entry) for name, entry in machine_states() if entry is not None]
    if not entries:
        raise unpaired()
    return entries


def picked(server: str | None) -> tuple[str, dict]:
    """The one machine a verb works on: --server, or homelab."""
    known = dict(pairings())
    name = server or DEFAULT_MACHINE
    if name not in known:
        other = next((paired for paired in known if paired != name), None)
        hint = f", or pass --server {other} to work on {other}" if other else ""
        raise t3mcp.Failure(
            f"{name} is not paired; run `{T3MCP} pair {name} --url URL` first{hint}"
        )
    return name, known[name]


def spread(action, entries: list[tuple[str, dict]]) -> list:
    """Run action(entry) on every machine at once; one failure stays one answer."""

    def attempt(entry):
        try:
            return action(entry)
        except t3mcp.Failure as error:
            return error
        except Exception as error:  # noqa: BLE001 - one machine must not sink the rest
            return t3mcp.Failure(f"{type(error).__name__}: {error}")

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(entries)) as pool:
        answers = list(pool.map(attempt, [entry for _, entry in entries]))
    return [(name, answer) for (name, _), answer in zip(entries, answers)]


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


def ending(entry: dict) -> str:
    return "renews while used" if entry.get("renewable") else f"ends {entry['expiresAt'][:10]}"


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
    needle = query.lower()
    matches = [
        project
        for project in projects
        if needle in (project.get("title") or "").lower()
        or needle in (project.get("workspaceRoot") or "").lower()
    ]
    exact = [
        project for project in matches if (project.get("title") or "").lower() == needle
    ]
    if len(exact) == 1:
        return exact[0], None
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


def access_mode(requested: str | None, entry: dict) -> str:
    """The runtime mode to ask for, full access by default.

    The pairing's access caps it, so a lower pairing gets a lower mode.
    """
    allowed = entry["access"]
    if allowed not in t3mcp.ACCESS_LEVELS:
        raise t3mcp.Failure(
            f"{entry['name']}'s pairing records {allowed!r}, which is not an "
            "access level; pair it again"
        )
    mode = requested or allowed
    if t3mcp.ACCESS_LEVELS.index(mode) > t3mcp.ACCESS_LEVELS.index(allowed):
        raise Usage(
            f"{mode} is more than {entry['name']} allows; the pairing allows "
            f"{allowed}. Use --mode {allowed} or lower."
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


def model_for(machine: str, heavy: bool, code: bool = False) -> dict:
    """The provider and model a launch asks for on this machine.

    start reads MACHINE_LIGHT or MACHINE_HEAVY, code reads the CODE pair.
    """
    path = Path(os.environ.get("AGENTS_MODELS") or MODELS_FILE).expanduser()
    key = f"{machine.upper()}_{'CODE_' if code else ''}{'HEAVY' if heavy else 'LIGHT'}"
    value = read_models(path).get(key)
    if value is None:
        raise t3mcp.Failure(
            f"{path} has no {key}; {MODELS_EXAMPLE} lists the "
            f"{'code' if code else 'start'} keys"
        )
    if not value:
        raise t3mcp.Failure(f"{path}: {key} is empty; {MODELS_EXAMPLE} shows the shape")
    provider, slash, model = value.partition("/")
    if not slash or not provider or not model:
        raise t3mcp.Failure(
            f"{path}: {key}={value!r} is not provider/model; "
            f"{MODELS_EXAMPLE} shows the shape"
        )
    if code and provider != "opencode":
        raise t3mcp.Failure(
            f"{path}: {key}={value!r} names the {provider} provider; "
            "agents code launches opencode"
        )
    return {"provider": provider, "model": model}


def text_of(value: str | None) -> str | None:
    """A flag's text, or stdin for -."""
    return sys.stdin.read() if value == "-" else value


def one_line(text: str) -> str:
    """Collapse a transport error's whitespace so it prints as one line."""
    return " ".join(text.split())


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


def route(target: str) -> tuple[list[tuple[str, dict, str]], bool]:
    """The machines to try for an id, and whether the id already names one."""
    if "t3-thread://" in target:
        # The printed link is markdown, so drop the closing paren too.
        target = target.split("t3-thread://", 1)[1].rstrip("/)").rsplit("/", 1)[-1]
    entries = pairings()
    machine, separator, prefix = target.partition("/")
    known = dict(entries)
    if separator:
        if machine in known:
            return [(machine, known[machine], prefix)], True
        if machine in MACHINES:
            raise t3mcp.Failure(
                f"{machine} is not paired; run `{T3MCP} pair {machine} --url URL` first"
            )
        raise Usage(f"{machine} is not a machine agents drives; use homelab or asus")
    return [(name, entry, target) for name, entry in entries], False


def ambiguous(machine: str, prefix: str, matches: list[dict], verb: str) -> str:
    """The candidates behind a prefix, and the command that settles it."""
    width = SHORT
    longest = max(len(tail(thread["threadId"])) for thread in matches)
    while width < longest and len({short(thread["threadId"], width) for thread in matches}) < len(
        matches
    ):
        width += 1
    candidates = [short(thread["threadId"], width) for thread in matches]
    lines = [f"{len(matches)} agents on {machine} match {prefix}:"]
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


async def all_threads(session) -> list[dict]:
    """Every thread on a server, across projects, pages and subagents."""
    payload = await threads_of(
        session, {"allProjects": True, "includeSubagents": True, "limit": 100}
    )
    return payload["threads"]


async def projects_on(session) -> list[dict]:
    """Every project the server lists, archived ones included."""
    projects = []
    seen = set()
    cursor = None
    while True:
        query = {"limit": 100}
        if cursor is not None:
            query["cursor"] = cursor
        page = await t3mcp.call_tool(session, "t3_project_list", query)
        for project in page.get("projects") or []:
            if project["id"] in seen:
                continue
            seen.add(project["id"])
            projects.append(project)
        cursor = page.get("nextCursor")
        if cursor is None:
            return projects


async def resolve(session, machine: str, prefix: str, verb: str):
    """The thread a prefix names on this machine: (thread, problem), a miss is both None."""
    wanted = prefix.removeprefix("mcp:")
    matches = [
        thread
        for thread in await all_threads(session)
        if bare(thread["threadId"]).startswith(wanted)
        or tail(thread["threadId"]).startswith(wanted)
    ]
    if not matches:
        return None, None
    if len(matches) > 1:
        return None, Problem(ambiguous(machine, wanted, matches, verb))
    return matches[0], None


async def inside(session, machine: str, prefix: str, verb: str, action):
    """Resolve the prefix and run action in this machine's session."""
    thread, problem = await resolve(session, machine, prefix, verb)
    if problem is not None:
        return problem
    if thread is None:
        return Miss()
    try:
        return thread, await action(session, machine, thread)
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
    for machine, entry, prefix in tries:

        def attempt(session, machine=machine, prefix=prefix):
            return inside(session, machine, prefix, verb, action)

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
            problems.append(f"no agent on {machine} matches {prefix}")
            continue
        thread, value = answer
        return machine, thread, value
    if failed:
        raise t3mcp.Failure("\n".join(problems))
    raise Usage("\n".join(problems))


async def last_activity(session, thread_id: str) -> list[dict]:
    """The newest activity item worth printing, skipping a run's final checkpoint.

    T3 appends a checkpoint whose text is the changed-file summary, which says
    nothing on its own, so the item before it is the one that explains a stop.
    """
    payload = await t3mcp.call_tool(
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


async def wait_run(session, thread_id: str, seconds: float):
    """Wait for the run within the deadline, then read what to print.

    The server ends one wait at 45 seconds, so a longer deadline takes more
    than one call. A wait that hands back `next` is asking to end the turn,
    not for another wait.

    A run still open shows its last activity item, so a timeout says what the
    agent is doing. A finished run shows its last answer, or its last activity
    item when it gave none, so a failed or stopped run still shows why.
    """
    deadline = time.monotonic() + seconds
    while True:
        remaining = max(1.0, deadline - time.monotonic())
        waited = await t3mcp.call_tool(
            session,
            "t3_thread_wait",
            {"threadId": thread_id, "timeoutMs": int(remaining * 1000)},
        )
        if not waited.get("timedOut") or waited.get("next"):
            break
        if time.monotonic() >= deadline:
            break
    if waited.get("timedOut") or waited.get("status") not in FINISHED_STATUSES:
        return waited, await last_activity(session, thread_id)
    payload = await t3mcp.call_tool(
        session,
        "t3_thread_read",
        {
            "threadId": thread_id,
            "view": "messages",
            "limit": 10,
            "maxCharsPerItem": TAIL_CHARS,
            "beforePosition": END,
        },
    )
    items = payload.get("items") or []
    assistant = [item for item in items if item.get("type") == "assistant_message"]
    run_id = waited.get("runId")
    if run_id:
        assistant = [item for item in assistant if item.get("runId") == run_id]
    if assistant:
        return waited, assistant[-1:]
    return waited, await last_activity(session, thread_id)


def exit_of(waited: dict | None, error=None) -> int:
    """The exit status a waited run deserves."""
    if error is not None:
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


def fetch_threads(entry: dict, args):
    """One machine's threads on every page, and its project titles.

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

    async def load(session):
        title_error = None
        try:
            projects = await projects_on(session)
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
            project, problem = pick_project(live, args.project, entry["name"])
            if problem is not None:
                return Problem(problem)
            arguments["projectId"] = project["id"]
        page = await threads_of(session, arguments, args.limit)
        if title_error is not None:
            page["projectError"] = title_error
        return page, titles

    return t3mcp.run_mcp(entry, load)


def command_ps(args) -> int:
    if args.project is not None and not args.project.strip():
        raise Usage("--project needs a name or path")
    states = machine_states()
    entries = [(name, entry) for name, entry in states if entry is not None]
    if not entries:
        raise unpaired()
    answers = spread(lambda entry: fetch_threads(entry, args), entries)
    known = dict(entries)
    found, problems, payload, misses = [], [], {}, []
    answered = False
    for name, answer in answers:
        if isinstance(answer, Problem):
            payload[name] = {"error": answer.message}
            misses.append(answer.message)
            problems.append((name, "no project", "", "", "no match"))
            continue
        if isinstance(answer, t3mcp.Failure):
            payload[name] = {"error": str(answer)}
            problems.append(
                (name, "no answer", "", "", f"pairing {ending(known[name])}")
            )
            continue
        page, titles = answer
        payload[name] = page
        if page.get("projectError"):
            print(
                f"agents: {name}: project titles unavailable: {page['projectError']}",
                file=sys.stderr,
            )
        answered = True
        for thread in page.get("threads") or []:
            found.append((thread.get("updatedAt") or "", name, thread, titles))
    for name, entry in states:
        if entry is None:
            payload[name] = {"error": f"{name} is not paired"}
            problems.append(
                (name, "not paired", "", "", f"run `{T3MCP} pair {name} --url URL`")
            )
    found.sort(key=lambda row: row[0], reverse=True)
    rows = [
        (
            label(name, thread["threadId"]),
            state_of(thread),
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
            print(f"agents: {answer.message}", file=sys.stderr)
        elif isinstance(answer, t3mcp.Failure):
            print(f"agents: {answer}", file=sys.stderr)
    for line in table(rows):
        print(line)
    if not found and answered:
        empty = "no agents" if args.include_settled else "no unsettled agents"
        print(f"{empty} in {args.project}" if args.project else empty)
    return EXIT_OK if answered else EXIT_FAILED


def command_projects(args) -> int:
    states = machine_states()
    entries = [(name, entry) for name, entry in states if entry is not None]
    if not entries:
        raise unpaired()
    answers = spread(lambda entry: t3mcp.one(entry, "t3_project_list"), entries)
    payload, rows, empty, notes = {}, [], [], []
    answered = False
    for name, answer in answers:
        if isinstance(answer, t3mcp.Failure):
            payload[name] = {"error": str(answer)}
            print(f"agents: {answer}", file=sys.stderr)
            continue
        payload[name] = answer
        answered = True
        projects = projects_of(answer)
        if not projects:
            empty.append(name)
            continue
        rows += [
            (name, project.get("title") or "", project.get("workspaceRoot") or "")
            for project in projects
        ]
    for name, entry in states:
        if entry is None:
            payload[name] = {"error": f"{name} is not paired"}
            notes.append(f"{name} is not paired")
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK if answered else EXIT_FAILED
    for note in notes:
        print(f"agents: {note}", file=sys.stderr)
    for line in table(rows):
        print(line)
    for name in empty:
        print(f"{name} has no projects")
    return EXIT_OK if answered else EXIT_FAILED


def started_line(machine: str, started: dict) -> str:
    return (
        f"started {label(machine, started['threadId'])}  {started.get('link') or ''}"
    ).rstrip()


async def snooze(session, thread_id: str) -> dict:
    """Hide a thread from the user until `agents inbox` wakes it."""
    return await t3mcp.call_tool(
        session,
        "t3_thread_organize",
        {
            "threadId": thread_id,
            "action": "snooze",
            "snoozedUntil": SNOOZE_UNTIL,
        },
    )


def command_start(args) -> int:
    machine, entry = picked(args.server)
    mode = access_mode(args.mode, entry)
    arguments = {
        "title": args.title,
        "modelSelection": model_for(machine, args.heavy, args.code),
        "clientRequestId": str(uuid.uuid4()),
    }
    arguments["runtimeMode"] = mode
    if args.project is not None and not args.project.strip():
        raise Usage("--project needs a name or path")
    if args.task is not None:
        task = text_of(args.task)
        if not task.strip():
            raise Usage("--task read nothing; leave it out to start an idle thread")
        arguments["message"] = task

    async def launch(session):
        if args.project:
            projects = projects_of(await t3mcp.call_tool(session, "t3_project_list", {}))
            project, problem = pick_project(projects, args.project, machine)
            if problem is not None:
                return Problem(problem)
            arguments["projectId"] = project["id"]
        else:
            arguments["scratch"] = True
        started = await t3mcp.call_tool(session, "t3_thread_launch", arguments)
        if not args.json:
            # The id must reach stdout before anything that can hang.
            print(started_line(machine, started), flush=True)
        warning = None
        try:
            await snooze(session, started["threadId"])
        except t3mcp.Failure as error:
            warning = t3mcp.Failure(
                f"could not snooze {label(machine, started['threadId'])}: {error}"
            )
        if not args.wait:
            return started, None, [], None, warning
        try:
            waited, items = await wait_run(
                session, started["threadId"], WAIT_SECONDS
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
        if waited is not None:
            payload.update({"wait": waited, "items": items})
        if warning is not None:
            payload["snoozeError"] = str(warning)
        if error is not None:
            payload["error"] = str(error)
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return exit_of(waited, error)
    if warning is not None:
        print(f"agents: {warning}", file=sys.stderr)
    if error is not None:
        print(f"agents: {error}", file=sys.stderr)
        return EXIT_FAILED
    if not args.wait:
        return EXIT_OK
    return report_wait(machine, started["threadId"], waited, items)


def command_wait(args) -> int:
    async def action(session, machine, thread):
        return await wait_run(session, thread["threadId"], args.timeout)

    machine, thread, (waited, items) = on_agent(args.id, "wait", action)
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

    async def action(session, machine, thread):
        return await t3mcp.call_tool(
            session,
            "t3_thread_read",
            {
                "threadId": thread["threadId"],
                "view": "activity",
                "limit": fetch,
                "maxCharsPerItem": cap,
                "beforePosition": END,
            },
        )

    _, _, payload = on_agent(args.id, "read", action)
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


def command_send(args) -> int:
    if args.message is None and sys.stdin.isatty():
        raise Usage("send needs a message: pass MSG, or - to read stdin")
    message = text_of(args.message)
    if message is None:
        message = sys.stdin.read()
    if not message.strip():
        raise Usage("send needs a message; it read nothing")

    async def action(session, machine, thread):
        arguments = {"threadId": thread["threadId"], "message": message}
        if args.fresh:
            arguments["freshContext"] = True
        # A send dispatches a run, and dispatch wakes the thread. Restore only
        # the launch's own indefinite snooze: a real wake time belongs to the
        # user or to T3's limit recovery, and re-snoozing would clobber it.
        mine = thread.get("snoozedUntil") == SNOOZE_UNTIL
        sent = await t3mcp.call_tool(session, "t3_thread_send", arguments)
        if not args.json:
            # The id must reach stdout before anything that can hang.
            print(f"sent {label(machine, thread['threadId'])}", flush=True)
        warning = None
        if mine:
            try:
                await snooze(session, thread["threadId"])
            except t3mcp.Failure as error:
                warning = t3mcp.Failure(
                    f"sent {label(machine, thread['threadId'])} but could not "
                    f"snooze it: {error}"
                )
        if not args.wait:
            return sent, None, [], None, warning
        try:
            waited, items = await wait_run(
                session, thread["threadId"], WAIT_SECONDS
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
        if waited is not None:
            payload.update({"wait": waited, "items": items})
        if warning is not None:
            payload["snoozeError"] = str(warning)
        if error is not None:
            payload["error"] = str(error)
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return exit_of(waited, error)
    if warning is not None:
        print(f"agents: {warning}", file=sys.stderr)
    if error is not None:
        print(f"agents: {error}", file=sys.stderr)
        return EXIT_FAILED
    if not args.wait:
        return EXIT_OK
    return report_wait(machine, thread["threadId"], waited, items)


def command_stop(args) -> int:
    async def action(session, machine, thread):
        arguments = {"threadId": thread["threadId"], "stop": True}
        if args.reason:
            arguments["reason"] = args.reason
        return await t3mcp.call_tool(session, "t3_thread_interrupt", arguments)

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

    async def action(session, machine, thread):
        return await t3mcp.call_tool(
            session,
            "t3_thread_organize",
            {"threadId": thread["threadId"], "action": action_name},
        )

    machine, thread, payload = on_agent(args.id, "settle", action)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    print(f"{'reopened' if args.reopen else 'settled'} {label(machine, thread['threadId'])}")
    return EXIT_OK


def command_inbox(args) -> int:
    async def action(session, machine, thread):
        if thread.get("settled"):
            # A settled thread stays out of the inbox, so reopen it first.
            await t3mcp.call_tool(
                session,
                "t3_thread_organize",
                {"threadId": thread["threadId"], "action": "unsettle"},
            )
        return await t3mcp.call_tool(
            session,
            "t3_thread_organize",
            {"threadId": thread["threadId"], "action": "unsnooze"},
        )

    machine, thread, payload = on_agent(args.id, "inbox", action)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    print(f"in the inbox {label(machine, thread['threadId'])}")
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
    if getattr(args, "id", None) == "-":
        args.id = sys.stdin.read().strip()
    if getattr(args, "id", None) is not None and not args.id.strip():
        raise Usage("the id read nothing; pass one, or pipe it to -")
    return args


def add_launch_options(parser: argparse.ArgumentParser) -> None:
    """The flags start and code share; only the model keys differ."""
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
        choices=t3mcp.ACCESS_LEVELS,
        help="runtime mode; full access is the default, capped by the "
        "pairing's access, and approval-required is the lowest because T3 "
        "has no read-only launch",
    )
    parser.add_argument("--wait", action="store_true", help="wait for the first run")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="agents",
        description="Orchestrate T3 Code agents on homelab and asus.",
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
        help="unsettled agents on both machines, newest update first",
        description="Unsettled top-level agents on homelab and asus, newest update "
        "first, with the project each one is in. A row reads working while its "
        "run is live, snoozed when the thread is snoozed, and inbox otherwise. "
        "--include-settled also shows settled.",
    )
    ps_parser.add_argument("--project", help="only this project, by name or path")
    ps_parser.add_argument(
        "--limit", type=positive, help="show only this many agents; all by default"
    )
    ps_parser.add_argument("--search", help="only titles containing this text")
    ps_parser.add_argument(
        "--include-settled", action="store_true", help="include settled agents"
    )
    ps_parser.set_defaults(handler=command_ps)

    projects_parser = commands.add_parser(
        "projects", parents=[common], help="projects on both machines"
    )
    projects_parser.set_defaults(handler=command_projects)

    start_parser = commands.add_parser(
        "start",
        parents=[common],
        help="start an agent that asks to be snoozed and print its id",
        description="Start an agent and print its id. It asks T3 to snooze it, "
        "out of the user's inbox, until `agents inbox` wakes it. T3 still "
        "surfaces a pending approval.",
    )
    add_launch_options(start_parser)
    start_parser.set_defaults(handler=command_start, code=False)

    code_parser = commands.add_parser(
        "code",
        parents=[common],
        help="start an OpenCode agent that asks to be snoozed, and print its id",
        description="Like start, but asks for this machine's OpenCode provider "
        "and reads the CODE model keys in models.env.",
    )
    add_launch_options(code_parser)
    code_parser.set_defaults(handler=command_start, code=True)

    wait_parser = commands.add_parser(
        "wait",
        parents=[common],
        help="wait for an agent and print its answer",
        description="Wait for an agent's run to finish, then print its last "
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
        help="print an agent's activity, oldest first",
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
        "send", parents=[common], help="give an agent more work"
    )
    send_parser.add_argument("id")
    send_parser.add_argument("message", nargs="?", help="text, or - for stdin")
    send_parser.add_argument("--fresh", action="store_true", help="drop the earlier context")
    send_parser.add_argument("--wait", action="store_true", help="wait for the run")
    send_parser.set_defaults(handler=command_send)

    stop_parser = commands.add_parser(
        "stop", parents=[common], help="stop an agent's running turn"
    )
    stop_parser.add_argument("id")
    stop_parser.add_argument("--reason", help="why it stopped")
    stop_parser.set_defaults(handler=command_stop)

    settle_parser = commands.add_parser(
        "settle", parents=[common], help="take a finished agent off the list"
    )
    settle_parser.add_argument("id")
    settle_parser.add_argument("--reopen", action="store_true", help="put it back")
    settle_parser.set_defaults(handler=command_settle)

    inbox_parser = commands.add_parser(
        "inbox",
        parents=[common],
        help="wake an agent into the user's inbox",
        description="Unsnooze an agent, reopening it if settled, so it shows in "
        "the user's inbox. Launches start snoozed; this is how an agent asks for "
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
        print(f"agents: {error}", file=sys.stderr)
        return EXIT_USAGE
    except t3mcp.Failure as error:
        print(f"agents: {error}", file=sys.stderr)
        return EXIT_FAILED
    except BrokenPipeError:
        # The reader closed the pipe, as head does; say nothing more.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        return 0
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
