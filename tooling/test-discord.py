#!/usr/bin/env python3
"""Tests for png_ok, the guard that runs before a PATCH users/@me.

    python3 tooling/test-discord.py

png_ok decides whether avatar bytes are sent at all: Discord answers 200
and empties the picture for a file that carries the PNG signature but does
not decode. The cases below build PNGs in memory with struct and zlib, cut
them about, and check every refusal, then draw a profile picture with
puck_pfp.py and check its output is accepted.

discord.py imports httpx and the discord library, so the script re-executes
itself under the built wrapper's interpreter when the one it started with
cannot import them. Build the wrapper first (`build`).
"""

import importlib.util
import os
import re
import struct
import sys
import tempfile
import zlib

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
WRAPPER = os.path.join(os.path.dirname(HERE), "bin", "discord")
MAGIC = b"\x89PNG\r\n\x1a\n"


def wrapper_python():
    try:
        with open(WRAPPER, encoding="utf-8") as handle:
            text = handle.read()
    except OSError:
        return None
    match = re.search(r"^exec (\S+python\S*) ", text, re.MULTILINE)
    return match.group(1) if match else None


def reexec_as_wrapper_python():
    if os.environ.get("DISCORD_TEST_REEXEC"):
        return
    try:
        import httpx  # noqa: F401
    except ImportError:
        python = wrapper_python()
        if python:
            os.environ["DISCORD_TEST_REEXEC"] = "1"
            os.execv(python, [python, os.path.abspath(__file__), *sys.argv[1:]])


def load(name):
    path = os.path.join(HERE, name + ".py")
    spec = importlib.util.spec_from_file_location(name + "_tool", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)


def make_png(width=8, height=8, colour=6, depth=8, channels=4, interlace=0, rows=None, method=0):
    if rows is None:
        rows = b"".join(b"\0" + b"\x11" * channels * width for _ in range(height))
    header = struct.pack(">IIBBBBB", width, height, depth, colour, method, 0, interlace)
    return MAGIC + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


GOOD = make_png()


def cases():
    """(name, bytes, wanted). The refusals are the ones an avatar can arrive as."""
    two_rows = make_png(rows=(b"\0" + b"\x11" * 32) * 2)
    header_only = MAGIC + chunk(b"IHDR", struct.pack(">IIBBBBB", 8, 8, 8, 6, 0, 0, 0))
    # 2x2 interlaced RGBA is three Adam7 passes: 5 + 5 + 9 bytes of image data.
    interlaced = struct.pack(">IIBBBBB", 2, 2, 8, 6, 0, 0, 1)
    return [
        ("8x8 rgba", GOOD, True),
        ("1x1 rgb", make_png(1, 1, colour=2, channels=3), True),
        ("8 bit palette", make_png(colour=3, channels=1), True),
        ("16 bit rgb", make_png(colour=2, depth=16, channels=6), True),
        ("2x2 interlaced rgba", MAGIC + chunk(b"IHDR", interlaced) + chunk(b"IDAT", zlib.compress(b"\0" * 19)) + chunk(b"IEND", b""), True),
        ("2x2 interlaced, one row too long", MAGIC + chunk(b"IHDR", interlaced) + chunk(b"IDAT", zlib.compress(b"\0" * 20)) + chunk(b"IEND", b""), False),
        ("newline after iend", GOOD + b"\n", True),
        ("no signature", GOOD[len(MAGIC):], False),
        ("signature only", MAGIC, False),
        ("empty file", b"", False),
        ("garbage body", MAGIC + b"garbage" * 8, False),
        ("ihdr missing", MAGIC + chunk(b"IDAT", zlib.compress(b"\0" * 16)) + chunk(b"IEND", b""), False),
        ("no iend", GOOD[:-12], False),
        ("bad crc", GOOD[:-1] + b"\0", False),
        ("zlib broken", header_only + chunk(b"IDAT", b"not zlib") + chunk(b"IEND", b""), False),
        ("rows shorter than the header", two_rows, False),
        ("palette rows shorter than the header", make_png(colour=3, channels=1, rows=(b"\0" + b"\x11" * 4) * 8), False),
        ("16 bit rows half the length", make_png(colour=2, depth=16, channels=3), False),
        ("zero width", make_png(0, 8, rows=b"\0"), False),
        ("rgba at depth 4", make_png(depth=4, channels=1, rows=b"\0" * 8), False),
        ("interlace 2", make_png(interlace=2), False),
        ("compression method 1", make_png(method=1), False),
    ]


def main():
    reexec_as_wrapper_python()
    tool = load("discord")
    drawn = load("puck_pfp")
    failures = 0
    checks = list(cases())
    with tempfile.TemporaryDirectory() as outdir:
        path = os.path.join(outdir, "drawn.png")
        drawn.write_png(path, drawn.puck_bare(), 8)
        with open(path, "rb") as handle:
            checks.append(("the drawn puck-bare at 8x", handle.read(), True))
    for name, blob, wanted in checks:
        got = tool.png_ok(blob)
        print(f"{'ok  ' if got == wanted else 'FAIL'} {name}: {got}, wanted {wanted}")
        failures += got != wanted
    print(f"{len(checks)} cases, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
