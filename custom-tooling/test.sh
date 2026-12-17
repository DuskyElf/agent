#!/usr/bin/env bash
# Self-test for the custom-tooling service. Starts the service in a temporary
# directory and asserts, for each tool: the happy path, the --help, the
# index, one refusal, and that a bad request cannot kill the daemon.
# Runs with no network and no credentials: search answers from a local stub.
set -u

AGENT="${CUSTOM_TOOLING_REPO:-$HOME/.pi/agent}"
SVC="$AGENT/custom-tooling/src/service.ts"
CLI="$AGENT/custom-tooling/bin/custom-tooling"
STUB="$AGENT/custom-tooling/test/stubs/search-server.ts"

# The suites measure the service through its client CLI. Nothing here
# compares against a second implementation: a case asserts the code,
# stdout and stderr frozen in test/goldens/main.json, re-frozen with
# CT_RECORD_GOLDEN=1. The gcroot holds only the service wrapper and no suite
# needs it, so a checkout runs as it stands.
CT_GOLDEN="$AGENT/custom-tooling/test/goldens/main.json"
CT_GOLDEN_PY="$AGENT/custom-tooling/test/golden.ts"

# The service under test spawns bare `zk`, which the live wrapper puts on
# PATH from nixpkgs. This script starts the service with node directly, so
# it must put zk on PATH itself when the caller did not. Resolving from
# nixpkgs gives the same store path the wrapper carries.
if ! command -v zk >/dev/null 2>&1; then
  ZK_BIN=$(nix-build --no-out-link -E 'with import <nixpkgs> {}; lib.getBin zk' 2>/dev/null) && [ -n "$ZK_BIN" ] && export PATH="$ZK_BIN/bin:$PATH"
fi
command -v zk >/dev/null 2>&1 || { printf 'FAIL zk-bootstrap\n  zk not on PATH and nix-build could not resolve it\n'; exit 1; }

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
node "$STUB" "$PORT" >"$TMP/stub-port" 2>"$TMP/stub.log" &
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

# Run the service once and assert the frozen answer: the code, stdout and
# stderr in goldens/main.json under the case name. ct_normalize blanks the
# run's own tmp dir, repo path and stub port, which differ per run.
ct_slug() { printf '%s' "$1" | tr -cs 'A-Za-z0-9' '-' | sed 's/^-*//;s/-*$//'; }
ct_normalize() {
  # The last expression squeezes table padding to two spaces.
  local -a exprs=(-e "s|$TMP|__TMP__|g" -e "s|$AGENT|__AGENT__|g" -e 's/"ageSeconds": [0-9][0-9]*/"ageSeconds": N/g' -e 's/"updatedAt": "[^"]*"/"updatedAt": "STUB_TIME"/g' -e 's/in [0-9][0-9]*[mhd]\b/in __DUE__/g' -e 's/[0-9][0-9]*[mhd] ago/__AGO__/g' -e 's/  +/  /g')
  [ -n "${TPORT:-}" ] && exprs+=(-e "s|$TPORT|__TPORT__|g")
  [ -n "${PORT:-}" ] && exprs+=(-e "s|$PORT|__PORT__|g")
  sed "${exprs[@]}"
}
ct_golden() {
  local slug="$1" name="$2" code="$3" out="$4" err="$5"
  printf '%s' "$out" | ct_normalize >"$TMP/g.out"
  printf '%s' "$err" | ct_normalize >"$TMP/g.err"
  if [ -n "${CT_RECORD_GOLDEN:-}" ]; then
    node "$CT_GOLDEN_PY" record "$CT_GOLDEN" "$slug" "$code" "$TMP/g.out" "$TMP/g.err" || fail "$name" "golden record failed"
    pass "$name"
    return
  fi
  if node "$CT_GOLDEN_PY" check "$CT_GOLDEN" "$slug" "$code" "$TMP/g.out" "$TMP/g.err" >"$TMP/g.log" 2>&1; then
    pass "$name"
  else
    fail "$name" "$(head -4 "$TMP/g.log" | tr '\n' ' ')"
  fi
}
ct_expect() {
  local name="$1"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  shift
  call "$@"
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
}

# The body is everything the main checkout routes are checked on, and it
# costs minutes. A worker that changed one route should not pay for it: pass
# CUSTOM_TOOLING_SUITES=fetch to run named suites only, and CUSTOM_TOOLING_SKIP_BODY
# to leave the body out. CUSTOM_TOOLING_CASE=<exact case name> runs one
# helper-driven case only; the case helpers check it and return early. Suite
# setup always runs (the stub, the service and the counters), and these
# procedural blocks still run whole because their steps share one sequence.
# A full run passes neither.
run_body() {
# zk refusal: a flag zk does not know. The golden pins status, stdout and stderr.
ct_expect "zk refusal" zk list --bogus-flag-xyz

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

ct_expect "search --help" search --help

# Usage refusals sampled once: a range refusal and an unknown flag. Per-flag
# argparse wording is the formatter's, not this service's contract.
ct_expect "search bad limit" search "stub probe words" --limit 999
ct_expect "search unknown flag" search "stub probe words" --bogus

# search refusal: no keys file. The JSON error is on stdout, status 1. The service reads SEARCH_KEYS from its own environment,
# so restart it bare.
export SEARCH_KEYS="$TMP/keys-missing.env"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
ct_expect "search refusal" search "stub probe words"
export SEARCH_KEYS="$TMP/keys.env"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }

# search limit: each stub route below sends five hits and the cases ask
# for three, so the goldens pin exactly three results per provider. Gitbot
# saw --limit 3 answer ten on tinyfish, which has no count parameter and
# must truncate after fetch. The service reads provider URLs from its own
# environment, so restart it pointed at the many-hit routes, then restore.
printf 'TINYFISH_API_KEY=test-key\n' >> "$SEARCH_KEYS"
export CUSTOM_TOOLING_TAVILY_URL="http://127.0.0.1:$PORT/tavily-many"
export CUSTOM_TOOLING_EXA_URL="http://127.0.0.1:$PORT/exa-many"
export CUSTOM_TOOLING_TINYFISH_URL="http://127.0.0.1:$PORT/tinyfish-many"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
ct_expect "search limit tavily" search --provider tavily "stub probe words" --limit 3
ct_expect "search limit exa" search --provider exa "stub probe words" --limit 3
ct_expect "search limit tinyfish" search --provider tinyfish "stub probe words" --limit 3
printf 'TAVILY_API_KEY=test-key\nEXA_API_KEY=test-key\n' > "$SEARCH_KEYS"
export CUSTOM_TOOLING_TAVILY_URL="http://127.0.0.1:$PORT/tavily-ok"
export CUSTOM_TOOLING_EXA_URL="http://127.0.0.1:$PORT/exa-ok"
export CUSTOM_TOOLING_TINYFISH_URL="http://127.0.0.1:$PORT/tinyfish-many"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }

# Bad requests cannot kill the daemon: garbage, wrong shape, unknown tool.
raw 'not json'
[[ "$OUT" == *'"ok":false'* ]] && pass "garbage refused" || fail "garbage" "out=$OUT"
raw '{"op":"register","target":"x"}'
[[ "$OUT" == *'"ok":false'* ]] && pass "wrong shape refused" || fail "wrong shape" "out=$OUT"
call frobnicate
[ $CODE -ne 0 ] && pass "unknown tool refused" || fail "unknown tool" "code=$CODE"
call zk list -n 1
[ $CODE -eq 0 ] && [[ "$OUT" == *"hello test note"* ]] && pass "daemon still answers" || fail "daemon survival" "code=$CODE out=$OUT err=$ERR"

}

[ -n "${CUSTOM_TOOLING_SKIP_BODY:-}" ] || run_body

for _suite in "$AGENT"/custom-tooling/test/*.sh; do
  [ -f "$_suite" ] || continue
  case "$(basename "$_suite" .sh)" in
    ${CUSTOM_TOOLING_SUITES:-*}) ;;
    *) continue ;;
  esac
  . "$_suite"
done

# The suites share these counters, so one total covers the main body and
# every suite, and one failing assertion anywhere fails the run. The line
# carries the status, so a green total cannot be printed by a red run.
STATUS=0
[ "$FAIL" -eq 0 ] || STATUS=1
printf '\npass=%d fail=%d assertions=%d exit=%d\n' "$PASS" "$FAIL" "$((PASS + FAIL))" "$STATUS"
exit "$STATUS"
