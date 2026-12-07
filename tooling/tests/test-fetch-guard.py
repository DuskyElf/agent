#!/usr/bin/env python3
"""Browser-level test for the request guard.

    python3 tooling/tests/test-fetch-guard.py

Needs the built wrapper (build); the test re-executes
itself under that environment's Python. Two local servers stand in for the web.
The first pretends to be public: /hop redirects to /final, and /final answers
200 once and a redirect to the private server afterwards. The guard must fetch
that final URL exactly once and answer the browser's keeper navigation from the
kept body, so the private server is never reached. /login sets a cookie that
/account requires, which checks that a hop carries the jar's cookies.
"""

import importlib.util
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)
WRAPPER = os.path.join(os.path.dirname(TOOLING), "bin", "fetch")
counts = {"hop": 0, "final": 0, "private": 0, "login": 0, "account": 0}
PUBLIC = ""
PRIVATE = ""


def wrapper_text():
    try:
        with open(WRAPPER, encoding="utf-8") as handle:
            return handle.read()
    except OSError:
        return ""


def wrapper_python():
    match = re.search(r"^exec (\S+python\S*) ", wrapper_text(), re.MULTILINE)
    return match.group(1) if match else None


def reexec_if_needed():
    match = re.search(r"PLAYWRIGHT_BROWSERS_PATH=(\S+)", wrapper_text())
    if match:
        os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", match.group(1).strip("'\""))
    os.environ.setdefault("CRAWL4AI_NO_CLOUD_NOTICE", "1")
    os.environ.setdefault("CRAWL4AI_CHROMIUM_SANDBOX", "true")
    try:
        import playwright  # noqa: F401
    except ImportError:
        python = wrapper_python()
        if not python:
            sys.exit("build the wrapper first: tooling/build/build")
        os.execv(python, [python, os.path.abspath(__file__)] + sys.argv[1:])


class Public(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.startswith("/hop"):
            counts["hop"] += 1
            self.redirect("/sub/final")
        elif self.path.startswith("/sub/final"):
            counts["final"] += 1
            if counts["final"] == 1:
                self.answer(
                    b'<html><body>path /sub/final <a href="next">next</a></body></html>'
                )
            else:
                self.redirect(PRIVATE + "/bounce")
        elif self.path.startswith("/withframe"):
            self.answer(
                b'<html><body>main page<iframe src="/frame404"></iframe></body></html>'
            )
        elif self.path.startswith("/frame404"):
            self.answer(b"<html><body>missing frame</body></html>", status=404)
        elif self.path.startswith("/gone"):
            self.redirect("/missing")
        elif self.path.startswith("/missing"):
            self.answer(b"<html><body>missing page</body></html>", status=404)
        elif self.path.startswith("/login"):
            counts["login"] += 1
            self.send_response(302)
            self.send_header("Set-Cookie", "sid=ok; Path=/")
            self.send_header("Location", "/account")
            self.end_headers()
        elif self.path.startswith("/account"):
            counts["account"] += 1
            cookie = self.headers.get("Cookie") or ""
            self.answer(f"<html><body>cookie {cookie}</body></html>".encode())
        else:
            self.answer(b"<html><body>back on the public web</body></html>")

    def redirect(self, target):
        self.send_response(302)
        self.send_header("Location", target)
        self.end_headers()

    def answer(self, body, status=200):
        self.send_response(status)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Private(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        counts["private"] += 1
        self.send_response(302)
        self.send_header("Location", PUBLIC + "/ok")
        self.end_headers()


def assert_wrapper_matches():
    match = re.search(r"^exec \S+ (\S+fetch\.py)", wrapper_text(), re.MULTILINE)
    if not match:
        sys.exit("build the wrapper first: tooling/build/build")
    with open(match.group(1), "rb") as built, open(os.path.join(TOOLING, "fetch.py"), "rb") as source:
        if built.read() != source.read():
            sys.exit("the wrapper was built from a different fetch.py; rebuild it")


def main():
    global PUBLIC, PRIVATE
    reexec_if_needed()
    assert_wrapper_matches()
    spec = importlib.util.spec_from_file_location("fetch_tool", os.path.join(TOOLING, "fetch.py"))
    tool = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tool)

    private_server = ThreadingHTTPServer(("127.0.0.1", 0), Private)
    public_server = ThreadingHTTPServer(("127.0.0.2", 0), Public)
    PRIVATE = f"http://127.0.0.1:{private_server.server_port}"
    PUBLIC = f"http://127.0.0.2:{public_server.server_port}"

    real = tool.is_public

    def policy(url):
        if url.startswith(PUBLIC):
            return True
        if url.startswith(PRIVATE):
            return False
        return real(url)

    tool.is_public = policy

    servers = [private_server, public_server]
    for server in servers:
        threading.Thread(target=server.serve_forever, daemon=True).start()

    failures = []
    import tempfile

    with tempfile.TemporaryDirectory() as directory:
        answer = tool.fetch(PUBLIC + "/hop", False, None, directory, True)
        if "path /sub/final" not in answer["text"]:
            failures.append(f"redirected text was {answer['text']!r}")
        if "/sub/next" not in answer["text"]:
            failures.append(f"relative link was resolved against the wrong URL: {answer['text']!r}")
        if answer["status"] != 200:
            failures.append(f"redirected status was {answer['status']}")
        if counts["private"]:
            failures.append(f"private host answered {counts['private']} times")
        if counts["final"] != 1:
            failures.append(f"final URL fetched {counts['final']} times, expected 1")

        counts.update({"login": 0, "account": 0})
        cookie = tool.fetch(PUBLIC + "/login", False, None, directory, True)
        if "sid=ok" not in cookie["text"]:
            failures.append(f"hop cookie was lost: {cookie['text']!r}")

        gone = tool.fetch(PUBLIC + "/gone", False, None, directory, True)
        if gone["status"] != 404:
            failures.append(f"redirected 404 reported status {gone['status']}")

        framed = tool.fetch(PUBLIC + "/withframe", False, None, directory, True)
        if framed["status"] != 200:
            failures.append(f"a 404 iframe changed the page status to {framed['status']}")

    for server in servers:
        server.shutdown()
        server.server_close()

    print("counts", counts)
    if failures:
        print("FAIL: " + "; ".join(failures))
        return 1
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
