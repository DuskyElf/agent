"""Fake search providers for the custom-tooling self-test. stdlib only.

Routes, all POST unless noted:
  /tavily-ok   Tavily-shaped reply with one hit
  /tavily-500  HTTP 500, so the run must fall through to the next provider
  /exa-ok      Exa-shaped reply with one hit
Anything else answers 404, which the run also treats as a refusal.
Prints the chosen port as its first line, then serves until killed.
"""

import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

TAVILY_HIT = {
    "results": [
        {
            "title": "Stub Tavily Hit",
            "url": "https://example.com/tavily",
            "content": "tavily says hello " * 200,
            "published_date": "2026-12-01T00:00:00Z",
        }
    ]
}

EXA_HIT = {
    "results": [
        {
            "title": "Stub Exa Hit",
            "url": "https://example.com/exa",
            "text": "exa says hello",
            "publishedDate": "2026-12-01T00:00:00Z",
        }
    ]
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(length)
        if self.path == "/tavily-ok":
            self._send(200, TAVILY_HIT)
        elif self.path == "/tavily-500":
            self._send(500, {"error": "tavily is down for the test"})
        elif self.path == "/exa-ok":
            self._send(200, EXA_HIT)
        else:
            self._send(404, {"error": "no such stub route"})


if __name__ == "__main__":
    server = HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler)
    print(server.server_port, flush=True)
    server.serve_forever()
