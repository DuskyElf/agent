#!/usr/bin/env python3
"""Tests for the bots config CLI, stdlib only, no network.

    python3 tooling/tests/test-bots.py

Every case points DISCORD_STATE and BOTS_DIR at a temp dir, so the repo
state stays untouched. Covers list, create, duplicate refusal, group add
and remove, and retire unmapping while keeping the file.
"""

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


def main():
    tool = load()
    checks = []

    def check(name, got, wanted):
        checks.append((name, got, wanted))

    with tempfile.TemporaryDirectory() as tmp:
        state = os.path.join(tmp, "discord")
        bots = os.path.join(tmp, "bots")
        os.environ["DISCORD_STATE"] = state
        os.environ["BOTS_DIR"] = bots
        try:
            code, out, _ = run_cli(tool, ["list"])
            check("empty list ok", code, 0)
            check("empty list prints nothing", out, "")

            code, _, _ = run_cli(tool, ["create", "helper", "--channel", "123"])
            check("create ok", code, 0)
            routes = tool.load_routes()
            check("create adds bot", "helper" in routes["bots"], True)
            check("create maps channel", routes["channels"].get("123"), ["helper"])
            check("create defaults project", routes["bots"]["helper"]["project"],
                  "homelab agent")
            check("create defaults title", routes["bots"]["helper"]["title"], "helper")
            check("create defaults idle", routes["bots"]["helper"]["idle_seconds"], 600)
            seed = os.path.join(bots, "helper.md")
            check("create seeds state file", os.path.exists(seed), True)
            with open(seed, encoding="utf-8") as handle:
                seed_lines = handle.read().strip().splitlines()
            check("seed is two lines", len(seed_lines), 2)
            check("seed names bot", seed_lines[0].strip(), "# helper")

            code, _, err = run_cli(tool, ["create", "helper", "--channel", "123"])
            check("duplicate create refused", code, 1)
            check("duplicate create one line", len(err.strip().splitlines()), 1)

            code, _, _ = run_cli(tool, ["create", "other", "--channel", "123",
                                        "--display", "Other",
                                        "--project", "proj", "--title", "desk",
                                        "--idle", "30"])
            check("second create ok", code, 0)
            check("same channel holds both",
                  tool.load_routes()["channels"].get("123"), ["helper", "other"])

            code, out, _ = run_cli(tool, ["list"])
            check("list ok", code, 0)
            check("list names helper", "helper" in out, True)
            check("list names other", "other" in out, True)
            check("list shows channel", "123" in out, True)

            code, _, err = run_cli(tool, ["group", "123", "--add", "helper"])
            check("duplicate group add refused", code, 1)
            check("duplicate group add one line", len(err.strip().splitlines()), 1)

            code, _, err = run_cli(tool, ["group", "123", "--add", "ghost"])
            check("unknown group add refused", code, 1)
            check("unknown group add one line", len(err.strip().splitlines()), 1)

            code, _, _ = run_cli(tool, ["group", "456", "--add", "helper"])
            check("group add ok", code, 0)
            check("group add maps", tool.load_routes()["channels"].get("456"),
                  ["helper"])

            code, _, _ = run_cli(tool, ["group", "456", "--remove", "helper"])
            check("group remove ok", code, 0)
            check("group remove unmaps", "456" in tool.load_routes()["channels"], False)

            code, _, err = run_cli(tool, ["retire", "ghost"])
            check("unknown retire refused", code, 1)
            check("unknown retire one line", len(err.strip().splitlines()), 1)

            code, _, _ = run_cli(tool, ["retire", "helper"])
            check("retire ok", code, 0)
            routes = tool.load_routes()
            check("retire drops bot", "helper" in routes["bots"], False)
            check("retire unmaps everywhere",
                  any("helper" in names for names in routes["channels"].values()),
                  False)
            check("retire keeps file", os.path.exists(seed), True)
            check("retire keeps other bot", "other" in routes["bots"], True)
        finally:
            os.environ.pop("DISCORD_STATE", None)
            os.environ.pop("BOTS_DIR", None)

    with tempfile.TemporaryDirectory() as tmp:
        saved_state = os.environ.pop("DISCORD_STATE", None)
        saved_bots = os.environ.pop("BOTS_DIR", None)
        try:
            isolated = os.path.join(tmp, "bots")
            os.environ["BOTS_DIR"] = isolated
            tool.seed_bot_file("regress")
            check("regression override writes to BOTS_DIR",
                  os.path.exists(os.path.join(isolated, "regress.md")), True)
            del os.environ["BOTS_DIR"]
            default = tool.bots_dir()
            wanted = os.path.expanduser("~/.pi/agent/notes/state/bots")
            check("regression default under agent home",
                  default == wanted and os.path.isabs(default)
                  and not default.startswith("/nix/store"), True)
        finally:
            if saved_state is not None:
                os.environ["DISCORD_STATE"] = saved_state
            else:
                os.environ.pop("DISCORD_STATE", None)
            if saved_bots is not None:
                os.environ["BOTS_DIR"] = saved_bots
            else:
                os.environ.pop("BOTS_DIR", None)

    failures = 0
    for name, got, wanted in checks:
        ok = got == wanted
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}, wanted {wanted!r}")
        failures += not ok
    print(f"{len(checks)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
