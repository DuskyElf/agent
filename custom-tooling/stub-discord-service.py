#!/usr/bin/env python3
"""Fake discord service socket for the custom-tooling self-test. stdlib only.

Listens on $DISCORD_STATE/ipc.sock, one JSON object per line in, one per
line out, the same ops bot-cli uses: routes.channels, send, read,
reply.context. Send ids embed a hash of the text so the test can prove a
message arrived verbatim. A reply_to always answers reply_unsupported, the
way webhook channels do, so the fallback path runs.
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

JUMP = "https://discord.com/channels/1/100/999"


def send_id(channel, text):
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()[:8]
    return f"m-{channel}-{digest}-{len(text)}"


def handle(request):
    op = request.get("op") if isinstance(request, dict) else None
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
    return {"ok": False, "error": f"discord: unknown op {one_line(op)!r}"}


def one_line(text):
    return " ".join(str(text).split())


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
