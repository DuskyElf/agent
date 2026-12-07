#!/usr/bin/env python3
"""Tests for the bots provisioning CLI, stdlib only, no network.

    python3 tooling/tests/test-bots.py

Every case points DISCORD_STATE, BOTS_DIR, DISCORD_KEYS and
DISCORD_GUILD_ID at temp dirs and a fake keys file, and stubs the HTTP
layer by replacing bots.api_request. Covers create (category plus channel
plus webhook, routes plus file plus webhooks.json), duplicate refusal,
retire (deletes channel, unmaps, keeps file, tolerates 404), group create
plus add plus remove plus retire, unknown bot and duplicate add refusals,
avatar refusal before any HTTP, and old plus new routes shapes.
"""

import base64
import importlib.util
import io
import json
import os
import stat
import sys
import tempfile

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)

TINY_PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ"
    "AAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def load():
    path = os.path.join(TOOLING, "bots.py")
    spec = importlib.util.spec_from_file_location("bots_tool", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_cli(tool, argv):
    out = io.StringIO()
    err = io.StringIO()
    saved_out, saved_err = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    try:
        code = tool.main(argv)
    finally:
        sys.stdout, sys.stderr = saved_out, saved_err
    return code, out.getvalue(), err.getvalue()


class Stub:
    def __init__(self, tool):
        self.tool = tool
        self.calls = []
        self.channels = {}
        self.categories = {}
        self.next_id = 1000
        self.fail_delete_404 = set()
        self.orig = tool.api_request

    def install(self):
        tool = self.tool
        stub = self

        def fake(method, path, token, payload=None, timeout=30):
            assert token == "fake-token", f"bad token {token!r}"
            stub.calls.append((method, path, payload))
            if method == "GET" and path.startswith("/guilds/") and path.endswith("/channels"):
                items = []
                for name, cid in stub.categories.items():
                    items.append({"id": cid, "name": name, "type": 4})
                for cid, info in stub.channels.items():
                    items.append({"id": cid, "name": info["name"], "type": 0,
                                  "parent_id": info.get("parent_id")})
                return {"items": items}
            if method == "POST" and path.startswith("/guilds/") and path.endswith("/channels"):
                assert isinstance(payload, dict)
                stub.next_id += 1
                cid = str(stub.next_id)
                if payload.get("type") == 4:
                    stub.categories[payload["name"]] = cid
                    return {"id": cid, "name": payload["name"], "type": 4}
                stub.channels[cid] = {"name": payload.get("name", ""),
                                      "parent_id": payload.get("parent_id")}
                return {"id": cid, "name": payload.get("name", ""), "type": 0}
            if method == "POST" and path.startswith("/channels/") and path.endswith("/webhooks"):
                cid = path.split("/")[2]
                assert cid in stub.channels, f"webhook for unknown channel {cid}"
                return {"id": "w" + cid, "token": "tok" + cid,
                        "url": f"https://example.invalid/hook-{cid}"}
            if method == "DELETE" and path.startswith("/channels/"):
                cid = path.split("/")[2]
                if cid in stub.fail_delete_404:
                    raise tool.BotsFailed("discord: HTTP 404 Not Found")
                stub.channels.pop(cid, None)
                for name, cat_id in list(stub.categories.items()):
                    if cat_id == cid:
                        del stub.categories[name]
                return {}
            raise AssertionError(f"unexpected call {method} {path} {payload!r}")

        tool.api_request = fake

    def restore(self):
        self.tool.api_request = self.orig


def main():
    tool = load()
    checks = []

    def check(name, got, wanted):
        checks.append((name, got, wanted))

    with tempfile.TemporaryDirectory() as tmp:
        state = os.path.join(tmp, "discord")
        bots = os.path.join(tmp, "bots")
        keys = os.path.join(tmp, "keys.env")
        with open(keys, "w", encoding="utf-8") as handle:
            handle.write("DISCORD_BOT_TOKEN=fake-token\nDISCORD_USER_ID=111\n")
        os.environ["DISCORD_STATE"] = state
        os.environ["BOTS_DIR"] = bots
        os.environ["DISCORD_KEYS"] = keys
        os.environ["DISCORD_GUILD_ID"] = "999"
        stub = Stub(tool)
        stub.install()
        try:
            code, out, _ = run_cli(tool, ["list"])
            check("empty list ok", code, 0)
            check("empty list prints nothing", out, "")

            code, out, err = run_cli(tool, ["create", "helper"])
            check("create ok", code, 0)
            bot_cid = out.strip()
            check("create prints channel id", bot_cid.isdigit(), True)
            check("create made Bots category", "Bots" in stub.categories, True)
            check("create webhook call", any(
                m == "POST" and p.endswith("/webhooks") for m, p, _ in stub.calls), True)
            routes = tool.load_routes()
            check("create routes kind bot",
                  routes["channels"].get(bot_cid), {"bots": ["helper"], "kind": "bot"})
            check("create defaults project",
                  routes["bots"]["helper"]["project"], "homelab agent")
            check("create defaults title", routes["bots"]["helper"]["title"], "helper")
            check("create defaults idle", routes["bots"]["helper"]["idle_seconds"], 600)
            seed = os.path.join(bots, "helper.md")
            check("create seeds state file", os.path.exists(seed), True)
            hooks_path = os.path.join(state, "webhooks.json")
            check("create writes webhooks.json", os.path.exists(hooks_path), True)
            with open(hooks_path, encoding="utf-8") as handle:
                hooks = json.load(handle)
            check("webhook url stored", hooks.get("helper"),
                  f"https://example.invalid/hook-{bot_cid}")
            mode = stat.S_IMODE(os.stat(hooks_path).st_mode)
            check("webhooks.json mode 0600", mode, 0o600)

            before = len(stub.calls)
            code, _, err = run_cli(tool, ["create", "helper"])
            check("duplicate create refused", code, 1)
            check("duplicate create one line", len(err.strip().splitlines()), 1)
            check("duplicate makes no HTTP", len(stub.calls), before)

            code, out, _ = run_cli(tool, ["list"])
            check("list names helper", "helper" in out, True)
            check("list shows channel", bot_cid in out, True)

            bad = os.path.join(tmp, "bad.png")
            with open(bad, "w", encoding="utf-8") as handle:
                handle.write("not a png")
            before = len(stub.calls)
            code, _, err = run_cli(tool, ["create", "badbot", "--avatar", bad])
            check("avatar refusal", code, 1)
            check("avatar refusal one line", len(err.strip().splitlines()), 1)
            check("avatar refusal before HTTP", len(stub.calls), before)

            big = os.path.join(tmp, "big.png")
            with open(big, "wb") as handle:
                handle.write(b"\x89PNG\r\n\x1a\n" + b"\x00" * (7 * 1024 * 1024 + 1))
            before = len(stub.calls)
            code, _, err = run_cli(tool, ["create", "bigbot", "--avatar", big])
            check("oversize avatar refused", code, 1)
            check("oversize avatar one line", len(err.strip().splitlines()), 1)
            check("oversize avatar before HTTP", len(stub.calls), before)

            good = os.path.join(tmp, "good.png")
            with open(good, "wb") as handle:
                handle.write(base64.b64decode(TINY_PNG_B64))
            code, out, _ = run_cli(tool, ["create", "picbot", "--avatar", good])
            check("avatar create ok", code, 0)
            pic_cid = out.strip()
            check("avatar create channel", pic_cid.isdigit(), True)
            payloads = [p for m, path, p in stub.calls
                        if m == "POST" and path.endswith("/webhooks")]
            check("avatar sent on webhook", any(
                isinstance(p, dict) and str(p.get("avatar", "")).startswith(
                    "data:image/png;base64,") for p in payloads), True)

            code, out, _ = run_cli(tool, ["group", "create", "team"])
            check("group create ok", code, 0)
            group_cid = out.strip()
            check("group create prints id", group_cid.isdigit(), True)
            check("group made Groups category", "Groups" in stub.categories, True)
            routes = tool.load_routes()
            check("group empty membership",
                  routes["channels"].get(group_cid), {"bots": [], "kind": "group"})

            code, _, err = run_cli(tool, ["group", group_cid, "--add", "ghost"])
            check("unknown group add refused", code, 1)
            check("unknown group add one line", len(err.strip().splitlines()), 1)

            code, _, _ = run_cli(tool, ["group", group_cid, "--add", "helper"])
            check("group add ok", code, 0)
            check("group add maps", tool.load_routes()["channels"][group_cid]["bots"],
                  ["helper"])

            code, _, err = run_cli(tool, ["group", group_cid, "--add", "helper"])
            check("duplicate group add refused", code, 1)
            check("duplicate group add one line", len(err.strip().splitlines()), 1)

            before = len(stub.calls)
            code, _, err = run_cli(tool, ["group", bot_cid, "--add", "helper"])
            check("group add to bot channel refused", code, 1)
            check("group add to bot channel one line", len(err.strip().splitlines()), 1)
            check("group add to bot channel names group", "not a group" in err, True)
            check("group add to bot makes no HTTP", len(stub.calls), before)

            code, out, _ = run_cli(tool, ["list"])
            check("list shows group", f"group {group_cid}" in out, True)

            code, _, _ = run_cli(tool, ["group", group_cid, "--remove", "helper"])
            check("group remove ok", code, 0)
            check("group remove empties but keeps",
                  tool.load_routes()["channels"].get(group_cid),
                  {"bots": [], "kind": "group"})

            code, _, _ = run_cli(tool, ["group", group_cid, "--remove", "helper"])
            check("remove non-member silent 0", code, 0)

            code, _, _ = run_cli(tool, ["group", group_cid, "--add", "helper"])
            check("re-add ok", code, 0)
            before = len(stub.calls)
            code, _, err = run_cli(tool, ["group", "retire", bot_cid])
            check("group retire of bot channel refused", code, 1)
            check("group retire of bot channel one line", len(err.strip().splitlines()), 1)
            check("group retire of bot channel names group", "not a group" in err, True)
            check("group retire keeps bot mapping", bot_cid in tool.load_routes()["channels"], True)
            check("group retire of bot makes no HTTP", len(stub.calls), before)

            code, _, _ = run_cli(tool, ["group", "retire", group_cid])
            check("group retire ok", code, 0)
            check("group retire unmaps", group_cid in tool.load_routes()["channels"], False)
            check("group retire deletes channel", group_cid in stub.channels, False)

            code, _, _ = run_cli(tool, ["retire", "helper"])
            check("retire ok", code, 0)
            routes = tool.load_routes()
            check("retire drops bot", "helper" in routes["bots"], False)
            check("retire unmaps everywhere",
                  any("helper" in e.get("bots", [])
                      for e in routes["channels"].values()), False)
            check("retire keeps file", os.path.exists(seed), True)
            check("retire deletes channel", bot_cid in stub.channels, False)
            check("retire drops webhook",
                  "helper" in tool.load_webhooks(), False)

            stub.fail_delete_404.add(pic_cid)
            code, _, err = run_cli(tool, ["retire", "picbot"])
            check("retire tolerates gone channel", code, 0)
            check("gone retire quiet", err.strip(), "")

            saved_guild = os.environ.pop("DISCORD_GUILD_ID")
            try:
                code, _, err = run_cli(tool, ["create", "noguild"])
                check("missing guild refused", code, 1)
                check("missing guild names env", "DISCORD_GUILD_ID" in err, True)
                check("missing guild one line", len(err.strip().splitlines()), 1)
            finally:
                os.environ["DISCORD_GUILD_ID"] = saved_guild

            code, _, err = run_cli(tool, ["create", "  "])
            check("empty slug refused", code, 1)
            check("empty slug one line", len(err.strip().splitlines()), 1)
            check("blank name hits slug line", "channel name is empty" in err, True)

            routes_path = os.path.join(state, "routes.json")
            with open(routes_path, "w", encoding="utf-8") as handle:
                json.dump({"channels": {"123": ["helper2"]},
                           "bots": {"helper2": {"display_name": "helper2",
                                                "project": "homelab agent",
                                                "title": "helper2",
                                                "idle_seconds": 600}}}, handle)
            check("old bare-list loads as bot",
                  tool.load_routes()["channels"].get("123"),
                  {"bots": ["helper2"], "kind": "bot"})
        finally:
            stub.restore()
            for key in ("DISCORD_STATE", "BOTS_DIR", "DISCORD_KEYS", "DISCORD_GUILD_ID"):
                os.environ.pop(key, None)

    failures = 0
    for name, got, wanted in checks:
        ok = got == wanted
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}, wanted {wanted!r}")
        failures += not ok
    print(f"{len(checks)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
