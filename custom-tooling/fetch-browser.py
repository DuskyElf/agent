#!/usr/bin/env python3
"""Render one page in Crawl4AI's Chromium, with the request guard.

    python3 fetch-browser.py URL [1]

`1` asks for the screenshot and the images. Prints one JSON object on stdout:

    {success, text, route_error, error_message, final_url, final_status,
     redirected_url, redirected_status_code, status_code, media, screenshot,
     fatal}

The service owns everything a caller can see: the flags, the refusals, the note,
`--query`, the images it saves and the exit status. This file is the wrap, and
it carries the guard because Playwright's route hooks only exist in Python:
Crawl4AI is a library here, no server and no stored profile, and the browser
dies with this process.

Nothing else in the tree reads this file; `custom-tooling/src/tools-fetch.ts`
spawns it, lazily, once per `--crawl4ai` run. The tests replace it with
`stub-fetch-crawl4ai.py` plus a fake `crawl4ai` package on `PYTHONPATH`, so the
guard below runs against scripted requests and the service's accounting is
measured without a browser.
"""

import asyncio
import functools
import html
import ipaddress
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import urllib.parse
from urllib.error import HTTPError

MAX_REDIRECTS = 20
MAX_DOCUMENT_BYTES = 32 * 1024 * 1024
REDIRECT_STATUSES = {301, 302, 303, 307, 308}

# One run is one process, so a host's answer cannot usefully change under it.
# Caching also keeps a page with a hundred subresources from paying a hundred
# blocking resolver calls.
_HOSTS = {}


def is_public(source):
    """Whether a URL may be loaded.

    Every address the name resolves to has to be global: a name that answers
    with both a CDN and 127.0.0.1 is a rebinding trick. A name that does not
    resolve is refused here, not left to the request. A name can still answer
    differently for Chromium than for this check; the gap is named in
    `_guard_context`.
    """
    try:
        parsed = urllib.parse.urlparse(source)
        if parsed.scheme not in ("http", "https", "ws", "wss"):
            return False
        host = parsed.hostname
        if not host:
            return False
        if host in _HOSTS:
            return _HOSTS[host]
        addresses = {info[4][0] for info in socket.getaddrinfo(host, None)}
    except (OSError, ValueError):
        # Fail closed: a name that cannot be checked is not allowed to load.
        return False
    _HOSTS[host] = bool(addresses) and all(
        ipaddress.ip_address(address.split("%", 1)[0]).is_global for address in addresses
    )
    return _HOSTS[host]


def _well_formed(url):
    """Reject authorities the two URL parsers disagree about.

    Python reads `http://127.0.0.1\\@example.com/` as host example.com; Chromium
    reads the backslash as a slash and visits 127.0.0.1. A backslash or a control
    character in the URL is invalid, so refuse it before either parser runs.
    """
    if any(ch == "\\" or ord(ch) < 0x20 or ch == " " for ch in url):
        return False
    try:
        urllib.parse.urlsplit(url).port
    except ValueError:
        return False
    return True


def _url_key(url):
    """The parts of a URL that make two requests the same document.

    Chromium may add or drop a fragment, an explicit default port or a trailing
    slash on the way back, so the keeper's pending response is matched on this
    key rather than the raw string.
    """
    parts = urllib.parse.urlsplit(url)
    port = parts.port
    if (parts.scheme.lower(), port) in (("http", 80), ("https", 443)):
        port = None
    return (parts.scheme.lower(), (parts.hostname or "").lower(), port, parts.path or "/", parts.query)


async def _hop_headers(request, context, target):
    """Headers for one redirect hop, with the jar's cookies for that URL.

    Reusing the original request's headers would resend its Host and its empty
    Cookie, so a hop that sets a session cookie would lose it on the next hop.
    """
    headers = await request.all_headers()
    for name in ("host", "cookie", "content-length"):
        headers.pop(name, None)
    cookies = await context.cookies(target)
    if cookies:
        headers["cookie"] = "; ".join(f"{cookie['name']}={cookie['value']}" for cookie in cookies)
    return headers


def _keeper_html(url):
    """A page that navigates to the validated URL, in HTML and in JS.

    The URL comes from a redirect header, so it is escaped for both contexts:
    HTML entities in the meta attribute, and `<`/`>`/`&` as JS escapes so a
    `</script>` in the Location cannot break out.
    """
    meta = html.escape(url, quote=True)
    script = (
        json.dumps(url)
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
    )
    return (
        '<!doctype html><meta http-equiv="refresh" content="0;url='
        + meta
        + '"><script>location.replace('
        + script
        + ")</script>"
    )


async def _guard_context(page, context=None, config=None, state=None):
    """Refuse every browser request to a non-public address.

    Chromium follows navigation redirects inside its network stack, where a
    Playwright route never sees the hop, and a 302 handed back to the browser
    would be a second, unrouted request. A document is therefore fetched here
    hop by hop, every Location is checked, and the final body is kept in
    `state["pending"]`. The browser gets a small keeper document that navigates
    to the validated URL, and that routed request is answered from the kept
    body. The page then has the final URL, so relative links, the origin and
    the image base are right, and the final page is not fetched twice.

    What this cannot see: redirect hops for subresources (images, scripts,
    CSS), WebRTC and WebTransport, `<link rel=preconnect>` (a connection with
    no request), and the gap between this process's DNS answer and Chromium's
    connect, which a rebinding name can use. Service-worker registration is
    rejected as defence in depth, and its requests are routed as well.
    Non-GET document navigations are refused, because reading a page only needs
    the initial GET.
    """

    state = state if state is not None else {}

    async def guard(route, request):
        url = request.url
        is_main = page is not None and request.frame == page.main_frame
        if not url.startswith(("http://", "https://")):
            if url.startswith(("data:", "blob:", "about:")):
                await route.continue_()
            else:
                await route.abort()
            return
        if not _well_formed(url) or not await asyncio.to_thread(is_public, url):
            await route.abort()
            return
        if request.resource_type == "document" and request.method != "GET":
            await route.abort()
            return
        if request.resource_type == "document" and is_main and state.get("pending"):
            try:
                key = _url_key(url)
            except ValueError:
                key = None
            if key == state["pending"][0]:
                _, response = state.pop("pending")
                await route.fulfill(response=response)
                return
        if request.resource_type != "document":
            await route.continue_()
            return
        current = url
        try:
            response = await route.fetch(max_redirects=0)
            hops = 0
            while response.status in REDIRECT_STATUSES:
                location = response.headers.get("location")
                if not location:
                    state["route_error"] = f"redirect without a location from {current}"
                    await route.abort()
                    return
                if hops >= MAX_REDIRECTS:
                    state["route_error"] = f"more than {MAX_REDIRECTS} redirects from {url}"
                    await route.abort()
                    return
                target = urllib.parse.urljoin(current, location).replace(" ", "%20")
                if not _well_formed(target):
                    state["route_error"] = f"malformed redirect from {current}: {location[:100]}"
                    await route.abort()
                    return
                if not await asyncio.to_thread(is_public, target):
                    state["route_error"] = f"redirect to a non-public address: {target}"
                    await route.abort()
                    return
                headers = await _hop_headers(request, context, target)
                current, hops = target, hops + 1
                response = await route.fetch(url=target, headers=headers, max_redirects=0)
            length = response.headers.get("content-length")
            if length and length.isdigit() and int(length) > MAX_DOCUMENT_BYTES:
                state["route_error"] = f"document larger than {MAX_DOCUMENT_BYTES} bytes"
                await route.abort()
                return
            if not is_main:
                # A subframe gets its final body but must not overwrite the
                # page's URL, status or image base, and cannot consume the
                # keeper response.
                await route.fulfill(response=response)
                return
            state["final_url"] = current
            state["final_status"] = response.status
            if current != url:
                if state.get("keeper", 0) >= MAX_REDIRECTS:
                    state["route_error"] = f"redirect chain did not settle at {current}"
                    await route.abort()
                    return
                state["keeper"] = state.get("keeper", 0) + 1
                state["pending"] = (_url_key(current), response)
                await route.fulfill(
                    status=200,
                    content_type="text/html; charset=utf-8",
                    body=_keeper_html(current),
                )
            else:
                await route.fulfill(response=response)
        except Exception as exc:
            state["route_error"] = f"{type(exc).__name__}: {exc}"
            await route.abort()

    async def guard_socket(ws):
        if _well_formed(ws.url) and await asyncio.to_thread(is_public, ws.url):
            await ws.connect_to_server()
        else:
            await ws.close(code=1008, reason="non-public address")

    if context is not None:
        # A service worker's requests are not routed, so a page must not install
        # one. This runs before any page script in the context.
        await context.add_init_script(
            "if (navigator.serviceWorker) {"
            " navigator.serviceWorker.register = () =>"
            " Promise.reject(new Error('service workers are disabled')); }"
        )
        await context.route("**/*", guard)
        await context.route_web_socket("**/*", guard_socket)


def result_text(result):
    markdown = getattr(result, "markdown", None)
    # fit_markdown is the filtered body; 0.9.6 wraps raw_markdown in a str
    # subclass, so check the attributes before the string itself.
    for name in ("fit_markdown", "raw_markdown"):
        value = markdown.get(name) if isinstance(markdown, dict) else getattr(markdown, name, None)
        if value:
            return value
    if isinstance(markdown, str):
        return markdown
    return ""


def clean_error(message):
    """One useful line of Crawl4AI's failure text, without its store paths."""
    if not message:
        return "the page could not be loaded"
    lines = [line.strip() for line in str(message).splitlines() if line.strip()]
    for line in lines:
        if "net::ERR_" in line:
            return re.sub(r"^Page\.goto:\s*", "", line.split(" at ")[0])[:300]
    for line in lines:
        if line.startswith(("Error:", "RuntimeError:", "TimeoutError:")):
            return line[:300]
    text = lines[0] if lines else "the browser could not load the page"
    if "):" in text:
        text = text.split("):", 1)[1].strip() or text
    return text[:300]


async def crawl(url, want_images, cache, state):
    """One page through Crawl4AI. The browser dies with this process.

    The imports are here, not at module level, because Crawl4AI creates its
    cache directory while being imported and reads CRAWL4_AI_BASE_DIRECTORY at
    the same time. `cache` is a temporary directory the caller removes.
    """
    os.environ["CRAWL4_AI_BASE_DIRECTORY"] = cache
    from crawl4ai import AsyncWebCrawler, BrowserConfig, CacheMode, CrawlerRunConfig
    from crawl4ai.async_crawler_strategy import AsyncPlaywrightCrawlerStrategy
    from crawl4ai.async_logger import AsyncLogger

    browser = BrowserConfig(
        headless=True,
        verbose=False,
        ignore_https_errors=False,
        extra_args=["--disable-dev-shm-usage", "--disable-gpu"],
    )
    # networkidle, not the default domcontentloaded: a page that fills itself
    # with an XHR is still empty when the DOM is ready. page_timeout caps a page
    # whose polling never settles.
    run = CrawlerRunConfig(
        cache_mode=CacheMode.BYPASS,
        wait_until="networkidle",
        page_timeout=60000,
        screenshot=want_images,
        screenshot_wait_for=2 if want_images else None,
        wait_for_images=want_images,
        verbose=False,
    )
    strategy = AsyncPlaywrightCrawlerStrategy(browser_config=browser)
    strategy.set_hook(
        "on_page_context_created", functools.partial(_guard_context, state=state)
    )
    # Crawl4AI's own logger announces the version on every run; this tool has
    # one thing to say and says it itself.
    silent = AsyncLogger(verbose=False)
    strategy.logger = silent
    async with AsyncWebCrawler(crawler_strategy=strategy, logger=silent) as crawler:
        return await crawler.arun(url=url, config=run)


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("fetch-browser.py needs a URL\n")
        return 2
    url = sys.argv[1]
    want_images = len(sys.argv) > 2 and sys.argv[2] == "1"
    cache = tempfile.mkdtemp(prefix="fetch-cache-")
    # Shared with the request guard: "final_url" and "final_status" describe the
    # document it settled on, "pending" holds the response for the keeper
    # navigation, "keeper" counts those hops and "route_error" is the reason a
    # guard-side abort happened.
    state = {}
    try:
        try:
            result = asyncio.run(crawl(url, want_images, cache, state))
        except Exception as exc:  # a browser crash must answer, not traceback
            payload = {"fatal": f"{type(exc).__name__}: {exc}"}
            sys.stdout.write(json.dumps(payload))
            return 0
        payload = {
            "success": bool(getattr(result, "success", False)),
            "text": result_text(result),
            "route_error": state.get("route_error"),
            "error_message": str(getattr(result, "error_message", None) or ""),
            "final_url": state.get("final_url"),
            "final_status": state.get("final_status"),
            "redirected_url": getattr(result, "redirected_url", None),
            "redirected_status_code": getattr(result, "redirected_status_code", None),
            "status_code": getattr(result, "status_code", None),
            "screenshot": getattr(result, "screenshot", None),
        }
        try:
            payload["media"] = getattr(result, "media", None) or {}
            json.dumps(payload)
        except (TypeError, ValueError):
            payload["media"] = {}
        sys.stdout.write(json.dumps(payload))
    finally:
        shutil.rmtree(cache, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
