#!/usr/bin/env bash
# Bots against the service, in a fake world: routes.json, replies.json and
# the bot state files in a throwaway tree, the discord socket from
# test/stubs/discord-service.ts, the T3 endpoint from test/stubs/threads-server.ts, and a
# fake `avatar` on PATH that records its argv. Both stubs restart with each case,
# so its in-memory guild, registries and call logs start clean. Each case
# asserts the frozen code, stdout and stderr (goldens/bots.json) and its
# witness where one is given. Only marked create, rename and retire cases
# also freeze the full world afterwards (goldens/bots-snapshots.json).
#
# Sourced from custom-tooling/test.sh, which owns pass/fail, call,
# restart_service and TMP.
#
# Snapshots: only cases marked BOTS_SNAP_NEXT=1 before the call freeze the
# full world (goldens/bots-snapshots.json). Those are the create, rename and
# retire cases that rewrite routes.json and whose witness cannot pin the
# whole file. Every other case is pinned by its golden answer and witness.
#
# No trap: this file kills the servers it starts at its own end, because
# test.sh's cleanup cannot see them.

BD="$TMP/bots"
BDISC="$BD/discord"
# The notes directory itself. BOTS_DIR points here (see bot-state.ts), so
# a bot with no existing file lands at personal/<bot>/state.md under it.
BBOTS="$BD/notes"
BHOME="$BD/home"
BLOG_D="$BD/discord.log"
BLOG_T="$BD/threads.log"
BLOG_A="$BD/avatar.argv"
BFAKE="$BD/fakebin"
# Snapshots live beside the world, not in it: the world is rebuilt per case.
BSNAP="$TMP/bots-snap"
BERR="$BD/stderr"
BOTS_GOLDEN="$AGENT/custom-tooling/test/goldens/bots.json"
BOTS_SNAP_GOLDEN="$AGENT/custom-tooling/test/goldens/bots-snapshots.json"
BPID_D=""
BPID_T=""

# A port both sides reach: the threads stub keeps it across restarts, and the
# service was given it when it started.
BPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')

bots_normalize() {
  sed -e 's/"clientRequestId": "[0-9a-f-]*"/"clientRequestId": "UUID"/g' \
      -e 's/at [0-9][0-9] [A-Z][a-z][a-z] [0-9][0-9]:[0-9][0-9]/at STAMP/g' \
      -e 's/--variant [a-z]*/--variant VARIANT/g' \
      -e 's/--out [^ ]*/--out OUT/g' \
      -e "s|$TMP|__TMP__|g" -e "s|$BHOME|__BHOME__|g" "$1"
}

bots_fake_avatar() {
  cat >"$BFAKE/avatar" <<'AVATAR'
#!/bin/sh
# A stand-in for the avatar tool: records its argv, then writes fixed bytes
# so two runs land on the same stored avatar whatever style was picked.
printf '%s\n' "$*" >>"$BOTS_TEST_AVATAR_LOG"
case "$(cat "$BOTS_TEST_AVATAR_MODE" 2>/dev/null)" in
  fail) printf 'boom\n' >&2; exit 3 ;;
  nofile) exit 0 ;;
esac
printf 'fake-png:%s\n' "$1" >"$5"
AVATAR
  chmod 755 "$BFAKE/avatar"
}

# The one world both sides see. Every file here is a shape the Python
# machinery writes and reads during the cut-over.
bots_world() {
  local avatar_mode="${1:-ok}"
  rm -rf "$BD"
  mkdir -p "$BDISC" "$BBOTS/personal/alpha" "$BBOTS/personal/beta" "$BBOTS/personal/alpha2" "$BBOTS/state/bots" "$BHOME/.pi/user/t3mcp" "$BHOME/.pi/user/threads" "$BFAKE" "$BSNAP"
  printf 'ok\n' >"$BD/avatar.mode"
  [ "$avatar_mode" = "ok" ] || printf '%s\n' "$avatar_mode" >"$BD/avatar.mode"
  : >"$BLOG_D"
  : >"$BLOG_T"
  : >"$BLOG_A"

  cat >"$BDISC/routes.json" <<'ROUTES'
{"channels": {"500": {"bots": ["alpha"], "kind": "bot", "name": "alpha"}, "501": {"bots": ["bots"], "kind": "bot", "name": "bot-manager"}, "502": {"bots": ["alpha", "beta"], "kind": "group", "name": "team"}, "503": {"bots": [], "kind": "group", "name": "empty"}, "504": {"bots": ["gamma"], "kind": "bot"}}, "bots": {"alpha": {"display_name": "alpha", "project": "homelab agent", "title": "alpha", "idle_seconds": 600, "thread_id": "mcp:thread:home:BOT00001"}, "beta": {"display_name": "beta", "project": "homelab agent", "title": "beta", "idle_seconds": 600, "thread_id": "mcp:thread:home:BOT00002"}, "bots": {"display_name": "bots", "project": "homelab agent", "title": "bots", "idle_seconds": 600, "thread_id": "mcp:thread:home:BOT00002"}, "gamma": {"display_name": "gamma", "project": "homelab agent", "title": "gamma", "idle_seconds": 600}}}
ROUTES
  # replies.json stays as a seed even though bots no longer reads it to
  # decide freshness: alpha last replied 2400s ago and beta 600s ago, and
  # the fan-out case below proves neither wake is fresh any more.
  NOW=$(date +%s)
  printf '{"alpha": %d, "beta": %d}\n' "$((NOW - 2400))" "$((NOW - 600))" >"$BDISC/replies.json"

  # BOTS_DIR is the notes directory. alpha, beta and alpha2 live at the
  # current path, notes/personal/<bot>/state.md. gamma has no file at that
  # path and lives at the old fallback, notes/state/bots/gamma.md, the way
  # gitbot does live, so a writer must keep using the resolved old file.
  printf '# alpha\nNext: fill in your next step.\n\n<!-- bots-handles: {"channel": "alpha", "thread_id": "mcp:thread:home:BOT00001"} -->\n' >"$BBOTS/personal/alpha/state.md"
  printf '# beta\nNext: fill in your next step.\n' >"$BBOTS/personal/beta/state.md"
  printf '# alpha2\nNext: fill in your next step.\n' >"$BBOTS/personal/alpha2/state.md"
  printf '# gamma\nNext: fill in your next step.\n' >"$BBOTS/state/bots/gamma.md"

  printf 'BOT=pi/opencode-go/bot-offpeak\nBOT_PEAK=pi/opencode-go/bot-peak\nFAST_WORKER=pi/opencode-go/fast-worker\nDEEP_WORKER=pi/opencode-go/deep-worker\nREVIEWER=pi/opencode-go/reviewer-offpeak\nREVIEWER_PEAK=pi/opencode-go/reviewer-peak\nVISUAL=pi/opencode-go/visual-always\n' >"$BHOME/.pi/user/threads/models.env"
  printf '{"url": "http://127.0.0.1:%s", "token": "stub-fake-bearer-%s"}' "$BPORT" "bots-$$" >"$BHOME/.pi/user/t3mcp/config.json"
  bots_fake_avatar
}

bots_stubs_start() {
  DISCORD_STATE="$BDISC" DISCORD_STUB_FAIL="${BD_FAIL_OP:-}" node "$AGENT/custom-tooling/test/stubs/discord-service.ts" "$BLOG_D" >"$BD/dstub.log" 2>&1 &
  BPID_D=$!
  node "$AGENT/custom-tooling/test/stubs/threads-server.ts" "$BPORT" "$BD/tmode" "$BLOG_T" >"$BD/tstub.log" 2>&1 &
  BPID_T=$!
  for _ in $(seq 1 60); do
    [ -S "$BDISC/ipc.sock" ] && break
    sleep 0.1
  done
  for _ in $(seq 1 60); do
    python3 -c 'import sys, socket; socket.create_connection(("127.0.0.1", int(sys.argv[1])), 0.2).close()' "$BPORT" 2>/dev/null && return 0
    sleep 0.1
  done
  return 1
}

bots_stubs_stop() {
  for pid in "$BPID_D" "$BPID_T"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null; fi
  done
  for pid in "$BPID_D" "$BPID_T"; do
    if [ -n "$pid" ]; then wait "$pid" 2>/dev/null; fi
  done
  BPID_D=""
  BPID_T=""
}

# Restart the stubs and the world, so the next run starts where the last
# began. The service keeps its own environment and the same stub port.
bots_reset() {
  local mode="${1:-happy}" avatar_mode="${2:-ok}"
  bots_stubs_stop
  bots_world "$avatar_mode"
  printf '%s\n' "$mode" >"$BD/tmode"
  bots_stubs_start || { fail "bots-stub-start" "stub did not answer: $(cat "$BD/tstub.log" "$BD/dstub.log" 2>/dev/null)"; }
}

bots_snapshot() {
  local side="$1" dir="$BSNAP/$1"
  rm -rf "$dir"
  mkdir -p "$dir"
  if [ -f "$BDISC/routes.json" ]; then cp "$BDISC/routes.json" "$dir/routes.json"; fi
  if [ -d "$BBOTS" ]; then cp -r "$BBOTS" "$dir/bots"; fi
  local log
  for log in "$BLOG_D" "$BLOG_A"; do
    if [ -f "$log" ]; then bots_normalize "$log" >"$dir/$(basename "$log")"; fi
  done
  if [ -f "$BLOG_T" ]; then
    bots_normalize "$BLOG_T" >"$dir/threads.log"
  fi
}

bots_ts() {
  OUT=$(printf '%s' "$STDIN" | "$CLI" bots "$@" 2>"$BERR"); CODE=$?
  ERR=$(cat "$BERR")
}

bots_slug() { printf '%s' "$1" | tr -cs 'A-Za-z0-9' '-' | sed 's/^-*//;s/-*$//'; }

# One run against a fresh world. The assertion is the frozen answer (code,
# stdout, stderr) and the witness where the case gives one. A full world
# snapshot is frozen only when BOTS_SNAP_NEXT=1 was set before the call.
# CT_RECORD_GOLDEN=1 re-freezes, then the witness is still checked, so a
# recording run cannot pass a changed behaviour.
bots_both() {
  local name="$1" stdin="$2" mode="$3" avatar_mode="$4" witness="$5"
  local snap="${BOTS_SNAP_NEXT:-0}"
  BOTS_SNAP_NEXT=0
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi
  shift 5
  STDIN="$stdin"
  bots_reset "$mode" "$avatar_mode"
  bots_ts "$@"
  if [ "$snap" = "1" ]; then bots_snapshot ts; fi
  printf '%s' "$OUT" | sed "s|$TMP|__TMP__|g; s|bots-avatar-[A-Za-z0-9_.-]*|bots-avatar-X|g" >"$BD/g.out"
  printf '%s' "$ERR" | sed "s|$TMP|__TMP__|g; s|bots-avatar-[A-Za-z0-9_.-]*|bots-avatar-X|g" >"$BD/g.err"
  local slug="bots-$(bots_slug "$name")"
  local detail=""
  if [ -n "${CT_RECORD_GOLDEN:-}" ]; then
    node "$CT_GOLDEN_PY" record "$BOTS_GOLDEN" "$slug" "$CODE" "$BD/g.out" "$BD/g.err" || detail="$detail golden-record-out"
    if [ "$snap" = "1" ]; then
      node "$CT_GOLDEN_PY" snap-record "$BOTS_SNAP_GOLDEN" "$slug" "$BSNAP/ts" || detail="$detail snap-record-out"
    fi
  else
    node "$CT_GOLDEN_PY" check "$BOTS_GOLDEN" "$slug" "$CODE" "$BD/g.out" "$BD/g.err" >"$BD/g.log" 2>&1 || detail="$detail $(head -2 "$BD/g.log" | tr '\n' ' ')"
    if [ "$snap" = "1" ]; then
      node "$CT_GOLDEN_PY" snap-check "$BOTS_SNAP_GOLDEN" "$slug" "$BSNAP/ts" >"$BD/g.log" 2>&1 || detail="$detail snapshot $(head -2 "$BD/g.log" | tr '\n' ' ')"
    fi
  fi
  if [ -n "$witness" ] && ! eval "$witness" >/dev/null 2>&1; then
    detail="$detail witness failed: $witness"
  fi
  if [ -z "$detail" ]; then
    pass "$name"
  else
    fail "$name" "code=$CODE out=[$OUT] err=[$ERR]$detail"
  fi
}

# The service sees this environment: a throwaway HOME, the throwaway discord
# state, and the stub endpoint the service reads.
export HOME="$BHOME"
export THREADS_PEAK_OVERRIDE=off-peak
export DISCORD_STATE="$BDISC"
export BOTS_DIR="$BBOTS"
export T3_MCP_URL="http://127.0.0.1:$BPORT"
export T3_MCP_BEARER_TOKEN="stub-fake-bearer-$$"
export BOTS_TEST_AVATAR_LOG="$BLOG_A"
export BOTS_TEST_AVATAR_MODE="$BD/avatar.mode"
# The fake avatar rides the service's PATH, the way the real one rides the
# wrapper's. The path is rebuilt with each case's world, at the same address.
export PATH="$BFAKE:$PATH"
bots_world ok
printf 'happy\n' >"$BD/tmode"
bots_stubs_start || { fail "bots-stub-start" "stub did not answer: $(cat "$BD/tstub.log" "$BD/dstub.log" 2>/dev/null)"; }
restart_service
wait_for_sock || { fail "bots-service-restart" "no socket after restart"; }

# The known bot a new one collides with, and the state file rename refuses
# over, come from the world; `alpha` also carries a record written by hand.

# list: one line per bot plus one per group, each channel by its readable name.
WANT_LIST=$(cat <<'LIST'
alpha display=alpha project=homelab agent title=alpha idle=600 channels=alpha,team
beta display=beta project=homelab agent title=beta idle=600 channels=team
bots display=bots project=homelab agent title=bots idle=600 channels=bot-manager
gamma display=gamma project=homelab agent title=gamma idle=600 channels=gamma
group empty bots=-
group team bots=alpha,beta
LIST
)
bots_both "bots list" "" happy ok '[ "$OUT" = "$WANT_LIST" ]' list

# create: the happy path with an explicit picture, then with the avatar tool.
BIMAGE="$TMP/newbot.png"
printf 'png-bytes-for-newbot\n' >"$BIMAGE"
BOTS_SNAP_NEXT=1
bots_both "bots create with a file avatar" "" happy ok \
  "grep -qF '\"newbot\": {\"display_name\": \"newbot\", \"project\": \"homelab agent\", \"title\": \"newbot\", \"idle_seconds\": 600, \"thread_id\": \"mcp:thread:home:LAUNCH01\"' '$BDISC/routes.json' && grep -qxF '<!-- bots-handles: {\"channel\": \"newbot\", \"thread_id\": \"mcp:thread:home:LAUNCH01\"} -->' '$BBOTS/personal/newbot/state.md' && grep -qF 't3_thread_launch' '$BLOG_T' && grep -qF '\"modelSelection\": {\"provider\": \"pi\", \"model\": \"opencode-go/bot-offpeak\"}' '$BLOG_T' && ! grep -qF 'notes/bots.md' '$BLOG_T' && grep -qF '\"op\": \"provision.ensure_webhook\"' '$BLOG_D'" \
  create newbot --avatar "$BIMAGE"

BOTS_SNAP_NEXT=1
bots_both "bots create draws its avatar" "" happy ok \
  "grep -qF '\"drawnbot\"' '$BDISC/routes.json' && [ -s '$BLOG_A' ] && grep -qF 'drawnbot --variant' '$BLOG_A'" \
  create drawnbot

BOTS_SNAP_NEXT=1
bots_both "bots create with flags" "" happy ok \
  "grep -qF '\"display_name\": \"flagged\", \"project\": \"homelab agent\", \"title\": \"Flagged one\", \"idle_seconds\": 900' '$BDISC/routes.json'" \
  create flagged --project "homelab agent" --title "Flagged one" --idle 900

# create refusals, in the words bots quote back.
bots_both "bots create existing" "" happy ok "" create alpha
bots_both "bots create empty name" "" happy ok "" create ""
bots_both "bots create name with a space" "" happy ok "" create "a b"
bots_both "bots create word idle" "" happy ok "" create newbot --idle soon
bots_both "bots create zero idle" "" happy ok "" create newbot --idle 0
bots_both "bots create unreadable avatar" "" happy ok "" create newbot --avatar "$BD/missing.png"
bots_both "bots create unknown project" "" happy ok "" create newbot --project Nope

# `--` ends the flags. argparse reports it with leftovers it did not fill and
# drops it when a positional fills the rest, which is what these pin.
bots_both "bots list trailing double dash" "" happy ok "" list --
bots_both "bots list after double dash" "" happy ok "" list -- extra
bots_both "bots notify after double dash" "hello\n" happy ok "" notify --channel a -- b
bots_both "bots group after double dash" "" happy ok "" group -- team --add alpha
BOTS_SNAP_NEXT=1
bots_both "bots create after double dash" "" happy ok \
  '[ "$OUT" = "dashed" ]' \
  create -- dashed
bots_both "bots create extra after double dash" "" happy ok "" create alpha -- beta
bots_both "bots refresh extra after double dash" "" happy ok "" refresh alpha -- beta
bots_both "bots list flag before double dash" "" happy ok "" list --bogus -- extra
bots_both "bots list positional before double dash" "" happy ok "" list extra --
bots_both "bots create extra before double dash" "" happy ok "" create one two --

# The avatar tool's two failures are the same one line on both.
bots_both "bots create avatar tool fails" "" happy fail "" create newbot
bots_both "bots create avatar tool writes nothing" "" happy nofile "" create newbot

# A launch that fails rolls the channel back on both.
bots_both "bots create launch fails" "" launch-fail ok "" create newbot

# A backend that refuses part way through leaves no channel behind.
BD_FAIL_OP=provision.create_channel
bots_both "bots create channel refused" "" happy ok "" create newbot
BD_FAIL_OP=registry.register_mention
bots_both "bots create mention refused" "" happy ok \
  "! grep -qF '\"newbot\"' '$BDISC/routes.json' && grep -qF 'provision.delete_channel' '$BLOG_D'" \
  create newbot
BD_FAIL_OP=

# rename: the happy path rewrites routes, the state file and the thread.
BOTS_SNAP_NEXT=1
bots_both "bots rename happy" "" happy ok \
  "grep -qF '\"zeta\": {\"display_name\": \"zeta\", \"project\": \"homelab agent\", \"title\": \"zeta\", \"idle_seconds\": 600, \"thread_id\": \"mcp:thread:home:BOT00001\"' '$BDISC/routes.json' && [ ! -e '$BBOTS/personal/alpha/state.md' ] && grep -qxF '# zeta' '$BBOTS/personal/zeta/state.md' && grep -qF 'Renamed from \`alpha\` to \`zeta\`.' '$BLOG_T' && grep -qF 't3_thread_configure' '$BLOG_T' && awk '/\"tool\": \"t3_thread_configure\"/{n++} /\"tool\": \"t3_thread_send\"/{m++; if(m>n) bad=1} END{exit !(m&&!bad)}' '$BLOG_T'" \
  rename alpha zeta

bots_both "bots rename unknown bot" "" happy ok "" rename nosuch zeta
bots_both "bots rename empty new name" "" happy ok "" rename alpha ""
bots_both "bots rename onto an existing bot" "" happy ok "" rename alpha beta
bots_both "bots rename bot without a thread" "" happy ok "" rename gamma delta
bots_both "bots rename over an existing state file" "" happy ok "" rename alpha alpha2
bots_both "bots rename first positional only" "" happy ok "" rename alpha

# A wake that fails no longer rolls the rename back: the commit comes first,
# so the fresh session's whoami answers the new name.
bots_reset send-fail ok
STDIN=""
bots_ts rename alpha zeta
if [ "$CODE" -eq 1 ] && \
  [ "$ERR" = "bots: cannot rename 'alpha': wake the thread: homelab: t3_thread_configure: send_failed: the stub refused the write" ] && \
  grep -qF '"zeta"' "$BDISC/routes.json" && [ -f "$BBOTS/personal/zeta/state.md" ] && [ ! -e "$BBOTS/personal/alpha/state.md" ]; then
  pass "bots rename keeps the rename when the wake fails"
else
  fail "bots rename keeps the rename when the wake fails" "code=$CODE err=[$ERR]"
fi

# retire keeps the state file as history and unmaps the bot everywhere.
BOTS_SNAP_NEXT=1
bots_both "bots retire happy" "" happy ok \
  "! grep -qF '\"alpha\"' '$BDISC/routes.json' && ! grep -qF '\"500\"' '$BDISC/routes.json' && grep -qF '\"502\": {\"bots\": [\"beta\"], \"kind\": \"group\", \"name\": \"team\"}' '$BDISC/routes.json' && grep -qxF '<!-- bots-handles: {\"channel\": null, \"thread_id\": \"mcp:thread:home:BOT00001\"} -->' '$BBOTS/personal/alpha/state.md'" \
  retire alpha

bots_both "bots retire unknown bot" "" happy ok "" retire nosuch
bots_both "bots retire empty name" "" happy ok "" retire ""

# group channels: create, retire, add and remove.
BOTS_SNAP_NEXT=1
bots_both "bots group create" "" happy ok \
  "grep -qF '\"900\": {\"bots\": [], \"kind\": \"group\", \"name\": \"team2\"}' '$BDISC/routes.json' && grep -qF 'registry.register_channel' '$BLOG_D' && grep -qF 'bots notify --channel team2' '$BLOG_D'" \
  group create team2

bots_both "bots group create empty name" "" happy ok "" group create ""
bots_both "bots group create with a member flag" "" happy ok "" group create x --add y
bots_both "bots group create without a value" "" happy ok "" group create
bots_both "bots group with no member flag" "" happy ok "" group team
bots_both "bots group unknown bot" "" happy ok "" group team --add nosuch
bots_both "bots group unknown channel" "" happy ok "" group nosuch --add alpha
bots_both "bots group on a bot channel" "" happy ok "" group alpha --add beta

bots_both "bots group add an existing member" "" happy ok \
  "grep -qF '\"502\": {\"bots\": [\"alpha\", \"beta\"], \"kind\": \"group\", \"name\": \"team\"}' '$BDISC/routes.json'" \
  group team --add alpha

bots_both "bots group add recovers an avatar" "" happy ok \
  "grep -qF '\"gamma\": {\"display_name\": \"gamma\", \"project\": \"homelab agent\", \"title\": \"gamma\", \"idle_seconds\": 600, \"avatar_b64\": \"c3R1Yi1hdmF0YXI=\"}' '$BDISC/routes.json' && grep -qF '\"502\": {\"bots\": [\"alpha\", \"beta\", \"gamma\"]' '$BDISC/routes.json' && grep -qF 'bots-handles' '$BBOTS/state/bots/gamma.md' && [ ! -e '$BBOTS/personal/gamma/state.md' ]" \
  group team --add gamma

bots_both "bots group remove a member" "" happy ok \
  "grep -qF '\"502\": {\"bots\": [\"beta\"], \"kind\": \"group\", \"name\": \"team\"}' '$BDISC/routes.json'" \
  group team --remove alpha

bots_both "bots group remove a non-member" "" happy ok "" group team --remove gamma

BOTS_SNAP_NEXT=1
bots_both "bots group retire" "" happy ok \
  "! grep -qF '\"502\"' '$BDISC/routes.json' && grep -qF 'registry.unregister_channel' '$BLOG_D' && grep -qF 'provision.delete_channel' '$BLOG_D'" \
  group retire team

bots_both "bots group retire unknown channel" "" happy ok "" group retire nosuch
bots_both "bots group retire a bot channel" "" happy ok "" group retire alpha

# notify: the fan-out reads its text on stdin, the label from routes, the
# author and reply from the environment the service sets.
bots_both "bots notify needs a target" "" happy ok "" notify
bots_both "bots notify both targets" "" happy ok "" notify --channel team --mention alpha
bots_both "bots notify unknown channel" "hello
" happy ok "" notify --channel nosuch
bots_both "bots notify unknown bot" "hello
" happy ok "" notify --mention nosuch
bots_both "bots notify empty stdin" "" happy ok "" notify --channel team
bots_both "bots notify empty channel" "hello\n" happy ok "" notify --channel empty
bots_both "bots notify member without a thread" "hello\n" happy ok "" notify --mention gamma

export DISCORD_AUTHOR="duskyelf"
export DISCORD_CHANNEL="500"
export DISCORD_REPLY_TO="none"
unset DISCORD_REPLY_TEXT
restart_service
wait_for_sock || fail "bots-service-restart" "no socket after restart"

# Discord wakes go fresh only after a gap of over 30 minutes: alpha's
# stub thread is old, so its wake is fresh, and beta's is recent, so its
# wake keeps the session. A wake to alpha alone is fresh too.
bots_both "bots notify fan out" "hello from discord
" happy ok \
  "grep -qF '\"threadId\": \"mcp:thread:home:BOT00001\", \"message\": \"<from:discord> #team@duskyelf at ' '$BLOG_T' && grep -qF 'hello from discord\", \"freshContext\": true}' '$BLOG_T' && grep -qF '\"threadId\": \"mcp:thread:home:BOT00002\", \"message\": \"<from:discord> #team@duskyelf at ' '$BLOG_T' && ! grep -F '\"threadId\": \"mcp:thread:home:BOT00002\"' '$BLOG_T' | grep -qF '\"freshContext\"' && ! grep -qF 'notes/bots.md' '$BLOG_T' && grep -qF '\"modelSelection\": {\"provider\": \"pi\", \"model\": \"opencode-go/bot-offpeak\"}' '$BLOG_T' && awk '/\"tool\": \"t3_thread_configure\"/{n++} /\"tool\": \"t3_thread_send\"/{m++; if(m>n) bad=1} END{exit !(m&&!bad)}' '$BLOG_T'" \
  notify --channel team

bots_both "bots notify a mention" "hello there
" happy ok \
  "grep -qF '#alpha@duskyelf at ' '$BLOG_T' && grep -qF '\"freshContext\": true' '$BLOG_T' && grep -qF '\"modelSelection\": {\"provider\": \"pi\", \"model\": \"opencode-go/bot-offpeak\"}' '$BLOG_T' && awk '/\"tool\": \"t3_thread_configure\"/{n++} /\"tool\": \"t3_thread_send\"/{m++; if(m>n) bad=1} END{exit !(m&&!bad)}' '$BLOG_T'" \
  notify --mention alpha

# A peak move between messages reaches the next wake: the override flips
# the reconfigure to the peak model, still before the send.
export THREADS_PEAK_OVERRIDE=peak
restart_service
wait_for_sock || fail "bots-service-restart" "no socket after restart"
bots_both "bots notify reconfigures to the peak model" "hello there
" happy ok \
  "grep -qF '\"modelSelection\": {\"provider\": \"pi\", \"model\": \"opencode-go/bot-peak\"}' '$BLOG_T' && awk '/\"tool\": \"t3_thread_configure\"/{n++} /\"tool\": \"t3_thread_send\"/{m++; if(m>n) bad=1} END{exit !(m&&!bad)}' '$BLOG_T' && grep -qF '\"freshContext\": true' '$BLOG_T'" \
  notify --mention alpha
export THREADS_PEAK_OVERRIDE=off-peak
restart_service
wait_for_sock || fail "bots-service-restart" "no socket after restart"

# A wake to a thread already showing a working run keeps its session, even
# when updatedAt is stale. AAA11111 lists as running with an old stamp in
# every stub world, so point alpha at it for one wake and read the send.
bots_reset happy ok
python3 - "$BDISC/routes.json" <<'PYEOF'
import json
import sys

path = sys.argv[1]
routes_data = json.load(open(path, encoding="utf-8"))
routes_data["bots"]["alpha"]["thread_id"] = "mcp:thread:home:AAA11111"
json.dump(routes_data, open(path, "w", encoding="utf-8"))
PYEOF
STDIN="second wake while running
"
bots_ts notify --mention alpha
SW_LINE=$(grep 'second wake while running' "$BLOG_T" | grep 'AAA11111' | head -1)
[ "$CODE" -eq 0 ] && [ -n "$SW_LINE" ] && [[ "$SW_LINE" != *"freshContext"* ]] && grep -qF 't3_thread_configure' "$BLOG_T" && pass "bots notify to a working stale thread sends no fresh context" || fail "bots notify to a working stale thread" "code=$CODE out=[$OUT] err=[$ERR] line=[$SW_LINE]"

# The same holds for a queued run, the state a fresh-context wake queued
# behind another one shows in the thread list.
bots_reset "happy queued-stale" ok
python3 - "$BDISC/routes.json" <<'PYEOF'
import json
import sys

path = sys.argv[1]
routes_data = json.load(open(path, encoding="utf-8"))
routes_data["bots"]["alpha"]["thread_id"] = "mcp:thread:home:AAA11111"
json.dump(routes_data, open(path, "w", encoding="utf-8"))
PYEOF
STDIN="second wake while queued
"
bots_ts notify --mention alpha
SQ_LINE=$(grep 'second wake while queued' "$BLOG_T" | grep 'AAA11111' | head -1)
[ "$CODE" -eq 0 ] && [ -n "$SQ_LINE" ] && [[ "$SQ_LINE" != *"freshContext"* ]] && grep -qF 't3_thread_configure' "$BLOG_T" && pass "bots notify to a queued stale thread sends no fresh context" || fail "bots notify to a queued stale thread" "code=$CODE out=[$OUT] err=[$ERR] line=[$SQ_LINE]"

# A completion post naming its bound origin wakes that exact thread,
# once, and not main. alpha's open session in this world is the stub
# thread AAA11111, which is not alpha's main BOT00001. The token slot
# is fixed after the ref, so a token naming another bot's thread wakes
# that thread (the bot that bound the job), and the same words inside
# a snippet name no origin at all and wake main.
bots_reset happy ok
printf '%s' '{"700":{"bot":"alpha","title":"alpha work","title_key":"alpha work","parent_channel_id":"500","discord_thread_id":"700","t3_thread_id":"mcp:thread:home:AAA11111","state":"open","created_at":"2026-12-10T00:00:00Z","ended_at":null}}' >"$BDISC/bot-sessions.json"
STDIN="@alpha homelab/AAA11111 notify-thread:mcp:thread:home:AAA11111 completed probe done
"
bots_ts notify --mention alpha
NT_SENDS=$(grep -c '"tool": "t3_thread_send"' "$BLOG_T" || true)
[ "$CODE" -eq 0 ] && [ "$NT_SENDS" = "1" ] && grep -qF '"tool": "t3_thread_send", "arguments": {"threadId": "mcp:thread:home:AAA11111"' "$BLOG_T" && ! grep -qF '"tool": "t3_thread_send", "arguments": {"threadId": "mcp:thread:home:BOT00001"' "$BLOG_T" && pass "bots notify completion post wakes its bound session thread once" || fail "bots notify completion post wakes its bound session thread once" "code=$CODE sends=$NT_SENDS err=[$ERR] log: $(cat "$BLOG_T")"
STDIN="@alpha homelab/AAA11111 notify-thread:mcp:thread:home:BOT00002 completed probe done
"
bots_ts notify --mention alpha
NT_SENDS=$(grep -c '"tool": "t3_thread_send"' "$BLOG_T" || true)
[ "$CODE" -eq 0 ] && [ "$NT_SENDS" = "2" ] && grep -qF '"tool": "t3_thread_send", "arguments": {"threadId": "mcp:thread:home:BOT00002"' "$BLOG_T" && ! grep -qF '"tool": "t3_thread_send", "arguments": {"threadId": "mcp:thread:home:BOT00001"' "$BLOG_T" && pass "bots notify completion post wakes the other bot thread that bound it" || fail "bots notify completion post wakes the other bot thread that bound it" "code=$CODE sends=$NT_SENDS err=[$ERR] log: $(cat "$BLOG_T")"
STDIN="@alpha homelab/AAA11111 completed notify-thread:mcp:thread:home:AAA11111 probe done
"
bots_ts notify --mention alpha
NT_SENDS=$(grep -c '"tool": "t3_thread_send"' "$BLOG_T" || true)
[ "$CODE" -eq 0 ] && [ "$NT_SENDS" = "3" ] && grep -qF '"tool": "t3_thread_send", "arguments": {"threadId": "mcp:thread:home:BOT00001"' "$BLOG_T" && pass "bots notify token words inside a snippet wake main" || fail "bots notify token words inside a snippet wake main" "code=$CODE sends=$NT_SENDS err=[$ERR] log: $(cat "$BLOG_T")"

export DISCORD_REPLY_TO="999"
export DISCORD_REPLY_TEXT="the quoted line"
restart_service
wait_for_sock || fail "bots-service-restart" "no socket after restart"

bots_both "bots notify a reply" "answering you
" happy ok \
  "grep -qF 'reply to' '$BLOG_T' && grep -qF 'the quoted line' '$BLOG_T'" \
  notify --channel team

unset DISCORD_REPLY_TEXT
restart_service
wait_for_sock || fail "bots-service-restart" "no socket after restart"

bots_both "bots notify an unreadable reply" "answering you
" happy ok \
  "grep -qF 'reply text unreadable' '$BLOG_T'" \
  notify --channel team

export DISCORD_REPLY_TO="none"
unset DISCORD_REPLY_TEXT
restart_service
wait_for_sock || fail "bots-service-restart" "no socket after restart"

# refresh: the model is reloaded inside the same send, then the bot task
# and the reason go in fresh, so the new session still starts from
# notes/bots.md. One configure precedes the one fresh send.
bots_both "bots refresh" "" happy ok \
  "grep -qF 't3_thread_configure' '$BLOG_T' && grep -qF '\"modelSelection\": {\"provider\": \"pi\", \"model\": \"opencode-go/bot-offpeak\"}' '$BLOG_T' && grep -qF '\"message\": \"Manual refresh.\", \"freshContext\": true' '$BLOG_T' && ! grep -qF 'notes/bots.md' '$BLOG_T' && awk '/\"tool\": \"t3_thread_configure\"/{n++} /\"tool\": \"t3_thread_send\"/{m++; if(m>n) bad=1} END{exit !(m&&!bad)}' '$BLOG_T'" \
  refresh alpha

bots_both "bots refresh with a message" "" happy ok \
  "grep -qF '\"message\": \"because the branch moved\", \"freshContext\": true' '$BLOG_T' && ! grep -qF 'notes/bots.md' '$BLOG_T'" \
  refresh beta --message "because the branch moved"

bots_both "bots refresh bot without a thread" "" happy ok "" refresh gamma
bots_both "bots refresh unknown bot" "" happy ok "" refresh nosuch
bots_both "bots refresh empty name" "" happy ok "" refresh ""

# A write that the endpoint refuses stops the refresh with one line.
bots_both "bots refresh write refused" "" send-fail ok "" refresh alpha

# The notify fan-out counts a refused send and still wakes the rest.
bots_both "bots notify send refused" "hello from discord
" send-fail ok "" notify --channel team

# A send that fails after a successful reconfigure still propagates with
# the send's line, and the log shows the configure went first.
bots_both "bots notify send refused after configure" "hello from discord
" send-late-fail ok \
  "grep -qF 't3_thread_configure' '$BLOG_T' && awk '/\"tool\": \"t3_thread_configure\"/{n++} /\"tool\": \"t3_thread_send\"/{m++; if(m>n) bad=1} END{exit !(m&&!bad)}' '$BLOG_T'" \
  notify --channel team

# The prompt a bot session starts with is a section the extension injects,
# not a message: the cases above prove no wake carries the pre-text any more.
# This runs a real `bots create` into a throwaway notes tree and then the real
# extension against the routes that create wrote, so the chain is end to end:
# create seeds the state file, whoami answers the bot, the section carries
# notes/bots.md plus that seeded file. The gate-off probe pins what is missing
# when the injection is off, so the gap is visible rather than silent.
BPROMPT="$BD/prompt"
bots_reset happy ok
mkdir -p "$BPROMPT/notes"
printf '# bots runbook\n\nBOTS-MARKER\n' >"$BPROMPT/notes/bots.md"
printf '# worker runbook\n\nTHREADS-MARKER\n' >"$BPROMPT/notes/threads.md"
# BOTS_DIR is the notes directory itself, so create must seed
# notes/personal/probe/state.md under BPROMPT, not the old flat path.
export BOTS_DIR="$BPROMPT/notes"
restart_service
wait_for_sock || fail "bots-service-restart" "no socket after restart"
STDIN=""
bots_ts create probe --avatar "$BIMAGE"
[ "$CODE" -eq 0 ] && [ -f "$BPROMPT/notes/personal/probe/state.md" ] && pass "bots create seeds the state file at the new path" || fail "bots create seeds the state file at the new path" "code=$CODE err=[$ERR]"

cat >"$BD/prompt-probe.mjs" <<PROBE
import prompt from "$AGENT/extensions/custom-tooling-prompt.ts";
const [mode, cwd, threadId] = process.argv.slice(2);
let handler = null;
prompt({ on: (name, fn) => { if (name === "before_agent_start") handler = fn; } });
process.env.T3CODE_THREAD_ID = threadId;
if (mode === "nogate") process.env.CUSTOM_TOOLING_INJECT = "0";
else delete process.env.CUSTOM_TOOLING_INJECT;
const event = { systemPromptOptions: { sections: {} } };
// A real T3 thread has a session file; the extension leaves an in-memory
// child alone, so the probe has to look like the thread it stands for.
const ctx = { cwd, sessionManager: { getSessionFile: () => cwd + "/probe-session.jsonl" } };
await handler(event, ctx);
process.stdout.write(event.systemPromptOptions.sections.custom_tooling_prompt ?? "");
PROBE

BTHREAD=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['bots']['probe']['thread_id'])" "$BDISC/routes.json")
OUT=$(node "$BD/prompt-probe.mjs" bot "$BPROMPT" "$BTHREAD" 2>"$BERR")
WANT=$(cat "$BPROMPT/notes/bots.md"; printf '\n\n'; cat "$BPROMPT/notes/personal/probe/state.md")
if [ "$OUT" = "$WANT" ]; then
  pass "bots prompt section carries the runbook and the created bot's state file"
else
  fail "bots prompt section carries the runbook and the created bot's state file" "got=[$(printf '%s' "$OUT" | head -3 | tr '\n' ' ')] err=$(cat "$BERR")"
fi

OUT=$(node "$BD/prompt-probe.mjs" worker "$BPROMPT" "mcp:thread:home:WORKER01" 2>"$BERR")
WANT=$(cat "$BPROMPT/notes/threads.md")
if [ "$OUT" = "$WANT" ]; then
  pass "bots prompt section gives a worker thread the threads runbook"
else
  fail "bots prompt section gives a worker thread the threads runbook" "got=[$(printf '%s' "$OUT" | head -3 | tr '\n' ' ')]"
fi

OUT=$(node "$BD/prompt-probe.mjs" nogate "$BPROMPT" "$BTHREAD" 2>"$BERR")
[ -z "$OUT" ] && pass "bots prompt gate off injects nothing" || fail "bots prompt gate off injects nothing" "got=[$(printf '%s' "$OUT" | head -3)]"

export BOTS_DIR="$BBOTS"
export DISCORD_STATE="$BDISC"
restart_service
wait_for_sock || fail "bots-service-return" "no socket after restart"

# Bot sessions: one create and one end through the library, against the
# stub discord service and the stub threads endpoint. The session record
# is the routing truth, the state file block is its mirror, and neither
# routes.json nor the bots-handles comment moves.
bots_reset happy ok
SES_ROUTES_BEFORE=$(sha256sum "$BDISC/routes.json" | cut -d' ' -f1)
cat >"$BD/session-probe.mjs" <<PROBE
import { createBotSession, endBotSession } from "$AGENT/custom-tooling/src/tools-bots.ts";
const mode = process.argv[2];
if (mode === "create") {
  const opened = await createBotSession("alpha", "500", "alpha work");
  process.stdout.write(JSON.stringify({ created: opened.created, discord: opened.record.discord_thread_id, t3: opened.record.t3_thread_id }));
} else {
  const ended = await endBotSession(process.argv[3]);
  process.stdout.write(JSON.stringify({ ended }));
}
PROBE
SES_CREATED=$(node "$BD/session-probe.mjs" create 2>"$BERR")
SES_CODE=$?
SES_DISCORD=$(printf '%s' "$SES_CREATED" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("discord", ""))' 2>/dev/null || true)
SES_T3=$(printf '%s' "$SES_CREATED" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("t3", ""))' 2>/dev/null || true)
SES_WHOAMI=$("$CLI" whoami "$SES_T3" 2>/dev/null || true)
SES_BLOCK_OK=0
[ -n "$SES_DISCORD" ] && grep -qF -- "- alpha work (open, discord thread $SES_DISCORD)" "$BBOTS/personal/alpha/state.md" && SES_BLOCK_OK=1
SES_ENDED=$(node "$BD/session-probe.mjs" end "$SES_DISCORD" 2>>"$BERR" || true)
if [ "$SES_CODE" -eq 0 ] && [ "$SES_BLOCK_OK" = "1" ] &&
  printf '%s' "$SES_CREATED" | grep -qF '"created":true' &&
  printf '%s' "$SES_WHOAMI" | grep -qF '"bot": "alpha"' &&
  printf '%s' "$SES_ENDED" | grep -qF '"ended":true' &&
  ! grep -qF "alpha work (open" "$BBOTS/personal/alpha/state.md" &&
  ! grep -qF "## Sessions" "$BBOTS/personal/alpha/state.md" &&
  grep -qxF '<!-- bots-handles: {"channel": "alpha", "thread_id": "mcp:thread:home:BOT00001"} -->' "$BBOTS/personal/alpha/state.md" &&
  [ "$(sha256sum "$BDISC/routes.json" | cut -d' ' -f1)" = "$SES_ROUTES_BEFORE" ] &&
  grep -qF '"op": "provision.create_thread"' "$BLOG_D" &&
  grep -qF '"op": "provision.archive_thread"' "$BLOG_D" &&
  grep -qF '"tool": "t3_thread_interrupt"' "$BLOG_T" &&
  grep -qF '"action": "settle"' "$BLOG_T"; then
  pass "bots session whoami answers the bot and the Sessions block gains and loses its line"
else
  fail "bots session block and whoami" "code=$SES_CODE created=[$SES_CREATED] whoami=[$SES_WHOAMI] ended=[$SES_ENDED] err=$(cat "$BERR") state=$(cat "$BBOTS/personal/alpha/state.md" 2>/dev/null)"
fi

# A dead discord service names the unit, on create as on every other verb.
bots_stubs_stop
export DISCORD_STATE="$BD/dead"
mkdir -p "$DISCORD_STATE"
STDIN=""
restart_service
wait_for_sock || fail "bots-dead-service" "no socket after restart"
bots_ts create newbot --avatar "$BIMAGE"
if [ "$CODE" -eq 1 ] && [ -z "$OUT" ] && \
  [ "$ERR" = 'discord: service is down, start it with `systemctl --user start custom-tooling.service`' ]; then
  pass "bots dead service"
else
  fail "bots dead service" "code=$CODE out=[$OUT] err=[$ERR]"
fi
export DISCORD_STATE="$BDISC"
rmdir "$DISCORD_STATE" 2>/dev/null
restart_service
wait_for_sock || fail "bots-service-return" "no socket after restart"

bots_stubs_stop

# test.sh prints its own total before it sources this file, so this file
# prints the run's real total and is the branch's exit status.
printf '\npass=%d fail=%d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
