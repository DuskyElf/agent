#!/usr/bin/env python3
"""End-to-end tests for the avatar CLI's PNG output, no network.

    python3 tooling/tests/test-avatar.py

Runs the built `bin/avatar`, so tooling/build/build has to have run first. Skips
with exit 0 and says so when the tool is not linked. Every case writes into a
temp directory under .tmp and removes it afterwards. The output is checked as a
PNG: magic, 128 by 128, and byte identical for the same name, variant and
palette, since the whole point of the tool is that a bot's picture is a
function of its name.
"""

import os
import shutil
import struct
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
BIN = os.path.join(ROOT, "bin", "avatar")
TMP = ""

CHECKS = []


def check(name, got, wanted):
    CHECKS.append((name, got, wanted))


def run(*args, env=None):
    return subprocess.run(
        [BIN, *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=60,
        env=env,
    )


def png_size(path):
    """(width, height) from the IHDR, or None when the file is not a PNG."""
    try:
        with open(path, "rb") as handle:
            head = handle.read(24)
    except OSError:
        return None
    if len(head) < 24 or head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
        return None
    return struct.unpack(">II", head[16:24])


def read(path):
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except OSError:
        return b""


def one_line(text):
    return len(text.strip().splitlines()) == 1


def main():
    global TMP

    if not os.path.exists(BIN):
        print(f"skip: {BIN} is not built, run tooling/build/build first")
        return 0

    os.makedirs(os.path.join(ROOT, ".tmp"), exist_ok=True)
    TMP = tempfile.mkdtemp(prefix="avatar-tests-", dir=os.path.join(ROOT, ".tmp"))

    def path(name):
        return os.path.join(TMP, name)

    done = run("--help")
    check("--help exits 0", done.returncode, 0)
    check("--help lists the flags", "usage: avatar NAME --out PATH" in done.stdout, True)
    check("--help names the three variants",
          "beam, bauhaus, ring" in done.stdout, True)
    check("--help says nothing on stderr", done.stderr, "")
    done = run("helper", "--help")
    check("--help after the name exits 0", done.returncode, 0)
    check("--help after the name still prints on stdout",
          "usage: avatar NAME" in done.stdout, True)

    done = run()
    check("no name exits 2", done.returncode, 2)
    check("no name prints the usage", "usage: avatar NAME" in done.stderr, True)

    for variant in ("beam", "bauhaus", "ring"):
        out = path(f"{variant}.png")
        done = run("helper", "--variant", variant, "--out", out)
        check(f"{variant} exits 0", done.returncode, 0)
        check(f"{variant} prints the path", done.stdout.strip(), out)
        check(f"{variant} is 128 by 128", png_size(out), (128, 128))
        check(f"{variant} writes a real file",
              os.path.getsize(out) > 200 if os.path.exists(out) else "missing", True)

    check("the three variants differ",
          len({read(path(f"{v}.png")) for v in ("beam", "bauhaus", "ring")}), 3)

    again = path("beam-again.png")
    run("helper", "--variant", "beam", "--out", again)
    check("same name and variant give the same bytes",
          read(again), read(path("beam.png")))

    other = path("other-name.png")
    run("anotherbot", "--variant", "beam", "--out", other)
    check("a different name gives a different picture",
          read(other) != read(path("beam.png")), True)

    default_variant = path("default-variant.png")
    run("helper", "--out", default_variant)
    check("variant defaults to beam", read(default_variant), read(path("beam.png")))

    tinted = path("tinted.png")
    run("helper", "--variant", "ring", "--colors", "#101010,#202020,#303030",
        "--out", tinted)
    check("colours change the picture", read(tinted) != read(path("ring.png")), True)
    bare = path("bare-colours.png")
    run("helper", "--variant", "ring", "--colors", "101010,#202020,303030",
        "--out", bare)
    check("the leading hash is optional", read(bare), read(tinted))

    done = run("helper", "--variant", "marble", "--out", path("marble.png"))
    check("unknown variant refused", done.returncode, 2)
    check("unknown variant says which three",
          "want beam, bauhaus, ring" in done.stderr, True)
    check("unknown variant one line", one_line(done.stderr), True)
    check("unknown variant writes nothing",
          os.path.exists(path("marble.png")), False)

    done = run("helper", "--colors", "#12345", "--out", path("bad-colour.png"))
    check("short colour refused", done.returncode, 2)
    check("short colour one line", one_line(done.stderr), True)
    check("short colour writes nothing",
          os.path.exists(path("bad-colour.png")), False)

    done = run("helper", "--colors", "#12345g", "--out", path("bad-hex.png"))
    check("non hex colour refused", done.returncode, 2)

    done = run("helper")
    check("missing --out refused", done.returncode, 2)
    check("missing --out one line", one_line(done.stderr), True)

    done = run("", "--out", path("no-name.png"))
    check("empty name refused", done.returncode, 2)
    check("empty name one line", one_line(done.stderr), True)

    done = run("helper", "--out", path("extra.png"), "surplus")
    check("extra argument refused", done.returncode, 2)
    check("extra argument writes nothing", os.path.exists(path("extra.png")), False)

    done = run("helper", "--out", os.path.join(TMP, "nope", "deep.png"))
    check("unwritable output refused", done.returncode, 1)
    check("unwritable output one line", one_line(done.stderr), True)

    # The wrapper pins rsvg-convert by store path, so the tool needs no
    # PATH of its own. An empty PATH is the cheapest proof of that.
    env = dict(os.environ)
    env["PATH"] = ""
    done = run("helper", "--out", path("no-path.png"), env=env)
    check("runs with an empty PATH", done.returncode, 0)
    check("empty PATH still writes a PNG", png_size(path("no-path.png")), (128, 128))

    failures = 0
    for name, got, wanted in CHECKS:
        ok = got == wanted
        print(f"{'ok  ' if ok else 'FAIL'} {name}: {got!r}, wanted {wanted!r}")
        failures += not ok
    print(f"{len(CHECKS)} checks, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        if TMP:
            shutil.rmtree(TMP, ignore_errors=True)
