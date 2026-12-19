#!/usr/bin/env bash
# Self-test for the jail-tools Pi extension. Creates every key, agent, sshd,
# repo and worktree it needs in one temp dir and deletes them on exit. It never
# touches the live agent home, the GCR agent socket, or a systemd unit.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
PI=$(ls -d /nix/store/*-pi-coding-agent-1.10.0/lib/node_modules/pi-monorepo 2>/dev/null | head -1)
if [ -z "$PI" ]; then echo "pi 1.10 package not found in nix store" >&2; exit 2; fi

BWRAP=${JAIL_TOOLS_BWRAP:-$(command -v bwrap || echo /nix/store/6ilvnj7fp3gpgsigkxa23bnvxnxbl0d9-bubblewrap-0.13.1/bin/bwrap)}
NODE_BIN=${JAIL_TOOLS_NODE:-$(readlink -f "$(command -v node)")}
SSHD=/run/current-system/sw/bin/sshd

PASS=0
FAIL=0
TMP=""
SSHD_PID=""
SHARED_AGENT_PID=""

pass() { PASS=$((PASS + 1)); printf 'ok %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL %s\n  %s\n' "$1" "$2"; }
has() { grep -qF -- "$2" "$1"; }

cleanup() {
  if [ -n "$SSHD_PID" ] && kill -0 "$SSHD_PID" 2>/dev/null; then kill "$SSHD_PID" 2>/dev/null; fi
  if [ -n "$SHARED_AGENT_PID" ]; then SSH_AUTH_SOCK="$TMP/shared-agent.sock" ssh-agent -k >/dev/null 2>&1; fi
  if [ -n "$TMP" ]; then rm -rf "$TMP"; fi
}
trap cleanup EXIT

TMP=$(mktemp -d /tmp/jail-tools-test.XXXXXX)
RUN="$TMP/run"
mkdir -p "$RUN/node_modules/@earendil-works"
cp "$HERE/index.ts" "$HERE/host.ts" "$HERE/daemon.ts" "$HERE/jail-path.ts" "$RUN/"
ln -sfn "$PI" "$RUN/node_modules/@earendil-works/pi-coding-agent"

export JAIL_TOOLS_BWRAP="$BWRAP"
export JAIL_TOOLS_NODE="$NODE_BIN"
export JAIL_TEST_SECRET="not-a-real-secret"
export JT_RUN_DIR="$RUN"
export JT_BOT_TOKEN_ENV="JT_TEST_BOT_TOKEN"
export JAIL_TOOLS_BOT_TOKEN_ENV="JT_TEST_BOT_TOKEN"

# Host-only marker and an outside directory the jail must not see.
mkdir -p "$TMP/local-only" "$TMP/outside"
printf 'HOST_ONLY_SENTINEL\n' > "$TMP/local-only/host-only.txt"
printf 'OUTSIDE_SENTINEL\n' > "$TMP/outside/marker.txt"
export JT_MARKER="$TMP/local-only/host-only.txt"
export JT_OUTSIDE="$TMP/outside"

# Standalone scratch repo with one commit, so git and SSH push have real data.
mkdir -p "$TMP/scratch"
git -C "$TMP/scratch" init -q -b main
git -C "$TMP/scratch" config user.email test@example.invalid
git -C "$TMP/scratch" config user.name Test
git -C "$TMP/scratch" config commit.gpgsign false
printf 'init\n' > "$TMP/scratch/f.txt"
ln -sfn /var/jail-escape "$TMP/scratch/escape-link"
git -C "$TMP/scratch" add f.txt
git -C "$TMP/scratch" commit -q -m init

# Throwaway keys. One has no passphrase (dedicated agent path), one is
# passphrase protected (the documented fallback path). No real key is read.
ssh-keygen -q -t ed25519 -N '' -f "$TMP/client_key"
ssh-keygen -q -t ed25519 -N 'testphrase' -f "$TMP/protected_key"
cp "$TMP/client_key.pub" "$TMP/authorized_keys"

# A throwaway shared agent, so the fallback test never touches the live socket.
eval "$(ssh-agent -s -a "$TMP/shared-agent.sock")" >/dev/null 2>&1
SHARED_AGENT_PID="set"
ssh-add "$TMP/client_key" >/dev/null 2>&1
export JAIL_TOOLS_SHARED_AGENT_SOCKET="$TMP/shared-agent.sock"

# Local SSH server on a free high port with a bare remote.
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
ssh-keygen -q -t ed25519 -N '' -f "$TMP/host_key"
cat > "$TMP/sshd_config" <<EOF
Port $PORT
ListenAddress 127.0.0.1
HostKey $TMP/host_key
PidFile $TMP/sshd.pid
AuthorizedKeysFile $TMP/authorized_keys
StrictModes no
UsePAM no
PasswordAuthentication no
PubkeyAuthentication yes
KbdInteractiveAuthentication no
EOF
git init -q --bare "$TMP/remote.git"
"$SSHD" -f "$TMP/sshd_config" -D -e >"$TMP/sshd.log" 2>&1 &
SSHD_PID=$!
for _ in $(seq 1 50); do grep -qi listening "$TMP/sshd.log" 2>/dev/null && break; sleep 0.1; done
if ! kill -0 "$SSHD_PID" 2>/dev/null; then fail "sshd-start" "server died: $(head -3 "$TMP/sshd.log")"; exit 1; fi

URL="ssh://$(whoami)@127.0.0.1:$PORT$TMP/remote.git"
export JT_SSH_PORT="$PORT"
export JT_REMOTE_URL="$URL"
export JAIL_TOOLS_SSH_KEYS="$TMP/client_key"
export JAIL_TOOLS_PASSTHROUGH_CWD="$TMP/botdir"
mkdir -p "$TMP/botdir"
ln -sfn "$TMP/botdir" "$TMP/botlink"

# --- Pi discovery loads the installed layout --------------------------------
mkdir -p "$TMP/agent" "$TMP/discovery/node_modules/@earendil-works"
ln -sfn "$PI" "$TMP/discovery/node_modules/@earendil-works/pi-coding-agent"
cat > "$TMP/discovery/check.mjs" <<'EOF'
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
const result = await discoverAndLoadExtensions([], process.cwd(), process.env.JT_AGENT_DIR);
const paths = (result.extensions || []).map((e) => e?.path || "");
console.log(paths.join("\n"));
EOF
OUT="$TMP/discovery.out"
( cd "$REPO" && JT_AGENT_DIR="$TMP/agent" node "$TMP/discovery/check.mjs" ) >"$OUT" 2>&1
has "$OUT" "$HERE/index.ts" && pass "Pi discovers the installed extension" || fail "Pi discovery" "$(cat "$OUT")"

# --- jailed core, dedicated agent, grep, jobs and SSH push -------------------
OUT="$TMP/main.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" main ) >"$OUT" 2>&1
has "$OUT" "read private key: jail-tools: confinement error in jail" && pass "private key read is a policy error" || fail "private key policy" "$(grep -m1 'read private key' "$OUT")"
has "$OUT" "read outside marker: jail-tools: confinement error in jail" && pass "outside read is a policy error" || fail "outside read policy" "$(grep -m1 'read outside marker' "$OUT")"
has "$OUT" "grep outside: jail-tools: confinement error in jail" && pass "grep outside is a policy error" || fail "grep outside policy" "$(grep -m1 'grep outside' "$OUT")"
has "$OUT" "find outside: jail-tools: confinement error in jail" && pass "find outside is a policy error" || fail "find outside policy" "$(grep -m1 'find outside' "$OUT")"
has "$OUT" "symlink escape: jail-tools: confinement error in jail" && pass "symlink escape is a policy error" || fail "symlink escape" "$(grep -m1 'symlink escape' "$OUT")"
has "$OUT" "symlink child escape: jail-tools: confinement error in jail" && pass "child below escaping symlink is refused" || fail "symlink child" "$(grep -m1 'symlink child escape' "$OUT")"
has "$OUT" "agent mode: dedicated" && pass "dedicated agent used" || fail "dedicated agent" "$(grep -m1 'agent mode' "$OUT")"
AGENT_SOCK=$(grep -m1 'agent socket:' "$OUT" | sed 's/agent socket: //')
case "$AGENT_SOCK" in /run/jail-tools/*) pass "agent socket is per-session" ;; *) fail "agent socket" "got $AGENT_SOCK" ;; esac
has "$OUT" "dedicated identities: 1" && pass "agent holds exactly one key" || fail "agent key count" "$(grep -m1 'dedicated identities' "$OUT")"
has "$OUT" "host secret: NO_LEAK" && pass "host env is clean" || fail "host env" "$(grep -m1 'host secret' "$OUT")"
has "$OUT" "edit: Successfully replaced 1 block" && pass "write and edit go through the daemon" || fail "write edit" "$(grep -m1 'edit:' "$OUT")"
has "$OUT" "read back: beta" && pass "edited file reads back" || fail "read back" "$(grep -m1 'read back' "$OUT")"
has "$OUT" "grep hit: ops.txt:1: beta" && pass "daemon grep finds a line" || fail "daemon grep" "$(grep -m1 'grep hit' "$OUT")"
has "$OUT" "grep none: No matches found" && pass "daemon grep reports no matches" || fail "grep none" "$(grep -m1 'grep none' "$OUT")"
has "$OUT" "grep ignoreCase: ops.txt:1: beta" && pass "daemon grep honors ignoreCase" || fail "grep ignoreCase" "$(grep -m1 'grep ignoreCase' "$OUT")"
has "$OUT" "find hit: ops.txt" && pass "find goes through the daemon" || fail "find" "$(grep -m1 'find hit' "$OUT")"
has "$OUT" "guest ssh files: client_key.pub,known_hosts" && pass "only public ssh files are bound" || fail "guest ssh" "$(grep -m1 'guest ssh files' "$OUT")"
has "$OUT" "bg start: started" && pass "background job starts" || fail "bg start" "$(grep -m1 'bg start' "$OUT")"
grep -q 'bg check: ALIVE' "$OUT" && pass "background job survives to next call" || fail "bg survival" "$(grep -m1 'bg check' "$OUT")"
CAP_N=$(grep -m1 'cap rejections:' "$OUT" | awk '{print $3}')
[ "${CAP_N:-0}" -ge 5 ] && pass "background job counts toward cap ($CAP_N)" || fail "job cap" "$(grep -m1 'cap rejections' "$OUT")"
has "$OUT" "user_bash output: /workspace" && pass "bang commands run jailed" || fail "user_bash" "$(grep -m1 'user_bash output' "$OUT")"
has "$OUT" "user_bash exit: 0" && pass "bang command exits cleanly" || fail "user_bash exit" "$(grep -m1 'user_bash exit' "$OUT")"
has "$OUT" "abort: aborted" && pass "abort stops a running command" || fail "abort" "$(grep -m1 'abort' "$OUT")"
has "$OUT" 'abort stream: "first\n"' && pass "streamed output survives abort" || fail "abort stream" "$(grep -m1 'abort stream' "$OUT")"
has "$OUT" "To ssh://" && pass "SSH push path connects" || fail "ssh push" "$(grep -m1 'push output' "$OUT")"
has "$OUT" "HEAD -> main" && pass "dry-run push reports the ref" || fail "push ref" "$(grep -m1 'push output' "$OUT")"
has "$OUT" "push exit: 0" && pass "dry-run push exits zero" || fail "push exit" "$(grep -m1 'push exit' "$OUT")"
has "$OUT" "shutdown complete" && pass "jail shuts down cleanly" || fail "shutdown" "$(tail -2 "$OUT")"
if [ -z "$(git --git-dir="$TMP/remote.git" show-ref 2>/dev/null)" ]; then pass "dry-run push wrote no remote refs"; else fail "dry-run wrote" "$(git --git-dir="$TMP/remote.git" show-ref)"; fi
if ! pgrep -f "daemon.ts $TMP" >/dev/null 2>&1; then pass "no daemon left after shutdown"; else fail "daemon leak" "daemon still running"; fi
if [ -f "$TMP/scratch/bg.pid" ] && kill -0 "$(cat "$TMP/scratch/bg.pid")" 2>/dev/null; then fail "bg cleanup" "background sleep survived shutdown"; else pass "background job dies on shutdown"; fi

# --- linked worktree is refused with a clear error ---------------------------
mkdir -p "$TMP/mainwork"
git -C "$TMP/mainwork" init -q -b main
git -C "$TMP/mainwork" config user.email test@example.invalid
git -C "$TMP/mainwork" config user.name Test
printf 'x\n' > "$TMP/mainwork/f"
git -C "$TMP/mainwork" add f && git -C "$TMP/mainwork" -c commit.gpgsign=false commit -q -m init
git -C "$TMP/mainwork" worktree add -q "$TMP/linked" -b linked
OUT="$TMP/worktree.out"
( cd "$TMP/linked" && node "$HERE/test/harness.mjs" worktree ) >"$OUT" 2>&1
has "$OUT" "jail-tools: confinement error in jail" && pass "worktree refused with policy error" || fail "worktree policy" "$(cat "$OUT")"
has "$OUT" "linked git worktree at" && pass "worktree names the problem" || fail "worktree detail" "$(cat "$OUT")"
has "$OUT" "common git dir $TMP/mainwork/.git outside" && pass "worktree names the common dir" || fail "worktree common dir" "$(cat "$OUT")"
if ! has "$OUT" "gitfile does not point"; then pass "no broken gitfile error"; else fail "gitfile error" "$(cat "$OUT")"; fi

# --- passphrase fallback ----------------------------------------------------
OUT="$TMP/fallback.out"
cd "$TMP/scratch" && JAIL_TOOLS_SSH_KEYS="$TMP/protected_key" node "$HERE/test/harness.mjs" fallback >"$OUT" 2>&1
has "$OUT" "agent mode: shared-fallback" && pass "passphrase key falls back" || fail "fallback mode" "$(cat "$OUT")"
has "$OUT" "passphrase-protected key" && pass "warning names the exact limit" || fail "fallback limit" "$(cat "$OUT")"
has "$OUT" "warning: jail-tools:" && pass "fallback warning is reported" || fail "fallback warning" "$(cat "$OUT")"

# --- passthrough needs canonical cwd and the token ---------------------------
OUT="$TMP/passthrough.out"
( cd "$TMP/botlink" && JT_TOKEN_VALUE=present node "$HERE/test/harness.mjs" passthrough ) >"$OUT" 2>&1
has "$OUT" "marker: HOST_ONLY_SENTINEL" && pass "realpath passthrough reads host files" || fail "passthrough marker" "$(cat "$OUT")"
has "$OUT" "user_bash local: true" && pass "passthrough bang stays local" || fail "passthrough bang" "$(cat "$OUT")"
has "$OUT" "passthrough flag: true" && pass "symlink resolves to the bot home" || fail "passthrough symlink" "$(cat "$OUT")"
OUT="$TMP/gate.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" gate ) >"$OUT" 2>&1
has "$OUT" "passthrough flag: false" && pass "no token means no passthrough" || fail "token gate" "$(cat "$OUT")"
has "$OUT" "agent mode: dedicated" && pass "no-token session is jailed" || fail "gated jail" "$(cat "$OUT")"

# --- failed jail never falls back -------------------------------------------
OUT="$TMP/fail.out"
( cd "$TMP/scratch" && JAIL_TOOLS_FORCE_START_FAILURE=1 node "$HERE/test/harness.mjs" fail ) >"$OUT" 2>&1
has "$OUT" "session_start rejected: jail startup failed" && pass "forced failure rejects startup" || fail "forced startup" "$(cat "$OUT")"
has "$OUT" "read rejected: jail startup failed" && pass "failed jail refuses read" || fail "failed read" "$(cat "$OUT")"
has "$OUT" "bash rejected: jail startup failed" && pass "failed jail refuses bash" || fail "failed bash" "$(cat "$OUT")"
if ! has "$OUT" "HOST_ONLY_SENTINEL"; then pass "no local fallback leaked the marker"; else fail "local fallback" "marker read locally"; fi

STATUS=0
[ "$FAIL" -eq 0 ] || STATUS=1
printf '\npass=%d fail=%d assertions=%d exit=%d\n' "$PASS" "$FAIL" "$((PASS + FAIL))" "$STATUS"
exit "$STATUS"
