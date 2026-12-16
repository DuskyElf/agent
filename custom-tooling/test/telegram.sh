# telegram: validate, updates and send against a stub Telegram API and a
# fake Discord ipc socket.
#
# Sourced from test.sh. The stub is test/stubs/telegram-server.ts on
# localhost; the Discord ipc is test/stubs/discord-service.ts, the fake
# the bots suite uses, seeded with one channel named prahlad for bot
# prahlad so bot-cli mirrors land there and are recorded in TG_DLOG.
# Nothing here touches a real token, a real keys file, the real state
# dir or the live network: TELEGRAM_KEYS, CUSTOM_TOOLING_TELEGRAM_API,
# DISCORD_STATE and CUSTOM_TOOLING_STATE_DIR are throwaway paths,
# DISCORD_KEYS is unset for the same reason, and
# the token the stub sees is one this file makes up. The listener phase
# also points HOME at a seeded home holding a t3mcp config for the
# threads stub, and names a seeded THREADS_NOTIFY_STATE_DIR, because
# sendText resolves its thread through that config, not T3_MCP_URL.

TELEGRAM_DIR="$TMP/telegram"
TG_DISC="$TELEGRAM_DIR/discord-state"
TG_TPORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
TPID=""
TG_DPID=""
TG_THREAD_PID=""
TG_OLD_DISCORD_STATE="${DISCORD_STATE:-}"
TG_OLD_DISCORD_KEYS="${DISCORD_KEYS:-}"
TG_OLD_DISCORD_GATE="${CUSTOM_TOOLING_DISCORD:-}"
TG_OLD_DISCORD_API="${CUSTOM_TOOLING_DISCORD_API:-}"
TG_OLD_T3_URL="${T3_MCP_URL:-}"
TG_OLD_T3_TOKEN="${T3_MCP_BEARER_TOKEN:-}"
TG_OLD_TELEGRAM_GATE="${CUSTOM_TOOLING_TELEGRAM:-}"
TG_OLD_HOME="${HOME:-}"
TG_OLD_NOTIFY_DIR="${THREADS_NOTIFY_STATE_DIR:-}"
TG_HOME="$TELEGRAM_DIR/home"
TG_NOTIFY_DIR="$TELEGRAM_DIR/threads-notify-state"
TG_THREAD_PORT=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')

tg_stubs_stop() {
  for _pid in "$TPID" "$TG_DPID" "$TG_THREAD_PID"; do
    if [ -n "$_pid" ] && kill -0 "$_pid" 2>/dev/null; then kill "$_pid" 2>/dev/null; fi
  done
  for _pid in "$TPID" "$TG_DPID" "$TG_THREAD_PID"; do
    if [ -n "$_pid" ]; then wait "$_pid" 2>/dev/null; fi
  done
  TPID=""
  TG_DPID=""
  TG_THREAD_PID=""
}

mkdir -p "$TG_DISC"
printf 'TELEGRAM_BOT_TOKEN=stub-token-telegram-suite\nTELEGRAM_ALLOWED_CHAT_IDS=111\n' >"$TELEGRAM_DIR/keys.env"
chmod 600 "$TELEGRAM_DIR/keys.env"
printf '{"channels": {"105": {"bots": ["prahlad"], "kind": "bot", "name": "prahlad"}}, "bots": {}}\n' >"$TG_DISC/routes.json"
: >"$TELEGRAM_DIR/telegram.jsonl"
: >"$TELEGRAM_DIR/discord.jsonl"
: >"$TELEGRAM_DIR/tgmode"
: >"$TELEGRAM_DIR/threads.jsonl"
printf 'happy\n' >"$TELEGRAM_DIR/tmode"

node "$AGENT/custom-tooling/test/stubs/telegram-server.ts" "$TG_TPORT" "$TELEGRAM_DIR/telegram.jsonl" "$TELEGRAM_DIR/tgmode" >"$TELEGRAM_DIR/tstub.log" 2>&1 &
TPID=$!
DISCORD_STATE="$TG_DISC" node "$AGENT/custom-tooling/test/stubs/discord-service.ts" "$TELEGRAM_DIR/discord.jsonl" >"$TELEGRAM_DIR/dstub.log" 2>&1 &
TG_DPID=$!
for _ in $(seq 1 60); do [ -S "$TG_DISC/ipc.sock" ] && break; sleep 0.1; done
sleep 0.4
if ! kill -0 "$TPID" 2>/dev/null || ! kill -0 "$TG_DPID" 2>/dev/null || [ ! -S "$TG_DISC/ipc.sock" ]; then
  fail "telegram stub start" "stub died: $(cat "$TELEGRAM_DIR/tstub.log" "$TELEGRAM_DIR/dstub.log" 2>/dev/null)"
  tg_stubs_stop
  rm -rf "$TELEGRAM_DIR"
  return 1
fi

# The service reads its endpoint, keys path and Discord state from its
# own environment, so restart it pointed at the stubs. Name our state
# dir again for the same reason life.sh does: an earlier suite owns
# the variable by now.
export TELEGRAM_KEYS="$TELEGRAM_DIR/keys.env"
export CUSTOM_TOOLING_TELEGRAM_API="http://127.0.0.1:$TG_TPORT"
export DISCORD_STATE="$TG_DISC"
export CUSTOM_TOOLING_STATE_DIR="$TMP/state"
unset CUSTOM_TOOLING_TELEGRAM
# The discord suite exports the Discord gate, its API endpoint and
# DISCORD_KEYS, then deletes its keys file. A full run reaches this suite
# after it, and the service restarted below would inherit all three: its
# real Discord component would start beside the stub and refuse mirrors
# on the dead keys path. Unset them here, restore them at teardown.
unset DISCORD_KEYS CUSTOM_TOOLING_DISCORD CUSTOM_TOOLING_DISCORD_API
restart_service
wait_for_sock || { fail "telegram-service-restart" "no socket after restart"; exit 1; }

tg_call() {
  OUT=$("$CLI" telegram "$@" 2>"$TELEGRAM_DIR/ts.err")
  CODE=$?
  ERR=$(cat "$TELEGRAM_DIR/ts.err")
}

tg_sends() { grep -c '"sendMessage"' "$TELEGRAM_DIR/telegram.jsonl" 2>/dev/null || true; }

# --- validate: getMe only, no token in the output ---------------------------
tg_call validate
if [ $CODE -eq 0 ] && [[ "$OUT" == *"bot_id=777"* && "$OUT" == *"username=prahlad_ak_bot"* \
  && "$OUT" == *"name=Prahlad"* && "$OUT" == *"allowed_chats=1"* && "$OUT" == *"mirror=prahlad"* ]]; then
  pass "telegram validate prints the bot from getMe"
else
  fail "telegram validate" "code=$CODE out=$OUT err=$ERR"
fi
if [[ "$OUT$ERR" != *"stub-token-telegram-suite"* ]] && grep -q '"getMe"' "$TELEGRAM_DIR/telegram.jsonl"; then
  pass "telegram validate keeps the token out and calls getMe"
else
  fail "telegram validate token" "out=$OUT err=$ERR log=$(cat "$TELEGRAM_DIR/telegram.jsonl")"
fi

# --- updates peek: refused text withheld, nothing mirrored ------------------
tg_call updates
if [ $CODE -eq 0 ] && [[ "$OUT" == *"chat_id=111"* && "$OUT" == *"hello from telegram"* \
  && "$OUT" == *"refused"* && "$OUT" == *"chat_id=999"* \
  && "$OUT" == *"(not in TELEGRAM_ALLOWED_CHAT_IDS)"* && "$OUT" == *"next_offset=103"* ]]; then
  pass "telegram updates peek prints allowed and refused lines"
else
  fail "telegram updates peek" "code=$CODE out=$OUT err=$ERR"
fi
if [[ "$OUT$ERR" != *"secret refused text"* ]]; then
  pass "telegram updates withholds refused text"
else
  fail "telegram updates withheld text" "refused text reached the output: $OUT"
fi
if ! grep -q '"op": "send"' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram updates peek mirrors nothing"
else
  fail "telegram updates peek mirror" "discord log: $(cat "$TELEGRAM_DIR/discord.jsonl")"
fi
if [ -f "$TG_DISC/telegram-users.json" ] \
  && grep -qF '"111"' "$TG_DISC/telegram-users.json" \
  && grep -qiF 'duskyelf' "$TG_DISC/telegram-users.json"; then
  pass "telegram updates peek records the username cache"
else
  fail "telegram updates peek cache" "users=$(cat "$TG_DISC/telegram-users.json" 2>/dev/null)"
fi

# --- updates with offset: allowed mirrored, refused never mirrored ----------
tg_call updates --offset 101
if [ $CODE -eq 0 ] && [[ "$OUT" == *"hello from telegram"* && "$OUT" == *"next_offset=103"* ]] \
  && grep -q 'telegram: @duskyelf: hello from telegram' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram updates with offset mirrors the allowed message"
else
  fail "telegram updates offset mirror" "code=$CODE out=$OUT err=$ERR discord=$(cat "$TELEGRAM_DIR/discord.jsonl")"
fi
if ! grep -q 'secret refused text' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram updates never mirrors refused text"
else
  fail "telegram updates refused mirror" "refused text reached Discord: $(cat "$TELEGRAM_DIR/discord.jsonl")"
fi

# --- send refusal: a chat outside the allowlist never reaches the network ---
TG_BEFORE=$(tg_sends)
tg_call send 999 "should not send"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"not in TELEGRAM_ALLOWED_CHAT_IDS"* ]] && [ "$(tg_sends)" = "$TG_BEFORE" ]; then
  pass "telegram send refuses a non-allowlisted chat before the network"
else
  fail "telegram send refusal" "code=$CODE out=$OUT err=$ERR sends=$(tg_sends) before=$TG_BEFORE"
fi

# --- send success: Telegram answers, the same text lands on Discord ---------
tg_call send 111 "hello back"
if [ $CODE -eq 0 ] && [[ "$OUT" == *"telegram_message_id=42"* && "$OUT" == *"discord_message_id=m-105-"* \
  && "$OUT" == *"mirror=prahlad"* ]]; then
  pass "telegram send prints telegram and discord ids"
else
  fail "telegram send success" "code=$CODE out=$OUT err=$ERR"
fi
if grep -q 'Telegram to chat @duskyelf: hello back' "$TELEGRAM_DIR/discord.jsonl" \
  && grep -q '"sendMessage"' "$TELEGRAM_DIR/telegram.jsonl"; then
  pass "telegram send mirrors the same text to Discord"
else
  fail "telegram send mirror" "discord=$(cat "$TELEGRAM_DIR/discord.jsonl") telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl")"
fi

# --- send by username: resolves to the numeric id, never passes the name ----
TG_BEFORE=$(tg_sends)
tg_call send @duskyelf "hello by username"
if [ $CODE -eq 0 ] && [[ "$OUT" == *"telegram_message_id=42"* ]] \
  && [ "$(tg_sends)" = "$((TG_BEFORE + 1))" ] \
  && grep -q '"sendMessage".*"chat_id": "111".*hello by username' "$TELEGRAM_DIR/telegram.jsonl" \
  && grep -q 'Telegram to chat @duskyelf: hello by username' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram send by @username resolves to the numeric chat id"
else
  fail "telegram send by username" "code=$CODE out=$OUT err=$ERR sends=$(tg_sends) before=$TG_BEFORE telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl") discord=$(cat "$TELEGRAM_DIR/discord.jsonl")"
fi
TG_BEFORE=$(tg_sends)
tg_call send duskyelf "hello by bare username"
if [ $CODE -eq 0 ] && [ "$(tg_sends)" = "$((TG_BEFORE + 1))" ] \
  && grep -q '"sendMessage".*"chat_id": "111".*hello by bare username' "$TELEGRAM_DIR/telegram.jsonl" \
  && grep -q 'Telegram to chat @duskyelf: hello by bare username' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram send by bare username resolves to the numeric chat id"
else
  fail "telegram send by bare username" "code=$CODE out=$OUT err=$ERR sends=$(tg_sends) before=$TG_BEFORE telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl") discord=$(cat "$TELEGRAM_DIR/discord.jsonl")"
fi

# --- unknown and non-allowlisted usernames: refused before the network -------
TG_BEFORE=$(tg_sends)
tg_call send @nosuchuser "should not send"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"nosuchuser"* && "$ERR" == *"not known yet"* ]] && [ "$(tg_sends)" = "$TG_BEFORE" ]; then
  pass "telegram send refuses an unknown username before the network"
else
  fail "telegram send unknown username" "code=$CODE out=$OUT err=$ERR sends=$(tg_sends) before=$TG_BEFORE"
fi
TG_BEFORE=$(tg_sends)
tg_call send @stranger "should not send"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"999"* && "$ERR" == *"not in TELEGRAM_ALLOWED_CHAT_IDS"* ]] && [ "$(tg_sends)" = "$TG_BEFORE" ]; then
  pass "telegram send refuses a known non-allowlisted username before the network"
else
  fail "telegram send non-allowlisted username" "code=$CODE out=$OUT err=$ERR sends=$(tg_sends) before=$TG_BEFORE"
fi

# --- oversize refusal: over 2000 characters never reaches the network -------
TG_BEFORE=$(tg_sends)
tg_call send 111 "$(python3 -c 'print("x"*2001)')"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"2000"* ]] && [ "$(tg_sends)" = "$TG_BEFORE" ]; then
  pass "telegram send refuses text over 2000 characters"
else
  fail "telegram send oversize" "code=$CODE out=$OUT err=$ERR sends=$(tg_sends) before=$TG_BEFORE"
fi

# --- send-photo: multipart file and caption, mirrored to Discord ----------
tg_photos() { grep -c '"sendPhoto"' "$TELEGRAM_DIR/telegram.jsonl" 2>/dev/null || true; }
python3 -c 'import sys; open(sys.argv[1], "wb").write(bytes([255, 216, 255, 224]) + b"photo-send-marker-xyz" + b"\0" * 64)' "$TELEGRAM_DIR/outgoing.jpg"

TG_BEFORE=$(tg_photos)
tg_call send-photo 111 "$TELEGRAM_DIR/outgoing.jpg" --caption "here is a diagram"
if [ $CODE -eq 0 ] && [[ "$OUT" == *"telegram_message_id=43"* && "$OUT" == *"discord_message_id=m-105-"* \
  && "$OUT" == *"mirror=prahlad"* ]] && [ "$(tg_photos)" = "$((TG_BEFORE + 1))" ] \
  && grep -q '"sendPhoto".*"chat_id": "111".*"caption": "here is a diagram".*"filename": "outgoing.jpg".*"content_type": "image/jpeg".*"has_marker": true' "$TELEGRAM_DIR/telegram.jsonl" \
  && grep -qF 'Telegram to chat @duskyelf: [photo: outgoing.jpg] here is a diagram' "$TELEGRAM_DIR/discord.jsonl" \
  && grep -qF '"files": ["'"$TELEGRAM_DIR"'/outgoing.jpg"]' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram send-photo sends multipart with caption and mirrors the file"
else
  fail "telegram send-photo" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl") discord=$(cat "$TELEGRAM_DIR/discord.jsonl")"
fi

TG_BEFORE=$(tg_photos)
tg_call send-photo @duskyelf "$TELEGRAM_DIR/outgoing.jpg"
if [ $CODE -eq 0 ] && [[ "$OUT" == *"telegram_message_id=43"* ]] \
  && [ "$(tg_photos)" = "$((TG_BEFORE + 1))" ] \
  && grep -q '"sendPhoto".*"chat_id": "111".*"caption": ""' "$TELEGRAM_DIR/telegram.jsonl" \
  && grep -qF 'Telegram to chat @duskyelf: [photo: outgoing.jpg]' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram send-photo by @username resolves, caption optional"
else
  fail "telegram send-photo by username" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl") discord=$(cat "$TELEGRAM_DIR/discord.jsonl")"
fi

TG_BEFORE=$(tg_photos)
tg_call send-photo duskyelf "$TELEGRAM_DIR/outgoing.jpg" --caption=bare
if [ $CODE -eq 0 ] && [ "$(tg_photos)" = "$((TG_BEFORE + 1))" ] \
  && grep -q '"sendPhoto".*"chat_id": "111".*"caption": "bare"' "$TELEGRAM_DIR/telegram.jsonl"; then
  pass "telegram send-photo by bare username resolves to the numeric chat id"
else
  fail "telegram send-photo by bare username" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl")"
fi

# --- send-photo refusals: before the network, every one --------------------
TG_BEFORE=$(tg_photos)
tg_call send-photo 999 "$TELEGRAM_DIR/outgoing.jpg" --caption "nope"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"not in TELEGRAM_ALLOWED_CHAT_IDS"* ]] && [ "$(tg_photos)" = "$TG_BEFORE" ]; then
  pass "telegram send-photo refuses a non-allowlisted chat before the network"
else
  fail "telegram send-photo refusal" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE"
fi
TG_BEFORE=$(tg_photos)
tg_call send-photo @nosuchuser "$TELEGRAM_DIR/outgoing.jpg"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"nosuchuser"* && "$ERR" == *"not known yet"* ]] && [ "$(tg_photos)" = "$TG_BEFORE" ]; then
  pass "telegram send-photo refuses an unknown username before the network"
else
  fail "telegram send-photo unknown username" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE"
fi
TG_BEFORE=$(tg_photos)
tg_call send-photo @stranger "$TELEGRAM_DIR/outgoing.jpg"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"999"* && "$ERR" == *"not in TELEGRAM_ALLOWED_CHAT_IDS"* ]] && [ "$(tg_photos)" = "$TG_BEFORE" ]; then
  pass "telegram send-photo refuses a known non-allowlisted username before the network"
else
  fail "telegram send-photo non-allowlisted username" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE"
fi
TG_BEFORE=$(tg_photos)
tg_call send-photo 111 "$TELEGRAM_DIR/no-such-photo.jpg"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"cannot read photo"* ]] && [ "$(tg_photos)" = "$TG_BEFORE" ]; then
  pass "telegram send-photo refuses a missing file before the network"
else
  fail "telegram send-photo missing file" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE"
fi
printf 'plain text, not a photo' >"$TELEGRAM_DIR/not-a-photo.txt"
TG_BEFORE=$(tg_photos)
tg_call send-photo 111 "$TELEGRAM_DIR/not-a-photo.txt"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"not a recognised photo"* ]] && [ "$(tg_photos)" = "$TG_BEFORE" ]; then
  pass "telegram send-photo refuses a file that is not a photo"
else
  fail "telegram send-photo not a photo" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE"
fi
cp "$TELEGRAM_DIR/not-a-photo.txt" "$TELEGRAM_DIR/renamed-text.jpg"
TG_BEFORE=$(tg_photos)
tg_call send-photo 111 "$TELEGRAM_DIR/renamed-text.jpg"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"not a recognised photo"* ]] && [ "$(tg_photos)" = "$TG_BEFORE" ]; then
  pass "telegram send-photo refuses plain text renamed to .jpg"
else
  fail "telegram send-photo renamed text" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE"
fi
python3 -c 'import sys; f = open(sys.argv[1], "wb"); f.write(bytes([255, 216, 255, 224])); f.truncate(10485761); f.close()' "$TELEGRAM_DIR/too-big.jpg"
TG_BEFORE=$(tg_photos)
tg_call send-photo 111 "$TELEGRAM_DIR/too-big.jpg"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"10485760"* ]] && [ "$(tg_photos)" = "$TG_BEFORE" ]; then
  pass "telegram send-photo refuses a photo over 10 MB before the network"
else
  fail "telegram send-photo oversize file" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE"
fi
TG_BEFORE=$(tg_photos)
tg_call send-photo 111 "$TELEGRAM_DIR/outgoing.jpg" --caption "$(python3 -c 'print("x"*1025)')"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"1024"* ]] && [ "$(tg_photos)" = "$TG_BEFORE" ]; then
  pass "telegram send-photo refuses a caption over 1024 characters"
else
  fail "telegram send-photo oversize caption" "code=$CODE out=$OUT err=$ERR photos=$(tg_photos) before=$TG_BEFORE"
fi

# --- send-document: multipart file and caption, mirrored to Discord -------
tg_docs() { grep -c '"sendDocument"' "$TELEGRAM_DIR/telegram.jsonl" 2>/dev/null || true; }
python3 -c 'import sys; open(sys.argv[1], "wb").write(b"%PDF-1.7\n" + b"document-send-marker-xyz" + b"\0" * 64)' "$TELEGRAM_DIR/outgoing.pdf"

TG_BEFORE=$(tg_docs)
tg_call send-document 111 "$TELEGRAM_DIR/outgoing.pdf" --caption "here is a pdf"
if [ $CODE -eq 0 ] && [[ "$OUT" == *"telegram_message_id=44"* && "$OUT" == *"discord_message_id=m-105-"* \
  && "$OUT" == *"mirror=prahlad"* ]] && [ "$(tg_docs)" = "$((TG_BEFORE + 1))" ] \
  && grep -q '"sendDocument".*"chat_id": "111".*"caption": "here is a pdf".*"filename": "outgoing.pdf".*"content_type": "application/pdf".*"has_marker": true' "$TELEGRAM_DIR/telegram.jsonl" \
  && grep -qF 'Telegram to chat @duskyelf: [document: outgoing.pdf] here is a pdf' "$TELEGRAM_DIR/discord.jsonl" \
  && grep -qF '"files": ["'"$TELEGRAM_DIR"'/outgoing.pdf"]' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram send-document sends multipart with caption and mirrors the file"
else
  fail "telegram send-document" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl") discord=$(cat "$TELEGRAM_DIR/discord.jsonl")"
fi

TG_BEFORE=$(tg_docs)
tg_call send-document @duskyelf "$TELEGRAM_DIR/outgoing.pdf"
if [ $CODE -eq 0 ] && [[ "$OUT" == *"telegram_message_id=44"* ]] \
  && [ "$(tg_docs)" = "$((TG_BEFORE + 1))" ] \
  && grep -q '"sendDocument".*"chat_id": "111".*"caption": ""' "$TELEGRAM_DIR/telegram.jsonl" \
  && grep -qF 'Telegram to chat @duskyelf: [document: outgoing.pdf]' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram send-document by @username resolves, caption optional"
else
  fail "telegram send-document by username" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl") discord=$(cat "$TELEGRAM_DIR/discord.jsonl")"
fi

TG_BEFORE=$(tg_docs)
tg_call send-document duskyelf "$TELEGRAM_DIR/outgoing.pdf" --caption=bare
if [ $CODE -eq 0 ] && [ "$(tg_docs)" = "$((TG_BEFORE + 1))" ] \
  && grep -q '"sendDocument".*"chat_id": "111".*"caption": "bare"' "$TELEGRAM_DIR/telegram.jsonl"; then
  pass "telegram send-document by bare username resolves to the numeric chat id"
else
  fail "telegram send-document by bare username" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl")"
fi

# --- send-document refusals: before the network, every one -----------------
TG_BEFORE=$(tg_docs)
tg_call send-document 999 "$TELEGRAM_DIR/outgoing.pdf" --caption "nope"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"not in TELEGRAM_ALLOWED_CHAT_IDS"* ]] && [ "$(tg_docs)" = "$TG_BEFORE" ]; then
  pass "telegram send-document refuses a non-allowlisted chat before the network"
else
  fail "telegram send-document refusal" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE"
fi
TG_BEFORE=$(tg_docs)
tg_call send-document @nosuchuser "$TELEGRAM_DIR/outgoing.pdf"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"nosuchuser"* && "$ERR" == *"not known yet"* ]] && [ "$(tg_docs)" = "$TG_BEFORE" ]; then
  pass "telegram send-document refuses an unknown username before the network"
else
  fail "telegram send-document unknown username" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE"
fi
TG_BEFORE=$(tg_docs)
tg_call send-document @stranger "$TELEGRAM_DIR/outgoing.pdf"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"999"* && "$ERR" == *"not in TELEGRAM_ALLOWED_CHAT_IDS"* ]] && [ "$(tg_docs)" = "$TG_BEFORE" ]; then
  pass "telegram send-document refuses a known non-allowlisted username before the network"
else
  fail "telegram send-document non-allowlisted username" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE"
fi
TG_BEFORE=$(tg_docs)
tg_call send-document 111 "$TELEGRAM_DIR/no-such-document.pdf"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"cannot read document"* ]] && [ "$(tg_docs)" = "$TG_BEFORE" ]; then
  pass "telegram send-document refuses a missing file before the network"
else
  fail "telegram send-document missing file" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE"
fi
python3 -c 'import sys; f = open(sys.argv[1], "wb"); f.write(b"%PDF-1.7\n"); f.truncate(52428801); f.close()' "$TELEGRAM_DIR/too-big.pdf"
TG_BEFORE=$(tg_docs)
tg_call send-document 111 "$TELEGRAM_DIR/too-big.pdf"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"52428800"* ]] && [ "$(tg_docs)" = "$TG_BEFORE" ]; then
  pass "telegram send-document refuses a file over 50 MB before the network"
else
  fail "telegram send-document oversize file" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE"
fi
TG_BEFORE=$(tg_docs)
tg_call send-document 111 "$TELEGRAM_DIR/outgoing.pdf" --caption "$(python3 -c 'print("x"*1025)')"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"1024"* ]] && [ "$(tg_docs)" = "$TG_BEFORE" ]; then
  pass "telegram send-document refuses a caption over 1024 characters"
else
  fail "telegram send-document oversize caption" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE"
fi
: >"$TELEGRAM_DIR/empty.pdf"
TG_BEFORE=$(tg_docs)
tg_call send-document 111 "$TELEGRAM_DIR/empty.pdf"
if [ $CODE -ne 0 ] && [[ "$ERR" == *"is empty"* ]] && [ "$(tg_docs)" = "$TG_BEFORE" ]; then
  pass "telegram send-document refuses an empty file before the network"
else
  fail "telegram send-document empty file" "code=$CODE out=$OUT err=$ERR docs=$(tg_docs) before=$TG_BEFORE"
fi

# --- listener: gated long poll delivers to prahlad, mirrors, persists --
tg_cursor_is() {
  python3 -c 'import json, sys; d = json.load(open(sys.argv[1])); sys.exit(0 if d.get("offset") == int(sys.argv[2]) else 1)' "$TG_DISC/telegram-offset.json" "$1" 2>/dev/null
}
tg_wait_cursor() {
  for _ in $(seq 1 100); do tg_cursor_is "$1" && return 0; sleep 0.1; done
  return 1
}
tg_thread_sends() { grep -c '"t3_thread_send"' "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null || true; }

cat >"$TG_DISC/routes.json" <<'ROUTES'
{"channels": {"105": {"bots": ["prahlad"], "kind": "bot", "name": "prahlad"}}, "bots": {"prahlad": {"display_name": "prahlad", "project": "homelab agent", "title": "prahlad", "idle_seconds": 600, "thread_id": "mcp:thread:home:BOT00001"}}}
ROUTES
node "$AGENT/custom-tooling/test/stubs/threads-server.ts" "$TG_THREAD_PORT" "$TELEGRAM_DIR/tmode" "$TELEGRAM_DIR/threads.jsonl" >"$TELEGRAM_DIR/tthread.log" 2>&1 &
TG_THREAD_PID=$!
for _ in $(seq 1 60); do
  python3 -c 'import sys, socket; socket.create_connection(("127.0.0.1", int(sys.argv[1])), 0.2).close()' "$TG_THREAD_PORT" 2>/dev/null && break
  sleep 0.1
done
if ! kill -0 "$TG_THREAD_PID" 2>/dev/null; then
  fail "telegram threads stub start" "stub died: $(cat "$TELEGRAM_DIR/tthread.log" 2>/dev/null)"
fi
: >"$TELEGRAM_DIR/discord.jsonl"
: >"$TELEGRAM_DIR/threads.jsonl"
rm -f "$TG_DISC/telegram-users.json"
printf '{"offset": 101}\n' >"$TG_DISC/telegram-offset.json"
# sendText (tools-threads.ts) routes through homeEntry(), which reads
# $HOME/.pi/user/t3mcp/config.json and ignores T3_MCP_URL for writes. Seed
# that config at this stub the way bots.sh seeds $BHOME, or resolution
# lists threads on whatever endpoint the inherited HOME names and
# BOT00001 misses on both machines. THREADS_NOTIFY_STATE_DIR names a
# seeded watcher dir so the scratch service serves a watcher instead of
# logging the off line; the registry is empty, so the watcher never polls.
mkdir -p "$TG_HOME/.pi/user/t3mcp" "$TG_HOME/.pi/user/threads" "$TG_NOTIFY_DIR"
printf '{"url": "http://127.0.0.1:%s", "token": "stub-fake-bearer-telegram"}' "$TG_THREAD_PORT" >"$TG_HOME/.pi/user/t3mcp/config.json"
# The listener wakes prahlad, and every wake reconfigures the thread to
# the bot role's current model, so the fake home carries a models file.
printf 'BOT=pi/opencode-go/bot-offpeak\nBOT_PEAK=pi/opencode-go/bot-peak\nFAST_WORKER=pi/opencode-go/fast-worker\nDEEP_WORKER=pi/opencode-go/deep-worker\nREVIEWER=pi/opencode-go/reviewer-offpeak\nREVIEWER_PEAK=pi/opencode-go/reviewer-peak\nVISUAL=pi/opencode-go/visual-always\n' >"$TG_HOME/.pi/user/threads/models.env"
printf '{\n  "version": 1,\n  "registrations": []\n}\n' >"$TG_NOTIFY_DIR/notify.json"
chmod 600 "$TG_NOTIFY_DIR/notify.json"
export HOME="$TG_HOME"
export THREADS_NOTIFY_STATE_DIR="$TG_NOTIFY_DIR"
export T3_MCP_URL="http://127.0.0.1:$TG_THREAD_PORT"
export T3_MCP_BEARER_TOKEN="stub-fake-bearer-telegram"
export CUSTOM_TOOLING_TELEGRAM=1
export CUSTOM_TOOLING_STATE_DIR="$TMP/state"
restart_service
wait_for_sock || { fail "telegram-listener-restart" "no socket after restart"; exit 1; }
if tg_wait_cursor 103 \
  && grep -qF '"t3_thread_send"' "$TELEGRAM_DIR/threads.jsonl" \
  && grep -qF 'mcp:thread:home:BOT00001' "$TELEGRAM_DIR/threads.jsonl" \
  && grep -qF '<from:telegram> @duskyelf' "$TELEGRAM_DIR/threads.jsonl" \
  && grep -qF '(reply to \"earlier bot message\")' "$TELEGRAM_DIR/threads.jsonl" \
  && grep -qF 'hello from telegram' "$TELEGRAM_DIR/threads.jsonl"; then
  pass "telegram listener delivers the allowed update to the prahlad thread"
else
  fail "telegram listener delivery" "threads=$(cat "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null) discord=$(cat "$TELEGRAM_DIR/discord.jsonl" 2>/dev/null) service=$(cat "$TMP/service.log" 2>/dev/null) cursor=$(cat "$TG_DISC/telegram-offset.json" 2>/dev/null)"
fi
if grep -qF 'telegram: @duskyelf: hello from telegram' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram listener mirrors the allowed update to Discord"
else
  fail "telegram listener mirror" "discord=$(cat "$TELEGRAM_DIR/discord.jsonl" 2>/dev/null)"
fi
if [ -f "$TG_DISC/telegram-users.json" ] && grep -qiF 'duskyelf' "$TG_DISC/telegram-users.json"; then
  pass "telegram listener records the username cache"
else
  fail "telegram listener cache" "users=$(cat "$TG_DISC/telegram-users.json" 2>/dev/null)"
fi
if grep -qF 'telegram: refused chat_id=999 username=@stranger (not in TELEGRAM_ALLOWED_CHAT_IDS)' "$TELEGRAM_DIR/discord.jsonl" \
  && ! grep -qF 'secret refused text' "$TELEGRAM_DIR/discord.jsonl" \
  && ! grep -qF 'secret refused text' "$TELEGRAM_DIR/threads.jsonl"; then
  pass "telegram listener mirrors a text-free refused notice and never the refused text"
else
  fail "telegram listener refused" "discord=$(cat "$TELEGRAM_DIR/discord.jsonl" 2>/dev/null) threads=$(cat "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null)"
fi
if tg_cursor_is 103; then
  pass "telegram listener cursor reaches 103"
else
  fail "telegram listener cursor" "cursor=$(cat "$TG_DISC/telegram-offset.json" 2>/dev/null)"
fi

# Restart on the same state dir: the persisted cursor means no redelivery.
TG_SENDS_BEFORE=$(tg_thread_sends)
restart_service
wait_for_sock || { fail "telegram-listener-restart-2" "no socket after restart"; exit 1; }
sleep 3
if [ "$(tg_thread_sends)" = "$TG_SENDS_BEFORE" ] && tg_cursor_is 103; then
  pass "telegram listener restart does not redeliver"
else
  fail "telegram listener restart" "sends before=$TG_SENDS_BEFORE now=$(tg_thread_sends) cursor=$(cat "$TG_DISC/telegram-offset.json" 2>/dev/null) service=$(cat "$TMP/service.log" 2>/dev/null)"
fi

# One new update appended mid-test through the stub mode file.
printf 'append103\n' >"$TELEGRAM_DIR/tgmode"
if tg_wait_cursor 104 \
  && grep -qF 'hello again from telegram' "$TELEGRAM_DIR/threads.jsonl" \
  && grep -qF 'telegram: @duskyelf: hello again from telegram' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram listener delivers and mirrors the appended update"
else
  fail "telegram listener appended" "threads=$(cat "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null) discord=$(cat "$TELEGRAM_DIR/discord.jsonl" 2>/dev/null) cursor=$(cat "$TG_DISC/telegram-offset.json" 2>/dev/null)"
fi

# Scripted 429 once, retry_after 1: one wait log, then delivery, no duplicate.
printf 'append104 429once\n' >"$TELEGRAM_DIR/tgmode"
if tg_wait_cursor 105 \
  && grep -qF 'telegram: rate limited (429), waiting 1000ms' "$TMP/service.log" \
  && [ "$(grep -cF 'telegram: rate limited' "$TMP/service.log" 2>/dev/null || true)" = "1" ] \
  && [ "$(grep -cF 'hello after rate limit' "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null || true)" = "1" ]; then
  pass "telegram listener waits out the scripted 429 once and delivers"
else
  fail "telegram listener 429" "service=$(cat "$TMP/service.log" 2>/dev/null) threads=$(cat "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null) cursor=$(cat "$TG_DISC/telegram-offset.json" 2>/dev/null)"
fi

# Mirror failure after delivery: thread send lands once, cursor still advances.
TG_SENDS_BEFORE=$(tg_thread_sends)
if [ -n "$TG_DPID" ] && kill -0 "$TG_DPID" 2>/dev/null; then kill "$TG_DPID" 2>/dev/null; wait "$TG_DPID" 2>/dev/null; fi
TG_DPID=""
DISCORD_STATE="$TG_DISC" DISCORD_STUB_FAIL=send node "$AGENT/custom-tooling/test/stubs/discord-service.ts" "$TELEGRAM_DIR/discord.jsonl" >"$TELEGRAM_DIR/dstub.log" 2>&1 &
TG_DPID=$!
for _ in $(seq 1 60); do [ -S "$TG_DISC/ipc.sock" ] && break; sleep 0.1; done
sleep 0.4
printf 'append105\n' >"$TELEGRAM_DIR/tgmode"
if tg_wait_cursor 106 \
  && grep -qF 'telegram: mirror failed for update 105' "$TMP/service.log" \
  && [ "$(grep -cF 'hello mirror fails' "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null || true)" = "1" ] \
  && [ "$(tg_thread_sends)" = "$((TG_SENDS_BEFORE + 1))" ]; then
  pass "telegram listener advances past a failed mirror without redelivering"
else
  fail "telegram listener mirror failure" "service=$(cat "$TMP/service.log" 2>/dev/null) threads=$(cat "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null) cursor=$(cat "$TG_DISC/telegram-offset.json" 2>/dev/null)"
fi
if [ -n "$TG_DPID" ] && kill -0 "$TG_DPID" 2>/dev/null; then kill "$TG_DPID" 2>/dev/null; wait "$TG_DPID" 2>/dev/null; fi
TG_DPID=""
DISCORD_STATE="$TG_DISC" DISCORD_STUB_FAIL="" node "$AGENT/custom-tooling/test/stubs/discord-service.ts" "$TELEGRAM_DIR/discord.jsonl" >"$TELEGRAM_DIR/dstub.log" 2>&1 &
TG_DPID=$!
for _ in $(seq 1 60); do [ -S "$TG_DISC/ipc.sock" ] && break; sleep 0.1; done
sleep 0.4

# Photos through the listener: caption, no caption, and a refused photo.
# append106 is allowed with a caption, append107 allowed with none, and
# append108 refused. The saved files land in telegram-media beside the
# cursor in the state dir, never in the repo.
printf 'append106 append107 append108\n' >"$TELEGRAM_DIR/tgmode"
if tg_wait_cursor 109 \
  && [ -f "$TG_DISC/telegram-media/106-16-stub-caption.jpg" ] \
  && grep -a -qF 'stub-photo-caption-bytes' "$TG_DISC/telegram-media/106-16-stub-caption.jpg" \
  && grep -qF "$TG_DISC/telegram-media/106-16-stub-caption.jpg" "$TELEGRAM_DIR/threads.jsonl" \
  && grep -qF 'explain this diagram please' "$TELEGRAM_DIR/threads.jsonl" \
  && grep -qF '<from:telegram> @duskyelf' "$TELEGRAM_DIR/threads.jsonl"; then
  pass "telegram listener downloads an allowed photo with caption and delivers its path"
else
  fail "telegram listener photo with caption" "threads=$(cat "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null) discord=$(cat "$TELEGRAM_DIR/discord.jsonl" 2>/dev/null) telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl" 2>/dev/null) media=$(ls -l "$TG_DISC/telegram-media" 2>/dev/null) cursor=$(cat "$TG_DISC/telegram-offset.json" 2>/dev/null)"
fi
if [ -f "$TG_DISC/telegram-media/107-17-stub-plain.jpg" ] \
  && grep -a -qF 'stub-photo-plain-bytes' "$TG_DISC/telegram-media/107-17-stub-plain.jpg" \
  && grep -qF "$TG_DISC/telegram-media/107-17-stub-plain.jpg" "$TELEGRAM_DIR/threads.jsonl"; then
  pass "telegram listener delivers an allowed photo with no caption"
else
  fail "telegram listener photo without caption" "threads=$(cat "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null) media=$(ls -l "$TG_DISC/telegram-media" 2>/dev/null)"
fi
if grep -qF 'telegram: @duskyelf: [photo: 106-16-stub-caption.jpg] explain this diagram please' "$TELEGRAM_DIR/discord.jsonl" \
  && grep -qF '"files": ["'"$TG_DISC"'/telegram-media/106-16-stub-caption.jpg"]' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram listener mirrors an allowed photo with sender, caption and file"
else
  fail "telegram listener photo mirror" "discord=$(cat "$TELEGRAM_DIR/discord.jsonl" 2>/dev/null)"
fi
if ! grep -q '"ev": "getFile".*stub-photo-refused' "$TELEGRAM_DIR/telegram.jsonl" \
  && ! ls "$TG_DISC"/telegram-media/*108* >/dev/null 2>&1 \
  && ! grep -qF 'refused photo caption xyzzy' "$TELEGRAM_DIR/threads.jsonl" \
  && ! grep -qF 'refused photo caption xyzzy' "$TELEGRAM_DIR/discord.jsonl" \
  && grep -qF 'telegram: refused chat_id=999 username=@stranger (not in TELEGRAM_ALLOWED_CHAT_IDS)' "$TELEGRAM_DIR/discord.jsonl"; then
  pass "telegram listener refuses a photo with no download and no content"
else
  fail "telegram listener refused photo" "telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl" 2>/dev/null) discord=$(cat "$TELEGRAM_DIR/discord.jsonl" 2>/dev/null) threads=$(cat "$TELEGRAM_DIR/threads.jsonl" 2>/dev/null) media=$(ls "$TG_DISC/telegram-media" 2>/dev/null)"
fi
if tg_cursor_is 109; then
  pass "telegram listener cursor advances exactly once past the photos"
else
  fail "telegram listener photo cursor" "cursor=$(cat "$TG_DISC/telegram-offset.json" 2>/dev/null)"
fi

# Manual peek after the listener: the same photos download again onto the
# same deterministic paths, and the refused photo stays refused.
tg_call updates
if [ $CODE -eq 0 ] && [[ "$OUT" == *"photo_file=106-16-stub-caption.jpg"* \
  && "$OUT" == *"photo_path=$TG_DISC/telegram-media/106-16-stub-caption.jpg"* \
  && "$OUT" == *"caption=explain this diagram please"* \
  && "$OUT" == *"photo_file=107-17-stub-plain.jpg"* \
  && "$OUT" == *"refused update_id=108"* && "$OUT" == *"next_offset=109"* ]] \
  && [[ "$OUT" != *"refused photo caption xyzzy"* ]] \
  && ! grep -q '"ev": "getFile".*stub-photo-refused' "$TELEGRAM_DIR/telegram.jsonl"; then
  pass "telegram updates peek downloads allowed photos and refuses the refused photo"
else
  fail "telegram updates photo peek" "code=$CODE out=$OUT err=$ERR telegram=$(cat "$TELEGRAM_DIR/telegram.jsonl" 2>/dev/null)"
fi

# Manual --offset with the listener cursor present carries the ownership warning.
tg_call updates --offset 101
if [[ "$OUT$ERR" == *"telegram: listener cursor present; --offset confirms updates for every consumer and skips thread delivery"* ]]; then
  pass "telegram updates --offset warns that the listener cursor is present"
else
  fail "telegram updates offset warning" "code=$CODE out=$OUT err=$ERR"
fi

# --- hand the service and the environment back ------------------------------
tg_stubs_stop
unset CUSTOM_TOOLING_TELEGRAM_API TELEGRAM_KEYS CUSTOM_TOOLING_TELEGRAM T3_MCP_URL T3_MCP_BEARER_TOKEN THREADS_NOTIFY_STATE_DIR
if [ -n "$TG_OLD_NOTIFY_DIR" ]; then export THREADS_NOTIFY_STATE_DIR="$TG_OLD_NOTIFY_DIR"; fi
if [ -n "$TG_OLD_HOME" ]; then
  export HOME="$TG_OLD_HOME"
else
  unset HOME
fi
if [ -n "$TG_OLD_T3_URL" ]; then export T3_MCP_URL="$TG_OLD_T3_URL"; fi
if [ -n "$TG_OLD_T3_TOKEN" ]; then export T3_MCP_BEARER_TOKEN="$TG_OLD_T3_TOKEN"; fi
if [ -n "$TG_OLD_TELEGRAM_GATE" ]; then export CUSTOM_TOOLING_TELEGRAM="$TG_OLD_TELEGRAM_GATE"; fi
if [ -n "$TG_OLD_DISCORD_KEYS" ]; then export DISCORD_KEYS="$TG_OLD_DISCORD_KEYS"; fi
if [ -n "$TG_OLD_DISCORD_GATE" ]; then export CUSTOM_TOOLING_DISCORD="$TG_OLD_DISCORD_GATE"; fi
if [ -n "$TG_OLD_DISCORD_API" ]; then export CUSTOM_TOOLING_DISCORD_API="$TG_OLD_DISCORD_API"; fi
if [ -n "$TG_OLD_DISCORD_STATE" ]; then
  export DISCORD_STATE="$TG_OLD_DISCORD_STATE"
else
  unset DISCORD_STATE
fi
export CUSTOM_TOOLING_STATE_DIR="$TMP/state"
restart_service
wait_for_sock || { fail "telegram-service-restore" "no socket after restore"; exit 1; }
rm -rf "$TELEGRAM_DIR"
