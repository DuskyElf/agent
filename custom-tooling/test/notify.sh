#!/usr/bin/env bash
# The completion daemon: `threads notify-me` against a fake T3 endpoint.
#
# The service's daemon runs over a stub world on its own registry directory,
# and every CLI line is asserted against the frozen answer in
# goldens/notify.json (ids and stamps normalised away). The firing checks
# run against the daemon with a 0.2 s tick; the grace stays at 120 s and
# the test fakes the clock by planting old monotonic stamps in the registry.
#
# A planted registry only reaches the loop through a restart: a daemon whose
# registry holds nothing armed sleeps with no timeout, exactly like the Python
# one. Plant while the daemon is stopped, then start it.
#
# Nothing here needs the network, the real token or the real registry: the
# stub answers on 127.0.0.1 and every state directory is under $NT.

NCLI="$PWD/custom-tooling/bin/custom-tooling"
NT=$(mktemp -d)
NTSDIR="$NT/ts"
NOTIFY_GOLDEN="$AGENT/custom-tooling/test/goldens/notify.json"
NTS_STATE="$NT/state"
NWORLD="$NT/world.json"
NSTUB=""
NTS_PID=""

nstop() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null && kill "$1" 2>/dev/null
  [ -n "$1" ] && for _ in $(seq 1 30); do kill -0 "$1" 2>/dev/null || return 0; sleep 0.1; done
  [ -n "$1" ] && kill -9 "$1" 2>/dev/null
  return 0
}

nwait_socket() {
  for _ in $(seq 1 80); do [ -S "$1" ] && return 0; sleep 0.1; done
  return 1
}

nwait_until() {
  for _ in $(seq 1 60); do eval "$1" && return 0; sleep 0.1; done
  return 1
}

nts() { CUSTOM_TOOLING_STATE_DIR="$NTS_STATE" THREADS_NOTIFY_STATE_DIR="$NTSDIR" "$NCLI" "$@"; }
nregs() {
  python3 -c 'import json,sys
try:
    print(len(json.load(open(sys.argv[1]))["registrations"]))
except (OSError, ValueError, KeyError):
    print(0)' "$1/notify.json"
}
nfirst() {
  python3 -c 'import json,sys
try:
    registrations = json.load(open(sys.argv[1]))["registrations"]
except (OSError, ValueError, KeyError):
    registrations = []
print(json.dumps(registrations[0].get(sys.argv[2])) if registrations else "")' "$1/notify.json" "$2"
}

# The ids and stamps are the only random or moving parts of a CLI line.
nnormalize() {
  sed -E 's/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z/TIME/g; s/\b[0-9a-f]{8}\b/ID/g; s/^THREAD_NOTIFY_ID=.*/THREAD_NOTIFY_ID=ID/' <<<"$1"
}

# One stub world at a time, rewritten between ticks like a run finishing.
nworld() {
  python3 - "$NWORLD" "$1" <<'PY'
import json, sys

path, mode = sys.argv[1], sys.argv[2]
home = "mcp:thread:home:"


def thread(name, title, status, run, settled=False, snoozed=False):
    return {
        "threadId": home + name,
        "title": title,
        "status": status,
        "settled": settled,
        "snoozed": snoozed,
        "latestRunId": run,
        "link": "t3-thread://homelab/" + name,
    }


def items(name, text, run, assistant=True):
    entry = [{"type": "user_message", "text": "do the work", "runId": run}]
    if assistant:
        entry.append({"type": "assistant_message", "text": text, "runId": run})
    return {home + name: entry}


world = {"links": ["asus"], "down": [], "threads": {"homelab": [], "asus": []}, "items": {}}
if mode in ("running", "completed", "recovered"):
    status = {"running": "running", "completed": "completed", "recovered": "running"}[mode]
    world["threads"]["homelab"] = [thread("RUN00001", "the watched run", status, "run-1")]
    world["items"] = items("RUN00001", "the first answer", "run-1")
elif mode == "homelab-down":
    world["down"] = ["homelab"]
elif mode == "ambiguous":
    world["threads"]["homelab"] = [
        thread("AMB00001", "alpha job", "idle", "run-a"),
        thread("AMB00002", "beta job", "idle", "run-b"),
    ]
elif mode == "idle-same":
    world["threads"]["homelab"] = [thread("IDLE0001", "the idle run", "idle", "run-9")]
    world["items"] = items("IDLE0001", "run nine answer", "run-9")
elif mode == "idle-new":
    world["threads"]["homelab"] = [thread("IDLE0001", "the idle run", "idle", "run-3")]
    world["items"] = items("IDLE0001", "run three answer", "run-3")
elif mode == "botnotify":
    world["threads"]["homelab"] = [thread("RUN00001", "the watched run", "completed", "run-1")]
    world["items"] = items("RUN00001", "verdict ready " + "x" * 300, "run-1")
elif mode == "idle-new-silent":
    world["threads"]["homelab"] = [thread("IDLE0002", "the silent run", "idle", "run-5")]
    world["items"] = items("IDLE0002", "", "run-5", assistant=False)
json.dump(world, open(path, "w"))
PY
}

# A registration as the daemon writes it, with the clock moved back `age`
# seconds. `miss_age` adds the missing-target stamp the same way.
nplant() {
  python3 - "$@" <<'PY'
import json, os, sys, time

directory = sys.argv[1]
fields = dict(pair.split("=", 1) for pair in sys.argv[2:])
record = {
    "id": "planted0",
    "target": "RUN00001",
    "command": "echo planted",
    "state": "armed",
    "waitForWorking": False,
    "seenWorking": False,
    "createdAt": "2026-12-10T00:00:00.000Z",
    "createdMonotonic": time.monotonic() - float(fields.pop("age", "500")),
    "token": fields.pop("token", None),
    "lastError": None,
}
for name in ("waitForWorking", "seenWorking"):
    if name in fields:
        record[name] = fields.pop(name) == "1"
miss_age = fields.pop("miss_age", None)
if miss_age is not None:
    record["notFoundSince"] = "2026-12-10T00:00:00.000Z"
    record["notFoundSinceMono"] = time.monotonic() - float(miss_age)
if "baselineRunId" in fields:
    record["baselineRunId"] = fields.pop("baselineRunId")
record.update(fields)
os.makedirs(directory, mode=0o700, exist_ok=True)
path = os.path.join(directory, "notify.json")
try:
    with open(path) as handle:
        payload = json.load(handle)
except (OSError, ValueError):
    payload = {"version": 1, "registrations": []}
payload["registrations"] = [item for item in payload["registrations"] if item.get("id") != record["id"]]
payload["registrations"].append(record)
with open(path, "w") as handle:
    json.dump(payload, handle, indent=2)
    handle.write("\n")
PY
}

nclaim() {
  python3 - "$@" <<'PY'
import json, os, sys

directory = sys.argv[1]
fields = dict(pair.split("=", 1) for pair in sys.argv[2:])
claim = {
    "token": fields["token"],
    "spawned": fields.get("spawned") == "1",
    "started": fields.get("started") == "1",
    "pid": int(fields["pid"]) if fields.get("pid") else None,
    "command": fields.get("command", "echo planted"),
}
os.makedirs(directory, mode=0o700, exist_ok=True)
with open(os.path.join(directory, "notify-" + fields["id"] + ".claim"), "w") as handle:
    json.dump(claim, handle)
PY
}

nreset() {
  mkdir -p "$1"
  chmod 700 "$1"
  printf '{\n  "version": 1,\n  "registrations": []\n}\n' >"$1/notify.json"
  chmod 600 "$1/notify.json"
  rm -f "$1"/notify-*.claim
}

# One raw request on a daemon's socket, for the replies no CLI verb reaches.
nraw() {
  SOCK="$1" node -e 'const net = require("net");
const socket = net.createConnection(process.env.SOCK);
let buffer = "";
socket.on("connect", () => socket.write(process.argv[1] + "\n"));
socket.on("data", (chunk) => {
  buffer += chunk;
  if (buffer.includes("\n")) {
    process.stdout.write(buffer);
    socket.end();
  }
});' "$2"
}

# Every CLI assertion: the service's CLI on its daemon, normalised only for
# ids and stamps, against the frozen answer.
nslug() { printf '%s' "$1" | tr -cs 'A-Za-z0-9' '-' | sed 's/^-*//;s/-*$//'; }
ncheck() {
  local name="$1"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi

  shift
  local ts_out ts_code ts_err
  ts_out=$(nts threads notify-me "$@" 2>"$NT/ts-err"); ts_code=$?
  ts_err=$(cat "$NT/ts-err")
  nnormalize "$ts_out" | sed -e "s|$NT|__NT__|g" >"$NT/g.out"
  nnormalize "$ts_err" | sed -e "s|$NT|__NT__|g" >"$NT/g.err"
  local mode=check
  [ -n "${CT_RECORD_GOLDEN:-}" ] && mode=record
  # nnormalize strips trailing newlines through the pipe; record and check
  # both see that same text.
  if node "$CT_GOLDEN_PY" "$mode" "$NOTIFY_GOLDEN" "notify-$(nslug "$name")" "$ts_code" "$NT/g.out" "$NT/g.err" >"$NT/g.log" 2>&1; then
    pass "$name"
  else
    fail "$name" "code=$ts_code out=[$ts_out] err=[$ts_err] $(head -2 "$NT/g.log" | tr '\n' ' ')"
  fi
}

# The stub and the daemon.
NPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
nworld running
node "$AGENT/custom-tooling/test/stubs/notify-server.ts" "$NPORT" "$NWORLD" >"$NT/stub.log" 2>&1 &
NSTUB=$!
sleep 0.5
kill -0 "$NSTUB" 2>/dev/null || fail "notify stub started" "stub died: $(cat "$NT/stub.log")"

mkdir -p "$NT/home/.pi/user/t3mcp"
printf '{"url": "http://127.0.0.1:%s", "token": "stub-fake-bearer-notify"}' "$NPORT" >"$NT/home/.pi/user/t3mcp/config.json"
nstart_ts() {
  rm -f "$NTS_STATE/custom-tooling.sock" "$NTSDIR/notify.sock"
  CUSTOM_TOOLING_STATE_DIR="$NTS_STATE" THREADS_NOTIFY_STATE_DIR="$NTSDIR" CUSTOM_TOOLING_NOTIFY_POLL=0.2 \
    T3_MCP_URL="http://127.0.0.1:$NPORT" T3_MCP_BEARER_TOKEN="stub-fake-bearer-notify" \
    node "$AGENT/custom-tooling/src/service.ts" >"$NT/ts-run.log" 2>&1 &
  NTS_PID=$!
  nwait_socket "$NTS_STATE/custom-tooling.sock" && nwait_socket "$NTSDIR/notify.sock"
}

# A stub discord socket for structured bot notify posts. The service
# starts below inherit DISCORD_STATE, so bot-cli sends land here.
NDISC="$NT/disc"
NDSTUB=""
mkdir -p "$NDISC"
printf '%s' '{"channels":{"55":{"bots":["bots"],"kind":"bot","name":"bots"}},"bots":{"bots":{"display_name":"bots","project":"proj","title":"bots","idle_seconds":600,"thread_id":"mcp:thread:home:BOT00001"},"superbot":{"display_name":"superbot","project":"proj","title":"superbot","idle_seconds":600,"thread_id":"mcp:thread:home:BOT00003"}}}' >"$NDISC/routes.json"
printf '%s' '{"channels":{"55":{"bots":"https://discord.com/api/webhooks/901/tok-901"}},"names":{}}' >"$NDISC/webhooks.json"
DISCORD_STATE="$NDISC" node "$AGENT/custom-tooling/test/stubs/discord-service.ts" "$NT/disc-stub.log" >"$NT/disc-stub.out" 2>&1 &
NDSTUB=$!
for _ in $(seq 1 60); do [ -S "$NDISC/ipc.sock" ] && break; sleep 0.1; done
if [ -S "$NDISC/ipc.sock" ]; then pass "notify discord stub starts"; else fail "notify discord stub starts" "no socket: $(cat "$NT/disc-stub.out")"; fi
export DISCORD_STATE="$NDISC"

nreset "$NTSDIR"
mkdir -p "$NTS_STATE"
nstart_ts
if [ -S "$NTSDIR/notify.sock" ] && [ -S "$NTS_STATE/custom-tooling.sock" ]; then
  pass "notify daemon started"
else
  fail "notify daemon started" "ts=$(cat "$NT/ts-run.log")"
fi
NSOCK_MODE=$(stat -c %a "$NTSDIR/notify.sock" 2>/dev/null)
[ "$NSOCK_MODE" = "600" ] && pass "notify socket is 0600" || fail "notify socket is 0600" "got $NSOCK_MODE"

# Any argument at all. This one cannot be a parity check: the Python main()
# is called without argv, so its argument refusal is unreachable and the
# Python binary ignores the argument and tries to serve. The service keeps
# the refusal the source and the audit describe.
NREF_TS=$(nts threads-notify-service zzz 2>&1)
NREF_TS_CODE=$?
if [ "$NREF_TS" = "threads-notify-service takes no arguments" ] && [ "$NREF_TS_CODE" = "2" ]; then
  pass "notify daemon takes no arguments"
else
  fail "notify daemon takes no arguments" "code=$NREF_TS_CODE out=[$NREF_TS]"
fi

# Usage, help and the empty list: frozen words, stream and status.
NTHELP=$(nts threads notify-me -h 2>&1); NTHELP_CODE=$?
printf '%s' "$NTHELP" >"$NT/g.out.raw"
printf '%s' "" >"$NT/g.err.raw"
sed -e "s|$NT|__NT__|g" "$NT/g.out.raw" >"$NT/g.out"
: >"$NT/g.err"
_gmode=check; [ -n "${CT_RECORD_GOLDEN:-}" ] && _gmode=record
node "$CT_GOLDEN_PY" "$_gmode" "$NOTIFY_GOLDEN" "notify-notify-me-help" "$NTHELP_CODE" "$NT/g.out" "$NT/g.err" >"$NT/g.log" 2>&1 && pass "notify-me --help" || fail "notify-me --help" "$(head -2 "$NT/g.log" | tr '\n' ' ')"
ncheck "notify-me bad flag" --bogus
ncheck "notify-me needs id"
ncheck "notify-me cancel needs value" --cancel
ncheck "notify-me needs a command" AAA11111
ncheck "notify-me separator with no command" AAA11111 --
ncheck "notify-me reserved option after id" AAA11111 --list
ncheck "notify-me list with id" --list AAA11111
ncheck "notify-me list with cancel" --list --cancel x
ncheck "notify-me cancel with command" --cancel x AAA11111
ncheck "notify-me list empty" --list
for NPROBE in '{"op":"frobnicate"}' '{"op":"cancel","id":""}' '{"op":"register","target":"AAA","command":"  "}' \
  '{"op":"register","target":"","command":"x"}'; do
  NRAW_TS=$(nraw "$NTSDIR/notify.sock" "$NPROBE")
  printf '%s' "$NRAW_TS" | sed -e "s|$NT|__NT__|g" >"$NT/g.out"
  : >"$NT/g.err"
  _gmode=check; [ -n "${CT_RECORD_GOLDEN:-}" ] && _gmode=record
  node "$CT_GOLDEN_PY" "$_gmode" "$NOTIFY_GOLDEN" "notify-socket-$(nslug "$NPROBE")" 0 "$NT/g.out" "$NT/g.err" >"$NT/g.log" 2>&1 &&
    pass "notify socket $NPROBE" || fail "notify socket $NPROBE" "ts=[$NRAW_TS] $(head -2 "$NT/g.log" | tr '\n' ' ')"
done
ncheck "notify-me unknown cancel" --cancel zzz
ncheck "notify-me empty id" "" -- echo hi

# A daemon that answers nothing: one refusal. The service
# instance below serves no daemon (a scratch state dir with no
# THREADS_NOTIFY_STATE_DIR), and a home with no watcher directory leaves the
# client with nowhere to connect.
NDOWN_HOME="$NT/down-home"
NDOWN_STATE="$NT/down-state"
mkdir -p "$NDOWN_STATE" "$NDOWN_HOME"
HOME="$NDOWN_HOME" CUSTOM_TOOLING_STATE_DIR="$NDOWN_STATE" node "$AGENT/custom-tooling/src/service.ts" >"$NT/down.log" 2>&1 &
NDOWN_PID=$!
nwait_socket "$NDOWN_STATE/custom-tooling.sock"
NODAEMON_TS=$(CUSTOM_TOOLING_STATE_DIR="$NDOWN_STATE" "$NCLI" threads notify-me --list 2>&1)
NODAEMON_TS_CODE=$?
printf '%s' "$NODAEMON_TS" | sed -e "s|$NT|__NT__|g" >"$NT/g.out"
: >"$NT/g.err"
_gmode=check; [ -n "${CT_RECORD_GOLDEN:-}" ] && _gmode=record
if node "$CT_GOLDEN_PY" "$_gmode" "$NOTIFY_GOLDEN" "notify-daemon-down" "$NODAEMON_TS_CODE" "$NT/g.out" "$NT/g.err" >"$NT/g.log" 2>&1; then
  pass "notify daemon down refusal"
else
  fail "notify daemon down refusal" "code=$NODAEMON_TS_CODE out=[$NODAEMON_TS] $(head -2 "$NT/g.log" | tr '\n' ' ')"
fi
nstop "$NDOWN_PID"

# A scratch service instance with no THREADS_NOTIFY_STATE_DIR must not arm
# the live registry; it says so and leaves its home directory alone.
NSCRATCH="$NT/scratch-state"
NSCRATCH_HOME="$NT/scratch-home"
mkdir -p "$NSCRATCH" "$NSCRATCH_HOME"
HOME="$NSCRATCH_HOME" CUSTOM_TOOLING_STATE_DIR="$NSCRATCH" node "$AGENT/custom-tooling/src/service.ts" >"$NT/scratch.log" 2>&1 &
NSCRATCH_PID=$!
nwait_socket "$NSCRATCH/custom-tooling.sock"
nwait_until "grep -q 'threads-notify: off: a scratch state dir needs THREADS_NOTIFY_STATE_DIR' '$NT/scratch.log'"
if grep -q "threads-notify: off: a scratch state dir needs THREADS_NOTIFY_STATE_DIR" "$NT/scratch.log" &&
  [ ! -e "$NSCRATCH_HOME/.pi/agent/.tmp/threads/notify.sock" ]; then
  pass "scratch service leaves the live registry alone"
else
  fail "scratch service leaves the live registry alone" "log=$(cat "$NT/scratch.log")"
fi
nstop "$NSCRATCH_PID"

# Register, list and cancel: the ids and stamps are the only moving parts.
NREG_TS=$(nts threads notify-me AAA11111 -- 'echo hi' 2>&1); NREG_TS_CODE=$?
nnormalize "$NREG_TS" | sed -e "s|$NT|__NT__|g" >"$NT/g.out"
: >"$NT/g.err"
_gmode=check; [ -n "${CT_RECORD_GOLDEN:-}" ] && _gmode=record
node "$CT_GOLDEN_PY" "$_gmode" "$NOTIFY_GOLDEN" "notify-notify-me-register" "$NREG_TS_CODE" "$NT/g.out" "$NT/g.err" >"$NT/g.log" 2>&1 &&
  pass "notify-me register" || fail "notify-me register" "code=$NREG_TS_CODE out=[$NREG_TS] $(head -2 "$NT/g.log" | tr '\n' ' ')"
[[ "$NREG_TS" =~ ^registered\ completion\ notification\ [0-9a-f]{8}\ for\ AAA11111$ ]] &&
  pass "notify-me register line shape" || fail "notify-me register line shape" "got [$NREG_TS]"
NTS_ID=$(nts threads notify-me --list | awk '{print $1}' | head -1)
if [ "$(nts threads notify-me --list | tail -1 | awk '{print $2, $3}')" = "AAA11111 armed" ]; then
  pass "notify-me list row"
else
  fail "notify-me list row" "ts=[$(nts threads notify-me --list)]"
fi
NLIST_TS=$(nts threads notify-me --list)
[[ "$NLIST_TS" == *"echo hi"* ]] && fail "notify-me list hides commands" "command printed: $NLIST_TS" || pass "notify-me list hides commands"
NREG_MODE=$(stat -c %a "$NTSDIR/notify.json" 2>/dev/null)
[ "$NREG_MODE" = "600" ] && pass "notify registry is 0600" || fail "notify registry is 0600" "got $NREG_MODE"
NCANCEL_TS=$(nts threads notify-me --cancel "$NTS_ID" 2>&1); NCANCEL_TS_CODE=$?
nnormalize "$NCANCEL_TS" | sed -e "s|$NT|__NT__|g" >"$NT/g.out"
: >"$NT/g.err"
_gmode=check; [ -n "${CT_RECORD_GOLDEN:-}" ] && _gmode=record
node "$CT_GOLDEN_PY" "$_gmode" "$NOTIFY_GOLDEN" "notify-notify-me-cancel" "$NCANCEL_TS_CODE" "$NT/g.out" "$NT/g.err" >"$NT/g.log" 2>&1 &&
  pass "notify-me cancel" || fail "notify-me cancel" "code=$NCANCEL_TS_CODE out=[$NCANCEL_TS] $(head -2 "$NT/g.log" | tr '\n' ' ')"
[ "$(nregs "$NTSDIR")" = "0" ] && pass "notify-me cancel removed it" || fail "notify-me cancel removed it" "registry still has $(nregs "$NTSDIR")"
[ "$(nts threads notify-me --list)" = "no completion notifications" ] && pass "notify-me list after cancel" || fail "notify-me list after cancel" "got [$(nts threads notify-me --list)]"

# A `--` anywhere turns off the reserved-word check, and only one is dropped:
# argparse's REMAINDER reads the rest of the line as the command. These
# register, so they go after the empty-list checks.
ncheck "notify-me reserved option with separator" AAA11111 --list --
ncheck "notify-me cancel reserved with separator" AAA11111 --cancel -- x
ncheck "notify-me separator before id" -- AAA11111 --list --

# The id can arrive on stdin, the way every threads verb reads `-`.
NSTDIN_TS=$(printf 'AAA11111\n' | nts threads notify-me - -- echo hi 2>&1); NSTDIN_TS_CODE=$?
nnormalize "$NSTDIN_TS" | sed -e "s|$NT|__NT__|g" >"$NT/g.out"
: >"$NT/g.err"
_gmode=check; [ -n "${CT_RECORD_GOLDEN:-}" ] && _gmode=record
node "$CT_GOLDEN_PY" "$_gmode" "$NOTIFY_GOLDEN" "notify-notify-me-id-from-stdin" "$NSTDIN_TS_CODE" "$NT/g.out" "$NT/g.err" >"$NT/g.log" 2>&1 &&
  pass "notify-me id from stdin" || fail "notify-me id from stdin" "code=$NSTDIN_TS_CODE out=[$NSTDIN_TS] $(head -2 "$NT/g.log" | tr '\n' ' ')"

# Two ids that share a prefix: whichever matches more than one is ambiguous.
# The registry is planted with the daemon stopped, so no tick can rewrite
# it under the plant.
nstop_ts() { nstop "$NTS_PID"; }
nstop_ts
nreset "$NTSDIR"
nplant "$NTSDIR" id=aaa11111aaaaaaaaaaaaaaaaaaaaaaaa target=AAA
nplant "$NTSDIR" id=aaa22222bbbbbbbbbbbbbbbbbbbbbbbb target=AAA
nstart_ts
ncheck "notify-me cancel ambiguous" --cancel aaa

# A finished run fires once, into a file, with the message on stdin and the
# THREAD_* environment `threads notify-me` promises.
NRUN="$NT/run"
mkdir -p "$NRUN"
nstop_ts
nworld completed
nreset "$NTSDIR"
nstart_ts
rm -f "$NRUN/out" "$NRUN/env"
nts threads notify-me RUN00001 -- "cat > '$NRUN/out'; env | grep '^THREAD_' | sort > '$NRUN/env'" >"$NT/reg-out" 2>&1
if nwait_until "[ -s '$NRUN/env' ]"; then
  pass "notify fires on a finished thread"
else
  fail "notify fires on a finished thread" "no env file; daemon log: $(cat "$NT/ts-run.log")"
fi
[ "$(cat "$NRUN/out" 2>/dev/null)" = "the first answer" ] &&
  pass "final message on stdin" || fail "final message on stdin" "got [$(cat "$NRUN/out" 2>/dev/null)]"
NEXPECT_ENV="THREAD_ID=mcp:thread:home:RUN00001
THREAD_LINK=t3-thread://homelab/RUN00001
THREAD_MACHINE=homelab
THREAD_RUN_ID=run-1
THREAD_STATUS=completed
THREAD_TITLE=the watched run"
if diff <(grep -v '^THREAD_NOTIFY_ID=' "$NRUN/env") <(printf '%s\n' "$NEXPECT_ENV") >/dev/null 2>&1; then
  pass "THREAD_* environment"
else
  fail "THREAD_* environment" "got $(tr '\n' ' ' <"$NRUN/env")"
fi
grep -q "^THREAD_NOTIFY_ID=[0-9a-f]\{32\}$" "$NRUN/env" && pass "THREAD_NOTIFY_ID is the registration" ||
  fail "THREAD_NOTIFY_ID is the registration" "got $(grep THREAD_NOTIFY_ID "$NRUN/env")"
[ "$(nregs "$NTSDIR")" = "0" ] && pass "fired registration is gone" || fail "fired registration is gone" "registry has $(nregs "$NTSDIR")"
sleep 1
[ "$(cat "$NRUN/out")" = "the first answer" ] && [ "$(ls "$NTSDIR"/notify-*.claim 2>/dev/null | wc -l)" = "0" ] &&
  pass "fired once, claim removed" || fail "fired once, claim removed" "claim files: $(ls "$NTSDIR" 2>/dev/null | tr '\n' ' ')"

# Structured bot notify: a channel post mentioning the bot, snippet only.
nworld running
nstop_ts
nreset "$NTSDIR"
nstart_ts
: >"$NT/disc-stub.log"
nts threads notify-me RUN00001 --notify-bot bots >/dev/null 2>&1
nworld botnotify
if nwait_until "grep -q '@bots homelab/RUN00001' '$NT/disc-stub.log'"; then
  pass "bot notify posts a mention in the bot channel"
else
  fail "bot notify posts a mention in the bot channel" "stub log: $(cat "$NT/disc-stub.log" 2>/dev/null) daemon: $(tail -15 "$NT/ts-run.log")"
fi
python3 - "$NT/disc-stub.log" <<'PYEOF' && pass "bot notify snippet is short and carries the ref" || fail "bot notify snippet is short and carries the ref" "stub log mismatch"
import json, sys
texts = []
for line in open(sys.argv[1]):
    try:
        req = json.loads(line)
    except Exception:
        continue
    if req.get("op") == "send" and "@bots homelab/RUN00001" in str(req.get("text", "")):
        texts.append(req["text"])
text = texts[-1] if texts else ""
print(text[:200])
sys.exit(0 if text and text.startswith("@bots homelab/RUN00001 completed") and "t3-thread://" not in text and "mcp:" not in text and "x" * 200 not in text and len(text) < 320 else 1)
PYEOF
nwait_until "[ \"\$(nregs '$NTSDIR')\" = 0 ]"
[ "$(nregs "$NTSDIR")" = "0" ] && pass "bot notify registration is gone after firing" || fail "bot notify registration is gone after firing" "registry $(nregs "$NTSDIR")"

# A command that fails is logged once with its status and never retried.
nworld completed
rm -f "$NRUN/fail"
nts threads notify-me RUN00001 -- "echo once >> '$NRUN/fail'; exit 7" >/dev/null 2>&1
if nwait_until "grep -q 'notification .* exited 7' '$NT/ts-run.log'"; then
  pass "failed command is logged with its status"
else
  fail "failed command is logged with its status" "log: $(tail -3 "$NT/ts-run.log")"
fi
nwait_until "grep -q '^once$' '$NRUN/fail' 2>/dev/null"
nwait_until "[ \"\$(nregs '$NTSDIR')\" = 0 ]"
sleep 0.5
[ "$(grep -c '^once$' "$NRUN/fail" 2>/dev/null)" = "1" ] && [ "$(nregs "$NTSDIR")" = "0" ] &&
  pass "failed command is not retried" || fail "failed command is not retried" "ran $(grep -c '^once$' "$NRUN/fail" 2>/dev/null) times"

# A restart mid-flight: the command already started, so it must not start
# again, and the claim must not vanish with the registration.
nworld completed
rm -f "$NRUN/mid"
nts threads notify-me RUN00001 -- "echo start >> '$NRUN/mid'; sleep 2; echo done >> '$NRUN/mid'" >/dev/null 2>&1
nwait_until "grep -q '^start$' '$NRUN/mid' 2>/dev/null"
nstop_ts
nstart_ts
nwait_until "grep -q '^done$' '$NRUN/mid' 2>/dev/null"
sleep 0.5
if [ "$(grep -c '^start$' "$NRUN/mid" 2>/dev/null)" = "1" ] &&
  [ "$(grep -c '^done$' "$NRUN/mid" 2>/dev/null)" = "1" ] && [ "$(nregs "$NTSDIR")" = "0" ]; then
  pass "restart mid-flight fires once"
else
  fail "restart mid-flight fires once" "marker [$(tr '\n' ' ' <"$NRUN/mid" 2>/dev/null)] registry $(nregs "$NTSDIR")"
fi

# A restart after the claim but before the spawn: nothing ran, so the
# registration comes back and fires once.
nstop_ts
nworld completed
nreset "$NTSDIR"
rm -f "$NRUN/respawn"
nplant "$NTSDIR" id=beef0001beef0001beef0001beef0001 target=RUN00001 state=firing token=feedface age=3 \
  command="echo respawned >> '$NRUN/respawn'"
nclaim "$NTSDIR" id=beef0001beef0001beef0001beef0001 token=feedface spawned=0
nstart_ts
nwait_until "grep -q '^respawned$' '$NRUN/respawn' 2>/dev/null"
nwait_until "[ \"\$(nregs '$NTSDIR')\" = 0 ]"
if [ "$(grep -c '^respawned$' "$NRUN/respawn" 2>/dev/null)" = "1" ] && [ "$(nregs "$NTSDIR")" = "0" ]; then
  pass "restart before spawn re-arms and fires once"
else
  fail "restart before spawn re-arms and fires once" "ran [$(cat "$NRUN/respawn" 2>/dev/null)] registry $(nregs "$NTSDIR")"
fi

# A claim whose child is still alive is left for that child, file included,
# so a second restart cannot fire it again.
nstop_ts
nworld running
nreset "$NTSDIR"
nplant "$NTSDIR" id=beef0002beef0002beef0002beef0002 target=RUN00001 state=firing token=cafebabe age=3
nclaim "$NTSDIR" id=beef0002beef0002beef0002beef0002 token=cafebabe spawned=1 pid=$$
nstart_ts
sleep 0.8
if [ "$(nfirst "$NTSDIR" state)" = '"firing"' ] && [ -f "$NTSDIR/notify-beef0002beef0002beef0002beef0002.claim" ]; then
  pass "a live child keeps its claim"
else
  fail "a live child keeps its claim" "state $(nfirst "$NTSDIR" state) files $(ls "$NTSDIR" | tr '\n' ' ')"
fi

# A second instance on the same directory finds the socket taken and stops
# before it reads or writes the registry the live daemon owns.
NREG_SUM=$(sha1sum "$NTSDIR/notify.json" | cut -d' ' -f1)
CUSTOM_TOOLING_STATE_DIR="$NT/second-state" THREADS_NOTIFY_STATE_DIR="$NTSDIR" CUSTOM_TOOLING_NOTIFY_POLL=0.2 \
  T3_MCP_URL="http://127.0.0.1:$NPORT" T3_MCP_BEARER_TOKEN="stub-fake-bearer-notify" \
  node "$AGENT/custom-tooling/src/service.ts" >"$NT/second.log" 2>&1 &
NSECOND_PID=$!
# Its own tool socket binding comes right before the watcher's refusal in one
# listen callback, so wait for both: a fixed second outlasts a cold start of
# service.ts now that the Discord component loads with it.
nwait_socket "$NT/second-state/custom-tooling.sock"
nwait_until "grep -q 'already running at' '$NT/second.log'"
if grep -q "threads-notify: already running at $NTSDIR/notify.sock" "$NT/second.log" &&
  [ "$(sha1sum "$NTSDIR/notify.json" | cut -d' ' -f1)" = "$NREG_SUM" ] &&
  [ -f "$NTSDIR/notify-beef0002beef0002beef0002beef0002.claim" ] &&
  [ "$(nts threads notify-me --list | wc -l)" = "1" ]; then
  pass "a second instance leaves the served registry alone"
else
  fail "a second instance leaves the served registry alone" "log=$(cat "$NT/second.log") files=$(ls "$NTSDIR" | tr '\n' ' ')"
fi
nstop "$NSECOND_PID"

# A dispatched run never seen working: the same run id means the dispatch
# went nowhere and the registration is dropped without spawning anything.
nstop_ts
nworld idle-same
nreset "$NTSDIR"
rm -f "$NRUN/stale"
nplant "$NTSDIR" id=cafe0001cafe0001cafe0001cafe0001 target=IDLE0001 state=armed waitForWorking=1 baselineRunId=run-9 \
  command="echo stale >> '$NRUN/stale'"
nstart_ts
nwait_until "[ \"\$(nregs '$NTSDIR')\" = 0 ]"
sleep 0.4
if [ "$(nregs "$NTSDIR")" = "0" ] && [ ! -e "$NRUN/stale" ] &&
  grep -q "dispatch went nowhere, thread never ran, dropping" "$NT/ts-run.log"; then
  pass "unchanged run id is dropped"
else
  fail "unchanged run id is dropped" "registry $(nregs "$NTSDIR") log $(tail -2 "$NT/ts-run.log")"
fi

# A different run id means a run began since: fire with that run's text.
nstop_ts
nworld idle-new
nreset "$NTSDIR"
rm -f "$NRUN/new"
nplant "$NTSDIR" id=cafe0002cafe0002cafe0002cafe0002 target=IDLE0001 state=armed waitForWorking=1 baselineRunId=run-9 \
  command="cat > '$NRUN/new'"
nstart_ts
nwait_until "[ -s '$NRUN/new' ]"
nwait_until "[ \"\$(nregs '$NTSDIR')\" = 0 ]"
if [ "$(cat "$NRUN/new" 2>/dev/null)" = "run three answer" ] && [ "$(nregs "$NTSDIR")" = "0" ]; then
  pass "changed run id fires with the new run's text"
else
  fail "changed run id fires with the new run's text" "stdin [$(cat "$NRUN/new" 2>/dev/null)] registry $(nregs "$NTSDIR")"
fi

# A changed run id with no assistant text still fires, with empty stdin.
nstop_ts
nworld idle-new-silent
nreset "$NTSDIR"
rm -f "$NRUN/silent"
nplant "$NTSDIR" id=cafe0003cafe0003cafe0003cafe0003 target=IDLE0002 state=armed waitForWorking=1 baselineRunId=run-4 \
  command="cat > '$NRUN/silent'"
nstart_ts
nwait_until "[ -e '$NRUN/silent' ]"
nwait_until "[ \"\$(nregs '$NTSDIR')\" = 0 ]"
if [ -e "$NRUN/silent" ] && [ ! -s "$NRUN/silent" ] && [ "$(nregs "$NTSDIR")" = "0" ]; then
  pass "changed run id fires with no text"
else
  fail "changed run id fires with no text" "size=$([ -e "$NRUN/silent" ] && wc -c <"$NRUN/silent") registry $(nregs "$NTSDIR")"
fi

# A target that never appears is only dropped after the grace: inside it the
# registration stays armed and records the miss.
nstop_ts
nworld gone
nreset "$NTSDIR"
nstart_ts
rm -f "$NRUN/miss"
nts threads notify-me ZZZ999 -- "echo missed > '$NRUN/miss'" >/dev/null 2>&1
nwait_until "grep -q 'ZZZ999 is not in the thread list' '$NT/ts-run.log'"
sleep 0.6
if [ "$(nregs "$NTSDIR")" = "1" ] && [ "$(nfirst "$NTSDIR" state)" = '"armed"' ] &&
  [ "$(nfirst "$NTSDIR" notFoundSince)" != "null" ] && [ ! -e "$NRUN/miss" ]; then
  pass "a fresh miss stays armed"
else
  fail "a fresh miss stays armed" "registry $(nfirst "$NTSDIR" state) miss $(nfirst "$NTSDIR" notFoundSince)"
fi

# A miss past the grace is dropped, once, with one log line.
nstop_ts
nreset "$NTSDIR"
nplant "$NTSDIR" id=ded00001ded00001ded00001ded00001 target=ZZZ999 state=armed miss_age=500
nstart_ts
nwait_until "[ \"\$(nregs '$NTSDIR')\" = 0 ]"
if [ "$(nregs "$NTSDIR")" = "0" ] && grep -q "ZZZ999 not in thread list, dropping" "$NT/ts-run.log"; then
  pass "an old miss is dropped"
else
  fail "an old miss is dropped" "registry $(nregs "$NTSDIR") log $(tail -2 "$NT/ts-run.log")"
fi

# A machine whose list failed owns no absence: the same old miss survives a
# tick where homelab did not answer.
nstop_ts
nworld homelab-down
nreset "$NTSDIR"
nplant "$NTSDIR" id=ded00002ded00002ded00002ded00002 target=homelab/ZZZ999 state=armed miss_age=500
nstart_ts
sleep 1
if [ "$(nregs "$NTSDIR")" = "1" ]; then
  pass "a failed machine does not age a miss"
else
  fail "a failed machine does not age a miss" "registry $(nregs "$NTSDIR") log $(tail -2 "$NT/ts-run.log")"
fi

# The target coming back forgets the miss and stays armed while it works.
nstop_ts
nreset "$NTSDIR"
nplant "$NTSDIR" id=ded00003ded00003ded00003ded00003 target=RUN00001 state=armed miss_age=500
nworld recovered
nstart_ts
nwait_until "[ \"\$(nfirst '$NTSDIR' seenWorking)\" = true ]"
if [ "$(nregs "$NTSDIR")" = "1" ] && [ "$(nfirst "$NTSDIR" notFoundSince)" = "null" ] &&
  [ "$(nfirst "$NTSDIR" seenWorking)" = "true" ]; then
  pass "a target that comes back clears the miss"
else
  fail "a target that comes back clears the miss" "miss $(nfirst "$NTSDIR" notFoundSince) seen $(nfirst "$NTSDIR" seenWorking) count $(nregs "$NTSDIR")"
fi

# An ambiguous prefix is never dropped: a human has to narrow it.
nstop_ts
nworld ambiguous
nreset "$NTSDIR"
nplant "$NTSDIR" id=ded00004ded00004ded00004ded00004 target=AMB state=armed age=500
nstart_ts
nwait_until "grep -q 'AMB matches 2 threads' '$NT/ts-run.log'"
sleep 0.8
[ "$(nregs "$NTSDIR")" = "1" ] && [ "$(nfirst "$NTSDIR" lastError)" = '"AMB matches 2 threads"' ] &&
  pass "an ambiguous prefix stays armed" || fail "an ambiguous prefix stays armed" "registry $(nregs "$NTSDIR") error $(nfirst "$NTSDIR" lastError)"

# The same fire-once scenario, asserted on the service daemon alone: the
# registration line shape, the stdin and environment the command saw, and
# the empty registry afterwards.
nstop_ts
nworld completed
nreset "$NTSDIR"
nstart_ts
NTSIDE="$NT/tsside"
mkdir -p "$NTSIDE"
rm -f "$NTSIDE/out" "$NTSIDE/env"
NTSREG=$(nts threads notify-me RUN00001 -- "cat > '$NTSIDE/out'; env | grep '^THREAD_' | sort > '$NTSIDE/env'" 2>&1)
if nwait_until "[ -s '$NTSIDE/env' ]"; then
  pass "service daemon fires on a finished thread"
else
  fail "service daemon fires on a finished thread" "log $(tail -3 "$NT/ts-run.log")"
fi
if [[ "$(nnormalize "$NTSREG")" =~ ^registered\ completion\ notification\ ID\ for\ RUN00001$ ]]; then
  pass "the registration line names the run"
else
  fail "the registration line names the run" "got [$NTSREG]"
fi
NEXPECT_ENV="THREAD_ID=mcp:thread:home:RUN00001
THREAD_LINK=t3-thread://homelab/RUN00001
THREAD_MACHINE=homelab
THREAD_RUN_ID=run-1
THREAD_STATUS=completed
THREAD_TITLE=the watched run"
if [ "$(cat "$NTSIDE/out" 2>/dev/null)" = "the first answer" ] &&
  diff <(grep -v '^THREAD_NOTIFY_ID=' "$NTSIDE/env") <(printf '%s\n' "$NEXPECT_ENV") >/dev/null 2>&1; then
  pass "the fired run passes its answer and THREAD_* env"
else
  fail "the fired run passes its answer and THREAD_* env" "out [$(cat "$NTSIDE/out" 2>/dev/null)] env [$(tr '\n' ' ' <"$NTSIDE/env" 2>/dev/null)]"
fi
nwait_until "[ \"\$(nregs '$NTSDIR')\" = 0 ]"
[ "$(nregs "$NTSDIR")" = "0" ] &&
  pass "the fired run leaves an empty registry" ||
  fail "the fired run leaves an empty registry" "registry $(nregs "$NTSDIR")"

# Leave nothing behind: the stub and the daemon stop here, no trap.
nstop "$NTS_PID"
nstop "$NDSTUB"
nstop "$NSTUB"
rm -rf "$NT"

# test.sh's loop lands here last, so this file's status is the run's: a
# failure anywhere must not look green.
[ "$FAIL" -eq 0 ]
