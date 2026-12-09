#!/usr/bin/env python3
"""Tests for atproto.py that need no network and no credentials.

    python3 tooling/tests/test-atproto.py

A fake appview answers every method, so the tests pin what the index says,
what a failing feed does to the run, the pagination and the four-call ceiling,
that the keys file is read for the handle and nothing from it is printed, and
that the write replaces the file whole. Every in-process test runs with socket
creation refused, which is the proof that none of them reach the network; the
two subprocess tests only run the CLI's help and a bad command.
"""

import contextlib
import io
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
ROOT = os.path.dirname(TOOLING)
sys.path.insert(0, TOOLING)

import atproto  # noqa: E402

NOW = datetime(2026, 12, 9, 14, 30, tzinfo=atproto.IST)
STAMP = re.compile(
    r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+05:30 \| public reads: profile, "
    r"\d+ follows x 5 posts, my own posts \| not read: likes, colibri$"
)


def post(handle, text, created, rkey="3k1", description=None):
    return {
        "post": {
            "uri": f"at://did:plc:{handle.split('.')[0]}/app.bsky.feed.post/{rkey}",
            "author": {
                "handle": handle,
                "displayName": handle.split(".")[0].title(),
                "description": description if description is not None else f"{handle} builds things",
            },
            "record": {"text": text, "createdAt": created},
        }
    }


class Fake:
    """The public appview, answering from what the test set up."""

    def __init__(self, follows=None, feeds=None, profile=None, error=None, delay=0):
        self.follows = follows if follows is not None else [follow("b.test"), follow("a.test")]
        self.feeds = feeds or {}
        self.profile = profile if profile is not None else {
            "handle": "duskyelf.com",
            "followersCount": 37,
            "followsCount": 51,
            "postsCount": 93,
        }
        self.error = error or {}
        self.delay = delay
        self.calls = []
        self.pages = []
        self.lock = threading.Lock()
        self.inflight = 0
        self.peak = 0

    def __call__(self, method, params=None):
        params = dict(params or {})
        with self.lock:
            self.calls.append((method, params))
            self.inflight += 1
            self.peak = max(self.peak, self.inflight)
        try:
            if method == "app.bsky.feed.getAuthorFeed":
                if self.delay:
                    time.sleep(self.delay)
                actor = params.get("actor")
                if actor in self.error:
                    raise atproto.XrpcError(self.error[actor])
                return {"feed": self.feeds.get(actor, [])}
            if method == "app.bsky.graph.getFollows":
                self.pages.append(params)
                error = self.error.get("getFollows")
                if error:
                    raise atproto.XrpcError(error)
                start = int(params.get("cursor") or 0)
                window = self.follows[start : start + params["limit"]]
                answer = {"follows": window}
                if start + len(window) < len(self.follows):
                    answer["cursor"] = str(start + len(window))
                return answer
            if method == "app.bsky.actor.getProfile":
                error = self.error.get("getProfile")
                if error:
                    raise atproto.XrpcError(error)
                return self.profile
            raise AssertionError(f"unexpected method {method}")
        finally:
            with self.lock:
                self.inflight -= 1


def follow(handle, description=None):
    return {
        "did": f"did:plc:{handle.split('.')[0]}",
        "handle": handle,
        "displayName": handle.split(".")[0].title(),
        "description": description if description is not None else f"{handle} builds things",
    }


def base_fake(**kwargs):
    follows = [
        follow("zed.test", "writing compilers for a living"),
        follow("amir.test", "nix, keyboards"),
        follow("bea.test"),
    ]
    feeds = {
        "duskyelf.com": [
            post("duskyelf.com", "shipped the index", "2026-12-08T10:00:00.000Z", "own1"),
            post("duskyelf.com", "old news", "2026-11-20T10:00:00.000Z", "own2"),
        ],
        "zed.test": [
            post("zed.test", "wrote a tokenizer\nin an afternoon", "2026-12-05T09:00:00.000Z", "z1"),
            post("zed.test", "ancient", "2026-11-01T09:00:00.000Z", "z2"),
        ],
        "amir.test": [post("amir.test", "fixed the pipe | leak", "2026-11-28T09:00:00.000Z", "a1")],
        "bea.test": [],
    }
    kwargs.setdefault("follows", follows)
    kwargs.setdefault("feeds", feeds)
    return Fake(**kwargs)


class Build(unittest.TestCase):
    def build(self, fake=None, now=NOW, handle="duskyelf.com"):
        fake = fake or base_fake()
        return atproto.build_index(handle, fetch=fake, now=now) + (fake,)

    def test_stamp_is_the_first_line(self):
        text, _, _, _ = self.build()
        first = text.splitlines()[0]
        self.assertRegex(first, STAMP)

    def test_stamp_and_generated_carry_the_second(self):
        text, _, _, _ = self.build()
        lines = text.splitlines()
        self.assertEqual(lines[0].split(" | ")[0], "2026-12-09T14:30:00+05:30")
        self.assertIn("generated: 2026-12-09T14:30:00+05:30", lines)

    def test_sections_in_order(self):
        text, _, _, _ = self.build()
        heads = [line for line in text.splitlines() if line.startswith("## ")]
        self.assertEqual(heads, ["## scope", "## my recent posts", "## follows", "## moving"])

    def test_scope_names_profile_counts_and_the_gap(self):
        text, _, _, _ = self.build()
        scope = text.split("## scope", 1)[1].split("## my recent posts", 1)[0]
        self.assertIn("(37 followers, 51 follows, 93 posts)", scope)
        self.assertIn("Likes and colibri", scope)

    def test_own_posts_are_one_line_with_a_url(self):
        text, _, _, _ = self.build()
        section = text.split("## my recent posts", 1)[1].split("## follows", 1)[0]
        rows = [line for line in section.splitlines() if line.strip()]
        self.assertEqual(
            rows[0],
            "2026-12-08 shipped the index (https://bsky.app/profile/duskyelf.com/post/own1)",
        )
        self.assertEqual(rows[1].split(" ")[0], "2026-11-20")

    def test_follow_rows_are_sorted_and_shaped(self):
        text, follows, _, _ = self.build()
        self.assertEqual(follows, 3)
        section = text.split("## follows", 1)[1].split("## moving", 1)[0]
        rows = [line for line in section.splitlines() if line.strip()]
        self.assertEqual(rows[0], "amir.test | Amir | nix, keyboards | 1 | 2026-11-28")
        self.assertEqual(rows[1], "bea.test | Bea | bea.test builds things | 0 | -")
        self.assertEqual(rows[2].split(" | ")[0], "zed.test")
        self.assertEqual(len(rows[2].split(" | ")), 5)

    def test_bio_and_post_text_survive(self):
        text, _, _, _ = self.build()
        self.assertIn("amir.test | Amir | nix, keyboards | 1 |", text)
        self.assertIn("amir.test: fixed the pipe | leak", text)

    def test_moving_is_last_fourteen_days_newest_first(self):
        text, _, _, _ = self.build()
        section = text.split("## moving", 1)[1]
        rows = [line for line in section.splitlines() if line.strip()]
        self.assertEqual(
            rows[0],
            "2026-12-05 zed.test: wrote a tokenizer in an afternoon "
            "(https://bsky.app/profile/zed.test/post/z1)",
        )
        self.assertEqual(rows[1].split(" ")[0], "2026-11-28")
        self.assertEqual(len(rows), 2)
        self.assertNotIn("ancient", section)

    def test_moving_keeps_a_post_at_the_boundary_instant(self):
        fake = base_fake()
        fake.feeds["bea.test"] = [
            post("bea.test", "just inside", "2026-11-25T09:00:00.000Z", "b1"),
            post("bea.test", "just outside", "2026-11-25T08:59:59.000Z", "b2"),
        ]
        text, _, _, _ = self.build(fake)
        section = text.split("## moving", 1)[1]
        self.assertIn("just inside", section)
        self.assertNotIn("just outside", section)

    def test_long_bio_and_excerpt_are_cut(self):
        fake = base_fake()
        long_bio = "x" * 400
        fake.follows = [follow("long.test", long_bio)]
        fake.feeds["long.test"] = [post("long.test", "y" * 400, "2026-12-08T09:00:00.000Z", "l1")]
        text, _, _, _ = self.build(fake)
        self.assertIn(atproto.cut(long_bio, atproto.BIO_CHARS), text)
        self.assertNotIn("x" * (atproto.BIO_CHARS + 5), text)
        self.assertNotIn("y" * (atproto.EXCERPT_CHARS + 5), text)

    def test_a_post_without_text_still_has_a_row(self):
        fake = base_fake()
        fake.feeds["bea.test"] = [post("bea.test", "", "2026-12-07T09:00:00.000Z", "b9")]
        text, _, _, _ = self.build(fake)
        self.assertIn("(no text) (https://bsky.app/profile/bea.test/post/b9)", text)

    def test_no_follows_is_a_quiet_line(self):
        fake = base_fake(follows=[])
        text, follows, _, _ = self.build(fake)
        self.assertEqual(follows, 0)
        self.assertIn("(nobody)", text)
        self.assertIn("(nothing in the last 14 days)", text)


class Determinism(unittest.TestCase):
    def test_only_the_stamp_and_generated_lines_change(self):
        fake = base_fake()
        first, _, _ = atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        second, _, _ = atproto.build_index(
            "duskyelf.com", fetch=fake, now=NOW + timedelta(minutes=3)
        )
        changed = [
            (a, b)
            for a, b in zip(first.splitlines(), second.splitlines())
            if a != b
        ]
        self.assertEqual(len(changed), 2, changed)
        self.assertTrue(changed[0][0].startswith("2026-12-09T14:30:00+05:30 | "))
        self.assertTrue(changed[0][1].startswith("2026-12-09T14:33:00+05:30 | "))
        self.assertTrue(changed[1][0].startswith("generated: "))
        self.assertEqual(
            first.splitlines()[3:],
            second.splitlines()[3:],
        )

    def test_order_is_stable_across_the_fake_order_of_follows(self):
        one = base_fake()
        two = base_fake()
        two.follows = list(reversed(two.follows))
        first, _, _ = atproto.build_index("duskyelf.com", fetch=one, now=NOW)
        second, _, _ = atproto.build_index("duskyelf.com", fetch=two, now=NOW)
        self.assertEqual(first, second)


class Reads(unittest.TestCase):
    def test_follows_page_by_cursor_at_one_hundred(self):
        fake = Fake(follows=[follow(f"p{index}.test") for index in range(150)])
        follows = atproto.list_follows("duskyelf.com", fetch=fake)
        self.assertEqual(len(follows), 150)
        self.assertEqual([page["limit"] for page in fake.pages], [100, 100])
        self.assertEqual([page.get("cursor") for page in fake.pages], [None, "100"])

    def test_the_cursor_ends_the_walk_on_an_empty_page(self):
        class Once(Fake):
            def __call__(self, method, params=None):
                if method == "app.bsky.graph.getFollows":
                    return {"follows": [follow("only.test")], "cursor": ""}
                return super().__call__(method, params)

        follows = atproto.list_follows("duskyelf.com", fetch=Once())
        self.assertEqual([item["handle"] for item in follows], ["only.test"])

    def test_no_more_than_four_feed_calls_in_flight(self):
        fake = base_fake(delay=0.05)
        fake.follows = [follow(f"p{index}.test") for index in range(20)]
        atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        feed_calls = [
            call for call in fake.calls if call[0] == "app.bsky.feed.getAuthorFeed"
        ]
        self.assertEqual(len(feed_calls), 21)
        self.assertEqual(fake.peak, atproto.WORKERS)

    def test_every_call_names_its_own_account(self):
        fake = base_fake()
        atproto.build_index("someone.test", fetch=fake, now=NOW)
        mine = [
            method
            for method, params in fake.calls
            if params.get("actor") == "someone.test"
        ]
        self.assertEqual(
            sorted(mine),
            [
                "app.bsky.actor.getProfile",
                "app.bsky.feed.getAuthorFeed",
                "app.bsky.graph.getFollows",
            ],
        )
        follow_feeds = {
            params.get("actor")
            for method, params in fake.calls
            if method == "app.bsky.feed.getAuthorFeed"
            and params.get("actor") != "someone.test"
        }
        self.assertEqual(follow_feeds, {"amir.test", "bea.test", "zed.test"})


class Failures(unittest.TestCase):
    def test_one_feed_error_marks_its_row_and_the_rest_land(self):
        fake = base_fake(error={"bea.test": "HTTP 500 app.bsky.feed.getAuthorFeed: boom"})
        text, follows, errors = atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        self.assertEqual((follows, errors), (3, 1))
        section = text.split("## follows", 1)[1].split("## moving", 1)[0]
        rows = [line for line in section.splitlines() if line.strip()]
        self.assertEqual(rows[0], "amir.test | Amir | nix, keyboards | 1 | 2026-11-28")
        self.assertIn("bea.test | Bea | bea.test builds things | error: HTTP 500", rows[1])
        self.assertIn("zed.test |", rows[2])
        self.assertIn("wrote a tokenizer", text)

    def test_a_repost_is_not_credited_to_the_follow(self):
        fake = base_fake()
        repost = post("stranger.test", "not mine", "2026-12-08T12:00:00.000Z", "r1")
        repost["reason"] = {"$type": "app.bsky.feed.defs#reasonRepost"}
        fake.feeds["zed.test"] = [repost] + fake.feeds["zed.test"]
        text, _, _ = atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        self.assertNotIn("not mine", text)
        follows = text.split("## follows", 1)[1].split("## moving", 1)[0]
        row = [line for line in follows.splitlines() if line.startswith("zed.test |")][0]
        self.assertEqual(row, "zed.test | Zed | writing compilers for a living | 2 | 2026-12-05")

    def test_a_timeout_is_a_row_too(self):
        class Slow(Fake):
            def __call__(self, method, params=None):
                if method == "app.bsky.feed.getAuthorFeed" and params.get("actor") == "bea.test":
                    raise TimeoutError("timed out")
                return super().__call__(method, params)

        fake = Slow(follows=base_fake().follows, feeds=base_fake().feeds)
        text, _, errors = atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        self.assertEqual(errors, 1)
        self.assertIn("bea.test | Bea | bea.test builds things | error: timed out | -", text)

    def test_own_feed_error_keeps_the_index_and_one_line(self):
        note = "HTTP 500 app.bsky.feed.getAuthorFeed: down\nfor\nmaintenance"
        fake = base_fake(error={"duskyelf.com": note})
        text, _, errors = atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        self.assertEqual(errors, 1)
        section = text.split("## my recent posts", 1)[1].split("## follows", 1)[0]
        lines = [line for line in section.splitlines() if line.strip()]
        self.assertEqual(
            lines, ["error: HTTP 500 app.bsky.feed.getAuthorFeed: down for maintenance"]
        )

    def test_a_profile_error_is_not_claimed_by_the_stamp(self):
        fake = base_fake(error={"getProfile": "HTTP 500 app.bsky.actor.getProfile: down"})
        text, _, _ = atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        first = text.splitlines()[0]
        self.assertIn("public reads: 3 follows x 5 posts, my own posts |", first)
        self.assertIn("not read: profile, likes, colibri", first)
        self.assertIn("his profile was not read this pass", text)

    def test_an_own_feed_error_is_not_claimed_by_the_stamp(self):
        fake = base_fake(error={"duskyelf.com": "HTTP 500 app.bsky.feed.getAuthorFeed: down"})
        text, _, _ = atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        first = text.splitlines()[0]
        self.assertIn("public reads: profile, 3 follows x 5 posts |", first)
        self.assertIn("not read: my own posts, likes, colibri", first)

    def test_follows_refusing_stops_the_run_and_keeps_the_file(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            path = os.path.join(tmp, "atproto-index.md")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("yesterday\n")
            fake = Fake(error={"getFollows": "HTTP 500 app.bsky.graph.getFollows: nope"})
            result = cli(["refresh"], fake=fake, index=path, keys=os.path.join(tmp, "none.env"))
            self.assertEqual(result.code, 1)
            self.assertIn("HTTP 500", result.err)
            with open(path, encoding="utf-8") as handle:
                self.assertEqual(handle.read(), "yesterday\n")

    def test_error_text_never_carries_a_pipe_into_the_table(self):
        fake = base_fake(error={"bea.test": "HTTP 500: bad | thing"})
        text, _, _ = atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        section = text.split("## follows", 1)[1].split("## moving", 1)[0]
        for line in section.splitlines():
            if line.strip():
                self.assertEqual(len(line.split(" | ")), 5, line)


class Keys(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory(dir=ROOT)
        self.keys = os.path.join(self.dir.name, "atproto.env")

    def tearDown(self):
        self.dir.cleanup()

    def write(self, body, mode=0o600):
        with open(self.keys, "w", encoding="utf-8") as handle:
            handle.write(body)
        os.chmod(self.keys, mode)

    def test_a_missing_file_is_no_error(self):
        self.assertEqual(atproto.read_env(os.path.join(self.dir.name, "nope.env")), {})

    def test_shapes_parsed(self):
        self.write("# comment\nBSKY_HANDLE=duskyelf.com\n\nexport BSKY_APP_PASSWORD='x y'\n")
        values = atproto.read_env(self.keys)
        self.assertEqual(values["BSKY_HANDLE"], "duskyelf.com")
        self.assertEqual(values["BSKY_APP_PASSWORD"], "x y")
        self.assertNotIn("# comment", values)

    def test_unreadable_file_names_the_path_only(self):
        os.mkdir(self.keys)
        with self.assertRaises(atproto.SettingsError) as caught:
            atproto.read_env(self.keys)
        self.assertIn("atproto.env", str(caught.exception))
        self.assertNotIn("\n", str(caught.exception))

    def test_an_unreadable_file_warns_and_the_pass_still_runs(self):
        os.mkdir(self.keys)
        fake = base_fake()
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            result = cli(
                ["refresh"],
                fake=fake,
                index=os.path.join(tmp, "atproto-index.md"),
                keys=self.keys,
            )
            self.assertEqual(result.code, 0, result.err)
            self.assertIn("atproto.env", result.err)
            self.assertRegex(result.out.strip(), r"^3 follows, 0 feed errors, wrote .*")
            self.assertIn(
                "duskyelf.com", {params.get("actor") for _, params in fake.calls}
            )

    def test_handle_comes_from_the_file_and_the_secret_does_not_leak(self):
        self.write("BSKY_HANDLE=other.test\nBSKY_APP_PASSWORD=supersecret-value\n")
        fake = base_fake()
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            path = os.path.join(tmp, "atproto-index.md")
            result = cli(
                ["refresh"],
                fake=fake,
                index=path,
                keys=self.keys,
            )
            self.assertEqual(result.code, 0, result.err)
            with open(path, encoding="utf-8") as handle:
                text = handle.read()
            self.assertNotIn("supersecret-value", text)
            self.assertNotIn("supersecret-value", result.out)
            self.assertNotIn("BSKY_", text)
            self.assertNotIn(self.keys, text)
            actors = {params.get("actor") for _, params in fake.calls}
            self.assertIn("other.test", actors)
            self.assertRegex(result.out.strip(), r"^3 follows, 0 feed errors, wrote .*atproto-index\.md$")

    def test_env_var_moves_the_keys_path(self):
        self.write("BSKY_HANDLE=third.test\n")
        fake = base_fake()
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            result = cli(
                ["refresh"],
                fake=fake,
                index=os.path.join(tmp, "atproto-index.md"),
                keys=os.path.join(tmp, "missing.env"),
                environ={"ATPROTO_KEYS": self.keys},
            )
            self.assertEqual(result.code, 0, result.err)
            self.assertIn("third.test", {params.get("actor") for _, params in fake.calls})


class Write(unittest.TestCase):
    def test_write_replaces_whole_and_leaves_nothing_behind(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            path = os.path.join(tmp, "notes", "atproto-index.md")
            atproto.write_index("first\n", path)
            atproto.write_index("second\n", path)
            with open(path, encoding="utf-8") as handle:
                self.assertEqual(handle.read(), "second\n")
            self.assertEqual(
                sorted(os.listdir(os.path.dirname(path))), ["atproto-index.md"]
            )
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o644)

    def test_a_failed_replace_keeps_the_old_file_and_no_temp(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            path = os.path.join(tmp, "atproto-index.md")
            atproto.write_index("yesterday\n", path)
            saved = atproto.os.replace

            def refuse(*args, **kwargs):
                raise PermissionError("read-only")

            atproto.os.replace = refuse
            try:
                with self.assertRaises(OSError):
                    atproto.write_index("today\n", path)
            finally:
                atproto.os.replace = saved
            with open(path, encoding="utf-8") as handle:
                self.assertEqual(handle.read(), "yesterday\n")
            self.assertEqual(sorted(os.listdir(tmp)), ["atproto-index.md"])

    def test_the_label_is_relative_to_the_project(self):
        self.assertEqual(
            atproto.label(atproto.INDEX_PATH), "notes/state/atproto-index.md"
        )


class Cli(unittest.TestCase):
    def test_help_lists_refresh_and_exits_zero(self):
        result = subprocess.run(
            [sys.executable, os.path.join(TOOLING, "atproto.py"), "--help"],
            capture_output=True,
            text=True,
            cwd=ROOT,
        )
        self.assertEqual(result.returncode, 0)
        self.assertIn("refresh", result.stdout)

    def test_refresh_prints_the_summary_line(self):
        fake = base_fake()
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            path = os.path.join(tmp, "atproto-index.md")
            result = cli(["refresh"], fake=fake, index=path, keys=os.path.join(tmp, "nope.env"))
            self.assertEqual(result.code, 0, result.err)
            self.assertRegex(
                result.out.strip(),
                r"^3 follows, 0 feed errors, wrote .*atproto-index\.md$",
            )

    def test_unknown_command_fails_with_usage(self):
        result = subprocess.run(
            [sys.executable, os.path.join(TOOLING, "atproto.py"), "likes"],
            capture_output=True,
            text=True,
            cwd=ROOT,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("refresh", result.stderr)


class Result:
    def __init__(self, code, out, err):
        self.code, self.out, self.err = code, out, err


def cli(argv, fake=None, index=None, keys=None, environ=None):
    """main(), with the index path, the keys path and the network stubbed out."""
    saved = (atproto.xrpc, atproto.INDEX_PATH, atproto.KEYS_PATH, os.environ.get("ATPROTO_KEYS"))
    atproto.xrpc = fake or base_fake()
    atproto.INDEX_PATH = index or saved[1]
    atproto.KEYS_PATH = keys or saved[2]
    os.environ.pop("ATPROTO_KEYS", None)
    for name, value in (environ or {}).items():
        os.environ[name] = value
    out, err = io.StringIO(), io.StringIO()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = atproto.main(argv)
    finally:
        atproto.xrpc, atproto.INDEX_PATH, atproto.KEYS_PATH = saved[:3]
        if saved[3] is None:
            os.environ.pop("ATPROTO_KEYS", None)
        else:
            os.environ["ATPROTO_KEYS"] = saved[3]
    return Result(code, out.getvalue(), err.getvalue())


class Transport(unittest.TestCase):
    """xrpc against a stub urlopen, the only part the fakes never exercise."""

    def setUp(self):
        self.saved = urllib.request.urlopen
        self.seen = []

    def tearDown(self):
        urllib.request.urlopen = self.saved

    def answer(self, body):
        seen = self.seen

        def urlopen(request, timeout=None):
            seen.append((request, timeout))
            payload = body if isinstance(body, bytes) else json.dumps(body).encode()

            class Reply:
                def __enter__(self):
                    return self

                def __exit__(self, *exc):
                    return False

                def read(self):
                    return payload

            return Reply()

        urllib.request.urlopen = urlopen

    def test_a_request_names_the_account_and_the_tool(self):
        self.answer({"follows": []})
        atproto.xrpc("app.bsky.graph.getFollows", {"actor": "duskyelf.com", "limit": 100})
        request, timeout = self.seen[0]
        self.assertEqual(
            request.full_url,
            "https://public.api.bsky.app/xrpc/app.bsky.graph.getFollows"
            "?actor=duskyelf.com&limit=100",
        )
        self.assertEqual(request.get_header("User-agent"), atproto.USER_AGENT)
        self.assertIn("atproto-index", atproto.USER_AGENT)
        self.assertEqual(timeout, atproto.TIMEOUT)

    def test_an_http_error_carries_the_endpoint_message(self):
        self.answer({"message": "could not find actor", "error": "InvalidRequest"})
        saved = urllib.request.urlopen

        def refuse(request, timeout=None):
            raise urllib.error.HTTPError(
                request.full_url,
                400,
                "Bad Request",
                {},
                io.BytesIO(json.dumps({"message": "could not find actor"}).encode()),
            )

        urllib.request.urlopen = refuse
        try:
            with self.assertRaises(atproto.XrpcError) as caught:
                atproto.xrpc("app.bsky.actor.getProfile", {"actor": "nobody.test"})
        finally:
            urllib.request.urlopen = saved
        self.assertEqual(
            str(caught.exception),
            "HTTP 400 app.bsky.actor.getProfile: could not find actor",
        )

    def test_a_refused_connection_and_a_timeout_have_their_own_words(self):
        def refused(request, timeout=None):
            raise urllib.error.URLError(OSError("connection refused"))

        urllib.request.urlopen = refused
        with self.assertRaises(atproto.XrpcError) as caught:
            atproto.xrpc("app.bsky.actor.getProfile", {"actor": "duskyelf.com"})
        self.assertEqual(str(caught.exception), "connection refused app.bsky.actor.getProfile")

        def slow(request, timeout=None):
            raise TimeoutError("timed out")

        urllib.request.urlopen = slow
        with self.assertRaises(atproto.XrpcError) as caught:
            atproto.xrpc("app.bsky.actor.getProfile", {"actor": "duskyelf.com"})
        self.assertEqual(str(caught.exception), "timed out app.bsky.actor.getProfile")

    def test_an_error_body_that_cannot_be_read_is_no_detail(self):
        saved = urllib.request.urlopen

        class Unreadable(io.BytesIO):
            def read(self, *args):
                raise OSError("gone")

        def refuse(request, timeout=None):
            raise urllib.error.HTTPError(request.full_url, 500, "Server Error", {}, Unreadable())

        urllib.request.urlopen = refuse
        try:
            with self.assertRaises(atproto.XrpcError) as caught:
                atproto.xrpc("app.bsky.actor.getProfile", {"actor": "duskyelf.com"})
        finally:
            urllib.request.urlopen = saved
        self.assertEqual(str(caught.exception), "HTTP 500 app.bsky.actor.getProfile: -")

    def test_a_body_that_is_not_json_is_not_a_diagnosis(self):
        self.answer(b"<>")
        with self.assertRaises(atproto.XrpcError) as caught:
            atproto.xrpc("app.bsky.actor.getProfile", {"actor": "duskyelf.com"})
        self.assertEqual(str(caught.exception), "not json app.bsky.actor.getProfile")


class Timestamps(unittest.TestCase):
    def test_day_of_takes_the_calendar_date_or_a_dash(self):
        self.assertEqual(atproto.day_of("2026-12-08T10:00:00.000Z"), "2026-12-08")
        self.assertEqual(atproto.day_of("2026-12-08T20:00:00.000Z"), "2026-12-09")
        self.assertEqual(atproto.day_of(""), "-")
        self.assertEqual(atproto.day_of(None), "-")
        self.assertEqual(atproto.day_of("yesterday"), "-")
        self.assertEqual(atproto.day_of("2026/12/08T10:00:00Z"), "-")

    def test_moment_of_is_aware_and_none_when_unreadable(self):
        self.assertEqual(atproto.moment_of("2026-12-08T10:00:00Z"), datetime(2026, 12, 8, 10, tzinfo=atproto.timezone.utc))
        self.assertIsNotNone(atproto.moment_of("2026-12-08T10:00:00").tzinfo)
        self.assertIsNone(atproto.moment_of(""))
        self.assertIsNone(atproto.moment_of("not a time"))

    def test_a_post_with_an_unreadable_date_sorts_last_and_leaves_moving(self):
        fake = base_fake()
        fake.feeds["bea.test"] = [post("bea.test", "no date", "not a time", "b0")]
        text, _, _ = atproto.build_index("duskyelf.com", fetch=fake, now=NOW)
        follows = text.split("## follows", 1)[1].split("## moving", 1)[0]
        row = [line for line in follows.splitlines() if line.startswith("bea.test |")][0]
        self.assertEqual(row.split(" | ")[3:], ["1", "-"])
        self.assertNotIn("no date", text.split("## moving", 1)[1])


def setUpModule():
    """No test in this file may open a socket."""
    global SOCKET
    SOCKET = socket.socket

    def refuse(*args, **kwargs):
        raise AssertionError("a test tried to open a socket")

    socket.socket = refuse


def tearDownModule():
    socket.socket = SOCKET


if __name__ == "__main__":
    unittest.main(verbosity=2)
