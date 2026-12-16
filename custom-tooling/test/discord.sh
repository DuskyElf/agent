#!/usr/bin/env bash
# Discord service suite, through a stub Discord API and gateway.
#
# Started here, killed here: a stub API (REST, webhooks, one websocket
# gateway) and the custom-tooling service with the discord component on.
# The suite asserts the gateway handshake and resume, the fan-out commands
# and log lines, every ipc answer and state file, and every discord verb,
# against the frozen expectations in goldens/discord.json and
# goldens/discord-cli.json. CT_RECORD_GOLDEN=1 re-freezes the CLI answers;
# the ipc and fan-out goldens were frozen from the behaviour the service
# was built to, and change only with a reviewed edit.
#
# Nothing here touches the real state dir, the real keys or the running
# bridge: DISCORD_STATE, DISCORD_KEYS and CUSTOM_TOOLING_STATE_DIR are
# throwaway paths, and the token the stub sees is one this file makes up.

# The body stays unindented: its heredocs are written verbatim, and a
# heredoc terminator only closes at the start of a line.
discord_suite() {
  # Count from here: the harness counters already hold every earlier suite.
  local base_pass=$PASS base_fail=$FAIL
  # Every variable this suite exports is restored before it returns, so
  # later suites see the harness environment and not these throwaway paths.
  local _d_name _d_decl _d_flags _d_i
  local _d_restore_vars=(DISCORD_GOLDEN DISCORD_STATE DISCORD_KEYS DISCORD_GUILD_ID \
    CUSTOM_TOOLING_DISCORD CUSTOM_TOOLING_DISCORD_API CUSTOM_TOOLING_STATE_DIR \
    CUSTOM_TOOLING_T3_STATE CUSTOM_TOOLING_MODELS_STORE)
  local _d_save_set=() _d_save_exp=() _d_save_val=()
  for _d_i in "${!_d_restore_vars[@]}"; do
    _d_name="${_d_restore_vars[$_d_i]}"
    _d_flags=""
    _d_decl=$(declare -p "$_d_name" 2>/dev/null || true)
    case "${_d_decl#declare }" in
      -*) _d_flags="${_d_decl#declare }"; _d_flags="${_d_flags%% *}";;
    esac
    if [ -n "${!_d_name+x}" ]; then
      _d_save_set[$_d_i]=1
      _d_save_val[$_d_i]="${!_d_name}"
    else
      _d_save_set[$_d_i]=0
      _d_save_val[$_d_i]=""
    fi
    case "$_d_flags" in
      *x*) _d_save_exp[$_d_i]=1;;
      *) _d_save_exp[$_d_i]=0;;
    esac
  done
  drestore() {
    local _d_r_name _d_r_i
    for _d_r_i in "${!_d_restore_vars[@]}"; do
      _d_r_name="${_d_restore_vars[$_d_r_i]}"
      if [ "${_d_save_set[$_d_r_i]}" = 1 ]; then
        if [ "${_d_save_exp[$_d_r_i]}" = 1 ]; then
          export "$_d_r_name=${_d_save_val[$_d_r_i]}"
        else
          export -n "$_d_r_name" 2>/dev/null || true
          printf -v "$_d_r_name" '%s' "${_d_save_val[$_d_r_i]}"
        fi
      else
        unset "$_d_r_name"
      fi
    done
  }
DS=$(mktemp -d "${TMPDIR:-/tmp}/ct-discord.XXXXXX")
DPID=""
SPID=""
STATE="$DS/state"
KEYS="$DS/keys.env"
STUBLOG="$DS/stub.jsonl"
WORLD="$DS/world.json"
UPLOAD="$DS/upload.txt"
MARKER="$DS/fanout.txt"
CHECK="$DS/check.py"
DSVC=""
DSVC2=""
DSVC3=""
DSVC4=""
WPID=""

dkill() {
  for _pid in "$DPID" "$SPID" "$DSVC" "$DSVC2" "$DSVC3" "$DSVC4" "$WPID"; do
    if [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null; then kill "$_pid" 2>/dev/null; fi
  done
  sleep 0.2
  for _pid in "$DPID" "$SPID" "$DSVC" "$DSVC2" "$DSVC3" "$DSVC4"; do
    if [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null; then kill -9 "$_pid" 2>/dev/null; fi
  done
  rm -rf "$DS"
}

dfail() { fail "$1" "$2"; }
dok() { pass "$1"; }

# dcheck NAME DETAIL SCRIPT ARGS...: pass when the checker exits 0.
dcheck() {
  local name="$1" detail="$2"
  shift 2
  if python3 "$@" >"$DS/check.out" 2>"$DS/check.err"; then
    dok "$name"
  else
    dfail "$name" "${detail}: $(head -4 "$DS/check.out" "$DS/check.err" 2>/dev/null | tr '\n' ' ')"
  fi
}

DSTUB="$AGENT/custom-tooling/test/stubs/discord-api.ts"
IPCC="$AGENT/custom-tooling/test/stubs/discord-ipc.ts"
export DISCORD_GOLDEN="$AGENT/custom-tooling/test/goldens/discord.json"
DISCORD_CLI_GOLDEN="$AGENT/custom-tooling/test/goldens/discord-cli.json"
PNG_B64="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"

DPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
mkdir -p "$STATE"
printf 'DISCORD_BOT_TOKEN=stub-token-discord-suite\nDISCORD_USER_ID=111\n' >"$KEYS"

# dseed: the seeded state files the service reads, from the world.
dseed() {
  rm -rf "$STATE/attachments"
  rm -f "$STATE/routes.json" "$STATE/webhooks.json" "$STATE/commands.json" "$STATE/replies.json"
  python3 - "$WORLD" "$STATE" <<'PYSEED'
import json
import sys

world = json.load(open(sys.argv[1], encoding="utf-8"))
state = sys.argv[2]
seed = world["seed"]
json.dump(seed["routes"], open(f"{state}/routes.json", "w"))
json.dump(seed["webhooks"], open(f"{state}/webhooks.json", "w"))
json.dump(seed["commands"], open(f"{state}/commands.json", "w"))
PYSEED
}
printf 'upload body for the port test\n' >"$UPLOAD"
: >"$STUBLOG"
: >"$MARKER"

cat >"$DS/post.py" <<'PYEOF'
"""Send one gateway dispatch or a world tweak to the stub, then read the answer."""
import sys
import urllib.request

port, path, body = sys.argv[1], sys.argv[2], sys.argv[3]
request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=body.encode(),
                                 headers={"Content-Type": "application/json"})
urllib.request.urlopen(request, timeout=5).read()
PYEOF

cat >"$CHECK" <<'PYEOF'
"""Checks for the discord suite: each exits 0 when the service matches the frozen golden."""

import json
import os
import sys


def golden():
    with open(os.environ["DISCORD_GOLDEN"], encoding="utf-8") as handle:
        return json.load(handle)


def records(path):
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def first(path, name):
    for record in records(path):
        if record.get("ev") == name:
            return record
    return {}


def main():
    what = sys.argv[1]
    if what == "identify-intents":
        print(first(sys.argv[2], "identify").get("intents"))
        return 0 if first(sys.argv[2], "identify").get("intents") == 33281 else 1
    if what == "identify-token":
        seen = first(sys.argv[2], "identify").get("token")
        print(seen)
        return 0 if seen == sys.argv[3] else 1
    if what == "heartbeats":
        beats = [record for record in records(sys.argv[2]) if record.get("ev") == "heartbeat"]
        print([(beat.get("seq")) for beat in beats][:6])
        return 0 if len(beats) >= 2 and all(beat.get("seq") == 1 for beat in beats) else 1
    if what == "resume":
        resumes = [record for record in records(sys.argv[2]) if record.get("ev") == "resume"]
        print(resumes[-1:] or "none")
        return 0 if resumes and resumes[-1].get("session_id") == "stub-session" \
            and int(resumes[-1].get("seq") or 0) >= 1 else 1
    if what == "ops":
        want = golden()["opsAnswers"]
        ts = json.load(open(sys.argv[2], encoding="utf-8"))["answers"]
        ts = json.loads(json.dumps(ts).replace(sys.argv[3], "__DS__"))
        bad = [f"op {index}: got={ts[index]!r} want={want[index]!r}"
               for index in range(min(len(want), len(ts))) if want[index] != ts[index]]
        if len(want) != len(ts):
            bad.append(f"count {len(want)} vs {len(ts)}")
        print("\n".join(bad[:6]))
        return 0 if not bad else 1
    if what == "files":
        expected = golden()["opsFiles"]
        state = sys.argv[2]
        run_dir = sys.argv[3]
        problems = []
        for name in ("webhooks.json", "commands.json", "routes.json"):
            if name not in expected:
                continue
            try:
                got = json.load(open(f"{state}/{name}", encoding="utf-8"))
            except OSError:
                problems.append(f"{name} missing")
                continue
            got = json.loads(json.dumps(got).replace(run_dir, "__DS__"))
            if got != expected[name]:
                problems.append(f"{name}: got {got!r} wanted {expected[name]!r}")
        try:
            replies = json.load(open(f"{state}/replies.json", encoding="utf-8"))
        except OSError:
            problems.append("replies.json missing")
            replies = None
        if replies is not None:
            wanted = expected.get("replies.json") or {}
            if sorted(replies) != sorted(wanted):
                problems.append(f"replies keys {sorted(replies)} vs {sorted(wanted)}")
            if any(isinstance(value, bool) or not isinstance(value, (int, float))
                   for value in replies.values()):
                problems.append("replies values are not epoch seconds")
        print("\n".join(problems)[:900])
        return 0 if not problems else 1
    if what == "fanout-runs":
        expected = golden()["fanoutRuns"]
        runs = [line.rstrip("\n").split("\t")
                for line in open(sys.argv[2], encoding="utf-8") if line.strip()]
        print(f"want={expected!r}\ngot={runs!r}"[:900])
        return 0 if expected == runs else 1
    if what == "fanout-log":
        expected = golden()["fanoutLog"]
        got = [line.rstrip("\n") for line in open(sys.argv[2], encoding="utf-8")]
        print(f"want={expected!r}\ngot={got!r}"[:900])
        return 0 if expected == got else 1
    if what == "post-content":
        posts = [record for record in records(sys.argv[2])
                 if record.get("ev") == "post" and record.get("channel") == sys.argv[3]
                 and record.get("content") == sys.argv[4]
                 and (len(sys.argv) < 6 or not sys.argv[5] or record.get("thread_id") == sys.argv[5])]
        print(posts[:2] or "none")
        return 0 if posts else 1
    if what == "post":
        posts = [record for record in records(sys.argv[2]) if record.get("ev") == "post"]
        print(posts[:6])
        return 0 if posts else 1
    if what == "post-file":
        posts = [record for record in records(sys.argv[2]) if record.get("ev") == "post"]
        wanted = sys.argv[3]
        got = [post for post in posts if post.get("files") and post["files"][0][0] == wanted]
        print(got[:2] or posts[:2])
        return 0 if got else 1
    print(f"unknown check {what}")
    return 1


sys.exit(main())
PYEOF

# The world both sides act on: guild, channels, webhooks, messages, the seeded
# state files, the ipc requests, and the messages the gateway will dispatch.
python3 - "$WORLD" "$DPORT" "$UPLOAD" "$MARKER" "$PNG_B64" <<'PYEOF'
import json
import sys

world_path, port, upload, marker, png_b64 = sys.argv[1:6]
port = int(port)
stub = f"http://127.0.0.1:{port}"

marker_cmd = (
    "printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "
    '"$DISCORD_CHANNEL" "$DISCORD_MSG_ID" "$DISCORD_AUTHOR" "$DISCORD_REPLY_TO" '
    '"$DISCORD_MENTION" "$DISCORD_REPLY_TEXT" "$(cat)" >> ' + marker
)

routes = {
    "channels": {
        "100": {"bots": ["bots"], "kind": "bot", "name": "bot-manager"},
        "102": {"bots": ["bots", "taskie"], "kind": "group", "name": "taskie-bots"},
        "55": {"bots": ["helper"], "kind": "bot"},
    },
    "bots": {
        "bots": {"display_name": "bots", "project": "proj", "title": "desk",
                 "idle_seconds": 600},
        "taskie": {"display_name": "taskie", "project": "proj", "title": "taskie",
                   "idle_seconds": 600},
        "helper": {"display_name": "Helper", "project": "proj", "title": "helper",
                   "idle_seconds": 600},
    },
}
webhooks = {"channels": {
    "100": {"bots": "https://discord.com/api/webhooks/71/tok-71"},
    "102": {"bots": "https://discord.com/api/webhooks/73/tok-73",
            "taskie": "https://discord.com/api/webhooks/72/tok-72"},
}, "names": {}}
commands = {"channels": {"100": marker_cmd, "102": marker_cmd},
            "mentions": {"bots": marker_cmd, "taskie": marker_cmd}}

ops = [
    {"op": "provision.ensure_category", "name": "Bots"},
    {"op": "provision.ensure_category", "name": "Groups"},
    {"op": "provision.create_channel", "name": "Live Check!", "kind": "bot"},
    {"op": "provision.create_channel", "name": "Feed", "kind": "group"},
    {"op": "provision.ensure_webhook", "channel": "400", "name": "bots", "avatar_b64": None},
    {"op": "provision.webhook_avatar", "channel": "400", "name": "bots"},
    {"op": "provision.ensure_webhook", "channel": "400", "name": "bots", "avatar_b64": png_b64},
    {"op": "provision.webhook_avatar", "channel": "400", "name": "bots"},
    {"op": "provision.rename_webhook", "channel": "400", "old_name": "bots",
     "new_name": "superbot"},
    {"op": "provision.rename_channel", "channel": "400", "name": "Super Bot"},
    {"op": "provision.delete_webhook", "channel": "400", "name": "superbot"},
    {"op": "provision.delete_channel", "id": "401"},
    {"op": "provision.delete_channel", "id": "404"},
    {"op": "routes.channels"},
    {"op": "registry.register_channel", "channel": "100", "command": "echo chan"},
    {"op": "registry.register_mention", "name": "@helper", "command": "echo mention"},
    {"op": "registry.list"},
    {"op": "send", "text": "hello from the port", "files": [], "channel": "100"},
    {"op": "send", "text": "with a file", "files": [upload], "channel": "100"},
    {"op": "send", "text": "as taskie", "files": [], "channel": "102", "bot": "taskie"},
    {"op": "read", "limit": 10, "channel": "100"},
    {"op": "read", "limit": 1, "before": "6", "channel": "100"},
    {"op": "reply.context", "channel": "100", "reply_to": "5"},
    {"op": "reply.context", "channel": "100", "reply_to": "9"},
    {"op": "reply.context", "channel": "100", "reply_to": "1579808191552950314"},
    {"op": "read", "limit": 4, "channel": "100"},
    {"op": "send", "text": "   ", "files": []},
    {"op": "send", "text": "x" * 2001, "files": []},
    {"op": "send", "text": "hi", "files": [], "channel": "100", "reply_to": "5"},
    {"op": "send", "text": "hi", "files": [], "channel": "999"},
    {"op": "send", "text": "hi", "files": [], "channel": "100", "bot": "nope"},
    {"op": "send", "text": "hi", "files": [], "channel": "general"},
    {"op": "send", "text": "hi", "files": "nope"},
    {"op": "read", "limit": "soon", "channel": "100"},
    {"op": "read", "limit": 0, "channel": "100"},
    {"op": "read", "channel": "general"},
    {"op": "read", "limit": 10},
    {"op": "reply.context", "channel": "100", "reply_to": "soon"},
    {"op": "registry.register_mention", "name": "two words", "command": "echo m"},
    {"op": "registry.register_mention", "name": "   ", "command": "echo m"},
    {"op": "registry.register_channel", "channel": "abc", "command": "echo c"},
    {"op": "registry.register_channel", "channel": "100", "command": "  "},
    {"op": "registry.unregister_channel", "channel": "100"},
    {"op": "registry.unregister_mention", "name": "helper"},
    {"op": "registry.register_channel", "channel": "100", "command": marker_cmd},
    {"op": "registry.register_mention", "name": "helper", "command": marker_cmd},
    {"op": "provision.ensure_webhook", "channel": "100", "name": "x", "avatar_b64": "!!"},
    {"op": "provision.ensure_webhook", "channel": "100", "name": "x", "avatar_b64": 7},
    {"op": "provision.rename_webhook", "channel": "100", "old_name": " ", "new_name": "x"},
    {"op": "provision.create_channel", "name": "!!!", "kind": "bot"},
    {"op": "provision.create_channel", "name": "feed", "kind": "x"},
    {"op": "provision.delete_channel", "id": " "},
    {"op": "provision.ensure_category", "name": "  "},
    {"op": "watch"},
    [1, 2],
]

fanout = [
    # A user's message: the channel command runs, the mention inside the
    # fan-out is skipped because the channel already reached that bot.
    {"id": "30", "channel": "100", "content": "hello @helper there",
     "author_id": 111, "author_name": "duskyelf", "author_bot": False,
     "webhook_id": None, "reference": None, "reply_text": ""},
    # A webhook post that mentions one bot: only that mention runs.
    {"id": "31", "channel": "100", "content": "zzbodyzz @taskie go",
     "author_id": 222, "author_name": "bots", "author_bot": True,
     "webhook_id": "w1", "reference": None, "reply_text": ""},
    # A group post with no mention reaches nobody.
    {"id": "32", "channel": "102", "content": "just a status line",
     "author_id": 222, "author_name": "taskie", "author_bot": True,
     "webhook_id": "w2", "reference": None, "reply_text": ""},
    # A bot mentioning itself and a stranger: no run, both skips logged.
    {"id": "33", "channel": "100", "content": "@bots hi @ghost",
     "author_id": 222, "author_name": "bots", "author_bot": True,
     "webhook_id": "w1", "reference": None, "reply_text": ""},
    # Somebody who is not the user and not a bot never wakes anything.
    {"id": "34", "channel": "100", "content": "@taskie hello",
     "author_id": 999, "author_name": "stranger", "author_bot": False,
     "webhook_id": None, "reference": None, "reply_text": ""},
    # A user's group reply with no mention reaches nobody.
    {"id": "35", "channel": "102", "content": "sorry, wrong channel",
     "author_id": 111, "author_name": "duskyelf", "author_bot": False,
     "webhook_id": None, "reference": "99", "reply_text": "you replied in the group"},
    # An attachment-only message reports its attachments, nothing else.
    {"id": "36", "channel": "102", "content": "", "author_id": 111,
     "author_name": "duskyelf", "author_bot": False, "webhook_id": None,
     "reference": None, "reply_text": "", "attachment_names": ["note.txt"]},
    # A user's group post wakes only the bot it mentions.
    {"id": "37", "channel": "102", "content": "hi @taskie in the group",
     "author_id": 111, "author_name": "duskyelf", "author_bot": False,
     "webhook_id": None, "reference": None, "reply_text": ""},
    # A --notify-bot completion post: authored by the bot it mentions, in
    # the exact shape botNotifyCommand builds. This one must wake the bot
    # even though the mention is a self mention.
    {"id": "38", "channel": "100", "content": "@bots done voxtype remove uwuify mcp:launch:390caf30e4e5b08502a9b63fbe8b57eb553e463c451f7847172f8f25b57091d1 completed t3-thread://asus/launch:390caf30e4e5b08502a9b63fbe8b57eb553e463c451f7847172f8f25b57091d1 final snippet here",
     "author_id": 222, "author_name": "bots", "author_bot": True,
     "webhook_id": "w1", "reference": None, "reply_text": ""},
    # Near miss: a bot saying "done" about itself with no thread id and
    # no link is an ordinary self mention, not a completion post.
    {"id": "44", "channel": "100", "content": "@bots done just chatting",
     "author_id": 222, "author_name": "bots", "author_bot": True,
     "webhook_id": "w1", "reference": None, "reply_text": ""},
    # A stored registration shape: done and title with the short ref
    # instead of the mcp: id and the t3-thread link. This one must wake
    # the bot too, until registrations holding it have fired once.
    {"id": "45", "channel": "100", "content": "@bots done notify wake live probe homelab/3e101394 completed probe done",
     "author_id": 222, "author_name": "bots", "author_bot": True,
     "webhook_id": "w1", "reference": None, "reply_text": ""},
    # Near miss: a ref shaped token on a machine that does not exist is
    # not a completion post either.
    {"id": "46", "channel": "100", "content": "@bots done notify wake live probe foo/3e101394 completed probe done",
     "author_id": 222, "author_name": "bots", "author_bot": True,
     "webhook_id": "w1", "reference": None, "reply_text": ""},
    # The current --notify-bot shape: the bot name, then the short ref
    # straight away, then the status and the snippet.
    {"id": "47", "channel": "100", "content": "@bots homelab/3e101394 completed probe done",
     "author_id": 222, "author_name": "bots", "author_bot": True,
     "webhook_id": "w1", "reference": None, "reply_text": ""},
    # Near miss for the current shape: a ref shaped token as the second
    # token on a machine that does not exist is not a completion post.
    {"id": "48", "channel": "100", "content": "@bots foo/3e101394 completed probe done",
     "author_id": 222, "author_name": "bots", "author_bot": True,
     "webhook_id": "w1", "reference": None, "reply_text": ""},
]

world = {
    "user_id": "111",   # the human the watcher answers
    "bot_id": "900",    # this bot's own account, whose posts never fan out
    "guild": {"id": "9", "name": "Stub Guild"},
    # The real interval is 41.25 s. The port closes a socket when the ack
    # misses the next tick, so the stub moves it down to test time only as far
    # as the suite can wait: five seconds still fits two beats inside the run
    # and leaves the local ack 40 times the 120 ms that used to lose it.
    "heartbeat_ms": 5000,
    "channels": {
        "31": {"name": "Bots", "type": 4},
        "32": {"name": "Other", "type": 4},
        "100": {"name": "bot-manager", "type": 0},
        "102": {"name": "taskie-bots", "type": 0},
        "55": {"name": "helper", "type": 0},
    },
    "webhooks": {
        "100": [{"id": "71", "name": "bots", "token": "tok-71"}],
        "102": [{"id": "73", "name": "bots", "token": "tok-73"},
                {"id": "72", "name": "taskie", "token": "tok-72"}],
        "55": [{"id": "74", "name": "helper", "token": "tok-74"}],
    },
    "message_ids": ["800", "801", "802"],
    "app_commands": [{"id": "5000", "application_id": "900", "name": "context",
                     "description": "Show the bound bot's current context usage", "type": 1}],
    "messages": {
        "100": [
            {"id": "5", "content": "hello there", "timestamp": "2026-12-07T00:00:00+00:00",
             "author": {"username": "duskyelf"}, "reference": None,
             "referenced_message": None, "attachments": [], "guild_id": "9"},
            {"id": "1579808191552950314", "content": "snowflake target",
             "timestamp": "2026-12-07T00:03:00+00:00",
             "author": {"username": "duskyelf"}, "reference": None,
             "referenced_message": None, "attachments": [], "guild_id": "9"},
            {"id": "1579808191552950315", "content": "one past it",
             "timestamp": "2026-12-07T00:04:00+00:00",
             "author": {"username": "duskyelf"},
             "reference": {"message_id": "1579808191552950314"},
             "referenced_message": {"id": "1579808191552950314",
                                    "content": "snowflake target"},
             "attachments": [], "guild_id": "9"},
            {"id": "1579808191552950316", "content": "attached only",
             "timestamp": "2026-12-07T00:05:00+00:00",
             "author": {"username": "duskyelf"}, "reference": None,
             "referenced_message": {"id": "1579808191552950314",
                                    "content": "snowflake target"},
             "attachments": [], "guild_id": "9"},
            {"id": "6", "content": "second line\nwrapped",
             "timestamp": "2026-12-07T00:01:00+00:00",
             "author": {"username": "bots", "bot": True},
             "reference": {"message_id": "5"},
             "referenced_message": {"id": "5", "content": "hello there"},
             "attachments": [{"filename": "pic.png", "content_type": "image/png",
                              "url": f"{stub}/cdn/pic.png"}], "guild_id": "9"},
        ],
        # Channel 102 holds the quoted-fallback read cases. No other case
        # reads it, so the channel 100 goldens stay as they are.
        "102": [
            {"id": "41", "content": "> quoted ask without link\n> second quoted line\n\n@superbot the answer without link",
             "timestamp": "2026-12-07T00:02:00+00:00",
             "author": {"username": "bots", "bot": True}, "reference": None,
             "referenced_message": None, "attachments": [], "guild_id": "9"},
            {"id": "42", "content": "> quoted ask with link\n^ https://discord.com/channels/9/102/40\n\n@superbot the answer with link",
             "timestamp": "2026-12-07T00:03:00+00:00",
             "author": {"username": "bots", "bot": True}, "reference": None,
             "referenced_message": None, "attachments": [], "guild_id": "9"},
            {"id": "43", "content": "first line\n> quoted looking later\n\nstill the message",
             "timestamp": "2026-12-07T00:04:00+00:00",
             "author": {"username": "duskyelf"}, "reference": None,
             "referenced_message": None, "attachments": [], "guild_id": "9"},
            {"id": "44", "content": "> quote only, no blank or answer",
             "timestamp": "2026-12-07T00:05:00+00:00",
             "author": {"username": "duskyelf"}, "reference": None,
             "referenced_message": None, "attachments": [], "guild_id": "9"},
        ],
    },
    "files": {"pic.png": {"text": "img", "type": "image/png"}},
    "seed": {"routes": routes, "webhooks": webhooks, "commands": commands},
    "ops": ops,
    "fanout": fanout,
}
with open(world_path, "w", encoding="utf-8") as handle:
    json.dump(world, handle)
PYEOF

python3 - "$WORLD" "$DS/ops.json" <<'PYEOF'
import json
import sys

world = json.load(open(sys.argv[1], encoding="utf-8"))
json.dump(world["ops"], open(sys.argv[2], "w", encoding="utf-8"))
json.dump(world["fanout"], open(sys.argv[2] + ".fanout", "w", encoding="utf-8"))
PYEOF

dseed

# /context fixtures: a fake T3 store, a Pi session file and a models store,
# all under the run dir. The active provider thread for thread-context-1
# names the session file, whose last assistant message is the one counted.
python3 - "$DS/t3.sqlite" "$DS/session.jsonl" "$DS/models-store.json" <<'PYEOF'
import json
import sqlite3
import sys

db_path, session_path, models_path = sys.argv[1:4]
session_lines = [
    {"type": "session", "version": 3, "id": "ctx-session-1",
     "timestamp": "2026-12-07T00:00:00+00:00", "cwd": "/home/duskyelf/.pi/agent"},
    {"type": "message", "id": "m1", "timestamp": "2026-12-07T00:00:00+00:00",
     "message": {"role": "assistant", "provider": "opencode-go",
                 "model": "muse-ember-1.1-free",
                 "usage": {"input": 10, "output": 5, "totalTokens": 9000}}},
    {"type": "message", "id": "m2", "timestamp": "2026-12-07T00:01:00+00:00",
     "message": {"role": "assistant", "provider": "opencode-go",
                 "model": "muse-ember-1.1-free",
                 "usage": {"input": 100, "output": 20, "cacheRead": 40894,
                           "totalTokens": 41014}}},
]
with open(session_path, "w", encoding="utf-8") as handle:
    for line in session_lines:
        handle.write(json.dumps(line) + "\n")
provider_thread = "provider-thread:provider:pi:native-thread:ctx-1"
payload = {"id": provider_thread, "driver": "pi", "appThreadId": "thread-context-1",
           "nativeThreadRef": {"driver": "pi", "nativeId": session_path,
                               "strength": "strong"}}
db = sqlite3.connect(db_path)
db.execute("CREATE TABLE orchestration_v2_projection_threads "
           "(thread_id TEXT, active_provider_thread_id TEXT)")
db.execute("CREATE TABLE orchestration_v2_projection_provider_threads "
           "(provider_thread_id TEXT, payload_json TEXT)")
db.execute("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)",
           ("thread-context-1", provider_thread))
db.execute("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)",
           (provider_thread, json.dumps(payload)))
db.commit()
db.close()
models = {"opencode-go": {"models": [
    {"id": "muse-ember-1.1-free", "provider": "opencode-go",
     "contextWindow": 1048576}]}}
json.dump(models, open(models_path, "w", encoding="utf-8"))
PYEOF

node "$DSTUB" "$DPORT" "$WORLD" "$STUBLOG" >"$DS/stub.out" 2>&1 &
DPID=$!
sleep 0.6
if ! kill -0 "$DPID" 2>/dev/null; then
  dfail "discord stub start" "stub died: $(cat "$DS/stub.out")"
  dkill
  drestore
  return 1
fi

export DISCORD_STATE="$STATE"
export DISCORD_KEYS="$KEYS"
export DISCORD_GUILD_ID="9"
export CUSTOM_TOOLING_DISCORD=1
export CUSTOM_TOOLING_DISCORD_API="http://127.0.0.1:$DPORT/api/v10"
export CUSTOM_TOOLING_STATE_DIR="$DS/ct"
export CUSTOM_TOOLING_T3_STATE="$DS/t3.sqlite"
export CUSTOM_TOOLING_MODELS_STORE="$DS/models-store.json"

node "$AGENT/custom-tooling/src/service.ts" >"$DS/svc.log" 2>&1 &
DSVC=$!
wait_for_discord() {
  for _ in $(seq 1 100); do [ -S "$STATE/ipc.sock" ] && return 0; sleep 0.1; done
  return 1
}
wait_for_discord || {
  dfail "discord service start" "no socket: $(cat "$DS/svc.log")"
  dkill
  drestore
  return 1
}
for _ in $(seq 1 100); do grep -q '"identify"' "$STUBLOG" 2>/dev/null && break; sleep 0.1; done
sleep 0.4

dcli() { "$AGENT/custom-tooling/bin/custom-tooling" discord "$@"; }

# --- the gateway: identify, heartbeat, ready --------------------------------
dcheck "gateway identify asks for guilds, messages and content" "intents" "$CHECK" identify-intents "$STUBLOG"
dcheck "gateway identify carries the token from the keys file" "token" "$CHECK" identify-token "$STUBLOG" stub-token-discord-suite
grep -q "discord: service: listens to guilds" "$DS/svc.log" &&
  dok "gateway ready is logged" || dfail "gateway ready" "$(head -5 "$DS/svc.log")"
# Two beats at the stub's five-second interval. The check below asks for both,
# and the first lands well before this loop gives up.
for _ in $(seq 1 150); do
  [ "$(grep -c '"ev": "heartbeat"' "$STUBLOG" 2>/dev/null)" -ge 2 ] && break
  sleep 0.1
done
dcheck "gateway heartbeat beats on the hello interval with the last seq" "beats" "$CHECK" heartbeats "$STUBLOG"

# --- the fan-out: exactly the mentioned bot, nothing else -------------------
  : >"$MARKER"
  python3 - "$DS/ops.json.fanout" >"$DS/fanout-msgs.jsonl" <<'PYEOF'
import json
import sys

for item in json.load(open(sys.argv[1], encoding="utf-8")):
    message = {
        "id": item["id"],
        "channel_id": item["channel"],
        "content": item.get("content") or "",
        "author": {"id": item.get("author_id"), "username": item.get("author_name"),
                   "bot": bool(item.get("author_bot"))},
        "webhook_id": item.get("webhook_id"),
        "attachments": [{"filename": name, "content_type": "text/plain"}
                        for name in item.get("attachment_names") or []],
        "timestamp": "2026-12-07T00:00:00+00:00",
    }
    if item.get("reference"):
        # The real wire name. discord.py calls this field `reference` on the
        # object it builds from it, which is how the wrong name got in.
        message["message_reference"] = {"message_id": item["reference"],
                                         "channel_id": item["channel"], "guild_id": "9"}
    if item.get("reply_text"):
        message["referenced_message"] = {"id": item["reference"],
                                         "content": item["reply_text"]}
    print(json.dumps({"t": "MESSAGE_CREATE", "d": message}))
PYEOF
  while IFS= read -r message; do
    BEFORE=$(wc -l <"$MARKER")
    python3 "$DS/post.py" "$DPORT" /stub/dispatch "$message"
    for _ in $(seq 1 60); do
      [ "$(wc -l <"$MARKER")" -gt "$BEFORE" ] && break
      sleep 0.1
    done
  done <"$DS/fanout-msgs.jsonl"
  sleep 0.5
  dcheck "fan-out runs the expected commands with the same env and stdin" "runs" \
    "$CHECK" fanout-runs "$MARKER"
  grep -E '^discord: service: message ' "$DS/svc.log" >"$DS/fanout-ts.log"
  dcheck "fan-out logs one expected line per message" "log" \
    "$CHECK" fanout-log "$DS/fanout-ts.log"
  ! grep -q "zzbodyzz" "$DS/svc.log" &&
    dok "fan-out log keeps the message body out" ||
    dfail "fan-out log body" "the message text reached the log"
  ! grep -q "	32	" "$MARKER" &&
    dok "a group post with no mention reaches nobody" ||
    dfail "group post silence" "message 32 ran a command"
  grep -q "msg=32 ran=none" "$DS/svc.log" &&
    dok "the silent group post is logged as ran=none" ||
    dfail "group post log" "$(grep 'msg=32' "$DS/svc.log" | head -2)"
  grep -q "msg=31 ran=mention:taskie" "$DS/svc.log" &&
    dok "a webhook mention wakes exactly the one bot named" ||
    dfail "mention fan-out" "$(grep 'msg=31' "$DS/svc.log" | head -2)"

# --- resume: a dropped socket comes back with the session and the sequence ---
# Count the resumes first. A socket that reconnected earlier in the run leaves
# a resume record of its own, so grepping for any record waits for nothing and
# the dispatch below lands on a socket that is not open yet.
RESUMES=$(grep -c '"ev": "resume"' "$STUBLOG" 2>/dev/null || true)
python3 "$DS/post.py" "$DPORT" /stub/drop '{}'
for _ in $(seq 1 120); do
  [ "$(grep -c '"ev": "resume"' "$STUBLOG" 2>/dev/null || true)" -gt "$RESUMES" ] && break
  sleep 0.1
done
dcheck "gateway resumes with the session id and the last seq" "resume" "$CHECK" resume "$STUBLOG"

BEFORE=$(wc -l <"$MARKER")
python3 "$DS/post.py" "$DPORT" /stub/dispatch \
  '{"t": "MESSAGE_CREATE", "d": {"id": "37", "channel_id": "100", "content": "@taskie still here", "author": {"id": "222", "username": "bots", "bot": true}, "webhook_id": "w1", "attachments": [], "timestamp": "2026-12-07T00:02:00+00:00"}}'
for _ in $(seq 1 100); do
  [ "$(wc -l <"$MARKER")" -gt "$BEFORE" ] && break
  sleep 0.1
done
if [ "$(wc -l <"$MARKER")" -gt "$BEFORE" ] && grep -q "^100	37	" "$MARKER"; then
  dok "a dispatch after the resume reaches the fan-out once"
else
  dfail "dispatch after resume" "marker=$(head -8 "$MARKER")"
fi

# --- the ipc ops against the python spec ------------------------------------
# The bot's own posts are not dispatches: the python client dropped them above
# the watcher (test-discord-service.py, "own message never dispatches").
BEFORE=$(wc -l <"$MARKER")
LOGGED=$(grep -c '^discord: service: message ' "$DS/svc.log")
python3 "$DS/post.py" "$DPORT" /stub/dispatch \
  '{"t": "MESSAGE_CREATE", "d": {"id": "40", "channel_id": "100", "content": "@taskie own post", "author": {"id": "900", "username": "superbot", "bot": true}, "attachments": [], "timestamp": "2026-12-07T00:07:00+00:00"}}'
sleep 0.8
if [ "$(wc -l <"$MARKER")" -eq "$BEFORE" ] && [ "$(grep -c '^discord: service: message ' "$DS/svc.log")" -eq "$LOGGED" ]; then
  dok "the bot's own post never reaches the fan-out"
else
  dfail "own post" "marker=$(tail -2 "$MARKER")"
fi

# The gateway does not always attach the message a reply answers. The
# service must fetch it for the command's environment. The payload
# is the real wire shape, message_reference with no referenced_message.
BEFORE=$(wc -l <"$MARKER")
python3 "$DS/post.py" "$DPORT" /stub/dispatch \
  '{"t": "MESSAGE_CREATE", "d": {"id": "39", "channel_id": "100", "content": "fetched reply", "author": {"id": "111", "username": "duskyelf", "bot": false}, "message_reference": {"message_id": "5", "channel_id": "100", "guild_id": "9"}, "attachments": [], "timestamp": "2026-12-07T00:06:00+00:00"}}'
for _ in $(seq 1 100); do
  [ "$(wc -l <"$MARKER")" -gt "$BEFORE" ] && break
  sleep 0.1
done
if awk -F'\t' '$1 == "100" && $2 == "39" && $4 == "5" && $6 == "hello there"' "$MARKER" | grep -q .; then
  dok "a reply the gateway did not attach is fetched for its text"
else
  dfail "fetched reply text" "$(tail -3 "$MARKER")"
fi

# The same wire payload with referenced_message attached: the id comes from
# message_reference and the quoted text from the attached message, and both
# reach the channel command as DISCORD_REPLY_TO and DISCORD_REPLY_TEXT. The
# bots suite proves those two env values become the `(reply to "...")`
# forward line.
BEFORE=$(wc -l <"$MARKER")
python3 "$DS/post.py" "$DPORT" /stub/dispatch \
  '{"t": "MESSAGE_CREATE", "d": {"id": "41", "channel_id": "100", "content": "wire reply", "author": {"id": "111", "username": "duskyelf", "bot": false}, "message_reference": {"message_id": "5", "channel_id": "100", "guild_id": "9"}, "referenced_message": {"id": "5", "content": "hello there"}, "attachments": [], "timestamp": "2026-12-07T00:08:00+00:00"}}'
for _ in $(seq 1 100); do
  [ "$(wc -l <"$MARKER")" -gt "$BEFORE" ] && break
  sleep 0.1
done
if awk -F'\t' '$1 == "100" && $2 == "41" && $4 == "5" && $6 == "hello there" && $7 == "wire reply"' "$MARKER" | grep -q .; then
  dok "a wire reply carries reply id and text to the channel command"
else
  dfail "wire reply env" "$(tail -3 "$MARKER")"
fi

# A reply whose text cannot be read still names the id it answers, with no
# text. That is the env pair the bots side renders as (reply text unreadable)
# rather than silence.
BEFORE=$(wc -l <"$MARKER")
python3 "$DS/post.py" "$DPORT" /stub/dispatch \
  '{"t": "MESSAGE_CREATE", "d": {"id": "42", "channel_id": "100", "content": "unreadable reply", "author": {"id": "111", "username": "duskyelf", "bot": false}, "message_reference": {"message_id": "987654", "channel_id": "100", "guild_id": "9"}, "attachments": [], "timestamp": "2026-12-07T00:09:00+00:00"}}'
for _ in $(seq 1 100); do
  [ "$(wc -l <"$MARKER")" -gt "$BEFORE" ] && break
  sleep 0.1
done
if awk -F'\t' '$1 == "100" && $2 == "42" && $4 == "987654" && $6 == "" && $7 == "unreadable reply"' "$MARKER" | grep -q .; then
  dok "an unreadable wire reply keeps its id and carries no text"
else
  dfail "unreadable wire reply env" "$(tail -3 "$MARKER")"
fi

# --- /context: startup deletion, text answers in channel, and no wake ------
python3 - "$STATE/routes.json" <<'PYEOF'
import json
import sys

path = sys.argv[1]
routes_data = json.load(open(path, encoding="utf-8"))
routes_data["bots"]["bots"]["thread_id"] = "thread-context-1"
json.dump(routes_data, open(path, "w", encoding="utf-8"))
PYEOF
CTX_MARKER_BEFORE=$(wc -l <"$MARKER")
for _ in $(seq 1 120); do
  grep -q '"ev": "delete_app_command"' "$STUBLOG" 2>/dev/null && break
  sleep 0.1
done
sleep 0.3
if [ "$(grep -c '"ev": "delete_app_command"' "$STUBLOG")" -eq 1 ] &&
  [ "$(grep -c 'create_app_command' "$STUBLOG")" -eq 0 ] &&
  [ "$(grep -c 'update_app_command' "$STUBLOG")" -eq 0 ] &&
  grep -q "deleted the /context command" "$DS/svc.log" &&
  ! grep -q "/context deletion failed" "$DS/svc.log"; then
  dok "startup deletes the global /context command and creates none"
else
  dfail "context startup deletion" "deletes=$(grep -c 'delete_app_command' "$STUBLOG" 2>/dev/null) creates=$(grep -c 'create_app_command' "$STUBLOG" 2>/dev/null) svc=$(grep '/context' "$DS/svc.log" 2>/dev/null | head -3)"
fi
ctx_user() {
  python3 "$DS/post.py" "$DPORT" /stub/dispatch "{\"t\": \"MESSAGE_CREATE\", \"d\": {\"id\": \"$1\", \"channel_id\": \"$2\", \"content\": \"/context\", \"author\": {\"id\": \"111\", \"username\": \"duskyelf\", \"bot\": false}, \"attachments\": [], \"timestamp\": \"2026-12-07T00:00:00+00:00\"}}"
}
ctx_wait_post() {
  for _ in $(seq 1 120); do
    python3 "$CHECK" post-content "$STUBLOG" "$1" "$2" "$3" >/dev/null 2>&1 && return 0
    sleep 0.1
  done
  return 1
}
ctx_wait_log() {
  for _ in $(seq 1 120); do grep -qF "$1" "$DS/svc.log" 2>/dev/null && return 0; sleep 0.1; done
  return 1
}
CTX_BOUND="bots: 41,014 tokens, 3.9% of 1,048,576 (muse-ember-1.1-free)"
ctx_user 601 100
ctx_wait_post 100 "$CTX_BOUND" "" && ctx_wait_log "msg=601 ran=context" &&
  dok "a text /context posts the bound bot answer in its channel" ||
  dfail "/context bound bot answer" "svc=$(grep 'msg=601' "$DS/svc.log" 2>/dev/null | tail -1) posts=$(grep -cF "$CTX_BOUND" "$STUBLOG" 2>/dev/null)"
ctx_user 602 999
ctx_wait_post 999 "No bot is bound to this channel." "" &&
  dok "a text /context with no bot bound posts that answer in its channel" ||
  dfail "/context unbound answer" "svc=$(grep 'msg=602' "$DS/svc.log" 2>/dev/null | tail -1)"
ctx_user 603 55
ctx_wait_post 55 "Cannot find context usage for helper." "" &&
  dok "a text /context with no usage posts that answer in its channel" ||
  dfail "/context no usage answer" "svc=$(grep 'msg=603' "$DS/svc.log" 2>/dev/null | tail -1)"
ctx_user 604 102
ctx_wait_post 102 "No single bot is bound to this channel." "" &&
  dok "a text /context in a group channel posts the no single bot answer" ||
  dfail "/context group answer" "svc=$(grep 'msg=604' "$DS/svc.log" 2>/dev/null | tail -1)"
CTX_POSTS_BEFORE=$(grep -cF "$CTX_BOUND" "$STUBLOG")
python3 "$DS/post.py" "$DPORT" /stub/dispatch '{"t": "MESSAGE_CREATE", "d": {"id": "605", "channel_id": "100", "content": "/context", "author": {"id": "222", "username": "bots", "bot": true}, "webhook_id": "w1", "attachments": [], "timestamp": "2026-12-07T00:00:00+00:00"}}'
ctx_wait_log "msg=605" && sleep 0.5
if [ "$(grep -cF "$CTX_BOUND" "$STUBLOG")" -eq "$CTX_POSTS_BEFORE" ]; then
  dok "a bot post starting with /context posts no context answer"
else
  dfail "bot /context" "the bound answer posted again for msg=605"
fi
if [ "$(wc -l <"$MARKER")" -eq "$CTX_MARKER_BEFORE" ]; then
  dok "a text /context runs no registry command and wakes no bot"
else
  dfail "/context wake" "marker grew from $CTX_MARKER_BEFORE to $(wc -l <"$MARKER")"
fi
# The context posts spent message ids from the stub pool. The frozen ipc
# answers below pin the first three ids, so hand the pool back.
python3 "$DS/post.py" "$DPORT" /stub/world '{"message_ids": ["800", "801", "802"]}'

dseed
node "$IPCC" "$STATE/ipc.sock" "$DS/ops.json" >"$DS/ops-ts.json" 2>"$DS/ops-ts.err"
if [ ! -s "$DS/ops-ts.json" ]; then
  dfail "discord ipc ops" "$(tail -4 "$DS/ops-ts.err")"
else
  dcheck "every ipc op answers the frozen answers" "answers" \
    "$CHECK" ops "$DS/ops-ts.json" "$DS"
  dcheck "webhooks.json, replies.json and commands.json match the frozen files" "files" \
    "$CHECK" files "$STATE" "$DS"
fi

# --- every discord verb through the client, against the frozen answers --------
dslug() { printf '%s' "$1" | tr -cs 'A-Za-z0-9' '-' | sed 's/^-*//;s/-*$//'; }
dcli_check() {
  local name="$1"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi

  shift
  local ts_out ts_err ts_code
  ts_out=$(dcli "$@" 2>"$DS/ts-err")
  ts_code=$?
  ts_err=$(cat "$DS/ts-err")
  printf '%s' "$ts_out" | sed -e "s|$DS|__DS__|g" >"$DS/g.out"
  printf '%s' "$ts_err" | sed -e "s|$DS|__DS__|g" >"$DS/g.err"
  local mode=check
  [ -n "${CT_RECORD_GOLDEN:-}" ] && mode=record
  if node "$CT_GOLDEN_PY" "$mode" "$DISCORD_CLI_GOLDEN" "discord-$(dslug "$name")" "$ts_code" "$DS/g.out" "$DS/g.err" >"$DS/g.log" 2>&1; then
    dok "$name"
  else
    dfail "$name" "code=$ts_code out=[$ts_out] err=[$ts_err] $(head -2 "$DS/g.log" | tr '\n' ' ')"
  fi
}

# Help and formatter refusals sampled once: one help, two refusals. The
# cases after this block pin parsing and validation behaviour, kept.
dcli_check "discord --help" --help
dcli_check "discord bad verb" frobnicate
dcli_check "discord send unknown flag" send --bogus hi
dcli_check "discord send repeated channel takes the last" send hi --channel 100 --channel 999
dcli_check "discord read repeated limit takes the last" read --channel 100 --limit 2 --limit 1
dcli_check "discord send takes a text that looks like a flag" send -- hello --channel 100
dcli_check "discord send empty reply id posts" send "empty reply id" --channel 100 --as bots --reply-to ""
dcli_check "discord read inline zero limit" read --channel 100 --limit=0
dcli_check "discord send a directory as a file" send hi --channel 100 --file "$DS"
dcli_check "discord send emoji past the limit" send "$(python3 -c 'print("🌙"*1001)')" --channel 100
dcli_check "discord send over long" send "$(python3 -c 'print("x"*2001)')" --channel 100
dcli_check "discord send blank" send "" --channel 100
dcli_check "discord send reply refused" send hi --channel 100 --reply-to 5
dcli_check "discord send missing file" send hi --channel 100 --file "$DS/absent.txt"
dcli_check "discord read missing channel" read
dcli_check "discord read bad limit" read --limit 0
dcli_check "discord register-channel missing command" register-channel 100
dcli_check "discord register-mention multi word" register-mention "two words" "echo m"
dcli_check "discord registrations" registrations
dcli_check "discord send happy" send "port check message" --channel 100 --as bots
dcli_check "discord send file" send --channel 100 --as bots --file "$UPLOAD" "with a file"
dcli_check "discord read happy" read --channel 100
dcli_check "discord read quoted fallback no link" read --channel 102 --limit 1 --before 42
dcli_check "discord read quoted fallback with link" read --channel 102 --limit 2 --before 43
dcli_check "discord read quoted fallback all" read --channel 102
dcli_check "discord read before" read --channel 100 --limit 1 --before 6
dcli_check "discord read unknown channel" read --channel 999
dcli_check "discord register-channel happy" register-channel 55 "echo registered"
dcli_check "discord unregister-channel happy" unregister-channel 55
dcli_check "discord register-mention happy" register-mention @helper "echo mention"
dcli_check "discord unregister-mention happy" unregister-mention helper

dcli send "ordering check" --channel 100 --as bots >/dev/null 2>&1
ORDER=$(dcli registrations)
printf '%s\n' "$ORDER" | head -1 | grep -q '^channel ' &&
  dok "registrations lists channels first" || dfail "registrations order" "$ORDER"
dcheck "the service really posted the messages" "posts" "$CHECK" post "$STUBLOG"
grep -q '"content": "port check message"' "$STUBLOG" &&
  dok "the send really posted its text" ||
  dfail "send content" "the stub never saw the message text"
dcheck "the file upload reached the webhook with its name" "upload" \
  "$CHECK" post-file "$STUBLOG" "upload.txt"

# --- bot-cli keeps working through the client against this socket --------------------
BOTLIST=$("$AGENT/custom-tooling/bin/custom-tooling" bot-cli bots list-channels 2>"$DS/bot-err")
BOTCODE=$?
if [ $BOTCODE -eq 0 ] && printf '%s\n' "$BOTLIST" | grep -q '#bot-manager'; then
  dok "bot-cli lists channels through the service"
else
  dfail "bot-cli list" "code=$BOTCODE out=$BOTLIST err=$(cat "$DS/bot-err")"
fi
BOTSEND=$("$AGENT/custom-tooling/bin/custom-tooling" bot-cli bots bot-manager send "through the service socket" 2>"$DS/bot-err")
BOTCODE=$?
if [ $BOTCODE -eq 0 ] && printf '%s' "$BOTSEND" | grep -Eq '^[0-9]+$'; then
  dok "bot-cli sends through the service"
else
  dfail "bot-cli send" "code=$BOTCODE out=$BOTSEND err=$(cat "$DS/bot-err")"
fi
BOTREAD=$("$AGENT/custom-tooling/bin/custom-tooling" bot-cli bots bot-manager read 2>"$DS/bot-err")
BOTCODE=$?
if [ $BOTCODE -eq 0 ] && printf '%s' "$BOTREAD" | grep -q 'hello there'; then
  dok "bot-cli reads through the service"
else
  dfail "bot-cli read" "code=$BOTCODE out=$BOTREAD err=$(cat "$DS/bot-err")"
fi
# Plain bot-cli read through the real backend: the quoted fallback blocks
# on channel 102 drop before flattening, so only the answers show. The
# non-matching message and the quote-only message stay intact.
BOTREAD2=$("$AGENT/custom-tooling/bin/custom-tooling" bot-cli bots taskie-bots read 2>"$DS/bot-err")
BOTCODE=$?
if [ $BOTCODE -eq 0 ] &&
  printf '%s' "$BOTREAD2" | grep -q '@superbot the answer without link' &&
  printf '%s' "$BOTREAD2" | grep -q '@superbot the answer with link' &&
  printf '%s' "$BOTREAD2" | grep -q 'first line > quoted looking later still the message' &&
  printf '%s' "$BOTREAD2" | grep -q '> quote only, no blank or answer' &&
  ! printf '%s' "$BOTREAD2" | grep -q 'quoted ask'; then
  dok "bot-cli plain read drops quoted fallback through the service"
else
  dfail "bot-cli plain quoted fallback read" "code=$BOTCODE out=$BOTREAD2 err=$(cat "$DS/bot-err")"
fi

# A reply-to that names a message of another channel is refused: id 41 sits
# in channel 102, and channel 100 answers the reply context with empty text
# and a dead jump link. bot-cli must say so and post nothing.
FOREIGN_POSTS=$(grep -c '"ev": "post"' "$STUBLOG" || true)
BOTFOREIGN=$("$AGENT/custom-tooling/bin/custom-tooling" bot-cli bots bot-manager send \
  "foreign reply target" --reply-to 41 2>"$DS/bot-err")
BOTCODE=$?
FOREIGN_AFTER=$(grep -c '"ev": "post"' "$STUBLOG" || true)
if [ $BOTCODE -ne 0 ] &&
  grep -q 'reply_to 41 is not a message in this channel' "$DS/bot-err" &&
  [ -z "$BOTFOREIGN" ] && [ "$FOREIGN_POSTS" = "$FOREIGN_AFTER" ]; then
  dok "bot-cli refuses a reply-to from another channel and posts nothing"
else
  dfail "bot-cli foreign reply-to" \
    "code=$BOTCODE out=$BOTFOREIGN err=$(cat "$DS/bot-err") posts=$FOREIGN_POSTS then $FOREIGN_AFTER"
fi

# A reply-to that does resolve quotes as before: the target text, then its
# jump link, then the answer.
BOTQUOTE=$("$AGENT/custom-tooling/bin/custom-tooling" bot-cli bots bot-manager send \
  "quoted reply answer" --reply-to 5 2>"$DS/bot-err")
BOTCODE=$?
if [ $BOTCODE -eq 0 ] &&
  printf '%s' "$BOTQUOTE" | grep -Eq '^[0-9]+$' &&
  grep -q '"content": "> hello there\\n^ https://discord.com/channels/9/100/5\\n\\nquoted reply answer"' "$STUBLOG"; then
  dok "bot-cli quotes a reply-to inside the channel, link included"
else
  dfail "bot-cli reply quote" "code=$BOTCODE out=$BOTQUOTE err=$(cat "$DS/bot-err")"
fi

# --- inbound webhook endpoints: create, intercept, dedupe, burst, scan ----
# A threads stub stands in for the bot threads. The service restarts on the
# same discord state with the stub endpoint and short wake windows
# (coalesce 1500 ms, at most 3 wakes a minute), so the cases below pin
# those limits without waiting out the production defaults.
WPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
WMODE="$DS/wmode"
printf 'happy\n' >"$WMODE"
WLOG="$DS/threads.jsonl"
: >"$WLOG"
node "$AGENT/custom-tooling/test/stubs/threads-server.ts" "$WPORT" "$WMODE" "$WLOG" >"$DS/wstub.out" 2>&1 &
WPID=$!
sleep 0.6
kill -0 "$WPID" 2>/dev/null && dok "webhook threads stub starts" || dfail "webhook threads stub" "$(head -3 "$DS/wstub.out")"
WHOME="$DS/whome"
mkdir -p "$WHOME/.pi/user/t3mcp" "$WHOME/.pi/user/threads"
printf '{"url": "http://127.0.0.1:%s", "token": "stub-wake"}' "$WPORT" >"$WHOME/.pi/user/t3mcp/config.json"
# Bot wakes reconfigure the thread to the bot role's current model, so the
# fake home carries the same models fixture the bots suite uses.
printf 'BOT=pi/opencode-go/bot-offpeak\nBOT_PEAK=pi/opencode-go/bot-peak\nFAST_WORKER=pi/opencode-go/fast-worker\nDEEP_WORKER=pi/opencode-go/deep-worker\nREVIEWER=pi/opencode-go/reviewer-offpeak\nREVIEWER_PEAK=pi/opencode-go/reviewer-peak\nVISUAL=pi/opencode-go/visual-always\n' >"$WHOME/.pi/user/threads/models.env"
python3 - "$STATE/routes.json" <<'PYEOF'
import json
import sys

path = sys.argv[1]
routes_data = json.load(open(path, encoding="utf-8"))
routes_data["bots"]["bots"]["thread_id"] = "mcp:thread:home:BOT00001"
json.dump(routes_data, open(path, "w", encoding="utf-8"))
PYEOF

cat >"$DS/wgold.py" <<'PYEOF'
import json
import sys

mode = sys.argv[1]
if mode == "answers":
    actual = json.load(open(sys.argv[2], encoding="utf-8"))["answers"]
    want = json.load(open(sys.argv[3], encoding="utf-8"))[sys.argv[4]]
    print(f"got={actual!r} want={want!r}")
    sys.exit(0 if actual == want else 1)
if mode == "scananswer":
    actual = json.load(open(sys.argv[2], encoding="utf-8"))["answers"][0]
    want = json.load(open(sys.argv[3], encoding="utf-8"))["scanCreateAnswer"]
    print(f"got={actual!r} want={want!r}")
    sys.exit(0 if actual == want else 1)
if mode == "registry":
    data = json.load(open(sys.argv[2], encoding="utf-8"))
    entry = data.get(sys.argv[3]) or {}
    checks = [
        entry.get("bot") == "bots",
        entry.get("url", "").endswith("/tok-" + sys.argv[3]),
        entry.get("channel_id", "").isdigit(),
        entry.get("wake_file") == f"notes/personal/schedules/bots/{entry.get('name')}.md",
        bool(entry.get("created_at")),
    ]
    if len(sys.argv) > 4:
        checks.append(entry.get("last_cursor") == sys.argv[4])
        checks.append(sys.argv[5] in (entry.get("recent_ids") or []))
    print(entry)
    sys.exit(0 if all(checks) else 1)
if mode == "absent":
    data = json.load(open(sys.argv[2], encoding="utf-8"))
    print(sorted(data))
    sys.exit(0 if sys.argv[3] not in data else 1)
print(f"unknown wgold mode {mode}")
sys.exit(1)
PYEOF
WGOLDEN="$AGENT/custom-tooling/test/goldens/webhook.json"
w_wakes() { grep -c '"tool": "t3_thread_send"' "$WLOG" 2>/dev/null || true; }
w_wait() {
  local pattern="$1" file="$2"
  for _ in $(seq 1 120); do grep -qF "$pattern" "$file" 2>/dev/null && return 0; sleep 0.1; done
  return 1
}
w_restart() {
  kill "$DSVC" 2>/dev/null
  for _ in $(seq 1 50); do flock -n "$STATE/watch.lock" true 2>/dev/null && break; sleep 0.1; done
  DSVC=""
  HOME="$WHOME" WEBHOOK_SECRETS_DIR="$DS/webhook-secrets" T3_MCP_URL="http://127.0.0.1:$WPORT" T3_MCP_BEARER_TOKEN="stub-wake" DISCORD_WEBHOOK_COALESCE_MS=1500 DISCORD_WEBHOOK_RATE_PER_MINUTE=3 node "$AGENT/custom-tooling/src/service.ts" >"$DS/svc-webhook.log" 2>&1 &
  DSVC=$!
  for _ in $(seq 1 120); do grep -q "listens to guilds" "$DS/svc-webhook.log" 2>/dev/null && break; sleep 0.1; done
  sleep 0.3
}
w_restart
grep -q "listens to guilds" "$DS/svc-webhook.log" && dok "webhook service restarts with the threads stub" || dfail "webhook service restart" "$(head -5 "$DS/svc-webhook.log")"
sleep 1
if [ "$(grep -c 'delete_app_command' "$STUBLOG")" -eq 1 ] &&
  [ "$(grep -c 'create_app_command' "$STUBLOG")" -eq 0 ] &&
  ! grep -q "deleted the /context command" "$DS/svc-webhook.log" &&
  ! grep -q "/context deletion failed" "$DS/svc-webhook.log"; then
  dok "a restart with no global /context command deletes nothing and logs no error"
else
  dfail "context restart no-op" "deletes=$(grep -c 'delete_app_command' "$STUBLOG") creates=$(grep -c 'create_app_command' "$STUBLOG") svc=$(grep '/context' "$DS/svc-webhook.log" 2>/dev/null | head -3)"
fi

OUTBOUND_BEFORE=$(sha256sum "$STATE/webhooks.json" | cut -d' ' -f1)
cat >"$DS/wcreate.json" <<'JSONEOF'
[{"op": "provision.create_inbound_webhook", "name": "evt-test", "bot": "bots"}, {"op": "provision.create_inbound_webhook", "name": "evt-test", "bot": "bots"}]
JSONEOF
node "$IPCC" "$STATE/ipc.sock" "$DS/wcreate.json" >"$DS/wcreate.out" 2>"$DS/wcreate.err"
dcheck "webhook endpoint create answers pin the golden" "create golden" "$DS/wgold.py" answers "$DS/wcreate.out" "$WGOLDEN" createAnswers
dcheck "inbound registry holds the endpoint beside webhooks.json" "registry" "$DS/wgold.py" registry "$STATE/inbound-webhooks.json" 701
[ "$(stat -c %a "$STATE/inbound-webhooks.json")" = "600" ] && dok "inbound registry is 0600" || dfail "inbound registry mode" "got $(stat -c %a "$STATE/inbound-webhooks.json" 2>/dev/null)"
[ "$(cat "$DS/webhook-secrets/bots-evt-test.url" 2>/dev/null)" = "https://discord.com/api/webhooks/701/tok-701" ] && dok "inbound secret file holds the endpoint url" || dfail "inbound secret file" "missing or wrong at $DS/webhook-secrets/bots-evt-test.url"
[ "$(stat -c %a "$DS/webhook-secrets/bots-evt-test.url" 2>/dev/null)" = "600" ] && dok "inbound secret file is 0600" || dfail "inbound secret mode" "got $(stat -c %a "$DS/webhook-secrets/bots-evt-test.url" 2>/dev/null)"
! grep -q "tok-701\|discord.com/api/webhooks" "$DS/wcreate.out" && dok "create answer carries no url" || dfail "create answer url" "url in create answer"
[ "$(sha256sum "$STATE/webhooks.json" | cut -d' ' -f1)" = "$OUTBOUND_BEFORE" ] && dok "inbound create leaves the outbound webhooks file alone" || dfail "outbound webhooks untouched" "webhooks.json changed on inbound create"
grep -q '"ev": "create_channel", "id": "402", "name": "evt-test"' "$STUBLOG" && grep -q '"ev": "create_webhook", "id": "701", "channel": "402", "name": "evt-test"' "$STUBLOG" && dok "endpoint create makes the channel and webhook in the stub" || dfail "endpoint create stub" "$(grep -E 'create_channel|create_webhook' "$STUBLOG" | tail -3)"

: >"$MARKER"
W_BEFORE=$(w_wakes)
python3 "$DS/post.py" "$DPORT" /stub/dispatch '{"t": "MESSAGE_CREATE", "d": {"id": "301", "channel_id": "402", "content": "event_id: evt-1 deploy failed @taskie\nsecond line", "author": {"id": "222", "username": "evt-test", "bot": true}, "webhook_id": "701", "attachments": [], "timestamp": "2026-12-07T00:00:00+00:00"}}'
w_wait '"tool": "t3_thread_send"' "$WLOG" && [ "$(w_wakes)" -gt "$W_BEFORE" ] && dok "an inbound event wakes the bound bot thread" || dfail "inbound wake" "wakes=$(w_wakes) before=$W_BEFORE log=$(tail -2 "$WLOG")"
FIRST_WAKE=$(python3 -c "import json,sys; lines=[json.loads(l) for l in open(sys.argv[1]) if 't3_thread_send' in l]; print(lines[-1]['arguments']['message'] if lines else '')" "$WLOG")
WANT_WAKE=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['firstWake'])" "$WGOLDEN")
[ "$FIRST_WAKE" = "$WANT_WAKE" ] && dok "the wake is the frozen pointer text" || dfail "wake text" "got=[$FIRST_WAKE] want=[$WANT_WAKE]"
python3 - "$WLOG" <<'PYEOF' && dok "the wake reconfigures the thread before sending" || dfail "wake reconfigure" "no t3_thread_configure before the first t3_thread_send"
import json
import sys

calls = [json.loads(line).get("tool") for line in open(sys.argv[1]) if line.strip()]
sys.exit(0 if "t3_thread_configure" in calls and calls.index("t3_thread_configure") < calls.index("t3_thread_send") else 1)
PYEOF
[ "$(python3 -c "import json,sys; lines=[json.loads(l) for l in open(sys.argv[1]) if 't3_thread_send' in l]; print(lines[-1]['arguments'].get('freshContext', False))" "$WLOG")" = "True" ] && dok "the wake to a long idle thread sends fresh context" || dfail "wake fresh context" "freshContext missing from the thread send"
[ ! -s "$MARKER" ] && dok "payload mentions fire no registry commands" || dfail "payload mentions" "marker=$(cat "$MARKER")"

python3 "$DS/post.py" "$DPORT" /stub/dispatch '{"t": "MESSAGE_CREATE", "d": {"id": "302", "channel_id": "402", "content": "event_id: evt-1 deploy failed @taskie\nsecond line", "author": {"id": "222", "username": "evt-test", "bot": true}, "webhook_id": "701", "attachments": [], "timestamp": "2026-12-07T00:00:00+00:00"}}'
w_wait "webhook evt-test deduped" "$DS/svc-webhook.log" && dok "a repeat sender event id is deduped by the service log" || dfail "dedupe log" "$(tail -3 "$DS/svc-webhook.log")"
sleep 0.4
[ "$(w_wakes)" -eq "$((W_BEFORE + 1))" ] && dok "the deduped repeat sends no second wake" || dfail "dedupe wake count" "wakes=$(w_wakes) want=$((W_BEFORE + 1))"

sleep 2
W_BEFORE=$(w_wakes)
python3 "$DS/post.py" "$DPORT" /stub/dispatch '{"t": "MESSAGE_CREATE", "d": {"id": "303", "channel_id": "402", "content": "event_id: evt-2 first of burst", "author": {"id": "222", "username": "evt-test", "bot": true}, "webhook_id": "701", "attachments": [], "timestamp": "2026-12-07T00:00:00+00:00"}}'
python3 "$DS/post.py" "$DPORT" /stub/dispatch '{"t": "MESSAGE_CREATE", "d": {"id": "304", "channel_id": "402", "content": "event_id: evt-3 second of burst", "author": {"id": "222", "username": "evt-test", "bot": true}, "webhook_id": "701", "attachments": [], "timestamp": "2026-12-07T00:00:00+00:00"}}'
w_wait "webhook evt-test coalesced" "$DS/svc-webhook.log" && dok "the second burst event is coalesced in the log" || dfail "burst coalesce log" "$(tail -3 "$DS/svc-webhook.log")"
sleep 0.5
[ "$(w_wakes)" -eq "$((W_BEFORE + 1))" ] && dok "a burst coalesces to one wake" || dfail "burst wake count" "wakes=$(w_wakes) want=$((W_BEFORE + 1))"

sleep 2
python3 "$DS/post.py" "$DPORT" /stub/dispatch '{"t": "MESSAGE_CREATE", "d": {"id": "305", "channel_id": "402", "content": "event_id: evt-4 third wake", "author": {"id": "222", "username": "evt-test", "bot": true}, "webhook_id": "701", "attachments": [], "timestamp": "2026-12-07T00:00:00+00:00"}}'
for _ in $(seq 1 120); do [ "$(w_wakes)" -eq "$((W_BEFORE + 2))" ] && break; sleep 0.1; done
[ "$(w_wakes)" -eq "$((W_BEFORE + 2))" ] && dok "a third spaced event still wakes" || dfail "third wake" "wakes=$(w_wakes) want=$((W_BEFORE + 2))"
sleep 2
W_BEFORE=$(w_wakes)
python3 "$DS/post.py" "$DPORT" /stub/dispatch '{"t": "MESSAGE_CREATE", "d": {"id": "306", "channel_id": "402", "content": "event_id: evt-5 over the rate", "author": {"id": "222", "username": "evt-test", "bot": true}, "webhook_id": "701", "attachments": [], "timestamp": "2026-12-07T00:00:00+00:00"}}'
w_wait "webhook evt-test rate limited" "$DS/svc-webhook.log" && dok "the fourth wake inside a minute is rate limited" || dfail "rate limit log" "$(tail -3 "$DS/svc-webhook.log")"
sleep 0.4
[ "$(w_wakes)" -eq "$W_BEFORE" ] && dok "the rate limited event sends no wake" || dfail "rate limit wake count" "wakes=$(w_wakes) before=$W_BEFORE"

cat >"$DS/wscan.json" <<'JSONEOF'
[{"op": "provision.create_inbound_webhook", "name": "evt-scan", "bot": "bots"}]
JSONEOF
node "$IPCC" "$STATE/ipc.sock" "$DS/wscan.json" >"$DS/wscan.out" 2>"$DS/wscan.err"
dcheck "scan endpoint create answers pin the golden" "scan create golden" "$DS/wgold.py" scananswer "$DS/wscan.out" "$WGOLDEN"
SCAN_CH=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['answers'][0]['channel_id'])" "$DS/wscan.out")
SCAN_WID=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['answers'][0]['id'])" "$DS/wscan.out")
kill "$DSVC" 2>/dev/null
for _ in $(seq 1 50); do flock -n "$STATE/watch.lock" true 2>/dev/null && break; sleep 0.1; done
DSVC=""
python3 -c 'import json,sys,urllib.request; d={"t":"MESSAGE_CREATE","record":True,"d":{"id":"9001","channel_id":sys.argv[2],"content":"event_id: scan-1 missed while down @taskie","author":{"id":"222","username":"evt-scan","bot":True},"webhook_id":sys.argv[3],"attachments":[],"timestamp":"2026-12-07T00:00:00+00:00"}}; req=urllib.request.Request("http://127.0.0.1:"+sys.argv[1]+"/stub/dispatch",data=json.dumps(d).encode(),headers={"Content-Type":"application/json"}); urllib.request.urlopen(req,timeout=5).read()' "$DPORT" "$SCAN_CH" "$SCAN_WID"
W_BEFORE=$(w_wakes)
w_restart
w_wait "Event scan-1" "$WLOG" && dok "startup scan wakes a message missed while down" || dfail "startup scan wake" "wakes=$(w_wakes) before=$W_BEFORE log=$(tail -2 "$WLOG") svc=$(tail -3 "$DS/svc-webhook.log")"
dcheck "startup scan advances the cursor past the missed message" "scan cursor" "$DS/wgold.py" registry "$STATE/inbound-webhooks.json" "$SCAN_WID" 9001 scan-1

# A poller self-post arriving through the inbound webhook wakes nobody:
# the poller posts its batch through its own endpoint webhook and wakes
# the bot with its own pointer line, so the gateway copy must not wake it
# a second time. A real delivery on that same endpoint still wakes once.
cat >"$DS/wpollcreate.json" <<'JSONEOF'
[{"op": "provision.create_inbound_webhook", "name": "evt-gitbot-github", "bot": "bots"}]
JSONEOF
node "$IPCC" "$STATE/ipc.sock" "$DS/wpollcreate.json" >"$DS/wpollcreate.out" 2>"$DS/wpollcreate.err"
POLL_CH=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['answers'][0]['channel_id'])" "$DS/wpollcreate.out")
POLL_WID=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['answers'][0]['id'])" "$DS/wpollcreate.out")
[ -n "$POLL_CH" ] && [ -n "$POLL_WID" ] && dok "poll endpoint create answers with channel and webhook ids" || dfail "poll endpoint create" "out=$(cat "$DS/wpollcreate.out" 2>/dev/null) err=$(cat "$DS/wpollcreate.err" 2>/dev/null)"
W_BEFORE=$(w_wakes)
python3 "$DS/post.py" "$DPORT" /stub/dispatch "{\"t\": \"MESSAGE_CREATE\", \"d\": {\"id\": \"307\", \"channel_id\": \"$POLL_CH\", \"content\": \"GitHub notifications (poll): 1 new\\n- id 28094046308\\n  repo: NixOS/nixpkgs\\n  title: poll payload @taskie\", \"author\": {\"id\": \"222\", \"username\": \"evt-gitbot-github\", \"bot\": true}, \"webhook_id\": \"$POLL_WID\", \"attachments\": [], \"timestamp\": \"2026-12-07T00:00:00+00:00\"}}"
w_wait "webhook evt-gitbot-github poll self-post" "$DS/svc-webhook.log" && dok "a poll self-post is logged as a skipped self-post" || dfail "poll self-post log" "$(tail -3 "$DS/svc-webhook.log")"
sleep 0.4
[ "$(w_wakes)" -eq "$W_BEFORE" ] && dok "a poll self-post through the inbound webhook wakes nobody" || dfail "poll self-post wake count" "wakes=$(w_wakes) before=$W_BEFORE"
python3 "$DS/post.py" "$DPORT" /stub/dispatch "{\"t\": \"MESSAGE_CREATE\", \"d\": {\"id\": \"308\", \"channel_id\": \"$POLL_CH\", \"content\": \"event_id: poll-endpoint-real real delivery @taskie\", \"author\": {\"id\": \"222\", \"username\": \"evt-gitbot-github\", \"bot\": true}, \"webhook_id\": \"$POLL_WID\", \"attachments\": [], \"timestamp\": \"2026-12-07T00:00:00+00:00\"}}"
for _ in $(seq 1 120); do [ "$(w_wakes)" -eq "$((W_BEFORE + 1))" ] && break; sleep 0.1; done
[ "$(w_wakes)" -eq "$((W_BEFORE + 1))" ] && dok "a real delivery on the poll endpoint still wakes once" || dfail "poll endpoint real wake" "wakes=$(w_wakes) before=$W_BEFORE"

# The startup scan skips a poll self-post the same way the live path does:
# record one while the service is down, restart, and it advances the
# cursor without waking the bound bot.
kill "$DSVC" 2>/dev/null
for _ in $(seq 1 50); do flock -n "$STATE/watch.lock" true 2>/dev/null && break; sleep 0.1; done
DSVC=""
python3 -c 'import json,sys,urllib.request; d={"t":"MESSAGE_CREATE","record":True,"d":{"id":"9002","channel_id":sys.argv[2],"content":"GitHub notifications (poll): 1 new\n- id 28094046308\n  repo: NixOS/nixpkgs","author":{"id":"222","username":"evt-gitbot-github","bot":True},"webhook_id":sys.argv[3],"attachments":[],"timestamp":"2026-12-07T00:00:00+00:00"}}; req=urllib.request.Request("http://127.0.0.1:"+sys.argv[1]+"/stub/dispatch",data=json.dumps(d).encode(),headers={"Content-Type":"application/json"}); urllib.request.urlopen(req,timeout=5).read()' "$DPORT" "$POLL_CH" "$POLL_WID"
W_BEFORE=$(w_wakes)
w_restart
w_wait "webhook evt-gitbot-github poll self-post" "$DS/svc-webhook.log" && dok "startup scan skips a poll self-post in the log" || dfail "startup scan poll self-post log" "wakes=$(w_wakes) before=$W_BEFORE svc=$(tail -3 "$DS/svc-webhook.log")"
sleep 0.4
[ "$(w_wakes)" -eq "$W_BEFORE" ] && dok "startup scan poll self-post wakes nobody" || dfail "startup scan poll wake count" "wakes=$(w_wakes) before=$W_BEFORE"
dcheck "startup scan advances past the poll self-post" "scan poll cursor" "$DS/wgold.py" registry "$STATE/inbound-webhooks.json" "$POLL_WID" 9002 "msg:9002"
cat >"$DS/wpolldelete.json" <<'JSONEOF'
[{"op": "provision.delete_inbound_webhook", "name": "evt-gitbot-github"}]
JSONEOF
node "$IPCC" "$STATE/ipc.sock" "$DS/wpolldelete.json" >"$DS/wpolldelete.out" 2>"$DS/wpolldelete.err"
python3 -c 'import json,sys; a=json.load(open(sys.argv[1]))["answers"]; sys.exit(0 if len(a)==1 and a[0].get("ok") is True else 1)' "$DS/wpolldelete.out" && dok "poll endpoint delete answers ok" || dfail "poll endpoint delete" "out=$(cat "$DS/wpolldelete.out" 2>/dev/null) err=$(cat "$DS/wpolldelete.err" 2>/dev/null)"

# A bot woken by an inbound webhook reads its payload channel by id with
# discord read. The scan channel was created by the inbound path and is in
# no routes.json entry, so this pins the by-id path on its own. The evt-test
# channel holds no recorded history, so its read is the empty case: it
# prints no messages instead of an empty answer a client reads as a refusal.
EVT_READ=$(dcli read --channel "$SCAN_CH" --limit 5 2>/dev/null)
EVT_CODE=$?
if [ "$EVT_CODE" -eq 0 ] && printf '%s' "$EVT_READ" | grep -q 'scan-1 missed while down'; then
  dok "discord read by id reads an inbound webhook evt channel"
else
  dfail "discord read by id on evt channel" "code=$EVT_CODE out=$EVT_READ"
fi
EVT_EMPTY=$(dcli read --channel 402 --limit 5 2>/dev/null)
EVT_CODE=$?
if [ "$EVT_CODE" -eq 0 ] && [ "$EVT_EMPTY" = "no messages" ]; then
  dok "discord read of an empty webhook evt channel prints no messages"
else
  dfail "discord read empty evt channel" "code=$EVT_CODE out=$EVT_EMPTY"
fi
# The same evt channel is in no routes.json entry. bot-cli resolves names
# through routes.channels, so an inbound endpoint shows there bound to its
# bot, and reads by name, without routes.json gaining an entry.
BOTEVT_LIST=$("$AGENT/custom-tooling/bin/custom-tooling" bot-cli bots list-channels 2>/dev/null)
BOTEVT_READ=$("$AGENT/custom-tooling/bin/custom-tooling" bot-cli bots evt-scan read 2>/dev/null)
BOTEVT_CODE=$?
if [ "$BOTEVT_CODE" -eq 0 ] && printf '%s' "$BOTEVT_LIST" | grep -q '#evt-scan' &&
  printf '%s' "$BOTEVT_READ" | grep -q 'scan-1 missed while down'; then
  dok "bot-cli lists and reads an inbound webhook evt channel"
else
  dfail "bot-cli evt channel" "code=$BOTEVT_CODE list=$BOTEVT_LIST read=$BOTEVT_READ"
fi
if ! grep -q '"evt-scan"' "$STATE/routes.json"; then
  dok "inbound evt channel stays out of routes.json"
else
  dfail "evt channel in routes.json" "routes.json gained an evt-scan entry"
fi

# A backend send op to an inbound-only evt channel posts through the
# bound bot, with no bot argument or with the bound bot named. The evt
# channel is in no routes.json entry, so this pins the send-side union
# with the read-side one above: the post goes out on the endpoint
# webhook in that channel, under the bound bot display name.
cat >"$DS/wevtsend.json" <<'JSONEOF'
[{"op": "send", "text": "backend post to the evt channel", "files": [], "channel": "402"}, {"op": "send", "text": "backend post as the bound bot", "files": [], "channel": "402", "bot": "bots"}]
JSONEOF
node "$IPCC" "$STATE/ipc.sock" "$DS/wevtsend.json" >"$DS/wevtsend.out" 2>"$DS/wevtsend.err"
if python3 -c 'import json,sys; a=json.load(open(sys.argv[1]))["answers"]; sys.exit(0 if len(a)==2 and all(x.get("ok") is True for x in a) else 1)' "$DS/wevtsend.out" &&
  grep -qF '"ev": "post", "hook": "701", "channel": "402", "content": "backend post to the evt channel", "username": "bots"' "$STUBLOG" &&
  grep -qF '"ev": "post", "hook": "701", "channel": "402", "content": "backend post as the bound bot", "username": "bots"' "$STUBLOG"; then
  dok "backend send posts to an inbound-only evt channel as the bound bot"
else
  dfail "backend send to evt channel" "out=$(cat "$DS/wevtsend.out" 2>/dev/null) err=$(cat "$DS/wevtsend.err" 2>/dev/null) posts=$(grep '"ev": "post"' "$STUBLOG" | tail -3)"
fi
cat >"$DS/wevtwrong.json" <<'JSONEOF'
[{"op": "send", "text": "backend post as a wrong bot", "files": [], "channel": "402", "bot": "taskie"}]
JSONEOF
node "$IPCC" "$STATE/ipc.sock" "$DS/wevtwrong.json" >"$DS/wevtwrong.out" 2>"$DS/wevtwrong.err"
if python3 -c 'import json,sys; a=json.load(open(sys.argv[1]))["answers"]; w=json.loads(sys.argv[2]); sys.exit(0 if a==w else 1)' "$DS/wevtwrong.out" '[{"ok": false, "error": "discord: channel 402 not configured"}]'; then
  dok "backend send to an evt channel with a wrong bot still refuses"
else
  dfail "backend send to evt channel with wrong bot" "out=$(cat "$DS/wevtwrong.out" 2>/dev/null)"
fi
cat >"$DS/wevtunknown.json" <<'JSONEOF'
[{"op": "send", "text": "backend post to nowhere", "files": [], "channel": "999", "bot": "bots"}]
JSONEOF
node "$IPCC" "$STATE/ipc.sock" "$DS/wevtunknown.json" >"$DS/wevtunknown.out" 2>"$DS/wevtunknown.err"
if python3 -c 'import json,sys; a=json.load(open(sys.argv[1]))["answers"]; w=json.loads(sys.argv[2]); sys.exit(0 if a==w else 1)' "$DS/wevtunknown.out" '[{"ok": false, "error": "discord: channel 999 not configured"}]'; then
  dok "backend send to an unknown channel still refuses"
else
  dfail "backend send to unknown channel" "out=$(cat "$DS/wevtunknown.out" 2>/dev/null)"
fi

cat >"$DS/wdelete.json" <<'JSONEOF'
[{"op": "provision.delete_inbound_webhook", "name": "evt-test"}, {"op": "provision.delete_inbound_webhook", "name": "evt-test"}, {"op": "provision.delete_inbound_webhook", "name": "evt-scan"}]
JSONEOF
node "$IPCC" "$STATE/ipc.sock" "$DS/wdelete.json" >"$DS/wdelete.out" 2>"$DS/wdelete.err"
dcheck "webhook endpoint delete answers pin the golden" "delete golden" "$DS/wgold.py" answers "$DS/wdelete.out" "$WGOLDEN" deleteAnswers
dcheck "delete removes the test endpoint from the registry" "delete registry" "$DS/wgold.py" absent "$STATE/inbound-webhooks.json" 701
dcheck "delete removes the scan endpoint from the registry" "delete registry scan" "$DS/wgold.py" absent "$STATE/inbound-webhooks.json" "$SCAN_WID"
[ ! -e "$DS/webhook-secrets/bots-evt-test.url" ] && [ ! -e "$DS/webhook-secrets/bots-evt-scan.url" ] && dok "delete removes the secret files" || dfail "secret delete" "secret file remains"
grep -q '"ev": "delete_webhook", "id": "701"' "$STUBLOG" && grep -q '"ev": "delete_channel", "id": "402"' "$STUBLOG" && dok "delete removes the webhook and its channel in the stub" || dfail "delete stub" "$(grep -E 'delete_webhook|delete_channel' "$STUBLOG" | tail -4)"
python3 -c 'import json,sys,urllib.request; ch=json.load(urllib.request.urlopen("http://127.0.0.1:"+sys.argv[1]+"/api/v10/guilds/9/channels",timeout=5)); sys.exit(0 if any(c.get("name")=="Events" and c.get("type")==4 for c in ch) else 1)' "$DPORT" && dok "the Events category stays after endpoint delete" || dfail "Events category" "category gone after delete"
[ "$(sha256sum "$STATE/webhooks.json" | cut -d' ' -f1)" = "$OUTBOUND_BEFORE" ] && dok "inbound delete leaves the outbound webhooks file alone" || dfail "outbound after delete" "webhooks.json changed on inbound delete"
[ ! -s "$MARKER" ] && dok "no payload mention ever fired a registry command" || dfail "marker stays empty" "marker=$(cat "$MARKER")"

# Deleting the endpoint dropped its registry entry, so the send-side
# union has nothing left to bind and the same send refuses again.
cat >"$DS/wevtgone.json" <<'JSONEOF'
[{"op": "send", "text": "backend post after delete", "files": [], "channel": "402", "bot": "bots"}]
JSONEOF
node "$IPCC" "$STATE/ipc.sock" "$DS/wevtgone.json" >"$DS/wevtgone.out" 2>"$DS/wevtgone.err"
if python3 -c 'import json,sys; a=json.load(open(sys.argv[1]))["answers"]; w=json.loads(sys.argv[2]); sys.exit(0 if a==w else 1)' "$DS/wevtgone.out" '[{"ok": false, "error": "discord: channel 402 not configured"}]'; then
  dok "backend send to a deleted evt endpoint refuses again"
else
  dfail "backend send to deleted evt endpoint" "out=$(cat "$DS/wevtgone.out" 2>/dev/null)"
fi

# --- bot sessions: /new, session messages, /end, posting into a thread ----
# The service running here is the webhook restart, with the threads stub
# on WLOG and channel 100 bound to the one bot "bots". A session stands
# under 100 with its own T3 thread. Counts come from the stub logs, so a
# case that creates nothing proves it by every count staying put.
rm -f "$STATE/bot-sessions.json"
s_created() { grep -c '"ev": "create_thread"' "$STUBLOG" 2>/dev/null || true; }
s_archived() { grep -c '"ev": "archive_thread"' "$STUBLOG" 2>/dev/null || true; }
s_launches() { grep -c '"tool": "t3_thread_launch"' "$WLOG" 2>/dev/null || true; }
s_wait() {
  local _pattern="$1"
  for _ in $(seq 1 150); do grep -qF "$_pattern" "$DS/svc-webhook.log" 2>/dev/null && return 0; sleep 0.1; done
  return 1
}
s_user() {
  python3 "$DS/post.py" "$DPORT" /stub/dispatch "{\"t\": \"MESSAGE_CREATE\", \"d\": {\"id\": \"$1\", \"channel_id\": \"$2\", \"content\": \"$3\", \"author\": {\"id\": \"111\", \"username\": \"duskyelf\", \"bot\": false}, \"attachments\": [], \"timestamp\": \"2026-12-07T00:00:00+00:00\"}}"
}
S_CREATED0=$(s_created)
S_LAUNCH0=$(s_launches)
S_WAKE0=$(w_wakes)
s_user 501 100 "/new alpha work"
s_wait "msg=501 ran=session-new:bots" &&
  [ "$(s_created)" = "$((S_CREATED0 + 1))" ] &&
  [ "$(s_launches)" = "$((S_LAUNCH0 + 1))" ] &&
  grep -qF '"ev": "create_thread"' "$STUBLOG" &&
  grep -qF '"parent": "100"' "$STUBLOG" &&
  grep -qF '"name": "alpha work"' "$STUBLOG" &&
  grep -qF '"auto_archive_duration": 10080' "$STUBLOG" &&
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); r=list(d.values()); sys.exit(0 if len(r)==1 and r[0]["state"]=="open" and r[0]["bot"]=="bots" and r[0]["parent_channel_id"]=="100" and r[0]["title"]=="alpha work" else 1)' "$STATE/bot-sessions.json" &&
  grep -qF 'You are bots, in session \"alpha work\"' "$WLOG" &&
  grep -qF 'each bot thread can independently edit the same shared state file' "$WLOG" &&
  ! grep -qF 'main owns' "$WLOG" &&
  grep -qF '"ev": "post"' "$STUBLOG" &&
  grep -qF '"content": "Session alpha work open."' "$STUBLOG" &&
  dok "/new opens one Discord thread, one T3 thread, one record, and sends the wake line" ||
  dfail "/new opens a session" "created=$(s_created) launches=$(s_launches) wake1=$(grep -cF 'You are bots, in session' "$WLOG") wake2=$(grep -cF 'independently edit the same shared state file' "$WLOG") svc=$(tail -3 "$DS/svc-webhook.log") stub=$(grep -E 'create_thread|"ev": "post"' "$STUBLOG" | tail -3) wlog=$(grep -E 'alpha work' "$WLOG" | tail -1)"
SES_CH=$(python3 -c 'import json,sys; print(list(json.load(open(sys.argv[1])).values())[0]["discord_thread_id"])' "$STATE/bot-sessions.json" 2>/dev/null || echo 0)
SES_T3=$(python3 -c 'import json,sys; print(list(json.load(open(sys.argv[1])).values())[0]["t3_thread_id"])' "$STATE/bot-sessions.json" 2>/dev/null || echo none)
S_CREATED0=$(s_created)
S_LAUNCH0=$(s_launches)
S_WAKE0=$(w_wakes)
s_user 502 100 "/new Alpha Work"
s_wait "msg=502" && sleep 0.5
[ "$(s_created)" = "$S_CREATED0" ] && [ "$(s_launches)" = "$S_LAUNCH0" ] && [ "$(w_wakes)" = "$S_WAKE0" ] &&
  dok "a second identical /new creates no second Discord thread and no second T3 thread" ||
  dfail "duplicate /new" "created=$(s_created) launches=$(s_launches) wakes=$(w_wakes)"
S_WAKE0=$(w_wakes)
: >"$DS/s-marker-before.txt"
cp "$MARKER" "$DS/s-marker-before.txt" 2>/dev/null || true
s_user 503 "$SES_CH" "plain session hello"
s_wait "msg=503 ran=session:bots" &&
  [ "$(w_wakes)" = "$((S_WAKE0 + 1))" ] &&
  grep -qF "\"threadId\": \"$SES_T3\"" "$WLOG" &&
  grep -qF "plain session hello" "$WLOG" &&
  cmp -s "$MARKER" "$DS/s-marker-before.txt" &&
  dok "a plain message in a session thread sends only to the session thread" ||
  dfail "plain session message" "wakes=$(w_wakes) before=$S_WAKE0 marker=$(tail -2 "$MARKER") svc=$(grep 'msg=503' "$DS/svc-webhook.log" | tail -1)"
S_WAKE0=$(w_wakes)
cp "$MARKER" "$DS/s-marker-before.txt" 2>/dev/null || true
s_user 504 "$SES_CH" "@bots still only you"
s_wait "msg=504 ran=session:bots" &&
  [ "$(w_wakes)" = "$((S_WAKE0 + 1))" ] &&
  cmp -s "$MARKER" "$DS/s-marker-before.txt" &&
  dok "naming the session bot inside its thread still sends only to the session" ||
  dfail "session bot mention" "wakes=$(w_wakes) before=$S_WAKE0 svc=$(grep 'msg=504' "$DS/svc-webhook.log" | tail -1)"
S_WAKE0=$(w_wakes)
s_user 505 "$SES_CH" "@taskie second bot please"
s_wait "msg=505 ran=session:bots" &&
  grep -q "^$SES_CH""$(printf '\t')"505"$(printf '\t')" "$MARKER" &&
  [ "$(w_wakes)" = "$((S_WAKE0 + 1))" ] &&
  dok "naming a second bot sends to the session and to that bot's mention command" ||
  dfail "second bot mention in a session" "wakes=$(w_wakes) before=$S_WAKE0 marker=$(grep 505 "$MARKER" | tail -1) svc=$(grep 'msg=505' "$DS/svc-webhook.log" | tail -1)"
S_CREATED0=$(s_created)
S_LAUNCH0=$(s_launches)
S_WAKE0=$(w_wakes)
S_ARCH0=$(s_archived)
cp "$MARKER" "$DS/s-marker-before.txt" 2>/dev/null || true
s_user 506 102 "/new group session"
s_wait "msg=506" && sleep 0.4
s_user 507 "$SES_CH" "/new nested one"
s_wait "msg=507" && sleep 0.4
s_user 508 100 "/end"
s_wait "msg=508" && sleep 0.4
python3 "$DS/post.py" "$DPORT" /stub/dispatch '{"t": "MESSAGE_CREATE", "d": {"id": "509", "channel_id": "100", "content": "/new bot made", "author": {"id": "222", "username": "bots", "bot": true}, "webhook_id": "w1", "attachments": [], "timestamp": "2026-12-07T00:00:00+00:00"}}'
s_wait "msg=509" && sleep 0.4
[ "$(s_created)" = "$S_CREATED0" ] && [ "$(s_launches)" = "$S_LAUNCH0" ] && [ "$(w_wakes)" = "$S_WAKE0" ] &&
  [ "$(s_archived)" = "$S_ARCH0" ] && cmp -s "$MARKER" "$DS/s-marker-before.txt" &&
  dok "/new in a group, /new nested, /end in main, and a bot authored /new each create nothing" ||
  dfail "refused session commands" "created=$(s_created) launches=$(s_launches) wakes=$(w_wakes) archived=$(s_archived) svc=$(grep -E 'msg=50[6-9]' "$DS/svc-webhook.log" | tail -4)"
SES_POST_OUT=$("$AGENT/custom-tooling/bin/custom-tooling" bot-cli bots "$SES_CH" send "reply inside the thread" 2>"$DS/s-post.err")
SES_POST_CODE=$?
if [ "$SES_POST_CODE" -eq 0 ] && python3 - "$STUBLOG" "$SES_CH" <<'PYEOF'
import json
import sys

posts = []
for line in open(sys.argv[1], encoding="utf-8"):
    if not line.strip():
        continue
    record = json.loads(line)
    if record.get("ev") == "post":
        posts.append(record)
want_thread = sys.argv[2]
reply = [p for p in posts if p.get("content") == "reply inside the thread"]
ack = [p for p in posts if p.get("content") == "Session alpha work open."]
ok = (
    len(reply) == 1 and reply[0].get("thread_id") == want_thread
    and len(ack) == 1 and ack[0].get("thread_id") == want_thread
)
print(f"reply={reply} ack={ack}")
sys.exit(0 if ok else 1)
PYEOF
then
  dok "bot-cli send to the numeric session thread id lands in the thread with thread_id recorded"
else
  dfail "post into a session thread" "code=$SES_POST_CODE out=$SES_POST_OUT err=$(cat "$DS/s-post.err") posts=$(grep 'reply inside the thread' "$STUBLOG" | tail -1)"
fi
# /context inside the open session thread answers for the session. A
# store row for the session T3 thread names a session file with its own
# total, so the answer cannot be the main thread's line.
python3 - "$DS/t3.sqlite" "$DS/session2.jsonl" "$SES_T3" <<'PYEOF'
import json
import sqlite3
import sys

db_path, session_path, thread_id = sys.argv[1:4]
session_lines = [
    {"type": "message", "id": "s1", "timestamp": "2026-12-07T00:00:00+00:00",
     "message": {"role": "assistant", "provider": "opencode-go",
                 "model": "muse-ember-1.1-free",
                 "usage": {"input": 10, "output": 5, "totalTokens": 2500}}},
]
with open(session_path, "w", encoding="utf-8") as handle:
    for line in session_lines:
        handle.write(json.dumps(line) + "\n")
provider_thread = "provider-thread:session-ctx"
payload = {"id": provider_thread, "driver": "pi", "appThreadId": thread_id,
           "nativeThreadRef": {"driver": "pi", "nativeId": session_path,
                               "strength": "strong"}}
db = sqlite3.connect(db_path)
db.execute("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)",
           (thread_id, provider_thread))
db.execute("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)",
           (provider_thread, json.dumps(payload)))
db.commit()
db.close()
PYEOF
S_WAKE0=$(w_wakes)
cp "$MARKER" "$DS/s-marker-before.txt" 2>/dev/null || true
s_user 513 "$SES_CH" "/context"
s_wait "msg=513 ran=context:bots" &&
  python3 "$CHECK" post-content "$STUBLOG" 100 "bots: 2,500 tokens, 0.2% of 1,048,576 (muse-ember-1.1-free)" "$SES_CH" >/dev/null &&
  [ "$(w_wakes)" = "$S_WAKE0" ] && cmp -s "$MARKER" "$DS/s-marker-before.txt" &&
  dok "/context in a session thread posts the session answer in that thread and wakes nobody" ||
  dfail "session /context" "wakes=$(w_wakes) before=$S_WAKE0 svc=$(grep 'msg=513' "$DS/svc-webhook.log" 2>/dev/null | tail -1) posts=$(grep '2,500 tokens' "$STUBLOG" 2>/dev/null | tail -1)"
S_ARCH0=$(s_archived)
s_user 510 "$SES_CH" "/end"
s_wait "msg=510 ran=session-end:bots" &&
  [ "$(s_archived)" = "$((S_ARCH0 + 1))" ] &&
  grep -qF '"ev": "archive_thread"' "$STUBLOG" &&
  grep -qF '"tool": "t3_thread_interrupt"' "$WLOG" &&
  grep -qF '"action": "settle"' "$WLOG" &&
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); r=list(d.values()); sys.exit(0 if len(r)==1 and r[0]["state"]=="ended" and r[0]["ended_at"] else 1)' "$STATE/bot-sessions.json" &&
  dok "/end ends the record, archives the Discord thread, and interrupts and settles the T3 thread" ||
  dfail "/end ends the session" "archived=$(s_archived) before=$S_ARCH0 svc=$(grep 'msg=510' "$DS/svc-webhook.log" | tail -1) log=$(grep -E 'interrupt|settle' "$WLOG" | tail -2)"
S_WAKE0=$(w_wakes)
S_ARCH0=$(s_archived)
s_user 511 "$SES_CH" "anyone still there"
s_wait "msg=511" && sleep 0.4
s_user 512 "$SES_CH" "/end"
s_wait "msg=512" && sleep 0.4
[ "$(w_wakes)" = "$S_WAKE0" ] && [ "$(s_archived)" = "$S_ARCH0" ] &&
  dok "after /end a later message wakes nobody and a repeated /end archives and settles nothing more" ||
  dfail "after /end" "wakes=$(w_wakes) before=$S_WAKE0 archived=$(s_archived) before2=$S_ARCH0"

# --- one forwarder per state dir -------------------------------------------
CUSTOM_TOOLING_STATE_DIR="$DS/ct2" node "$AGENT/custom-tooling/src/service.ts" >"$DS/svc2.log" 2>&1 &
DSVC2=$!
for _ in $(seq 1 80); do [ -S "$DS/ct2/custom-tooling.sock" ] && break; sleep 0.1; done
sleep 0.8
grep -q "discord: another forwarder holds $STATE/watch.lock" "$DS/svc2.log" &&
  dok "a second forwarder names the lock and stays out" ||
  dfail "forwarder lock" "$(cat "$DS/svc2.log")"
[ ! -S "$DS/ct2/ipc.sock" ] &&
  dok "the second forwarder leaves the socket alone" ||
  dfail "forwarder socket" "a second ipc.sock appeared"
dcli registrations >/dev/null 2>&1 &&
  dok "the first forwarder still answers" ||
  dfail "first forwarder" "stopped answering"
kill "$DSVC2" 2>/dev/null
DSVC2=""

# --- a missing keys file waits, and says so once ----------------------------
CUSTOM_TOOLING_STATE_DIR="$DS/ct3" DISCORD_STATE="$DS/state3" DISCORD_KEYS="$DS/absent.env" \
  node "$AGENT/custom-tooling/src/service.ts" >"$DS/svc3.log" 2>&1 &
DSVC3=$!
for _ in $(seq 1 120); do
  grep -q "waits for secrets, retrying" "$DS/svc3.log" 2>/dev/null && break
  sleep 0.1
done
sleep 0.6
WARNS=$(grep -c "waits for secrets, retrying" "$DS/svc3.log" 2>/dev/null)
[ "$WARNS" = "1" ] &&
  dok "missing secrets log once and the socket still answers" ||
  dfail "missing secrets" "waits logged $WARNS times: $(head -4 "$DS/svc3.log")"
grep -q "discord: no secrets at $DS/absent.env" "$DS/svc3.log" &&
  dok "missing secrets name the file" || dfail "missing secrets line" "$(head -4 "$DS/svc3.log")"

# --- a rejected token waits on the slower clock -----------------------------
python3 "$DS/post.py" "$DPORT" /stub/world '{"user_mode": "401"}'
CUSTOM_TOOLING_STATE_DIR="$DS/ct4" DISCORD_STATE="$DS/state4" \
  node "$AGENT/custom-tooling/src/service.ts" >"$DS/svc4.log" 2>&1 &
DSVC4=$!
for _ in $(seq 1 120); do
  grep -q "the token was rejected, retrying" "$DS/svc4.log" 2>/dev/null && break
  sleep 0.1
done
grep -q "discord: service: the token was rejected, retrying" "$DS/svc4.log" &&
  dok "a rejected token retries on the slower clock" ||
  dfail "token rejection" "$(head -6 "$DS/svc4.log")"
python3 "$DS/post.py" "$DPORT" /stub/world '{"user_mode": "ok"}'

# --- nothing secret reaches a log -------------------------------------------
if grep -q "stub-token-discord-suite" "$DS/svc.log" "$DS/svc2.log" "$DS/svc3.log" "$DS/svc4.log" 2>/dev/null; then
  dfail "the token stays out of the logs" "the token appeared in a service log"
else
  dok "the token stays out of the logs"
fi

dkill
drestore
printf 'discord suite pass=%d fail=%d\n' "$((PASS - base_pass))" "$((FAIL - base_fail))"
[ "$FAIL" -eq 0 ]

}

discord_suite