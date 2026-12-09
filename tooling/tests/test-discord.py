#!/usr/bin/env python3
"""Tests for the thin client's local checks, the ones that run before IPCs.

    python3 tooling/tests/test-discord.py

discord.py carries a second copy of the send limits so a bad send fails in
the same words whether or not the service is up, and it is standard
library only. The cases below pin those messages, the --limit parser, the
short handle format plus its legacy decode and bad input, the socket path,
the reply context shape, and the service-down line, which is the one a user
reads when the unit is not running. No secrets and no
socket are needed: the read case points DISCORD_STATE at an empty temp dir.
"""

import base64
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)


def load():
    path = os.path.join(TOOLING, "discord.py")
    spec = importlib.util.spec_from_file_location("discord_tool", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def caught(fn, *arg):
    """The exception's line, "" when it did not raise, None when it exited."""
    try:
        fn(*arg)
    except Exception as exc:
        return str(exc)
    return ""


def exit_code(fn, *arg):
    try:
        fn(*arg)
    except SystemExit as exc:
        return exc.code
    return None


def main():
    tool = load()
    checks = []
    SERVICE_DOWN = tool.SERVICE_DOWN

    def check(name, got, wanted):
        checks.append((name, got, wanted))

    check("empty send",
          tool.send_problem("", []),
          "discord: send needs a message or a file")
    check("whitespace only", tool.send_problem("  \n\t", []),
          "discord: send needs a message or a file")
    check("text only", tool.send_problem("hello", []), "")
    check("file with no text", tool.send_problem("", ["/tmp/a.png"]), "")
    check("2000 characters", tool.send_problem("x" * 2000, []), "")
    check("2001 characters", tool.send_problem("x" * 2001, []),
          "discord: message is 2001 characters, Discord takes 2000")
    check("surrogate pairs count twice", tool.send_problem("\U0001F600" * 1001, []),
          "discord: message is 1001 characters, Discord takes 2000")
    check("10 files", tool.send_problem("", [f"/tmp/{n}" for n in range(10)]), "")
    check("11 files", tool.send_problem("", [f"/tmp/{n}" for n in range(11)]),
          "discord: 11 files, Discord takes 10 with one message")
    check("channel send ok", tool.send_problem("hi", [], "123", None), "")
    check("channel and bot ok", tool.send_problem("hi", [], "123", "helper"), "")
    check("empty channel", tool.send_problem("hi", [], "", None),
          "discord: channel needs an id")
    check("non-numeric channel", tool.send_problem("hi", [], "general", None),
          "discord: channel must be a channel id")
    check("numeric channel type", tool.send_problem("hi", [], 123, None),
          "discord: channel needs an id")
    check("empty bot", tool.send_problem("hi", [], "123", "  "),
          "discord: --as needs a bot name")
    check("numeric bot type", tool.send_problem("hi", [], "123", 7),
          "discord: --as needs a bot name")
    check("bot without channel", tool.send_problem("hi", [], None, "helper"),
          "discord: --as needs --channel")
    check("no reply id", tool.reply_problem(None), "")
    check("numeric reply id", tool.reply_problem("123456"), "")
    check("word reply id", tool.reply_problem("soon"),
          "discord: reply_to must be a message id")
    check("zero reply id", tool.reply_problem("0"),
          "discord: reply_to must be a message id")

    check("limit 5", tool.limit_of("5"), 5)
    check("limit 1", tool.limit_of("1"), 1)
    check("limit 0", caught(tool.limit_of, "0"), "must be 1 or more")
    check("limit word", caught(tool.limit_of, "soon"), "must be a whole number")

    short = tool._encode_handle("1579759082838036560", "bots")
    check("short handle is 17 characters", len(short), 17)
    check("short handle is base36 plus the name", short, "c02xuvtiyqfk.bots")
    check("short handle roundtrips", tool._split_handle(short),
          ("1579759082838036560", "bots"))
    check("short handle splits at the first dot",
          tool._split_handle("c02xuvtiyqfk.team.helper"),
          ("1579759082838036560", "team.helper"))
    legacy = base64.urlsafe_b64encode(
        json.dumps(["123", "helper"], separators=(",", ":")).encode("utf-8")
    ).decode("ascii").rstrip("=")
    check("legacy handle still decodes", tool._split_handle(legacy), ("123", "helper"))
    check("plain channel id still decodes", tool._split_handle("123"), ("123", None))
    for bad in ("", "   ", ".helper", "abc.", "not-a-handle!!!", "unknown:123"):
        line = caught(tool._split_handle, bad)
        check(f"bad handle {bad!r} is one line",
              (line.startswith("discord: bad handle"), len(line.splitlines())),
              (True, 1))
    for bad in ("", "12x", "0"):
        line = caught(tool._encode_handle, bad, "helper")
        check(f"bad channel id {bad!r} is one line",
              (line.startswith("discord: bad channel id"), len(line.splitlines())),
              (True, 1))
    for bad in ("", "   ", "team helper"):
        line = caught(tool._encode_handle, "123", bad)
        check(f"bad webhook name {bad!r} is one line",
              (line.startswith("discord: bad webhook name"), len(line.splitlines())),
              (True, 1))

    saved = os.environ.get("DISCORD_STATE")
    with tempfile.TemporaryDirectory() as empty:
        os.environ["DISCORD_STATE"] = empty
        check("socket in the state dir", tool.ipc_path(),
              os.path.join(empty, "ipc.sock"))
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["read", "--channel", "123"])
        check("read without a service", (status, errors.getvalue().strip()),
              (1, SERVICE_DOWN))
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["read"])
        check("read without channel stays local", (status, errors.getvalue().strip()),
              (1, "discord: channel needs an id"))
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["send", "hello"])
        check("send without channel stays local", (status, errors.getvalue().strip()),
              (1, "discord: channel needs an id"))
        check("connect timeout is short",
              tool.CONNECT_TIMEOUT, 2)
    del os.environ["DISCORD_STATE"]
    check("socket default", tool.ipc_path(),
          os.path.expanduser("~/.pi/agent/.tmp/discord/ipc.sock"))
    if saved is not None:
        os.environ["DISCORD_STATE"] = saved

    with contextlib.redirect_stderr(io.StringIO()):
        check("profile is gone", exit_code(tool.main, ["profile"]), 2)
        check("watch is gone", exit_code(tool.main, ["watch"]), 2)
    check("no discord library", "discord" in sys.modules, False)
    check("no httpx", "httpx" in sys.modules, False)

    with tempfile.TemporaryDirectory() as stub:
        os.environ["DISCORD_STATE"] = stub
        import socket as std_socket
        import threading
        path = os.path.join(stub, "ipc.sock")
        reply = {"ok": True, "lines": ["[9] me now (reply to none): hi"],
                 "warnings": ["discord: cannot save image for message 9: HTTP 404"]}
        ready = threading.Event()

        def serve():
            sock = std_socket.socket(std_socket.AF_UNIX, std_socket.SOCK_STREAM)
            sock.bind(path)
            sock.listen(1)
            ready.set()
            conn, _ = sock.accept()
            data = b""
            while not data.endswith(b"\n"):
                chunk = conn.recv(65536)
                if not chunk:
                    break
                data += chunk
            conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))
            conn.close()
            sock.close()

        worker = threading.Thread(target=serve)
        worker.start()
        ready.wait(timeout=10)
        out, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(errors):
            status = tool.main(["read", "--channel", "123", "--limit", "1"])
        worker.join(timeout=10)
        check("stub read exit", status, 0)
        check("stub read lines", out.getvalue().splitlines(), reply["lines"])
        check("stub read warnings", errors.getvalue().splitlines(), reply["warnings"])

    def roundtrip(argv, reply):
        import socket as round_socket
        import threading as round_threading
        box = {}
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DISCORD_STATE"] = tmp
            sock_path = os.path.join(tmp, "ipc.sock")
            ready = round_threading.Event()

            def serve_once():
                sock = round_socket.socket(round_socket.AF_UNIX, round_socket.SOCK_STREAM)
                sock.bind(sock_path)
                sock.listen(1)
                ready.set()
                conn, _ = sock.accept()
                data = b""
                while not data.endswith(b"\n"):
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                box["request"] = json.loads(data.decode("utf-8"))
                conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))
                conn.close()
                sock.close()

            worker = round_threading.Thread(target=serve_once)
            worker.start()
            ready.wait(timeout=10)
            out, errors = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(errors):
                status = tool.main(argv)
            worker.join(timeout=10)
            return status, out.getvalue(), errors.getvalue(), box.get("request")

    with tempfile.TemporaryDirectory() as tmp:
        os.environ["DISCORD_STATE"] = tmp
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["send", "hello"])
        check("send without channel stays local", (status, errors.getvalue().strip()),
              (1, "discord: channel needs an id"))
        check("send without channel makes no socket", os.listdir(tmp), [])
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["read"])
        check("read without channel stays local", (status, errors.getvalue().strip()),
              (1, "discord: channel needs an id"))
        check("read without channel makes no socket", os.listdir(tmp), [])
        try:
            tool._send_request("hello", None, [], None, None)
            missing_send = ""
        except Exception as exc:  # noqa: BLE001
            missing_send = str(exc)
        check("send request without channel refuses locally", missing_send,
              "discord: channel needs an id")
        try:
            tool._read_request(10, None, None)
            missing_read = ""
        except Exception as exc:  # noqa: BLE001
            missing_read = str(exc)
        check("read request without channel refuses locally", missing_read,
              "discord: channel needs an id")
        try:
            tool.channel_send("", "hi", None, [])
            missing_backend_send = ""
        except Exception as exc:  # noqa: BLE001
            missing_backend_send = str(exc)
        check("backend send without channel refuses locally", missing_backend_send,
              "discord: channel needs an id")
        try:
            tool.channel_read("", 10, None)
            missing_backend_read = ""
        except Exception as exc:  # noqa: BLE001
            missing_backend_read = str(exc)
        check("backend read without channel refuses locally", missing_backend_read,
              "discord: channel needs an id")
        check("missing backend refuses make no socket", os.listdir(tmp), [])
    status, out, _, request = roundtrip(
        ["send", "hello", "--channel", "123", "--as", "helper"],
        {"ok": True, "id": "2"})
    check("channel send passes through", (status, out.strip(), request),
          (0, "2", {"op": "send", "text": "hello", "reply_to": None,
                       "files": [], "channel": "123", "bot": "helper"}))
    status, _, _, request = roundtrip(
        ["read", "--channel", "123"], {"ok": True, "lines": [], "warnings": []})
    check("channel read passes through", (status, request),
          (0, {"op": "read", "limit": 10, "before": None, "channel": "123"}))
    with tempfile.TemporaryDirectory() as tmp:
        os.environ["DISCORD_STATE"] = tmp
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["send", "hi", "--channel", "general"])
        check("bad channel stays local", (status, errors.getvalue().strip()),
              (1, "discord: channel must be a channel id"))
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["send", "hi", "--as", "helper"])
        check("bot without channel stays local", (status, errors.getvalue().strip()),
              (1, "discord: --as needs --channel"))

    import base64 as _b64

    def backend_roundtrip(script, fn, *args, **kwargs):
        import socket as _sock
        import threading as _th
        seen = []
        box = {}
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DISCORD_STATE"] = tmp
            sock_path = os.path.join(tmp, "ipc.sock")
            ready = _th.Event()
            stop = _th.Event()

            def serve():
                sock = _sock.socket(_sock.AF_UNIX, _sock.SOCK_STREAM)
                sock.bind(sock_path)
                sock.listen(5)
                sock.settimeout(0.2)
                ready.set()
                while not stop.is_set():
                    try:
                        conn, _ = sock.accept()
                    except _sock.timeout:
                        continue
                    data = b""
                    while not data.endswith(b"\n"):
                        chunk = conn.recv(65536)
                        if not chunk:
                            break
                        data += chunk
                    try:
                        req = json.loads(data.decode("utf-8"))
                    except ValueError:
                        req = {}
                    seen.append(req)
                    reply = script(req, len(seen))
                    try:
                        conn.sendall((json.dumps(reply) + "\n").encode("utf-8"))
                    finally:
                        conn.close()
                sock.close()

            worker = _th.Thread(target=serve)
            worker.start()
            ready.wait(timeout=10)
            try:
                value = fn(*args, **kwargs)
                box["value"] = value
            except Exception as exc:  # noqa: BLE001
                box["error"] = exc
            stop.set()
            worker.join(timeout=10)
        return box, seen

    def _script_roundtrip(req, _n):
        op = req.get("op")
        if op == "provision.create_channel":
            if req.get("kind") not in ("bot", "group"):
                return {"ok": False, "error": "discord: kind must be bot or group"}
            return {"ok": True, "id": "123"}
        if op == "provision.ensure_webhook":
            return {"ok": True}
        if op == "provision.delete_webhook":
            return {"ok": True}
        if op == "provision.delete_channel":
            return {"ok": True}
        if op == "send":
            return {"ok": True, "id": "m1"}
        if op == "read":
            return {"ok": True, "lines": ["[1] me now (reply to none): hi"],
                    "warnings": []}
        return {"ok": False, "error": "discord: unknown op"}

    box, seen = backend_roundtrip(_script_roundtrip, tool.create_channel, "helper", avatar=None)
    handle = box.get("value")
    check("create_channel returns the channel id", handle, "123")
    check("create_channel passes kind bot", seen[0],
          {"op": "provision.create_channel", "name": "helper", "kind": "bot"})
    check("create_channel ensures webhook", seen[1].get("op"), "provision.ensure_webhook")
    check("no printing on create", isinstance(handle, str), True)
    check("handle_for builds the send handle", tool.handle_for(handle, "helper"),
          f"{tool._base36(123)}.helper")
    send_handle = tool.handle_for(handle, "helper")
    box2, seen2 = backend_roundtrip(_script_roundtrip, tool.channel_send, send_handle, "hi", None, [])
    check("channel_send roundtrip id", box2.get("value", {}).get("id"), "m1")
    check("channel_send request shape", seen2[0].get("op"), "send")
    check("channel_send carries channel", seen2[0].get("channel"), "123")
    check("channel_send carries bot", seen2[0].get("bot"), "helper")
    box3, seen3 = backend_roundtrip(_script_roundtrip, tool.channel_read, handle, 10, None)
    check("channel_read roundtrip lines",
          box3.get("value", {}).get("lines"), ["[1] me now (reply to none): hi"])
    check("channel_read carries channel", seen3[0].get("channel"), "123")

    source = "ohhh --reply-to doesn't work"
    jump = ("https://discord.com/channels/1579463152360497155/"
            "1579759082838036560/1579808191552950314")

    def _script_reply(req, _n):
        if req.get("op") == "reply.context":
            return {"ok": True, "text": source, "url": jump}
        if req.get("op") == "send":
            return {"ok": False, "error": "discord: reply_to is not supported on bot channels",
                    "code": "reply_unsupported"}
        return {"ok": False, "error": "discord: unknown op"}

    box, seen = backend_roundtrip(
        _script_reply, tool.channel_reply_context, handle, "123456")
    check("reply context roundtrip", box.get("value"), (source, jump))
    check("reply context carries the id", seen[0],
          {"op": "reply.context", "channel": "123", "reply_to": "123456"})

    def _script_malformed(req, _n):
        return {"ok": True, "state": "found", "sender": "Dusky Elf"}
    box, _ = backend_roundtrip(
        _script_malformed, tool.channel_reply_context, handle, "123456")
    check("old reply context answer is refused",
          str(box.get("error")), "discord: the reply context answer was malformed")
    box, _ = backend_roundtrip(
        _script_reply, tool.channel_send, handle, "hi", "123456", [])
    check("unsupported reply raises a typed error",
          isinstance(box.get("error"), tool.ReplyUnsupported), True)
    check("unsupported reply keeps the service line", str(box.get("error")),
          "discord: reply_to is not supported on bot channels")

    box4, seen4 = backend_roundtrip(
        _script_roundtrip, tool.delete_channel, handle, "helper")
    check("delete_channel ok", "error" not in box4, True)
    check("delete_channel removes webhook first", seen4[0],
          {"op": "provision.delete_webhook", "channel": "123", "name": "helper"})
    check("delete_channel removes channel", seen4[1].get("op"), "provision.delete_channel")
    box5, seen5 = backend_roundtrip(_script_roundtrip, tool.create_group, "team")
    check("create_group returns id", box5.get("value"), "123")
    check("create_group passes kind group", seen5[0],
          {"op": "provision.create_channel", "name": "team", "kind": "group"})
    group = box5.get("value")
    box6, seen6 = backend_roundtrip(
        _script_roundtrip, tool.group_add_bot, group, "helper", None)
    check("group_add returns nothing to keep", box6.get("value"), None)
    check("group_add ensures the entry", seen6[0].get("op"), "provision.ensure_webhook")
    box7, seen7 = backend_roundtrip(
        _script_roundtrip, tool.group_remove_bot, group, "helper")
    check("group_remove ok", "error" not in box7, True)
    check("group_remove deletes webhook", seen7[0].get("op"), "provision.delete_webhook")
    box9, seen9 = backend_roundtrip(
        _script_roundtrip, tool.group_remove_bot, group, "helper2.0")
    check("group_remove takes a dotted name as it is", "error" not in box9, True)
    check("group_remove never parses a handle out of a name",
          (seen9[0].get("channel"), seen9[0].get("name")), (group, "helper2.0"))
    box15, _ = backend_roundtrip(
        _script_roundtrip, tool.group_remove_bot, group, "team helper")
    check("a whitespace name is refused", str(box15.get("error")),
          "discord: bad webhook name 'team helper'")
    box8, _ = backend_roundtrip(_script_roundtrip, tool.delete_group, group)
    check("delete_group ok", "error" not in box8, True)

    # The routes the service answers with, and the avatar it reads back.
    def _script_routes(req, _n):
        if req.get("op") == "routes.channels":
            return {"ok": True, "channels": {"123": {"name": "bot-manager",
                                                    "kind": "bot", "bots": ["bots"]}}}
        if req.get("op") == "provision.webhook_avatar":
            return {"ok": True, "avatar_b64": "aGk="}
        return {"ok": False, "error": "discord: unknown op"}

    box10, seen10 = backend_roundtrip(_script_routes, tool.channel_list)
    check("channel_list returns the routes map", box10.get("value"),
          {"123": {"name": "bot-manager", "kind": "bot", "bots": ["bots"]}})
    check("channel_list asks for the routes", seen10[0], {"op": "routes.channels"})
    box11, seen11 = backend_roundtrip(_script_routes, tool.bot_avatar, "123", "bots")
    check("bot_avatar reads the stored avatar", box11.get("value"), "aGk=")
    check("bot_avatar names the channel and webhook",
          (seen11[0].get("op"), seen11[0].get("channel"), seen11[0].get("name")),
          ("provision.webhook_avatar", "123", "bots"))
    box12, _ = backend_roundtrip(
        lambda req, _n: {"ok": True, "channels": ["nope"]}, tool.channel_list)
    check("a malformed channels answer is refused", str(box12.get("error")),
          "discord: the channels answer was malformed")
    box13, _ = backend_roundtrip(
        lambda req, _n: {"ok": False, "error": "discord: service is busy"},
        tool.channel_list)
    check("a refused channels answer keeps the service line",
          str(box13.get("error")), "discord: service is busy")
    box14, _ = backend_roundtrip(
        lambda req, _n: {"ok": True, "avatar_b64": None}, tool.bot_avatar, "123", "bots")
    check("a channel without an avatar reads None", box14.get("value"), None)

    def _script_refuse(req, _n):
        if req.get("op") == "provision.create_channel":
            return {"ok": False, "error": "discord: channel name is empty"}
        if req.get("op") == "send":
            return {"ok": False, "error": "discord: send needs a message or a file"}
        if req.get("op") == "read":
            return {"ok": False, "error": "discord: limit must be 1 or more"}
        return {"ok": True}

    box, _ = backend_roundtrip(_script_refuse, tool.create_channel, "   !!!   ", avatar=None)
    check("empty slug refusal raises", str(box.get("error")),
          "discord: channel name is empty")
    check("empty slug is plain error, no print",
          isinstance(box.get("error"), RuntimeError), True)
    box, _ = backend_roundtrip(_script_refuse, tool.channel_send, handle, "  ", None, [])
    check("send refusal raises", str(box.get("error")),
          "discord: send needs a message or a file")
    box, _ = backend_roundtrip(_script_refuse, tool.channel_read, handle, 0, None)
    check("read refusal raises", str(box.get("error")),
          "discord: limit must be 1 or more")
    with tempfile.TemporaryDirectory() as tmp:
        os.environ["DISCORD_STATE"] = tmp
        try:
            tool.create_channel("helper", None)
            err = ""
        except Exception as exc:  # noqa: BLE001
            err = type(exc).__name__ + ":" + str(exc)
        check("backend down raises ServiceDown", err.startswith("ServiceDown:"), True)
        try:
            tool.channel_send(handle, "hi", None, [])
            err2 = ""
        except Exception as exc:  # noqa: BLE001
            err2 = type(exc).__name__ + ":" + str(exc)
        check("send down raises ServiceDown", err2.startswith("ServiceDown:"), True)
    for bad in ("not-a-handle!!!", "unknown:123"):
        try:
            tool.delete_channel(bad, "helper")
            line = ""
        except Exception as exc:  # noqa: BLE001
            line = str(exc)
        check(f"bad channel {bad!r} is one line",
              (line.startswith("discord: channel must be a channel id"),
               len(line.splitlines())), (True, 1))
    try:
        tool.delete_channel("123", "team helper")
        line = ""
    except Exception as exc:  # noqa: BLE001
        line = str(exc)
    check("a bad webhook name is one line",
          (line.startswith("discord: bad webhook name"), len(line.splitlines())),
          (True, 1))

    def _script_registry(req, _n):
        if req.get("op") in ("registry.register_channel",
                               "registry.unregister_channel",
                               "registry.register_mention",
                               "registry.unregister_mention"):
            return {"ok": True}
        if req.get("op") == "registry.list":
            return {"ok": True, "channels": {"123": "echo hi"},
                    "mentions": {"helper": "echo m"}}
        return {"ok": False, "error": "discord: unknown op"}

    box, seen = backend_roundtrip(_script_registry, tool.register_channel, "123", "echo hi")
    check("register_channel ok", "error" not in box, True)
    check("register_channel payload", seen[0],
          {"op": "registry.register_channel", "channel": "123", "command": "echo hi"})
    box, seen = backend_roundtrip(_script_registry, tool.register_channel, "123", "  echo hi  ")
    check("register_channel command untouched", seen[0].get("command"), "  echo hi  ")
    box, seen = backend_roundtrip(_script_registry, tool.unregister_channel, "123")
    check("unregister_channel ok", "error" not in box, True)
    check("unregister_channel payload", seen[0],
          {"op": "registry.unregister_channel", "channel": "123"})
    box, seen = backend_roundtrip(_script_registry, tool.register_mention, "helper", "echo m")
    check("register_mention ok", "error" not in box, True)
    check("register_mention payload", seen[0],
          {"op": "registry.register_mention", "name": "helper", "command": "echo m"})
    box, seen = backend_roundtrip(_script_registry, tool.register_mention, "helper", "  echo m  ")
    check("register_mention command untouched", seen[0].get("command"), "  echo m  ")
    box, seen = backend_roundtrip(_script_registry, tool.unregister_mention, "helper")
    check("unregister_mention ok", "error" not in box, True)
    check("unregister_mention payload", seen[0],
          {"op": "registry.unregister_mention", "name": "helper"})

    def _script_rename(req, _n):
        if req.get("op") == "provision.rename_channel":
            return {"ok": True, "old_name": "bot-manager"}
        if req.get("op") == "provision.rename_webhook":
            return {"ok": True}
        return {"ok": False, "error": "discord: unknown op"}

    box, seen = backend_roundtrip(_script_rename, tool.rename_channel, "123", "superbot")
    check("rename_channel ok", box.get("value"), "bot-manager")
    check("rename_channel payload", seen[0],
          {"op": "provision.rename_channel", "channel": "123", "name": "superbot"})
    box, seen = backend_roundtrip(
        _script_rename, tool.rename_channel_bot, "123", "bots", "superbot")
    check("rename_channel_bot ok", "error" not in box, True)
    check("rename_channel_bot payload", seen[0],
          {"op": "provision.rename_webhook", "channel": "123",
           "old_name": "bots", "new_name": "superbot"})
    box, seen = backend_roundtrip(_script_registry, tool.list_registrations)
    check("list payload", seen[0], {"op": "registry.list"})
    check("list answer", box.get("value"),
          {"ok": True, "channels": {"123": "echo hi"}, "mentions": {"helper": "echo m"}})
    check("backend exposes five names",
          all(hasattr(tool, n) for n in ("register_channel", "unregister_channel",
                                         "register_mention", "unregister_mention",
                                         "list_registrations")), True)

    def _refused(fn, *args):
        box, seen = backend_roundtrip(_script_registry, fn, *args)
        err = box.get("error")
        return (type(err).__name__, str(err), seen)

    kind, msg, seen = _refused(tool.register_channel, "abc", "echo hi")
    check("register bad channel refused", (kind, msg, seen),
          ("RuntimeError", "discord: channel must be a channel id", []))
    kind, msg, seen = _refused(tool.register_channel, "  ", "echo hi")
    check("register empty channel refused", (kind, msg, seen),
          ("RuntimeError", "discord: channel needs an id", []))
    kind, msg, seen = _refused(tool.register_channel, "123", "   ")
    check("register empty command refused", (kind, msg, seen),
          ("RuntimeError", "discord: command needs a command", []))
    kind, msg, seen = _refused(tool.unregister_channel, "general")
    check("unregister bad channel refused", (kind, msg, seen),
          ("RuntimeError", "discord: channel must be a channel id", []))
    kind, msg, seen = _refused(tool.rename_channel, "general", "superbot")
    check("rename bad channel refused", (kind, msg, seen),
          ("RuntimeError", "discord: channel must be a channel id", []))
    kind, msg, seen = _refused(tool.rename_channel, "123", "   ")
    check("rename empty name refused", (kind, msg, seen),
          ("RuntimeError", "discord: channel name is empty", []))
    kind, msg, seen = _refused(tool.rename_channel_bot, "123", "bots", "  ")
    check("rename entry empty name refused", (kind, msg, seen),
          ("RuntimeError", "discord: bad webhook name '  '", []))
    kind, msg, seen = _refused(tool.register_mention, "  ", "echo m")
    check("register empty name refused", (kind, msg, seen),
          ("RuntimeError", "discord: name needs a name", []))
    kind, msg, seen = _refused(tool.register_mention, "helper", "")
    check("register empty mention command refused", (kind, msg, seen),
          ("RuntimeError", "discord: command needs a command", []))
    kind, msg, seen = _refused(tool.unregister_mention, "")
    check("unregister empty name refused", (kind, msg, seen),
          ("RuntimeError", "discord: name needs a name", []))
    check("refusals are one line", len(msg.splitlines()), 1)

    with tempfile.TemporaryDirectory() as tmp:
        os.environ["DISCORD_STATE"] = tmp
        for fn, args in ((tool.register_channel, ("abc", "echo hi")),
                         (tool.unregister_channel, ("",)),
                         (tool.register_mention, ("  ", "echo m")),
                         (tool.unregister_mention, ("",)),
                         (tool.list_registrations, ())):
            if fn is tool.list_registrations:
                continue
            try:
                fn(*args)
                local = "no-raise"
            except RuntimeError as exc:
                local = str(exc)
            except Exception as exc:  # noqa: BLE001
                local = type(exc).__name__ + ":" + str(exc)
            check(f"local {fn.__name__} before any send", local.split(":")[0], "discord")
        try:
            tool.list_registrations()
            down = ""
        except Exception as exc:  # noqa: BLE001
            down = type(exc).__name__ + ":" + str(exc)
        check("list down raises ServiceDown", down.startswith("ServiceDown:"), True)
        try:
            tool.register_channel("123", "echo hi")
            down2 = ""
        except Exception as exc:  # noqa: BLE001
            down2 = type(exc).__name__ + ":" + str(exc)
        check("register down raises ServiceDown", down2.startswith("ServiceDown:"), True)

    def _script_registry_refuse(req, _n):
        return {"ok": False, "error": "discord: command needs a command"}

    box, _ = backend_roundtrip(_script_registry_refuse, tool.register_channel, "123", "echo hi")
    check("registry refusal raises", str(box.get("error")),
          "discord: command needs a command")
    check("registry refusal is RuntimeError",
          isinstance(box.get("error"), RuntimeError), True)

    status, out, _, request = roundtrip(["register-channel", "123", "echo", "hi"], {"ok": True})
    check("cli register-channel passes through", (status, out.strip(), request),
          (0, "", {"op": "registry.register_channel", "channel": "123", "command": "echo hi"}))
    status, out, _, request = roundtrip(["unregister-channel", "123"], {"ok": True})
    check("cli unregister-channel passes through", (status, request),
          (0, {"op": "registry.unregister_channel", "channel": "123"}))
    status, out, _, request = roundtrip(["register-mention", "helper", "echo", "m"], {"ok": True})
    check("cli register-mention passes through", (status, request),
          (0, {"op": "registry.register_mention", "name": "helper", "command": "echo m"}))
    status, out, _, request = roundtrip(["unregister-mention", "helper"], {"ok": True})
    check("cli unregister-mention passes through", (status, request),
          (0, {"op": "registry.unregister_mention", "name": "helper"}))
    status, out, _, request = roundtrip(
        ["registrations"],
        {"ok": True, "channels": {"200": "b-cmd", "123": "a-cmd"},
         "mentions": {"zed": "m2", "amy": "m1"}})
    check("cli registrations prints channels then mentions", (status, out.splitlines(), request),
          (0, ["channel 123 a-cmd", "channel 200 b-cmd",
                "mention amy m1", "mention zed m2"],
           {"op": "registry.list"}))
    status, out, _, request = roundtrip(["registrations"], {"ok": True, "channels": {}, "mentions": {}})
    check("cli registrations empty prints nothing", (status, out), (0, ""))
    status, _, err, _ = roundtrip(["register-channel", "123", "echo", "hi"],
                                  {"ok": False, "error": "discord: command needs a command"})
    check("cli registry refusal fails in one line", (status, err.strip(), err.strip().count("\n")),
          (1, "discord: command needs a command", 0))
    with tempfile.TemporaryDirectory() as tmp:
        os.environ["DISCORD_STATE"] = tmp
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["register-channel", "general", "echo", "hi"])
        check("cli bad channel stays local", (status, errors.getvalue().strip()),
              (1, "discord: channel must be a channel id"))
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["register-mention", "helper", "  "])
        check("cli blank command stays local", (status, errors.getvalue().strip()),
              (1, "discord: command needs a command"))
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), contextlib.redirect_stdout(io.StringIO()):
            status = tool.main(["unregister-mention", "  "])
        check("cli blank name stays local", (status, errors.getvalue().strip()),
              (1, "discord: name needs a name"))

    failures = 0
    for name, got, wanted in checks:
        ok = got == wanted
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}, wanted {wanted!r}")
        failures += not ok
    print(f"{len(checks)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
