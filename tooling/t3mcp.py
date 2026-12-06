"""Call a T3 Code server's MCP tools from a shell.

    t3mcp {pair NAME --url URL [--code CODE] [--access read-only|approval-required|auto-accept-edits|auto|full-access] | servers | default NAME | unpair NAME | tools [--server NAME] | call TOOL ['<json>' | -] [--server NAME]}

Every tool the server advertises is reachable through `call`; this script only
hardcodes the pairing handshake. Pairing is T3's own MCP OAuth flow without a
browser: register a client, pass a one-time pairing code to the approval
endpoint, exchange the returned code for a session token, then speak MCP over
the server's /mcp endpoint. A full-access pairing registers the client as a
peer link, so the server renews its session to 30 days on use, at most once a
day, and only about 30 idle days end it. Lower access levels get a fixed 30-day
session. Peer links need Linked environments on in the server's Settings, under
Labs; without it the pairing is refused, and an existing link's calls fail with
403.

`pair --access` picks what the paired agent may do on that server: read-only,
approval-required (the default), auto-accept-edits, auto, or full-access.

Config lives in ~/.pi/user/t3mcp/config.json with one entry per paired server,
so a tool call can target this machine or another one by name. `servers` lists
them with a * on the default, `tools --server NAME` prints each tool's name,
description and input schema, `call TOOL ARGS` runs one, and `default NAME`
chooses what a call without --server uses. That argument falls back to
$T3MCP_SERVER, then the default, then the only paired server.

Arguments are a JSON object, or - for stdin. Most thread tools need a threadId,
and this client runs outside a thread, so list threads first and pass one.

Exit status is 0 on success, 1 when the CLI or the tool failed (a tool error
body still goes to stdout), and 2 for a usage mistake.
"""

import argparse
import asyncio
import base64
import datetime
import hashlib
import ipaddress
import json
import os
import secrets
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import httpx2 as httpx
from mcp import ClientSession
from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client
from mcp.types import CallToolResult, PaginatedRequestParams

ACCESS_LEVELS = [
    "read-only",
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
]
SERVER_KEYS = ("url", "token", "access", "expiresAt")
# Nothing listens on this address; the approval response carries the code.
REDIRECT_URI = "http://127.0.0.1/t3code-peer-link"
CALL_TIMEOUT = datetime.timedelta(minutes=10)
# A peer that is asleep must fail fast; tool calls get CALL_TIMEOUT instead.
CONNECT_TIMEOUT = 30
# Only the probe in link_expiry sends this; the SDK negotiates its own.
PROTOCOL_VERSION = "2025-06-18"


# Library interface. agents.py imports this module and uses these names, so a
# change to one may mean editing agents.py too:
#   ACCESS_LEVELS  access levels, weakest first
#   Failure        a problem printed as-is, exit status 1
#   call_tool      one tool's payload, or Failure with the tool's message
#   describe_error an exception group flattened into text
#   load_config    the parsed ~/.pi/user/t3mcp/config.json
#   one            one tool call on a server entry, in a new session
#   run_mcp        an action run in a session for a server entry
# Everything else in this file, including command_* and main, is internal.


class Failure(Exception):
    """A problem worth printing as-is, with exit status 1."""


def config_path() -> Path:
    return Path.home() / ".pi" / "user" / "t3mcp" / "config.json"


def load_config() -> dict:
    path = config_path()
    if not path.exists():
        return {"servers": {}}
    try:
        config = json.loads(path.read_text())
    except ValueError as error:
        raise Failure(f"{path} is not valid JSON: {error}")
    if not isinstance(config, dict) or not isinstance(config.get("servers", {}), dict):
        raise Failure(f"{path} is not a t3mcp config")
    for name, entry in config.get("servers", {}).items():
        if not isinstance(entry, dict) or any(key not in entry for key in SERVER_KEYS):
            raise Failure(
                f"{path}: server {name} needs {', '.join(SERVER_KEYS)}; "
                "pair it again"
            )
    default = config.get("default")
    if default is not None and not isinstance(default, str):
        raise Failure(f"{path}: default must be a server name")
    if default is not None and default not in config.get("servers", {}):
        raise Failure(f"{path}: default {default} is not a paired server")
    return config


def save_config(config: dict) -> None:
    path = config_path()
    # mkdir's mode applies to the leaf only, so make the secrets home explicit.
    path.parent.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, suffix=".json.tmp")
    try:
        with os.fdopen(descriptor, "w") as file:
            file.write(json.dumps(config, indent=2) + "\n")
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def is_tailnet_address(host: str) -> bool:
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return any(
        address in network
        for network in (
            ipaddress.ip_network("100.64.0.0/10"),
            ipaddress.ip_network("fd7a:115c:a1e0::/48"),
        )
    )


def origin_of(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise Failure(f"{url} is not an http or https address")
    host = parsed.hostname or ""
    local = host in ("localhost", "127.0.0.1", "::1")
    # The token travels in a header, so plain http is only for loopback and
    # Tailscale, where the network already encrypts.
    tailnet = host.endswith(".ts.net") or is_tailnet_address(host)
    if parsed.scheme == "http" and not (local or tailnet):
        raise Failure(
            f"{parsed.netloc} is plain http, which would send the token unencrypted; "
            "use its https or Tailscale address"
        )
    return f"{parsed.scheme}://{parsed.netloc}"


def post(origin: str, path: str, payload: dict, form: bool = False) -> dict:
    if form:
        body = urllib.parse.urlencode(payload).encode()
        content_type = "application/x-www-form-urlencoded"
    else:
        body = json.dumps(payload).encode()
        content_type = "application/json"
    request = urllib.request.Request(
        origin + path,
        data=body,
        headers={"content-type": content_type},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            try:
                return json.load(response)
            except ValueError:
                raise Failure(f"{origin}{path} answered with something that is not JSON")
    except urllib.error.HTTPError as error:
        detail = error.read().decode(errors="replace")
        try:
            parsed = json.loads(detail)
            detail = (
                parsed.get("error_description")
                or parsed.get("message")
                or parsed.get("error")
                or detail
            )
        except ValueError:
            pass
        raise Failure(f"{origin}{path} refused ({error.code}): {detail}")
    except urllib.error.URLError as error:
        raise Failure(f"{origin} did not answer: {error.reason}")


def base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def terminate_mcp_session(origin: str, token: str, session_id: str) -> None:
    """Delete the throwaway session the renewal probe opened."""
    request = urllib.request.Request(
        origin + "/mcp",
        headers={
            "authorization": "Bearer " + token,
            "mcp-session-id": session_id,
        },
        method="DELETE",
    )
    try:
        urllib.request.urlopen(request, timeout=CONNECT_TIMEOUT).close()
    except Exception:  # noqa: BLE001 - best effort; the probe's answer stands
        pass


def link_expiry(origin: str, token: str) -> tuple[str | None, bool]:
    """The server's renewal expiry for this token, and whether it answered.

    The server adds t3-link-expires-at to an authenticated MCP response exactly
    when the session is a peer link. The SDK hides response headers, so ask with
    a bare initialize request, read the header, then delete that session. A
    probe that cannot finish says so rather than claiming the session is fixed.
    """
    request = urllib.request.Request(
        origin + "/mcp",
        data=json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "t3mcp", "version": "1"},
                },
            }
        ).encode(),
        headers={
            "content-type": "application/json",
            "accept": "application/json, text/event-stream",
            "authorization": "Bearer " + token,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=CONNECT_TIMEOUT) as response:
            expiry = response.headers.get("t3-link-expires-at")
            session_id = response.headers.get("mcp-session-id")
    except Exception:  # noqa: BLE001 - the SDK call already proved the session
        return None, False
    if session_id:
        terminate_mcp_session(origin, token, session_id)
    return expiry, True


def pair(origin: str, access: str, code: str, name: str) -> dict:
    """Return the session fields for a fresh pairing code."""
    payload = {
        # The name is what the server lists under Sharing & access, as
        # t3mcp:<name>.
        "client_name": f"t3mcp:{name}",
        "redirect_uris": [REDIRECT_URI],
    }
    if access == "full-access":
        # A peer link renews its session on use, but T3 also treats it as a
        # linked environment: below full access it may change only work that
        # link started, so ask for one only at the level that is not fenced.
        # The string is the one T3 Code 0.1.11 compares; another version may
        # read it as an ordinary client and keep the fixed 30-day session.
        payload["software_id"] = "t3code-peer-link"
    registered = post(origin, "/oauth/mcp/register", payload)
    verifier = secrets.token_urlsafe(32)
    state = secrets.token_urlsafe(16)
    resource = origin + "/mcp"
    approved = post(
        origin,
        "/oauth/mcp/decision",
        {
            "authorization": {
                "response_type": "code",
                "client_id": registered["client_id"],
                "redirect_uri": REDIRECT_URI,
                "code_challenge": base64url(hashlib.sha256(verifier.encode()).digest()),
                "code_challenge_method": "S256",
                "state": state,
                "resource": resource,
            },
            "decision": {"_tag": "pairing-code", "access": access, "code": code},
        },
    )
    query = urllib.parse.parse_qs(
        urllib.parse.urlparse(approved.get("redirectTo", "")).query
    )
    if query.get("state", [None])[0] != state:
        raise Failure(
            "the server did not approve that code: "
            + (query.get("error_description", ["no reason given"])[0])
        )
    if "code" not in query:
        raise Failure("the server approved the request without returning a code")
    token = post(
        origin,
        "/oauth/mcp/token",
        {
            "grant_type": "authorization_code",
            "code": query["code"][0],
            "redirect_uri": REDIRECT_URI,
            "client_id": registered["client_id"],
            "code_verifier": verifier,
            "resource": resource,
        },
        form=True,
    )
    expires_at = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(
        seconds=token.get("expires_in", 0)
    )
    return {
        "url": origin,
        "token": token["access_token"],
        "access": access,
        "expiresAt": expires_at.isoformat(timespec="seconds"),
    }


def server_entry(config: dict, requested: str | None) -> tuple[str, dict]:
    servers = config.get("servers", {})
    if not servers:
        raise Failure("no servers are paired yet; run `t3mcp pair NAME --url URL` first")
    name = requested or os.environ.get("T3MCP_SERVER") or config.get("default")
    if not name:
        if len(servers) == 1:
            name = next(iter(servers))
        else:
            raise Failure(
                "several servers are paired ("
                + ", ".join(sorted(servers))
                + "); pick one with --server or set one with `t3mcp default NAME`"
            )
    if name not in servers:
        raise Failure(
            f"{name} is not paired; known servers: " + ", ".join(sorted(servers))
        )
    return name, servers[name]


def expired_message(entry: dict) -> str:
    return (
        f"the session for {entry['name']} was refused; it expired or was revoked. "
        f"Run `t3mcp pair {entry['name']} --url {entry['url']}` with a fresh code."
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
                    f"{entry['name']} refused the call (403). If it is a peer link, "
                    "Linked environments may be off on that machine (Settings → "
                    "Labs); otherwise the session lacks a scope this tool needs."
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


def command_pair(args) -> int:
    origin = origin_of(args.url)
    code = args.code
    if code == "-":
        code = sys.stdin.read().strip()
    elif code is None:
        try:
            code = input("pairing code: ").strip()
        except EOFError:
            raise Failure("no pairing code; pass --code or run it on a terminal")
    if not code:
        raise Failure("a pairing code is required")
    entry = pair(origin, args.access, code, args.name)
    # Prove the session works before it is the thing later calls rely on.
    entry["name"] = args.name
    tools = run_mcp(entry, all_tools)
    # A full-access pairing asks to be a peer link; only the server's own
    # header proves it agreed, and a probe that cannot finish stays unknown
    # rather than claiming a lifetime nobody observed.
    renewal: bool | None = False
    if args.access == "full-access":
        renewal = None
        expiry, answered = link_expiry(origin, entry["token"])
        if expiry is not None:
            entry["expiresAt"] = expiry
            renewal = True
        elif answered:
            renewal = False
    config = load_config()
    stored = {key: entry[key] for key in SERVER_KEYS}
    if renewal:
        stored["renewable"] = True
    config.setdefault("servers", {})[args.name] = stored
    config.setdefault("default", args.name)
    save_config(config)
    if renewal:
        ending = "renews while used; about 30 idle days ends it"
    elif renewal is None:
        ending = f"session ends {entry['expiresAt']} (renewal not confirmed)"
    else:
        ending = f"session ends {entry['expiresAt']}"
    print(
        f"paired {args.name} at {origin} ({entry['access']}), "
        f"{len(tools)} tools, {ending}"
    )
    return 0


def command_servers(args) -> int:
    config = load_config()
    servers = config.get("servers", {})
    if not servers:
        print("no servers paired")
        return 0
    default = config.get("default")
    for name, entry in sorted(servers.items()):
        marker = "*" if name == default else " "
        ending = (
            "renews while used"
            if entry.get("renewable")
            else f"ends {entry['expiresAt']}"
        )
        print(f"{marker} {name}\t{entry['url']}\t{entry['access']}\t{ending}")
    return 0


def command_default(args) -> int:
    config = load_config()
    servers = config.get("servers", {})
    if args.name not in servers:
        raise Failure(
            f"{args.name} is not paired; known servers: " + ", ".join(sorted(servers))
        )
    config["default"] = args.name
    save_config(config)
    print(f"{args.name} is the default server")
    return 0


def command_unpair(args) -> int:
    config = load_config()
    servers = config.setdefault("servers", {})
    entry = servers.pop(args.name, None)
    if entry is None:
        raise Failure(f"{args.name} is not paired")
    # Deliberately no new default: a later call without --server must not act
    # on a machine the user did not choose. One server left still resolves on
    # its own; several ask for --server.
    if config.get("default") == args.name:
        config.pop("default")
    save_config(config)
    print(f"unpaired {args.name} locally")
    detail = (
        "the server renews it while it is used"
        if entry.get("renewable")
        else f"its recorded expiry is {entry['expiresAt']}"
    )
    print(
        f"this does not revoke the server session; {detail}. Revoke it there "
        "with `t3 auth session revoke ID`, or in Settings → Sharing & access."
    )
    return 0


def command_tools(args) -> int:
    name, entry = server_entry(load_config(), args.server)
    entry["name"] = name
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
    name, entry = server_entry(load_config(), args.server)
    entry["name"] = name
    arguments = read_arguments(args.arguments)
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
        description="Call a paired T3 Code server's MCP tools.",
        epilog="Exit status is 0 on success, 1 when the CLI or the tool failed, "
        "and 2 for a usage mistake.",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    pair_parser = commands.add_parser("pair", help="pair a server with a one-time code")
    pair_parser.add_argument("name", help="name to store the server under")
    pair_parser.add_argument("--url", required=True, help="server address")
    pair_parser.add_argument(
        "--code", help="pairing code, or - for stdin; prompted when omitted"
    )
    pair_parser.add_argument(
        "--access",
        choices=ACCESS_LEVELS,
        default="approval-required",
        help="what the paired agent may do; only full-access renews the session",
    )
    pair_parser.set_defaults(handler=command_pair)

    servers_parser = commands.add_parser("servers", help="list paired servers")
    servers_parser.set_defaults(handler=command_servers)

    default_parser = commands.add_parser(
        "default", help="choose the server used when --server is omitted"
    )
    default_parser.add_argument("name")
    default_parser.set_defaults(handler=command_default)

    unpair_parser = commands.add_parser("unpair", help="forget a paired server")
    unpair_parser.add_argument("name")
    unpair_parser.set_defaults(handler=command_unpair)

    tools_parser = commands.add_parser("tools", help="list a server's tools as JSON")
    tools_parser.add_argument(
        "--server", help="paired server name; defaults to $T3MCP_SERVER or the default"
    )
    tools_parser.set_defaults(handler=command_tools)

    call_parser = commands.add_parser("call", help="call one tool")
    call_parser.add_argument("tool")
    call_parser.add_argument(
        "arguments", nargs="?", help="JSON object, or - for stdin"
    )
    call_parser.add_argument(
        "--server", help="paired server name; defaults to $T3MCP_SERVER or the default"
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
