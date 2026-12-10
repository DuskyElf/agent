#!/usr/bin/env bash
# The `threads` write verbs. Every verb runs twice against one stub MCP
# endpoint: once through bin/threads (the Python spec) and once through
# custom-tooling, and the two must agree on stdout, stderr and status. The
# stub's world is reset between the two runs, so a verb that changes threads,
# projects or scheduled tasks starts both runs from the same state.
#
# The suite owns everything it starts: its own stub endpoint, its own stub
# watcher socket and its own service on its own state dir. Nothing here uses a
# trap, because test.sh's trap cannot see these processes; tw_stop runs at the
# end of the file and before every early exit.

TW_PASS0=${PASS:-0}
TW_FAIL0=${FAIL:-0}
TW_TMP=$(mktemp -d)
TW_STATE="$TW_TMP/state"
TW_HOME="$TW_TMP/home"
TW_NOTIFY="$TW_TMP/notify"
TW_MODE="$TW_TMP/mode"
TW_MODELS="$TW_TMP/models.env"
TW_STUB=""
TW_SRV=""
TW_CWD="$PWD"
TW_SPEC="$AGENT"
[ -x "$TW_SPEC/bin/threads" ] || TW_SPEC="$HOME/.pi/agent"
# The schedule surface grows a flag in this branch, so its spec is the
# branch's own tooling/threads.py, run by the same interpreter bin/threads
# uses. Every other verb still compares against bin/threads.
TW_PYTHON=$(awk '/^exec /{print $2; exit}' "$TW_SPEC/bin/threads" 2>/dev/null)
[ -n "${TW_PYTHON:-}" ] || TW_PYTHON=$(command -v python3)
TW_SRC="$AGENT/tooling/threads.py"

tw_stop() {
  for _pid in "$TW_STUB" "$TW_SRV"; do
    [ -n "$_pid" ] && kill "$_pid" 2>/dev/null
  done
  [ -n "$TW_TMP" ] && rm -rf "$TW_TMP"
}

tw_abort() {
  fail "$1" "$2"
  tw_stop
  exit 1
}

mkdir -p "$TW_HOME/.pi/user/t3mcp" "$TW_NOTIFY"
TW_TOKEN="stub-fake-bearer-$$-$RANDOM"
TW_PORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
printf '{"url": "http://127.0.0.1:%s", "token": "%s"}' "$TW_PORT" "$TW_TOKEN" \
  >"$TW_HOME/.pi/user/t3mcp/config.json"
printf 'HOMELAB_LIGHT=pi/test-light\nHOMELAB_HEAVY=pi/test-heavy\nASUS_LIGHT=pi/asus-light\n' \
  >"$TW_MODELS"
printf 'happy\n' >"$TW_MODE"
mkdir -p "$TW_TMP/proj-one" "$TW_TMP/proj-keep"

python3 "$AGENT/custom-tooling/stub-threads-server.py" "$TW_PORT" "$TW_MODE" \
  >"$TW_TMP/stub.log" 2>&1 &
TW_STUB=$!
sleep 0.5
kill -0 "$TW_STUB" 2>/dev/null || tw_abort "threads-write stub start" "stub died: $(cat "$TW_TMP/stub.log")"

# The watcher stand-in: the same newline-JSON protocol the real daemon
# speaks, fixed ids so both runs print the same short registration id, and
# every request appended to requests.log for the argument checks.
python3 - "$TW_NOTIFY" >"$TW_TMP/watcher.log" 2>&1 <<'TW_WATCHER' &
import json
import os
import socket
import sys

state = sys.argv[1]
path = os.path.join(state, "notify.sock")
if os.path.exists(path):
    os.unlink(path)
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(path)
server.listen(8)
log = open(os.path.join(state, "requests.log"), "a", buffering=1)
listing = [
    {
        "id": "abcd1234ef",
        "target": "homelab/mcp:thread:home:AAA11111",
        "state": "armed",
        "createdAt": "2026-12-10T00:00:00Z",
    },
    {
        "id": "ffff9999aa",
        "target": "homelab/mcp:thread:home:SET00001",
        "state": "firing",
        "createdAt": "2026-12-09T22:00:00Z",
    },
]
while True:
    connection, _ = server.accept()
    with connection:
        line = connection.makefile("rb").readline()
        if not line:
            continue
        log.write(line.decode().rstrip("\n") + "\n")
        try:
            request = json.loads(line)
        except ValueError:
            connection.sendall(json.dumps({"ok": False, "error": "bad request"}).encode() + b"\n")
            continue
        op = request.get("op")
        if op == "register":
            answer = {"ok": True, "id": "abcd1234ef"}
        elif op == "list":
            answer = {"ok": True, "registrations": listing}
        elif op == "cancel":
            answer = {"ok": True, "id": str(request.get("id") or "")}
        else:
            answer = {"ok": False, "error": "unknown op"}
        connection.sendall(json.dumps(answer).encode() + b"\n")
TW_WATCHER
sleep 0.5
[ -S "$TW_NOTIFY/notify.sock" ] || tw_abort "threads-write watcher start" "no socket: $(cat "$TW_TMP/watcher.log")"

TW_ENV=(
  env -u T3CODE_THREAD_ID
  "HOME=$TW_HOME"
  "T3_MCP_URL=http://127.0.0.1:$TW_PORT"
  "T3_MCP_BEARER_TOKEN=$TW_TOKEN"
  "THREADS_MODELS=$TW_MODELS"
  "THREADS_NOTIFY_STATE_DIR=$TW_NOTIFY"
  "CUSTOM_TOOLING_STATE_DIR=$TW_STATE"
  "COLUMNS=80"
)

tw_service_start() {
  "${TW_ENV[@]}" node "$SVC" >"$TW_TMP/service.log" 2>&1 &
  TW_SRV=$!
  for _ in $(seq 1 60); do
    [ -S "$TW_STATE/custom-tooling.sock" ] && return 0
    sleep 0.1
  done
  return 1
}

tw_service_restart() {
  if [ -n "$TW_SRV" ] && kill -0 "$TW_SRV" 2>/dev/null; then kill "$TW_SRV" 2>/dev/null; fi
  wait "$TW_SRV" 2>/dev/null
  for _ in $(seq 1 40); do kill -0 "$TW_SRV" 2>/dev/null || break; sleep 0.1; done
  rm -f "$TW_STATE/custom-tooling.sock"
  tw_service_start || tw_abort "threads-write service restart" "no socket: $(cat "$TW_TMP/service.log")"
}

tw_service_start || tw_abort "threads-write service start" "no socket: $(cat "$TW_TMP/service.log")"

tw_reset() {
  python3 - "$TW_PORT" <<'TW_RESET'
import sys
import urllib.request

request = urllib.request.Request(
    "http://127.0.0.1:%s/reset" % sys.argv[1], data=b"{}", method="POST"
)
urllib.request.urlopen(request, timeout=10).read()
TW_RESET
}

# The arguments a write verb sent, with the random client request id masked,
# sorted so key order cannot hide a difference.
tw_last_calls() {
  python3 - "$TW_PORT" <<'TW_LAST'
import json
import sys
import urllib.request

with urllib.request.urlopen("http://127.0.0.1:%s/last" % sys.argv[1], timeout=10) as answer:
    calls = json.load(answer)["calls"]


def masked(value):
    if isinstance(value, dict):
        return {key: masked(item) for key, item in value.items() if key != "clientRequestId"}
    if isinstance(value, list):
        return [masked(item) for item in value]
    return value


print(json.dumps(masked(calls), sort_keys=True))
TW_LAST
}

tw_call() {
  OUT=$(cd "$TW_CWD" && "${TW_ENV[@]}" "$CLI" threads "$@" 2>"$TW_TMP/stderr")
  CODE=$?
  ERR=$(cat "$TW_TMP/stderr")
}

tw_py() {
  PY_OUT=$(cd "$TW_CWD" && "${TW_ENV[@]}" "$TW_SPEC/bin/threads" "$@" 2>"$TW_TMP/py-err")
  PY_CODE=$?
  PY_ERR=$(cat "$TW_TMP/py-err")
}

tw_py_src() {
  PY_OUT=$(cd "$TW_CWD" && "${TW_ENV[@]}" "$TW_PYTHON" "$TW_SRC" "$@" 2>"$TW_TMP/py-err")
  PY_CODE=$?
  PY_ERR=$(cat "$TW_TMP/py-err")
}

tw_call_stdin() {
  local words="$1"
  shift
  OUT=$(printf '%s' "$words" | (cd "$TW_CWD" && "${TW_ENV[@]}" "$CLI" threads "$@" 2>"$TW_TMP/stderr"))
  CODE=$?
  ERR=$(cat "$TW_TMP/stderr")
}

tw_py_stdin() {
  local words="$1"
  shift
  PY_OUT=$(printf '%s' "$words" | (cd "$TW_CWD" && "${TW_ENV[@]}" "$TW_SPEC/bin/threads" "$@" 2>"$TW_TMP/py-err"))
  PY_CODE=$?
  PY_ERR=$(cat "$TW_TMP/py-err")
}

tw_parity() {
  local name="$1"
  shift
  tw_reset
  tw_py "$@"
  tw_reset
  tw_call "$@"
  if [ "$CODE" -eq "$PY_CODE" ] && [ "$OUT" = "$PY_OUT" ] && [ "$ERR" = "$PY_ERR" ]; then
    pass "$name"
  else
    fail "$name" "code=$CODE/$PY_CODE out=[$OUT] pyout=[$PY_OUT] err=[$ERR] pyerr=[$PY_ERR]"
  fi
}

tw_parity_stdin() {
  local name="$1" words="$2"
  shift 2
  tw_reset
  tw_py_stdin "$words" "$@"
  tw_reset
  tw_call_stdin "$words" "$@"
  if [ "$CODE" -eq "$PY_CODE" ] && [ "$OUT" = "$PY_OUT" ] && [ "$ERR" = "$PY_ERR" ]; then
    pass "$name"
  else
    fail "$name" "code=$CODE/$PY_CODE out=[$OUT] pyout=[$PY_OUT] err=[$ERR] pyerr=[$PY_ERR]"
  fi
}

# The tool arguments a verb sent, compared between the two runs.
tw_args_parity() {
  local name="$1" tool="$2"
  shift 2
  tw_reset
  tw_py "$@"
  local py_calls
  py_calls=$(tw_last_calls)
  tw_reset
  tw_call "$@"
  local ts_calls
  ts_calls=$(tw_last_calls)
  local py_args ts_args
  py_args=$(printf '%s' "$py_calls" | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin).get(sys.argv[1]), sort_keys=True))' "$tool")
  ts_args=$(printf '%s' "$ts_calls" | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin).get(sys.argv[1]), sort_keys=True))' "$tool")
  if [ "$CODE" -eq "$PY_CODE" ] && [ "$OUT" = "$PY_OUT" ] && [ "$ERR" = "$PY_ERR" ] && [ "$py_args" = "$ts_args" ] && [ "$py_args" != "null" ]; then
    pass "$name"
  else
    fail "$name" "code=$CODE/$PY_CODE out=[$OUT] pyout=[$PY_OUT] err=[$ERR] pyerr=[$PY_ERR] args=[$ts_args] pyargs=[$py_args]"
  fi
}

tw_parity_src() {
  local name="$1"
  shift
  tw_reset
  tw_py_src "$@"
  tw_reset
  tw_call "$@"
  if [ "$CODE" -eq "$PY_CODE" ] && [ "$OUT" = "$PY_OUT" ] && [ "$ERR" = "$PY_ERR" ]; then
    pass "$name"
  else
    fail "$name" "code=$CODE/$PY_CODE out=[$OUT] pyout=[$PY_OUT] err=[$ERR] pyerr=[$PY_ERR]"
  fi
}

tw_args_parity_src() {
  local name="$1" tool="$2"
  shift 2
  tw_reset
  tw_py_src "$@"
  local py_calls
  py_calls=$(tw_last_calls)
  tw_reset
  tw_call "$@"
  local ts_calls
  ts_calls=$(tw_last_calls)
  local py_args ts_args
  py_args=$(printf '%s' "$py_calls" | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin).get(sys.argv[1]), sort_keys=True))' "$tool")
  ts_args=$(printf '%s' "$ts_calls" | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin).get(sys.argv[1]), sort_keys=True))' "$tool")
  if [ "$CODE" -eq "$PY_CODE" ] && [ "$OUT" = "$PY_OUT" ] && [ "$ERR" = "$PY_ERR" ] && [ "$py_args" = "$ts_args" ] && [ "$py_args" != "null" ]; then
    pass "$name"
  else
    fail "$name" "code=$CODE/$PY_CODE out=[$OUT] pyout=[$PY_OUT] err=[$ERR] pyerr=[$PY_ERR] args=[$ts_args] pyargs=[$py_args]"
  fi
}

tw_watcher_last() {
  tail -n 1 "$TW_NOTIFY/requests.log" 2>/dev/null
}

# Help and usage: same words, same stream, same status.
tw_parity "threads --help" --help
tw_parity "threads -h" -h
tw_parity "threads activity --help" activity --help
tw_parity "threads projects --help" projects --help
tw_parity "threads projects list --help" projects list --help
tw_parity "threads projects add --help" projects add --help
tw_parity "threads projects remove --help" projects remove --help
tw_parity "threads start --help" start --help
tw_parity_src "threads schedule --help" schedule --help
tw_parity "threads wait --help" wait --help
tw_parity "threads send --help" send --help
tw_parity "threads notify-me --help" notify-me --help
tw_parity "threads stop --help" stop --help
tw_parity "threads settle --help" settle --help
tw_parity "threads snooze --help" snooze --help
tw_parity "threads inbox --help" inbox --help
tw_parity "threads -h before the verb" -h ps
tw_parity "threads ps -h after the verb" ps -h
tw_parity "threads start -h with a title" start Title -h

tw_parity "threads no verb" 
tw_parity "threads bad verb" frobnicate
tw_parity "threads bad verb with a flag" --json frobnicate
tw_parity "threads leading unknown flag" --bogus ps
tw_parity "threads start bad mode" start T --mode nope
tw_parity "threads start read-only refused" start T --mode read-only
tw_parity "threads start bad server" start T --server nope
tw_parity "threads start both project and scratch" start T --project P --scratch
tw_parity "threads start scratch then project" start T --scratch --project P
tw_parity "threads start missing notify value" start T --notify-me
tw_parity "threads start extra positional" start T extra
tw_parity "threads activity bad minutes" activity --minutes soon
tw_parity "threads activity zero minutes" activity --minutes 0
tw_parity "threads activity missing minutes" activity --minutes
tw_parity "threads projects bad sub verb" projects frobnicate
tw_parity "threads projects add no path" projects add
tw_parity "threads projects add bad server" projects add /tmp/x --server nope
tw_parity "threads projects remove no path" projects remove
tw_parity "threads projects list extra" projects list extra
tw_parity_src "threads schedule no arguments" schedule
tw_parity_src "threads schedule only id" schedule AAA11111
tw_parity_src "threads schedule bad token" schedule AAA11111 brief.md nope
tw_parity_src "threads schedule bad clock" schedule AAA11111 brief.md 25:99
tw_parity_src "threads schedule bad weekdays" schedule AAA11111 brief.md fnd@09:00
tw_parity_src "threads schedule bad once" schedule AAA11111 brief.md once@soon
tw_parity_src "threads schedule past once" schedule AAA11111 brief.md once@2020-01-01T00:00:00Z
tw_parity_src "threads schedule two verbs" schedule --list --cancel x
tw_parity_src "threads schedule cancel missing value" schedule --cancel
tw_parity_src "threads schedule cancel with positional" schedule --cancel x AAA11111
tw_parity "threads wait no id" wait
tw_parity "threads wait bad timeout" wait AAA11111 --timeout soon
tw_parity "threads wait zero timeout" wait AAA11111 --timeout 0
tw_parity "threads wait missing timeout" wait AAA11111 --timeout
tw_parity "threads send no id" send
tw_parity_stdin "threads send empty stdin" '' send AAA11111 -
tw_parity "threads send blank id" send "" hello
tw_parity "threads wait blank id" wait ""
tw_parity "threads stop blank id" stop ""
tw_parity "threads settle blank id" settle ""
tw_parity "threads snooze blank id" snooze ""
tw_parity "threads inbox blank id" inbox ""
tw_parity "threads notify-me blank id" notify-me "" -- echo done
tw_parity_src "threads schedule blank id" schedule "" brief.md 09:00
tw_parity "threads notify-me bare" notify-me
tw_parity "threads notify-me list with id" notify-me --list AAA11111
tw_parity "threads notify-me reserved option after id" notify-me AAA11111 --list
tw_parity "threads notify-me cancel missing value" notify-me --cancel
tw_parity "threads notify-me cancel and id" notify-me --cancel abcd1234 AAA11111
tw_parity "threads notify-me id without command" notify-me AAA11111
tw_parity "threads stop no id" stop
tw_parity "threads settle extra" settle AAA11111 extra
tw_parity "threads snooze no id" snooze
tw_parity "threads inbox no id" inbox

# Read verbs over the same stub: activity and the project list.
tw_parity "threads activity" activity
# The age is measured at run time, so the two runs can land a second apart;
# everything else in the payload is compared exactly.
tw_reset
tw_py activity --json
tw_reset
tw_call activity --json
PY_JSON=$(printf '%s' "$PY_OUT" | sed 's/"ageSeconds": [0-9][0-9]*/"ageSeconds": N/')
TS_JSON=$(printf '%s' "$OUT" | sed 's/"ageSeconds": [0-9][0-9]*/"ageSeconds": N/')
if [ "$CODE" -eq "$PY_CODE" ] && [ "$TS_JSON" = "$PY_JSON" ] && [ -n "$OUT" ] && [[ "$OUT" == *'"itemId": null'* ]]; then
  pass "threads activity --json"
else
  fail "threads activity --json" "code=$CODE/$PY_CODE out=[$OUT] pyout=[$PY_OUT] err=[$ERR]"
fi
tw_parity "threads activity fresh" activity --minutes 7000
tw_parity "threads activity stale" activity --minutes 10
tw_parity "threads projects" projects
tw_parity "threads projects list" projects list
tw_parity "threads projects --json" projects --json
tw_parity "threads projects json before the verb" --json projects
tw_parity "threads projects abbreviated json" projects --js list
tw_parity "threads projects json with a value" projects --json=1 list

# Projects: add checks the path on this machine, remove deletes the
# registration and leaves the folder, and another machine needs absolute.
TW_CWD="$TW_TMP"
tw_parity "threads projects add relative path" projects add proj-one --title "Local One"
tw_args_parity "threads projects add arguments" t3_project_create projects add proj-one --title "Local One"
tw_parity "threads projects add absolute path" projects add "$TW_TMP/proj-keep"
tw_parity "threads projects add missing path" projects add nowhere-here
tw_parity "threads projects add create" projects add proj-two --create
tw_parity "threads projects add empty title" projects add proj-one --title "  "
tw_parity "threads projects add other machine relative" projects add proj-one --server asus
tw_parity "threads projects add other machine absolute" projects add /srv/asus-proj --server asus --json
TW_CWD="$PWD"
tw_parity "threads projects remove by title" projects remove "Test Project"
tw_args_parity "threads projects remove arguments" t3_project_delete projects remove "Test Project"
tw_parity "threads projects remove missing" projects remove Nope
tw_parity "threads projects remove force" projects remove "Test Project" --force
tw_parity "threads projects remove json" projects remove "Asus Project" --force --json

# Start: the light model by default, the heavy one with --heavy, scratch
# unless a project is named, and the id printed before anything that can hang.
tw_args_parity "threads start arguments" t3_thread_launch start "New thread"
tw_parity "threads start" start "New thread"
tw_parity "threads start --project" start "New thread" --project "Test Project"
tw_parity "threads start bad project" start "New thread" --project Nope
tw_parity "threads start empty project" start "New thread" --project "  "
tw_parity "threads start --scratch" start "New thread" --scratch --json
tw_parity "threads start --heavy" start "New thread" --heavy
tw_parity "threads start --mode auto" start "New thread" --mode auto
tw_parity "threads start empty task" start "New thread" --task ""
tw_parity_stdin "threads start --task stdin" 'a first message
' start "New thread" --task -
tw_parity_stdin "threads start --task empty stdin refused" '' start "New thread" --task -
tw_parity "threads start --json" start "New thread" --json
tw_parity "threads start --wait" start "New thread" --wait
tw_parity "threads start --wait --json" start "New thread" --wait --json
tw_parity "threads start --notify-me" start "New thread" --notify-me 'bot-cli superbot superbot send "done"'
tw_args_parity "threads start asus" t3_thread_launch start "New thread" --server asus
tw_parity "threads start asus" start "New thread" --server asus

# The models file a launch reads: missing, and missing the key it asks for.
TW_ENV=("${TW_ENV[@]}" "THREADS_MODELS=$TW_TMP/no-models.env")
tw_service_restart
tw_parity "threads start without a models file" start "New thread"
tw_parity "threads start --heavy without the key" start "New thread" --heavy
TW_ENV=("${TW_ENV[@]:0:${#TW_ENV[@]}-1}")
tw_service_restart

# A snooze that T3 refuses is a warning, not a failure, after the work landed.
printf 'happy snooze-fails\n' >"$TW_MODE"
tw_parity "threads start warns when the snooze fails" start "New thread"
tw_parity "threads send warns when the snooze fails" send AAA11111 hello
printf 'happy\n' >"$TW_MODE"

# Send: a launch's own far-future snooze comes back after dispatch; a real
# wake time is left alone; stdin and --fresh reach the server.
tw_parity "threads send" send AAA11111 hello
tw_parity "threads send json" send AAA11111 hello --json
tw_args_parity "threads send arguments" t3_thread_send send AAA11111 hello
tw_args_parity "threads send fresh arguments" t3_thread_send send AAA11111 hello --fresh
tw_parity "threads send --fresh" send AAA11111 hello --fresh
tw_parity_stdin "threads send stdin" 'hello from stdin
' send AAA11111 -
tw_parity_stdin "threads send stdin keeps quotes" 'the value is `x` and $HOME stays
' send AAA11111 -
tw_parity "threads send a real wake time is left alone" send DEADBEEF0A hello
tw_parity "threads send machine prefix" send homelab/AAA11111 hello
tw_parity "threads send other machine" send asus/ASUS1111 hello
tw_parity "threads send bad machine" send foo/bar hello
tw_parity "threads send ambiguous" send DEADBEEF hello
tw_parity "threads send missing" send zzz999 hello
tw_parity "threads send --wait" send AAA11111 hello --wait
tw_parity "threads send --notify-me" send AAA11111 hello --notify-me 'echo done'

# A watcher that is not there names the socket and stops at status 1. The
# service hosts the watcher itself now, so the way to have none is a service
# that names no directory (a scratch state dir and no THREADS_NOTIFY_STATE_DIR
# serves no daemon) and a client whose home holds none either.
TW_ENV_WITH_WATCHER=("${TW_ENV[@]}")
TW_ENV_NO_WATCHER=()
for _word in "${TW_ENV[@]}"; do
  case "$_word" in THREADS_NOTIFY_STATE_DIR=*) continue ;; esac
  TW_ENV_NO_WATCHER+=("$_word")
done
TW_ENV=("${TW_ENV_NO_WATCHER[@]}")
tw_service_restart
tw_parity "threads notify-me without a watcher" notify-me AAA11111 -- echo done
tw_parity "threads notify-me list without a watcher" notify-me --list
tw_parity "threads start --notify-me without a watcher" start "New thread" --notify-me 'echo done'
tw_parity "threads send --notify-me without a watcher" send AAA11111 hello --notify-me 'echo done'
TW_ENV=("${TW_ENV_WITH_WATCHER[@]}")
tw_service_restart

# The watcher sees exactly the registration the spec promises: one command
# string, the machine-qualified target, and waitForWorking on start and send.
tw_reset
tw_py start "Notify thread" --notify-me 'echo "hi there"'
tw_reset
tw_call start "Notify thread" --notify-me 'echo "hi there"'
WANT_REGISTER='{"op": "register", "target": "homelab/mcp:thread:home:NEW00001", "command": "echo \"hi there\"", "waitForWorking": true}'
if [ "$(tw_watcher_last)" = "$WANT_REGISTER" ] && [ "$OUT" = "$PY_OUT" ]; then
  pass "threads start --notify-me registers one command string"
else
  fail "threads start --notify-me registers one command string" "got [$(tw_watcher_last)] want [$WANT_REGISTER] out=[$OUT] pyout=[$PY_OUT]"
fi
tw_reset
tw_call notify-me homelab/AAA11111 -- echo "hello world"
WANT_NOTIFY='{"op": "register", "target": "homelab/AAA11111", "command": "echo '\''hello world'\''", "waitForWorking": false}'
if [ "$(tw_watcher_last)" = "$WANT_NOTIFY" ]; then
  pass "threads notify-me joins its words into one shell command"
else
  fail "threads notify-me joins its words into one shell command" "got [$(tw_watcher_last)] want [$WANT_NOTIFY]"
fi
tw_parity "threads notify-me register" notify-me homelab/AAA11111 -- echo done
tw_parity "threads notify-me --list" notify-me --list
tw_parity "threads notify-me --list --json" notify-me --list --json
tw_parity "threads notify-me --cancel" notify-me --cancel abcd1234
tw_parity "threads notify-me --cancel echoes the id" notify-me --cancel zzzz

# Stop, settle, snooze and inbox: the organize actions and their words.
tw_parity "threads stop a running thread" stop AAA11111
tw_args_parity "threads stop arguments" t3_thread_interrupt stop AAA11111
tw_parity "threads stop an idle thread" stop DEADBEEF0A
tw_parity "threads stop with a reason" stop AAA11111 --reason "asked to"
tw_parity "threads stop --json" stop AAA11111 --json
tw_parity "threads settle" settle AAA11111
tw_args_parity "threads settle arguments" t3_thread_organize settle AAA11111
tw_parity "threads settle --reopen" settle SET00001 --reopen
tw_parity "threads settle --json" settle AAA11111 --json
tw_parity "threads snooze" snooze DEADBEEF0B
tw_args_parity "threads snooze arguments" t3_thread_organize snooze DEADBEEF0B
tw_parity "threads snooze --json" snooze DEADBEEF0B --json
tw_parity "threads inbox a snoozed thread" inbox AAA11111
tw_parity "threads inbox a settled thread reopens first" inbox SET00001
tw_parity "threads inbox --json" inbox AAA11111 --json

# Wait: a finished run prints its answer, a timeout prints the last item and
# exits 3, and an id that is not there fails at status 1.
tw_parity "threads wait finished" wait AAA11111
tw_parity "threads wait finished --json" wait AAA11111 --json
tw_parity "threads wait timeout" wait AAA11111 --timeout 5
tw_parity "threads wait missing" wait zzz999
tw_parity "threads wait bad machine" wait foo/bar
tw_parity "threads wait other machine" wait asus/ASUS1111
printf 'happy wait-timeout\n' >"$TW_MODE"
tw_parity "threads wait still running" wait AAA11111 --timeout 1
tw_parity "threads wait still running --json" wait AAA11111 --timeout 1 --json
printf 'happy\n' >"$TW_MODE"

# Schedule: the message path, the direct path in the thread's own session,
# the update of a same-title task, the waiting poll and the refusals.
tw_parity_src "threads schedule prints the send" schedule AAA11111 brief.md 09:00
tw_args_parity_src "threads schedule sends the arguments" t3_thread_send schedule AAA11111 brief.md 09:00
tw_parity_src "threads schedule --wait" schedule AAA11111 brief.md 09:00 --wait
tw_parity_src "threads schedule --json" schedule AAA11111 brief.md 09:00 --json
tw_parity_src "threads schedule --json --wait" schedule AAA11111 brief.md 09:00 --json --wait
tw_parity_src "threads schedule absolute prompt" schedule AAA11111 "$TW_TMP/brief.md" 30m
tw_parity_src "threads schedule weekdays" schedule AAA11111 brief.md mon-fri@09:00
tw_parity_src "threads schedule once in the future" schedule AAA11111 brief.md 2027-01-01T09:00:00Z
tw_parity_src "threads schedule settled thread" schedule SET00001 brief.md 09:00
tw_parity_src "threads schedule --project" schedule AAA11111 brief.md 09:00 --project "Test Project"
tw_parity_src "threads schedule bad project" schedule AAA11111 brief.md 09:00 --project Nope
tw_parity_src "threads schedule thread without a project" schedule NOPROJ01 brief.md 09:00
tw_parity_src "threads schedule ambiguous thread" schedule DEADBEEF brief.md 09:00
tw_parity_src "threads schedule foreign binding" schedule AAA11111 other.md 09:00
tw_parity_src "threads schedule bad machine" schedule foo/AAA11111 brief.md 09:00
tw_parity_src "threads schedule --list" schedule --list
tw_parity_src "threads schedule --list --json" schedule --list --json
tw_parity_src "threads schedule --list --project" schedule --list --project "Test Project"
tw_parity_src "threads schedule --list bad project" schedule --list --project Nope
tw_parity_src "threads schedule --cancel by title" schedule --cancel morning
tw_parity_src "threads schedule --cancel by short id" schedule --cancel dddd4444
tw_parity_src "threads schedule --cancel by full id" schedule --cancel scheduled-task:aaaa1111
tw_parity_src "threads schedule --cancel missing" schedule --cancel nope
tw_parity_src "threads schedule --cancel with project" schedule --cancel morning --project "Test Project"
tw_parity_src "threads schedule --disable" schedule --disable morning
tw_parity_src "threads schedule --enable" schedule --enable evening
tw_args_parity_src "threads schedule --disable arguments" schedule_task schedule --disable morning
tw_parity_src "threads schedule --enable --json" schedule --enable evening --json
tw_parity_src "threads schedule --disable missing" schedule --disable nope

# A bot's own schedule wakes it with one word: the task prompt is the file
# stem alone, the title is the stem, and freshSession stays true so every wake
# re-injects notes/bots.md. A word is one task per project: binding the same
# word from the same thread re-times that task, and from another thread in the
# same project it is refused, because the title is how a task is found.
tw_args_parity_src "threads schedule --word sends the arguments" t3_thread_send schedule AAA11111 brief.md 09:00 --word
tw_parity_src "threads schedule --word" schedule AAA11111 brief.md 09:00 --word
tw_parity_src "threads schedule --word --json" schedule AAA11111 brief.md 09:00 --word --json
tw_parity_src "threads schedule --word --wait" schedule AAA11111 brief.md 09:00 --word --wait
tw_parity_src "threads schedule --word absolute prompt" schedule AAA11111 "$TW_TMP/word.md" 30m --word
tw_parity_src "threads schedule --word with --list refused" schedule --list --word
tw_parity_src "threads schedule --word with --cancel refused" schedule --cancel morning --word
tw_parity_src "threads schedule --word explicit value refused" schedule AAA11111 brief.md 09:00 --word=1
tw_parity_src "threads schedule --word from another thread refused" schedule DEADBEEF0A brief.md 09:00 --word
tw_args_parity_src "threads schedule --word trailing dot stem" t3_thread_send schedule AAA11111 "brief.md." 09:00 --word
tw_args_parity_src "threads schedule --word re-times the one task" t3_thread_send schedule AAA11111 brief.md 18:00 --word

# The word is the whole prompt: no pointer text, the stem as the title, and a
# fresh session on every wake.
tw_reset
tw_call schedule AAA11111 brief.md 09:00 --word
WAKE_BODY=$(tw_last_calls | python3 -c 'import json,sys; calls=json.load(sys.stdin); msg=calls["t3_thread_send"]["arguments"]["message"]; print(json.dumps(json.loads(msg.split("\n",1)[1]), sort_keys=True))')
WAKE_WANT='{"bindToCurrentThread": true, "enabled": true, "freshSession": true, "projectId": "proj-home", "prompt": "brief", "schedule": {"timeOfDay": "09:00", "type": "fixed_time"}, "scheduledTaskId": "scheduled-task:dddd4444", "title": "brief"}'
if [ "$WAKE_BODY" = "$WAKE_WANT" ] && [ $CODE -eq 0 ]; then
  pass "threads schedule --word prompt is the word alone"
else
  fail "threads schedule --word prompt is the word alone" "body=[$WAKE_BODY] want=[$WAKE_WANT] code=$CODE err=[$ERR]"
fi

# The direct path: this process is the target thread, so schedule_task runs
# in its own session and prints the bound task at once, even with --wait.
TW_ENV=("${TW_ENV[@]}" "T3CODE_THREAD_ID=thread:home:AAA11111")
tw_service_restart
tw_parity_src "threads schedule direct" schedule AAA11111 brief.md 09:00
tw_args_parity_src "threads schedule direct arguments" schedule_task schedule AAA11111 brief.md 09:00
tw_parity_src "threads schedule direct --json" schedule AAA11111 brief.md 09:00 --json
tw_parity_src "threads schedule direct --wait" schedule AAA11111 brief.md 09:00 --wait
tw_parity_src "threads schedule direct --word" schedule AAA11111 brief.md 09:00 --word
tw_args_parity_src "threads schedule direct --word arguments" schedule_task schedule AAA11111 brief.md 09:00 --word

# Rebinding to a new word: the title is always the file stem, and a task is
# found by its title, so a new word is a new task. The old task keeps the old
# title and stays bound to the same thread until it is cancelled by that title
# or by its id; nothing renames it.
tw_reset
tw_call schedule AAA11111 brief.md 09:00 --word
tw_call schedule AAA11111 brief2.md 09:00 --word
LIST_BEFORE="$OUT"
tw_call schedule --list
LIST_BOTH="$OUT"
tw_call schedule --cancel brief2
CANCEL_NEW="$OUT"
tw_call schedule --list
LIST_AFTER="$OUT"
if [ "$LIST_BEFORE" = "scheduled homelab/AAA11111  brief2
t3-thread://homelab/thread:home:AAA11111" ] \
  && [[ "$LIST_BOTH" == *"dddd4444"*"brief"* ]] \
  && [[ "$LIST_BOTH" == *"task-ne"*"brief2"* ]] \
  && [ "$CANCEL_NEW" = "cancelled scheduled-task:task-new-7  brief2" ] \
  && [[ "$LIST_AFTER" == *"dddd4444"*"brief"* ]] \
  && [[ "$LIST_AFTER" != *"brief2"* ]]; then
  pass "threads schedule --word rebinding keeps the old title"
else
  fail "threads schedule --word rebinding keeps the old title" "before=[$LIST_BEFORE] both=[$LIST_BOTH] cancel=[$CANCEL_NEW] after=[$LIST_AFTER]"
fi
TW_ENV=("${TW_ENV[@]:0:${#TW_ENV[@]}-1}")
tw_service_restart

# The read verbs still answer after all of that, and a bad request cannot
# kill the service that answered them.
tw_parity "threads ps after the write verbs" ps
tw_call ps
[ $CODE -eq 0 ] && [[ "$OUT" == *"homelab/"* ]] && pass "threads service recovered" || fail "threads service recovered" "code=$CODE out=$OUT err=$ERR"

TW_PASS=$((PASS - TW_PASS0))
TW_FAIL=$((FAIL - TW_FAIL0))
printf 'threads-write: pass=%d fail=%d\n' "$TW_PASS" "$TW_FAIL"
tw_stop
# No exit here: test.sh sources the suites, prints the one total and carries
# the status. An exit on this suite's own failure would hide the body's and
# the other suites' assertions behind it.
