# Prompt injection: before_agent_start against a fake socket, then against a
# real service on a throwaway state dir. No live state, no network.

ITMP=$(mktemp -d)
INOTES="$ITMP/notes"
# The extension finds its checkout through cwd, ahead of any BOTS_DIR a
# suite sourced earlier exported. Drop it so this suite stands alone.
unset BOTS_DIR
mkdir -p "$INOTES/personal/testbot" "$INOTES/apalaka" "$INOTES/state/bots"
printf 'BOTS-MARKER first line\nsecond line\n' >"$INOTES/bots.md"
printf 'THREADS-MARKER first line\nsecond line\n' >"$INOTES/threads.md"
# One bot per candidate path in bot-state.ts. testbot also has a stale file
# at the old path: the personal path must win, so the expected section
# below is built from the personal file and never the stale one.
printf 'STATE-MARKER for testbot\nCHANNEL-SECOND-TIME-MARKER: #testbot\nlast line\n' >"$INOTES/personal/testbot/state.md"
printf 'STALE-MARKER for testbot at the old path\n' >"$INOTES/state/bots/testbot.md"
printf 'APALAKA-MARKER for apalaka\nlast line\n' >"$INOTES/apalaka/state.md"
printf 'GITBOT-MARKER for gitbot at the old path\nlast line\n' >"$INOTES/state/bots/gitbot.md"

# The driver registers the real extension against a fake Pi, opens the socket
# the extension expects, and writes the section it built to a file. The JSON
# on stdout says whether a section was built, how many socket calls happened,
# and how long the handler took.
cat >"$ITMP/drive.mjs" <<'DRIVER'
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [mode, repo, cwd, threadId, stateDir, withSession, outPath, botName] = process.argv.slice(2);
process.env.CUSTOM_TOOLING_STATE_DIR = stateDir;
process.env.T3CODE_THREAD_ID = threadId;
if (mode === "gate-off") process.env.CUSTOM_TOOLING_INJECT = "0";
else delete process.env.CUSTOM_TOOLING_INJECT;

const botReply = JSON.stringify({ threadId, bot: botName || "testbot" });
const workerReply = JSON.stringify({ threadId, bot: null });
const replyText =
  mode === "bot" || mode === "gate-off" ? botReply : mode === "nonsense" ? JSON.stringify({ threadId }) : workerReply;

let calls = 0;
let server;
const sock = path.join(stateDir, "custom-tooling.sock");
if (mode !== "down" && mode !== "real") {
  fs.mkdirSync(stateDir, { recursive: true });
  try { fs.unlinkSync(sock); } catch {}
  server = net.createServer((conn) => {
    calls += 1;
    let buffer = "";
    conn.on("error", () => {});
    conn.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      if (buffer.indexOf("\n") < 0) return;
      const send = () => conn.end(JSON.stringify({ ok: true, text: replyText }) + "\n");
      if (mode === "slow") setTimeout(send, 2500);
      else send();
    });
  });
  await new Promise((resolve) => server.listen(sock, resolve));
}

const mod = await import(pathToFileURL(path.join(repo, "extensions", "custom-tooling-prompt.ts")).href);
let handler;
mod.default({ on(name, fn) { if (name === "before_agent_start") handler = fn; } });
const event = {
  type: "before_agent_start",
  messageType: "user",
  prompt: "probe",
  systemPrompt: "BASE",
  systemPromptOptions: { sections: {} },
};
const ctx = {
  cwd,
  sessionManager: {
    getSessionFile: () => (withSession === "1" ? path.join(cwd, "probe-session.jsonl") : undefined),
  },
};
const started = Date.now();
await handler(event, ctx);
const ms = Date.now() - started;
const section = event.systemPromptOptions.sections.custom_tooling_prompt;
if (typeof section === "string") fs.writeFileSync(outPath, section);
else fs.rmSync(outPath, { force: true });
if (server) await new Promise((resolve) => server.close(resolve));
process.stdout.write(JSON.stringify({ have: typeof section === "string", calls, ms }) + "\n");
DRIVER

# Expected bytes: bots.md plus a blank line plus the state file.
cat "$INOTES/bots.md" >"$ITMP/bot-section"
printf '\n\n' >>"$ITMP/bot-section"
cat "$INOTES/personal/testbot/state.md" >>"$ITMP/bot-section"
cat "$INOTES/bots.md" >"$ITMP/apalaka-section"
printf '\n\n' >>"$ITMP/apalaka-section"
cat "$INOTES/apalaka/state.md" >>"$ITMP/apalaka-section"
cat "$INOTES/bots.md" >"$ITMP/gitbot-section"
printf '\n\n' >>"$ITMP/gitbot-section"
cat "$INOTES/state/bots/gitbot.md" >>"$ITMP/gitbot-section"

inject_case() {
  local name="$1" mode="$2" thread="$3" session="$4" state="$5" want="$6" want_calls="$7" bot_name="${8:-testbot}"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$name" ]; then return 0; fi

  local out="$ITMP/out"
  local meta
  # The driver reads notes from cwd, so seed a fresh project per run.
  rm -rf "$ITMP/project"
  mkdir -p "$ITMP/project"
  cp -R "$INOTES" "$ITMP/project/notes"
  meta=$(node "$ITMP/drive.mjs" "$mode" "$AGENT" "$ITMP/project" "$thread" "$state" "$session" "$out" "$bot_name")
  local ok=1
  [[ "$meta" == *"\"calls\":$want_calls"* ]] || ok=0
  case "$want" in
    bot) cmp -s "$out" "$ITMP/bot-section" || ok=0 ;;
    apalaka) cmp -s "$out" "$ITMP/apalaka-section" || ok=0 ;;
    gitbot) cmp -s "$out" "$ITMP/gitbot-section" || ok=0 ;;
    threads) cmp -s "$out" "$INOTES/threads.md" || ok=0 ;;
    none) [ ! -f "$out" ] || ok=0 ;;
  esac
  if [ "$ok" -eq 1 ]; then pass "$name"; else fail "$name" "mode=$mode meta=$meta"; fi
  CASE_META="$meta"
}
inject_case "inject bot thread gets bots.md and state" bot bot-thread-1 1 "$ITMP/fake-state" bot 1
inject_case "inject apalaka path bot gets its state" bot bot-thread-1 1 "$ITMP/fake-state" apalaka 1 apalaka
inject_case "inject gitbot old path bot gets its state" bot bot-thread-1 1 "$ITMP/fake-state" gitbot 1 gitbot
inject_case "inject worker thread gets threads.md" worker worker-thread-1 1 "$ITMP/fake-state" threads 1
inject_case "inject unknown thread gets threads.md" unknown missing-thread 1 "$ITMP/fake-state" threads 1
inject_case "inject nonsense reply gets nothing" nonsense bot-thread-1 1 "$ITMP/fake-state" none 1
inject_case "inject socket down gets nothing" down bot-thread-1 1 "$ITMP/missing-state" none 0
inject_case "inject slow socket gets nothing" slow bot-thread-1 1 "$ITMP/fake-state" none 1
SLOW_META="$CASE_META"
inject_case "inject subagent gets nothing" bot bot-thread-1 0 "$ITMP/fake-state" none 0
inject_case "inject gate off gets nothing" gate-off bot-thread-1 1 "$ITMP/fake-state" none 0
# A section that cannot build (worker thread, no threads.md) reaches no session.
rm -rf "$ITMP/project"
mkdir -p "$ITMP/project/notes"
printf 'BOTS-ONLY\n' >"$ITMP/project/notes/bots.md"
meta=$(node "$ITMP/drive.mjs" worker "$AGENT" "$ITMP/project" worker-thread-1 "$ITMP/fake-state" 1 "$ITMP/out")
if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "inject failed build reaches no session" ]; then
  :
elif [ ! -f "$ITMP/out" ] && [[ "$meta" == *'"calls":1'* ]]; then
  pass "inject failed build reaches no session"
else
  fail "inject failed build" "meta=$meta"
fi
SLOW_MS=$(printf '%s' "$SLOW_META" | sed -n 's/.*"ms":\([0-9]*\).*/\1/p')
if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "inject slow socket gets nothing" ]; then
  :
elif [ -n "$SLOW_MS" ] && [ "$SLOW_MS" -ge 2000 ] && [ "$SLOW_MS" -lt 4000 ]; then
  pass "inject slow socket waited about two seconds"
else
  fail "inject slow socket waited about two seconds" "ms=$SLOW_MS"
fi

# The service's whoami route, on a throwaway routes.json: a bot thread names
# its bot, a worker thread maps to no bot.
SSTATE="$ITMP/svc-state"
SDISCORD="$ITMP/discord"
mkdir -p "$SDISCORD"
printf '%s\n' '{"bots":{"testbot":{"thread_id":"bot-thread-1"}},"channels":{}}' >"$SDISCORD/routes.json"
CUSTOM_TOOLING_STATE_DIR="$SSTATE" DISCORD_STATE="$SDISCORD" node "$SVC" >"$ITMP/svc.log" 2>&1 &
ISVC=$!
for _ in $(seq 1 50); do [ -S "$SSTATE/custom-tooling.sock" ] && break; sleep 0.1; done
if [ -S "$SSTATE/custom-tooling.sock" ]; then
  out=$(CUSTOM_TOOLING_STATE_DIR="$SSTATE" DISCORD_STATE="$SDISCORD" "$CLI" whoami bot-thread-1)
  want=$(printf '{\n "threadId": "bot-thread-1",\n "bot": "testbot"\n}')
  [ "$out" = "$want" ] && pass "whoami names the bot thread's bot" || fail "whoami bot thread" "out=[$out]"
  out=$(CUSTOM_TOOLING_STATE_DIR="$SSTATE" DISCORD_STATE="$SDISCORD" "$CLI" whoami worker-thread-1)
  want=$(printf '{\n "threadId": "worker-thread-1",\n "bot": null\n}')
  [ "$out" = "$want" ] && pass "whoami maps a worker thread to no bot" || fail "whoami worker thread" "out=[$out]"

  # The same real service, read by the extension: bot section and worker section.
  rm -rf "$ITMP/project"
  mkdir -p "$ITMP/project"
  cp -R "$INOTES" "$ITMP/project/notes"
  meta=$(node "$ITMP/drive.mjs" real "$AGENT" "$ITMP/project" bot-thread-1 "$SSTATE" 1 "$ITMP/out")
  cmp -s "$ITMP/out" "$ITMP/bot-section" && pass "inject bot thread through the real service" || fail "inject bot real service" "meta=$meta"
  rm -rf "$ITMP/project"
  mkdir -p "$ITMP/project"
  cp -R "$INOTES" "$ITMP/project/notes"
  meta=$(node "$ITMP/drive.mjs" real "$AGENT" "$ITMP/project" worker-thread-1 "$SSTATE" 1 "$ITMP/out")
  cmp -s "$ITMP/out" "$INOTES/threads.md" && pass "inject worker thread through the real service" || fail "inject worker real service" "meta=$meta"

  # One real Pi session: Pi loads the extension, a local fake model captures
  # the request, and the read tool is enabled. The first turn must carry the
  # bots.md section and the state file, and it must make no tool call.
  RAGENT="$ITMP/pi-agent"
  rm -rf "$RAGENT"
  mkdir -p "$RAGENT"
  IPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
  cat >"$ITMP/fake-model.py" <<'PYMODEL'
import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        size = int(self.headers.get("content-length", "0"))
        body = self.rfile.read(size)
        open(os.environ["CAPTURE"], "wb").write(body)
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        def send(obj):
            self.wfile.write(("data: " + json.dumps(obj) + "\n\n").encode())
        base = {"id": "chatcmpl-1", "object": "chat.completion.chunk", "created": 0, "model": "fake-model"}
        send({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": "INJECTED"}, "finish_reason": None}]})
        send({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}})
        self.wfile.write(b"data: [DONE]\n\n")
    def log_message(self, *args):
        pass

HTTPServer(("127.0.0.1", int(os.environ["PORT"])), Handler).serve_forever()
PYMODEL
  CAPTURE="$ITMP/request.json" PORT="$IPORT" python3 "$ITMP/fake-model.py" >"$ITMP/fake-model.log" 2>&1 &
  IMODEL=$!
  for _ in $(seq 1 50); do
    python3 -c "import socket,sys; s=socket.socket(); sys.exit(0 if s.connect_ex(('127.0.0.1',$IPORT)) == 0 else 1)" && break
    sleep 0.1
  done
  cat >"$RAGENT/models.json" <<EOF
{"providers":{"fake-local":{"baseUrl":"http://127.0.0.1:$IPORT/v1","api":"openai-completions","apiKey":"fake","models":[{"id":"fake-model","name":"Fake","reasoning":false,"input":["text"],"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"contextWindow":128000,"maxTokens":1024}]}}}
EOF
  cat >"$ITMP/check-pi.py" <<'PYCHECK'
import json, sys

path, mode = sys.argv[1], sys.argv[2]
events = []
for line in open(path, errors="replace"):
    line = line.strip()
    if not line:
        continue
    try:
        events.append(json.loads(line))
    except json.JSONDecodeError:
        pass
blob = json.dumps(events)
if mode == "bot":
    ok = (
        '"custom_tooling_prompt"' in blob
        and "BOTS-MARKER" in blob
        and "STATE-MARKER" in blob
        and "CHANNEL-SECOND-TIME-MARKER" in blob
        and "THREADS-MARKER" not in blob
        and '"toolCall"' not in blob
        and '"toolResult"' not in blob
    )
elif mode == "worker":
    ok = (
        '"custom_tooling_prompt"' in blob
        and "THREADS-MARKER" in blob
        and "BOTS-MARKER" not in blob
        and "STATE-MARKER" not in blob
        and "CHANNEL-SECOND-TIME-MARKER" not in blob
    )
else:
    ok = '"custom_tooling_prompt"' not in blob and "BOTS-MARKER" not in blob
if not ok:
    print(blob[:1200])
sys.exit(0 if ok else 1)
PYCHECK
  run_pi() {
    local thread="$1" extra="$2" out="$3"
    rm -rf "$ITMP/project"
    mkdir -p "$ITMP/project"
    cp -R "$INOTES" "$ITMP/project/notes"
    ( cd "$ITMP/project" && T3CODE_THREAD_ID="$thread" CUSTOM_TOOLING_STATE_DIR="$SSTATE" DISCORD_STATE="$SDISCORD" \
      timeout 60 pi --agent-dir "$RAGENT" --no-extensions -e "$AGENT/extensions/custom-tooling-prompt.ts" \
      --tools read --no-skills --no-prompt-templates --no-context-files --offline \
      --model fake-local/fake-model --mode json $extra -p "Reply with exactly INJECTED" >"$out" 2>"$out.err" )
  }
  run_pi bot-thread-1 "" "$ITMP/pi-bot.jsonl"
  PCODE=$?
  if [ "$PCODE" -eq 0 ] && python3 "$ITMP/check-pi.py" "$ITMP/pi-bot.jsonl" bot; then
    pass "real session starts with the bots.md section and no tool call"
  else
    fail "real session bot thread" "code=$PCODE err=$(head -c 400 "$ITMP/pi-bot.jsonl.err")"
  fi
  python3 - "$ITMP/request.json" <<'PYREQUEST' && pass "real model request carries bots.md and the state file" || fail "real model request" "markers missing"
import json, sys
body = json.load(open(sys.argv[1]))
text = "\n".join(
    (m.get("content") if isinstance(m.get("content"), str) else "")
    for m in body.get("messages", [])
    if m.get("role") == "system"
)
ok = "BOTS-MARKER" in text and "STATE-MARKER" in text and "CHANNEL-SECOND-TIME-MARKER" in text and "THREADS-MARKER" not in text
sys.exit(0 if ok else 1)
PYREQUEST
  run_pi worker-thread-1 "" "$ITMP/pi-worker.jsonl"
  PCODE=$?
  if [ "$PCODE" -eq 0 ] && python3 "$ITMP/check-pi.py" "$ITMP/pi-worker.jsonl" worker; then
    pass "real worker session starts with the threads.md section"
  else
    fail "real session worker thread" "code=$PCODE err=$(head -c 400 "$ITMP/pi-worker.jsonl.err")"
  fi
  run_pi bot-thread-1 "--no-session" "$ITMP/pi-nosession.jsonl"
  PCODE=$?
  if [ "$PCODE" -eq 0 ] && python3 "$ITMP/check-pi.py" "$ITMP/pi-nosession.jsonl" none; then
    pass "real in-memory session gets no prompt section"
  else
    fail "real in-memory session" "code=$PCODE err=$(head -c 400 "$ITMP/pi-nosession.jsonl.err")"
  fi
  kill "$IMODEL" 2>/dev/null
  wait "$IMODEL" 2>/dev/null
else
  fail "whoami service start" "$(cat "$ITMP/svc.log")"
fi
kill "$ISVC" 2>/dev/null
wait "$ISVC" 2>/dev/null

rm -rf "$ITMP"
[ "$FAIL" -eq 0 ]
