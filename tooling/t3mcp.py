"""Reach every linked T3 Code environment through homelab's one session.

    t3mcp {servers | tools [--server NAME] | call TOOL ['<json>' | -] [--server NAME]}

There is nothing to pair. Homelab answers on http://localhost:3773 with one
bearer token read from ~/.pi/user/t3mcp/config.json, and that session lists
the other machines as links. A call that names asus therefore runs on
homelab with the environment id T3 lists for that link.
`t3_environment_links` shows the ids by label. A tool that takes no
environment id runs on homelab itself, and the call says so.

`servers` lists homelab and its linked environments, one line each with the
label, the state and the environment id, and marks the default target with a
* on the left. `tools --server NAME` prints each tool's name, description and
input schema, and `call TOOL ARGS` runs one. Without --server both use
homelab. Arguments are a JSON object, or - for stdin. Most thread tools need
a threadId, and this client runs outside a thread, so list threads first and
pass one.

The token is a T3 MCP bearer token bound to homelab's /mcp resource, which a
session token from `t3 auth session issue` is not. The file holds
{"url": ..., "token": ...}; an older file that kept one entry per paired
server under "servers" still reads its homelab entry.

A process that runs inside a T3 thread also carries T3_MCP_URL, the thread's
full MCP endpoint, T3_MCP_BEARER_TOKEN, a bearer scoped to that thread, and
T3CODE_THREAD_ID. thread_entry and thread_id read them, so library code
running in a thread (threads.py's schedule) can call that thread's own tools
with no agent. This CLI still opens the config file's session, and outside a
thread the variables are unset.

Exit status is 0 on success, 1 when the CLI or the tool failed (a tool
error body still goes to stdout), and 2 for a usage mistake.
"""

import argparse
import asyncio
import datetime
import json
import os
import sys
from pathlib import Path

import httpx2 as httpx
from mcp import ClientSession
from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client
from mcp.types import CallToolResult, PaginatedRequestParams

# Where homelab answers when the config file names no url.
DEFAULT_URL = "http://localhost:3773"
# The one server this client opens; every other machine answers through it.
HOME = "homelab"
# One line for every "not linked" error, so threads.py reuses it instead of
# copying the sentence. t3mcp.link_ids parses the payload; threads.links
# caches it. CLI injection lives here (resolve plus command_call); library
# injection lives in threads.args_for plus threads.call. Keep it that way.
LINK_HELP = "turn Linked environments on in T3 Settings, under Labs, then retry"
# Tools that take no environment id, probed live on 2026-12-06: every
# thread, project and schedule tool takes one, and these do not. A call for
# a linked machine that names one of these runs on homelab itself.
NO_ENV_TOOLS = frozenset(
    [
        "t3_environment_links",
        "t3_attachment_prepare_upload",
        "t3_attachment_discard",
        "t3_thread_send_attachments",
        "t3_theme_read",
        "t3_theme_set",
        "list_issues",
        "read_issue",
        "create_issue",
        "comment_on_issue",
        "set_issue_state",
        "link_issue",
        "unlink_issue",
        "list_thread_issues",
    ]
)
CALL_TIMEOUT = datetime.timedelta(minutes=10)
# A peer that is asleep must fail fast; tool calls get CALL_TIMEOUT instead.
CONNECT_TIMEOUT = 30


# Library interface. threads.py imports this module and uses these names, so a
# change to one may mean editing threads.py too:
#   Failure         a problem printed as-is, exit status 1
#   LINK_HELP       the shared "not linked" hint
#   NO_ENV_TOOLS    tools that take no environment id
#   call_tool       one tool's payload, or Failure with the tool's message
#   describe_error  an exception group flattened into text
#   home_entry      homelab's url and token, read from the config file
#   link_ids        homelab's label to environment id map
#   not_linked      the Failure for a label homelab does not link
#   one             one tool call on a server entry, in a session of its own
#   resolve         the label, entry and environment id a call runs as
#   run_mcp         an action run in a session for a server entry
#   thread_entry    this thread's own session, from the environment, or None
#   thread_id       the id of the thread this process runs in, or None
# Everything else in this file, including command_* and main, is internal.


class Failure(Exception):
    """A problem worth printing as-is, with exit status 1."""


def config_path() -> Path:
    return Path.home() / ".pi" / "user" / "t3mcp" / "config.json"


def home_entry() -> dict:
    """Homelab's url and token, the only entry this client opens.

    The file holds the flat shape {"url": ..., "token": ...}. An older file
    kept one entry per paired server under "servers"; its homelab entry still
    reads, and nothing here writes that shape again. A malformed entry is a
    Failure naming the file, never a traceback. The entry names where its
    token came from in "token_source", so expired_message can explain a 401.
    """
    path = config_path()
    try:
        config = json.loads(path.read_text())
    except FileNotFoundError:
        config = {}
    except ValueError as error:
        raise Failure(f"{path} is not valid JSON: {error}")
    if not isinstance(config, dict):
        raise Failure(f"{path} is not a t3mcp config")
    entry = config
    if "token" not in entry and "url" not in entry:
        servers = config.get("servers")
        entry = servers.get(HOME) if isinstance(servers, dict) else None
        if entry is None:
            entry = {}
    if not isinstance(entry, dict):
        raise Failure(f"{path} has a {HOME} entry that is not an object")
    url = entry.get("url")
    if url is None or url == "":
        url = DEFAULT_URL
    if not isinstance(url, str):
        raise Failure(f"{path} has a {HOME} url that is not text")
    token = entry.get("token")
    if not isinstance(token, str) or not token:
        raise Failure(
            f"{path} has no token for {url}; a T3 MCP bearer token belongs there"
        )
    return {"name": HOME, "url": url, "token": token, "token_source": "config"}


def thread_entry() -> dict | None:
    """This process's own thread session, or None outside a T3 thread.

    The env URL is already the full endpoint, while run_mcp appends /mcp, so
    the trailing one is stripped here. Either variable missing means there is
    no session to call: a half-set environment is not a thread. The entry
    names where its token came from in "token_source", so expired_message
    can explain a 401.
    """
    url = os.environ.get("T3_MCP_URL")
    token = os.environ.get("T3_MCP_BEARER_TOKEN")
    if not url or not token:
        return None
    return {
        "name": "thread",
        "url": url.removesuffix("/mcp"),
        "token": token,
        "token_source": "thread",
    }


def thread_id() -> str | None:
    """The id of the T3 thread this process runs in, or None outside one."""
    return os.environ.get("T3CODE_THREAD_ID") or None


def link_ids(home: dict) -> dict[str, str]:
    """Homelab's label to environment id map, the one place that parses it."""
    payload = one(home, "t3_environment_links")
    found = {}
    for link in payload.get("links") or []:
        if link.get("label") and link.get("environmentId"):
            found[link["label"]] = link["environmentId"]
    return found


def not_linked(label: str) -> Failure:
    """The Failure for a label homelab does not link."""
    return Failure(f"{label} is not linked to homelab; {LINK_HELP}")


def linked_env(home: dict, label: str) -> str:
    """The environment id homelab lists under this label."""
    ids = link_ids(home)
    if ids.get(label):
        return ids[label]
    raise not_linked(label)


def resolve(requested: str | None) -> tuple[str, dict, str | None]:
    """The label a call runs as, the entry its session opens on, plus env.

    Homelab is the single entry point: any other name resolves through its
    link, so the entry stays homelab and the environment id is what routes
    the call. The first item keeps the requested label so output reads right.
    """
    home = home_entry()
    if requested is None or requested == HOME:
        return HOME, home, None
    return requested, dict(home, name=requested), linked_env(home, requested)


def expired_message(entry: dict) -> str:
    """The 401 text for an entry, worded for where its token came from.

    A config token may have expired, so the message points at the file. T3
    issues a thread token for one run, so the message says a new run
    gets a fresh one and names no file.
    """
    if entry.get("token_source") == "thread":
        return (
            "the thread's own MCP token was refused; "
            "a new run gets a fresh one"
        )
    return (
        f"the session for {entry['name']} was refused; the bearer token in "
        f"{config_path()} may have expired"
    )


def describe_error(error: BaseException) -> str:
    """Flatten the exception groups anyio raises around transport failures."""
    if isinstance(error, BaseExceptionGroup):
        return "; ".join(describe_error(child) for child in error.exceptions)
    status = getattr(getattr(error, "response", None), "status_code", None)
    text = str(error) or type(error).__name__
    return f"{status} {text}" if status is not None else text


def status_of(error: BaseException) -> int | None:
    """The HTTP status carried by any member of an exception group."""
    if isinstance(error, BaseExceptionGroup):
        for child in error.exceptions:
            status = status_of(child)
            if status is not None:
                return status
        return None
    return getattr(getattr(error, "response", None), "status_code", None)


def failure_in(error: BaseException) -> Failure | None:
    """The Failure an action raised, inside the groups the SDK re-raises it in."""
    if isinstance(error, Failure):
        return error
    if isinstance(error, BaseExceptionGroup):
        for child in error.exceptions:
            found = failure_in(child)
            if found is not None:
                return found
    return None


def run_mcp(entry: dict, action):
    async def main():
        try:
            # The client carries the token and both timeouts; the transport
            # leaves it open, so the `async with` here is what closes it.
            http = create_mcp_http_client(
                headers={"Authorization": "Bearer " + entry["token"]},
                timeout=httpx.Timeout(CONNECT_TIMEOUT, read=CALL_TIMEOUT.total_seconds()),
            )
            async with http:
                async with streamable_http_client(
                    entry["url"] + "/mcp", http_client=http
                ) as (read, write):
                    async with ClientSession(read, write) as session:
                        await asyncio.wait_for(session.initialize(), CONNECT_TIMEOUT)
                        return await action(session)
        except Exception as error:  # noqa: BLE001 - the SDK wraps transport errors
            # call_tool already turned the tool's own error into one line, but
            # the session's task group hands it back inside an ExceptionGroup.
            found = failure_in(error)
            if found is not None:
                raise found
            status = status_of(error)
            text = describe_error(error)
            if status == 401 or text.startswith("401") or "unauthorized" in text.lower():
                raise Failure(expired_message(entry))
            if status == 403:
                raise Failure(
                    f"{entry['name']} refused the call (403). Linked environments "
                    "may be off on that machine (Settings, Labs)."
                )
            if "forbidden" in text.lower():
                raise Failure(f"{entry['name']} refused the call: {text}")
            raise Failure(f"{entry['name']} MCP call failed: {text}")

    return asyncio.run(main())


async def all_tools(session) -> list:
    tools = []
    cursor = None
    while True:
        result = await session.list_tools(
            params=PaginatedRequestParams(cursor=cursor)
        )
        tools.extend(result.tools)
        cursor = result.next_cursor
        if not cursor:
            return tools


def render(result) -> str:
    parts = []
    for item in result.content:
        if item.type == "text":
            parts.append(item.text)
        elif item.type == "image":
            size = len(item.data) * 3 // 4
            parts.append(f"[{item.mime_type} image, about {size} bytes, omitted]")
        else:
            parts.append(f"[{item.type} content omitted]")
    if result.structured_content is not None and not parts:
        parts.append(json.dumps(result.structured_content, indent=2, ensure_ascii=False))
    return "\n".join(parts)


def message_of(text: str) -> str:
    """One readable line from a tool's failure body."""
    try:
        body = json.loads(text)
    except ValueError:
        return " ".join(text.split()) or "no message"
    if isinstance(body, dict):
        message = body.get("message") or body.get("error")
        if message:
            code = body.get("code")
            return f"{code}: {message}" if code else str(message)
    return " ".join(text.split()) or "no message"


def require_call_result(name: str, result):
    """Reject replies that are not a tool result; t3mcp cannot answer prompts."""
    if not isinstance(result, CallToolResult):
        raise Failure(f"{name}: tool needs input, which t3mcp cannot answer")
    return result


async def call_tool(session, name: str, arguments: dict):
    """Run one tool and return its payload, or raise Failure with its message."""
    result = require_call_result(
        name,
        await session.call_tool(
            name, arguments, read_timeout_seconds=CALL_TIMEOUT.total_seconds()
        ),
    )
    if result.is_error:
        raise Failure(f"{name}: {message_of(render(result))}")
    text = render(result)
    try:
        return json.loads(text)
    except ValueError:
        return result.structured_content if result.structured_content is not None else text


def one(entry: dict, tool: str, **arguments):
    """Call one tool on a server entry, in a session of its own."""
    return run_mcp(entry, lambda session: call_tool(session, tool, arguments))


def read_arguments(raw: str | None) -> dict:
    if raw is None:
        return {}
    if raw == "-":
        raw = sys.stdin.read()
    try:
        arguments = json.loads(raw)
    except ValueError as error:
        raise Failure(f"arguments are not valid JSON: {error}")
    if not isinstance(arguments, dict):
        raise Failure("arguments must be a JSON object")
    return arguments


def link_state(link: dict) -> str:
    """A link's status and access, with its last error when it cannot answer."""
    state = ", ".join(
        part for part in (link.get("status"), link.get("access")) if part
    )
    if link.get("status") != "reachable" and link.get("lastError"):
        state += f", last error: {link['lastError']}"
    return state


def command_servers(args) -> int:
    payload = one(home_entry(), "t3_environment_links")
    # Homelab first: it is the server every call and link goes through, and
    # therefore the default target for --server.
    rows = [("*", HOME, "local", payload.get("environmentId"))]
    for link in payload.get("links") or []:
        rows.append(
            (" ", link.get("label") or "-", link_state(link), link.get("environmentId"))
        )
    for marker, label, state, env in rows:
        print(f"{marker} {label}\t{state}\t{env or '-'}")
    if len(rows) == 1:
        print("no linked environments", file=sys.stderr)
    return 0


def command_tools(args) -> int:
    name, entry, env = resolve(args.server)
    if env is not None:
        print(
            f"t3mcp: {name} shares homelab's tools; "
            f"listing them on homelab for {name}",
            file=sys.stderr,
        )
    tools = run_mcp(entry, all_tools)
    print(
        json.dumps(
            [
                {
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                }
                for tool in tools
            ],
            indent=2,
            ensure_ascii=False,
        )
    )
    return 0


def command_call(args) -> int:
    name, entry, env = resolve(args.server)
    arguments = read_arguments(args.arguments)
    if env is not None:
        if args.tool in NO_ENV_TOOLS:
            print(
                f"t3mcp: {args.tool} takes no environment id; "
                f"running it on homelab for {name}",
                file=sys.stderr,
            )
        else:
            # Never clobber: link and unlink take environmentId as their
            # target, so a user value wins over the route.
            arguments.setdefault("environmentId", env)
    result = require_call_result(
        args.tool,
        run_mcp(
            entry,
            lambda session: session.call_tool(
                args.tool, arguments, read_timeout_seconds=CALL_TIMEOUT.total_seconds()
            ),
        ),
    )
    print(render(result))
    return 1 if result.is_error else 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        prog="t3mcp",
        description="Call T3 Code's MCP tools on homelab, which reaches the "
        "linked environments in turn. There is nothing to pair: homelab "
        "answers on localhost through one token read from "
        "~/.pi/user/t3mcp/config.json, and asus is reached through homelab's "
        "link.",
        epilog="Exit status is 0 on success, 1 when the CLI or the tool failed, "
        "and 2 for a usage mistake.",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    servers_parser = commands.add_parser(
        "servers", help="list homelab and its linked environments"
    )
    servers_parser.set_defaults(handler=command_servers)

    tools_parser = commands.add_parser("tools", help="list a machine's tools as JSON")
    tools_parser.add_argument(
        "--server", help="linked label, or homelab (the default)"
    )
    tools_parser.set_defaults(handler=command_tools)

    call_parser = commands.add_parser("call", help="call one tool")
    call_parser.add_argument("tool")
    call_parser.add_argument(
        "arguments", nargs="?", help="JSON object, or - for stdin"
    )
    call_parser.add_argument(
        "--server", help="linked label, or homelab (the default)"
    )
    call_parser.set_defaults(handler=command_call)

    args = parser.parse_args(argv)
    try:
        return args.handler(args)
    except Failure as error:
        print(f"t3mcp: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
