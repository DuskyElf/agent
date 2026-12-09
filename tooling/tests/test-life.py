#!/usr/bin/env python3
"""End-to-end tests for life.py against a fake gwscli.

Run from this directory:  python3 tooling/tests/test-life.py
Writes its stub under the repo .tmp/ and removes it afterwards.
The clock is frozen (LIFE_NOW for the tool, FAKE_NOW for the stub) so
results do not depend on the wall time, and TZ is pinned so the time zone
handed to the tasks service is the same on every host. The timeout path
uses LIFE_TIMEOUT and a slow stub rather than waiting 60 seconds.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
TOOLING = os.path.dirname(HERE)
sys.path.insert(0, TOOLING)
ROOT = os.path.dirname(TOOLING)
TMPROOT = os.path.join(ROOT, ".tmp")
TMP = ""
STUB = ""
CALLS = ""
LIFE = os.path.join(TOOLING, "life.py")

FROZEN = "2026-12-02T08:11:00"
ZONE = "Asia/Kolkata"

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

def emit(key, pool, size=2):
    """One page of a list response, small enough to force paging."""
    if os.environ.get("FAKE_REPEAT") == "1":
        print(json.dumps({key: pool[:size], "nextPageToken": "again"}))
        return
    token = flag(a, "--pageToken")
    if token is None:
        out = {key: pool[:size]}
        if len(pool) > size:
            out["nextPageToken"] = "p2"
        print(json.dumps(out))
    else:
        print(json.dumps({key: pool[size:]}))

def approval_prompt(what):
    sys.stderr.write("Allow this app to use %s?\\napproval_choice\\n"
                     "(Options: Allow once, Always allow this tool, Don't allow):\\n"
                     % what)
    sys.stderr.flush()
    if "ALLOW_ONCE" not in (sys.stdin.readline() or ""):
        err("Error: approval denied (EOF on stdin)")

def approval_closed():
    # The wording gwscli 1.0.6 prints when stdin is closed.
    err("Error: confirmation required via stdin, but received empty or "
        "closed input; expected one of [ALLOW_ONCE DENY_ONCE]")

a = sys.argv[1:]
if log:
    open(log, "a").write(json.dumps(a) + "\\n")

if os.environ.get("FAKE_SLOW") == "1":
    import time
    time.sleep(5)
    print("{}")
    sys.exit(0)

if mode == "unauth":
    err("Error: failed to obtain token source: no valid cached token found. "
        "Run `gwscli auth login %s %s` before rerunning this command"
        % (a[0], a[1] if len(a) > 1 else ""))
if mode == "nonzero":
    err("Error: boom")
if mode == "malformed":
    print("not json {{{"); sys.exit(0)
if mode == "dlp":
    # A policy block: exit 0, and an error envelope instead of the payload.
    print(json.dumps({"content": [{"text": "This request was blocked by "
                                  "policy: DLP found sensitive data.",
                                  "type": "text"}],
                      "isError": True, "resultType": "complete"}))
    sys.exit(0)
if mode == "dlp_json":
    # A block carried as ordinary text: no isError, an error object inside.
    print(json.dumps({"content": [{"text": json.dumps(
        {"error": {"code": "ACTION_BLOCKED", "message": "grounding block"}}),
        "type": "text"}],
        "isError": False, "resultType": "complete"}))
    sys.exit(0)
if mode == "empty":
    print("{}"); sys.exit(0)

e0 = {"id": "e0", "summary": "Early standup",
      "start": {"dateTime": dt(0, 30)}, "end": {"dateTime": dt(1, 0)}}
e6 = {"id": "e6", "summary": "Ongoing review",
      "start": {"dateTime": dt(7, 30)}, "end": {"dateTime": dt(9, 30)}}
e1 = {"id": "e1", "summary": "Morning standup",
      "start": {"dateTime": dt(9, 0)}, "end": {"dateTime": dt(10, 0)}}
e5 = {"id": "e5", "summary": "Declined sync",
      "start": {"dateTime": dt(11, 0)}, "end": {"dateTime": dt(11, 30)},
      "attendees": [{"self": True, "responseStatus": "declined"}]}
e2 = {"id": "e2", "summary": "Lunch with Kim",
      "start": {"dateTime": dt(12, 0)}, "end": {"dateTime": dt(12, 30)}}
e3 = {"id": "e3", "summary": "Dentist",
      "start": {"dateTime": dt(15, 0, today + timedelta(days=1))},
      "end": {"dateTime": dt(16, 0, today + timedelta(days=1))}}
e4 = {"id": "e4", "summary": "Holiday", "start": {"date": today.isoformat()},
      "end": {"date": (today + timedelta(days=1)).isoformat()}}
e7 = {"id": "e7", "summary": "Conference",
      "start": {"date": (today + timedelta(days=1)).isoformat()},
      "end": {"date": (today + timedelta(days=2)).isoformat()}}
e8m = {"id": "e8m", "summary": "Daily sync",
       "start": {"dateTime": dt(18, 0, today - timedelta(days=30))},
       "end": {"dateTime": dt(18, 30, today - timedelta(days=30))},
       "recurrence": ["RRULE:FREQ=DAILY"]}
e8i = {"id": "e8i", "summary": "Daily sync",
       "start": {"dateTime": dt(18, 0)}, "end": {"dateTime": dt(18, 30)},
       "recurrence": ["RRULE:FREQ=DAILY"],
       "recurringEventId": "e8m"}

TASKS = [
    {"id": "t1", "title": "File taxes", "taskListId": "~default",
     "scheduledDate": (today + timedelta(days=1)).isoformat(),
     "scheduledTime": "09:00:00"},
    {"id": "t2", "title": "Buy milk", "taskListId": "~default"},
    {"id": "t5", "title": "Rename the dog", "taskListId": "~default",
     "deadlineDate": (today + timedelta(days=2)).isoformat()},
    {"id": "t6", "title": "Pay rent", "taskListId": "~default",
     "scheduledDate": (today + timedelta(days=3)).isoformat(),
     "deadlineDate": (today + timedelta(days=4)).isoformat()},
    {"id": "t7", "title": "Pack receipts", "taskListId": "~default",
     "parentTaskId": "t1"},
    {"id": "t4", "title": "Water plants", "taskListId": "l2",
     "scheduledDate": today.isoformat(),
     "recurrenceRule": {"weeklySchedule": {}, "interval": 1}},
    {"id": "t3", "title": "Old chore", "taskListId": "~default",
     "scheduledDate": (today - timedelta(days=1)).isoformat(),
     "recurrenceRule": {"weeklySchedule": {}}, "completed": True},
]

cmd = a[1]
if cmd == "list_calendars":
    print(json.dumps({"calendars": [
        {"id": "primary@example.com", "summary": "Primary"},
        {"id": "fam@example.com", "summary": "Family"}]}))
elif cmd == "list_events":
    if os.environ.get("FAKE_EMPTY_DAY") == "1":
        print("{}"); sys.exit(0)
    cid = flag(a, "--calendarId")
    ws = datetime.fromisoformat(flag(a, "--startTime"))
    we = datetime.fromisoformat(flag(a, "--endTime"))
    if cid == "fam@example.com":
        pool = [e2]
    elif cid == "primary@example.com":
        pool = [e0, e6, e1, e5, e8i, e3, e7]
    else:
        pool = []
    if os.environ.get("FAKE_ALLDAY") == "1":
        pool = [e0, e4, e5, e7] if cid == "primary@example.com" else pool
    emit("events", [e for e in pool if overlap(e, ws, we)])
elif cmd == "search_events":
    q = (flag(a, "--query") or "").lower()
    print(json.dumps({"events": [e for e in [e1, e2, e3]
                                 if q in e["summary"].lower()]}))
elif cmd == "create_event":
    rec = flag(a, "--recurrenceData")
    out = {"id": "new-1", "summary": flag(a, "--summary") or "",
           "start": {"dateTime": flag(a, "--startTime") or ""},
           "end": {"dateTime": flag(a, "--endTime") or ""}}
    if rec is not None:
        out["recurrence"] = [rec]
    print(json.dumps(out))
elif cmd == "update_event":
    print(json.dumps({"id": flag(a, "--eventId") or "",
                      "start": {"dateTime": flag(a, "--startTime") or ""},
                      "end": {"dateTime": flag(a, "--endTime") or ""}}))
elif cmd == "delete_event":
    if os.environ.get("FAKE_EMPTY_DELETE") == "1":
        sys.exit(0)
    if mode == "hitl":
        approval_prompt("delete_event")
    print(json.dumps({"id": flag(a, "--eventId") or "", "summary": "gone"}))
elif cmd == "list_task_lists":
    print(json.dumps({"taskLists": [
        {"id": "~default", "title": "My Tasks"},
        {"id": "l2", "title": "Errands"}], "hasMoreItems": False}))
elif cmd == "list_tasks":
    flt = json.loads(flag(a, "--filter") or "{}")
    state = flt.get("state", "UNCOMPLETED")
    pool = [t for t in TASKS
            if bool(t.get("completed")) == (state == "COMPLETED")]
    want = flt.get("taskListId")
    if want:
        pool = [t for t in pool if t["taskListId"] == want]
    emit("tasks", pool)
elif cmd == "create_task":
    print(json.dumps({"id": "new-t", "title": flag(a, "--title") or "",
                      "taskListId": flag(a, "--taskListId") or "~default"}))
elif cmd == "update_task":
    if flag(a, "--updateSeries") is not None:
        out = {"id": "t4-current", "title": "Water plants"}
    else:
        out = {"id": flag(a, "--taskId") or "",
               "title": "moved",
               "scheduledDate": flag(a, "--scheduledDate") or "",
               "scheduledTime": flag(a, "--scheduledTime") or ""}
    print(json.dumps(out))
elif cmd == "complete_task":
    print(json.dumps({"id": flag(a, "--taskId") or "", "completed": True}))
elif cmd == "delete_task":
    if flag(a, "--deleteSeries") is not None:
        print(json.dumps({"content": [{"text": json.dumps(
            {"error": {"code": "ACTION_BLOCKED",
                       "message": "Deleting a whole series is blocked."}}),
            "type": "text"}], "isError": True, "resultType": "complete"}),
            file=sys.stderr)
        sys.exit(1)
    if mode == "hitl":
        approval_closed()
    print(json.dumps({"id": flag(a, "--taskId") or "", "title": "gone"}))
else:
    err("Error: unknown action %s" % cmd)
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
    env["LIFE_NOW"] = FROZEN
    env["FAKE_NOW"] = FROZEN
    env["FAKE_LOG"] = CALLS
    env["TZ"] = ZONE
    for name in ("FAKE_MODE", "FAKE_ALLDAY", "FAKE_REPEAT",
                 "FAKE_EMPTY_DAY", "FAKE_EMPTY_DELETE", "FAKE_SLOW",
                 "LIFE_TIMEOUT"):
        env.pop(name, None)
    if env_extra:
        env.update(env_extra)
    proc = subprocess.run([sys.executable, LIFE, *args],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          stdin=subprocess.DEVNULL, text=True, timeout=60,
                          env=env, cwd=HERE)
    return proc


def reset_log():
    open(CALLS, "w").close()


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


def has(argv, name):
    return name in argv


def main():
    global TMP, STUB, CALLS
    # A fresh directory per run, so two runs never share a stub or a log.
    os.makedirs(TMPROOT, exist_ok=True)
    TMP = tempfile.mkdtemp(prefix="test-life-", dir=TMPROOT)
    STUB = os.path.join(TMP, "fake-gwscli")
    CALLS = os.path.join(TMP, "calls.log")
    with open(STUB, "w") as fh:
        fh.write(STUB_SRC)
    os.chmod(STUB, 0o755)
    reset_log()

    # ---- events: reading ----
    p = run("today")
    check("today exact lines", p.returncode == 0 and p.stdout.splitlines() == [
        "2026-12-02 09:00-2026-12-02 10:00  Morning standup",
        "2026-12-02 12:00-2026-12-02 12:30  Lunch with Kim",
        "2026-12-02 18:00-2026-12-02 18:30  Daily sync  [repeats]"],
        repr(p.stdout))

    p = run("today", "--json")
    data = json.loads(p.stdout)
    check("today json shape", p.returncode == 0 and set(data) == {"events"}
          and set(data["events"][0]) == {"start", "end", "title",
                                           "calendar", "id", "repeats",
                                           "series"},
          p.stdout[:300])
    check("today json labels",
          [e["calendar"] for e in data["events"]] == ["Primary", "Family",
                                                          "Primary"],
          p.stdout[:300])
    check("today repeats", p.returncode == 0
          and data["events"][-1]["repeats"] is True
          and data["events"][-1]["series"] == "e8m"
          and data["events"][-1]["title"] == "Daily sync",
          p.stdout[:300])

    p = run("--json", "today")
    check("json before command",
          p.returncode == 0 and json.loads(p.stdout)["events"], p.stderr)
    p = run("--cal", "Family", "today")
    check("cal before command", p.returncode == 0 and p.stdout.splitlines() == [
        "2026-12-02 12:00-2026-12-02 12:30  Lunch with Kim"], repr(p.stdout))
    p = run("today", "--cal", "Family")
    check("cal after command",
          p.returncode == 0 and "Lunch with Kim" in p.stdout, repr(p.stdout))
    p = run("today", "--cal", "")
    check("empty cal rejected",
          p.returncode == 2 and "--cal needs a name" in p.stderr, repr(p.stderr))

    p = run("today", env_extra={"FAKE_EMPTY_DAY": "1"})
    check("an empty day says so", p.returncode == 0
          and p.stdout == "nothing scheduled\n" and p.stderr == "",
          repr((p.stdout, p.stderr)))
    p = run("today", "--json", env_extra={"FAKE_EMPTY_DAY": "1"})
    check("an empty day's json is empty", p.returncode == 0
          and json.loads(p.stdout) == {"events": []}, p.stdout)
    p = run("week", env_extra={"FAKE_EMPTY_DAY": "1"})
    check("an empty week says so", p.returncode == 0
          and p.stdout == "nothing scheduled\n", repr(p.stdout))
    p = run("week", "--json", env_extra={"FAKE_EMPTY_DAY": "1"})
    check("an empty week's json is empty", p.returncode == 0
          and json.loads(p.stdout) == {"events": []}, p.stdout)
    p = run("next", env_extra={"FAKE_EMPTY_DAY": "1"})
    check("no next event", p.returncode == 0
          and p.stdout == "no upcoming events\n", repr(p.stdout))
    p = run("free", env_extra={"FAKE_EMPTY_DAY": "1"})
    check("an empty day is all free", p.returncode == 0
          and p.stdout.splitlines() == [
              "2026-12-02 08:00-2026-12-02 20:00  free"], repr(p.stdout))

    p = run("calendars")
    check("calendars text", p.returncode == 0 and p.stdout.splitlines() == [
        "Primary  primary@example.com",
        "Family  fam@example.com"], repr(p.stdout))
    p = run("calendars", "--json")
    check("calendars json", p.returncode == 0 and json.loads(p.stdout) == {
        "calendars": [
            {"summary": "Primary", "id": "primary@example.com"},
            {"summary": "Family", "id": "fam@example.com"}]}, p.stdout)
    p = run("calendars", env_extra={"FAKE_MODE": "empty"})
    check("calendars empty payload says why", p.returncode == 1
          and "returned no calendars" in p.stderr, repr(p.stderr))
    p = run("calendars", "--json", env_extra={"FAKE_MODE": "unauth"})
    check("calendars error json", p.returncode == 1
          and "auth login calendar" in json.loads(p.stdout)["error"],
          p.stdout)
    p = run("--cal", "Family", "calendars")
    check("cal does not apply to calendars",
          p.returncode == 2 and "does not apply" in p.stderr, repr(p.stderr))

    p = run("week")
    check("week filters bounds", p.returncode == 0 and "Dentist" in p.stdout
          and "Early standup" not in p.stdout, repr(p.stdout))
    p = run("week", "--json")
    check("week json", p.returncode == 0
          and len(json.loads(p.stdout)["events"]) == 5, p.stdout[:200])
    p = run("next")
    check("next skips started", p.returncode == 0 and p.stdout.strip() ==
          "2026-12-02 09:00  Morning standup  in 49m", repr(p.stdout))
    p = run("next", "--json")
    check("next json", p.returncode == 0
          and len(json.loads(p.stdout)["events"]) == 1, p.stdout[:200])

    p = run("search", "kim")
    check("search primary", p.returncode == 0 and p.stdout.splitlines() == [
        "2026-12-02 12:00-2026-12-02 12:30  Lunch with Kim"], repr(p.stdout))
    reset_log()
    p = run("search", "kim")
    kinds = [json.loads(line)[1] for line in open(CALLS)]
    check("search primary uses search_events",
          "search_events" in kinds and "list_events" not in kinds
          and "list_calendars" not in kinds, repr(kinds))
    p = run("search", "standup", "--cal", "Primary")
    check("search cal keeps started", p.returncode == 0
          and p.stdout.splitlines() == [
              "2026-12-02 00:30-2026-12-02 01:00  Early standup",
              "2026-12-02 09:00-2026-12-02 10:00  Morning standup"],
          repr(p.stdout))
    reset_log()
    p = run("search", "standup", "--cal", "Primary")
    kinds = [json.loads(line)[1] for line in open(CALLS)]
    check("search cal avoids search_events",
          "list_events" in kinds and "search_events" not in kinds, repr(kinds))
    p = run("search", "daily sync", "--cal", "Primary")
    check("search cal shows repeats", p.returncode == 0
          and p.stdout.splitlines() == [
              "2026-12-02 18:00-2026-12-02 18:30  Daily sync  [repeats]"],
          repr(p.stdout))
    p = run("search", "daily sync", "--cal", "Primary", "--json")
    data = json.loads(p.stdout)
    check("search cal json repeats", p.returncode == 0
          and data["events"][0]["repeats"] is True
          and data["events"][0]["series"] == "e8m", p.stdout[:200])
    p = run("search", "kim", "--json")
    data = json.loads(p.stdout)
    check("search json", p.returncode == 0
          and [e["title"] for e in data["events"]] == ["Lunch with Kim"],
          p.stdout)
    p = run("search", "  ")
    check("search empty is usage", p.returncode == 2, repr(p.stderr))

    p = run("free")
    check("free counts ongoing as busy", p.returncode == 0
          and p.stdout.splitlines() == [
              "2026-12-02 10:00-2026-12-02 12:00  free",
              "2026-12-02 12:30-2026-12-02 18:00  free",
              "2026-12-02 18:30-2026-12-02 20:00  free"], repr(p.stdout))
    p = run("free", "--json")
    slots = json.loads(p.stdout)["events"]
    check("free json", p.returncode == 0 and slots[0]["title"] == "free"
          and slots[0]["start"] == "2026-12-02 10:00", p.stdout[:200])
    p = run("free", env_extra={"FAKE_ALLDAY": "1"})
    check("all-day makes day busy",
          p.returncode == 0 and p.stdout.strip() == "no free slots today",
          repr(p.stdout))

    # ---- events: writing ----
    reset_log()
    p = run("add", "Checkup", "--when", "2026-12-03 10:00", "--dur", "30")
    check("add text", p.returncode == 0 and p.stdout.strip() == "added Checkup",
          repr(p.stdout))
    creates = logged("create_event")
    check("add flags", creates
          and flagof(creates[-1], "--summary") == "Checkup"
          and flagof(creates[-1], "--startTime") == "2026-12-03T10:00:00"
          and flagof(creates[-1], "--endTime") == "2026-12-03T10:30:00",
          repr(creates[-1:] if creates else []))
    p = run("add", "Checkup", "--when", "2026-12-03 10:00", "--dur", "30",
            "--json")
    check("add json", p.returncode == 0 and json.loads(p.stdout) == {
        "ok": True, "id": "new-1", "output": "added Checkup"}, p.stdout)
    reset_log()
    p = run("add", "Dinner", "--when", "tomorrow 15:00", "--dur", "45")
    creates = logged("create_event")
    check("add relative when", p.returncode == 0
          and p.stdout.strip() == "added Dinner" and creates
          and flagof(creates[-1], "--startTime") == "2026-12-03T15:00:00"
          and flagof(creates[-1], "--endTime") == "2026-12-03T15:45:00",
          repr((p.stdout, creates[-1:] if creates else [])))
    reset_log()
    p = run("add", "Coffee", "--when", "today 15:00", "--dur", "20")
    creates = logged("create_event")
    check("add relative today", p.returncode == 0 and creates
          and flagof(creates[-1], "--startTime") == "2026-12-02T15:00:00",
          repr((p.stdout, creates[-1:] if creates else [])))
    reset_log()
    p = run("add", "Dinner", "--when", "2026-12-03 10:00", "--dur", "30")
    creates = logged("create_event")
    check("add absolute when still works", p.returncode == 0 and creates
          and flagof(creates[-1], "--startTime") == "2026-12-03T10:00:00",
          repr((p.stdout, creates[-1:] if creates else [])))
    reset_log()
    p = run("add", "X", "--when", "someday", "--dur", "10")
    check("add bad when is usage", p.returncode == 2 and p.stdout == ""
          and not logged("create_event"), repr((p.stdout, p.stderr)))
    p = run("add", "X", "--when", "someday", "--dur", "10", "--json")
    check("usage never prints json",
          p.returncode == 2 and p.stdout == "" and "life:" in p.stderr,
          repr((p.stdout, p.stderr)))
    reset_log()
    p = run("add", "X", "--when", "tomorrow 25:00", "--dur", "10")
    check("add impossible time is usage", p.returncode == 2
          and p.stdout == "" and not logged("create_event"),
          repr((p.stdout, p.stderr)))
    p = run("add", "X", "--when", "lunch tomorrow 15:00", "--dur", "10")
    check("add when rejects leftover text", p.returncode == 2
          and p.stdout == "" and not logged("create_event"),
          repr((p.stdout, p.stderr)))
    p = run("add", "X", "--when", "tomorrow", "--dur", "10")
    check("add when needs a time", p.returncode == 2
          and p.stdout == "" and not logged("create_event"),
          repr((p.stdout, p.stderr)))
    p = run("add", "X", "--when", "tomorrow 15:00 16:00", "--dur", "10")
    check("add when rejects two times", p.returncode == 2
          and p.stdout == "" and not logged("create_event"),
          repr((p.stdout, p.stderr)))
    p = run("add", "X", "--when", "tomorrow 15:00 2026-12-05 10:00",
            "--dur", "10")
    check("add when rejects a mixed day", p.returncode == 2
          and p.stdout == "" and not logged("create_event"),
          repr((p.stdout, p.stderr)))
    p = run("add", "X", "--when", "2026-02-30 10:00", "--dur", "10")
    check("add when rejects an impossible date", p.returncode == 2
          and p.stdout == "" and not logged("create_event"),
          repr((p.stdout, p.stderr)))
    p = run("add", "Tea", "--when", "tomorrow at 15:00", "--dur", "10")
    creates = logged("create_event")
    check("add when accepts at", p.returncode == 0 and creates
          and flagof(creates[-1], "--startTime") == "2026-12-03T15:00:00",
          repr((p.stdout, creates[-1:] if creates else [])))
    p = run("add", "X", "--when", "2026-12-03 10:00", "--dur",
            "999999999999999999999")
    check("add huge dur is usage",
          p.returncode == 2 and p.stdout == "", repr((p.stdout, p.stderr)))
    p = run("add", "  ", "--when", "2026-12-03 10:00", "--dur", "30")
    check("add empty guarded", p.returncode == 2 and p.stdout == ""
          and "non-empty" in p.stderr, repr((p.stdout, p.stderr)))
    p = run("add", "  ", "--when", "2026-12-03 10:00", "--dur", "30", "--json")
    check("add empty guarded json", p.returncode == 2 and p.stdout == "",
          repr((p.stdout, p.stderr)))
    reset_log()
    p = run("add", "Standup", "--when", "2026-12-03 09:00",
            "--dur", "30", "--repeat", "daily")
    creates = logged("create_event")
    check("add repeat daily", p.returncode == 0 and creates
          and flagof(creates[-1], "--recurrenceData") ==
          "RRULE:FREQ=DAILY", repr(creates[-1:] if creates else []))
    reset_log()
    p = run("add", "Standup", "--when", "2026-12-03 09:00",
            "--dur", "30", "--repeat", "weekdays")
    creates = logged("create_event")
    check("add repeat weekdays", creates
          and flagof(creates[-1], "--recurrenceData") ==
          "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
          repr(creates[-1:] if creates else []))
    reset_log()
    p = run("add", "Review", "--when", "2026-12-03 09:00",
            "--dur", "30", "--repeat", "weekly")
    creates = logged("create_event")
    check("add repeat weekly", creates
          and flagof(creates[-1], "--recurrenceData") ==
          "RRULE:FREQ=WEEKLY",
          repr(creates[-1:] if creates else []))
    reset_log()
    p = run("add", "Once", "--when", "2026-12-03 09:00",
            "--dur", "30", "--repeat", "none")
    creates = logged("create_event")
    check("add repeat none sends nothing", p.returncode == 0
          and creates and not has(creates[-1], "--recurrenceData"),
          repr(creates[-1:] if creates else []))
    reset_log()
    p = run("add", "Once", "--when", "2026-12-03 09:00",
            "--dur", "30")
    creates = logged("create_event")
    check("add no repeat sends nothing", p.returncode == 0
          and creates and not has(creates[-1], "--recurrenceData"),
          repr(creates[-1:] if creates else []))
    reset_log()
    p = run("add", "Evening", "--when", "18:00", "--dur", "30")
    creates = logged("create_event")
    check("add bare time is today", p.returncode == 0 and creates
          and flagof(creates[-1], "--startTime") ==
          "2026-12-02T18:00:00",
          repr((p.stdout, creates[-1:] if creates else [])))
    reset_log()
    p = run("add", "Early", "--when", "06:00", "--dur", "30")
    creates = logged("create_event")
    check("add passed time is tomorrow", p.returncode == 0 and creates
          and flagof(creates[-1], "--startTime") ==
          "2026-12-03T06:00:00",
          repr((p.stdout, creates[-1:] if creates else [])))

    reset_log()
    p = run("quick", "Lunch with Kim tomorrow 12:00", "--json")
    data = json.loads(p.stdout)
    check("quick json", data.get("ok") is True
          and data.get("output") == "added Lunch with Kim", p.stdout)
    creates = logged("create_event")
    check("quick start parsed", creates
          and flagof(creates[-1], "--summary") == "Lunch with Kim"
          and flagof(creates[-1], "--startTime") == "2026-12-03T12:00:00",
          repr(creates[-1:] if creates else []))
    reset_log()
    p = run("quick", "Tea tomorrow")
    check("quick bare tomorrow",
          p.returncode == 0 and p.stdout.strip() == "added Tea", repr(p.stdout))
    creates = logged("create_event")
    check("quick bare tomorrow 09:00", creates
          and flagof(creates[-1], "--startTime") == "2026-12-03T09:00:00",
          repr(creates[-1:] if creates else []))
    p = run("quick", "  ")
    check("quick empty guarded",
          p.returncode == 2 and "non-empty" in p.stderr, repr(p.stderr))
    p = run("quick", "x 9999-12-31 23:59", "--json")
    check("quick past the calendar is usage", p.returncode == 2
          and p.stdout == "" and "cannot place" in p.stderr
          and "Traceback" not in p.stderr, repr((p.stdout, p.stderr)))
    reset_log()
    p = run("quick", "standup every weekday 9:30")
    creates = logged("create_event")
    check("quick weekday repeat", p.returncode == 0 and creates
          and flagof(creates[-1], "--recurrenceData") ==
          "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"
          and flagof(creates[-1], "--summary") == "standup"
          and flagof(creates[-1], "--startTime") ==
          "2026-12-02T09:30:00",
          repr((p.stdout, creates[-1:] if creates else [])))
    reset_log()
    p = run("quick", "yoga daily 18:00")
    creates = logged("create_event")
    check("quick daily repeat", creates
          and flagof(creates[-1], "--recurrenceData") ==
          "RRULE:FREQ=DAILY"
          and flagof(creates[-1], "--summary") == "yoga",
          repr(creates[-1:] if creates else []))
    reset_log()
    p = run("quick", "yoga daily weekly 18:00")
    check("quick two repeats is usage", p.returncode == 2
          and p.stdout == "" and not logged("create_event"),
          repr((p.stdout, p.stderr)))

    reset_log()
    p = run("delete", "lunch with kim")
    check("delete cross-calendar", p.returncode == 0 and p.stdout.strip() ==
          "deleted 1 event(s) matching lunch with kim", repr(p.stdout))
    deletes = logged("delete_event")
    check("delete targets fam id", deletes
          and flagof(deletes[-1], "--calendarId") == "fam@example.com"
          and flagof(deletes[-1], "--eventId") == "e2",
          repr(deletes[-1:] if deletes else []))
    p = run("delete", "lunch with kim", "--json")
    check("delete json", p.returncode == 0
          and json.loads(p.stdout)["deleted"] == 1, p.stdout)
    p = run("delete", "  ")
    check("delete empty guarded",
          p.returncode == 2 and "non-empty" in p.stderr, repr(p.stderr))
    p = run("delete", "no such thing")
    check("delete miss exit 1",
          p.returncode == 1 and "no events matching" in p.stderr, repr(p.stderr))
    p = run("delete", "no such thing", "--json")
    check("delete miss json",
          p.returncode == 1 and "error" in json.loads(p.stdout), p.stdout)
    p = run("delete", "standup", env_extra={"FAKE_MODE": "hitl"})
    check("delete approval fails closed", p.returncode == 1
          and "approval" in p.stderr and "stdin is closed" in p.stderr
          and "gwscli calendar delete_event" in p.stderr, repr(p.stderr))
    p = run("delete", "standup", env_extra={"FAKE_EMPTY_DELETE": "1"})
    check("delete empty success",
          p.returncode == 0 and "deleted 2 event(s)" in p.stdout, repr(p.stdout))
    p = run("today", env_extra={"FAKE_REPEAT": "1"})
    check("repeated page token",
          p.returncode == 1 and "repeated a page token" in p.stderr,
          repr(p.stderr))

    # ---- events: reschedule ----
    reset_log()
    p = run("reschedule", "Dentist", "--when", "2026-12-04 16:00")
    check("reschedule text", p.returncode == 0
          and p.stdout.strip() == "moved Dentist to 2026-12-04 16:00",
          repr(p.stdout))
    updates = logged("update_event")
    check("reschedule keeps the hour", updates
          and flagof(updates[-1], "--eventId") == "e3"
          and flagof(updates[-1], "--startTime") == "2026-12-04T16:00:00"
          and flagof(updates[-1], "--endTime") == "2026-12-04T17:00:00",
          repr(updates[-1:] if updates else []))
    reset_log()
    p = run("reschedule", "Dentist", "--when", "2026-12-04", "--json")
    updates = logged("update_event")
    check("reschedule day keeps the clock", p.returncode == 0
          and flagof(updates[-1], "--startTime") == "2026-12-04T15:00:00"
          and json.loads(p.stdout)["ok"] is True, repr(p.stdout))
    reset_log()
    p = run("reschedule", "Dentist", "--when", "2026-12-04 09:00", "--dur", "45")
    updates = logged("update_event")
    check("reschedule dur", p.returncode == 0
          and flagof(updates[-1], "--endTime") == "2026-12-04T09:45:00",
          repr(updates[-1:] if updates else []))
    p = run("reschedule", "Dentist", "--when", "2026-12-04 09:00",
            "--dur", "45", "--json")
    check("reschedule json", p.returncode == 0
          and json.loads(p.stdout)["id"] == "e3", p.stdout)
    reset_log()
    p = run("reschedule", "Conference", "--when", "2026-12-05")
    updates = logged("update_event")
    check("reschedule all-day moves whole days", p.returncode == 0 and updates
          and has(updates[-1], "--allDay")
          and flagof(updates[-1], "--startTime") == "2026-12-05"
          and flagof(updates[-1], "--endTime") == "2026-12-06",
          repr(updates[-1:] if updates else []))
    p = run("reschedule", "Conference", "--when", "2026-12-05", "--dur", "30")
    check("reschedule all-day rejects dur",
          p.returncode == 2 and "all-day" in p.stderr, repr(p.stderr))
    reset_log()
    p = run("reschedule", "standup", "--when", "2026-12-04 10:00")
    updates = logged("update_event")
    check("reschedule moves the earliest match", p.returncode == 0 and updates
          and flagof(updates[-1], "--eventId") == "e0"
          and p.stdout.strip() == "moved Early standup to 2026-12-04 10:00",
          repr((p.stdout, updates[-1:] if updates else [])))
    p = run("reschedule", "nobody", "--when", "2026-12-04 10:00")
    check("reschedule miss", p.returncode == 1
          and "no events matching" in p.stderr, repr(p.stderr))
    p = run("reschedule", "  ", "--when", "2026-12-04 10:00")
    check("reschedule empty guarded", p.returncode == 2, repr(p.stderr))
    p = run("reschedule", "Dentist", "--when", "someday")
    check("reschedule bad when", p.returncode == 2, repr(p.stderr))
    p = run("reschedule", "Dentist", "--when", "2026-12-04", "--dur",
            "999999999999999999999")
    check("reschedule huge dur is usage", p.returncode == 2 and p.stdout == ""
          and "runs past the calendar" in p.stderr
          and "Traceback" not in p.stderr, repr((p.stdout, p.stderr)))
    p = run("reschedule", "Dentist", "--when", "9999-12-31 23:30",
            "--dur", "120")
    check("reschedule past the calendar is usage",
          p.returncode == 2 and "runs past the calendar" in p.stderr
          and "Traceback" not in p.stderr, repr(p.stderr))
    p = run("reschedule", "Conference", "--when", "9999-12-31")
    check("reschedule all-day past the calendar is usage",
          p.returncode == 2 and "no room" in p.stderr
          and "Traceback" not in p.stderr, repr(p.stderr))
    reset_log()
    p = run("reschedule", "daily sync", "--when", "2026-12-04 19:00",
            "--series")
    updates = logged("update_event")
    check("reschedule series patches master", p.returncode == 0
          and updates and flagof(updates[-1], "--eventId") == "e8m"
          and flagof(updates[-1], "--startTime") ==
          "2026-12-04T19:00:00"
          and flagof(updates[-1], "--endTime") ==
          "2026-12-04T19:30:00",
          repr((p.stdout, updates[-1:] if updates else [])))
    reset_log()
    p = run("reschedule", "daily sync", "--when", "2026-12-04 19:00")
    updates = logged("update_event")
    check("reschedule one occurrence patches instance",
          p.returncode == 0 and updates
          and flagof(updates[-1], "--eventId") == "e8i",
          repr(updates[-1:] if updates else []))
    reset_log()
    p = run("reschedule", "dentist", "--when", "2026-12-04 10:00",
            "--series")
    check("reschedule series on single is usage", p.returncode == 2
          and p.stdout == "" and "does not repeat" in p.stderr
          and not logged("update_event"), repr((p.stdout, p.stderr)))

    # ---- to-dos: reading ----
    p = run("tasks", "list")
    check("tasks list text", p.returncode == 0 and p.stdout.splitlines() == [
        "2026-12-02  Water plants  [repeats]",
        "2026-12-03 09:00  File taxes",
        "2026-12-05  Pay rent",
        "due 2026-12-04  Rename the dog",
        "-  Buy milk",
        "-  Pack receipts"], repr(p.stdout))
    p = run("tasks", "list", "--json")
    data = json.loads(p.stdout)
    check("tasks list json", p.returncode == 0 and set(data) == {"tasks"}
          and set(data["tasks"][0]) == {"title", "when", "due", "list", "id",
                                        "done", "repeats", "parent"},
          p.stdout[:300])
    check("tasks list labels",
          [t["list"] for t in data["tasks"]] == ["Errands"] + ["My Tasks"] * 5,
          p.stdout[:300])
    check("tasks list parent", [t["parent"] for t in data["tasks"]][-1] == "t1"
          and data["tasks"][-1]["title"] == "Pack receipts", p.stdout[:400])
    p = run("--json", "tasks", "list")
    check("tasks json before command",
          p.returncode == 0 and json.loads(p.stdout)["tasks"], p.stderr)
    p = run("tasks", "list", "--all")
    check("tasks list all shows done last",
          p.returncode == 0 and p.stdout.splitlines()[-1] ==
          "[x] 2026-12-01  Old chore  [repeats]", repr(p.stdout))
    reset_log()
    p = run("tasks", "list")
    filters = {flagof(argv, "--filter") for argv in logged("list_tasks")}
    check("tasks list asks for open only", filters == {None}, repr(filters))
    reset_log()
    p = run("tasks", "list", "--all")
    filters = {flagof(argv, "--filter") for argv in logged("list_tasks")}
    check("tasks list all reads both states",
          filters == {None, '{"state": "COMPLETED"}'}, repr(filters))
    reset_log()
    p = run("tasks", "list", "--list", "Errands")
    filters = [flagof(argv, "--filter") for argv in logged("list_tasks")]
    check("tasks list one list", p.returncode == 0
          and p.stdout.splitlines() == ["2026-12-02  Water plants  [repeats]"]
          and filters == ['{"taskListId": "l2"}'], repr((p.stdout, filters)))
    p = run("tasks", "list", "--list", "")
    check("empty task list rejected",
          p.returncode == 2 and "--list needs a name" in p.stderr,
          repr(p.stderr))
    p = run("--cal", "Family", "tasks", "list")
    check("cal does not apply to tasks",
          p.returncode == 2 and "does not apply" in p.stderr, repr(p.stderr))

    # ---- to-dos: writing ----
    reset_log()
    p = run("tasks", "add", "Call mom", "--for", "2026-12-04 18:00")
    check("tasks add text",
          p.returncode == 0 and p.stdout.strip() == "added Call mom",
          repr(p.stdout))
    creates = logged("create_task")
    check("tasks add flags", creates
          and flagof(creates[-1], "--title") == "Call mom"
          and flagof(creates[-1], "--scheduledDate") == "2026-12-04"
          and flagof(creates[-1], "--scheduledTime") == "18:00:00"
          and flagof(creates[-1], "--timeZone") == ZONE
          and flagof(creates[-1], "--taskListId") is None,
          repr(creates[-1:] if creates else []))
    p = run("tasks", "add", "Call mom", "--for", "2026-12-04 18:00", "--json")
    check("tasks add json", p.returncode == 0 and json.loads(p.stdout) == {
        "ok": True, "id": "new-t", "output": "added Call mom"}, p.stdout)
    reset_log()
    p = run("tasks", "add", "Pay rent", "--due", "2026-12-09",
            "--list", "Errands")
    creates = logged("create_task")
    check("tasks add due by", p.returncode == 0 and creates
          and flagof(creates[-1], "--deadlineDate") == "2026-12-09"
          and flagof(creates[-1], "--taskListId") == "l2"
          and flagof(creates[-1], "--scheduledDate") is None
          and flagof(creates[-1], "--timeZone") == ZONE,
          repr(creates[-1:] if creates else []))
    reset_log()
    p = run("tasks", "add", "Browse")
    creates = logged("create_task")
    check("tasks add plain", p.returncode == 0 and creates
          and flagof(creates[-1], "--scheduledDate") is None
          and flagof(creates[-1], "--deadlineDate") is None,
          repr(creates[-1:] if creates else []))
    reset_log()
    p = run("tasks", "add", "Do taxes", "--for", "2026-12-04", "--due",
            "2026-12-06")
    creates = logged("create_task")
    check("tasks add for and due together", p.returncode == 0 and creates
          and flagof(creates[-1], "--scheduledDate") == "2026-12-04"
          and flagof(creates[-1], "--deadlineDate") == "2026-12-06",
          repr((p.stdout, creates[-1:] if creates else [])))
    p = run("tasks", "add", "X", "--for", "next friday")
    check("tasks add bad for", p.returncode == 2, repr(p.stderr))
    p = run("tasks", "add", "X", "--due", "friday")
    check("tasks add bad due", p.returncode == 2, repr(p.stderr))
    p = run("tasks", "add", "  ")
    check("tasks add empty guarded",
          p.returncode == 2 and "non-empty" in p.stderr, repr(p.stderr))
    p = run("tasks", "add", "  ", "--json")
    check("tasks add usage json free", p.returncode == 2 and p.stdout == "",
          repr(p.stdout))

    reset_log()
    p = run("tasks", "complete", "file taxes")
    check("tasks complete text", p.returncode == 0 and p.stdout.strip() ==
          "completed 1 task(s) matching file taxes", repr(p.stdout))
    dones = logged("complete_task")
    check("tasks complete targets id", dones
          and flagof(dones[-1], "--taskId") == "t1", repr(dones[-1:]))
    p = run("tasks", "complete", "file taxes", "--json")
    check("tasks complete json", p.returncode == 0
          and json.loads(p.stdout)["completed"] == 1, p.stdout)
    p = run("tasks", "complete", "nothing")
    check("tasks complete miss", p.returncode == 1
          and "no tasks matching" in p.stderr, repr(p.stderr))

    reset_log()
    p = run("tasks", "delete", "buy milk")
    check("tasks delete text", p.returncode == 0 and p.stdout.strip() ==
          "deleted 1 task(s) matching buy milk", repr(p.stdout))
    deletes = logged("delete_task")
    check("tasks delete targets id", deletes
          and flagof(deletes[-1], "--taskId") == "t2"
          and not has(deletes[-1], "--deleteSeries"), repr(deletes[-1:]))
    p = run("tasks", "delete", "buy milk", "--json")
    check("tasks delete json", p.returncode == 0
          and json.loads(p.stdout)["deleted"] == 1, p.stdout)
    p = run("tasks", "delete", "nothing")
    check("tasks delete miss", p.returncode == 1
          and "no tasks matching" in p.stderr, repr(p.stderr))
    p = run("tasks", "delete", "buy milk", env_extra={"FAKE_MODE": "hitl"})
    check("tasks delete approval fails closed", p.returncode == 1
          and "approval" in p.stderr and "stdin is closed" in p.stderr
          and "gwscli tasks delete_task" in p.stderr, repr(p.stderr))

    reset_log()
    p = run("tasks", "delete", "old chore")
    updates = logged("update_task")
    deletes = logged("delete_task")
    check("tasks delete finished series leaves the series", p.returncode == 0
          and not updates and deletes
          and flagof(deletes[-1], "--taskId") == "t3"
          and not has(deletes[-1], "--deleteSeries"), repr(deletes[-1:]))

    reset_log()
    p = run("tasks", "delete", "water")
    updates = logged("update_task")
    deletes = logged("delete_task")
    check("tasks delete series ends the recurrence", p.returncode == 0
          and updates and has(updates[-1], "--updateSeries")
          and flagof(updates[-1], "--taskId") == "t4"
          and json.loads(flagof(updates[-1], "--recurrenceRule")) ==
          {"weeklySchedule": {}, "interval": 1, "endDate": "2026-12-02"},
          repr(updates[-1:] if updates else []))
    check("tasks delete series removes the occurrence", deletes
          and flagof(deletes[-1], "--taskId") == "t4-current"
          and not has(deletes[-1], "--deleteSeries"), repr(deletes[-1:]))
    check("tasks delete series says so", "ended 1 repeating series" in p.stdout,
          repr(p.stdout))
    p = run("tasks", "delete", "water", "--json")
    check("tasks delete series json", p.returncode == 0
          and json.loads(p.stdout)["ended"] == 1, p.stdout)

    reset_log()
    p = run("tasks", "reschedule", "buy milk", "--when", "2026-12-05 08:00")
    updates = logged("update_task")
    check("tasks reschedule text", p.returncode == 0 and p.stdout.strip() ==
          "moved Buy milk to 2026-12-05 08:00", repr(p.stdout))
    check("tasks reschedule flags", updates
          and flagof(updates[-1], "--taskId") == "t2"
          and flagof(updates[-1], "--scheduledDate") == "2026-12-05"
          and flagof(updates[-1], "--scheduledTime") == "08:00:00"
          and flagof(updates[-1], "--timeZone") == ZONE,
          repr(updates[-1:] if updates else []))
    reset_log()
    p = run("tasks", "reschedule", "file taxes", "--when", "2026-12-06",
            "--json")
    updates = logged("update_task")
    check("tasks reschedule day only", p.returncode == 0 and updates
          and flagof(updates[-1], "--scheduledDate") == "2026-12-06"
          and flagof(updates[-1], "--scheduledTime") is None
          and json.loads(p.stdout)["ok"] is True, repr(p.stdout))
    reset_log()
    p = run("tasks", "reschedule", "rename the dog", "--when", "2026-12-09")
    updates = logged("update_task")
    check("tasks reschedule keeps a deadline a deadline", p.returncode == 0
          and updates
          and flagof(updates[-1], "--deadlineDate") == "2026-12-09"
          and flagof(updates[-1], "--scheduledDate") is None
          and p.stdout.strip() ==
          "moved Rename the dog's deadline to 2026-12-09",
          repr((p.stdout, updates[-1:] if updates else [])))
    reset_log()
    p = run("tasks", "reschedule", "rename the dog", "--when", "2026-12-09 08:00")
    updates = logged("update_task")
    check("tasks reschedule deadline keeps the clock", p.returncode == 0
          and updates
          and flagof(updates[-1], "--deadlineDate") == "2026-12-09"
          and flagof(updates[-1], "--scheduledDate") == "2026-12-09"
          and flagof(updates[-1], "--scheduledTime") == "08:00:00",
          repr(updates[-1:] if updates else []))
    reset_log()
    p = run("tasks", "reschedule", "pay rent", "--when", "2026-12-12")
    updates = logged("update_task")
    check("tasks reschedule moves a to-do's deadline too", p.returncode == 0
          and updates
          and flagof(updates[-1], "--scheduledDate") == "2026-12-12"
          and flagof(updates[-1], "--deadlineDate") == "2026-12-12"
          and p.stdout.strip() == "moved Pay rent to 2026-12-12 and its deadline",
          repr((p.stdout, updates[-1:] if updates else [])))
    p = run("tasks", "reschedule", "nothing", "--when", "2026-12-06")
    check("tasks reschedule miss", p.returncode == 1
          and "no tasks matching" in p.stderr, repr(p.stderr))
    p = run("tasks", "reschedule", "buy milk", "--when", "later")
    check("tasks reschedule bad when", p.returncode == 2, repr(p.stderr))

    # ---- backend failures ----
    p = run("today", env_extra={"FAKE_MODE": "unauth"})
    check("unauth text", p.returncode == 1 and "auth login calendar" in p.stderr,
          repr(p.stderr))
    p = run("today", "--json", env_extra={"FAKE_MODE": "unauth"})
    check("unauth json", p.returncode == 1
          and "auth login calendar" in json.loads(p.stdout)["error"], p.stdout)
    p = run("tasks", "list", env_extra={"FAKE_MODE": "unauth"})
    check("unauth names the tasks service",
          p.returncode == 1 and "auth login tasks" in p.stderr, repr(p.stderr))
    p = run("today", env_extra={"FAKE_MODE": "malformed"})
    check("malformed",
          p.returncode == 1 and "malformed" in p.stderr, repr(p.stderr))
    p = run("today", env_extra={"FAKE_MODE": "nonzero"})
    check("non-zero", p.returncode == 1 and "boom" in p.stderr, repr(p.stderr))
    p = run("today", env_extra={"FAKE_MODE": "dlp"})
    check("dlp block is an error", p.returncode == 1
          and "blocked by policy" in p.stderr and p.stdout == "",
          repr((p.stdout, p.stderr)))
    p = run("tasks", "list", "--json", env_extra={"FAKE_MODE": "dlp_json"})
    check("blocked read never reads as empty", p.returncode == 1
          and "blocked this by policy" in json.loads(p.stdout)["error"],
          p.stdout)
    p = run("tasks", "list", "--json", env_extra={"FAKE_MODE": "empty"})
    check("empty payload is an error, not an empty list", p.returncode == 1
          and json.loads(p.stdout).get("error"), p.stdout)
    p = run("tasks", "list", env_extra={"FAKE_MODE": "empty"})
    check("empty payload says why", p.returncode == 1
          and "returned no taskLists" in p.stderr, repr(p.stderr))
    p = run("tasks", "list", env_extra={"FAKE_SLOW": "1", "LIFE_TIMEOUT": "1"})
    check("timeout", p.returncode == 1 and "timed out after 1s" in p.stderr,
          repr(p.stderr))
    env = dict(os.environ, GWSCLI="/nonexistent-gwscli", LIFE_NOW=FROZEN)
    proc = subprocess.run([sys.executable, LIFE, "today"],
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, timeout=60, env=env, cwd=HERE)
    check("missing binary", proc.returncode == 1
          and ("not installed" in proc.stderr or "could not run" in proc.stderr),
          repr(proc.stderr))

    print()
    if FAILURES:
        print("%d failures: %s" % (len(FAILURES), ", ".join(FAILURES)))
        return 1
    print("all life tests passed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        if TMP:
            shutil.rmtree(TMP, ignore_errors=True)
