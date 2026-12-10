#!/usr/bin/env python3
"""A fake GWSCLI for the life parity suite: records argv, answers canned JSON.

    stub-gwscli.py SERVICE ACTION [FLAGS...]

Three files, all from the environment:

    $GWS_LOG      one JSON array per call, appended, so the two sides can be
                  compared on the exact argv they sent
    $GWS_ANSWERS  a JSON array of {"out": STR, "err": STR, "code": INT}, one
                  per call in order; a call past the end answers "{}" and 0
    $GWS_INDEX    an optional counter file, so a caller that answers from a
                  fresh process each time still walks the same array

Optional: "sleep" in an answer holds the call for that many seconds, so a
timeout can be proved.
"""

import json
import os
import sys
import time


def main():
    record = os.environ.get("GWS_LOG", "")
    if record:
        with open(record, "a", encoding="utf-8") as log:
            log.write(json.dumps(sys.argv[1:]) + "\n")
    path = os.environ.get("GWS_ANSWERS", "")
    answers = []
    if path:
        try:
            with open(path, encoding="utf-8") as handle:
                answers = json.load(handle)
        except (OSError, json.JSONDecodeError):
            answers = []
    index = 0
    counter = os.environ.get("GWS_INDEX", "")
    if counter:
        try:
            with open(counter, encoding="utf-8") as handle:
                index = int(handle.read().strip() or "0")
        except (OSError, ValueError):
            index = 0
        with open(counter, "w", encoding="utf-8") as handle:
            handle.write(str(index + 1))
    answer = answers[index] if index < len(answers) else {}
    delay = answer.get("sleep", 0)
    if delay:
        time.sleep(delay)
    sys.stdout.write(answer.get("out", "{}"))
    sys.stderr.write(answer.get("err", ""))
    return int(answer.get("code", 0))


if __name__ == "__main__":
    sys.exit(main())
