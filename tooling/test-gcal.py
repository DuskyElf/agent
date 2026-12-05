#!/usr/bin/env python3
"""End-to-end tests for gcal.py against a fake gwscli.

Run from this directory:  python3 test-gcal.py
Writes its stub under the repo .tmp/ and removes it afterwards.
The clock is frozen (GCAL_NOW for the tool, FAKE_NOW for the stub) so
results do not depend on the wall time. The 60s timeout path is not
exercised here (too slow); it shares the choke point with the other
backend failures covered below.
"""

import json
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TMP = os.path.join(ROOT, ".tmp", "test-gcal")
STUB = os.path.join(TMP, "fake-gwscli")
CALLS = os.path.join(TMP, "calls.log")
GCAL = os.path.join(HERE, "gcal.py")

FROZEN = "2026-12-02T08:11:00"

STUB_SRC = '''#!__PY__
import json, os, sys
from datetime import datetime, timedelta
mode = os.environ.get("FAKE_MODE", "ok")
log = os.environ.get("FAKE_LOG", "")
frozen = datetime.fromisoformat(os.environ.get("FAKE_NOW", "2026-12-02T08:11:00"))
today = frozen.date()
def err(m):
    sys.stderr.write(m + "\\n"); sys.exit(1)
def flag(a, n):
    return a[a.index(n) + 1] if n in a else None
a = sys.argv[1:]
if log:
    open(log, "a").write(json.dumps(a) + "\\n")
def dt(h, mi, day=today):
    return "%sT%02d:%02d:00" % (day.isoformat(), h, mi)
def overlap(ev, ws, we):
    s, e = ev.get("start", {}), ev.get("end", {})
    if "dateTime" in s:
        start = datetime.fromisoformat(s["dateTime"])
        end = datetime.fromisoformat(e.get("dateTime", s["dateTime"]))
    else:
        start = datetime.fromisoformat(s["date"])
        end = datetime.fromisoformat(e.get("date", s["date"]))
    return start < we and end > ws
if mode == "unauth":
    err("Error: failed to obtain token source: no valid cached token found. "
        "Run `gwscli auth login calendar list_events` before rerunning this command")
if mode == "nonzero":
    err("Error: boom")
if mode == "malformed":
    print("not json {{{"); sys.exit(0)
e0 = {"id": "e0", "summary": "Early standup",
      "start": {"dateTime": dt(0, 30)}, "end": {"dateTime": dt(1, 0)}}
e6 = {"id": "e6", "summary": "Ongoing review",
      "start": {"dateTime": dt(7, 30)}, "end": {"dateTime": dt(9, 30)}}
e1 = {"id": "e1", "summary": "Morning standup",
      "start": {"dateTime": dt(9, 0)}, "end": {"dateTime": dt(10, 0)}}
e5 = {"id": "e5", "summary": "Declined sync",
      "start": {"dateTime": dt(11, 0)}, "end": {"dateTime": dt(11, 30)},
      "attendees": [{"self": True, "responseStatus": "declined"}]}
e3 = {"id": "e3", "summary": "Dentist",
      "start": {"dateTime": dt(15, 0, today + timedelta(days=1))},
      "end": {"dateTime": dt(16, 0, today + timedelta(days=1))}}
e2 = {"id": "e2", "summary": "Lunch with Kim",
      "start": {"dateTime": dt(12, 0)}, "end": {"dateTime": dt(12, 30)}}
e4 = {"id": "e4", "summary": "Holiday", "start": {"date": today.isoformat()},
      "end": {"date": (today + timedelta(days=1)).isoformat()}}
cmd = a[1]
if cmd == "list_calendars":
    print(json.dumps({"calendars": [
        {"id": "primary@example.com", "summary": "Primary"},
        {"id": "fam@example.com", "summary": "Family"}]}))
elif cmd == "list_events":
    cid, token = flag(a, "--calendarId"), flag(a, "--pageToken")
    ws = datetime.fromisoformat(flag(a, "--startTime"))
    we = datetime.fromisoformat(flag(a, "--endTime"))
    pool = ([e2] if cid == "fam@example.com"
            else [e0, e6, e1, e5, e3] if cid == "primary@example.com" else [])
    if os.environ.get("FAKE_ALLDAY") == "1":
        pool = [e0, e4, e5, e3] if cid == "primary@example.com" else pool
    pool = [e for e in pool if overlap(e, ws, we)]
    size = 2
    if os.environ.get("FAKE_REPEAT") == "1":
        print(json.dumps({"events": pool[:size], "nextPageToken": "again"}))
    elif token is None:
        out = {"events": pool[:size]}
        if len(pool) > size:
            out["nextPageToken"] = "p2"
        print(json.dumps(out))
    else:
        print(json.dumps({"events": pool[size:]}))
elif cmd == "search_events":
    q = (flag(a, "--query") or "").lower()
    print(json.dumps({"events": [e for e in [e1, e2, e3]
                                 if q in e["summary"].lower()]}))
elif cmd == "create_event":
    print(json.dumps({"id": "new-1", "summary": flag(a, "--summary") or "",
                      "start": {"dateTime": flag(a, "--startTime") or ""},
                      "end": {"dateTime": flag(a, "--endTime") or ""}}))
elif cmd == "delete_event":
    if os.environ.get("FAKE_EMPTY_DELETE") == "1":
        sys.exit(0)
    if mode == "hitl":
        sys.stderr.write("Allow this app to use delete_event?\\napproval_choice\\n")
        sys.stderr.flush()
        if "ALLOW_ONCE" not in (sys.stdin.readline() or ""):
            err("Error: approval denied (EOF on stdin)")
    print(json.dumps({"id": "x", "summary": "gone"}))
else:
    err("Error: unknown action")
'''.replace("__PY__", sys.executable)

FAILURES = []


def check(name, cond, detail=""):
    print(("ok  " if cond else "FAIL") + " " + name
          + (": " + str(detail) if detail and not cond else ""))
    if not cond:
        FAILURES.append(name)


def run(*args, env_extra=None):
    env = dict(os.environ)
    env["GWSCLI"] = STUB
    env["GCAL_NOW"] = FROZEN
    env["FAKE_NOW"] = FROZEN
    env["FAKE_LOG"] = CALLS
    env.pop("FAKE_ALLDAY", None)
    env.pop("FAKE_MODE", None)
    if env_extra:
        env.update(env_extra)
    proc = subprocess.run([sys.executable, GCAL, *args],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          stdin=subprocess.DEVNULL, text=True, timeout=60,
                          env=env, cwd=HERE)
    return proc


def logged(action):
    calls = []
    with open(CALLS) as fh:
        for line in fh:
            argv = json.loads(line)
            if len(argv) > 1 and argv[1] == action:
                calls.append(argv)
    return calls


def flagof(argv, name):
    return argv[argv.index(name) + 1] if name in argv else None


def main():
    shutil.rmtree(TMP, ignore_errors=True)
    os.makedirs(TMP)
    with open(STUB, "w") as fh:
        fh.write(STUB_SRC)
    os.chmod(STUB, 0o755)
    open(CALLS, "w").close()

    p = run("today")
    check("today exact lines", p.returncode == 0 and p.stdout.splitlines() == [
        "2026-12-02 09:00-2026-12-02 10:00  Morning standup",
        "2026-12-02 12:00-2026-12-02 12:30  Lunch with Kim"], repr(p.stdout))

    p = run("today", "--json")
    data = json.loads(p.stdout)
    check("today json shape", p.returncode == 0 and set(data) == {"events"}
          and set(data["events"][0]) == {"start", "end", "title", "calendar", "id"},
          p.stdout[:200])
    check("today json labels", [e["calendar"] for e in data["events"]] == ["Primary", "Family"],
          p.stdout[:300])

    p = run("--json", "today")
    check("json before command", p.returncode == 0 and json.loads(p.stdout)["events"], p.stderr)
    p = run("--cal", "Family", "today")
    check("cal before command", p.returncode == 0 and p.stdout.splitlines() == [
        "2026-12-02 12:00-2026-12-02 12:30  Lunch with Kim"], repr(p.stdout))
    p = run("today", "--cal", "Family")
    check("cal after command", p.returncode == 0 and "Lunch with Kim" in p.stdout, repr(p.stdout))
    p = run("today", "--cal", "")
    check("empty cal rejected", p.returncode == 2 and "--cal needs a name" in p.stderr, repr(p.stderr))

    p = run("week")
    check("week filters bounds", p.returncode == 0 and "Dentist" in p.stdout
          and "Early standup" not in p.stdout, repr(p.stdout))
    p = run("next")
    check("next skips started", p.returncode == 0 and p.stdout.strip() ==
          "2026-12-02 09:00  Morning standup  in 49m", repr(p.stdout))
    p = run("next", "--json")
    check("next json", p.returncode == 0 and len(json.loads(p.stdout)["events"]) == 1, p.stdout[:200])

    p = run("add", "Dentist", "--when", "2026-12-03 10:00", "--dur", "30")
    check("add text", p.returncode == 0 and p.stdout.strip() == "added Dentist", repr(p.stdout))
    creates = logged("create_event")
    check("add flags", creates and flagof(creates[-1], "--summary") == "Dentist"
          and flagof(creates[-1], "--startTime") == "2026-12-03T10:00:00"
          and flagof(creates[-1], "--endTime") == "2026-12-03T10:30:00",
          repr(creates[-1:] if creates else []))
    p = run("add", "X", "--when", "tomorrow", "--dur", "10")
    check("add bad when is usage", p.returncode == 2 and p.stdout == "", repr((p.stdout, p.stderr)))
    p = run("add", "X", "--when", "2026-12-03 10:00", "--dur", "999999999999999999999")
    check("add huge dur is usage", p.returncode == 2 and p.stdout == "", repr((p.stdout, p.stderr)))
    p = run("add", "  ", "--when", "2026-12-03 10:00", "--dur", "30")
    check("add empty guarded", p.returncode == 2 and p.stdout == "" and "non-empty" in p.stderr, repr((p.stdout, p.stderr)))
    p = run("add", "  ", "--when", "2026-12-03 10:00", "--dur", "30", "--json")
    check("add empty guarded json", p.returncode == 2 and p.stdout == "" and "non-empty" in p.stderr, repr((p.stdout, p.stderr)))

    p = run("quick", "Lunch with Kim tomorrow 12:00", "--json")
    data = json.loads(p.stdout)
    check("quick json", data.get("ok") is True and data.get("output") == "added Lunch with Kim", p.stdout)
    creates = logged("create_event")
    check("quick start parsed", creates and flagof(creates[-1], "--summary") == "Lunch with Kim"
          and flagof(creates[-1], "--startTime") == "2026-12-03T12:00:00",
          repr(creates[-1:] if creates else []))
    open(CALLS, "w").close()
    p = run("quick", "Lunch tomorrow")
    check("quick bare tomorrow", p.returncode == 0 and p.stdout.strip() == "added Lunch", repr(p.stdout))
    creates = logged("create_event")
    check("quick bare tomorrow 09:00", creates and flagof(creates[-1], "--startTime") == "2026-12-03T09:00:00",
          repr(creates[-1:] if creates else []))
    open(CALLS, "w").close()
    p = run("quick", "Dentist tomorrow 25:00")
    check("quick invalid time keeps day", p.returncode == 0, repr(p.stderr))
    creates = logged("create_event")
    check("quick invalid time 09:00", creates and flagof(creates[-1], "--startTime") == "2026-12-03T09:00:00",
          repr(creates[-1:] if creates else []))
    open(CALLS, "w").close()
    p = run("quick", "Standup today 07:00")
    creates = logged("create_event")
    check("quick explicit today stays", creates and flagof(creates[-1], "--startTime") == "2026-12-02T07:00:00",
          repr(creates[-1:] if creates else []))
    p = run("quick", "  ")
    check("quick empty guarded", p.returncode == 2 and p.stdout == "" and "non-empty" in p.stderr, repr((p.stdout, p.stderr)))
    p = run("quick", "  ", "--json")
    check("quick empty guarded json", p.returncode == 2 and p.stdout == "" and "non-empty" in p.stderr, repr((p.stdout, p.stderr)))

    p = run("search", "kim")
    check("search primary", p.returncode == 0 and p.stdout.splitlines() == [
        "2026-12-02 12:00-2026-12-02 12:30  Lunch with Kim"], repr(p.stdout))
    open(CALLS, "w").close()
    p = run("search", "kim")
    kinds = [json.loads(line)[1] for line in open(CALLS)]
    check("search primary uses search_events",
          "search_events" in kinds and "list_events" not in kinds and "list_calendars" not in kinds,
          repr(kinds))
    p = run("search", "standup", "--cal", "Primary")
    check("search cal keeps started", p.returncode == 0 and p.stdout.splitlines() == [
        "2026-12-02 00:30-2026-12-02 01:00  Early standup",
        "2026-12-02 09:00-2026-12-02 10:00  Morning standup"], repr(p.stdout))
    open(CALLS, "w").close()
    p = run("search", "standup", "--cal", "Primary")
    kinds = [json.loads(line)[1] for line in open(CALLS)]
    check("search cal avoids search_events",
          "list_events" in kinds and "search_events" not in kinds, repr(kinds))
    p = run("search", "  ")
    check("search empty is usage", p.returncode == 2, repr(p.stderr))

    open(CALLS, "w").close()
    p = run("delete", "lunch with kim")
    check("delete cross-calendar", p.returncode == 0
          and p.stdout.strip() == "deleted 1 event(s) matching lunch with kim", repr(p.stdout))
    deletes = logged("delete_event")
    check("delete targets fam id", deletes and flagof(deletes[-1], "--calendarId") == "fam@example.com"
          and flagof(deletes[-1], "--eventId") == "e2", repr(deletes[-1:] if deletes else []))
    p = run("delete", "  ")
    check("delete empty guarded", p.returncode == 2 and "non-empty" in p.stderr, repr(p.stderr))
    p = run("delete", "no such thing")
    check("delete miss exit 1", p.returncode == 1 and "no events matching" in p.stderr, repr(p.stderr))
    p = run("delete", "no such thing", "--json")
    check("delete miss json", p.returncode == 1 and "error" in json.loads(p.stdout), p.stdout)
    p = run("delete", "standup", env_extra={"FAKE_MODE": "hitl"})
    check("delete approval fails closed", p.returncode == 1 and "approval" in p.stderr, repr(p.stderr))
    p = run("delete", "standup", env_extra={"FAKE_EMPTY_DELETE": "1"})
    check("delete empty success", p.returncode == 0 and "deleted 2 event(s)" in p.stdout, repr(p.stdout))
    p = run("today", env_extra={"FAKE_REPEAT": "1"})
    check("repeated page token", p.returncode == 1 and "repeated a page token" in p.stderr, repr(p.stderr))

    p = run("free")
    check("free counts ongoing as busy", p.returncode == 0 and p.stdout.splitlines() == [
        "2026-12-02 10:00-2026-12-02 12:00  free",
        "2026-12-02 12:30-2026-12-02 20:00  free"], repr(p.stdout))
    p = run("free", env_extra={"FAKE_ALLDAY": "1"})
    check("all-day makes day busy", p.returncode == 0 and p.stdout.strip() == "no free slots today", repr(p.stdout))

    p = run("today", env_extra={"FAKE_MODE": "unauth"})
    check("unauth text", p.returncode == 1 and "auth login" in p.stderr, repr(p.stderr))
    p = run("today", "--json", env_extra={"FAKE_MODE": "unauth"})
    check("unauth json", p.returncode == 1 and "auth login" in json.loads(p.stdout)["error"], p.stdout)
    p = run("today", env_extra={"FAKE_MODE": "malformed"})
    check("malformed", p.returncode == 1 and "malformed" in p.stderr, repr(p.stderr))
    p = run("today", env_extra={"FAKE_MODE": "nonzero"})
    check("non-zero", p.returncode == 1 and "boom" in p.stderr, repr(p.stderr))
    env = dict(os.environ, GWSCLI="/nonexistent-gwscli")
    proc = subprocess.run([sys.executable, GCAL, "today"], stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, timeout=60, env=env, cwd=HERE)
    check("missing binary", (proc.returncode == 1)
          and ("not installed" in proc.stderr or "could not run" in proc.stderr), repr(proc.stderr))

    print()
    if FAILURES:
        print("%d failures: %s" % (len(FAILURES), ", ".join(FAILURES)))
        return 1
    print("all gcal tests passed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
