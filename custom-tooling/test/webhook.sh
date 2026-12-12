#!/usr/bin/env bash
# Webhook route suite, through the fake discord socket stub.
#
# The custom-tooling service restarts pointed at a throwaway DISCORD_STATE
# whose ipc.sock is test/stubs/discord-service.ts, so create, list and
# delete run end to end with no live Discord calls. routes.json there maps
# caller thread ids to bots, and each case carries its caller thread id in
# the client process only, the way the Pi extension forwards it. Every case
# freezes code, stdout and stderr in goldens/webhook-route.json; the create
# URL appears in exactly one golden and in no other case.
#
# Sourced from custom-tooling/test.sh, which owns pass/fail, TMP and
# restart_service. This suite kills the stub it starts at its own end.

WROUTE_DIR="$TMP/webhook-route"
WROUTE_DISC="$WROUTE_DIR/discord"
WROUTE_CWD="$WROUTE_DIR/cwd"
WROUTE_GOLDEN="$AGENT/custom-tooling/test/goldens/webhook-route.json"
WROUTE_PID=""

mkdir -p "$WROUTE_DISC" "$WROUTE_CWD"
cat >"$WROUTE_DISC/routes.json" <<'ROUTES'
{"channels": {}, "bots": {"bots": {"thread_id": "mcp:thread:home:BOT00001"}, "taskie": {"thread_id": "mcp:thread:home:BOT00002"}, "superbot": {"thread_id": "mcp:thread:home:BOT00003"}}}
ROUTES

wroute_norm() {
  sed -e "s|$TMP|__TMP__|g" -e "s|$AGENT|__AGENT__|g" -e 's/  +/  /g'
}

wroute_golden() {
  local slug="$1" name="$2" code="$3" out="$4" err="$5"
  printf '%s' "$out" | wroute_norm >"$WROUTE_DIR/g.out"
  printf '%s' "$err" | wroute_norm >"$WROUTE_DIR/g.err"
  if [ -n "${CT_RECORD_GOLDEN:-}" ]; then
    node "$AGENT/custom-tooling/test/golden.ts" record "$WROUTE_GOLDEN" "$slug" "$code" "$WROUTE_DIR/g.out" "$WROUTE_DIR/g.err" || fail "$name" "golden record failed"
    pass "$name"
    return
  fi
  if node "$AGENT/custom-tooling/test/golden.ts" check "$WROUTE_GOLDEN" "$slug" "$code" "$WROUTE_DIR/g.out" "$WROUTE_DIR/g.err" >"$WROUTE_DIR/g.log" 2>&1; then
    pass "$name"
  else
    fail "$name" "$(head -4 "$WROUTE_DIR/g.log" | tr '\n' ' ')"
  fi
}

# wroute_call NAME THREAD_ID args...: THREAD_ID empty means no caller.
wroute_call() {
  local name="$1" thread="$2"
  shift 2
  if [ -n "$thread" ]; then
    OUT=$(cd "$WROUTE_CWD" && env -u T3CODE_THREAD_ID "T3CODE_THREAD_ID=$thread" "$CLI" webhook "$@" 2>"$WROUTE_DIR/stderr")
  else
    OUT=$(cd "$WROUTE_CWD" && env -u T3CODE_THREAD_ID "$CLI" webhook "$@" 2>"$WROUTE_DIR/stderr")
  fi
  CODE=$?
  ERR=$(cat "$WROUTE_DIR/stderr")
  local slug
  slug="webhook-$(printf '%s' "$name" | tr -cs 'A-Za-z0-9' '-' | sed 's/^-*//;s/-*$//' | tr 'A-Z' 'a-z')"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  wroute_golden "$slug" "$name" "$CODE" "$OUT" "$ERR"
}

WROUTE_BOTS_THREAD="mcp:thread:home:BOT00001"
WROUTE_TASKIE_THREAD="mcp:thread:home:BOT00002"
WROUTE_SUPERBOT_THREAD="mcp:thread:home:BOT00003"

DISCORD_STATE="$WROUTE_DISC" node "$AGENT/custom-tooling/test/stubs/discord-service.ts" "$WROUTE_DIR/stub.log" >"$WROUTE_DIR/stub.out" 2>&1 &
WROUTE_PID=$!
for _ in $(seq 1 60); do [ -S "$WROUTE_DISC/ipc.sock" ] && break; sleep 0.1; done
if [ ! -S "$WROUTE_DISC/ipc.sock" ]; then
  fail "webhook stub start" "no socket: $(cat "$WROUTE_DIR/stub.out")"
else
  pass "webhook stub starts"
  export DISCORD_STATE="$WROUTE_DISC"
  restart_service
  wait_for_sock || fail "webhook service restart" "no socket after restart"

  wroute_call "list empty" "" list
  wroute_call "create no caller no bot" "" create repo
  wroute_call "create for another bot refused" "$WROUTE_BOTS_THREAD" create repo --bot taskie

  wroute_call "create prints url once" "$WROUTE_BOTS_THREAD" create repo
  URL_COUNT=$(printf '%s\n%s\n' "$OUT" "$ERR" | grep -o 'https://discord.com/api/webhooks/' | wc -l)
  [ "$CODE" -eq 0 ] && [ "$URL_COUNT" = "1" ] && pass "create url appears exactly once" || fail "create url appears exactly once" "code=$CODE count=$URL_COUNT"

  mkdir -p "$WROUTE_CWD/notes/personal/schedules/bots"
  printf '# brief\n' >"$WROUTE_CWD/notes/personal/schedules/bots/evt-bots-brief.md"
  wroute_call "create with wake file" "$WROUTE_BOTS_THREAD" create brief

  wroute_call "list plain" "" list
  case "$OUT$ERR" in
    *"discord.com/api/webhooks"*|*"tok-"*) fail "list carries no url" "out=[$OUT] err=[$ERR]" ;;
    *) pass "list carries no url" ;;
  esac

  wroute_call "list json" "" list --json
  case "$OUT$ERR" in
    *"discord.com/api/webhooks"*|*"tok-"*|*'"url"'*) fail "list json carries no url" "out=[$OUT] err=[$ERR]" ;;
    *) pass "list json carries no url" ;;
  esac

  wroute_call "create missing name" "$WROUTE_BOTS_THREAD" create
  wroute_call "create extra arg" "$WROUTE_BOTS_THREAD" create repo extra
  wroute_call "create bot missing value" "$WROUTE_BOTS_THREAD" create repo --bot
  wroute_call "list bad flag" "" list --bogus
  wroute_call "bad verb" "" frobnicate
  wroute_call "no args" ""
  wroute_call "help" "" --help
  wroute_call "create help" "" create --help

  wroute_call "superbot creates for taskie" "$WROUTE_SUPERBOT_THREAD" create alerts --bot taskie
  wroute_call "delete for another bot refused" "$WROUTE_BOTS_THREAD" delete alerts --bot taskie
  wroute_call "delete by owner bot" "$WROUTE_TASKIE_THREAD" delete alerts
  wroute_call "delete unknown" "$WROUTE_BOTS_THREAD" delete nope

  wroute_call "delete repo" "$WROUTE_BOTS_THREAD" delete repo
  wroute_call "delete brief" "$WROUTE_BOTS_THREAD" delete brief
  wroute_call "list empty again" "" list
fi

if [ -n "$WROUTE_PID" ] && kill -0 "$WROUTE_PID" 2>/dev/null; then kill "$WROUTE_PID" 2>/dev/null; fi
if [ -n "$WROUTE_PID" ]; then wait "$WROUTE_PID" 2>/dev/null; fi
unset DISCORD_STATE
