#!/home/duskyelf/.pi/agent/tools/.venv/bin/python
"""Orchestrate T3 Code agents across the paired machines.

    agents.py machines
    agents.py list [--server S] [--project P] [--limit N] [--search Q] [--all]
    agents.py projects [--server S]
    agents.py models [--server S]
    agents.py start TITLE [--task T|-] [--project P|--scratch] [--server S]
                             [--model M] [--mode LEVEL] [--follow]
    agents.py follow ID [--timeout S] [--all] [--activity]
    agents.py read ID [--limit N] [--activity] [--full]
    agents.py send ID [MSG|-] [--fresh] [--follow]
    agents.py stop ID [--reason R]
    agents.py settle ID [--reopen]

An id is a thread id prefix on its own, a prefix with its machine as
machine/prefix, or a t3-thread:// link. A prefix without a machine is tried on
the default machine first, then the others; 8 characters are enough.

Every verb takes --json for its tool payloads. Exit status is 0 when the work
finished, 1 when a call failed or the followed run did not finish, 2 for a usage
mistake, and 3 when a followed thread is still running.

custom-workflow.md in the repo root explains when to delegate and how the loop
goes; t3mcp.py carries the tools this script does not wrap.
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

FOLLOW_SECONDS = 120
TAIL_CHARS = 2000
# The read schema's maximum, the size T3 cuts a tool result at.
FULL_CHARS = 20000
# beforePosition reads the tail of a thread when it is past the newest item.
END = 2**31 - 1
SHORT = 8
# Neither script is on PATH; messages and rerun hints spell out both.
SELF = str(Path(__file__).resolve()).replace(str(Path.home()), "~", 1)
T3MCP = SELF.replace("agents.py", "t3mcp.py")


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


def pairings() -> tuple[list[tuple[str, dict]], str | None]:
    """Every paired machine, the default first, and that default's name."""
    config = t3mcp.load_config()
    servers = config.get("servers", {})
    if not servers:
        raise t3mcp.Failure(
            f"no machines are paired yet; run `{T3MCP} pair NAME --url URL` first"
        )
    default = config.get("default")
    names = ([default] if default in servers else []) + sorted(
        name for name in servers if name != default
    )
    return [(name, dict(servers[name], name=name)) for name in names], default


def picked(server: str | None) -> tuple[str, dict]:
    """The one machine a verb works on: --server, $T3MCP_SERVER, or the default."""
    entries, default = pairings()
    known = dict(entries)
    name = server or os.environ.get("T3MCP_SERVER") or default
    if name is None:
        if len(entries) == 1:
            return entries[0]
        raise Usage(
            "several machines are paired and none is the default; pick one with "
            f"--server or set one with `{T3MCP} default NAME`"
        )
    if name not in known:
        raise Usage(f"{name} is not paired; known machines: " + ", ".join(known))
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
    """The status printed for a thread: working, inbox, or settled."""
    if thread.get("settled"):
        return "settled"
    if thread.get("status") in WORKING_STATUSES:
        return "working"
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
    """The runtime mode to ask for, never more than the pairing allows."""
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
    entries, _ = pairings()
    machine, separator, prefix = target.partition("/")
    known = dict(entries)
    if separator and machine in known:
        return [(machine, known[machine], prefix)], True
    if separator:
        raise Usage(f"{machine} is not paired; known machines: " + ", ".join(known))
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


async def followed(session, thread_id: str, seconds: float, limit: int, view: str):
    """Wait for the run within the deadline, then read the tail.

    The server ends one wait at 45 seconds, so a longer deadline takes more
    than one call. A wait that hands back `next` is asking to end the turn,
    not for another wait.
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
    payload = await t3mcp.call_tool(
        session,
        "t3_thread_read",
        {
            "threadId": thread_id,
            "view": view,
            "limit": min(limit, 100),
            "maxCharsPerItem": TAIL_CHARS,
            "beforePosition": END,
        },
    )
    return waited, payload.get("items") or []


def exit_of(waited: dict | None, error=None) -> int:
    """The exit status a followed run deserves."""
    if error is not None:
        return EXIT_FAILED
    if waited is None:
        return EXIT_OK
    if waited.get("timedOut"):
        return EXIT_RUNNING
    finished = (None, "completed", "idle")
    return EXIT_OK if waited.get("status") in finished else EXIT_FAILED


def report_follow(
    machine: str,
    thread_id: str,
    waited: dict,
    items: list[dict],
    show_all: bool,
    view: str = "messages",
) -> int:
    """Print a followed run and return its exit status."""
    running = bool(waited.get("timedOut"))
    status = waited.get("status") or "done"
    print(f"{label(machine, thread_id)}  {'still running' if running else status}")
    if show_all:
        print_items(items)
    elif running or view == "activity" or status != "completed":
        print_items(items[-1:])
    else:
        assistant = [item for item in items if item.get("type") == "assistant_message"]
        print_items(assistant[-1:])
    return exit_of(waited)


def command_machines(args) -> int:
    entries, default = pairings()
    answers = spread(
        lambda entry: t3mcp.one(entry, "t3_thread_list", allProjects=True, limit=1),
        entries,
    )
    known = dict(entries)
    rows, payload = [], {}
    for name, answer in answers:
        entry = known[name]
        alive = not isinstance(answer, t3mcp.Failure)
        payload[name] = {
            "url": entry["url"],
            "access": entry["access"],
            "expiresAt": entry["expiresAt"],
            "answers": alive,
            "default": name == default,
        }
        if not alive:
            payload[name]["error"] = str(answer)
        rows.append(
            (
                name + ("*" if name == default else ""),
                entry["url"],
                entry["access"],
                "answers" if alive else "no answer",
                ending(entry),
            )
        )
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    for name, answer in answers:
        if isinstance(answer, t3mcp.Failure):
            print(f"agents: {answer}", file=sys.stderr)
    for line in table(rows):
        print(line)
    return EXIT_OK


def fetch_threads(entry: dict, args):
    """One machine's threads on every page, and its project titles.

    A project miss comes back as a Problem. Subagents stay out, because the
    inbox lists only top-level threads and their parent carries their work.
    """
    # One page holds 100; a limit only needs that many rows from each machine,
    # and no limit pages through every unsettled thread.
    page_size = min(args.limit, 100) if args.limit else 100
    arguments = {"limit": page_size, "includeSubagents": False}
    if not args.all:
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


def command_list(args) -> int:
    if args.project is not None and not args.project.strip():
        raise Usage("--project needs a name or path")
    entries = pairings()[0] if args.server is None else [picked(args.server)]
    answers = spread(lambda entry: fetch_threads(entry, args), entries)
    known = dict(entries)
    found, problems, payload, misses = [], [], {}, []
    answered = False
    for name, answer in answers:
        if isinstance(answer, Problem):
            payload[name] = {"error": answer.message}
            misses.append(answer.message)
            problems.append(
                (name, "no project", "", "", f"(nothing matches {args.project!r})")
            )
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
    if misses and not answered:
        # No queried machine has that project, so no row can answer.
        if args.json:
            print(json.dumps(payload, indent=2, ensure_ascii=False))
            return EXIT_USAGE
        raise Usage("\n\n".join(misses))
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    for name, answer in answers:
        if isinstance(answer, Problem):
            print(f"agents: {answer.message}", file=sys.stderr)
        elif isinstance(answer, t3mcp.Failure):
            print(f"agents: {answer}", file=sys.stderr)
    for line in table(rows):
        print(line)
    if not found and answered:
        empty = "no agents" if args.all else "no unsettled agents"
        print(f"{empty} in {args.project}" if args.project else empty)
    return EXIT_OK


def command_projects(args) -> int:
    machine, entry = picked(args.server)
    payload = t3mcp.one(entry, "t3_project_list")
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    projects = projects_of(payload)
    if not projects:
        print(f"{machine} has no projects")
        return EXIT_OK
    for line in table(
        [
            (machine, project.get("title") or "", project.get("workspaceRoot") or "")
            for project in projects
        ]
    ):
        print(line)
    return EXIT_OK


def command_models(args) -> int:
    machine, entry = picked(args.server)
    payload = t3mcp.one(entry, "orchestrator_capabilities")
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return EXIT_OK
    offered = [
        provider
        for provider in payload.get("providers") or []
        if provider.get("providerInstanceId") == "pi"
    ]
    usable = [
        provider
        for provider in offered
        if "disabled" not in " ".join(provider.get("constraints") or []).lower()
    ]
    if not usable:
        if offered:
            raise t3mcp.Failure(
                f"{machine} has the pi provider disabled; launch there through "
                f"{T3MCP} with another provider"
            )
        raise t3mcp.Failure(f"{machine} does not offer the pi provider")
    models = usable[0].get("models") or []
    for line in table(
        [
            (machine, model["id"], model.get("label") or "")
            for model in models
        ]
    ):
        print(line)
    omitted = usable[0].get("omittedModels")
    if omitted:
        print(
            f"({omitted} more models are not listed; "
            f"{T3MCP} call orchestrator_capabilities "
            "'{\"search\":\"NAME\"}' finds them)"
        )
    return EXIT_OK


def started_line(machine: str, started: dict) -> str:
    return (
        f"started {label(machine, started['threadId'])}  {started.get('link') or ''}"
    ).rstrip()


def command_start(args) -> int:
    machine, entry = picked(args.server)
    mode = access_mode(args.mode, entry)
    arguments = {
        "title": args.title,
        "modelSelection": {"provider": "pi", "model": args.model.removeprefix("pi/")},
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
        if not args.follow:
            return started, None, [], None
        if not args.json:
            # The id must reach stdout even if the follow never comes back.
            print(started_line(machine, started), flush=True)
        try:
            waited, items = await followed(
                session, started["threadId"], FOLLOW_SECONDS, 10, "messages"
            )
        except t3mcp.Failure as error:
            return started, None, [], error
        return started, waited, items, None

    answer = t3mcp.run_mcp(entry, launch)
    if isinstance(answer, Problem):
        raise Usage(answer.message)
    started, waited, items, error = answer
    if args.json:
        payload = {"launch": started}
        if waited is not None:
            payload.update({"wait": waited, "items": items})
        if error is not None:
            payload["error"] = str(error)
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return exit_of(waited, error)
    if error is not None:
        print(f"agents: follow failed: {error}", file=sys.stderr)
        return EXIT_FAILED
    if not args.follow:
        print(started_line(machine, started))
        return EXIT_OK
    return report_follow(machine, started["threadId"], waited, items, False)


def command_follow(args) -> int:
    view = "activity" if args.activity else "messages"
    limit = 100 if args.all else 10

    async def action(session, machine, thread):
        return await followed(session, thread["threadId"], args.timeout, limit, view)

    machine, thread, (waited, items) = on_agent(args.id, "follow", action)
    if args.json:
        print(
            json.dumps(
                {"wait": waited, "items": items}, indent=2, ensure_ascii=False
            )
        )
        return exit_of(waited)
    return report_follow(machine, thread["threadId"], waited, items, args.all, view)


def command_read(args) -> int:
    view = "activity" if args.activity else "messages"
    cap = FULL_CHARS if args.full else TAIL_CHARS

    async def action(session, machine, thread):
        return await t3mcp.call_tool(
            session,
            "t3_thread_read",
            {
                "threadId": thread["threadId"],
                "view": view,
                "limit": min(args.limit, 100),
                "maxCharsPerItem": cap,
                "beforePosition": END,
            },
        )

    _, _, payload = on_agent(args.id, "read", action)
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
        sent = await t3mcp.call_tool(session, "t3_thread_send", arguments)
        if not args.follow:
            return sent, None, [], None
        if not args.json:
            # The id must reach stdout even if the follow never comes back.
            print(f"sent {label(machine, thread['threadId'])}", flush=True)
        try:
            waited, items = await followed(
                session, thread["threadId"], FOLLOW_SECONDS, 10, "messages"
            )
        except t3mcp.Failure as error:
            return sent, None, [], error
        return sent, waited, items, None

    machine, thread, (sent, waited, items, error) = on_agent(args.id, "send", action)
    if args.json:
        payload = {"send": sent}
        if waited is not None:
            payload.update({"wait": waited, "items": items})
        if error is not None:
            payload["error"] = str(error)
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return exit_of(waited, error)
    if error is not None:
        print(f"agents: follow failed: {error}", file=sys.stderr)
        return EXIT_FAILED
    if not args.follow:
        print(f"sent {label(machine, thread['threadId'])}")
        return EXIT_OK
    return report_follow(machine, thread["threadId"], waited, items, False)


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


def positive(text: str) -> int:
    """An argparse count that has to be 1 or more."""
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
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


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="agents",
        description="Orchestrate T3 Code agents on the paired machines.",
        epilog="Exit status is 0 when the work finished, 1 when a call failed "
        "or the followed run did not finish, 2 for a usage mistake, and 3 when "
        "a followed thread is still running.",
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

    machines_parser = commands.add_parser(
        "machines", parents=[common], help="list the paired machines and who answers"
    )
    machines_parser.set_defaults(handler=command_machines)

    list_parser = commands.add_parser(
        "list",
        parents=[common],
        help="unsettled agents on every machine, newest update first",
        description="Unsettled top-level agents on every machine, newest update "
        "first, with the project each one is in. A row reads working while its "
        "run is live and inbox otherwise. --all also shows settled.",
    )
    list_parser.add_argument("--server", help="only this machine")
    list_parser.add_argument("--project", help="only this project, by name or path")
    list_parser.add_argument(
        "--limit", type=positive, help="show only this many agents; all by default"
    )
    list_parser.add_argument("--search", help="only titles containing this text")
    list_parser.add_argument("--all", action="store_true", help="include settled agents")
    list_parser.set_defaults(handler=command_list)

    projects_parser = commands.add_parser(
        "projects", parents=[common], help="projects on one machine"
    )
    projects_parser.add_argument("--server", help="machine to ask; defaults to the default")
    projects_parser.set_defaults(handler=command_projects)

    models_parser = commands.add_parser(
        "models", parents=[common], help="pi models one machine offers"
    )
    models_parser.add_argument("--server", help="machine to ask; defaults to the default")
    models_parser.set_defaults(handler=command_models)

    start_parser = commands.add_parser(
        "start", parents=[common], help="start an agent and print its id"
    )
    start_parser.add_argument("title")
    start_parser.add_argument("--task", help="first prompt, or - for stdin")
    where = start_parser.add_mutually_exclusive_group()
    where.add_argument("--project", help="project to work in, by name or path")
    where.add_argument("--scratch", action="store_true", help="no project; the default")
    start_parser.add_argument("--server", help="machine to start it on")
    start_parser.add_argument(
        "--model",
        default="default",
        help="pi model id, without the pi/ prefix; defaults to the harness default",
    )
    start_parser.add_argument(
        "--mode",
        choices=t3mcp.ACCESS_LEVELS,
        help="runtime mode; T3 has no read-only launch, so approval-required is "
        "the lowest, and the pairing's access is the default",
    )
    start_parser.add_argument("--follow", action="store_true", help="wait for the first run")
    start_parser.set_defaults(handler=command_start)

    follow_parser = commands.add_parser(
        "follow", parents=[common], help="wait for an agent and print its answer"
    )
    follow_parser.add_argument("id")
    follow_parser.add_argument(
        "--timeout", type=seconds, default=FOLLOW_SECONDS, help="seconds to wait"
    )
    follow_parser.add_argument(
        "--all", action="store_true", help="print every recent item, 100 at most"
    )
    follow_parser.add_argument(
        "--activity", action="store_true", help="the latest item, commands included"
    )
    follow_parser.set_defaults(handler=command_follow)

    read_parser = commands.add_parser(
        "read", parents=[common], help="print an agent's recent items, oldest first"
    )
    read_parser.add_argument("id")
    read_parser.add_argument(
        "--limit", type=positive, default=10, help="items to print, 100 at most"
    )
    read_parser.add_argument(
        "--activity", action="store_true", help="every item, not only messages"
    )
    read_parser.add_argument("--full", action="store_true", help="do not cut long items")
    read_parser.set_defaults(handler=command_read)

    send_parser = commands.add_parser(
        "send", parents=[common], help="give an agent more work"
    )
    send_parser.add_argument("id")
    send_parser.add_argument("message", nargs="?", help="text, or - for stdin")
    send_parser.add_argument("--fresh", action="store_true", help="drop the earlier context")
    send_parser.add_argument("--follow", action="store_true", help="wait for the run")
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
