#!/usr/bin/env python3
"""Send a list of requests to a discord ipc socket and print the answers.

    python3 discord-ipc.py SOCKET REQUESTS.json

REQUESTS.json is a list of request objects. The answers print as one JSON array,
in order, so a parity check can compare them with the python oracle's answers.
A request that is a string instead of an object is written raw, which is how the
suite proves a bad line cannot kill the service.
"""

import json
import socket
import sys


def exchange(path, line):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(30)
    sock.connect(path)
    sock.sendall(line.encode("utf-8") + b"\n")
    data = b""
    while not data.endswith(b"\n"):
        chunk = sock.recv(65536)
        if not chunk:
            break
        data += chunk
    sock.close()
    return data.decode("utf-8").strip()


def main():
    path, requests_path = sys.argv[1], sys.argv[2]
    with open(requests_path, encoding="utf-8") as handle:
        requests = json.load(handle)
    answers = []
    for request in requests:
        line = request if isinstance(request, str) else json.dumps(request)
        raw = exchange(path, line)
        try:
            answers.append(json.loads(raw))
        except ValueError:
            answers.append({"raw": raw})
    print(json.dumps({"answers": answers}))


if __name__ == "__main__":
    main()
