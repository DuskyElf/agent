#!/usr/bin/env python3
"""Tests for fetch.py that need no browser and no outbound network.

    python3 test-fetch.py

Covers the address rule, the request guard (redirects, WebSockets), the keyword
and LLM filters, screenshot decoding, image refusal, run pruning, error shape
and exit codes. A rendered page is tested by running fetch against a real page.
"""

import asyncio
import base64
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from types import SimpleNamespace

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location("fetch_tool", os.path.join(HERE, "fetch.py"))
fetch = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fetch)


class AddressRule(unittest.TestCase):
    def test_refuses_private_and_loopback(self):
        for url in (
            "http://127.0.0.1/",
            "http://[::1]/",
            "http://10.1.2.3/",
            "http://192.168.1.1/",
            "http://169.254.169.254/latest/meta-data/",
            "http://localhost:8080/",
            "ws://127.0.0.1:3773/",
        ):
            self.assertFalse(fetch.is_public(url), url)

    def test_allows_public_literal(self):
        self.assertTrue(fetch.is_public("https://1.1.1.1/"))
        self.assertTrue(fetch.is_public("wss://1.1.1.1/"))

    def test_rejects_non_http(self):
        self.assertFalse(fetch.is_public("ftp://1.1.1.1/"))
        self.assertFalse(fetch.is_public("not a url"))

    def test_fails_closed_on_a_name_that_does_not_resolve(self):
        self.assertFalse(fetch.is_public("https://nothing.invalid/"))


class Filters(unittest.TestCase):
    def test_keyword_keeps_matching_paragraphs(self):
        text = "Intro paragraph.\n\nNixOS uses systemd.\n\nUnrelated tail."
        filtered, matched = fetch.keyword_filter(text, "systemd")
        self.assertTrue(matched)
        self.assertEqual(filtered, "NixOS uses systemd.")

    def test_keyword_falls_back_when_nothing_matches(self):
        text = "Intro.\n\nTail."
        self.assertEqual(fetch.keyword_filter(text, "zzz"), (text, False))

    def test_keyword_ignores_short_words(self):
        text = "a b c"
        self.assertEqual(fetch.keyword_filter(text, "a b"), (text, False))


class _Handler(BaseHTTPRequestHandler):
    status = 200
    content = "filtered text"
    seen = []

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}")
        type(self).seen.append(
            {
                "path": self.path,
                "auth": self.headers.get("Authorization"),
                "model": body.get("model"),
            }
        )
        if type(self).status != 200:
            self.send_response(type(self).status)
            self.end_headers()
            self.wfile.write(b'{"error":"refused"}')
            return
        data = json.dumps(
            {"choices": [{"message": {"content": type(self).content}}]}
        ).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class LlmFilter(unittest.TestCase):
    def setUp(self):
        _Handler.status = 200
        _Handler.content = "filtered text"
        _Handler.seen = []
        self.server = HTTPServer(("127.0.0.1", 0), _Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.saved = fetch.LLM_BASE_URL
        fetch.LLM_BASE_URL = f"http://127.0.0.1:{self.server.server_port}/v1"

    def tearDown(self):
        fetch.LLM_BASE_URL = self.saved
        self.server.shutdown()
        self.server.server_close()

    def test_answer_uses_stripped_model_name(self):
        text, model, error = fetch.llm_filter(
            "page body", "question", "https://example.com",
            ["opencode-go/fake-free"], "secret",
        )
        self.assertEqual((text, model, error), ("filtered text", "opencode-go/fake-free", None))
        self.assertEqual(_Handler.seen[0]["model"], "fake-free")
        self.assertEqual(_Handler.seen[0]["auth"], "Bearer secret")
        self.assertEqual(_Handler.seen[0]["path"], "/v1/chat/completions")

    def test_refused_key_stops_and_reports(self):
        _Handler.status = 401
        text, model, error = fetch.llm_filter(
            "page body", "question", "https://example.com",
            ["opencode-go/a", "opencode-go/b"], "secret",
        )
        self.assertIsNone(text)
        self.assertIsNone(model)
        self.assertIn("401", error)
        self.assertEqual(len(_Handler.seen), 1)

    def test_empty_answer_moves_to_next_model(self):
        _Handler.content = ""
        text, model, error = fetch.llm_filter(
            "page body", "question", "https://example.com",
            ["opencode-go/a", "opencode-go/b"], "secret",
        )
        self.assertIsNone(text)
        self.assertIn("empty answer", error)
        self.assertEqual(len(_Handler.seen), 2)


class Images(unittest.TestCase):
    def test_decodes_base64_and_data_uri(self):
        body = b"\x89PNG\r\n\x1a\n"
        encoded = base64.b64encode(body).decode()
        self.assertEqual(fetch.decode_image(encoded), body)
        self.assertEqual(fetch.decode_image("data:image/png;base64," + encoded), body)
        self.assertIsNone(fetch.decode_image("not base64!"))
        self.assertIsNone(fetch.decode_image(None))

    def test_refuses_svg_and_private_images(self):
        with tempfile.TemporaryDirectory() as directory:
            svg = "data:image/svg+xml;base64," + base64.b64encode(b"<svg/>").decode()
            self.assertIsNone(fetch.save_image(svg, "https://example.com", directory, 1))
            self.assertIsNone(
                fetch.save_image("http://127.0.0.1/a.png", "https://example.com", directory, 2)
            )
            self.assertEqual(os.listdir(directory), [])


class FakeRoute:
    def __init__(self, responses=None):
        self.responses = list(responses or [])
        self.calls = []
        self.fetches = []

    async def abort(self):
        self.calls.append("abort")

    async def continue_(self):
        self.calls.append("continue")

    async def fulfill(self, **kwargs):
        self.calls.append(("fulfill", kwargs.get("status"), bool(kwargs.get("response"))))

    async def fetch(self, **kwargs):
        self.fetches.append(kwargs)
        if not self.responses:
            raise AssertionError("no fake response left")
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class FakeResponse:
    def __init__(self, status, headers=None, body=b"body"):
        self.status = status
        self.headers = headers or {}
        self._body = body

    async def body(self):
        return self._body


class FakeRequest:
    def __init__(self, url, resource_type="image", method="GET", frame=None):
        self.url = url
        self.resource_type = resource_type
        self.method = method
        self.frame = frame if frame is not None else object()

    async def all_headers(self):
        return {"host": "original.example", "cookie": "", "accept": "*/*"}


class Guard(unittest.TestCase):
    def test_private_request_is_aborted_without_fetching(self):
        class Page:
            pass

        async def run():
            route = FakeRoute()
            await self._guard(FakeRequest("http://127.0.0.1/x.png"), route)
            return route

        route = asyncio.run(run())
        self.assertEqual(route.calls, ["abort"])
        self.assertEqual(route.fetches, [])

    async def _guard(self, request, route, state=None, page=None):
        # The handler is a closure inside _guard_context; re-enter it through a
        # fake context so the test exercises the real installed function.
        captured = {}

        class Context:
            async def add_init_script(self, script):
                captured["init"] = script

            async def route(self, pattern, handler):
                captured["http"] = handler

            async def route_web_socket(self, pattern, handler):
                captured["ws"] = handler

            async def cookies(self, url):
                return [{"name": "sid", "value": "ok"}]

        state = state if state is not None else {}
        site = page if page is not None else SimpleNamespace(main_frame=request.frame)
        await fetch._guard_context(site, context=Context(), state=state)
        await captured["http"](route, request)
        return state

    def test_public_image_continues(self):
        async def run():
            route = FakeRoute()
            await self._guard(FakeRequest("https://1.1.1.1/x.png"), route)
            return route

        route = asyncio.run(run())
        self.assertEqual(route.calls, ["continue"])
        self.assertEqual(route.fetches, [])

    def test_data_url_continues(self):
        async def run():
            route = FakeRoute()
            await self._guard(FakeRequest("data:image/png;base64,AA=="), route)
            return route

        route = asyncio.run(run())
        self.assertEqual(route.calls, ["continue"])

    def test_document_without_redirect_is_fulfilled(self):
        async def run():
            route = FakeRoute([FakeResponse(200, {})])
            await self._guard(FakeRequest("https://1.1.1.1/", "document"), route)
            return route

        route = asyncio.run(run())
        self.assertEqual(route.calls, [("fulfill", None, True)])
        self.assertEqual(len(route.fetches), 1)
        self.assertIsNone(route.fetches[0].get("url"))

    def test_redirect_to_private_is_aborted(self):
        async def run():
            route = FakeRoute(
                [FakeResponse(302, {"location": "http://127.0.0.1/health"})]
            )
            state = await self._guard(FakeRequest("https://1.1.1.1/start", "document"), route)
            return route, state

        route, state = asyncio.run(run())
        self.assertEqual(route.calls, ["abort"])
        self.assertEqual(len(route.fetches), 1)
        self.assertIn("non-public", state["route_error"])

    def test_redirect_to_public_uses_a_keeper_then_the_kept_body(self):
        async def run():
            route = FakeRoute(
                [
                    FakeResponse(302, {"location": "https://1.1.1.1/final"}),
                    FakeResponse(200, {}),
                ]
            )
            state = await self._guard(FakeRequest("https://1.1.1.1/start", "document"), route)
            return route, state

        route, state = asyncio.run(run())
        self.assertEqual(route.calls, [("fulfill", 200, False)])
        self.assertEqual(state["final_url"], "https://1.1.1.1/final")
        self.assertEqual(state["pending"][0], ("https", "1.1.1.1", None, "/final", ""))
        self.assertEqual(len(route.fetches), 2)
        self.assertEqual(route.fetches[1]["url"], "https://1.1.1.1/final")
        # The hop carries the jar's cookie and neither the original Host nor an
        # empty Cookie.
        self.assertEqual(route.fetches[1]["headers"]["cookie"], "sid=ok")
        self.assertNotIn("host", route.fetches[1]["headers"])

        async def follow():
            follow_route = FakeRoute()
            await self._guard(
                FakeRequest("https://1.1.1.1/final", "document"), follow_route, state
            )
            return follow_route

        follow_route = asyncio.run(follow())
        self.assertEqual(follow_route.calls, [("fulfill", None, True)])
        self.assertEqual(follow_route.fetches, [])
        self.assertNotIn("pending", state)

    def test_malformed_location_is_aborted(self):
        async def run():
            route = FakeRoute(
                [FakeResponse(302, {"location": "http://127.0.0.1\\@example.com/"})]
            )
            await self._guard(FakeRequest("https://1.1.1.1/start", "document"), route)
            return route

        route = asyncio.run(run())
        self.assertEqual(route.calls, ["abort"])
        self.assertEqual(len(route.fetches), 1)

    def test_non_get_document_is_aborted(self):
        async def run():
            route = FakeRoute()
            await self._guard(FakeRequest("https://1.1.1.1/form", "document", "POST"), route)
            return route

        route = asyncio.run(run())
        self.assertEqual(route.calls, ["abort"])
        self.assertEqual(route.fetches, [])

    def test_keeper_html_escapes_the_location(self):
        body = fetch._keeper_html('https://example.com/</script><script>alert(1)</script>')
        self.assertNotIn("</script><script>", body)
        self.assertIn("\\u003c/script", body)
        quoted = fetch._keeper_html('https://example.com/?a=1&b="onload=1')
        self.assertIn("&amp;", quoted)
        self.assertIn("\\u0026", quoted)

    def test_fragment_on_the_location_still_matches_the_pending_body(self):
        async def run():
            route = FakeRoute(
                [
                    FakeResponse(302, {"location": "https://1.1.1.1/final#sec"}),
                    FakeResponse(200),
                ]
            )
            state = await self._guard(FakeRequest("https://1.1.1.1/start", "document"), route)
            follow_route = FakeRoute()
            await self._guard(
                FakeRequest("https://1.1.1.1/final", "document"), follow_route, state
            )
            return follow_route

        follow_route = asyncio.run(run())
        self.assertEqual(follow_route.calls, [("fulfill", None, True)])
        self.assertEqual(follow_route.fetches, [])

    def test_route_fetch_failure_is_aborted(self):
        async def run():
            route = FakeRoute([ConnectionError("refused")])
            await self._guard(FakeRequest("https://1.1.1.1/", "document"), route)
            return route

        route = asyncio.run(run())
        self.assertEqual(route.calls, ["abort"])

    def test_url_key_collapses_the_forms_chromium_may_use(self):
        self.assertEqual(
            fetch._url_key("http://Example.COM:80#frag"),
            ("http", "example.com", None, "/", ""),
        )
        self.assertEqual(
            fetch._url_key("https://example.com:443/a?q=1"),
            ("https", "example.com", None, "/a", "q=1"),
        )
        self.assertNotEqual(
            fetch._url_key("https://example.com/A"), fetch._url_key("https://example.com/a")
        )

    def test_pending_body_is_not_consumed_by_an_image(self):
        pending = (("https", "1.1.1.1", None, "/final", ""), FakeResponse(200))

        async def run():
            state = {"pending": pending}
            route = FakeRoute()
            await self._guard(
                FakeRequest("https://1.1.1.1/final", "image"), route, state
            )
            return route, state

        route, state = asyncio.run(run())
        self.assertEqual(route.calls, ["continue"])
        self.assertIn("pending", state)

    def test_subframe_does_not_overwrite_the_page_status(self):
        main_frame = object()

        async def run():
            page = SimpleNamespace(main_frame=main_frame)
            state = {}
            main_request = FakeRequest("https://1.1.1.1/main", "document", frame=main_frame)
            await self._guard(main_request, FakeRoute([FakeResponse(200)]), state, page)
            frame_request = FakeRequest("https://1.1.1.1/frame", "document", frame=object())
            await self._guard(frame_request, FakeRoute([FakeResponse(404)]), state, page)
            return state

        state = asyncio.run(run())
        self.assertEqual(state["final_status"], 200)
        self.assertEqual(state["final_url"], "https://1.1.1.1/main")

    def test_websocket_to_private_is_closed(self):
        class Socket:
            url = "ws://127.0.0.1:3773/"

            def __init__(self):
                self.calls = []

            async def close(self, **kwargs):
                self.calls.append("close")

            async def connect_to_server(self):
                self.calls.append("connect")

        async def run():
            captured = {}

            class Context:
                async def add_init_script(self, script):
                    pass

                async def route(self, pattern, handler):
                    pass

                async def route_web_socket(self, pattern, handler):
                    captured["ws"] = handler

            await fetch._guard_context(None, context=Context())
            socket = Socket()
            await captured["ws"](socket)
            return socket

        socket = asyncio.run(run())
        self.assertEqual(socket.calls, ["close"])

    def test_websocket_to_public_connects(self):
        class Socket:
            url = "wss://1.1.1.1/socket"

            def __init__(self):
                self.calls = []

            async def close(self, **kwargs):
                self.calls.append("close")

            async def connect_to_server(self):
                self.calls.append("connect")

        async def run():
            captured = {}

            class Context:
                async def add_init_script(self, script):
                    pass

                async def route(self, pattern, handler):
                    pass

                async def route_web_socket(self, pattern, handler):
                    captured["ws"] = handler

            await fetch._guard_context(None, context=Context())
            socket = Socket()
            await captured["ws"](socket)
            return socket

        socket = asyncio.run(run())
        self.assertEqual(socket.calls, ["connect"])


class FetchObject(unittest.TestCase):
    class Result:
        success = True
        markdown = "# Hello\n\nBody."
        status_code = 200
        redirected_status_code = None
        redirected_url = None
        media = {}
        screenshot = None
        error_message = None

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = fetch.crawl

    def tearDown(self):
        fetch.crawl = self.saved
        self.tmp.cleanup()

    def fake_crawl(self, result):
        async def crawl(url, want_images, cache, state):
            return result

        fetch.crawl = crawl

    def test_writes_text_and_uses_final_status(self):
        result = self.Result()
        result.status_code = 301
        result.redirected_status_code = 200
        self.fake_crawl(result)
        answer = fetch.fetch("https://example.com", False, None, self.tmp.name)
        self.assertEqual(answer["status"], 200)
        self.assertTrue(os.path.exists(answer["text_file"]))
        self.assertEqual(answer["text"], "# Hello\n\nBody.")

    def test_redirect_to_private_fails(self):
        result = self.Result()
        result.redirected_url = "http://127.0.0.1/"
        self.fake_crawl(result)
        with self.assertRaises(fetch.FetchFailed):
            fetch.fetch("https://example.com", False, None, self.tmp.name)

    def test_text_survives_an_image_write_failure(self):
        result = self.Result()
        result.media = {"images": [{"src": "https://example.com/a.png"}]}
        self.fake_crawl(result)
        saved = fetch.save_image

        def broken(*args, **kwargs):
            raise OSError("disk full")

        fetch.save_image = broken
        try:
            answer = fetch.fetch("https://example.com", True, None, self.tmp.name)
        finally:
            fetch.save_image = saved
        self.assertTrue(os.path.exists(answer["text_file"]))
        self.assertEqual(answer["images"], [])

    def test_uses_the_guard_final_status(self):
        result = self.Result()

        async def crawl(url, want_images, cache, state):
            state["final_url"] = "https://example.com/final"
            state["final_status"] = 404
            return result

        fetch.crawl = crawl
        answer = fetch.fetch("https://example.com/start", False, None, self.tmp.name)
        self.assertEqual(answer["status"], 404)

    def test_error_text_is_one_line(self):
        message = "Unexpected error in _crawl_web at line 799:\nnet::ERR_NAME_NOT_RESOLVED"
        self.assertEqual(fetch.clean_error(message), "net::ERR_NAME_NOT_RESOLVED")
        self.assertEqual(len(fetch.clean_error("x" * 1000)), 300)


class Runs(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = (fetch.RUNS, fetch.RUNS_MAX_BYTES)
        fetch.RUNS = self.tmp.name

    def tearDown(self):
        fetch.RUNS, fetch.RUNS_MAX_BYTES = self.saved
        self.tmp.cleanup()

    def run_dir(self, name, age, size=10):
        path = os.path.join(self.tmp.name, "runs", name)
        os.makedirs(path)
        with open(os.path.join(path, "text.md"), "wb") as handle:
            handle.write(b"x" * size)
        mtime = time.time() - age
        os.utime(path, (mtime, mtime))
        return path

    def test_drops_runs_older_than_a_day(self):
        old = self.run_dir("old", 25 * 3600)
        new = self.run_dir("new", 0)
        fetch.prune_runs(keep=new)
        self.assertFalse(os.path.exists(old))
        self.assertTrue(os.path.exists(new))

    def test_single_old_run_is_dropped_when_nothing_is_kept(self):
        old = self.run_dir("old", 25 * 3600)
        fetch.prune_runs()
        self.assertFalse(os.path.exists(old))

    def test_keeps_the_run_just_created_even_over_the_cap(self):
        newest = self.run_dir("newest", 0, size=64)
        older = self.run_dir("older", 3600, size=64)
        fetch.RUNS_MAX_BYTES = 1
        fetch.prune_runs(keep=newest)
        self.assertTrue(os.path.exists(newest))
        self.assertFalse(os.path.exists(older))


class ExitCodes(unittest.TestCase):
    def test_bad_scheme_is_usage_error(self):
        result = subprocess.run(
            [sys.executable, os.path.join(HERE, "fetch.py"), "ftp://example.com/"],
            capture_output=True,
        )
        self.assertEqual(result.returncode, 2)

    def test_private_url_is_usage_error(self):
        result = subprocess.run(
            [sys.executable, os.path.join(HERE, "fetch.py"), "http://127.0.0.1/"],
            capture_output=True,
        )
        self.assertEqual(result.returncode, 2)

    def test_json_failure_prints_an_object_and_exits_1(self):
        saved_fetch, saved_argv = fetch.fetch, sys.argv
        saved_runs = fetch.RUNS

        def boom(*args, **kwargs):
            raise fetch.FetchFailed("boom")

        fetch.fetch = boom
        sys.argv = ["fetch", "https://1.1.1.1/", "--json"]
        fetch.RUNS = tempfile.mkdtemp()
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                code = fetch.main()
            self.assertEqual(code, 1)
            self.assertEqual(json.loads(out.getvalue()), {"error": "boom"})
            self.assertEqual(os.listdir(os.path.join(fetch.RUNS, "runs")), [])
        finally:
            import shutil

            shutil.rmtree(fetch.RUNS, ignore_errors=True)
            fetch.fetch, sys.argv, fetch.RUNS = saved_fetch, saved_argv, saved_runs


if __name__ == "__main__":
    unittest.main(verbosity=2)
