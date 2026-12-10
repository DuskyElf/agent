#!/usr/bin/env python3
"""Fake discord service socket for the custom-tooling self-test. stdlib only.

Listens on $DISCORD_STATE/ipc.sock, one JSON object per line in, one per
line out. It answers the ops the tools need: routes.channels, send, read,
reply.context for bot-cli, and the provision.* plus registry.* ops for
`bots`, against a small in-memory guild. Send ids embed a hash of the text
so the test can prove a message arrived verbatim. A reply_to always answers
reply_unsupported, the way webhook channels do, so the fallback path runs.

A new channel takes the next id from 900, so two runs against a fresh stub
land on the same ids. Every request is appended to LOG_FILE (first
argument) when it names one, so a test can diff the calls two
implementations make. DISCORD_STUB_FAIL names one op that answers
{"ok": false, "error": "discord: the stub refused the request"} instead,
for the refusal paths.
"""

import hashlib
import json
import os
import socketserver
import sys

sys.dont_write_bytecode = True

CHANNELS = {
    "100": {"name": "bot-manager", "kind": "bot", "bots": ["bots"]},
    "101": {"name": "taskie", "kind": "bot", "bots": ["taskie"]},
    "102": {"name": "taskie-bots", "kind": "group", "bots": ["taskie", "bots"]},
    "103": {"name": "ops", "kind": "group", "bots": ["bots"]},
    "104": {"name": "zz", "kind": "group", "bots": ["bots"]},
    "200": {"name": "dup", "kind": "group", "bots": ["bots", "aa"]},
    "201": {"name": "dup", "kind": "group", "bots": ["bots", "bb"]},
    "300": {"name": "nick", "kind": "bot", "bots": ["bots"]},
    "302": {"name": "other", "kind": "group", "bots": ["nick"]},
}

REGISTRY = {"channels": {}, "mentions": {}}

JUMP = "https://discord.com/channels/1/100/999"
LOG_FILE = sys.argv[1] if len(sys.argv) > 1 else ""
FAIL_OP = os.environ.get("DISCORD_STUB_FAIL") or ""


def send_id(channel, text):
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()[:8]
    return f"m-{channel}-{digest}-{len(text)}"


def one_line(text):
    return " ".join(str(text).split())


def record(request):
    if not LOG_FILE:
        return
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(request) + "\n")
    except OSError:
        pass


def sync_channels():
    """Adopt the guild routes.json names, so the world's ids are known here.

    The tools read routes.json directly; the fake guild only needs the same
    channel ids and names for a rename or a delete to find them.
    """
    state = os.environ.get("DISCORD_STATE") or ""
    if not state:
        return
    try:
        with open(os.path.join(state, "routes.json"), encoding="utf-8") as handle:
            routes = json.load(handle)
    except (OSError, ValueError):
        return
    channels = routes.get("channels") if isinstance(routes, dict) else None
    if not isinstance(channels, dict):
        return
    for cid, entry in channels.items():
        if not isinstance(cid, str) or not cid.strip().isdigit():
            continue
        if cid in CHANNELS or not isinstance(entry, dict):
            continue
        CHANNELS[cid] = {
            "name": entry.get("name"),
            "kind": entry.get("kind") or "bot",
            "bots": list(entry.get("bots") or []),
        }


def next_channel_id():
    numbers = [int(cid) for cid in CHANNELS if cid.isdigit()]
    return str(max(numbers + [899]) + 1)


def provision(request):
    op = request.get("op")
    if op == "provision.create_channel":
        cid = next_channel_id()
        CHANNELS[cid] = {
            "name": str(request.get("name") or ""),
            "kind": request.get("kind") or "bot",
            "bots": [],
        }
        return {"ok": True, "id": cid}
    if op == "provision.delete_channel":
        cid = str(request.get("id") or request.get("channel") or "")
        CHANNELS.pop(cid, None)
        return {"ok": True}
    if op == "provision.rename_channel":
        cid = str(request.get("channel") or "")
        entry = CHANNELS.get(cid)
        if entry is None:
            return {"ok": False, "error": f"discord: no channel {cid}"}
        old_name = entry.get("name")
        entry["name"] = request.get("name")
        return {"ok": True, "old_name": old_name}
    if op == "provision.ensure_webhook":
        return {"ok": True}
    if op == "provision.rename_webhook":
        return {"ok": True}
    if op == "provision.webhook_avatar":
        return {"ok": True, "avatar_b64": "c3R1Yi1hdmF0YXI="}
    if op == "provision.delete_webhook":
        return {"ok": True}
    return {"ok": False, "error": f"discord: unknown op {one_line(op)!r}"}


def registry(request):
    op = request.get("op")
    if op == "registry.register_channel":
        REGISTRY["channels"][str(request.get("channel"))] = request.get("command")
        return {"ok": True}
    if op == "registry.unregister_channel":
        REGISTRY["channels"].pop(str(request.get("channel")), None)
        return {"ok": True}
    if op == "registry.register_mention":
        REGISTRY["mentions"][str(request.get("name"))] = request.get("command")
        return {"ok": True}
    if op == "registry.unregister_mention":
        REGISTRY["mentions"].pop(str(request.get("name")), None)
        return {"ok": True}
    if op == "registry.list":
        return {
            "ok": True,
            "channels": dict(REGISTRY["channels"]),
            "mentions": dict(REGISTRY["mentions"]),
        }
    return {"ok": False, "error": f"discord: unknown op {one_line(op)!r}"}


def handle(request):
    op = request.get("op") if isinstance(request, dict) else None
    if not isinstance(request, dict):
        return {"ok": False, "error": "discord: the request was not an object"}
    record(request)
    sync_channels()
    if FAIL_OP and op == FAIL_OP:
        return {"ok": False, "error": "discord: the stub refused the request"}
    if op == "routes.channels":
        return {"ok": True, "channels": CHANNELS}
    if op == "send":
        if request.get("reply_to") is not None:
            return {"ok": False, "error": "discord: reply_to is not supported on bot channels",
                    "code": "reply_unsupported"}
        return {"ok": True, "id": send_id(request.get("channel"), request.get("text") or "")}
    if op == "read":
        limit = request.get("limit", 10)
        before = request.get("before") or ""
        return {"ok": True, "lines": [f"limit={limit} before={before}"],
                "warnings": ["discord: stub warning"]}
    if op == "reply.context":
        if str(request.get("reply_to")) == "111":
            return {"ok": True, "text": "", "url": JUMP}
        if str(request.get("reply_to")) == "222":
            return {"ok": True, "text": "", "url": ""}
        return {"ok": True, "text": f"source for {request.get('reply_to')}", "url": JUMP}
    if str(op).startswith("provision."):
        return provision(request)
    if str(op).startswith("registry."):
        return registry(request)
    return {"ok": False, "error": f"discord: unknown op {one_line(op)!r}"}


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        for line in self.rfile:
            try:
                request = json.loads(line)
            except ValueError:
                reply = {"ok": False, "error": "discord: the request was not JSON"}
            else:
                reply = handle(request)
            self.wfile.write(json.dumps(reply).encode("utf-8") + b"\n")
            self.wfile.flush()


def main():
    state = os.environ.get("DISCORD_STATE") or os.path.expanduser("~/.pi/agent/.tmp/discord")
    os.makedirs(state, exist_ok=True)
    sock_path = os.path.join(state, "ipc.sock")
    try:
        os.unlink(sock_path)
    except FileNotFoundError:
        pass
    server = socketserver.ThreadingUnixStreamServer(sock_path, Handler)
    server.daemon_threads = True
    os.chmod(sock_path, 0o600)
    print("ready", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
