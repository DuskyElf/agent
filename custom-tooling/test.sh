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
DISCORD_PID=""
STUB_PID=""

fail() { FAIL=$((FAIL + 1)); printf 'FAIL %s\n  %s\n' "$1" "$2"; }
pass() { PASS=$((PASS + 1)); printf 'ok %s\n' "$1"; }

cleanup() {
  if [ -n "$SRV_PID" ] && kill -0 "$SRV_PID" 2>/dev/null; then kill "$SRV_PID" 2>/dev/null; fi
  if [ -n "$STUB_PID" ] && kill -0 "$STUB_PID" 2>/dev/null; then kill "$STUB_PID" 2>/dev/null; fi
  if [ -n "$DISCORD_PID" ] && kill -0 "$DISCORD_PID" 2>/dev/null; then kill "$DISCORD_PID" 2>/dev/null; fi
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

# bot-cli parity against bin/bot-cli through a stub discord service socket.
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
parity_stdin() {
  local name="$1" words="$2"
  shift 2
  local py_out py_code py_err
  py_out=$(printf '%s' "$words" | "$AGENT/bin/bot-cli" "$@" 2>"$TMP/py-err"); py_code=$?
  py_err=$(cat "$TMP/py-err")
  OUT=$(printf '%s' "$words" | "$CLI" bot-cli "$@" 2>"$TMP/stderr"); CODE=$?
  ERR=$(cat "$TMP/stderr")
  if [ "$CODE" -eq "$py_code" ] && [ "$OUT" = "$py_out" ] && [ "$ERR" = "$py_err" ]; then
    pass "$name"
  else
    fail "$name" "code=$CODE/$py_code out=[$OUT] pyout=[$py_out] err=[$ERR] pyerr=[$py_err]"
  fi
}

# list-channels: the bot's own channel first, then its groups by name.
call bot-cli bots list-channels
want_list=$(printf '%s\n' "#bot-manager bot bots" "#nick bot bots" "#dup group bots,aa" "#dup group bots,bb" "#ops group bots" "#taskie-bots group taskie,bots" "#zz group bots")
[ $CODE -eq 0 ] && [ "$OUT" = "$want_list" ] && [ -z "$ERR" ] && pass "bot-cli list order" || fail "bot-cli list order" "code=$CODE out=[$OUT] err=[$ERR]"
parity "bot-cli list parity" bot-cli bots list-channels
parity "bot-cli list narrows to the actor" bot-cli taskie list-channels
parity "bot-cli list unknown bot" bot-cli nope list-channels

# send happy path; the id hashes the text, so equality proves verbatim arrival.
parity "bot-cli send happy" bot-cli bots bot-manager send hello
call bot-cli bots bot-manager send hello
[ "$OUT" = "$(send_id 100 hello)" ] && [ $CODE -eq 0 ] && [ -z "$ERR" ] && pass "bot-cli send id" || fail "bot-cli send id" "code=$CODE out=[$OUT] err=[$ERR]"

# send with --reply-to: webhooks cannot reply, so both fall back to a quote plus link.
parity "bot-cli send reply fallback" bot-cli bots bot-manager send hello --reply-to 999
want_quote=$(printf '> source for 999\n^ %s\n\nhello' "$JUMP")
call bot-cli bots bot-manager send hello --reply-to 999
[ "$OUT" = "$(send_id 100 "$want_quote")" ] && [ $CODE -eq 0 ] && [ -z "$ERR" ] && pass "bot-cli reply fallback shape" || fail "bot-cli reply fallback shape" "code=$CODE out=[$OUT] err=[$ERR]"

# Unreadable reply target: the link alone. Empty context: the reply unchanged.
parity "bot-cli unreadable reply target" bot-cli bots bot-manager send hello --reply-to 111
want_unread=$(printf '^ %s\n\nhello' "$JUMP")
call bot-cli bots bot-manager send hello --reply-to 111
[ "$OUT" = "$(send_id 100 "$want_unread")" ] && [ $CODE -eq 0 ] && pass "bot-cli unreadable shape" || fail "bot-cli unreadable shape" "code=$CODE out=[$OUT]"
parity "bot-cli empty reply context" bot-cli bots bot-manager send hello --reply-to 222
call bot-cli bots bot-manager send hello --reply-to 222
[ "$OUT" = "$(send_id 100 hello)" ] && [ $CODE -eq 0 ] && [ -z "$ERR" ] && pass "bot-cli empty context shape" || fail "bot-cli empty context shape" "code=$CODE out=[$OUT] err=[$ERR]"

# send with one --file.
printf 'file body\n' >"$TMP/attach.txt"
parity "bot-cli send one file" bot-cli bots bot-manager send --file "$TMP/attach.txt" "with file"

# A message holding a backtick, a $ and a lone quote passes through as one argument.
SPECIAL='the value is `abc` and $HOME stays plus lone '\'' quote'
parity "bot-cli special chars" bot-cli bots bot-manager send "$SPECIAL"
call bot-cli bots bot-manager send "$SPECIAL"
[ "$OUT" = "$(send_id 100 "$SPECIAL")" ] && pass "bot-cli special chars verbatim" || fail "bot-cli special chars verbatim" "out=[$OUT]"

# send - reads stdin on both, minus one trailing newline.
parity_stdin "bot-cli stdin" 'hello via stdin
' bots bot-manager send -
parity_stdin "bot-cli stdin keeps backticks and dollars" 'the value is `x` and $HOME is literal
' bots bot-manager send -
parity_stdin "bot-cli stdin multiline" 'first line\n\nthird line\n' bots bot-manager send -
parity_stdin "bot-cli empty stdin refused" '' bots bot-manager send -
parity_stdin "bot-cli empty stdin with file" '' bots bot-manager send - --file "$TMP/attach.txt"
STDIN_MSG=$(printf 'stdin keeps `ticks` and $dollars')
OUT=$(printf '%s\n' "$STDIN_MSG" | "$CLI" bot-cli bots bot-manager send - 2>"$TMP/stderr"); CODE=$?
[ "$OUT" = "$(send_id 100 "$STDIN_MSG")" ] && [ $CODE -eq 0 ] && pass "bot-cli stdin verbatim" || fail "bot-cli stdin verbatim" "code=$CODE out=[$OUT]"

# A Pi tool call has no stdin, so - through the tool refuses with one clear
# line. The human CLI always carries stdin (possibly empty), so this goes
# through the raw socket the way the Pi tool does: no stdin field at all.
raw '{"command": "custom-tooling bot-cli bots bot-manager send -"}'
[[ "$OUT" == *'"ok":false'* && "$OUT" == *'"exitCode":1'* && "$OUT" == *'bot-cli: - reads stdin, but the tool call carries none; pass the message as an argument'* ]] && pass "bot-cli dash without stdin refused" || fail "bot-cli dash without stdin refused" "out=[$OUT]"

# The human CLI with an empty stdin and no --file refuses like the Python CLI.
OUT=$(printf '%s' '' | "$CLI" bot-cli bots bot-manager send - 2>"$TMP/stderr"); CODE=$?
ERR=$(cat "$TMP/stderr")
[ $CODE -eq 1 ] && [ "$OUT" = "" ] && [ "$ERR" = "discord: send needs a message or a file" ] && pass "bot-cli empty human stdin refused" || fail "bot-cli empty human stdin refused" "code=$CODE out=[$OUT] err=[$ERR]"

# read with defaults and with --limit/--before.
parity "bot-cli read defaults" bot-cli bots bot-manager read
call bot-cli bots bot-manager read
[ "$OUT" = "limit=10 before=" ] && [ "$ERR" = "discord: stub warning" ] && [ $CODE -eq 0 ] && pass "bot-cli read shape" || fail "bot-cli read shape" "code=$CODE out=[$OUT] err=[$ERR]"
parity "bot-cli read limit and before" bot-cli bots bot-manager read --limit 5 --before 77
call bot-cli bots bot-manager read --limit 5 --before 77
[ "$OUT" = "limit=5 before=77" ] && pass "bot-cli read args reach the service" || fail "bot-cli read args" "out=[$OUT]"

# Refusals: unknown bot, unknown channel, ambiguous name, over-long message.
parity "bot-cli unknown bot" bot-cli nope bot-manager send hi
call bot-cli nope bot-manager send hi
[ $CODE -eq 1 ] && [ "$ERR" = "bot-cli: 'nope' is not in 'bot-manager'" ] && pass "bot-cli unknown bot shape" || fail "bot-cli unknown bot shape" "code=$CODE err=[$ERR]"
parity "bot-cli unknown channel" bot-cli bots nowhere send hi
parity "bot-cli unknown channel read" bot-cli bots nowhere read
parity "bot-cli ambiguous name" bot-cli bots dup send hi
call bot-cli bots dup send hi
[ "$OUT" = "$(send_id 200 hi)" ] && pass "bot-cli older channel wins" || fail "bot-cli older channel wins" "out=[$OUT]"
parity "bot-cli stored name beats derived" bot-cli bots nick send hi
call bot-cli bots nick send hi
[ "$OUT" = "$(send_id 300 hi)" ] && pass "bot-cli stored name wins" || fail "bot-cli stored name wins" "out=[$OUT]"
LONGMSG=$(python3 -c 'print("x" * 2001)')
parity "bot-cli over-long message" bot-cli bots bot-manager send "$LONGMSG"
call bot-cli bots bot-manager send "$LONGMSG"
[ $CODE -eq 1 ] && [ "$ERR" = "discord: message is 2001 characters, Discord takes 2000" ] && pass "bot-cli over-long shape" || fail "bot-cli over-long shape" "code=$CODE err=[$ERR]"

# Usage mistakes: the same words, stream and status 2. Help on a verb works.
parity "bot-cli no args" bot-cli
parity "bot-cli one arg" bot-cli bots
parity "bot-cli two args" bot-cli bots nowhere
parity "bot-cli bad verb" bot-cli bots nowhere frobnicate
parity "bot-cli --help alone" bot-cli --help
parity "bot-cli send --help" bot-cli bots bot-manager send --help
parity "bot-cli read --help" bot-cli bots bot-manager read --help
parity "bot-cli send bad flag" bot-cli bots bot-manager send --bogus
parity "bot-cli send stray limit" bot-cli bots bot-manager send - --limit 5
parity "bot-cli read bad limit" bot-cli bots bot-manager read --limit 0
parity "bot-cli read word limit" bot-cli bots bot-manager read --limit soon
parity "bot-cli read missing limit" bot-cli bots bot-manager read --limit
parity "bot-cli read extra positional" bot-cli bots bot-manager read --limit 5 extra
parity "bot-cli read missing before" bot-cli bots bot-manager read --before
parity "bot-cli send missing reply-to" bot-cli bots bot-manager send hi --reply-to
parity "bot-cli send missing file" bot-cli bots bot-manager send hi --file
parity "bot-cli send bad reply id" bot-cli bots bot-manager send hi --reply-to soon
call bot-cli bots bot-manager send hi --reply-to soon
[ $CODE -eq 1 ] && [ "$ERR" = "discord: reply_to must be a message id" ] && pass "bot-cli bad reply id shape" || fail "bot-cli bad reply id shape" "code=$CODE err=[$ERR]"

# A dead discord service names the unit on both, with status 1.
export DISCORD_STATE="$TMP/dead-discord"
mkdir -p "$DISCORD_STATE"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
parity "bot-cli dead service" bot-cli bots bot-manager send hi
call bot-cli bots bot-manager send hi
[ $CODE -eq 1 ] && [ "$ERR" = 'discord: service is down, start it with `systemctl --user start discord-heartbeat-bridge`' ] && pass "bot-cli dead service shape" || fail "bot-cli dead service shape" "code=$CODE err=[$ERR]"
parity "bot-cli dead service list" bot-cli bots list-channels
export DISCORD_STATE="$DISTATE"
restart_service
wait_for_sock || { fail "service-restart" "no socket after restart"; exit 1; }
call bot-cli bots list-channels
[ $CODE -eq 0 ] && [[ "$OUT" == *"#bot-manager bot bots"* ]] && pass "bot-cli service recovered" || fail "bot-cli service recovered" "code=$CODE out=$OUT"

printf '\npass=%d fail=%d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
