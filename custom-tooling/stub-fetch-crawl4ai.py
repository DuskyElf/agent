#!/usr/bin/env python3
"""Fake crawl4ai for the fetch suite, dropped on PYTHONPATH as
`crawl4ai/__init__.py` (with two one-line shims for its submodules).

It is the browser: `AsyncWebCrawler.arun` calls the `on_page_context_created`
hook the way Crawl4AI does, replays the requests and redirects named by
`$FAKE_CRAWL_SCRIPT` through the routes the guard installed, and returns the
result that script names. Every call the guard makes is appended to
`$FAKE_CRAWL_LOG`, so the Python tool's guard and the service's guard can be
compared call for call without a Chromium.

Script shape:

    {"events": [{"route": {"url": ..., "resource_type": "document", "main": true},
                 "responses": [{"status": 200, "headers": {}}, ...]},
                {"ws": "ws://127.0.0.1:3773/"}],
     "result": {"success": true, "markdown": "# x", "status_code": 200}}
"""

import json
import os


def _log(entry):
    path = os.environ.get("FAKE_CRAWL_LOG")
    if not path:
        return
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, sort_keys=True) + "\n")


def _script():
    with open(os.environ["FAKE_CRAWL_SCRIPT"], encoding="utf-8") as handle:
        return json.load(handle)


class CacheMode:
    BYPASS = "bypass"


class AsyncLogger:
    def __init__(self, verbose=False):
        self.verbose = verbose


def _named(value):
    return type(value).__name__ if not isinstance(value, (str, int, float, bool, type(None))) else value


class BrowserConfig:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        _log({"call": "BrowserConfig", "kwargs": {name: _named(value) for name, value in kwargs.items()}})


class CrawlerRunConfig:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        _log({"call": "CrawlerRunConfig", "kwargs": {name: _named(value) for name, value in kwargs.items()}})


class AsyncPlaywrightCrawlerStrategy:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.hooks = {}
        self.logger = None
        _log({"call": "Strategy", "kwargs": {name: _named(value) for name, value in kwargs.items()}})

    def set_hook(self, name, hook):
        self.hooks[name] = hook


class _Response:
    def __init__(self, spec):
        self.status = spec.get("status", 200)
        self.headers = {name.lower(): value for name, value in (spec.get("headers") or {}).items()}
        self._body = (spec.get("body") or "").encode()

    async def body(self):
        return self._body


class _Route:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def abort(self):
        self.calls.append("abort")

    async def continue_(self):
        self.calls.append("continue")

    async def fulfill(self, **kwargs):
        call = {"fulfill": True, "status": kwargs.get("status"), "response": "response" in kwargs}
        if "body" in kwargs:
            call["body"] = kwargs["body"]
        self.calls.append(call)

    async def fetch(self, **kwargs):
        self.calls.append({"fetch": kwargs.get("url"), "headers": kwargs.get("headers")})
        if not self.responses:
            raise AssertionError("no fake response left")
        item = self.responses.pop(0)
        if isinstance(item, str):
            raise RuntimeError(item)
        return _Response(item)


class _Request:
    def __init__(self, spec, frame):
        self.url = spec["url"]
        self.resource_type = spec.get("resource_type", "document")
        self.method = spec.get("method", "GET")
        self.frame = frame

    async def all_headers(self):
        return {"host": "original.example", "cookie": "", "accept": "*/*"}


class _Page:
    def __init__(self):
        self.main_frame = object()


class _Context:
    def __init__(self):
        self.handlers = {}

    async def add_init_script(self, script):
        _log({"call": "add_init_script", "script": script})

    async def route(self, pattern, handler):
        self.handlers["http"] = handler

    async def route_web_socket(self, pattern, handler):
        self.handlers["ws"] = handler

    async def cookies(self, url):
        return [{"name": "sid", "value": "ok"}]


class _Socket:
    def __init__(self, url):
        self.url = url
        self.calls = []

    async def close(self, **kwargs):
        self.calls.append({"close": kwargs})

    async def connect_to_server(self):
        self.calls.append("connect")


class _Result:
    def __init__(self, spec):
        self.success = spec.get("success", True)
        self.markdown = spec.get("markdown", "")
        self.status_code = spec.get("status_code")
        self.redirected_status_code = spec.get("redirected_status_code")
        self.redirected_url = spec.get("redirected_url")
        self.media = spec.get("media") or {}
        self.screenshot = spec.get("screenshot")
        self.error_message = spec.get("error_message")


class AsyncWebCrawler:
    def __init__(self, **kwargs):
        self.strategy = kwargs.get("crawler_strategy")

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def arun(self, url=None, config=None):
        script = _script()
        page = _Page()
        context = _Context()
        hook = self.strategy.hooks.get("on_page_context_created")
        if hook is not None:
            await hook(page, context=context)
        for event in script.get("events", []):
            if "route" in event:
                spec = event["route"]
                route = _Route(event.get("responses", []))
                frame = page.main_frame if spec.get("main", True) else object()
                handler = context.handlers.get("http")
                if handler is not None:
                    await handler(route, _Request(spec, frame))
                _log({"route": spec["url"], "calls": route.calls})
            elif "ws" in event:
                socket = _Socket(event["ws"])
                handler = context.handlers.get("ws")
                if handler is not None:
                    await handler(socket)
                _log({"ws": event["ws"], "calls": socket.calls})
        return _Result(script.get("result", {}))
