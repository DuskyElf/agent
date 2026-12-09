"""Fake public appview for the custom-tooling atproto parity checks. stdlib only.

Serves the same small world as tooling/tests/test-atproto.py base_fake:
three follows (zed, amir, bea), a profile with counts, and a handful of posts.
The mode file (rewritten by test.sh before each phase) selects one failure:

  happy        everything answers
  feed-error   bea.test's feed answers 500 {"message": "boom"}
  own-fail     any non-follow actor's feed answers 500 (the own handle)
  follows-fail getFollows answers 500 {"message": "nope"}
  profile-fail getProfile answers 500 {"message": "down"}

Usage: python3 stub-atproto-server.py PORT MODE_FILE
Prints the chosen port as its first line, then serves until killed.
"""

import json
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer

FOLLOWS = [
    {
        "did": "did:plc:zed",
        "handle": "zed.test",
        "displayName": "Zed",
        "description": "writing compilers for a living",
    },
    {
        "did": "did:plc:amir",
        "handle": "amir.test",
        "displayName": "Amir",
        "description": "nix, keyboards",
    },
    {
        "did": "did:plc:bea",
        "handle": "bea.test",
        "displayName": "Bea",
        "description": "bea.test builds things",
    },
]


def _post(handle, text, created, rkey):
    short = handle.split(".")[0]
    return {
        "post": {
            "uri": "at://did:plc:%s/app.bsky.feed.post/%s" % (short, rkey),
            "author": {
                "handle": handle,
                "displayName": short.title(),
                "description": "%s builds things" % handle,
            },
            "record": {"text": text, "createdAt": created},
        }
    }


FEEDS = {
    "duskyelf.com": [
        _post("duskyelf.com", "shipped the index", "2026-12-08T10:00:00.000Z", "own1"),
        _post("duskyelf.com", "old news", "2026-11-20T10:00:00.000Z", "own2"),
    ],
    "zed.test": [
        _post("zed.test", "wrote a tokenizer\nin an afternoon", "2026-12-05T09:00:00.000Z", "z1"),
        _post("zed.test", "ancient", "2026-11-01T09:00:00.000Z", "z2"),
    ],
    "amir.test": [
        _post("amir.test", "fixed the pipe | leak", "2026-11-28T09:00:00.000Z", "a1"),
    ],
    "bea.test": [],
}

FOLLOW_HANDLES = {item["handle"] for item in FOLLOWS}
MODE_FILE = sys.argv[2] if len(sys.argv) > 2 else ""


def mode():
    try:
        with open(MODE_FILE, encoding="utf-8") as handle:
            return handle.read().strip().split()[0]
    except OSError:
        return "happy"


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

    def do_GET(self):
        split = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(split.query)
        params = {key: values[0] for key, values in query.items() if values}
        at = split.path.find("app.bsky.")
        method = split.path[at:] if at >= 0 else ""
        current = mode()
        actor = params.get("actor", "")

        if method == "app.bsky.actor.getProfile":
            if current == "profile-fail":
                self._send(500, {"message": "down"})
                return
            self._send(
                200,
                {
                    "handle": actor or "duskyelf.com",
                    "followersCount": 37,
                    "followsCount": 51,
                    "postsCount": 93,
                },
            )
            return

        if method == "app.bsky.graph.getFollows":
            if current == "follows-fail":
                self._send(500, {"message": "nope"})
                return
            try:
                limit = int(params.get("limit", "100"))
            except ValueError:
                limit = 100
            try:
                start = int(params.get("cursor") or 0)
            except ValueError:
                start = 0
            window = FOLLOWS[start : start + limit]
            answer = {"follows": window}
            if start + len(window) < len(FOLLOWS):
                answer["cursor"] = str(start + len(window))
            self._send(200, answer)
            return

        if method == "app.bsky.feed.getAuthorFeed":
            if current == "feed-error" and actor == "bea.test":
                self._send(500, {"message": "boom"})
                return
            if current == "own-fail" and actor not in FOLLOW_HANDLES:
                self._send(500, {"message": "down"})
                return
            self._send(200, {"feed": FEEDS.get(actor, [])})
            return

        self._send(404, {"error": "no such stub route"})


if __name__ == "__main__":
    server = HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler)
    print(server.server_port, flush=True)
    server.serve_forever()
