# see: export the active openpencil document as a png and return it as a
# base64 image beside a short text line, local and over a fake ssh, against
# test/stubs/openpencil.ts. The happy cases call the service socket
# directly, because the image field is the deliverable and the CLI drops
# it. They assert the base64 decodes to the stub png bytes.
#
# Sourced from test.sh with the other suites. The fake binary is
# $TMP/see/bin/openpencil, a two-line exec into the stub, which records
# every argv in $OPENPENCIL_LOG and writes a png signature plus a fixed
# payload to the export -o path. The fake ssh records its own argv in
# $OPENPENCIL_SSH_LOG, then runs the remote command string locally with
# the stub directory on PATH, so a remote export lands under this run's
# $HOME and the cat and rm words are asserted exactly as the tool built
# them. OPENPENCIL_SEE_DIR points at a temp dir in every case. Nothing
# here touches a real openpencil binary, the network, or asus.

SEE_TMP="$TMP/see"
mkdir -p "$SEE_TMP/bin"
printf '#!/usr/bin/env bash\nexec node "%s" "$@"\n' "$AGENT/custom-tooling/test/stubs/openpencil.ts" >"$SEE_TMP/bin/openpencil"
chmod +x "$SEE_TMP/bin/openpencil"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" >>"$OPENPENCIL_SSH_LOG"\nPATH="$OPENPENCIL_STUB_DIR:$PATH" exec bash -c "${2:-}"\n' >"$SEE_TMP/ssh"
chmod +x "$SEE_TMP/ssh"
printf '\211PNG\r\n\032\nopenpencil-stub-png\n' >"$SEE_TMP/expected.png"

export OPENPENCIL_BIN="$SEE_TMP/bin/openpencil"
export OPENPENCIL_LOG="$SEE_TMP/argv.log"
export OPENPENCIL_SSH_LOG="$SEE_TMP/ssh.log"
export OPENPENCIL_STUB_DIR="$SEE_TMP/bin"
export OPENPENCIL_SEE_DIR="$SEE_TMP/out"
unset OPENPENCIL_MODE OPENPENCIL_SSH_BIN OPENPENCIL_SSH_TARGET OPENPENCIL_TIMEOUT

see_env() {
  # The service reads the binary, target, timeout and see dir from its
  # own environment, in a state dir of this run's own, never the live one.
  export CUSTOM_TOOLING_STATE_DIR="$TMP/state"
  restart_service
  wait_for_sock || { fail "see-service-restart" "no socket after restart"; exit 1; }
}

see_want() {
  [ -z "${CUSTOM_TOOLING_CASE:-}" ] || [ "$CUSTOM_TOOLING_CASE" = "$1" ]
}

see_reset() {
  : >"$OPENPENCIL_LOG"
  : >"$OPENPENCIL_SSH_LOG"
}

see_call() {
  OUT=$("$CLI" see "$@" 2>"$SEE_TMP/ts.err")
  CODE=$?
  ERR=$(cat "$SEE_TMP/ts.err")
}

see_raw_call() {
  # One see call over the service socket, argv as an array. Sets globals
  # for the JSON reply in $OUT: SEE_IMG_OK yes when ok is true, the mime
  # type is image/png and the base64 data decodes to the expected stub
  # png, SEE_PATH and SEE_SIZE from the text line, SEE_TEXT the full text.
  local req
  req=$(python3 -c 'import json,sys; sys.stdout.write(json.dumps({"args":["see"]+sys.argv[1:]}))' "$@")
  OUT=$(printf '%s\n' "$req" | node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{import("net").then(({default:net})=>{const s=net.createConnection(process.env.CT_SOCK);s.on("connect",()=>s.write(b));s.on("data",d=>{process.stdout.write(d);s.end()});s.on("error",e=>{process.stderr.write(e.message);process.exit(1)})})})' 2>"$SEE_TMP/ts.err")
  CODE=$?
  ERR=$(cat "$SEE_TMP/ts.err")
  SEE_IMG_OK=no; SEE_PATH=""; SEE_SIZE=""; SEE_TEXT=""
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
print("SEE_IMG_OK="+("yes" if ok else "no"))
print("SEE_PATH="+path)
print("SEE_SIZE="+size)
' "$SEE_TMP/expected.png")"
    SEE_TEXT=$(printf '%s' "$OUT" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("text") or "")')
  fi
}

see_local() {
  unset OPENPENCIL_MODE OPENPENCIL_SSH_BIN OPENPENCIL_SSH_TARGET OPENPENCIL_TIMEOUT
  export OPENPENCIL_BIN="$SEE_TMP/bin/openpencil"
  export OPENPENCIL_SEE_DIR="$SEE_TMP/out"
  see_env
}

see_local

# ---- help prints usage and exports nothing -----------------------------------

if see_want "see --help prints usage"; then
  see_reset
  see_call --help
  [ "$CODE" -eq 0 ] && [[ "$OUT" == *"usage: see [--node <id>] [--page <name>]"* ]] && [ ! -s "$OPENPENCIL_LOG" ] \
    && pass "see --help prints usage" \
    || fail "see --help prints usage" "code=$CODE out=[$OUT] err=[$ERR] log=[$(cat "$OPENPENCIL_LOG")]"
fi

# ---- happy path, local mode ---------------------------------------------------

if see_want "see local export returns the png as an image"; then
  see_reset
  see_raw_call --page "Page 1" --node 1:23
  SEE_FILE_OK=no
  [ -n "$SEE_PATH" ] && [ -f "$SEE_PATH" ] && cmp -s "$SEE_TMP/expected.png" "$SEE_PATH" && SEE_FILE_OK=yes
  SEE_FILE_SIZE=$(stat -c %s "$SEE_PATH" 2>/dev/null || echo none)
  [ "$CODE" -eq 0 ] && [ "$SEE_IMG_OK" = yes ] && [ "$SEE_FILE_OK" = yes ] \
    && [ "$SEE_SIZE" = "$SEE_FILE_SIZE" ] && [[ "$SEE_TEXT" == "$SEE_PATH ($SEE_FILE_SIZE bytes)"* ]] \
    && grep -Fxq '["export","-f","png","-s","1","-o","'"$SEE_PATH"'","--page","Page 1","--node","1:23"]' "$OPENPENCIL_LOG" \
    && pass "see local export returns the png as an image" \
    || fail "see local export returns the png as an image" "code=$CODE out=[$OUT] err=[$ERR] img_ok=[$SEE_IMG_OK] file_ok=[$SEE_FILE_OK] size=[$SEE_SIZE/$SEE_FILE_SIZE] log=[$(cat "$OPENPENCIL_LOG")]"
fi

# ---- happy path, ssh mode ------------------------------------------------------

if see_want "see ssh export fetches and cleans up the remote png"; then
  export OPENPENCIL_SSH_TARGET="duskyelf@asus"
  export OPENPENCIL_SSH_BIN="$SEE_TMP/ssh"
  export OPENPENCIL_SEE_DIR="$SEE_TMP/out-ssh"
  see_env
  see_reset
  see_raw_call
  SEE_BASE=$(basename "$SEE_PATH" 2>/dev/null)
  SEE_FILE_OK=no
  [ -n "$SEE_PATH" ] && [ -f "$SEE_PATH" ] && cmp -s "$SEE_TMP/expected.png" "$SEE_PATH" && SEE_FILE_OK=yes
  SEE_REMOTE_GONE=no
  [ -n "$SEE_BASE" ] && [ ! -e "$HOME/$SEE_BASE" ] && SEE_REMOTE_GONE=yes
  [ "$CODE" -eq 0 ] && [ "$SEE_IMG_OK" = yes ] && [ "$SEE_FILE_OK" = yes ] && [ "$SEE_REMOTE_GONE" = yes ] \
    && grep -Fq 'openpencil export -f png -s 1 -o "$HOME/'"$SEE_BASE"'"' "$OPENPENCIL_SSH_LOG" \
    && grep -Fq 'cat "$HOME/'"$SEE_BASE"'"' "$OPENPENCIL_SSH_LOG" \
    && grep -Fq 'rm -f "$HOME/'"$SEE_BASE"'"' "$OPENPENCIL_SSH_LOG" \
    && pass "see ssh export fetches and cleans up the remote png" \
    || fail "see ssh export fetches and cleans up the remote png" "code=$CODE out=[$OUT] err=[$ERR] img_ok=[$SEE_IMG_OK] file_ok=[$SEE_FILE_OK] base=[$SEE_BASE] remote_gone=[$SEE_REMOTE_GONE] ssh_log=[$(cat "$OPENPENCIL_SSH_LOG")]"
  [ -n "$SEE_BASE" ] && rm -f "$HOME/$SEE_BASE"
  see_local
fi

# ---- export failure passthrough -------------------------------------------------

if see_want "see export failure passes the cli text and code through"; then
  export OPENPENCIL_MODE=discoverfail
  export OPENPENCIL_SEE_DIR="$SEE_TMP/out"
  see_env
  see_reset
  see_call
  [ "$CODE" -eq 3 ] && [[ "$ERR" == *"cannot read discovery file"* ]] \
    && pass "see export failure passes the cli text and code through" \
    || fail "see export failure passes the cli text and code through" "code=$CODE out=[$OUT] err=[$ERR]"
  see_local
fi

# ---- bogus bytes refusal ----------------------------------------------------------

if see_want "see refuses bytes that are not a png"; then
  export OPENPENCIL_MODE=boguspng
  export OPENPENCIL_SEE_DIR="$SEE_TMP/out-bogus"
  see_env
  see_reset
  see_call
  SEE_LEFT=no
  [ -d "$SEE_TMP/out-bogus" ] && [ -n "$(ls -A "$SEE_TMP/out-bogus" 2>/dev/null)" ] && SEE_LEFT=yes
  [ "$CODE" -eq 1 ] && [[ "$ERR" == *"not a png"* ]] && [[ "$ERR" == *"bad png signature"* ]] && [ "$SEE_LEFT" = no ] \
    && pass "see refuses bytes that are not a png" \
    || fail "see refuses bytes that are not a png" "code=$CODE out=[$OUT] err=[$ERR] left=[$SEE_LEFT]"
  see_local
fi

# ---- unknown argument refusal ------------------------------------------------------

if see_want "see refuses unknown arguments"; then
  see_reset
  see_call --bogus
  CODE1=$CODE; ERR1="$ERR"
  see_call --node
  CODE2=$CODE; ERR2="$ERR"
  [ "$CODE1" -eq 1 ] && [ "$CODE2" -eq 1 ] \
    && [[ "$ERR1" == *"usage: see [--node <id>] [--page <name>]"* ]] \
    && [[ "$ERR2" == *"usage: see [--node <id>] [--page <name>]"* ]] \
    && [ ! -s "$OPENPENCIL_LOG" ] \
    && pass "see refuses unknown arguments" \
    || fail "see refuses unknown arguments" "codes=$CODE1,$CODE2 errs=[$ERR1][$ERR2] log=[$(cat "$OPENPENCIL_LOG")]"
fi

# ---- leave the environment as the next suite expects it -----------------------------

unset OPENPENCIL_BIN OPENPENCIL_LOG OPENPENCIL_MODE OPENPENCIL_SEE_DIR OPENPENCIL_SSH_BIN OPENPENCIL_SSH_LOG OPENPENCIL_SSH_TARGET OPENPENCIL_STUB_DIR OPENPENCIL_TIMEOUT
see_env

[ "$FAIL" -eq 0 ]
