# GitHub notifications poller suite, through the fake endpoints.
#
# The service restarts with the poller on, pointed at
# test/stubs/github-notifications.ts through
# CUSTOM_TOOLING_GH_NOTIFICATIONS_URL, the discord socket stub holding
# the inbound registry and the channel posts, and the threads stub
# recording the gitbot wake. The sequence is one poll story: the first
# poll primes dedupe quietly, a new item posts one batch and wakes
# gitbot once, repeat polls stay quiet, dedupe survives a service
# restart, and a failing endpoint logs once per streak without waking.
# No network, no gh, no credentials: the stub endpoint replaces gh and
# the threads bearer is fake.
#
# Sourced from custom-tooling/test.sh, which owns pass/fail, TMP and
# restart_service. This suite kills the servers it starts at its own
# end and restores the environment it borrowed.

GHP_DIR="$TMP/gh-poll"
GHP_DISC="$GHP_DIR/discord"
GHP_HOME="$GHP_DIR/home"
GHP_DLOG="$GHP_DIR/discord.log"
GHP_TLOG="$GHP_DIR/threads.log"
GHP_PID_D=""
GHP_PID_T=""
GHP_PID_N=""
GHP_OLD_DISCORD_STATE="${DISCORD_STATE:-}"
GHP_OLD_HOME="${HOME:-}"
GHP_OLD_T3_URL="${T3_MCP_URL:-}"
GHP_OLD_T3_TOKEN="${T3_MCP_BEARER_TOKEN:-}"

mkdir -p "$GHP_DISC" "$GHP_HOME/.pi/user/t3mcp"
cat >"$GHP_DISC/routes.json" <<'ROUTES'
{"channels": {}, "bots": {"gitbot": {"display_name": "gitbot", "project": "homelab agent", "title": "gitbot", "idle_seconds": 600, "thread_id": "mcp:thread:home:BOT00001"}, "superbot": {"display_name": "superbot", "project": "homelab agent", "title": "superbot", "idle_seconds": 600, "thread_id": "mcp:thread:home:BOT00003"}}}
ROUTES
: >"$GHP_DLOG"
: >"$GHP_TLOG"

GHP_TPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
GHP_NPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
printf 'happy\n' >"$GHP_DIR/tmode"
printf 'one\n' >"$GHP_DIR/nmode"
printf '{"url": "http://127.0.0.1:%s", "token": "stub-fake-bearer-gh-poll"}' "$GHP_TPORT" >"$GHP_HOME/.pi/user/t3mcp/config.json"

DISCORD_STATE="$GHP_DISC" node "$AGENT/custom-tooling/test/stubs/discord-service.ts" "$GHP_DLOG" >"$GHP_DIR/dstub.log" 2>&1 &
GHP_PID_D=$!
node "$AGENT/custom-tooling/test/stubs/threads-server.ts" "$GHP_TPORT" "$GHP_DIR/tmode" "$GHP_TLOG" >"$GHP_DIR/tstub.log" 2>&1 &
GHP_PID_T=$!
node "$AGENT/custom-tooling/test/stubs/github-notifications.ts" "$GHP_NPORT" "$GHP_DIR/nmode" >"$GHP_DIR/nstub.log" 2>&1 &
GHP_PID_N=$!
for _ in $(seq 1 60); do [ -S "$GHP_DISC/ipc.sock" ] && break; sleep 0.1; done
ghp_ready=0
for _ in $(seq 1 60); do
  python3 -c 'import sys, socket; socket.create_connection(("127.0.0.1", int(sys.argv[1])), 0.2).close()' "$GHP_TPORT" 2>/dev/null && python3 -c 'import sys, socket; socket.create_connection(("127.0.0.1", int(sys.argv[1])), 0.2).close()' "$GHP_NPORT" 2>/dev/null && ghp_ready=1 && break
  sleep 0.1
done

ghp_wakes() { grep -c '"tool": "t3_thread_send"' "$GHP_TLOG" 2>/dev/null || true; }
ghp_posts() { grep -c '"op": "send"' "$GHP_DLOG" 2>/dev/null || true; }
ghp_wait_for() {
  local tries="$1"
  shift
  for _ in $(seq 1 "$tries"); do
    eval "$*" >/dev/null 2>&1 && return 0
    sleep 0.1
  done
  return 1
}

if [ ! -S "$GHP_DISC/ipc.sock" ] || [ "$ghp_ready" != "1" ]; then
  fail "github-poll stubs start" "discord sock or stub port missing: $(cat "$GHP_DIR/dstub.log" "$GHP_DIR/tstub.log" "$GHP_DIR/nstub.log" 2>/dev/null)"
else
  pass "github-poll stubs start"
  export DISCORD_STATE="$GHP_DISC"
  export HOME="$GHP_HOME"
  export T3_MCP_URL="http://127.0.0.1:$GHP_TPORT"
  export T3_MCP_BEARER_TOKEN="stub-fake-bearer-gh-poll"
  export CUSTOM_TOOLING_GH_POLL=1
  export CUSTOM_TOOLING_GH_NOTIFICATIONS_URL="http://127.0.0.1:$GHP_NPORT/notifications"
  export CUSTOM_TOOLING_GH_POLL_INTERVAL_MS=200
  restart_service
  wait_for_sock || fail "github-poll service restart" "no socket after restart"

  # Seed the inbound registry the poller resolves, the way webhook
  # create does for gitbot's github endpoint. The channel takes the
  # stub's next id, 900.
  OUT=$(cd "$TMP" && env -u T3CODE_THREAD_ID "T3CODE_THREAD_ID=mcp:thread:home:BOT00003" "$CLI" webhook create github --bot gitbot 2>"$GHP_DIR/stderr")
  CODE=$?
  ERR=$(cat "$GHP_DIR/stderr")
  [ "$CODE" -eq 0 ] && [[ "$OUT" == *"evt-gitbot-github"* ]] && pass "github-poll evt endpoint seeded" || fail "github-poll evt endpoint seeded" "code=$CODE out=[$OUT] err=[$ERR]"

  # First polls prime: the state file records the primed id, and
  # neither a channel post nor a wake happens for the backlog.
  if ghp_wait_for 100 'grep -qF "\"1001\"" "$GHP_DISC/github-notifications.json"'; then
    pass "github-poll first poll primes dedupe"
  else
    fail "github-poll first poll primes dedupe" "no primed state file: $(cat "$TMP/service.log" 2>/dev/null)"
  fi
  sleep 2
  [ "$(ghp_posts)" = "0" ] && [ "$(ghp_wakes)" = "0" ] && pass "github-poll priming posts and wakes nothing" || fail "github-poll priming posts and wakes nothing" "posts=$(ghp_posts) wakes=$(ghp_wakes)"

  # A new item posts one batch to the channel and wakes gitbot once,
  # with a pointer line that carries titles only.
  printf 'two\n' >"$GHP_DIR/nmode"
  if ghp_wait_for 100 '[ "$(ghp_wakes)" = "1" ]'; then
    pass "github-poll new item wakes gitbot once"
  else
    fail "github-poll new item wakes gitbot once" "wakes=$(ghp_wakes) log: $(cat "$TMP/service.log" 2>/dev/null)"
  fi
  sleep 1
  [ "$(ghp_wakes)" = "1" ] && [ "$(ghp_posts)" = "1" ] && pass "github-poll batch posts once" || fail "github-poll batch posts once" "posts=$(ghp_posts) wakes=$(ghp_wakes)"
  WAKE_LINE=$(grep 't3_thread_send' "$GHP_TLOG" | head -1)
  POST_LINE=$(grep '"op": "send"' "$GHP_DLOG" | head -1)
  if [[ "$POST_LINE" == *"1002"* && "$POST_LINE" == *"pingdotgg/t3code"* && "$POST_LINE" == *"Stub new mention title"* && "$POST_LINE" == *"https://api.github.com/repos/pingdotgg/t3code/issues/42"* && "$POST_LINE" == *"mention"* && "$POST_LINE" == *"2026-12-15T11:30:00Z"* && "$POST_LINE" != *"1001"* ]]; then
    pass "github-poll batch carries the new item payload only"
  else
    fail "github-poll batch carries the new item payload only" "post=[$POST_LINE]"
  fi
  if [[ "$WAKE_LINE" == *"evt-gitbot-github"* && "$WAKE_LINE" == *"900"* && "$WAKE_LINE" == *"m-900-"* && "$WAKE_LINE" == *"1 new"* && "$WAKE_LINE" == *"Stub new mention title"* && "$WAKE_LINE" != *"api.github.com"* ]]; then
    pass "github-poll wake pointer names channel, message, count and title"
  else
    fail "github-poll wake pointer" "wake=[$WAKE_LINE]"
  fi

  # Repeat polls with nothing new stay quiet.
  sleep 2
  [ "$(ghp_wakes)" = "1" ] && [ "$(ghp_posts)" = "1" ] && pass "github-poll repeat poll does not wake" || fail "github-poll repeat poll does not wake" "posts=$(ghp_posts) wakes=$(ghp_wakes)"

  # Dedupe survives a service restart: the same items wake nobody again.
  restart_service
  wait_for_sock || fail "github-poll restart" "no socket after restart"
  sleep 2
  [ "$(ghp_wakes)" = "1" ] && [ "$(ghp_posts)" = "1" ] && pass "github-poll dedupe survives restart" || fail "github-poll dedupe survives restart" "posts=$(ghp_posts) wakes=$(ghp_wakes)"

  # A failing endpoint logs once per streak, wakes nobody, and the
  # recovery is one more line when the endpoint answers again.
  printf 'fail\n' >"$GHP_DIR/nmode"
  sleep 2
  FAIL_LINES=$(grep -c 'notifications endpoint answered HTTP 500' "$TMP/service.log" 2>/dev/null || true)
  [ "$FAIL_LINES" = "1" ] && pass "github-poll failure logs once per streak" || fail "github-poll failure logs once per streak" "lines=$FAIL_LINES log: $(cat "$TMP/service.log" 2>/dev/null)"
  [ "$(ghp_wakes)" = "1" ] && [ "$(ghp_posts)" = "1" ] && pass "github-poll failure wakes nobody" || fail "github-poll failure wakes nobody" "posts=$(ghp_posts) wakes=$(ghp_wakes)"
  printf 'two\n' >"$GHP_DIR/nmode"
  if ghp_wait_for 100 'grep -qF "github-poll: recovered" "$TMP/service.log"'; then
    pass "github-poll recovery logs once"
  else
    fail "github-poll recovery logs once" "log: $(cat "$TMP/service.log" 2>/dev/null)"
  fi
  sleep 1
  [ "$(ghp_wakes)" = "1" ] && [ "$(ghp_posts)" = "1" ] && pass "github-poll recovery wakes nobody" || fail "github-poll recovery wakes nobody" "posts=$(ghp_posts) wakes=$(ghp_wakes)"
fi

for pid in "$GHP_PID_D" "$GHP_PID_T" "$GHP_PID_N"; do
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null; fi
done
for pid in "$GHP_PID_D" "$GHP_PID_T" "$GHP_PID_N"; do
  if [ -n "$pid" ]; then wait "$pid" 2>/dev/null; fi
done
unset CUSTOM_TOOLING_GH_NOTIFICATIONS_URL CUSTOM_TOOLING_GH_POLL_INTERVAL_MS
export CUSTOM_TOOLING_GH_POLL=0
export DISCORD_STATE="$GHP_OLD_DISCORD_STATE"
export T3_MCP_URL="$GHP_OLD_T3_URL"
export T3_MCP_BEARER_TOKEN="$GHP_OLD_T3_TOKEN"
[ -n "$GHP_OLD_HOME" ] && export HOME="$GHP_OLD_HOME"
restart_service
wait_for_sock || fail "github-poll service restore" "no socket after restore"
