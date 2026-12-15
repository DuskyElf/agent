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
DISCORD_PID=""
THREADS_PID=""
ATPROTO_PID=""

fail() { FAIL=$((FAIL + 1)); printf 'FAIL %s\n  %s\n' "$1" "$2"; }
pass() { PASS=$((PASS + 1)); printf 'ok %s\n' "$1"; }

cleanup() {
  if [ -n "$SRV_PID" ] && kill -0 "$SRV_PID" 2>/dev/null; then kill "$SRV_PID" 2>/dev/null; fi
  if [ -n "$STUB_PID" ] && kill -0 "$STUB_PID" 2>/dev/null; then kill "$STUB_PID" 2>/dev/null; fi
  if [ -n "$DISCORD_PID" ] && kill -0 "$DISCORD_PID" 2>/dev/null; then kill "$DISCORD_PID" 2>/dev/null; fi
  if [ -n "${ATPROTO_PID:-}" ] && kill -0 "$ATPROTO_PID" 2>/dev/null; then kill "$ATPROTO_PID" 2>/dev/null; fi
  if [ -n "${THREADS_PID:-}" ] && kill -0 "$THREADS_PID" 2>/dev/null; then kill "$THREADS_PID" 2>/dev/null; fi
  if [ -n "$TMP" ]; then rm -rf "$TMP"; fi
}
trap cleanup EXIT

TMP=$(mktemp -d)
export CUSTOM_TOOLING_STATE_DIR="$TMP/state"
# The GitHub notifications poller defaults on in the live service. Suites
# run it only where a case turns it on against a stub endpoint, so the
# harness keeps it off and unpointed for every other suite.
export CUSTOM_TOOLING_GH_POLL=0
unset CUSTOM_TOOLING_GH_NOTIFICATIONS_URL CUSTOM_TOOLING_GH_POLL_INTERVAL_MS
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
  # The last expression squeezes table padding to two spaces. The service
  # pads the schedule column from the raw due text ("in 9h" versus "in 10h"),
  # so the padding alone changed with the hour and flaked the ps goldens.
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

# The body is everything the main checkout's own routes are checked on, and it
# costs minutes. A worker that changed one route should not pay for it: pass
# CUSTOM_TOOLING_SUITES=discord to run named suites only, and CUSTOM_TOOLING_SKIP_BODY
# to leave the body out. CUSTOM_TOOLING_CASE=<exact case name> runs one
# helper-driven case only; the case helpers check it and return early. Suite
# setup always runs (the stub, the service and the counters), and these
# procedural blocks still run whole because their steps share one sequence:
# the test.sh body setup checks, the discord gateway sequence and its
# post-checks in discord.sh, the notify socket, daemon-down, scratch and
# firing sequences in notify.sh, the real-session block in inject.sh, the
# prompt chain in bots.sh, and the watcher and schedule sequences in
# threads-write.sh. A full run passes neither.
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

# bot-cli through a stub discord service socket.
# No network, no real tokens: the stub answers routes.channels, send, read
# and reply.context, and send ids hash the text to prove verbatim arrival.
DSTUB="$AGENT/custom-tooling/test/stubs/discord-service.ts"
DISTATE="$TMP/discord"
export DISCORD_STATE="$DISTATE"
mkdir -p "$DISTATE"
node "$DSTUB" >"$TMP/discord-stub.log" 2>&1 &
DISCORD_PID=$!
for _ in $(seq 1 50); do [ -S "$DISTATE/ipc.sock" ] && break; sleep 0.1; done
[ -S "$DISTATE/ipc.sock" ] || { fail "discord-stub-start" "no socket: $(cat "$TMP/discord-stub.log")"; exit 1; }
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }

ct_expect_stdin() {
  local name="$1" words="$2"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  shift 2
  OUT=$(printf '%s' "$words" | "$CLI" bot-cli "$@" 2>"$TMP/stderr"); CODE=$?
  ERR=$(cat "$TMP/stderr")
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
}

# list-channels: the bot's own channel first, then its groups by name. The
# golden pins the order and the exact bytes.
ct_expect "bot-cli list" bot-cli bots list-channels
ct_expect "bot-cli list narrows to the actor" bot-cli taskie list-channels
ct_expect "bot-cli list unknown bot" bot-cli nope list-channels

# send happy path. The frozen id hashes the text, so the golden proves verbatim arrival.
ct_expect "bot-cli send happy" bot-cli bots bot-manager send hello

# send with --reply-to: webhooks cannot reply, so both fall back to a quote plus link.
ct_expect "bot-cli send reply fallback" bot-cli bots bot-manager send hello --reply-to 999

# Unreadable reply target: the link alone. An id that is no message in the
# channel: refused, with nothing posted.
ct_expect "bot-cli unreadable reply target" bot-cli bots bot-manager send hello --reply-to 111
ct_expect "bot-cli empty reply context" bot-cli bots bot-manager send hello --reply-to 222

# send with one --file.
printf 'file body\n' >"$TMP/attach.txt"
ct_expect "bot-cli send one file" bot-cli bots bot-manager send --file "$TMP/attach.txt" "with file"

# A message holding a backtick, a $ and a lone quote passes through as one argument.
SPECIAL='the value is `abc` and $HOME stays plus lone '\'' quote'
ct_expect "bot-cli special chars" bot-cli bots bot-manager send "$SPECIAL"

# send - reads stdin on both, minus one trailing newline.
ct_expect_stdin "bot-cli stdin" 'hello via stdin
' bots bot-manager send -
ct_expect_stdin "bot-cli stdin keeps backticks and dollars" 'the value is `x` and $HOME is literal
' bots bot-manager send -
ct_expect_stdin "bot-cli stdin multiline" 'first line\n\nthird line\n' bots bot-manager send -
ct_expect_stdin "bot-cli empty stdin refused" '' bots bot-manager send -
ct_expect_stdin "bot-cli empty stdin with file" '' bots bot-manager send - --file "$TMP/attach.txt"
# A Pi tool call has no stdin, so - through the tool refuses with one clear
# line. The human CLI always carries stdin (possibly empty), so this goes
# through the raw socket the way the Pi tool does: no stdin field at all.
raw '{"command": "custom-tooling bot-cli bots bot-manager send -"}'
[[ "$OUT" == *'"ok":false'* && "$OUT" == *'"exitCode":1'* && "$OUT" == *'bot-cli: - reads stdin, but the tool call carries none; pass the message as an argument'* ]] && pass "bot-cli dash without stdin refused" || fail "bot-cli dash without stdin refused" "out=[$OUT]"

# Empty human stdin is the ct_expect_stdin empty case above, kept as its golden.

# read with defaults and with --limit/--before. Plain read is compact;
# --ids restores the backend line with its full header.
ct_expect "bot-cli read defaults" bot-cli bots bot-manager read
ct_expect "bot-cli read limit and before" bot-cli bots bot-manager read --limit 5 --before 77
ct_expect "bot-cli read ids" bot-cli bots bot-manager read --ids
# --since takes a snowflake boundary, inclusive, or an ISO timestamp.
# --mention keeps lines whose text contains @NAME. Both apply after the
# fetch, together with --limit, --before and --ids.
ct_expect "bot-cli read since inclusive" bot-cli bots bot-manager read --since 1579808191552950314
ct_expect "bot-cli read since after first" bot-cli bots bot-manager read --since 1579808191552950315
ct_expect "bot-cli read since iso" bot-cli bots bot-manager read --since 2026-12-12T01:34:00+00:00
ct_expect "bot-cli read mention" bot-cli bots bot-manager read --mention superbot
ct_expect "bot-cli read since and mention ids" bot-cli bots bot-manager read --limit 5 --before 77 --since 1579808191552950314 --mention superbot --ids
ct_expect "bot-cli read mention empty" bot-cli bots bot-manager read --mention nobody
# A read whose final result has zero lines prints no messages at exit 0,
# in plain and --ids modes, whether the backend answered zero lines or a
# filter dropped them all. The stub's zz channel (104) answers zero lines.
ct_expect "bot-cli read since empty" bot-cli bots bot-manager read --since 1579808191552950316
ct_expect "bot-cli read since empty ids" bot-cli bots bot-manager read --since 1579808191552950316 --ids
ct_expect "bot-cli read empty channel" bot-cli bots zz read
ct_expect "bot-cli bot help" bot-cli bots --help
ct_expect "bot-cli channel help" bot-cli bots bot-manager --help
ct_expect "bot-cli read help" bot-cli bots bot-manager read --help
ct_expect "bot-cli read bad since" bot-cli bots bot-manager read --since yesterday

# Refusals: unknown bot, unknown channel, ambiguous name, over-long message.
ct_expect "bot-cli unknown bot" bot-cli nope bot-manager send hi
ct_expect "bot-cli unknown channel" bot-cli bots nowhere send hi
ct_expect "bot-cli unknown channel read" bot-cli bots nowhere read
ct_expect "bot-cli ambiguous name" bot-cli bots dup send hi
ct_expect "bot-cli stored name beats derived" bot-cli bots nick send hi
LONGMSG=$(python3 -c 'print("x" * 2001)')
ct_expect "bot-cli over-long message" bot-cli bots bot-manager send "$LONGMSG"

# Usage sampled once per tool: one help and two refusals. The bad reply id
# case is a validation refusal, not formatter wording, so it is the second.
ct_expect "bot-cli --help alone" bot-cli --help
ct_expect "bot-cli no args" bot-cli
ct_expect "bot-cli send bad reply id" bot-cli bots bot-manager send hi --reply-to soon

# A dead discord service names the unit on both, with status 1.
export DISCORD_STATE="$TMP/dead-discord"
mkdir -p "$DISCORD_STATE"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
ct_expect "bot-cli dead service" bot-cli bots bot-manager send hi
ct_expect "bot-cli dead service list" bot-cli bots list-channels
export DISCORD_STATE="$DISTATE"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
call bot-cli bots list-channels
[ $CODE -eq 0 ] && [[ "$OUT" == *"#bot-manager bot bots"* ]] && pass "bot-cli service recovered" || fail "bot-cli service recovered" "code=$CODE out=$OUT"

# atproto against a stub appview, at a temp index. Nothing here touches
# the real index or the real keys.
REAL_INDEX="$AGENT/notes/state/atproto-index.md"
REAL_SUM=""
[ -f "$REAL_INDEX" ] && REAL_SUM=$(sha1sum "$REAL_INDEX" | cut -d' ' -f1)
APORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
AMODE="$TMP/atproto-mode"
printf 'happy\n' >"$AMODE"
node "$AGENT/custom-tooling/test/stubs/atproto-server.ts" "$APORT" "$AMODE" >"$TMP/atproto-stub.log" 2>&1 &
ATPROTO_PID=$!
sleep 0.5
if ! kill -0 "$ATPROTO_PID" 2>/dev/null; then fail "atproto-stub-start" "stub died: $(cat "$TMP/atproto-stub.log")"; exit 1; fi
printf 'BSKY_HANDLE=duskyelf.com\n' >"$TMP/atproto.env"
export CUSTOM_TOOLING_ATPROTO_URL="http://127.0.0.1:$APORT/xrpc"
export CUSTOM_TOOLING_ATPROTO_INDEX="$TMP/atproto-index.md"
export ATPROTO_KEYS="$TMP/atproto.env"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }

# One refresh against the stub, asserted against the frozen answer. On
# success the rewritten index is checked too: line 1 carries the stamp
# (matched by pattern) and the body past line 3 is frozen exactly.
atproto_refresh_check() {
  local name="$1" want_mode="$2"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi

  printf '%s\n' "$want_mode" >"$AMODE"
  rm -f "$TMP/atproto-index.md"
  call atproto refresh
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
  if [ "$CODE" -eq 0 ]; then
    local stamp='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[+]05:30 [|] public reads: .* [|] not read: .*likes, colibri$'
    tail -n +4 "$TMP/atproto-index.md" >"$TMP/g.out"
    : >"$TMP/g.err"
    if head -n 1 "$TMP/atproto-index.md" | grep -Eq "$stamp" &&
      node "$CT_GOLDEN_PY" check "$CT_GOLDEN" "main-$(ct_slug "$name")-index" 0 "$TMP/g.out" "$TMP/g.err" >"$TMP/g.log" 2>&1; then
      pass "$name file"
    elif [ -n "${CT_RECORD_GOLDEN:-}" ] && head -n 1 "$TMP/atproto-index.md" | grep -Eq "$stamp"; then
      node "$CT_GOLDEN_PY" record "$CT_GOLDEN" "main-$(ct_slug "$name")-index" 0 "$TMP/g.out" "$TMP/g.err"
      pass "$name file"
    else
      fail "$name file" "stamp or body past line 3 differs, or index missing"
    fi
  else
    [ ! -f "$TMP/atproto-index.md" ] && pass "$name keeps the old file" || fail "$name keeps the old file" "index was written on failure"
  fi
}

# CLI surface without the network: one help and two refusals, frozen.
ct_expect "atproto --help" atproto --help
ct_expect "atproto bad verb" atproto likes
ct_expect "atproto refresh extra arg" atproto refresh extra
atproto_refresh_check "atproto refresh happy" happy
atproto_refresh_check "atproto one feed error" feed-error
atproto_refresh_check "atproto own feed error" own-fail
atproto_refresh_check "atproto profile unread" profile-fail
atproto_refresh_check "atproto follows refuse" follows-fail

# The handle comes from the keys file, and the secret never leaks into
# stdout, stderr or the index.
printf 'BSKY_HANDLE=other.test\nBSKY_APP_PASSWORD=supersecret-value-xyz\n' >"$TMP/atproto.env"
printf 'happy\n' >"$AMODE"
rm -f "$TMP/atproto-index.md"
call atproto refresh
ct_golden "main-atproto-handle" "atproto handle" "$CODE" "$OUT" "$ERR"
if [[ "$OUT$ERR" == *"supersecret"* ]] || { [ -f "$TMP/atproto-index.md" ] && grep -q "supersecret" "$TMP/atproto-index.md"; }; then
  fail "atproto secret stays out" "secret leaked"
else
  pass "atproto secret stays out"
fi
[[ "$OUT" == *"wrote"* ]] && pass "atproto other handle runs" || fail "atproto other handle runs" "out=[$OUT]"

# An unreadable keys file warns and the pass still runs.
rm -f "$TMP/atproto.env"
mkdir -p "$TMP/atproto.env"
printf 'happy\n' >"$AMODE"
rm -f "$TMP/atproto-index.md"
call atproto refresh
[ "$CODE" -eq 0 ] && [[ "$ERR" == *"atproto"*"cannot read"* ]] && pass "atproto unreadable keys warns" || fail "atproto unreadable keys warns" "code=$CODE err=[$ERR]"
rm -rf "$TMP/atproto.env"
printf 'BSKY_HANDLE=duskyelf.com\n' >"$TMP/atproto.env"

if [ -n "$REAL_SUM" ]; then
  NOW_SUM=$(sha1sum "$REAL_INDEX" | cut -d' ' -f1)
  [ "$NOW_SUM" = "$REAL_SUM" ] && pass "atproto real index untouched" || fail "atproto real index untouched" "real index was rewritten"
else
  [ ! -f "$REAL_INDEX" ] && pass "atproto real index untouched" || fail "atproto real index untouched" "real index appeared"
fi

# threads ps and read against a stub MCP endpoint. The service reads a
# throwaway config file under a throwaway HOME and prefers its own
# T3_MCP_URL and T3_MCP_BEARER_TOKEN from its environment. The bearer is
# fake and no assertion echoes it; nothing touches the real token or index.
TSTUB="$AGENT/custom-tooling/test/stubs/threads-server.ts"
TPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
TMODE="$TMP/threads-mode"
printf 'happy\n' >"$TMODE"
node "$TSTUB" "$TPORT" "$TMODE" >"$TMP/threads-stub.log" 2>&1 &
THREADS_PID=$!
sleep 0.5
if ! kill -0 "$THREADS_PID" 2>/dev/null; then fail "threads-stub-start" "stub died: $(cat "$TMP/threads-stub.log")"; exit 1; fi
THREADS_HOME="$TMP/t3home"
mkdir -p "$THREADS_HOME/.pi/user/t3mcp"
printf '{"url": "http://127.0.0.1:%s", "token": "stub-fake-bearer-%s"}' "$TPORT" "$$-$RANDOM" >"$THREADS_HOME/.pi/user/t3mcp/config.json"
export T3_MCP_URL="http://127.0.0.1:$TPORT"
export T3_MCP_BEARER_TOKEN="stub-fake-bearer-$$-$RANDOM"
export HOME="$THREADS_HOME"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }

ct_threads() {
  local name="$1"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  shift
  call threads "$@"
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
}

ct_threads_stdin() {
  local name="$1" words="$2"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  shift 2
  OUT=$(printf '%s' "$words" | "$CLI" threads "$@" 2>"$TMP/stderr"); CODE=$?
  ERR=$(cat "$TMP/stderr")
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
}

# Usage sampled once: one help and two refusals.
ct_threads "threads --help" --help
ct_threads "threads bad verb" frobnicate
ct_threads "threads ps bad limit" ps --limit 0

# ps happy paths: rows, widths, schedule cells and the settled switch.
ct_threads "threads ps" ps
ct_threads "threads ps --search" ps --search Unsettled
ct_threads "threads ps search miss" ps --search zzz-no-match
ct_threads "threads ps --include-settled" ps --include-settled
ct_threads "threads ps --limit" ps --limit 2
ct_threads "threads ps --json" ps --json
ct_threads "threads ps abbrev flag" ps --proj Test
ct_threads "threads ps negative limit" ps --limit -5

# ps project paths: one machine answers, neither does, and empty is usage.
ct_threads "threads ps one project" ps --project "Test Project"
ct_threads "threads ps bad project" ps --project Nope
ct_threads "threads ps bad project json" ps --project Nope --json
ct_threads "threads ps empty project" ps --project ""

# read paths: defaults, limits, tool-call filtering and the char cap.
ct_threads "threads read" read AAA11111
ct_threads "threads read --limit" read AAA11111 --limit 3
ct_threads "threads read --no-toolcalls" read AAA11111 --no-toolcalls
ct_threads "threads read filtered --limit" read AAA11111 --no-toolcalls --limit 3
ct_threads "threads read --full" read AAA11111 --full
ct_threads "threads read --full=C" read AAA11111 --full=100
ct_threads "threads read --json" read AAA11111 --json
ct_threads "threads read filtered --json" read AAA11111 --no-toolcalls --json
ct_threads "threads read machine prefix" read homelab/AAA11111
ct_threads "threads read other machine" read asus/ASUS1111
ct_threads "threads read bad machine" read foo/bar
ct_threads "threads read ambiguous" read DEADBEEF
ct_threads "threads read missing" read zzz999
ct_threads_stdin "threads read stdin" 'AAA11111' read -

# A running thread whose tail page comes back empty while the thread has
# items (apalaka's own-thread report): plain read retries with a full page
# and prints the last items, and a read that stays empty fails loud instead
# of succeeding with no output. The frozen goldens have no such path, so
# these two checks call the wrapper only.
printf 'happy read-empty\n' >"$TMODE"
call threads read AAA11111 --limit 3
[ $CODE -eq 0 ] && [[ "$OUT" == *"dynamic_tool: dynamic call"* && "$OUT" == *"assistant: third answer"* && "$OUT" == *"user: last word"* ]] && pass "threads read retries a full page when the tail page is empty" || fail "threads read empty tail page" "code=$CODE out=[$OUT] err=[$ERR]"
printf 'happy read-empty-always\n' >"$TMODE"
call threads read AAA11111 --limit 3
[ $CODE -ne 0 ] && [[ "$ERR" == *"returned no items"* ]] && pass "threads read fails loud when a busy thread reads empty" || fail "threads read busy but empty" "code=$CODE out=[$OUT] err=[$ERR]"
printf 'happy\n' >"$TMODE"

# A linked machine that does not answer: one stderr line, and the other
# machine's rows still print. The stub reports the failure as a
# tool error, the way homelab reports an unreachable peer.
printf 'asus-down\n' >"$TMODE"
ct_threads "threads ps asus down" ps
ct_threads "threads ps asus down json" ps --json
ct_threads "threads read home when asus down" read AAA11111
ct_threads "threads read asus down" read asus/ASUS1111

# No link at all: the not-linked row and stderr line, answered by homelab.
printf 'unlinked\n' >"$TMODE"
ct_threads "threads ps unlinked" ps
ct_threads "threads read unlinked" read asus/ASUS1111

# Nothing answers: exit 1, with both error lines.
printf 'all-down\n' >"$TMODE"
ct_threads "threads ps all down" ps
ct_threads "threads ps all down json" ps --json
printf 'happy\n' >"$TMODE"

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
