#!/usr/bin/env python3
"""Fake Discord for the custom-tooling self-test: REST, webhooks, and a gateway.

    python3 stub-discord-api.py PORT WORLD.json LOG.jsonl

Serves the v10 REST shapes the service calls, an uncompressed websocket
gateway at /gateway, and a webhook execute endpoint that records what arrives.
A POST to /stub/dispatch sends one MESSAGE_CREATE to every open gateway; a GET
to /stub/drop closes them, which is how a resume is proved. Every event lands in
LOG.jsonl so the test can assert on what the service said, not on what it meant.

The world file holds the guild, its channels, webhooks, ids for things that get
created, and the messages reads answer. No network, no real credentials.
"""

import base64
import hashlib
import json
import os
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

WORLD = {}
LOG_LOCK = threading.Lock()
LOG_PATH = ""
CONNECTIONS = []
CONN_LOCK = threading.Lock()


def log(event, **fields):
    record = {"ev": event, **fields}
    line = json.dumps(record) + "\n"
    with LOG_LOCK:
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(line)


def snowflake(base):
    return str(base)


def parts_of(path):
    """Path segments with Discord's /api/v10 prefix dropped."""
    parts = [part for part in path.split("?")[0].strip("/").split("/") if part]
    if len(parts) >= 2 and parts[0] == "api" and parts[1].startswith("v"):
        parts = parts[2:]
    return parts


class State:
    def __init__(self, world):
        self.world = world
        self.guild = world.get("guild") or {"id": "9", "name": "Stub Guild"}
        self.channels = {}
        for cid, entry in (world.get("channels") or {}).items():
            channel = {"id": str(cid), "name": entry.get("name") or f"chan-{cid}",
                       "type": entry.get("type", 0)}
            if entry.get("parent_id"):
                channel["parent_id"] = str(entry["parent_id"])
            self.channels[str(cid)] = channel
        self.webhooks = {}
        for cid, hooks in (world.get("webhooks") or {}).items():
            for hook in hooks:
                self.webhooks[str(hook["id"])] = {
                    "id": str(hook["id"]),
                    "name": hook["name"],
                    "token": hook.get("token") or f"tok-{hook['id']}",
                    "channel_id": str(cid),
                    "avatar": None,
                }
        self.created_categories = 0
        self.created_text = 0
        self.created_hooks = 0
        self.message_ids = list(world.get("message_ids") or [])
        self.avatar_bytes = {}
        self.messages = {}
        for cid, items in (world.get("messages") or {}).items():
            self.messages[str(cid)] = [dict(item) for item in items]
        self.files = world.get("files") or {}
        self.ws_seq = 0
        self.session_id = "stub-session"
        self.lock = threading.Lock()


STATE = None


def http_error(handler, status, message, code=10000):
    body = json.dumps({"message": message, "code": code}).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def http_json(handler, payload, status=200):
    body = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def http_empty(handler, status=204):
    handler.send_response(status)
    handler.send_header("Content-Length", "0")
    handler.end_headers()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def body(self):
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length else b""

    def avatar_name(self, data):
        return hashlib.sha1(data or b"").hexdigest()[:16]

    # --- REST ---
    def do_GET(self):
        path = self.path.split("?")[0]
        parts = parts_of(path)
        log("req", method="GET", path=path)
        if path == "/gateway" or parts == ["gateway"]:
            return self.websocket()
        if parts == ["gateway", "bot"]:
            port = self.server.server_address[1]
            return http_json(self, {"url": f"ws://127.0.0.1:{port}/gateway", "shards": 1})
        if parts == ["users", "@me"]:
            mode = STATE.world.get("user_mode") or "ok"
            if mode == "401":
                return http_error(self, 401, "401: Unauthorized", 0)
            return http_json(self, {"id": STATE.world.get("bot_id") or "900",
                                    "username": "stubbot", "bot": True})
        if parts == ["stub", "drop"]:
            dropped = 0
            with CONN_LOCK:
                for connection in list(CONNECTIONS):
                    connection.close()
                    dropped += 1
            return http_json(self, {"ok": True, "dropped": dropped})
        if parts[0] == "guilds" and len(parts) == 3 and parts[2] == "channels":
            return http_json(self, list(STATE.channels.values()))
        if parts[0] == "channels" and len(parts) == 2:
            channel = STATE.channels.get(parts[1])
            if channel is None:
                return http_error(self, 404, "Unknown Channel", 10003)
            return http_json(self, channel)
        if parts[0] == "channels" and len(parts) == 3 and parts[2] == "webhooks":
            hooks = [self.hook_json(hook) for hook in STATE.webhooks.values()
                     if hook["channel_id"] == parts[1]]
            return http_json(self, hooks)
        if parts[0] == "channels" and len(parts) == 3 and parts[2] == "messages":
            return self.messages(parts[1])
        if parts[0] == "channels" and len(parts) == 4 and parts[2] == "messages":
            for item in STATE.messages.get(parts[1]) or []:
                if str(item["id"]) == parts[3]:
                    log("fetch_message", channel=parts[1], id=parts[3])
                    return http_json(self, item)
            return http_error(self, 404, "Unknown Message", 10008)
        if parts[0] == "avatars" and len(parts) == 3:
            data = STATE.avatar_bytes.get((parts[1], parts[2].split(".")[0]))
            if data is None:
                return http_error(self, 404, "Unknown Asset", 10015)
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if parts[0] == "cdn" and len(parts) >= 2:
            item = STATE.files.get("/".join(parts[1:]))
            if item is None:
                return http_error(self, 404, "Unknown File", 10015)
            data = base64.b64decode(item["b64"]) if "b64" in item else item.get("text", "").encode()
            self.send_response(200)
            self.send_header("Content-Type", item.get("type") or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        return http_error(self, 404, "Unknown Endpoint", 10000)

    def messages(self, cid):
        query = self.path.split("?")
        params = {}
        if len(query) > 1:
            for pair in query[1].split("&"):
                key, _, value = pair.partition("=")
                params[key] = value
        limit = int(params.get("limit") or 50)
        before = params.get("before")
        items = list(STATE.messages.get(cid) or [])
        if before is not None:
            items = [item for item in items if int(item["id"]) < int(before)]
        items.sort(key=lambda item: int(item["id"]), reverse=True)
        log("read", channel=cid, limit=limit, before=before)
        return http_json(self, items[:limit])

    def hook_json(self, hook):
        data = STATE.avatar_bytes.get((hook["id"], hook["avatar"])) if hook["avatar"] else None
        return {"id": hook["id"], "name": hook["name"], "token": hook["token"],
                "channel_id": hook["channel_id"],
                "avatar": hook["avatar"] if data is not None else None,
                "url": f"https://discord.com/api/webhooks/{hook['id']}/{hook['token']}"}

    def do_POST(self):
        path = self.path.split("?")[0]
        parts = parts_of(path)
        log("req", method="POST", path=path)
        raw = self.body()
        if parts[0] == "stub" and len(parts) == 2:
            payload = json.loads(raw or b"{}")
            if parts[1] == "dispatch":
                return self.dispatch(payload)
            if parts[1] == "drop":
                with CONN_LOCK:
                    targets = list(CONNECTIONS)
                http_json(self, {"ok": True, "dropped": len(targets)})
                for connection in targets:
                    connection.close()
                return
            if parts[1] == "world":
                STATE.world.update(payload)
                return http_json(self, {"ok": True})
            return http_error(self, 404, "Unknown Stub Op")
        if parts[0] == "guilds" and len(parts) == 3 and parts[2] == "channels":
            payload = json.loads(raw or b"{}")
            # The same ids tooling/tests/test-discord-service.py hands out:
            # categories count up from 300, text channels from 400.
            if payload.get("type") == 4:
                cid = str(300 + STATE.created_categories)
                STATE.created_categories += 1
                state = {"name": payload.get("name"), "type": 4}
            else:
                cid = str(400 + STATE.created_text)
                STATE.created_text += 1
                state = {"name": payload.get("name"), "type": 0,
                         "parent_id": payload.get("parent_id")}
            channel = STATE.channels.setdefault(
                str(cid), {"id": str(cid), "name": None, "type": state["type"]})
            for key, value in state.items():
                if value is not None:
                    channel[key] = value
            log("create_channel", id=str(cid), name=payload.get("name"),
                kind=payload.get("type"), parent=payload.get("parent_id"))
            return http_json(self, STATE.channels[str(cid)], 201)
        if parts[0] == "channels" and len(parts) == 3 and parts[2] == "webhooks":
            payload = json.loads(raw or b"{}")
            if parts[1] not in STATE.channels:
                return http_error(self, 404, "Unknown Channel", 10003)
            wid = str(700 + STATE.created_hooks)
            STATE.created_hooks += 1
            token = f"tok-{wid}"
            avatar = None
            if payload.get("avatar"):
                data = self.data_uri(payload["avatar"])
                avatar = self.avatar_name(data)
                STATE.avatar_bytes[(str(wid), avatar)] = data
            hook = {"id": str(wid), "name": payload.get("name"), "token": token,
                    "channel_id": parts[1], "avatar": avatar}
            STATE.webhooks[str(wid)] = hook
            log("create_webhook", id=str(wid), channel=parts[1], name=payload.get("name"),
                avatar=avatar)
            return http_json(self, self.hook_json(hook), 201)
        if parts[0] == "channels" and len(parts) == 3 and parts[2] == "typing":
            log("typing", channel=parts[1])
            return http_empty(self)
        if parts[0] == "webhooks" and len(parts) == 3:
            return self.execute_webhook(parts[1], parts[2], raw)
        return http_error(self, 404, "Unknown Endpoint", 10000)

    def execute_webhook(self, wid, token, raw):
        hook = STATE.webhooks.get(wid)
        if hook is None or hook["token"] != token:
            return http_error(self, 404, "Unknown Webhook", 10007)
        content_type = self.headers.get("Content-Type") or ""
        body = {}
        uploads = []
        if content_type.startswith("multipart/form-data"):
            body, uploads = self.multipart(raw, content_type)
        else:
            body = json.loads(raw or b"{}")
        message_id = STATE.message_ids.pop(0) if STATE.message_ids else "800"
        log("post", hook=wid, channel=hook["channel_id"], content=body.get("content"),
            username=body.get("username"), files=uploads, id=message_id,
            has_username="username" in body)
        return http_json(self, {"id": message_id, "content": body.get("content")})

    def multipart(self, raw, content_type):
        boundary = content_type.split("boundary=")[-1].encode()
        body = {}
        uploads = []
        for part in raw.split(b"--" + boundary):
            part = part.strip(b"\r\n")
            if not part or part == b"--":
                continue
            head, _, data = part.partition(b"\r\n\r\n")
            head_text = head.decode("utf-8", "replace")
            if 'name="payload_json"' in head_text:
                body = json.loads(data.rstrip(b"\r\n") or b"{}")
                continue
            name = head_text.split('filename="')[1].split('"')[0] if 'filename="' in head_text else "?"
            uploads.append([name, hashlib.sha1(data).hexdigest()[:8], len(data)])
        return body, uploads

    def data_uri(self, text):
        if not isinstance(text, str) or "," not in text:
            return b""
        return base64.b64decode(text.split(",", 1)[1])

    def do_PATCH(self):
        path = self.path.split("?")[0]
        parts = parts_of(path)
        log("req", method="PATCH", path=path)
        raw = self.body()
        payload = json.loads(raw or b"{}")
        if parts[0] == "channels" and len(parts) == 2:
            channel = STATE.channels.get(parts[1])
            if channel is None:
                return http_error(self, 404, "Unknown Channel", 10003)
            if "name" in payload:
                channel["name"] = payload["name"]
            log("rename_channel", id=parts[1], name=payload.get("name"))
            return http_json(self, channel)
        if parts[0] == "webhooks" and len(parts) == 2:
            hook = STATE.webhooks.get(parts[1])
            if hook is None:
                return http_error(self, 404, "Unknown Webhook", 10007)
            if "name" in payload:
                hook["name"] = payload["name"]
            if "avatar" in payload:
                data = self.data_uri(payload["avatar"]) if payload["avatar"] else b""
                if data:
                    hook["avatar"] = self.avatar_name(data)
                    STATE.avatar_bytes[(hook["id"], hook["avatar"])] = data
                else:
                    hook["avatar"] = None
            log("update_webhook", id=parts[1], name=payload.get("name"),
                avatar=hook["avatar"])
            return http_json(self, self.hook_json(hook))
        return http_error(self, 404, "Unknown Endpoint", 10000)

    def do_DELETE(self):
        path = self.path.split("?")[0]
        parts = parts_of(path)
        log("req", method="DELETE", path=path)
        if parts[0] == "channels" and len(parts) == 2:
            if parts[1] not in STATE.channels:
                return http_error(self, 404, "Unknown Channel", 10003)
            del STATE.channels[parts[1]]
            log("delete_channel", id=parts[1])
            return http_empty(self)
        if parts[0] == "webhooks" and len(parts) == 2:
            if parts[1] not in STATE.webhooks:
                return http_error(self, 404, "Unknown Webhook", 10007)
            del STATE.webhooks[parts[1]]
            log("delete_webhook", id=parts[1])
            return http_empty(self)
        return http_error(self, 404, "Unknown Endpoint", 10000)

    # --- gateway ---
    def dispatch(self, payload):
        sent = 0
        with CONN_LOCK:
            for connection in list(CONNECTIONS):
                connection.dispatch(payload.get("t") or "MESSAGE_CREATE", payload.get("d") or {})
                sent += 1
        return http_json(self, {"ok": True, "sent": sent})

    def websocket(self):
        key = self.headers.get("Sec-WebSocket-Key")
        if not key:
            return http_error(self, 400, "Not a websocket")
        accept = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        self.send_response(101, "Switching Protocols")
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.wfile.flush()
        connection = Connection(self.connection, STATE)
        with CONN_LOCK:
            CONNECTIONS.append(connection)
        try:
            connection.run()
        finally:
            with CONN_LOCK:
                if connection in CONNECTIONS:
                    CONNECTIONS.remove(connection)


class Connection:
    def __init__(self, sock, state):
        self.sock = sock
        self.state = state
        self.seq = 0
        self.session = None
        self.alive = True
        self.write_lock = threading.Lock()

    # frames
    def send_json(self, payload):
        self.send_frame(1, json.dumps(payload).encode("utf-8"))

    def send_frame(self, opcode, data):
        header = bytes([0x80 | opcode])
        length = len(data)
        if length < 126:
            header += bytes([length])
        elif length < 65536:
            header += bytes([126]) + length.to_bytes(2, "big")
        else:
            header += bytes([127]) + length.to_bytes(8, "big")
        with self.write_lock:
            try:
                self.sock.sendall(header + data)
            except OSError:
                self.alive = False

    def read_exact(self, count):
        data = b""
        while len(data) < count:
            chunk = self.sock.recv(count - len(data))
            if not chunk:
                return None
            data += chunk
        return data

    def read_frame(self):
        head = self.read_exact(2)
        if head is None:
            return None
        opcode = head[0] & 0x0F
        masked = bool(head[1] & 0x80)
        length = head[1] & 0x7F
        if length == 126:
            extra = self.read_exact(2)
            if extra is None:
                return None
            length = int.from_bytes(extra, "big")
        elif length == 127:
            extra = self.read_exact(8)
            if extra is None:
                return None
            length = int.from_bytes(extra, "big")
        mask = self.read_exact(4) if masked else b""
        if masked and mask is None:
            return None
        payload = self.read_exact(length) if length else b""
        if payload is None:
            return None
        if masked:
            payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
        return opcode, payload

    def dispatch(self, name, data):
        self.seq += 1
        self.send_json({"op": 0, "t": name, "s": self.seq, "d": data})
        log("dispatch", t=name, s=self.seq)

    def run(self):
        log("ws-open")
        self.send_json({"op": 10, "d": {"heartbeat_interval": self.state.world.get("heartbeat_ms", 41250)}})
        while self.alive:
            frame = self.read_frame()
            if frame is None:
                break
            opcode, payload = frame
            if opcode == 8:
                break
            if opcode == 9:
                self.send_frame(10, payload)
                continue
            if opcode != 1:
                continue
            try:
                packet = json.loads(payload)
            except ValueError:
                continue
            op = packet.get("op")
            data = packet.get("d") or {}
            if op == 2:
                self.session = self.state.session_id
                log("identify", token=data.get("token"), intents=data.get("intents"),
                    properties=data.get("properties"))
                self.seq += 1
                port = self.sock.getsockname()[1]
                self.send_json({"op": 0, "t": "READY", "s": self.seq, "d": {
                    "session_id": self.session,
                    "resume_gateway_url": f"ws://127.0.0.1:{port}/gateway",
                    "user": {"id": self.state.world.get("bot_id") or "900",
                             "username": "stubbot"},
                    "guilds": [{"id": self.state.guild["id"]}],
                }})
            elif op == 1:
                log("heartbeat", seq=data)
                self.send_json({"op": 11})
            elif op == 6:
                if data.get("session_id") != self.state.session_id:
                    log("resume-refused", session_id=data.get("session_id"))
                    self.send_json({"op": 9, "d": False})
                    continue
                self.session = self.state.session_id
                log("resume", session_id=data.get("session_id"), seq=data.get("seq"))
                self.seq = int(data.get("seq") or 0)
                self.send_json({"op": 0, "t": "RESUMED", "s": self.seq, "d": {}})
        log("ws-close")
        self.close()

    def close(self):
        if getattr(self, "_closed", False):
            return
        self._closed = True
        self.alive = False
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


def main():
    global STATE, WORLD, LOG_PATH
    port = int(sys.argv[1])
    with open(sys.argv[2], encoding="utf-8") as handle:
        WORLD = json.load(handle)
    LOG_PATH = sys.argv[3]
    STATE = State(WORLD)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    print(json.dumps({"ready": True, "port": port}), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
