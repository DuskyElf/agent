# playwright: argv mapping to the playwright-cli binary against
# test/stubs/playwright-cli.ts. The screenshot happy case calls the
# service socket directly, because the image field is the deliverable
# and the CLI drops it. It asserts the base64 decodes to the stub png
# bytes, the way the removed see suite did.
#
# Sourced from test.sh with the other suites. The fake binary is
# $TMP/playwright/bin/playwright-cli, a two-line exec into the stub,
# which records every argv in $PLAYWRIGHT_STUB_LOG.
# PLAYWRIGHT_SCREENSHOT_DIR points at a temp dir in every case. Nothing
# here touches a real browser, the network, or a live playwright-cli.

PW_TMP="$TMP/playwright"
mkdir -p "$PW_TMP/bin"
printf '#!/usr/bin/env bash\nexec node "%s" "$@"\n' "$AGENT/custom-tooling/test/stubs/playwright-cli.ts" >"$PW_TMP/bin/playwright-cli"
chmod +x "$PW_TMP/bin/playwright-cli"
printf '\211PNG\r\n\032\nplaywright-stub-png\n' >"$PW_TMP/expected.png"

export PLAYWRIGHT_CLI_BIN="$PW_TMP/bin/playwright-cli"
export PLAYWRIGHT_STUB_LOG="$PW_TMP/argv.log"
export PLAYWRIGHT_SCREENSHOT_DIR="$PW_TMP/out"
unset PLAYWRIGHT_STUB_MODE PLAYWRIGHT_TIMEOUT PLAYWRIGHT_CLI_EXECUTABLE_PATH PLAYWRIGHT_CLI_SHOW_HOST

pw_env() {
  # The service reads the binary, timeout and dirs from its own
  # environment, in a state dir of this run's own, never the live one.
  export CUSTOM_TOOLING_STATE_DIR="$TMP/state"
  restart_service
  wait_for_sock || { fail "playwright-service-restart" "no socket after restart"; exit 1; }
}

pw_want() {
  [ -z "${CUSTOM_TOOLING_CASE:-}" ] || [ "$CUSTOM_TOOLING_CASE" = "$1" ]
}

pw_reset() {
  : >"$PLAYWRIGHT_STUB_LOG"
}

pw_call() {
  OUT=$("$CLI" playwright "$@" 2>"$PW_TMP/ts.err")
  CODE=$?
  ERR=$(cat "$PW_TMP/ts.err")
}

pw_raw_call() {
  # One playwright call over the service socket, argv as an array.
  # PW_IMG_OK is yes when ok is true, the mime type is image/png and
  # the base64 data decodes to the expected stub png. PW_PATH and
  # PW_SIZE come from the text line.
  local req
  req=$(python3 -c 'import json,sys; sys.stdout.write(json.dumps({"args":["playwright"]+sys.argv[1:]}))' "$@")
  OUT=$(printf '%s\n' "$req" | node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{import("net").then(({default:net})=>{const s=net.createConnection(process.env.CT_SOCK);s.on("connect",()=>s.write(b));s.on("data",d=>{process.stdout.write(d);s.end()});s.on("error",e=>{process.stderr.write(e.message);process.exit(1)})})})' 2>"$PW_TMP/ts.err")
  CODE=$?
  ERR=$(cat "$PW_TMP/ts.err")
  PW_IMG_OK=no; PW_PATH=""; PW_SIZE=""; PW_TEXT=""
  if [ "$CODE" -eq 0 ]; then
    eval "$(printf '%s' "$OUT" | python3 -c '
import json,sys,base64
try:
    d=json.load(sys.stdin)
except Exception:
    d={}
img=d.get("image") or {}
text=d.get("text") or ""
first=text.splitlines()[0] if text.splitlines() else ""
path=size=""
if " (" in first and first.endswith(" bytes)"):
    path,rest=first.rsplit(" (",1); size=rest[:-len(" bytes)")]
try:
    decoded=base64.b64decode(img.get("data",""),validate=True)
except Exception:
    decoded=b""
expected=open(sys.argv[1],"rb").read()
ok=(d.get("ok") is True and img.get("mimeType")=="image/png" and decoded==expected)
print("PW_IMG_OK="+("yes" if ok else "no"))
print("PW_PATH="+path)
print("PW_SIZE="+size)
' "$PW_TMP/expected.png")"
    PW_TEXT=$(printf '%s' "$OUT" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("text") or "")')
  fi
}

pw_local() {
  unset PLAYWRIGHT_STUB_MODE PLAYWRIGHT_TIMEOUT PLAYWRIGHT_CLI_EXECUTABLE_PATH PLAYWRIGHT_CLI_SHOW_HOST
  export PLAYWRIGHT_CLI_BIN="$PW_TMP/bin/playwright-cli"
  export PLAYWRIGHT_SCREENSHOT_DIR="$PW_TMP/out"
  pw_env
}

pw_local

# ---- help and no args -----------------------------------------------------

if pw_want "playwright --help prints usage"; then
  pw_reset
  pw_call --help
  [ "$CODE" -eq 0 ] && [[ "$OUT" == *"usage: playwright"* ]] && [[ "$OUT" == *"playwright-cli stub help"* ]] \
    && pass "playwright --help prints usage" \
    || fail "playwright --help prints usage" "code=$CODE out=[$OUT] err=[$ERR]"
fi

if pw_want "playwright --help falls back when the binary is missing"; then
  export PLAYWRIGHT_CLI_BIN="$PW_TMP/nowhere/playwright-cli"
  pw_env
  pw_call --help
  [ "$CODE" -eq 0 ] && [[ "$OUT" == *"usage: playwright"* ]] && [[ "$OUT" != *"playwright-cli stub help"* ]] \
    && pass "playwright --help falls back when the binary is missing" \
    || fail "playwright --help falls back when the binary is missing" "code=$CODE out=[$OUT] err=[$ERR]"
  pw_local
fi

# ---- core verbs ---------------------------------------------------------------

if pw_want "playwright open and session passthrough"; then
  pw_reset
  pw_call open https://ui-skills.com
  CODE1=$CODE; OUT1="$OUT"
  pw_call --session work open https://example.com
  [ "$CODE1" -eq 0 ] && [ "$CODE" -eq 0 ] \
    && grep -Fxq '["-s=default","open","https://ui-skills.com"]' "$PLAYWRIGHT_STUB_LOG" \
    && grep -Fxq '["-s=work","open","https://example.com"]' "$PLAYWRIGHT_STUB_LOG" \
    && pass "playwright open and session passthrough" \
    || fail "playwright open and session passthrough" "codes=$CODE1,$CODE out1=[$OUT1] err=[$ERR] log=[$(cat "$PLAYWRIGHT_STUB_LOG")]"
fi

if pw_want "playwright snapshot click type eval passthrough"; then
  pw_reset
  pw_call snapshot
  CODE1=$CODE; OUT1="$OUT"
  pw_call click e5
  CODE2=$CODE
  pw_call type e5 hello world
  CODE3=$CODE
  pw_call eval document.title
  [ "$CODE1" -eq 0 ] && [ "$CODE2" -eq 0 ] && [ "$CODE3" -eq 0 ] && [ "$CODE" -eq 0 ] \
    && [[ "$OUT1" == *"[ref=e1]"* ]] \
    && grep -Fxq '["-s=default","snapshot"]' "$PLAYWRIGHT_STUB_LOG" \
    && grep -Fxq '["-s=default","click","e5"]' "$PLAYWRIGHT_STUB_LOG" \
    && grep -Fxq '["-s=default","fill","e5","hello world"]' "$PLAYWRIGHT_STUB_LOG" \
    && grep -Fxq '["-s=default","eval","document.title"]' "$PLAYWRIGHT_STUB_LOG" \
    && pass "playwright snapshot click type eval passthrough" \
    || fail "playwright snapshot click type eval passthrough" "codes=$CODE1,$CODE2,$CODE3,$CODE out1=[$OUT1] err=[$ERR] log=[$(cat "$PLAYWRIGHT_STUB_LOG")]"
fi

if pw_want "playwright list and close passthrough"; then
  pw_reset
  pw_call list
  CODE1=$CODE; OUT1="$OUT"
  pw_call --session work close
  [ "$CODE1" -eq 0 ] && [ "$CODE" -eq 0 ] \
    && grep -Fxq '["list"]' "$PLAYWRIGHT_STUB_LOG" \
    && grep -Fxq '["-s=work","close"]' "$PLAYWRIGHT_STUB_LOG" \
    && pass "playwright list and close passthrough" \
    || fail "playwright list and close passthrough" "codes=$CODE1,$CODE out1=[$OUT1] err=[$ERR] log=[$(cat "$PLAYWRIGHT_STUB_LOG")]"
fi

# ---- screenshot -----------------------------------------------------------------

if pw_want "playwright screenshot returns the png as an image"; then
  pw_reset
  rm -rf "$PW_TMP/out"
  pw_raw_call screenshot
  PW_FILE_OK=no
  [ -n "$PW_PATH" ] && [ -f "$PW_PATH" ] && cmp -s "$PW_TMP/expected.png" "$PW_PATH" && PW_FILE_OK=yes
  PW_FILE_SIZE=$(stat -c %s "$PW_PATH" 2>/dev/null || echo none)
  [ "$CODE" -eq 0 ] && [ "$PW_IMG_OK" = yes ] && [ "$PW_FILE_OK" = yes ] \
    && [ "$PW_SIZE" = "$PW_FILE_SIZE" ] && [[ "$PW_TEXT" == "$PW_PATH ($PW_FILE_SIZE bytes)" ]] \
    && grep -Fq '"screenshot"' "$PLAYWRIGHT_STUB_LOG" \
    && grep -Fq -- "--filename=$PW_PATH" "$PLAYWRIGHT_STUB_LOG" \
    && pass "playwright screenshot returns the png as an image" \
    || fail "playwright screenshot returns the png as an image" "code=$CODE out=[$OUT] err=[$ERR] img_ok=[$PW_IMG_OK] file_ok=[$PW_FILE_OK] size=[$PW_SIZE/$PW_FILE_SIZE] log=[$(cat "$PLAYWRIGHT_STUB_LOG")]"
fi

if pw_want "playwright screenshot refuses bytes that are not a png"; then
  export PLAYWRIGHT_STUB_MODE=boguspng
  export PLAYWRIGHT_SCREENSHOT_DIR="$PW_TMP/out-bogus"
  pw_env
  pw_reset
  pw_call screenshot
  PW_LEFT=no
  [ -d "$PW_TMP/out-bogus" ] && [ -n "$(ls -A "$PW_TMP/out-bogus" 2>/dev/null)" ] && PW_LEFT=yes
  [ "$CODE" -eq 1 ] && [[ "$ERR" == *"not a png"* ]] && [[ "$ERR" == *"bad png signature"* ]] && [ "$PW_LEFT" = no ] \
    && pass "playwright screenshot refuses bytes that are not a png" \
    || fail "playwright screenshot refuses bytes that are not a png" "code=$CODE out=[$OUT] err=[$ERR] left=[$PW_LEFT]"
  pw_local
fi

# ---- show -------------------------------------------------------------------------

if pw_want "playwright show returns the dashboard url"; then
  pw_reset
  pw_call show --port 9223
  [ "$CODE" -eq 0 ] && [[ "$OUT" == *"playwright dashboard: http://127.0.0.1:9223"* ]] \
    && grep -Fxq '["show","--port=9223","--host=127.0.0.1"]' "$PLAYWRIGHT_STUB_LOG" \
    && pass "playwright show returns the dashboard url" \
    || fail "playwright show returns the dashboard url" "code=$CODE out=[$OUT] err=[$ERR] log=[$(cat "$PLAYWRIGHT_STUB_LOG")]"
fi

# ---- refusals ------------------------------------------------------------------------

if pw_want "playwright refusals spawn nothing"; then
  pw_reset
  pw_call open https://example.com --headed
  CODE1=$CODE; ERR1="$ERR"
  pw_call --session "../evil" open https://example.com
  CODE2=$CODE; ERR2="$ERR"
  pw_call --session=-evil open https://example.com
  CODE3=$CODE; ERR3="$ERR"
  pw_call frobnicate
  CODE4=$CODE; ERR4="$ERR"
  pw_call click
  CODE5=$CODE; ERR5="$ERR"
  pw_call click "-x"
  CODE6=$CODE; ERR6="$ERR"
  [ "$CODE1" -eq 1 ] && [ "$CODE2" -eq 1 ] && [ "$CODE3" -eq 1 ] \
    && [ "$CODE4" -eq 1 ] && [ "$CODE5" -eq 1 ] && [ "$CODE6" -eq 1 ] \
    && [[ "$ERR2" == *"bad session name"* ]] && [[ "$ERR4" == *"unknown verb"* ]] \
    && [ ! -s "$PLAYWRIGHT_STUB_LOG" ] \
    && pass "playwright refusals spawn nothing" \
    || fail "playwright refusals spawn nothing" "codes=$CODE1,$CODE2,$CODE3,$CODE4,$CODE5,$CODE6 errs=[$ERR1][$ERR2][$ERR3][$ERR4][$ERR5][$ERR6] log=[$(cat "$PLAYWRIGHT_STUB_LOG")]"
fi

if pw_want "playwright stdin refused"; then
  pw_reset
  OUT=$(printf '%s\n' '{"args":["playwright","open","https://example.com"],"stdin":"hi"}' | node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{import("net").then(({default:net})=>{const s=net.createConnection(process.env.CT_SOCK);s.on("connect",()=>s.write(b));s.on("data",d=>{process.stdout.write(d);s.end()})})})')
  [[ "$OUT" == *'"ok":false'* ]] && [[ "$OUT" == *"stdin is refused"* ]] && [ ! -s "$PLAYWRIGHT_STUB_LOG" ] \
    && pass "playwright stdin refused" \
    || fail "playwright stdin refused" "out=[$OUT] log=[$(cat "$PLAYWRIGHT_STUB_LOG")]"
fi

if pw_want "playwright bad timeout refused"; then
  export PLAYWRIGHT_TIMEOUT=abc
  pw_env
  pw_reset
  pw_call open https://example.com
  [ "$CODE" -eq 1 ] && [[ "$ERR" == *"bad PLAYWRIGHT_TIMEOUT"* ]] && [ ! -s "$PLAYWRIGHT_STUB_LOG" ] \
    && pass "playwright bad timeout refused" \
    || fail "playwright bad timeout refused" "code=$CODE out=[$OUT] err=[$ERR] log=[$(cat "$PLAYWRIGHT_STUB_LOG")]"
  pw_local
fi

# ---- failure mapping -------------------------------------------------------------------

if pw_want "playwright failure passes the cli text and code through"; then
  export PLAYWRIGHT_STUB_MODE=exit2
  pw_env
  pw_reset
  pw_call open https://example.com
  [ "$CODE" -eq 2 ] && [[ "$ERR" == *"stub failure"* ]] \
    && pass "playwright failure passes the cli text and code through" \
    || fail "playwright failure passes the cli text and code through" "code=$CODE out=[$OUT] err=[$ERR]"
  pw_local
fi

if pw_want "playwright missing binary refused"; then
  export PLAYWRIGHT_CLI_BIN="$PW_TMP/nowhere/playwright-cli"
  pw_env
  pw_call open https://example.com
  [ "$CODE" -eq 1 ] && [[ "$ERR" == *"did not start"* ]] && [[ "$ERR" == *"nowhere/playwright-cli"* ]] \
    && pass "playwright missing binary refused" \
    || fail "playwright missing binary refused" "code=$CODE out=[$OUT] err=[$ERR]"
  pw_local
fi

if pw_want "playwright timeout fires"; then
  export PLAYWRIGHT_STUB_MODE=sleep
  export PLAYWRIGHT_TIMEOUT=1
  pw_env
  START=$(date +%s)
  pw_call open https://example.com
  ELAPSED=$(( $(date +%s) - START ))
  [ "$CODE" -eq 1 ] && [[ "$ERR" == *"timed out after 1 seconds"* ]] && [ "$ELAPSED" -lt 5 ] \
    && pass "playwright timeout fires" \
    || fail "playwright timeout fires" "code=$CODE elapsed=$ELAPSED out=[$OUT] err=[$ERR]"
  pw_local
fi

# ---- leave the environment as the next suite expects it --------------------------------

unset PLAYWRIGHT_CLI_BIN PLAYWRIGHT_CLI_EXECUTABLE_PATH PLAYWRIGHT_CLI_SHOW_HOST PLAYWRIGHT_SCREENSHOT_DIR PLAYWRIGHT_STUB_LOG PLAYWRIGHT_STUB_MODE PLAYWRIGHT_TIMEOUT
pw_env

[ "$FAIL" -eq 0 ]
