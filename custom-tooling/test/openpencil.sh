# openpencil: argv passthrough to the openpencil CLI, local and over a
# fake ssh, against test/stubs/openpencil.ts.
#
# Sourced from test.sh with the other suites. The fake binary is
# $TMP/openpencil/bin/openpencil, a two-line exec into the stub, which
# records every argv in $OPENPENCIL_LOG. The fake ssh records its own argv
# in $OPENPENCIL_SSH_LOG, then runs the remote command string locally with
# the stub directory on PATH, so the target and the quoted command are
# asserted exactly as the tool built them. Nothing here touches a real
# openpencil binary, the network, or asus.

ODIR="$TMP/openpencil"
mkdir -p "$ODIR/bin"
printf '#!/usr/bin/env bash\nexec node "%s" "$@"\n' "$AGENT/custom-tooling/test/stubs/openpencil.ts" >"$ODIR/bin/openpencil"
chmod +x "$ODIR/bin/openpencil"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" >>"$OPENPENCIL_SSH_LOG"\nPATH="$OPENPENCIL_STUB_DIR:$PATH" exec bash -c "${2:-}"\n' >"$ODIR/ssh"
chmod +x "$ODIR/ssh"

export OPENPENCIL_BIN="$ODIR/bin/openpencil"
export OPENPENCIL_LOG="$ODIR/argv.log"
export OPENPENCIL_SSH_LOG="$ODIR/ssh.log"
export OPENPENCIL_STUB_DIR="$ODIR/bin"
unset OPENPENCIL_MODE OPENPENCIL_SSH_BIN OPENPENCIL_SSH_TARGET OPENPENCIL_TIMEOUT

openpencil_env() {
  # The service reads the binary, target and timeout from its own
  # environment, in a state dir of this run's own, never the live one.
  export CUSTOM_TOOLING_STATE_DIR="$TMP/state"
  restart_service
  wait_for_sock || { fail "openpencil-service-restart" "no socket after restart"; exit 1; }
}

op_want() {
  [ -z "${CUSTOM_TOOLING_CASE:-}" ] || [ "$CUSTOM_TOOLING_CASE" = "$1" ]
}

op_reset() {
  : >"$OPENPENCIL_LOG"
  : >"$OPENPENCIL_SSH_LOG"
}

op_call() {
  OUT=$("$CLI" openpencil "$@" 2>"$ODIR/ts.err")
  CODE=$?
  ERR=$(cat "$ODIR/ts.err")
}

op_local() {
  unset OPENPENCIL_MODE OPENPENCIL_SSH_BIN OPENPENCIL_SSH_TARGET OPENPENCIL_TIMEOUT
  export OPENPENCIL_BIN="$ODIR/bin/openpencil"
  openpencil_env
}

op_local

# ---- usage: no args and --help probe the binary, missing binary falls back

if op_want "openpencil no args prints usage"; then
  op_reset
  op_call
  [ "$CODE" -eq 0 ] && [[ "$OUT" == *"absolute paths"* ]] && [[ "$OUT" == *"openpencil stub help"* ]] \
    && pass "openpencil no args prints usage" \
    || fail "openpencil no args prints usage" "code=$CODE out=[$OUT] err=[$ERR]"
fi

if op_want "openpencil --help prints usage"; then
  op_reset
  op_call --help
  [ "$CODE" -eq 0 ] && [[ "$OUT" == *"absolute paths"* ]] && [[ "$OUT" == *"openpencil stub help"* ]] \
    && pass "openpencil --help prints usage" \
    || fail "openpencil --help prints usage" "code=$CODE out=[$OUT] err=[$ERR]"
fi

if op_want "openpencil --help falls back when the binary is missing"; then
  export OPENPENCIL_BIN="$ODIR/nowhere/openpencil"
  openpencil_env
  op_reset
  op_call --help
  [ "$CODE" -eq 0 ] && [[ "$OUT" == *"absolute paths"* ]] && [[ "$OUT" != *"openpencil stub help"* ]] \
    && pass "openpencil --help falls back when the binary is missing" \
    || fail "openpencil --help falls back when the binary is missing" "code=$CODE out=[$OUT] err=[$ERR]"
  op_local
fi

# ---- local passthrough -----------------------------------------------------

if op_want "openpencil info passthrough"; then
  op_reset
  op_call info --json /tmp/test.fig
  [ "$CODE" -eq 0 ] && [[ "$OUT" == *'"ok":true'* ]] && grep -Fxq '["info","--json","/tmp/test.fig"]' "$OPENPENCIL_LOG" \
    && pass "openpencil info passthrough" \
    || fail "openpencil info passthrough" "code=$CODE out=[$OUT] err=[$ERR] log=[$(cat "$OPENPENCIL_LOG")]"
fi

# ---- stdin verbs refused before any spawn ----------------------------------

if op_want "openpencil stdin verbs refused"; then
  op_reset
  op_call info --stdin
  CODE1=$CODE; ERR1="$ERR"
  op_call info --args-file -
  CODE2=$CODE; ERR2="$ERR"
  op_call diff apply -
  CODE3=$CODE; ERR3="$ERR"
  [ "$CODE1" -eq 1 ] && [ "$CODE2" -eq 1 ] && [ "$CODE3" -eq 1 ] \
    && [[ "$ERR1" == *"refused in v1"* ]] && [[ "$ERR2" == *"refused in v1"* ]] && [[ "$ERR3" == *"refused in v1"* ]] \
    && [ ! -s "$OPENPENCIL_LOG" ] \
    && pass "openpencil stdin verbs refused" \
    || fail "openpencil stdin verbs refused" "codes=$CODE1,$CODE2,$CODE3 errs=[$ERR1][$ERR2][$ERR3] log=[$(cat "$OPENPENCIL_LOG")]"
fi

# ---- diff files exit mapping ------------------------------------------------

if op_want "openpencil diff files exit 1 is ok"; then
  op_reset
  op_call diff files /tmp/a.fig /tmp/b.fig
  # Exit 1 passes through, and the answer stays ok: stdout carries the diff
  # and stderr stays empty, where a failure would repeat stdout on stderr.
  [ "$CODE" -eq 1 ] && [[ "$OUT" == *'"differ":true'* ]] && [ -z "$ERR" ] \
    && pass "openpencil diff files exit 1 is ok" \
    || fail "openpencil diff files exit 1 is ok" "code=$CODE out=[$OUT] err=[$ERR]"
fi

if op_want "openpencil diff files exit 2 fails"; then
  export OPENPENCIL_MODE=exit2
  openpencil_env
  op_reset
  op_call diff files /tmp/a.fig /tmp/b.fig
  [ "$CODE" -eq 2 ] && [[ "$ERR" == *"stub failure"* ]] \
    && pass "openpencil diff files exit 2 fails" \
    || fail "openpencil diff files exit 2 fails" "code=$CODE out=[$OUT] err=[$ERR]"
  op_local
fi

# ---- missing binary ----------------------------------------------------------

if op_want "openpencil missing binary refused"; then
  export OPENPENCIL_BIN="$ODIR/nowhere/openpencil"
  openpencil_env
  op_call info --json /tmp/test.fig
  [ "$CODE" -eq 1 ] && [[ "$ERR" == *"did not start"* ]] && [[ "$ERR" == *"nowhere/openpencil"* ]] \
    && pass "openpencil missing binary refused" \
    || fail "openpencil missing binary refused" "code=$CODE out=[$OUT] err=[$ERR]"
  op_local
fi

# ---- ssh mode: target and one quoted remote command -------------------------

if op_want "openpencil ssh mode quotes the remote command"; then
  export OPENPENCIL_SSH_TARGET="duskyelf@asus"
  export OPENPENCIL_SSH_BIN="$ODIR/ssh"
  openpencil_env
  op_reset
  op_call info --json "/tmp/it's a.fig"
  SSH_TARGET_LINE=$(sed -n 1p "$OPENPENCIL_SSH_LOG")
  SSH_REMOTE_LINE=$(sed -n 2p "$OPENPENCIL_SSH_LOG")
  EXPECTED_REMOTE="openpencil info --json '/tmp/it'\''s a.fig'"
  [ "$CODE" -eq 0 ] && [ "$SSH_TARGET_LINE" = "duskyelf@asus" ] && [ "$SSH_REMOTE_LINE" = "$EXPECTED_REMOTE" ] \
    && grep -Fxq '["info","--json","/tmp/it'\''s a.fig"]' "$OPENPENCIL_LOG" \
    && pass "openpencil ssh mode quotes the remote command" \
    || fail "openpencil ssh mode quotes the remote command" "code=$CODE out=[$OUT] err=[$ERR] target=[$SSH_TARGET_LINE] remote=[$SSH_REMOTE_LINE] log=[$(cat "$OPENPENCIL_LOG")]"
  op_local
fi

# ---- timeout kills the child -------------------------------------------------

if op_want "openpencil timeout fires"; then
  export OPENPENCIL_MODE=sleep
  export OPENPENCIL_TIMEOUT=1
  openpencil_env
  START=$(date +%s)
  op_call info --json /tmp/test.fig
  ELAPSED=$(( $(date +%s) - START ))
  [ "$CODE" -eq 1 ] && [[ "$ERR" == *"timed out after 1 seconds"* ]] && [ "$ELAPSED" -lt 5 ] \
    && pass "openpencil timeout fires" \
    || fail "openpencil timeout fires" "code=$CODE elapsed=$ELAPSED out=[$OUT] err=[$ERR]"
  op_local
fi

# ---- leave the environment as the next suite expects it ---------------------

unset OPENPENCIL_BIN OPENPENCIL_LOG OPENPENCIL_MODE OPENPENCIL_SSH_BIN OPENPENCIL_SSH_LOG OPENPENCIL_SSH_TARGET OPENPENCIL_STUB_DIR OPENPENCIL_TIMEOUT
openpencil_env

[ "$FAIL" -eq 0 ]
