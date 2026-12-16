#!/usr/bin/env bash
# The `threads` write verbs. Each verb runs once against one stub MCP
# endpoint through the service, and the code, stdout and stderr must match
# the frozen answer in goldens/threads-write.json. The stub's world is
# reset before every run, so a verb that changes threads, projects or
# scheduled tasks starts from the same state each time.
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
printf 'BOT=pi/opencode-go/bot-offpeak\nBOT_PEAK=pi/opencode-go/bot-peak\nFAST_WORKER=pi/opencode-go/fast-worker\nDEEP_WORKER=pi/opencode-go/deep-worker\nREVIEWER=pi/opencode-go/reviewer-offpeak\nREVIEWER_PEAK=pi/opencode-go/reviewer-peak\nVISUAL=pi/opencode-go/visual-always\n' \
  >"$TW_MODELS"
printf 'BOT=pi/opencode-go/bot-only\nREVIEWER=pi/opencode-go/reviewer-only\n' >"$TW_TMP/no-peak.env"
printf 'BOT=pi/opencode-go/bot-offpeak\nFAST_WORKER=pi/opencode-go/fast-worker\nVISUAL=pi/opencode-go/visual-always\n' >"$TW_TMP/missing-key.env"
printf 'happy\n' >"$TW_MODE"
mkdir -p "$TW_TMP/proj-one" "$TW_TMP/proj-keep" "$TW_TMP/disc"
printf '%s' '{"channels":{"55":{"bots":["superbot"],"kind":"bot","name":"superbot"}},"bots":{"superbot":{"display_name":"superbot","project":"proj","title":"superbot","idle_seconds":600,"thread_id":"mcp:thread:home:BOT00003"}}}' >"$TW_TMP/disc/routes.json"
# One open superbot session. A notify bound from its T3 thread counts
# as superbot itself, and the bound origin rides in the registered post.
printf '%s' '{"700":{"bot":"superbot","title":"notify origin","title_key":"notify origin","parent_channel_id":"55","discord_thread_id":"700","t3_thread_id":"mcp:thread:home:SESS0001","state":"open","created_at":"2026-12-10T00:00:00Z","ended_at":null}}' >"$TW_TMP/disc/bot-sessions.json"

node "$AGENT/custom-tooling/test/stubs/threads-server.ts" "$TW_PORT" "$TW_MODE" \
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
  "THREADS_PEAK_OVERRIDE=off-peak"
  "THREADS_NOTIFY_STATE_DIR=$TW_NOTIFY"
  "CUSTOM_TOOLING_STATE_DIR=$TW_STATE"
  "DISCORD_STATE=$TW_TMP/disc"
  "COLUMNS=80"
)

tw_env_with_override() {
  local value="$1" keep=() word
  for word in "${TW_ENV[@]}"; do
    case "$word" in THREADS_PEAK_OVERRIDE=*) continue ;; esac
    keep+=("$word")
  done
  if [ -n "$value" ]; then keep+=("THREADS_PEAK_OVERRIDE=$value"); fi
  TW_ENV=("${keep[@]}")
}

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

TW_CALL_ENV=()

tw_call() {
  OUT=$(cd "$TW_CWD" && "${TW_ENV[@]}" "${TW_CALL_ENV[@]}" "$CLI" threads "$@" 2>"$TW_TMP/stderr")
  CODE=$?
  ERR=$(cat "$TW_TMP/stderr")
}

TW_GOLDEN="$AGENT/custom-tooling/test/goldens/threads-write.json"

tw_slug() { printf '%s' "$1" | tr -cs 'A-Za-z0-9' '-' | sed 's/^-*//;s/-*$//'; }

# Blank this run's tmp dir, port and token, and the moving ages, then assert
# the frozen code, stdout and stderr. EXTRA_FILE, when given, is a JSON file
# whose parsed value must also match the frozen entry's.
tw_golden() {
  local slug="$1" name="$2" code="$3" err="$4" extra="${5:-}"
  local vary=(-e "s|$TW_TMP|__TW_TMP__|g" -e "s|$TW_PORT|__TW_PORT__|g" -e "s|$TW_TOKEN|__TW_TOKEN__|g" -e 's/"ageSeconds": [0-9][0-9]*/"ageSeconds": N/g' -e 's/in [0-9][0-9]*[mhd]\b/in __DUE__/g' -e 's/[0-9][0-9]*[mhd] ago/__AGO__/g' -e 's/^[0-9][0-9]*[mhd] /N /')
  sed "${vary[@]}" "$TW_TMP/g.out.raw" >"$TW_TMP/g.out"
  sed "${vary[@]}" "$TW_TMP/g.err.raw" >"$TW_TMP/g.err"
  local mode=check
  [ -n "${CT_RECORD_GOLDEN:-}" ] && mode=record
  if node "$CT_GOLDEN_PY" "$mode" "$TW_GOLDEN" "$slug" "$code" "$TW_TMP/g.out" "$TW_TMP/g.err" ${extra:+"$extra"} >"$TW_TMP/g.log" 2>&1; then
    pass "$name"
  else
    fail "$name" "$(head -4 "$TW_TMP/g.log" | tr '\n' ' ')"
  fi
}

# TW_TOOL, when set before the call, names the MCP tool whose arguments are
# frozen beside the CLI answer in the same golden entry's extra field, the
# way life.sh carries backend argv. The helper consumes and clears it, so a
# verb is run once, not once for its answer and again for its argv.
tw_check() {
  local name="$1"
  local tool="${TW_TOOL:-}"
  TW_TOOL=""
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  shift
  tw_reset
  tw_call "$@"
  printf '%s' "$OUT" >"$TW_TMP/g.out.raw"
  printf '%s' "$ERR" >"$TW_TMP/g.err.raw"
  if [ -n "$tool" ]; then
    tw_last_calls | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin).get(sys.argv[1]), sort_keys=True))' "$tool" | sed -e "s|$TW_TMP|__TW_TMP__|g" -e "s|$TW_PORT|__TW_PORT__|g" >"$TW_TMP/g.extra"
    tw_golden "tw-$(tw_slug "$name")" "$name" "$CODE" "$ERR" "$TW_TMP/g.extra"
  else
    tw_golden "tw-$(tw_slug "$name")" "$name" "$CODE" "$ERR"
  fi
}

tw_check_stdin() {
  local name="$1" words="$2"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  shift 2
  tw_reset
  tw_call_stdin "$words" "$@"
  printf '%s' "$OUT" >"$TW_TMP/g.out.raw"
  printf '%s' "$ERR" >"$TW_TMP/g.err.raw"
  tw_golden "tw-$(tw_slug "$name")" "$name" "$CODE" "$ERR"
}

tw_watcher_last() {
  tail -n 1 "$TW_NOTIFY/requests.log" 2>/dev/null
}

# Help and usage sampled once: one help case and two refusals. Per-verb
# help and per-flag refusals freeze the formatter, not the verb contracts
# pinned by the cases below. Empty stdin on send is behaviour, kept.
tw_check "threads --help" --help
tw_check "threads bad verb" frobnicate
tw_check "threads start bad mode" start T --mode nope
tw_check_stdin "threads send empty stdin" '' send AAA11111 -

# Read verbs over the same stub: activity and the project list.
tw_check "threads activity" activity
# The age is measured at run time, so ageSeconds is normalised in tw_golden;
# everything else in the payload is frozen exactly.
tw_reset
tw_call activity --json
printf '%s' "$OUT" >"$TW_TMP/g.out.raw"
printf '%s' "$ERR" >"$TW_TMP/g.err.raw"
tw_golden "tw-threads-activity-json" "threads activity --json" "$CODE" "$ERR"
tw_check "threads activity fresh" activity --minutes 7000
tw_check "threads activity stale" activity --minutes 10
tw_check "threads projects" projects
tw_check "threads projects list" projects list
tw_check "threads projects --json" projects --json
tw_check "threads projects json before the verb" --json projects
tw_check "threads projects abbreviated json" projects --js list
tw_check "threads projects json with a value" projects --json=1 list

# Read: plain output carries item lines only, and the short homelab/xxxx
# ref the ps output prints resolves here as elsewhere. Full ids stay in
# the JSON payload.
tw_check "threads read short ref" read homelab/AAA11111
tw_check "threads read short ref json" read homelab/AAA11111 --json

# Projects: add checks the path on this machine, remove deletes the
# registration and leaves the folder, and another machine needs absolute.
TW_CWD="$TW_TMP"
TW_TOOL=t3_project_create
tw_check "threads projects add relative path" projects add proj-one --title "Local One"
tw_check "threads projects add absolute path" projects add "$TW_TMP/proj-keep"
tw_check "threads projects add missing path" projects add nowhere-here
tw_check "threads projects add create" projects add proj-two --create
tw_check "threads projects add empty title" projects add proj-one --title "  "
tw_check "threads projects add other machine relative" projects add proj-one --server asus
tw_check "threads projects add other machine absolute" projects add /srv/asus-proj --server asus --json
TW_CWD="$PWD"
TW_TOOL=t3_project_delete
tw_check "threads projects remove by title" projects remove "Test Project"
tw_check "threads projects remove missing" projects remove Nope
tw_check "threads projects remove force" projects remove "Test Project" --force
tw_check "threads projects remove json" projects remove "Asus Project" --force --json

# Start: fast_worker by default, --role picks bot, deep_worker, reviewer
# or visual, scratch unless a project is named, and the id printed before
# anything that can hang. THREADS_PEAK_OVERRIDE=off-peak keeps the model
# goldens stable whatever the IST hour.
TW_TOOL=t3_thread_launch
tw_check "threads start" start "New thread"
tw_check "threads start --project" start "New thread" --project "Test Project"
tw_check "threads start bad project" start "New thread" --project Nope
tw_check "threads start empty project" start "New thread" --project "  "
tw_check "threads start --scratch" start "New thread" --scratch --json
TW_TOOL=t3_thread_launch
tw_check "threads start --role bot" start "New thread" --role bot
TW_TOOL=t3_thread_launch
tw_check "threads start --role fast_worker" start "New thread" --role fast_worker
TW_TOOL=t3_thread_launch
tw_check "threads start --role deep_worker" start "New thread" --role deep_worker
TW_TOOL=t3_thread_launch
tw_check "threads start --role reviewer" start "New thread" --role reviewer
TW_TOOL=t3_thread_launch
tw_check "threads start --role visual" start "New thread" --role visual
tw_check "threads start bad role" start "New thread" --role nope
tw_check "threads start old heavy flag refused" start "New thread" --heavy
tw_check "threads start --mode auto" start "New thread" --mode auto
tw_check "threads start empty task" start "New thread" --task ""
tw_check_stdin "threads start --task stdin" 'a first message
' start "New thread" --task -
tw_check_stdin "threads start --task empty stdin refused" '' start "New thread" --task -
tw_check "threads start --json" start "New thread" --json
tw_check "threads start --wait" start "New thread" --wait
tw_check "threads start --wait --json" start "New thread" --wait --json
tw_check "threads start --notify-me" start "New thread" --notify-me 'bot-cli superbot superbot send "done"'
tw_check "threads start notify flags refused" start "New thread" --notify-me 'echo done' --notify-bot superbot
TW_TOOL=t3_thread_launch
tw_check "threads start asus" start "New thread" --server asus

# Peak: bot and reviewer switch to their _PEAK key; fast_worker,
# deep_worker and visual stay on the base key, and the override forces the
# branch.
tw_env_with_override peak
tw_service_restart
TW_TOOL=t3_thread_launch
tw_check "threads start peak default" start "New thread"
TW_TOOL=t3_thread_launch
tw_check "threads start peak --role bot" start "New thread" --role bot
TW_TOOL=t3_thread_launch
tw_check "threads start peak --role fast_worker" start "New thread" --role fast_worker
TW_TOOL=t3_thread_launch
tw_check "threads start peak --role deep_worker" start "New thread" --role deep_worker
TW_TOOL=t3_thread_launch
tw_check "threads start peak --role reviewer" start "New thread" --role reviewer
TW_TOOL=t3_thread_launch
tw_check "threads start peak --role visual" start "New thread" --role visual
TW_ENV=("${TW_ENV[@]}" "THREADS_MODELS=$TW_TMP/no-peak.env")
tw_service_restart
TW_TOOL=t3_thread_launch
tw_check "threads start peak role without a peak key" start "New thread" --role bot
TW_TOOL=t3_thread_launch
tw_check "threads start peak reviewer without a peak key" start "New thread" --role reviewer
TW_ENV=("${TW_ENV[@]:0:${#TW_ENV[@]}-1}")
tw_service_restart
tw_env_with_override maybe
tw_service_restart
tw_check "threads start invalid peak override" start "New thread"
tw_env_with_override off-peak
tw_service_restart

# The models file a launch reads: missing, and missing the key it asks for.
TW_ENV=("${TW_ENV[@]}" "THREADS_MODELS=$TW_TMP/no-models.env")
tw_service_restart
tw_check "threads start without a models file" start "New thread"
TW_ENV[$((${#TW_ENV[@]} - 1))]="THREADS_MODELS=$TW_TMP/missing-key.env"
tw_service_restart
tw_check "threads start with a role key missing" start "New thread" --role deep_worker
TW_ENV=("${TW_ENV[@]:0:${#TW_ENV[@]}-1}")
tw_service_restart

# A snooze that T3 refuses is a warning, not a failure, after the work landed.
printf 'happy snooze-fails\n' >"$TW_MODE"
tw_check "threads start warns when the snooze fails" start "New thread"
tw_check "threads send warns when the snooze fails" send AAA11111 hello
printf 'happy\n' >"$TW_MODE"

# Send: a launch's own far-future snooze comes back after dispatch; a real
# wake time is left alone; stdin and --fresh reach the server.
TW_TOOL=t3_thread_send
tw_check "threads send" send AAA11111 hello
tw_check "threads send json" send AAA11111 hello --json
TW_TOOL=t3_thread_send
tw_check "threads send --fresh" send AAA11111 hello --fresh
tw_check_stdin "threads send stdin" 'hello from stdin
' send AAA11111 -
tw_check_stdin "threads send stdin keeps quotes" 'the value is `x` and $HOME stays
' send AAA11111 -
tw_check "threads send a real wake time is left alone" send DEADBEEF0A hello
tw_check "threads send machine prefix" send homelab/AAA11111 hello
tw_check "threads send other machine" send asus/ASUS1111 hello
tw_check "threads send bad machine" send foo/bar hello
tw_check "threads send ambiguous" send DEADBEEF hello
tw_check "threads send missing" send zzz999 hello
tw_check "threads send --wait" send AAA11111 hello --wait
tw_check "threads send --notify-me" send AAA11111 hello --notify-me 'echo done'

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
tw_check "threads notify-me without a watcher" notify-me AAA11111 -- echo done
tw_check "threads notify-me list without a watcher" notify-me --list
tw_check "threads start --notify-me without a watcher" start "New thread" --notify-me 'echo done'
tw_check "threads send --notify-me without a watcher" send AAA11111 hello --notify-me 'echo done'
TW_ENV=("${TW_ENV_WITH_WATCHER[@]}")
tw_service_restart

# The watcher sees exactly the registration the spec promises: one command
# string, the machine-qualified target, and waitForWorking on start and send.
tw_reset
tw_call start "Notify thread" --notify-me 'echo "hi there"'
printf '%s' "$OUT" >"$TW_TMP/g.out.raw"
printf '%s' "$ERR" >"$TW_TMP/g.err.raw"
WANT_REGISTER='{"op": "register", "target": "homelab/mcp:thread:home:NEW00001", "command": "echo \"hi there\"", "waitForWorking": true}'
sed -e "s|$TW_TMP|__TW_TMP__|g" "$TW_TMP/g.out.raw" >"$TW_TMP/g.out"
sed -e "s|$TW_TMP|__TW_TMP__|g" "$TW_TMP/g.err.raw" >"$TW_TMP/g.err"
_gmode=check; [ -n "${CT_RECORD_GOLDEN:-}" ] && _gmode=record
if [ "$(tw_watcher_last)" = "$WANT_REGISTER" ] &&
  node "$CT_GOLDEN_PY" "$_gmode" "$TW_GOLDEN" "tw-threads-start-notify-me-registers" "$CODE" "$TW_TMP/g.out" "$TW_TMP/g.err" >"$TW_TMP/g.log" 2>&1; then
  pass "threads start --notify-me registers one command string"
else
  fail "threads start --notify-me registers one command string" "got [$(tw_watcher_last)] want [$WANT_REGISTER] out=[$OUT] $(head -2 "$TW_TMP/g.log" | tr '\n' ' ')"
fi
tw_reset
tw_call notify-me homelab/AAA11111 -- echo "hello world"
WANT_NOTIFY='{"op": "register", "target": "homelab/AAA11111", "command": "echo '\''hello world'\''", "waitForWorking": false}'
if [ "$(tw_watcher_last)" = "$WANT_NOTIFY" ]; then
  pass "threads notify-me joins its words into one shell command"
else
  fail "threads notify-me joins its words into one shell command" "got [$(tw_watcher_last)] want [$WANT_NOTIFY]"
fi
tw_check "threads notify-me register" notify-me homelab/AAA11111 -- echo done
tw_check "threads notify-me --list" notify-me --list
tw_check "threads notify-me --list --json" notify-me --list --json
tw_check "threads notify-me --cancel" notify-me --cancel abcd1234
tw_check "threads notify-me --cancel echoes the id" notify-me --cancel zzzz
tw_reset
tw_call notify-me homelab/AAA11111 --notify-bot superbot
python3 - "$TW_NOTIFY/requests.log" <<'PYEOF' && pass "threads notify-me --notify-bot registers a channel post" || fail "threads notify-me --notify-bot registers a channel post" "got [$(tw_watcher_last)]"
import json, sys
lines = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
cmd = lines[-1].get("command", "") if lines else ""
print(cmd[:240])
sys.exit(0 if "bot-cli superbot superbot send" in cmd and "@superbot homelab/AAA11111 $THREAD_STATUS" in cmd and "notify-thread:" not in cmd and "$THREAD_TITLE" not in cmd and "$THREAD_ID" not in cmd and "$THREAD_LINK" not in cmd and "notify post failed for superbot" in cmd else 1)
PYEOF
tw_check "threads notify-me --notify-bot register" notify-me homelab/AAA11111 --notify-bot superbot
tw_check "threads notify-me --notify-bot unknown bot" notify-me homelab/AAA11111 --notify-bot nosuchbot
# Bound from superbot's own session thread, the registered post names
# that thread as the origin, so its completion wake returns there and
# not to main. Bound from main, it names main.
tw_reset
TW_CALL_ENV=("T3CODE_THREAD_ID=mcp:thread:home:SESS0001")
tw_call notify-me homelab/AAA11111 --notify-bot superbot
TW_CALL_ENV=()
python3 - "$TW_NOTIFY/requests.log" <<'PYEOF' && pass "threads notify-me --notify-bot bound from a session names the origin thread" || fail "threads notify-me --notify-bot bound from a session names the origin thread" "got [$(tw_watcher_last)]"
import json, sys
lines = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
cmd = lines[-1].get("command", "") if lines else ""
print(cmd[:240])
sys.exit(0 if "@superbot homelab/AAA11111 notify-thread:mcp:thread:home:SESS0001 $THREAD_STATUS" in cmd else 1)
PYEOF
tw_reset
TW_CALL_ENV=("T3CODE_THREAD_ID=mcp:thread:home:SESS0001")
tw_call start "Notify thread" --notify-bot superbot
TW_CALL_ENV=()
python3 - "$TW_NOTIFY/requests.log" <<'PYEOF' && pass "threads start --notify-bot bound from a session names the origin thread" || fail "threads start --notify-bot bound from a session names the origin thread" "got [$(tw_watcher_last)]"
import json, sys
lines = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
cmd = lines[-1].get("command", "") if lines else ""
print(cmd[:240])
sys.exit(0 if "notify-thread:mcp:thread:home:SESS0001" in cmd and lines[-1].get("waitForWorking") is True else 1)
PYEOF
tw_reset
TW_CALL_ENV=("T3CODE_THREAD_ID=mcp:thread:home:BOT00003")
tw_call send AAA11111 hello --notify-bot superbot
TW_CALL_ENV=()
python3 - "$TW_NOTIFY/requests.log" <<'PYEOF' && pass "threads send --notify-bot bound from main names the origin thread" || fail "threads send --notify-bot bound from main names the origin thread" "got [$(tw_watcher_last)]"
import json, sys
lines = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
cmd = lines[-1].get("command", "") if lines else ""
print(cmd[:240])
sys.exit(0 if "notify-thread:mcp:thread:home:BOT00003" in cmd and lines[-1].get("waitForWorking") is True else 1)
PYEOF

# Stop, settle, snooze and inbox: the organize actions and their words.
TW_TOOL=t3_thread_interrupt
tw_check "threads stop a running thread" stop AAA11111
tw_check "threads stop an idle thread" stop DEADBEEF0A
tw_check "threads stop with a reason" stop AAA11111 --reason "asked to"
tw_check "threads stop --json" stop AAA11111 --json
TW_TOOL=t3_thread_organize
tw_check "threads settle" settle AAA11111
tw_check "threads settle --reopen" settle SET00001 --reopen
tw_check "threads settle --json" settle AAA11111 --json
TW_TOOL=t3_thread_organize
tw_check "threads snooze" snooze DEADBEEF0B
tw_check "threads snooze --json" snooze DEADBEEF0B --json
TW_TOOL=t3_thread_organize
tw_check "threads snooze short ref" snooze homelab/AAA11111
tw_check "threads inbox a snoozed thread" inbox AAA11111
tw_check "threads inbox a settled thread reopens first" inbox SET00001
tw_check "threads inbox --json" inbox AAA11111 --json

# Wait: a finished run prints its answer, a timeout prints the last item and
# exits 3, and an id that is not there fails at status 1.
tw_check "threads wait finished" wait AAA11111
tw_check "threads wait finished --json" wait AAA11111 --json
tw_check "threads wait timeout" wait AAA11111 --timeout 5
tw_check "threads wait missing" wait zzz999
tw_check "threads wait bad machine" wait foo/bar
tw_check "threads wait other machine" wait asus/ASUS1111
printf 'happy wait-timeout\n' >"$TW_MODE"
tw_check "threads wait still running" wait AAA11111 --timeout 1
tw_check "threads wait still running --json" wait AAA11111 --timeout 1 --json
printf 'happy\n' >"$TW_MODE"

# Schedule: the message path, the direct path in the thread's own session,
# the update of a same-title task, the waiting poll and the refusals.
TW_TOOL=t3_thread_send
tw_check "threads schedule prints the send" schedule AAA11111 brief.md 09:00
tw_check "threads schedule --wait" schedule AAA11111 brief.md 09:00 --wait
tw_check "threads schedule --json" schedule AAA11111 brief.md 09:00 --json
tw_check "threads schedule --json --wait" schedule AAA11111 brief.md 09:00 --json --wait
tw_check "threads schedule absolute prompt" schedule AAA11111 "$TW_TMP/brief.md" 30m
tw_check "threads schedule weekdays" schedule AAA11111 brief.md mon-fri@09:00
tw_check "threads schedule once in the future" schedule AAA11111 brief.md 2027-01-01T09:00:00Z
tw_check "threads schedule once with an offset" schedule AAA11111 brief.md 2027-01-01T16:50:00+05:30 --json
tw_check "threads schedule settled thread" schedule SET00001 brief.md 09:00
tw_check "threads schedule --project" schedule AAA11111 brief.md 09:00 --project "Test Project"
tw_check "threads schedule bad project" schedule AAA11111 brief.md 09:00 --project Nope
tw_check "threads schedule thread without a project" schedule NOPROJ01 brief.md 09:00
tw_check "threads schedule ambiguous thread" schedule DEADBEEF brief.md 09:00
tw_check "threads schedule foreign binding" schedule AAA11111 other.md 09:00
tw_check "threads schedule bad machine" schedule foo/AAA11111 brief.md 09:00
tw_check "threads schedule --list" schedule --list
tw_check "threads schedule --list --all" schedule --list --all
tw_check "threads schedule --list --json" schedule --list --json
tw_check "threads schedule --all without list" schedule --all
tw_check "threads schedule --list --project" schedule --list --project "Test Project"
tw_check "threads schedule --list bad project" schedule --list --project Nope
tw_check "threads schedule --cancel by title" schedule --cancel morning
tw_check "threads schedule --cancel by short id" schedule --cancel dddd4444
tw_check "threads schedule --cancel by full id" schedule --cancel scheduled-task:aaaa1111
tw_check "threads schedule --cancel missing" schedule --cancel nope
tw_check "threads schedule --cancel with project" schedule --cancel morning --project "Test Project"
TW_TOOL=schedule_task
tw_check "threads schedule --disable" schedule --disable morning
tw_check "threads schedule --enable" schedule --enable evening
tw_check "threads schedule --enable --json" schedule --enable evening --json
tw_check "threads schedule --disable missing" schedule --disable nope

# A bot's own schedule wakes it with one word: the task prompt is the file
# stem alone, the title is the stem, and freshSession stays false so every wake
# keeps the bot's context. A word is one task per project: binding the same
# word from the same thread re-times that task, and from another thread in the
# same project it is refused, because the title is how a task is found.
TW_TOOL=t3_thread_send
tw_check "threads schedule --word" schedule AAA11111 brief.md 09:00 --word
tw_check "threads schedule --word --json" schedule AAA11111 brief.md 09:00 --word --json
tw_check "threads schedule --word --wait" schedule AAA11111 brief.md 09:00 --word --wait
tw_check "threads schedule --word absolute prompt" schedule AAA11111 "$TW_TMP/word.md" 30m --word
tw_check "threads schedule --word with --list refused" schedule --list --word
tw_check "threads schedule --word with --cancel refused" schedule --cancel morning --word
tw_check "threads schedule --word explicit value refused" schedule AAA11111 brief.md 09:00 --word=1
tw_check "threads schedule --word from another thread refused" schedule DEADBEEF0A brief.md 09:00 --word
TW_TOOL=t3_thread_send
tw_check "threads schedule --word trailing dot stem" schedule AAA11111 "brief.md." 09:00 --word
TW_TOOL=t3_thread_send
tw_check "threads schedule --word re-times the one task" schedule AAA11111 brief.md 18:00 --word

# The word is the whole prompt: no pointer text, the stem as the title, and
# no fresh session on any wake.
tw_reset
tw_call schedule AAA11111 brief.md 09:00 --word
WAKE_BODY=$(tw_last_calls | python3 -c 'import json,sys; calls=json.load(sys.stdin); msg=calls["t3_thread_send"]["arguments"]["message"]; print(json.dumps(json.loads(msg.split("\n",1)[1]), sort_keys=True))')
WAKE_WANT='{"bindToCurrentThread": true, "enabled": true, "freshSession": false, "projectId": "proj-home", "prompt": "brief", "schedule": {"timeOfDay": "09:00", "type": "fixed_time"}, "scheduledTaskId": "scheduled-task:dddd4444", "title": "brief"}'
if [ "$WAKE_BODY" = "$WAKE_WANT" ] && [ $CODE -eq 0 ]; then
  pass "threads schedule --word prompt is the word alone"
else
  fail "threads schedule --word prompt is the word alone" "body=[$WAKE_BODY] want=[$WAKE_WANT] code=$CODE err=[$ERR]"
fi

# The direct path: the caller is the target thread, so schedule_task runs
# in its own session and prints the bound task at once, even with --wait.
# The service starts with no thread identity or session of its own, the way
# the live long-running service runs. The caller process carries all three
# and the client forwards them by name scoped to the one call, so a pass
# here proves the per-request carry, not service environment.
TW_ENV_WITH_THREAD=("${TW_ENV[@]}")
TW_ENV=("env" "-u" "T3CODE_THREAD_ID" "-u" "T3_MCP_URL" "-u" "T3_MCP_BEARER_TOKEN")
for _word in "${TW_ENV_WITH_THREAD[@]:3}"; do
  case "$_word" in T3_MCP_URL=*|T3_MCP_BEARER_TOKEN=*|T3CODE_THREAD_ID=*) continue ;; esac
  TW_ENV+=("$_word")
done
tw_service_restart
TW_CALL_ENV=(
  "T3CODE_THREAD_ID=thread:home:AAA11111"
  "T3_MCP_URL=http://127.0.0.1:$TW_PORT"
  "T3_MCP_BEARER_TOKEN=$TW_TOKEN"
)
TW_TOOL=schedule_task
tw_check "threads schedule direct" schedule AAA11111 brief.md 09:00
tw_check "threads schedule direct --json" schedule AAA11111 brief.md 09:00 --json
tw_check "threads schedule direct --wait" schedule AAA11111 brief.md 09:00 --wait
TW_TOOL=schedule_task
tw_check "threads schedule direct --word" schedule AAA11111 brief.md 09:00 --word
tw_check "threads schedule --list current thread" schedule --list
tw_check "threads schedule --list current thread all" schedule --list --all

# The thread id reaches the service without its MCP session: scheduling this
# thread refuses at exit 2 and names the raw MCP schedule_task route, instead
# of sending the thread its own schedule_task arguments as if that bound it.
TW_CALL_ENV=("T3CODE_THREAD_ID=thread:home:AAA11111")
tw_check "threads schedule direct without a thread session refused" schedule AAA11111 brief.md 09:00
TW_CALL_ENV=(
  "T3CODE_THREAD_ID=thread:home:AAA11111"
  "T3_MCP_URL=http://127.0.0.1:$TW_PORT"
  "T3_MCP_BEARER_TOKEN=$TW_TOKEN"
)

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
TW_ENV=("${TW_ENV_WITH_THREAD[@]}")
TW_CALL_ENV=()
tw_service_restart

# Plain ps carries a pending count on the state when background tasks are
# still pending, and no change when the count is zero.
printf 'happy pending\n' >"$TW_MODE"
tw_check "threads ps pending background" ps
printf 'happy\n' >"$TW_MODE"

# The read verbs still answer after all of that, and a bad request cannot
# kill the service that answered them.
tw_check "threads ps after the write verbs" ps
tw_call ps
[ $CODE -eq 0 ] && [[ "$OUT" == *"homelab/"* ]] && pass "threads service recovered" || fail "threads service recovered" "code=$CODE out=$OUT err=$ERR"

TW_PASS=$((PASS - TW_PASS0))
TW_FAIL=$((FAIL - TW_FAIL0))
printf 'threads-write: pass=%d fail=%d\n' "$TW_PASS" "$TW_FAIL"
tw_stop
# No exit here: test.sh sources the suites, prints the one total and carries
# the status. An exit on this suite's own failure would hide the body's and
# the other suites' assertions behind it.
