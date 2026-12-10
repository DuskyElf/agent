#!/usr/bin/env python3
"""Stub web server for the fetch suite: pages, redirects, errors, an image and
a chat-completions endpoint.

    python3 stub-fetch-server.py PORT

Binds `::` dual-stack, so the same server answers on 127.0.0.1 (for the
refusals) and on the host's globally-scoped address (for the reads the
public-address rule lets through). `/k%C3%B6ln` and `/a%20b` check that both
tools percent-encode a non-ASCII path and a space before the request. `/hop` is a public redirect chain that ends
on `/sub/article`; `/bounce` is a redirect chain that ends private; `/loop`
redirects to itself.

The chat endpoint answers `$FETCH_STUB_LLM` (a file, "status:content" on one
line) so a test can switch it between an answer, an empty answer and a 401.
"""

import json
import os
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ARTICLE = """<!doctype html><html><head><title>Kernel notes</title></head><body>
<nav><a href="/">Home</a> <a href="/blog">Blog</a></nav>
<article>
<h1>Kernel notes</h1>
<p>The kernel keeps its configuration in a file that the build reads once, and a
change to that file rebuilds the whole image from the same sources.</p>
<h2>Build</h2>
<p>Building the image takes one pass over the configuration and does not touch
the network when every source is already in the store.</p>
<ul><li>alpha</li><li>beta</li></ul>
</article>
<footer>copyright footer junk</footer>
</body></html>"""

SHELL = (
    '<html><head><title>App</title></head><body><div id="app"></div>'
    "<p>Loading.</p>" + "<script>var a = 1;</script>" * 220 + "</body></html>"
)

JS_SHELL = (
    '<html><head><title>void</title></head><body><div id="app"></div>'
    "<p>For full functionality of this site it is necessary to enable JavaScript.</p>"
    "</body></html>"
)

EMPTY = b'<html><body><div id="app"></div><script>render()</script></body></html>'
PNG = b"\x89PNG\r\n\x1a\nstub-image-body"


def private_base(handler):
    """The loopback base the private redirect points at, on this same port."""
    return "http://127.0.0.1:%d" % handler.server.server_port


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def answer(self, body, status=200, content_type="text/html; charset=utf-8"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def redirect(self, location, status=302):
        self.send_response(status)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        if self.path != "/llm/chat/completions":
            self.answer(b'{"error":"no such endpoint"}', status=404, content_type="application/json")
            return
        seen = {
            "path": self.path,
            "auth": self.headers.get("Authorization"),
            "session": self.headers.get("x-opencode-session"),
            "user_agent": self.headers.get("User-Agent"),
            "body": json.loads(body or b"{}"),
        }
        with open(os.environ.get("FETCH_STUB_LLM_LOG", "/dev/null"), "a", encoding="utf-8") as handle:
            handle.write(json.dumps(seen) + "\n")
        try:
            with open(os.environ.get("FETCH_STUB_LLM", ""), encoding="utf-8") as handle:
                status, _, content = handle.read().strip().partition(":")
        except OSError:
            status, content = "200", "stub answer"
        status = int(status or 200)
        if status != 200:
            self.answer(b'{"error":"refused"}', status=status, content_type="application/json")
            return
        data = json.dumps({"choices": [{"message": {"content": content}}]}).encode()
        self.answer(data, content_type="application/json")

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path.startswith("/hop"):
            self.redirect("/sub/article")
        elif path.startswith("/bounce"):
            self.redirect(private_base(self) + "/private")
        elif path.startswith("/loop"):
            self.redirect("/loop")
        elif path.startswith("/json"):
            self.answer(b'{"answer": 42}', content_type="application/json")
        elif path.startswith("/text"):
            self.answer(b"plain text page", content_type="text/plain; charset=utf-8")
        elif path.startswith("/pdf"):
            self.answer(b"%PDF-1.4\n", content_type="application/pdf")
        elif path.startswith("/shell"):
            self.answer(SHELL.encode())
        elif path.startswith("/jsshell"):
            self.answer(JS_SHELL.encode())
        elif path.startswith("/empty"):
            self.answer(EMPTY)
        elif path.startswith("/short"):
            self.answer(b"<html><body><article><p>Hi there.</p></article></body></html>")
        elif path.startswith("/blocked"):
            self.answer(b"<html><body>go away</body></html>", status=403)
        elif path.startswith("/bad"):
            self.answer(b"nope", status=400)
        elif path.startswith("/noisy"):
            self.send_response(400, "x" * 400 + " y")
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif path.startswith("/big"):
            self.answer(b"x" * 5000, content_type="text/plain")
        elif path.startswith("/img-hop"):
            self.redirect("/image.png")
        elif path.startswith("/image.png"):
            self.answer(PNG, content_type="image/png")
        elif path.startswith("/private"):
            self.answer(b"<html><body><article><p>private page</p></article></body></html>")
        elif path.startswith(("/article", "/sub/article", "/k%C3%B6ln", "/a%20b")):
            self.answer(ARTICLE.encode())
        else:
            self.answer(b"<html><body>no such page</body></html>", status=404)


class Server(ThreadingHTTPServer):
    address_family = socket.AF_INET6
    daemon_threads = True

    def server_bind(self):
        try:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        except OSError:
            pass
        super().server_bind()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    server = Server(("::", port), Handler)
    print(server.server_port, flush=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    threading.Event().wait()


if __name__ == "__main__":
    main()
