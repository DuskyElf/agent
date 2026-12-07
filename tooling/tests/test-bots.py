#!/usr/bin/env python3
"""Tests for the bots CLI over the abstract backend, stdlib only, no network.

    python3 tooling/tests/test-bots.py

Every case points DISCORD_STATE and BOTS_DIR at temp dirs and injects a fake
backend object recording calls and returning canned handles. Covers create
through the backend plus routes plus file plus handles, duplicate refusal
before any backend call, avatar bytes handed through, retire through the
backend with the file kept, group create plus add plus remove plus retire
roundtrips, unknown bot and duplicate add refusals, non-group add and retire
refusals, silent remove of a non-member, blank names, and old plus new
routes shapes. No network and no secrets.
"""

import base64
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
    path = os.path.join(TOOLING, "bots.py")
    spec = importlib.util.spec_from_file_location("bots_tool", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_cli(tool, argv, backend):
    out = io.StringIO()
    err = io.StringIO()
    saved_out, saved_err = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    try:
        code = tool.main(argv, backend)
    finally:
        sys.stdout, sys.stderr = saved_out, saved_err
    return code, out.getvalue(), err.getvalue()


def encode_handle(cid, name):
    raw = json.dumps([str(cid), str(name)], separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


class FakeBackend:
    """Canned handles in the real backend shape, every call recorded."""

    def __init__(self):
        self.calls = []
        self.next_id = 1000

    def create_channel(self, name, avatar=None):
        assert isinstance(name, str) and name.strip(), f"bad name {name!r}"
        assert avatar is None or isinstance(avatar, bytes)
        self.calls.append(("create_channel", name, avatar))
        self.next_id += 1
        return encode_handle(str(self.next_id), name.strip())

    def create_group(self, name):
        assert isinstance(name, str) and name.strip(), f"bad name {name!r}"
        self.calls.append(("create_group", name))
        self.next_id += 1
        return str(self.next_id)

    def delete_channel(self, handle):
        assert isinstance(handle, str) and handle.strip()
        self.calls.append(("delete_channel", handle))
        return None

    def delete_group(self, group):
        assert isinstance(group, str) and group.strip()
        self.calls.append(("delete_group", group))
        return None

    def group_add_bot(self, group, name, avatar=None):
        assert isinstance(group, str) and group.strip()
        assert isinstance(name, str) and name.strip()
        self.calls.append(("group_add_bot", group, name))
        return encode_handle(group.strip(), name.strip())

    def group_remove_bot(self, group, handle):
        assert isinstance(group, str) and group.strip()
        assert isinstance(handle, str) and handle.strip()
        self.calls.append(("group_remove_bot", group, handle))
        return None


def main():
    tool = load()
    checks = []

    def check(name, got, wanted):
        checks.append((name, got, wanted))

    check("backend has no http", hasattr(tool, "api_request"), False)
    for word in ("urllib", "API", "BOTS_CATEGORY", "GROUPS_CATEGORY",
                 "webhook", "guild", "token"):
        try:
            with open(os.path.join(TOOLING, "bots.py"), encoding="utf-8") as handle:
                text = handle.read().lower()
        except OSError:
            text = ""
        check(f"bots.py names no {word}", word.lower() in text, False)

    with tempfile.TemporaryDirectory() as tmp:
        state = os.path.join(tmp, "discord")
        bots = os.path.join(tmp, "bots")
        os.environ["DISCORD_STATE"] = state
        os.environ["BOTS_DIR"] = bots
        os.environ.pop("DISCORD_KEYS", None)
        os.environ.pop("DISCORD_GUILD_ID", None)
        fake = FakeBackend()
        try:
            code, out, _ = run_cli(tool, ["list"], fake)
            check("empty list ok", code, 0)
            check("empty list prints nothing", out, "")

            code, out, err = run_cli(tool, ["create", "helper"], fake)
            check("create ok", code, 0)
            bot_cid = out.strip()
            check("create prints channel id", bot_cid.isdigit(), True)
            check("create calls backend once",
                  [c[0] for c in fake.calls], ["create_channel"])
            check("create passes no avatar", fake.calls[0][2], None)
            routes = tool.load_routes()
            check("create routes kind bot",
                  routes["channels"].get(bot_cid), {"bots": ["helper"], "kind": "bot"})
            check("create defaults project",
                  routes["bots"]["helper"]["project"], "homelab agent")
            check("create defaults title", routes["bots"]["helper"]["title"], "helper")
            check("create defaults idle", routes["bots"]["helper"]["idle_seconds"], 600)
            seed = os.path.join(bots, "helper.md")
            check("create seeds state file", os.path.exists(seed), True)
            with open(seed, encoding="utf-8") as handle:
                body = handle.read()
            check("file records channel handle", encode_handle(bot_cid, "helper") in body, True)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["create", "helper"], fake)
            check("duplicate create refused", code, 1)
            check("duplicate create one line", len(err.strip().splitlines()), 1)
            check("duplicate makes no backend call", len(fake.calls), before)

            missing = os.path.join(tmp, "missing.png")
            before = len(fake.calls)
            code, _, err = run_cli(tool, ["create", "ghost", "--avatar", missing], fake)
            check("missing avatar refused", code, 1)
            check("missing avatar one line", len(err.strip().splitlines()), 1)
            check("missing avatar before backend", len(fake.calls), before)

            good = os.path.join(tmp, "good.bin")
            with open(good, "wb") as handle:
                handle.write(b"\x00\x01avatar-bytes\xff")
            code, out, _ = run_cli(tool, ["create", "picbot", "--avatar", good], fake)
            check("avatar create ok", code, 0)
            pic_cid = out.strip()
            check("avatar create channel", pic_cid.isdigit(), True)
            check("avatar bytes handed through", fake.calls[-1][2], b"\x00\x01avatar-bytes\xff")
            with open(os.path.join(bots, "picbot.md"), encoding="utf-8") as handle:
                pic_body = handle.read()
            check("avatar file records handle",
                  encode_handle(pic_cid, "picbot") in pic_body, True)

            code, out, _ = run_cli(tool, ["group", "create", "team"], fake)
            check("group create ok", code, 0)
            group_cid = out.strip()
            check("group create prints id", group_cid.isdigit(), True)
            check("group create calls backend", fake.calls[-1][0], "create_group")
            routes = tool.load_routes()
            check("group empty membership",
                  routes["channels"].get(group_cid), {"bots": [], "kind": "group"})

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", group_cid, "--add", "ghost"], fake)
            check("unknown group add refused", code, 1)
            check("unknown group add one line", len(err.strip().splitlines()), 1)
            check("unknown add before backend", len(fake.calls), before)

            code, _, _ = run_cli(tool, ["group", group_cid, "--add", "helper"], fake)
            check("group add ok", code, 0)
            check("group add calls backend", fake.calls[-1][0], "group_add_bot")
            check("group add maps", tool.load_routes()["channels"][group_cid]["bots"],
                  ["helper"])
            with open(seed, encoding="utf-8") as handle:
                after_add = handle.read()
            check("file records group handle",
                  encode_handle(group_cid, "helper") in after_add, True)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", group_cid, "--add", "helper"], fake)
            check("duplicate group add refused", code, 1)
            check("duplicate group add one line", len(err.strip().splitlines()), 1)
            check("duplicate add before backend", len(fake.calls), before)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", bot_cid, "--add", "helper"], fake)
            check("group add to bot channel refused", code, 1)
            check("group add to bot channel one line", len(err.strip().splitlines()), 1)
            check("group add to bot channel names group", "not a group" in err, True)
            check("group add to bot before backend", len(fake.calls), before)

            code, out, _ = run_cli(tool, ["list"], fake)
            check("list names helper", "helper" in out, True)
            check("list shows channel", bot_cid in out, True)
            check("list shows group", f"group {group_cid}" in out, True)

            code, _, _ = run_cli(tool, ["group", group_cid, "--remove", "helper"], fake)
            check("group remove ok", code, 0)
            check("group remove calls backend", fake.calls[-1][0], "group_remove_bot")
            check("group remove empties but keeps",
                  tool.load_routes()["channels"].get(group_cid),
                  {"bots": [], "kind": "group"})
            with open(seed, encoding="utf-8") as handle:
                after_remove = handle.read()
            check("file drops group handle",
                  encode_handle(group_cid, "helper") in after_remove, False)
            check("file keeps channel handle",
                  encode_handle(bot_cid, "helper") in after_remove, True)

            before = len(fake.calls)
            code, _, _ = run_cli(tool, ["group", group_cid, "--remove", "helper"], fake)
            check("remove non-member silent 0", code, 0)
            check("remove non-member no backend", len(fake.calls), before)

            code, _, _ = run_cli(tool, ["group", group_cid, "--add", "helper"], fake)
            check("re-add ok", code, 0)
            code, out, _ = run_cli(tool, ["group", "create", "team2"], fake)
            check("second group ok", code, 0)
            group2 = out.strip()
            code, _, _ = run_cli(tool, ["group", group2, "--add", "helper"], fake)
            check("second add ok", code, 0)
            before = len(fake.calls)
            code, _, err = run_cli(tool, ["group", "retire", bot_cid], fake)
            check("group retire of bot channel refused", code, 1)
            check("group retire of bot channel one line", len(err.strip().splitlines()), 1)
            check("group retire of bot channel names group", "not a group" in err, True)
            check("group retire keeps bot mapping", bot_cid in tool.load_routes()["channels"], True)
            check("group retire of bot before backend", len(fake.calls), before)

            code, _, _ = run_cli(tool, ["group", "retire", group_cid], fake)
            check("group retire ok", code, 0)
            check("group retire calls backend", fake.calls[-1], ("delete_group", group_cid))
            check("group retire unmaps", group_cid in tool.load_routes()["channels"], False)
            with open(seed, encoding="utf-8") as handle:
                after_gretire = handle.read()
            check("group retire drops handle from file",
                  group_cid in after_gretire, False)

            code, _, _ = run_cli(tool, ["retire", "helper"], fake)
            check("retire ok", code, 0)
            check("retire removes group webhook", fake.calls[-1][0], "group_remove_bot")
            check("retire deletes channel through backend",
                  fake.calls[-2][0], "delete_channel")
            routes = tool.load_routes()
            check("retire drops bot", "helper" in routes["bots"], False)
            check("retire unmaps everywhere",
                  any("helper" in e.get("bots", [])
                      for e in routes["channels"].values()), False)
            check("retire keeps file", os.path.exists(seed), True)
            with open(seed, encoding="utf-8") as handle:
                after_retire = handle.read()
            check("retire clears channel handle",
                  encode_handle(bot_cid, "helper") in after_retire, False)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["retire", "nobody"], fake)
            check("retire unknown refused", code, 1)
            check("retire unknown one line", len(err.strip().splitlines()), 1)
            check("retire unknown before backend", len(fake.calls), before)

            code, _, err = run_cli(tool, ["create", "  "], fake)
            check("empty slug refused", code, 1)
            check("empty slug one line", len(err.strip().splitlines()), 1)
            check("blank name hits slug line", "channel name is empty" in err, True)

            before = len(fake.calls)
            code, _, err = run_cli(tool, ["create", "bad name"], fake)
            check("spaced name refused", code, 1)
            check("spaced name one line", len(err.strip().splitlines()), 1)
            check("spaced name before backend", len(fake.calls), before)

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
            with open(routes_path, "w", encoding="utf-8") as handle:
                json.dump({"channels": {"unknown:123": ["helper2"],
                           "124": ["helper2"]},
                           "bots": {"helper2": {"display_name": "helper2",
                                                "project": "homelab agent",
                                                "title": "helper2",
                                                "idle_seconds": 600}}}, handle)
            check("handle keys stay keyed by raw ids",
                  sorted(tool.load_routes()["channels"]), ["124"])
            try:
                tool.cid_from_handle("unknown:123")
                strict_err = ""
            except Exception as exc:  # noqa: BLE001
                strict_err = str(exc)
            check("unknown prefix refused in one line",
                  ("malformed" in strict_err, len(strict_err.splitlines())), (True, 1))
        finally:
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
