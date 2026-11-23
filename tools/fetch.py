#!/usr/bin/env python3
"""Read one page and print its text.

    fetch URL                          the article as markdown, no browser
    fetch URL --crawl4ai               render the page in Chromium first
    fetch URL --json                   the object below
    fetch URL --images                 also save a screenshot and page images
    fetch URL --query "what changed"   keep only the part that answers it
    fetch URL --out DIR                write the artifacts to DIR

The default reads the response with urllib and gives the HTML to trafilatura,
which starts no browser. About two of the three seconds it takes go to importing
trafilatura; the request and the extraction are the rest. A JSON API answer or a
plain text file comes back as its own text instead of through the extractor; a
PDF or an image is refused, because it is not text. `--crawl4ai` renders the
page in Chromium instead, which takes about ten seconds, for a page whose body
is built by JavaScript, whose content is gated behind a real client, or that has
to be seen. A page trafilatura reads as empty fails with a message that names
`--crawl4ai`, and a result that looks like a shell carries a `note` pointing at
it, on stderr and in the object. `--images` needs `--crawl4ai`, because only the
browser takes a screenshot.

The JSON object keeps the shape the HTTP fetch API answered with, plus
`extractor` and `note`, so callers written against that keep working:

    {url, status, text, text_file, images, screenshot, fetched_at,
     filter, llm, llm_error, extractor, note}

`extractor` names what produced the text: `trafilatura`, `crawl4ai`, or `raw`
for a non-HTML body passed through. `note` is null unless the run has something
to say about a result it still answered.

`status` is the page's final HTTP status. Paths are absolute. Without `--images`
the screenshot and image list stay empty. Runs land under
`~/.pi/agent/.tmp/fetch/runs/<stamp>-<rand>/` and are pruned at 24 hours and
256 MB, newest first. Crawl4AI's cache and browser-path file go in a temporary
directory that is removed when the run ends. With `--json`, a failure prints
`{"error": ...}` on stdout and exits 1; a bad URL exits 2.

A `query` is answered by OpenCode Go when `~/.pi/user/fetch/keys.env` has an
OPENAI_API_KEY and `~/.pi/user/fetch/models` names at least one model. Both are
read per run, so the model list is not baked into the build. With no key, or no
model that answers, the query falls back to keeping the paragraphs that mention
its words. Point the two files elsewhere with FETCH_KEYS and FETCH_MODELS.

The plain path checks the page URL before the request, every redirect hop, and
the peer of the response whose body it reads. Crawl4AI needs more than that,
because Chromium reaches addresses the check never sees. It runs as a library
here: no server, no stored profile. Every HTTP(S) request the browser routes is
checked against the same public-address rule, navigation redirects are followed
one hop at a time and WebSockets to a non-public host are refused. The guard's
docstring names what it cannot see, including the gap between this process's DNS
answer and Chromium's connect. The browser is the Nix one named by
PLAYWRIGHT_BROWSERS_PATH in the wrapper, with Chromium's sandbox on.
"""

import argparse
import asyncio
import base64
import functools
import html
import http.client
import ipaddress
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import time
import uuid
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

RUNS = os.path.expanduser(os.environ.get("FETCH_RUNS") or "~/.pi/agent/.tmp/fetch")
KEYS_FILE = os.path.expanduser(os.environ.get("FETCH_KEYS") or "~/.pi/user/fetch/keys.env")
MODELS_FILE = os.path.expanduser(os.environ.get("FETCH_MODELS") or "~/.pi/user/fetch/models")
LLM_BASE_URL = (
    os.environ.get("FETCH_LLM_BASE_URL") or "https://opencode.ai/inference/go/openai/v1"
).rstrip("/")

MAX_IMAGES = 8
MAX_IMAGE_ATTEMPTS = 12
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_LLM_CHARS = 60_000
KEEP_RUNS_SECONDS = 24 * 3600
RUNS_MAX_BYTES = 256 * 1024 * 1024
PAGE_TIMEOUT_MS = 60_000
HTTP_TIMEOUT_SECONDS = 30
IMAGE_TIMEOUT_SECONDS = 10
LLM_BUDGET_SECONDS = 120
SESSION_ID = str(uuid.uuid4())
MAX_REDIRECTS = 20
MAX_DOCUMENT_BYTES = 32 * 1024 * 1024
REDIRECT_STATUSES = {301, 302, 303, 307, 308}
# Below this, and from a body large enough to hold a page, the answer is more
# likely a cookie wall or an empty shell than the page's text, so the run says
# out loud that the browser may do better. Text that names JavaScript itself is
# the same signal at any body size, because a shell can be a kilobyte.
SHORT_TEXT_CHARS = 200
SHORT_BODY_BYTES = 4_000
JS_ONLY = (
    "enable javascript",
    "javascript is required",
    "requires javascript",
    "javascript is disabled",
    "javascript must be enabled",
    "javascript is not enabled",
)
RETRY_HINT = "retry with --crawl4ai for a rendered page"
# These statuses answer the client rather than the page, so a browser can
# change them. A 404 does not, and sending a caller to a ten-second retry for a
# dead link wastes the run.
RETRY_STATUSES = {401, 403, 406, 429}
# Sites answer a client that looks like a script with a stub or a block more
# often than they answer a browser, and the plain path is the fast path.
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
)

IMAGE_EXTENSIONS = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/avif": ".avif",
}


class FetchFailed(Exception):
    pass


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def one_line(text, limit=300):
    """Collapse text to one line of at most `limit` characters.

    Every failure this tool raises is a single line, and some of them carry a
    server's reason phrase, a content type or a URL, none of which the caller
    controls.
    """
    return " ".join(str(text).split())[:limit]


def directory_size(path):
    total = 0
    for base, _, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(base, name))
            except OSError:
                pass
    return total


def prune_runs(keep=None):
    """Drop runs past a day, then the oldest until the rest fits in 256 MB.

    `keep` is the run just created; it survives even if it alone is larger than
    the cap, because its paths are about to be handed to the caller.
    """
    root = os.path.join(RUNS, "runs")
    cutoff = time.time() - KEEP_RUNS_SECONDS
    try:
        names = os.listdir(root)
    except OSError:
        return
    runs = []
    for name in names:
        path = os.path.join(root, name)
        try:
            runs.append((os.path.getmtime(path), path))
        except OSError:
            pass
    total = 0
    for mtime, path in sorted(runs, reverse=True):
        size = directory_size(path)
        if path == keep:
            total += size
        elif mtime < cutoff or total + size > RUNS_MAX_BYTES:
            shutil.rmtree(path, ignore_errors=True)
        else:
            total += size


def new_run(destination=None):
    if destination:
        path = os.path.abspath(os.path.expanduser(destination))
        os.makedirs(path, exist_ok=True)
        return path
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    path = os.path.join(RUNS, "runs", f"{stamp}-{os.urandom(3).hex()}")
    os.makedirs(path, mode=0o700, exist_ok=True)
    prune_runs(keep=path)
    return path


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


class _PublicRedirects(urllib.request.HTTPRedirectHandler):
    """Re-check every hop: a public host may answer 302 to loopback."""

    # urllib's own cap is 10; the browser path allows MAX_REDIRECTS, so both
    # paths stop at the same hop count.
    max_redirections = MAX_REDIRECTS

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not is_public(newurl):
            error = urllib.error.HTTPError(
                newurl, code, "redirect to a non-public address", headers, fp
            )
            # Marked, so a caller can tell this refusal from the target's own
            # 3xx without reading the message.
            error.non_public = True
            raise error
        return super().redirect_request(req, fp, code, msg, headers, newurl)


# No proxy: a proxy would resolve the target itself, so the public-address check
# and the peer check below would both see the proxy and let a private target
# through.
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _PublicRedirects())


def peer_is_public(response):
    try:
        address = response.fp.raw._sock.getpeername()[0]
        return ipaddress.ip_address(address.split("%", 1)[0]).is_global
    except (AttributeError, IndexError, OSError, ValueError):
        return False


def decode_image(data):
    """Screenshot bytes from raw base64 or a data: URI, or None."""
    if not isinstance(data, str) or not data:
        return None
    if data.startswith("data:"):
        _, comma, data = data.partition(",")
        if not comma:
            return None
    if len(data) > MAX_IMAGE_BYTES * 4 // 3 + 4:
        return None
    try:
        body = base64.b64decode(data, validate=True)
    except ValueError:
        return None
    return body if 0 < len(body) <= MAX_IMAGE_BYTES else None


def save_image(source, page_url, directory, index):
    if not source:
        return None
    if source.startswith("//"):
        source = "https:" + source
    elif not source.startswith(("http://", "https://", "data:")):
        source = urllib.parse.urljoin(page_url, source)
    try:
        if source.startswith("data:"):
            header, comma, payload = source.partition(",")
            if not comma or len(payload) > MAX_IMAGE_BYTES * 4 // 3 + 4:
                return None
            mime = header[5:].split(";", 1)[0]
            body = base64.b64decode(payload, validate=True)
        elif source.startswith(("http://", "https://")):
            if not is_public(source):
                return None
            request = urllib.request.Request(source, headers={"User-Agent": "fetch/1"})
            with OPENER.open(request, timeout=IMAGE_TIMEOUT_SECONDS) as response:
                if not peer_is_public(response):
                    return None
                mime = (response.headers.get("Content-Type") or "").split(";", 1)[0]
                body = response.read(MAX_IMAGE_BYTES + 1)
        else:
            return None
    except (OSError, ValueError, http.client.HTTPException):
        return None
    if not body or len(body) > MAX_IMAGE_BYTES:
        return None
    extension = IMAGE_EXTENSIONS.get(mime)
    if not extension:
        # SVG is a document that can carry script, not an image to hand a
        # caller as if it were safe to open.
        return None
    path = os.path.join(directory, "image-%02d%s" % (index, extension))
    try:
        with open(path, "wb") as handle:
            handle.write(body)
    except OSError:
        return None
    return path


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


def clean_download_error(exc):
    """One line for a failed plain GET, without urllib's wrapper around it."""
    text = str(exc)
    for prefix in ("<urlopen error ", "urlopen error "):
        if text.startswith(prefix):
            text = text[len(prefix) :].rstrip(">")
            break
    return text[:300] or "the page could not be loaded"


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


def encoded_url(url):
    """The URL as an ASCII request target.

    http.client refuses a non-ASCII target, and Chromium encodes one itself, so
    an unencoded link pasted from a chat or a Wikipedia title worked on the
    browser path and failed here. Percent signs are safe, so a URL that is
    already encoded is left alone.
    """
    parts = urllib.parse.urlsplit(url)
    netloc = parts.netloc
    if not netloc.isascii():
        host = parts.hostname or ""
        if not host.isascii():
            try:
                host = host.encode("idna").decode("ascii")
            except UnicodeError:
                raise FetchFailed("the page address is not encodable") from None
        if ":" in host:
            host = f"[{host}]"
        try:
            port = parts.port
        except ValueError:
            raise FetchFailed("the page address has an invalid port") from None
        userinfo = netloc.rpartition("@")[0]
        userinfo = urllib.parse.quote(userinfo, safe=":%")
        netloc = (userinfo + "@" if userinfo else "") + host
        if port:
            netloc += f":{port}"
    path = urllib.parse.quote(parts.path, safe="/%:@!$&'()*+,;=-~")
    query = urllib.parse.quote(parts.query, safe="/?:%:@!$&'()*+,;=-~")
    return urllib.parse.urlunsplit((parts.scheme, netloc, path, query, parts.fragment))


def download(url):
    """GET one document with no browser, following only public redirects.

    Returns (body, status, final_url, headers). Raises FetchFailed with one
    line. The URL is checked here too, so the rule holds for a caller that
    reaches this function without going through the CLI.
    """
    if not is_public(url):
        raise FetchFailed("the page is not at a public http or https address")
    request = urllib.request.Request(
        encoded_url(url),
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
    )
    try:
        with OPENER.open(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
            status = response.status
            final_url = response.geturl()
            if not peer_is_public(response):
                raise FetchFailed("the connection did not reach a public address")
            body = response.read(MAX_DOCUMENT_BYTES + 1)
            headers = response.headers
    except FetchFailed:
        raise
    except urllib.error.HTTPError as exc:
        if getattr(exc, "non_public", False):
            raise FetchFailed(
                one_line(f"the page redirected to a non-public address: {exc.url}")
            ) from exc
        # urllib's redirect-loop message spans several lines, so the reason is
        # flattened and capped like every other error.
        reason = one_line(exc.reason)
        hint = f"; {RETRY_HINT}" if exc.code in RETRY_STATUSES or exc.code >= 500 else ""
        raise FetchFailed(f"HTTP {exc.code} {reason}{hint}") from exc
    except (OSError, http.client.HTTPException, ValueError) as exc:
        raise FetchFailed(clean_download_error(exc)) from exc
    if len(body) > MAX_DOCUMENT_BYTES:
        raise FetchFailed(f"the page is larger than {MAX_DOCUMENT_BYTES} bytes")
    if not is_public(final_url):
        raise FetchFailed("the page redirected to a non-public address")
    return body, status, final_url, headers


def trafilatura_text(body, url):
    """The article in `body` as markdown, or "".

    `body` is bytes: trafilatura reads the encoding from the response and the
    meta tags itself.
    """
    from trafilatura import extract

    text = extract(
        body,
        url=url,
        output_format="markdown",
        include_formatting=True,
        include_links=True,
    )
    return (text or "").strip()


def decode_text(body, charset):
    """Decode a body, never raising on a bad byte or an unknown charset."""
    try:
        return body.decode(charset or "utf-8", "replace")
    except LookupError:
        return body.decode("utf-8", "replace")


def is_textual(content_type):
    """Whether a body of this type is worth returning as it is."""
    return (
        content_type.startswith("text/")
        or content_type.endswith(("+json", "+xml"))
        or content_type in ("application/json", "application/xml")
    )


def body_text(body, headers, url):
    """(text, extractor) for a response body.

    HTML, and a response with no type at all, goes through trafilatura. A text
    or JSON body is returned as it is, because the extractor would throw it away
    and the browser path would only add a viewer's chrome. Anything else is
    refused: a PDF or an image is not a page to read.
    """
    # get_content_type() answers text/plain for a missing header, and most such
    # responses are pages, so the header is read as it came.
    content_type = (headers.get_content_type() if headers.get("Content-Type") else "").lower()
    if content_type and content_type not in ("text/html", "application/xhtml+xml"):
        if not is_textual(content_type):
            raise FetchFailed(one_line(f"the response is {content_type}, not text"))
        return decode_text(body, headers.get_content_charset()).strip(), "raw"
    return trafilatura_text(body, url), "trafilatura"


def thin_note(text, body):
    """A note when the extracted text looks like a shell rather than a page.

    Two signals: a body big enough to hold a page that yields a line of text,
    and text that asks for JavaScript at any body size. Either way the caller
    can retry with the browser, and a short page with neither stays quiet.
    """
    if len(text) >= SHORT_TEXT_CHARS:
        return None
    lowered = text.lower()
    if len(body) > SHORT_BODY_BYTES or any(marker in lowered for marker in JS_ONLY):
        return (
            f"trafilatura read {len(text)} characters from {len(body)} bytes; "
            f"{RETRY_HINT} if the page builds its text with JavaScript"
        )
    return None


def plain_document(url):
    """Read a page over HTTP and extract its article, no browser.

    A response with no text in it is what a page that builds itself with
    JavaScript looks like from here, so it fails with the browser hint rather
    than answering empty.
    """
    body, status, final_url, headers = download(url)
    text, extractor = body_text(body, headers, final_url)
    if not text:
        hint = f"; {RETRY_HINT}" if extractor == "trafilatura" else ""
        # The URL is capped, not the sentence, so a long path cannot eat the
        # hint that tells the caller what to do next.
        raise FetchFailed(f"no text at {one_line(final_url, 200)}{hint}")
    note = thin_note(text, body) if extractor == "trafilatura" else None
    return {
        "text": text,
        "status": status,
        "url": final_url,
        "media": {},
        "screenshot": None,
        "extractor": extractor,
        "note": note,
    }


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
        page_timeout=PAGE_TIMEOUT_MS,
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


def browser_document(url, want_images):
    """Render one page in Crawl4AI's Chromium and return its text and media.

    The imports and the cache directory live for this call only, and the
    browser it starts dies with the process.
    """
    cache = tempfile.mkdtemp(prefix="fetch-cache-")
    # Shared with the request guard: "final_url" and "final_status" describe the
    # document it settled on, "pending" holds the response for the keeper
    # navigation, "keeper" counts those hops and "route_error" is the reason a
    # guard-side abort happened.
    state = {}
    try:
        result = asyncio.run(crawl(url, want_images, cache, state))
    finally:
        shutil.rmtree(cache, ignore_errors=True)

    text = result_text(result)
    if not getattr(result, "success", False) and not text:
        raw = state.get("route_error") or getattr(result, "error_message", None)
        if os.environ.get("FETCH_DEBUG"):
            sys.stderr.write(f"fetch: raw error: {raw}\n")
        raise FetchFailed(clean_error(raw))

    final_url = state.get("final_url") or getattr(result, "redirected_url", None) or url
    if not is_public(final_url):
        raise FetchFailed("the page redirected to a non-public address")

    status = state.get("final_status")
    if status is None:
        status = getattr(result, "redirected_status_code", None)
    if status is None:
        status = getattr(result, "status_code", None)
    if status is None:
        status = 200 if getattr(result, "success", False) else 502

    return {
        "text": text,
        "status": status,
        "url": final_url,
        "media": getattr(result, "media", None) or {},
        "screenshot": getattr(result, "screenshot", None),
        "extractor": "crawl4ai",
        "note": None,
    }


def llm_config():
    """(models, key) for a query. Reads each file once."""
    key = ""
    try:
        if os.stat(KEYS_FILE).st_mode & 0o077:
            sys.stderr.write(f"fetch: {KEYS_FILE} is readable by other users\n")
        with open(KEYS_FILE, encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("OPENAI_API_KEY="):
                    key = line.split("=", 1)[1].strip()
    except OSError:
        return [], ""
    if not key:
        return [], ""
    models = []
    try:
        with open(MODELS_FILE, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if line and not line.startswith("#"):
                    models.append(line)
    except OSError:
        return [], key
    return models, key


def llm_filter(text, query, url, models, key):
    """Ask each model in turn to keep the part of `text` that answers `query`.

    One budget covers the whole phase, and a key the endpoint refuses ends it.
    Returns (text, model_or_None, error_or_None).
    """
    deadline = time.monotonic() + LLM_BUDGET_SECONDS
    error = None
    for model in models:
        remaining = deadline - time.monotonic()
        if remaining < 5:
            error = error or "no time left for another model"
            break
        name = model.split("/", 1)[1] if "/" in model else model
        payload = {
            "model": name,
            "messages": [
                {
                    "role": "system",
                    "content": (
                        "You extract the parts of a web page that answer the user's "
                        "question. Return only the extracted page content as markdown, "
                        "with no commentary. If nothing answers the question, return "
                        "an empty string."
                    ),
                },
                {
                    "role": "user",
                    "content": f"Question: {query}\n\nPage ({url}):\n\n{text[:MAX_LLM_CHARS]}",
                },
            ],
            "temperature": 0,
        }
        request = urllib.request.Request(
            LLM_BASE_URL + "/chat/completions",
            data=json.dumps(payload).encode(),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {key}",
                # OpenCode Go requires a session id on the Go inference endpoint,
                # and Cloudflare in front of it rejects Python's default agent.
                "x-opencode-session": SESSION_ID,
                "User-Agent": "fetch/1 (+pi agent)",
                "Accept": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=min(remaining, 120)) as response:
                answer = json.load(response)
        except urllib.error.HTTPError as exc:
            detail = exc.read(300).decode("utf-8", "replace")
            error = f"{model}: HTTP {exc.code} {detail}"
            if exc.code in (401, 403):
                break
            continue
        except (OSError, ValueError) as exc:
            error = f"{model}: {exc}"
            continue
        try:
            content = answer["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError):
            error = f"{model}: no answer in the response"
            continue
        if isinstance(content, list):
            content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
        if isinstance(content, str) and content.strip():
            return content, model, None
        error = f"{model}: empty answer"
    return None, None, error


def keyword_filter(text, query):
    """Keep the paragraphs that mention the query. No model, no network."""
    words = re.findall(r"[a-z0-9]{3,}", query.lower())
    if not words:
        return text, False
    kept = [
        block
        for block in re.split(r"\n\s*\n", text)
        if any(word in block.lower() for word in words)
    ]
    if not kept:
        return text, False
    return "\n\n".join(kept), True


def fetch(url, want_images, query, directory, crawl4ai=False):
    """One page to an answer dict. `want_images` needs `crawl4ai`."""
    if want_images and not crawl4ai:
        raise ValueError("images need the browser path")
    answer = {
        "url": url,
        "status": None,
        "text": "",
        "text_file": None,
        "images": [],
        "screenshot": None,
        "fetched_at": None,
        "filter": "none",
        "llm": None,
        "llm_error": None,
        "extractor": None,
        "note": None,
    }

    if crawl4ai:
        document = browser_document(url, want_images)
    else:
        document = plain_document(url)

    text = document["text"]
    final_url = document["url"]
    answer["status"] = document["status"]
    answer["extractor"] = document["extractor"]
    answer["fetched_at"] = now()
    answer["note"] = document["note"]
    if answer["note"]:
        sys.stderr.write(f"fetch: {answer['note']}\n")

    if query:
        models, key = llm_config()
        filtered = None
        if models:
            filtered, model, error = llm_filter(text, query, url, models, key)
            answer["llm_error"] = error
            if filtered is not None:
                answer["llm"] = model
        if filtered is not None:
            text = filtered
            answer["filter"] = "llm"
        else:
            text, matched = keyword_filter(text, query)
            answer["filter"] = "keyword" if matched else "none"

    answer["text"] = text
    if text:
        path = os.path.join(directory, "text.md")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(text)
        answer["text_file"] = path

    if want_images:
        try:
            media = document["media"]
            for index, item in enumerate((media.get("images") or [])[:MAX_IMAGE_ATTEMPTS]):
                if len(answer["images"]) >= MAX_IMAGES:
                    break
                source = item.get("src") if isinstance(item, dict) else None
                path = save_image(source, final_url, directory, index + 1)
                if path:
                    answer["images"].append(path)
            body = decode_image(document["screenshot"])
            if body:
                path = os.path.join(directory, "screenshot.png")
                with open(path, "wb") as handle:
                    handle.write(body)
                answer["screenshot"] = path
        except OSError as exc:
            sys.stderr.write(f"fetch: could not write images: {exc}\n")

    return answer


def main():
    parser = argparse.ArgumentParser(
        prog="fetch",
        description="Read one page and print its text.",
    )
    parser.add_argument("url")
    parser.add_argument("--json", action="store_true", help="print the fetch object")
    parser.add_argument(
        "--crawl4ai",
        action="store_true",
        help="render the page in Chromium instead of reading the HTML",
    )
    parser.add_argument("--images", action="store_true", help="save a screenshot and images")
    parser.add_argument("--query", help="keep only the part that answers this")
    parser.add_argument(
        "--out", help="write artifacts here instead of a run directory, reused as-is"
    )
    args = parser.parse_args()

    if args.images and not args.crawl4ai:
        parser.error("--images needs --crawl4ai, because only the browser takes a screenshot")

    url = args.url
    if not url.startswith(("http://", "https://")):
        parser.error("url must be an absolute http or https URL")
    if not is_public(url):
        parser.error(
            "url must be a public http or https address "
            "(it did not resolve, or resolved to a private one)"
        )

    def failed(message):
        if args.json:
            print(json.dumps({"error": message}))
        sys.stderr.write(f"fetch: {message}\n")
        return 1

    query = args.query.strip() if args.query and args.query.strip() else None
    directory = None
    try:
        directory = new_run(args.out)
        answer = fetch(url, args.images, query, directory, args.crawl4ai)
    except FetchFailed as exc:
        if directory and not args.out:
            shutil.rmtree(directory, ignore_errors=True)
        return failed(str(exc))
    except Exception as exc:  # a browser crash must answer, not traceback
        if directory and not args.out:
            shutil.rmtree(directory, ignore_errors=True)
        if os.environ.get("FETCH_DEBUG"):
            sys.stderr.write(f"fetch: raw error: {type(exc).__name__}: {exc}\n")
        return failed(clean_error(f"{type(exc).__name__}: {exc}"))

    if answer["llm_error"]:
        sys.stderr.write(f"fetch: {answer['llm_error']}\n")

    if args.json:
        print(json.dumps(answer, indent=1))
        return 0

    if answer["text"]:
        print(answer["text"])
    if args.images:
        if answer["screenshot"]:
            sys.stderr.write(f"screenshot: {answer['screenshot']}\n")
        for path in answer["images"]:
            sys.stderr.write(f"image: {path}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
