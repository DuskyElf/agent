#!/usr/bin/env bash
# Self-test for the custom-tooling service. Starts the service in a temporary
# directory and asserts, for each tool: the happy path, the --help, the
# index, one refusal, and that a bad request cannot kill the daemon.
# Runs with no network and no credentials: search answers from a local stub.
set -u

AGENT="$HOME/.pi/agent"
SVC="$AGENT/custom-tooling/service.ts"
CLI="$AGENT/custom-tooling/bin/custom-tooling"
STUB="$AGENT/custom-tooling/stub-search-server.py"

PASS=0
FAIL=0
TMP=""
SRV_PID=""
STUB_PID=""

fail() { FAIL=$((FAIL + 1)); printf 'FAIL %s\n  %s\n' "$1" "$2"; }
pass() { PASS=$((PASS + 1)); printf 'ok %s\n' "$1"; }

cleanup() {
  if [ -n "$SRV_PID" ] && kill -0 "$SRV_PID" 2>/dev/null; then kill "$SRV_PID" 2>/dev/null; fi
  if [ -n "$STUB_PID" ] && kill -0 "$STUB_PID" 2>/dev/null; then kill "$STUB_PID" 2>/dev/null; fi
  if [ -n "$TMP" ]; then rm -rf "$TMP"; fi
}
trap cleanup EXIT

TMP=$(mktemp -d)
export CUSTOM_TOOLING_STATE_DIR="$TMP/state"
export CUSTOM_TOOLING_TAVILY_URL="http://127.0.0.1:PORT_PLACEHOLDER/tavily-ok"
SOCK="$TMP/state/custom-tooling.sock"

# Free local port for the stub, then start it.
PORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
export CUSTOM_TOOLING_TAVILY_URL="http://127.0.0.1:$PORT/tavily-ok"
export CUSTOM_TOOLING_EXA_URL="http://127.0.0.1:$PORT/exa-ok"
python3 "$STUB" "$PORT" >"$TMP/stub-port" 2>"$TMP/stub.log" &
STUB_PID=$!
sleep 0.5
if ! kill -0 "$STUB_PID" 2>/dev/null; then fail "stub-start" "stub died: $(cat "$TMP/stub.log")"; exit 1; fi

# Throwaway notebook and throwaway keys; nothing here touches the real ones.
export ZK_NOTEBOOK_DIR="$TMP/notes"
mkdir -p "$ZK_NOTEBOOK_DIR/.zk"
touch "$ZK_NOTEBOOK_DIR/.zk/config.toml"
printf '# hello test note\n\nsome content here\n' >"$ZK_NOTEBOOK_DIR/test-note.md"
export SEARCH_KEYS="$TMP/keys.env"
printf 'TAVILY_API_KEY=test-key\nEXA_API_KEY=test-key\n' >"$SEARCH_KEYS"

node "$SVC" >"$TMP/service.log" 2>&1 &
SRV_PID=$!
wait_for_sock() {
  for _ in $(seq 1 50); do [ -S "$SOCK" ] && return 0; sleep 0.1; done
  return 1
}
restart_service() {
  if [ -n "$SRV_PID" ] && kill -0 "$SRV_PID" 2>/dev/null; then kill "$SRV_PID" 2>/dev/null; fi
  for _ in $(seq 1 50); do kill -0 "$SRV_PID" 2>/dev/null || break; sleep 0.1; done
  rm -f "$SOCK"
  node "$SVC" >"$TMP/service.log" 2>&1 &
  SRV_PID=$!
}
wait_for_sock || { fail "service-start" "no socket: $(cat "$TMP/service.log")"; exit 1; }
SOCK_MODE=$(stat -c %a "$SOCK")
[ "$SOCK_MODE" = "600" ] && pass "socket is 0600" || fail "socket mode" "got $SOCK_MODE"

call() {
  OUT=$("$CLI" "$@" 2>"$TMP/stderr"); CODE=$?
  ERR=$(cat "$TMP/stderr")
}

raw() {
  OUT=$(printf '%s\n' "$1" | node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{import("net").then(({default:net})=>{const s=net.createConnection(process.env.CT_SOCK);s.on("connect",()=>s.write(b));s.on("data",d=>{process.stdout.write(d);s.end()});s.on("error",e=>{process.stderr.write(e.message);process.exit(1)})})})' 2>"$TMP/stderr"); CODE=$?
  ERR=$(cat "$TMP/stderr")
}
export CT_SOCK="$SOCK"

# The index answers with no arguments.
call
[ $CODE -eq 0 ] && [[ "$OUT" == *"zk - "* && "$OUT" == *"search - "* ]] && pass "index lists zk and search" || fail "index" "code=$CODE out=$OUT"

# zk happy path.
call zk list -n 5
[ $CODE -eq 0 ] && [[ "$OUT" == *"hello test note"* ]] && pass "zk happy path" || fail "zk happy" "code=$CODE out=$OUT err=$ERR"

# zk --help carries the flags.
call zk --help
[ $CODE -eq 0 ] && [[ "$OUT" == *"--match"* ]] && pass "zk --help" || fail "zk --help" "code=$CODE out=$OUT"

# A command's stdout, stderr and status match the Python tool exactly.
parity() {
  local name="$1" tool="$2"
  shift 2
  local py_out py_err py_code
  py_out=$("$AGENT/bin/$tool" "$@" 2>"$TMP/py-err"); py_code=$?
  py_err=$(cat "$TMP/py-err")
  call "$tool" "$@"
  if [ "$CODE" -eq "$py_code" ] && [ "$OUT" = "$py_out" ] && [ "$ERR" = "$py_err" ]; then
    pass "$name"
  else
    fail "$name" "code=$CODE/$py_code out=[$OUT] pyout=[$py_out] err=[$ERR] pyerr=[$py_err]"
  fi
}

# zk refusal: a flag zk does not know, with zk's own status and stderr.
call zk list --bogus-flag-xyz
[ $CODE -ne 0 ] && [[ -n "$ERR" ]] && pass "zk refusal" || fail "zk refusal" "code=$CODE out=$OUT err=$ERR"
parity "zk refusal matches python" zk list --bogus-flag-xyz

# search happy path against the stub, pinned to tavily.
call search --provider tavily "stub probe words" --limit 1
[ $CODE -eq 0 ] && [[ "$OUT" == *'"provider": "tavily"'* && "$OUT" == *"Stub Tavily Hit"* ]] && pass "search happy path" || fail "search happy" "code=$CODE out=$OUT err=$ERR"

# search falls through to exa when tavily answers 500. The endpoint comes
# from the service's own environment, so this phase starts the service
# pointed at the failing stub route.
export CUSTOM_TOOLING_TAVILY_URL="http://127.0.0.1:$PORT/tavily-500"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
call search "stub probe words" --limit 1
[ $CODE -eq 0 ] && [[ "$OUT" == *'"provider": "exa"'* && "$OUT" == *"Stub Exa Hit"* ]] && pass "search fallback" || fail "search fallback" "code=$CODE out=$OUT err=$ERR"
export CUSTOM_TOOLING_TAVILY_URL="http://127.0.0.1:$PORT/tavily-ok"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }

# search --help matches the Python tool exactly.
PYTHON_HELP=$("$AGENT/bin/search" --help 2>&1)
call search --help
[ $CODE -eq 0 ] && [ "$OUT" = "$PYTHON_HELP" ] && pass "search --help matches python" || fail "search --help" "code=$CODE diff-out=$OUT"

# argparse answers -h anywhere, on stdout, with status 0.
parity "search -h after a query" search "stub probe words" -h

# Usage refusals: same words, same stream, same status 2.
parity "search bad limit parity" search "stub probe words" --limit 999
parity "search missing limit value parity" search --limit
parity "search unknown flag parity" search "stub probe words" --bogus
parity "search bad freshness parity" search --freshness bogus "stub probe words"
parity "search bad provider parity" search --provider nope "stub probe words"

# search refusal: no keys file. The JSON error goes where Python puts it:
# stdout, status 1. The service reads SEARCH_KEYS from its own environment,
# so restart it bare.
export SEARCH_KEYS="$TMP/keys-missing.env"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
call search "stub probe words"
[ $CODE -ne 0 ] && [[ "$OUT$ERR" == *"no keys file at"* ]] && pass "search refusal" || fail "search refusal" "code=$CODE out=$OUT err=$ERR"
parity "search refusal matches python" search "stub probe words"
export SEARCH_KEYS="$TMP/keys.env"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }

# search refusal: a limit past the range.
call search "stub probe words" --limit 999
[ $CODE -ne 0 ] && [[ "$OUT$ERR" == *"must be 1 to 20"* ]] && pass "search bad limit" || fail "search bad limit" "code=$CODE out=$OUT err=$ERR"

# whoami maps an unknown thread to no bot, and needs an id.
call whoami does-not-exist
[ $CODE -eq 0 ] && [[ "$OUT" == *'"bot": null'* ]] && pass "whoami unknown thread" || fail "whoami" "code=$CODE out=$OUT"
call whoami
[ $CODE -ne 0 ] && pass "whoami refusal" || fail "whoami refusal" "code=$CODE out=$OUT"

# Bad requests cannot kill the daemon: garbage, wrong shape, unknown tool.
raw 'not json'
[[ "$OUT" == *'"ok":false'* ]] && pass "garbage refused" || fail "garbage" "out=$OUT"
raw '{"op":"register","target":"x"}'
[[ "$OUT" == *'"ok":false'* ]] && pass "wrong shape refused" || fail "wrong shape" "out=$OUT"
call frobnicate
[ $CODE -ne 0 ] && pass "unknown tool refused" || fail "unknown tool" "code=$CODE"
call zk list -n 1
[ $CODE -eq 0 ] && [[ "$OUT" == *"hello test note"* ]] && pass "daemon still answers" || fail "daemon survival" "code=$CODE out=$OUT err=$ERR"

printf '\npass=%d fail=%d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
