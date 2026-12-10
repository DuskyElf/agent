#!/usr/bin/env bash
# Self-test for the custom-tooling service. Starts the service in a temporary
# directory and asserts, for each tool: the happy path, the --help, the
# index, one refusal, and that a bad request cannot kill the daemon.
# Runs with no network and no credentials: search answers from a local stub.
set -u

AGENT="${CUSTOM_TOOLING_REPO:-$HOME/.pi/agent}"
SVC="$AGENT/custom-tooling/service.ts"
CLI="$AGENT/custom-tooling/bin/custom-tooling"
STUB="$AGENT/custom-tooling/stub-search-server.py"

# The suites measure the service through its client CLI. Nothing here
# compares against a second implementation: a case asserts the code,
# stdout and stderr frozen in test/goldens/main.json, re-frozen with
# CT_RECORD_GOLDEN=1. bin/ is installed, not checked in, and no suite
# needs it, so a checkout runs as it stands.
CT_GOLDEN="$AGENT/custom-tooling/test/goldens/main.json"
CT_GOLDEN_PY="$AGENT/custom-tooling/test/golden.py"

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

# Run the service once and assert the frozen answer: the code, stdout and
# stderr in goldens/main.json under the case name. ct_normalize blanks the
# run's own tmp dir, repo path and stub port, which differ per run.
ct_slug() { printf '%s' "$1" | tr -cs 'A-Za-z0-9' '-' | sed 's/^-*//;s/-*$//'; }
ct_normalize() {
  local -a exprs=(-e "s|$TMP|__TMP__|g" -e "s|$AGENT|__AGENT__|g" -e 's/"ageSeconds": [0-9][0-9]*/"ageSeconds": N/g' -e 's/in [0-9][0-9]*[mhd]\b/in __DUE__/g' -e 's/[0-9][0-9]*[mhd] ago/__AGO__/g')
  [ -n "${TPORT:-}" ] && exprs+=(-e "s|$TPORT|__TPORT__|g")
  [ -n "${PORT:-}" ] && exprs+=(-e "s|$PORT|__PORT__|g")
  sed "${exprs[@]}"
}
ct_golden() {
  local slug="$1" name="$2" code="$3" out="$4" err="$5"
  printf '%s' "$out" | ct_normalize >"$TMP/g.out"
  printf '%s' "$err" | ct_normalize >"$TMP/g.err"
  if [ -n "${CT_RECORD_GOLDEN:-}" ]; then
    python3 "$CT_GOLDEN_PY" record "$CT_GOLDEN" "$slug" "$code" "$TMP/g.out" "$TMP/g.err" || fail "$name" "golden record failed"
    pass "$name"
    return
  fi
  if python3 "$CT_GOLDEN_PY" check "$CT_GOLDEN" "$slug" "$code" "$TMP/g.out" "$TMP/g.err" >"$TMP/g.log" 2>&1; then
    pass "$name"
  else
    fail "$name" "$(head -4 "$TMP/g.log" | tr '\n' ' ')"
  fi
}
ct_expect() {
  local name="$1"
  shift
  call "$@"
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
}

# The body is everything the main checkout's own routes are checked on, and it
# costs minutes. A worker that changed one route should not pay for it: pass
# CUSTOM_TOOLING_SUITES=discord to run named suites only, and CUSTOM_TOOLING_SKIP_BODY
# to leave the body out. The setup above always runs, so a single suite has the
# stub, the service and the counters it needs. A full run passes neither.
run_body() {
# zk refusal: a flag zk does not know, with zk's own status and stderr.
call zk list --bogus-flag-xyz
[ $CODE -ne 0 ] && [[ -n "$ERR" ]] && pass "zk refusal" || fail "zk refusal" "code=$CODE out=$OUT err=$ERR"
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

# argparse answers -h anywhere, on stdout, with status 0.
ct_expect "search -h after a query" search "stub probe words" -h

# Usage refusals: status 2, frozen words and stream.
ct_expect "search bad limit" search "stub probe words" --limit 999
ct_expect "search missing limit value" search --limit
ct_expect "search unknown flag" search "stub probe words" --bogus
ct_expect "search bad freshness" search --freshness bogus "stub probe words"
ct_expect "search bad provider" search --provider nope "stub probe words"

# search refusal: no keys file. The JSON error is on stdout, status 1. The service reads SEARCH_KEYS from its own environment,
# so restart it bare.
export SEARCH_KEYS="$TMP/keys-missing.env"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
call search "stub probe words"
[ $CODE -ne 0 ] && [[ "$OUT$ERR" == *"no keys file at"* ]] && pass "search refusal" || fail "search refusal" "code=$CODE out=$OUT err=$ERR"
ct_expect "search refusal" search "stub probe words"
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

# bot-cli through a stub discord service socket.
# No network, no real tokens: the stub answers routes.channels, send, read
# and reply.context, and send ids hash the text to prove verbatim arrival.
DSTUB="$AGENT/custom-tooling/stub-discord-service.py"
DISTATE="$TMP/discord"
export DISCORD_STATE="$DISTATE"
mkdir -p "$DISTATE"
python3 "$DSTUB" >"$TMP/discord-stub.log" 2>&1 &
DISCORD_PID=$!
for _ in $(seq 1 50); do [ -S "$DISTATE/ipc.sock" ] && break; sleep 0.1; done
[ -S "$DISTATE/ipc.sock" ] || { fail "discord-stub-start" "no socket: $(cat "$TMP/discord-stub.log")"; exit 1; }
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }

JUMP="https://discord.com/channels/1/100/999"
send_id() {
  local channel="$1" text="$2" h
  h=$(printf '%s' "$text" | sha1sum | cut -c1-8)
  printf 'm-%s-%s-%d' "$channel" "$h" "${#text}"
}
ct_expect_stdin() {
  local name="$1" words="$2"
  shift 2
  OUT=$(printf '%s' "$words" | "$CLI" bot-cli "$@" 2>"$TMP/stderr"); CODE=$?
  ERR=$(cat "$TMP/stderr")
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
}

# list-channels: the bot's own channel first, then its groups by name.
call bot-cli bots list-channels
want_list=$(printf '%s\n' "#bot-manager bot bots" "#nick bot bots" "#dup group bots,aa" "#dup group bots,bb" "#ops group bots" "#taskie-bots group taskie,bots" "#zz group bots")
[ $CODE -eq 0 ] && [ "$OUT" = "$want_list" ] && [ -z "$ERR" ] && pass "bot-cli list order" || fail "bot-cli list order" "code=$CODE out=[$OUT] err=[$ERR]"
ct_expect "bot-cli list" bot-cli bots list-channels
ct_expect "bot-cli list narrows to the actor" bot-cli taskie list-channels
ct_expect "bot-cli list unknown bot" bot-cli nope list-channels

# send happy path; the id hashes the text, so equality proves verbatim arrival.
ct_expect "bot-cli send happy" bot-cli bots bot-manager send hello
call bot-cli bots bot-manager send hello
[ "$OUT" = "$(send_id 100 hello)" ] && [ $CODE -eq 0 ] && [ -z "$ERR" ] && pass "bot-cli send id" || fail "bot-cli send id" "code=$CODE out=[$OUT] err=[$ERR]"

# send with --reply-to: webhooks cannot reply, so both fall back to a quote plus link.
ct_expect "bot-cli send reply fallback" bot-cli bots bot-manager send hello --reply-to 999
want_quote=$(printf '> source for 999\n^ %s\n\nhello' "$JUMP")
call bot-cli bots bot-manager send hello --reply-to 999
[ "$OUT" = "$(send_id 100 "$want_quote")" ] && [ $CODE -eq 0 ] && [ -z "$ERR" ] && pass "bot-cli reply fallback shape" || fail "bot-cli reply fallback shape" "code=$CODE out=[$OUT] err=[$ERR]"

# Unreadable reply target: the link alone. Empty context: the reply unchanged.
ct_expect "bot-cli unreadable reply target" bot-cli bots bot-manager send hello --reply-to 111
want_unread=$(printf '^ %s\n\nhello' "$JUMP")
call bot-cli bots bot-manager send hello --reply-to 111
[ "$OUT" = "$(send_id 100 "$want_unread")" ] && [ $CODE -eq 0 ] && pass "bot-cli unreadable shape" || fail "bot-cli unreadable shape" "code=$CODE out=[$OUT]"
ct_expect "bot-cli empty reply context" bot-cli bots bot-manager send hello --reply-to 222
call bot-cli bots bot-manager send hello --reply-to 222
[ "$OUT" = "$(send_id 100 hello)" ] && [ $CODE -eq 0 ] && [ -z "$ERR" ] && pass "bot-cli empty context shape" || fail "bot-cli empty context shape" "code=$CODE out=[$OUT] err=[$ERR]"

# send with one --file.
printf 'file body\n' >"$TMP/attach.txt"
ct_expect "bot-cli send one file" bot-cli bots bot-manager send --file "$TMP/attach.txt" "with file"

# A message holding a backtick, a $ and a lone quote passes through as one argument.
SPECIAL='the value is `abc` and $HOME stays plus lone '\'' quote'
ct_expect "bot-cli special chars" bot-cli bots bot-manager send "$SPECIAL"
call bot-cli bots bot-manager send "$SPECIAL"
[ "$OUT" = "$(send_id 100 "$SPECIAL")" ] && pass "bot-cli special chars verbatim" || fail "bot-cli special chars verbatim" "out=[$OUT]"

# send - reads stdin on both, minus one trailing newline.
ct_expect_stdin "bot-cli stdin" 'hello via stdin
' bots bot-manager send -
ct_expect_stdin "bot-cli stdin keeps backticks and dollars" 'the value is `x` and $HOME is literal
' bots bot-manager send -
ct_expect_stdin "bot-cli stdin multiline" 'first line\n\nthird line\n' bots bot-manager send -
ct_expect_stdin "bot-cli empty stdin refused" '' bots bot-manager send -
ct_expect_stdin "bot-cli empty stdin with file" '' bots bot-manager send - --file "$TMP/attach.txt"
STDIN_MSG=$(printf 'stdin keeps `ticks` and $dollars')
OUT=$(printf '%s\n' "$STDIN_MSG" | "$CLI" bot-cli bots bot-manager send - 2>"$TMP/stderr"); CODE=$?
[ "$OUT" = "$(send_id 100 "$STDIN_MSG")" ] && [ $CODE -eq 0 ] && pass "bot-cli stdin verbatim" || fail "bot-cli stdin verbatim" "code=$CODE out=[$OUT]"

# A Pi tool call has no stdin, so - through the tool refuses with one clear
# line. The human CLI always carries stdin (possibly empty), so this goes
# through the raw socket the way the Pi tool does: no stdin field at all.
raw '{"command": "custom-tooling bot-cli bots bot-manager send -"}'
[[ "$OUT" == *'"ok":false'* && "$OUT" == *'"exitCode":1'* && "$OUT" == *'bot-cli: - reads stdin, but the tool call carries none; pass the message as an argument'* ]] && pass "bot-cli dash without stdin refused" || fail "bot-cli dash without stdin refused" "out=[$OUT]"

# The human CLI with an empty stdin and no --file refuses with the one line.
OUT=$(printf '%s' '' | "$CLI" bot-cli bots bot-manager send - 2>"$TMP/stderr"); CODE=$?
ERR=$(cat "$TMP/stderr")
[ $CODE -eq 1 ] && [ "$OUT" = "" ] && [ "$ERR" = "discord: send needs a message or a file" ] && pass "bot-cli empty human stdin refused" || fail "bot-cli empty human stdin refused" "code=$CODE out=[$OUT] err=[$ERR]"

# read with defaults and with --limit/--before.
ct_expect "bot-cli read defaults" bot-cli bots bot-manager read
call bot-cli bots bot-manager read
[ "$OUT" = "limit=10 before=" ] && [ "$ERR" = "discord: stub warning" ] && [ $CODE -eq 0 ] && pass "bot-cli read shape" || fail "bot-cli read shape" "code=$CODE out=[$OUT] err=[$ERR]"
ct_expect "bot-cli read limit and before" bot-cli bots bot-manager read --limit 5 --before 77
call bot-cli bots bot-manager read --limit 5 --before 77
[ "$OUT" = "limit=5 before=77" ] && pass "bot-cli read args reach the service" || fail "bot-cli read args" "out=[$OUT]"

# Refusals: unknown bot, unknown channel, ambiguous name, over-long message.
ct_expect "bot-cli unknown bot" bot-cli nope bot-manager send hi
call bot-cli nope bot-manager send hi
[ $CODE -eq 1 ] && [ "$ERR" = "bot-cli: 'nope' is not in 'bot-manager'" ] && pass "bot-cli unknown bot shape" || fail "bot-cli unknown bot shape" "code=$CODE err=[$ERR]"
ct_expect "bot-cli unknown channel" bot-cli bots nowhere send hi
ct_expect "bot-cli unknown channel read" bot-cli bots nowhere read
ct_expect "bot-cli ambiguous name" bot-cli bots dup send hi
call bot-cli bots dup send hi
[ "$OUT" = "$(send_id 200 hi)" ] && pass "bot-cli older channel wins" || fail "bot-cli older channel wins" "out=[$OUT]"
ct_expect "bot-cli stored name beats derived" bot-cli bots nick send hi
call bot-cli bots nick send hi
[ "$OUT" = "$(send_id 300 hi)" ] && pass "bot-cli stored name wins" || fail "bot-cli stored name wins" "out=[$OUT]"
LONGMSG=$(python3 -c 'print("x" * 2001)')
ct_expect "bot-cli over-long message" bot-cli bots bot-manager send "$LONGMSG"
call bot-cli bots bot-manager send "$LONGMSG"
[ $CODE -eq 1 ] && [ "$ERR" = "discord: message is 2001 characters, Discord takes 2000" ] && pass "bot-cli over-long shape" || fail "bot-cli over-long shape" "code=$CODE err=[$ERR]"

# Usage mistakes: the same words, stream and status 2. Help on a verb works.
ct_expect "bot-cli no args" bot-cli
ct_expect "bot-cli one arg" bot-cli bots
ct_expect "bot-cli two args" bot-cli bots nowhere
ct_expect "bot-cli bad verb" bot-cli bots nowhere frobnicate
ct_expect "bot-cli --help alone" bot-cli --help
ct_expect "bot-cli send --help" bot-cli bots bot-manager send --help
ct_expect "bot-cli read --help" bot-cli bots bot-manager read --help
ct_expect "bot-cli send bad flag" bot-cli bots bot-manager send --bogus
ct_expect "bot-cli send stray limit" bot-cli bots bot-manager send - --limit 5
ct_expect "bot-cli read bad limit" bot-cli bots bot-manager read --limit 0
ct_expect "bot-cli read word limit" bot-cli bots bot-manager read --limit soon
ct_expect "bot-cli read missing limit" bot-cli bots bot-manager read --limit
ct_expect "bot-cli read extra positional" bot-cli bots bot-manager read --limit 5 extra
ct_expect "bot-cli read missing before" bot-cli bots bot-manager read --before
ct_expect "bot-cli send missing reply-to" bot-cli bots bot-manager send hi --reply-to
ct_expect "bot-cli send missing file" bot-cli bots bot-manager send hi --file
ct_expect "bot-cli send bad reply id" bot-cli bots bot-manager send hi --reply-to soon
call bot-cli bots bot-manager send hi --reply-to soon
[ $CODE -eq 1 ] && [ "$ERR" = "discord: reply_to must be a message id" ] && pass "bot-cli bad reply id shape" || fail "bot-cli bad reply id shape" "code=$CODE err=[$ERR]"

# A dead discord service names the unit on both, with status 1.
export DISCORD_STATE="$TMP/dead-discord"
mkdir -p "$DISCORD_STATE"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
ct_expect "bot-cli dead service" bot-cli bots bot-manager send hi
call bot-cli bots bot-manager send hi
[ $CODE -eq 1 ] && [ "$ERR" = 'discord: service is down, start it with `systemctl --user start custom-tooling.service`' ] && pass "bot-cli dead service shape" || fail "bot-cli dead service shape" "code=$CODE err=[$ERR]"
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
python3 "$AGENT/custom-tooling/stub-atproto-server.py" "$APORT" "$AMODE" >"$TMP/atproto-stub.log" 2>&1 &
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
  printf '%s\n' "$want_mode" >"$AMODE"
  rm -f "$TMP/atproto-index.md"
  call atproto refresh
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
  if [ "$CODE" -eq 0 ]; then
    local stamp='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[+]05:30 [|] public reads: .* [|] not read: .*likes, colibri$'
    tail -n +4 "$TMP/atproto-index.md" >"$TMP/g.out"
    : >"$TMP/g.err"
    if head -n 1 "$TMP/atproto-index.md" | grep -Eq "$stamp" &&
      python3 "$CT_GOLDEN_PY" check "$CT_GOLDEN" "main-$(ct_slug "$name")-index" 0 "$TMP/g.out" "$TMP/g.err" >"$TMP/g.log" 2>&1; then
      pass "$name file"
    elif [ -n "${CT_RECORD_GOLDEN:-}" ] && head -n 1 "$TMP/atproto-index.md" | grep -Eq "$stamp"; then
      python3 "$CT_GOLDEN_PY" record "$CT_GOLDEN" "main-$(ct_slug "$name")-index" 0 "$TMP/g.out" "$TMP/g.err"
      pass "$name file"
    else
      fail "$name file" "stamp or body past line 3 differs, or index missing"
    fi
  else
    [ ! -f "$TMP/atproto-index.md" ] && pass "$name keeps the old file" || fail "$name keeps the old file" "index was written on failure"
  fi
}

# CLI surface without the network: --help and usage refusals, frozen.
ct_expect "atproto --help" atproto --help
ct_expect "atproto refresh --help" atproto refresh --help
ct_expect "atproto no args" atproto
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
TSTUB="$AGENT/custom-tooling/stub-threads-server.py"
TPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
TMODE="$TMP/threads-mode"
printf 'happy\n' >"$TMODE"
python3 "$TSTUB" "$TPORT" "$TMODE" >"$TMP/threads-stub.log" 2>&1 &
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
  shift
  call threads "$@"
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
}

ct_threads_stdin() {
  local name="$1" words="$2"
  shift 2
  OUT=$(printf '%s' "$words" | "$CLI" threads "$@" 2>"$TMP/stderr"); CODE=$?
  ERR=$(cat "$TMP/stderr")
  ct_golden "main-$(ct_slug "$name")" "$name" "$CODE" "$OUT" "$ERR"
}

# Usage and help: frozen words, stream and status.
ct_threads "threads --help" --help
ct_threads "threads ps --help" ps --help
ct_threads "threads read --help" read --help
ct_threads "threads bare" 
ct_threads "threads bad verb" frobnicate
ct_threads "threads ps --bogus" ps --bogus
ct_threads "threads ps extra" ps extra
ct_threads "threads ps bad limit" ps --limit 0
ct_threads "threads ps word limit" ps --limit soon
ct_threads "threads ps missing limit" ps --limit
ct_threads "threads read no id" read
ct_threads "threads read empty id" read ""
ct_threads "threads read bad limit" read AAA11111 --limit 0
ct_threads "threads read past page" read AAA11111 --limit 101
ct_threads "threads read word limit" read AAA11111 --limit soon
ct_threads "threads read bad full" read AAA11111 --full 0
ct_threads "threads read past cap" read AAA11111 --full 20001
ct_threads "threads read word full" read AAA11111 --full soon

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
