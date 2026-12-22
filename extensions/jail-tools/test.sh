#!/usr/bin/env bash
# Self-test for the jail-tools Pi extension. Creates every key, agent, sshd,
# repo and worktree it needs in one temp dir and deletes them on exit. It never
# touches the live agent home, the GCR agent socket, or a systemd unit.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
PI=$(ls -d /nix/store/*-pi-coding-agent-1.10.0/lib/node_modules/pi-monorepo 2>/dev/null | head -1)
if [ -z "$PI" ]; then echo "pi 1.10 package not found in nix store" >&2; exit 2; fi

# The script's own node, for the fixture wrappers it generates. The jail
# itself resolves its node and bwrap from the default Nix profile bin
# dirs and reads no env var for them, so this script sets no tool env
# vars for the harness. Fall back to the profile bins when node is not
# on PATH.
NODE_BIN=$(command -v node || true)
if [ -z "$NODE_BIN" ]; then
  for cand in "$HOME/.nix-profile/bin/node" /run/current-system/sw/bin/node; do
    if [ -x "$cand" ]; then NODE_BIN="$cand"; break; fi
  done
fi
NODE_BIN=$(readlink -f "$NODE_BIN")
SSHD=${SSHD:-$(command -v sshd || echo /run/current-system/sw/bin/sshd)}

PASS=0
FAIL=0
TMP=""
SSHD_PID=""
SHARED_AGENT_PID=""

pass() { PASS=$((PASS + 1)); printf 'ok %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL %s\n  %s\n' "$1" "$2"; }
has() { grep -qF -- "$2" "$1"; }

SHELL_LINK=""
cleanup() {
  if [ -n "$SSHD_PID" ] && kill -0 "$SSHD_PID" 2>/dev/null; then kill "$SSHD_PID" 2>/dev/null; fi
  if [ -n "$SHARED_AGENT_PID" ]; then SSH_AUTH_SOCK="$TMP/shared-agent.sock" ssh-agent -k >/dev/null 2>&1; fi
  if [ -n "$SHELL_LINK" ]; then rm -f $SHELL_LINK; rmdir /run/current-system/sw/bin /run/current-system/sw /run/current-system 2>/dev/null; fi
  if [ -n "$TMP" ]; then rm -rf "$TMP"; fi
}
trap cleanup EXIT

TMP=$(mktemp -d /tmp/jail-tools-test.XXXXXX)
# Hermetic ardia fact: every harness mode except ardiabrowser assumes
# host resolution finds no shared Ardia instance. Without this pin a
# real running shared instance on the test host (CLI on PATH plus its
# data dir) resolves a real fact into those modes, prepending
# /ardia-bin to the guest PATH and binding the live Browse dir and
# socket. The pinned paths do not exist, so the fact is null exactly
# as when no shared instance exists. The ardiabrowser invocation
# below overrides both vars inline with its dummy fixture.
export JAIL_TOOLS_ARDIA_BIN="$TMP/no-ardia-bin/ardia"
export JAIL_TOOLS_ARDIA_DATA_DIR="$TMP/no-ardia-shared"
export JAIL_TOOLS_ARDIA_APP_BIN="$TMP/no-ardia-app/ardia"
RUN="$TMP/run"
mkdir -p "$RUN/node_modules/@earendil-works"
cp "$HERE/index.ts" "$HERE/host.ts" "$HERE/daemon.ts" "$HERE/jail-path.ts" "$HERE/permissions.ts" "$HERE/config.ts" "$HERE/gitbinds.ts" "$HERE/worker-report.ts" "$HERE/agent-proxy.ts" "$HERE/tsconfig.json" "$RUN/"
ln -sfn "$PI" "$RUN/node_modules/@earendil-works/pi-coding-agent"
mkdir -p "$RUN/node_modules/@types"
if [ -e "$PI/node_modules/@types/node" ]; then
  ln -sfn "$PI/node_modules/@types/node" "$RUN/node_modules/@types/node"
fi

# Strict typecheck first. JAIL_TOOLS_TSC overrides the binary. Otherwise
# the newest typescript 5.x tsc in /nix/store wins, compared by the
# extracted typescript version segment, not the store hash prefix. The
# RUN layout gives tsc the same pi types symlink the runtime suite uses,
# plus the @types/node copy that lives inside the pi store package.
TSC_BIN="${JAIL_TOOLS_TSC:-}"
if [ -z "$TSC_BIN" ]; then
  TSC_VER=""
  for cand in /nix/store/*typescript-5*/bin/tsc; do
    [ -x "$cand" ] || continue
    ver=$(printf '%s' "$cand" | sed -n 's|.*/[^/]*typescript-\([0-9][0-9.]*\)/bin/tsc|\1|p')
    [ -n "$ver" ] || continue
    if [ -z "$TSC_VER" ] || [ "$(printf '%s\n%s\n' "$TSC_VER" "$ver" | sort -V | tail -1)" = "$ver" ]; then
      TSC_VER="$ver"
      TSC_BIN="$cand"
    fi
  done
fi
if [ -z "$TSC_BIN" ] || [ ! -x "$TSC_BIN" ]; then
  echo "FAIL typecheck: no tsc found (set JAIL_TOOLS_TSC or install typescript 5.x in /nix/store)" >&2
  exit 1
fi
if (cd "$RUN" && "$TSC_BIN" -p tsconfig.json) >"$TMP/tsc.out" 2>&1; then
  echo "ok typecheck strict (0 errors)"
else
  echo "FAIL typecheck strict:" >&2
  cat "$TMP/tsc.out" >&2
  exit 1
fi

export JAIL_TEST_SECRET="not-a-real-secret"
# Dummy secret paths only. No real key or ~/.pi/user file is ever opened.
mkdir -p "$TMP/dummy-secrets"
printf 'DUMMY_KEY_SENTINEL\n' > "$TMP/dummy-secrets/id_ed25519"
printf 'PUCK_PDS_ENV=DUMMY_PUCK_PDS_VALUE\n' > "$TMP/dummy-secrets/puck-pds.env"
export JT_FAKE_KEY="$TMP/dummy-secrets/id_ed25519"
mkdir -p "$TMP/isolated-skills"
export JAIL_TOOLS_SKILLS_DIR="$TMP/isolated-skills"
export JT_RUN_DIR="$RUN"
export JT_BOT_TOKEN_ENV="JT_TEST_BOT_TOKEN"
export JAIL_TOOLS_BOT_TOKEN_ENV="JT_TEST_BOT_TOKEN"
export JT_BOT_ID_ENV="JT_TEST_BOT_ID"
export JAIL_TOOLS_BOT_ID_ENV="JT_TEST_BOT_ID"
unset ORCA_BOT_TOOLS_TOKEN ORCA_BOT_ID ORCA_AGENT_LAUNCH_TOKEN ORCA_TERMINAL_HANDLE JAIL_TOOLS_HOST_CWD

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
truncate -s 11M "$TMP/scratch/bigfile"
printf 'a\000BINNEEDLE\n' > "$TMP/scratch/bin.dat"
printf 'BINNEEDLE in text\n' > "$TMP/scratch/text.txt"
ln -sfn "$TMP/scratch" "$TMP/scratch/loop"
printf %s 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=' | base64 -d > "$TMP/scratch/tiny.png"
ln -sfn /var/jail-escape "$TMP/scratch/escape-link"
git -C "$TMP/scratch" add f.txt
git -C "$TMP/scratch" commit -q -m init

# Throwaway keys. One has no passphrase (dedicated agent path), one is
# passphrase protected (the documented fallback path). No real key is read.
ssh-keygen -q -t ed25519 -N '' -f "$TMP/client_key"
ssh-keygen -q -t ed25519 -N 'testphrase' -f "$TMP/protected_key"
cp "$TMP/client_key.pub" "$TMP/authorized_keys"
# sshd runs git-receive-pack through the user shell with its compiled
# session PATH (/usr/bin:/bin plus the openssh bin dir), which has no git
# in a bare sandbox. On the laptop the system bin dir on that PATH has
# git-receive-pack. A forced-command wrapper for this throwaway key runs
# the store git-receive-pack with the repo path from SSH_ORIGINAL_COMMAND.
GIT_BIN_DIR=$(dirname "$(readlink -f "$(command -v git)")" 2>/dev/null)
STORE_BASH=$(readlink -f "$(command -v bash)" 2>/dev/null)
if [ -n "$GIT_BIN_DIR" ] && [ -n "$STORE_BASH" ]; then
  "$NODE_BIN" -e 'const fs = require("fs"); const [file, bash, gitbin] = process.argv.slice(1); const lines = ["#!" + bash, "arg=${SSH_ORIGINAL_COMMAND#git-receive-pack }", "arg=${arg#\\\x27}", "arg=${arg%\\\x27}", "exec " + gitbin + "/git-receive-pack \"$arg\""]; fs.writeFileSync(file, lines.join("\n") + "\n");' "$TMP/git-receive-pack-wrap" "$STORE_BASH" "$GIT_BIN_DIR"
  chmod +x "$TMP/git-receive-pack-wrap"
  { printf 'command="%s/git-receive-pack-wrap" ' "$TMP"; cat "$TMP/authorized_keys"; } > "$TMP/authorized_keys.env"
  mv "$TMP/authorized_keys.env" "$TMP/authorized_keys"
fi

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
# sshd rejects the test user when the shell named in the passwd entry does
# not exist. On the laptop that path exists. In a bare sandbox /run has no
# current-system tree, so link the store zsh there when /run is writable.
# The cleanup trap removes the link and the empty dirs again.
USER_SHELL=$(awk -F: -v u="$(whoami)" '$1 == u {print $7}' /etc/passwd 2>/dev/null | head -1)
if [ -n "$USER_SHELL" ] && [ ! -e "$USER_SHELL" ] && [ -w /run ]; then
  STORE_ZSH=$(ls /nix/store/*-zsh-*/bin/zsh 2>/dev/null | head -1)
  if [ -n "$STORE_ZSH" ]; then
    BIN_DIR=$(dirname "$USER_SHELL")
    mkdir -p "$BIN_DIR" 2>/dev/null && ln -sfn "$STORE_ZSH" "$USER_SHELL" && SHELL_LINK="$USER_SHELL"
    # sshd runs git-receive-pack through the user shell with a PATH that
    # includes the current-system bin dir, which is empty in this sandbox.
    GIT_BIN=$(dirname "$(readlink -f "$(command -v git)")" 2>/dev/null)
    for prog in git-receive-pack git-upload-pack; do
      if [ -n "$GIT_BIN" ] && [ -e "$GIT_BIN/$prog" ] && [ ! -e "$BIN_DIR/$prog" ]; then
        ln -sfn "$GIT_BIN/$prog" "$BIN_DIR/$prog" && SHELL_LINK="$SHELL_LINK $BIN_DIR/$prog"
      fi
    done
  fi
fi
git init -q --bare "$TMP/remote.git"
"$SSHD" -f "$TMP/sshd_config" -D -e >"$TMP/sshd.log" 2>&1 &
SSHD_PID=$!
for _ in $(seq 1 50); do grep -qi listening "$TMP/sshd.log" 2>/dev/null && break; sleep 0.1; done
if ! kill -0 "$SSHD_PID" 2>/dev/null; then fail "sshd-start" "server died: $(head -3 "$TMP/sshd.log")"; exit 1; fi

URL="ssh://$(whoami)@127.0.0.1:$PORT$TMP/remote.git"
export JT_SSH_PORT="$PORT"
export JT_REMOTE_URL="$URL"
export JAIL_TOOLS_SSH_KEYS="$TMP/client_key"
export JAIL_TOOLS_AGENT_LOG="$TMP/agent-sign.log"
export JAIL_TOOLS_PASSTHROUGH_CWD="$TMP/botdir"
mkdir -p "$TMP/botdir" "$TMP/puck" "$TMP/otherbot/sub" "$TMP/workers/ws1"
ln -sfn "$TMP/botdir" "$TMP/botlink"
# source for /workspace. The bot file names the temp bot home, the worker
# file names the scratch workspace. Host path cwds never consult these.
# real /home bind source reads inside the guest. Classification must come

# --- pure argv suite: combinators and profiles, no jail --------------------
PURE_OUT=$(node "$HERE/test/pure.mjs" 2>&1)
PURE_STATUS=$?
printf '%s\n' "$PURE_OUT"
PURE_PASS=$(printf '%s\n' "$PURE_OUT" | sed -n 's/.*pure pass=\([0-9]*\).*/\1/p' | tail -1)
PURE_FAIL=$(printf '%s\n' "$PURE_OUT" | sed -n 's/.*fail=\([0-9]*\).*/\1/p' | tail -1)
[ -n "$PURE_PASS" ] && PASS=$((PASS + PURE_PASS))
[ -n "$PURE_FAIL" ] && FAIL=$((FAIL + PURE_FAIL))
if [ "$PURE_STATUS" -ne 0 ] && [ -z "$PURE_FAIL" ]; then FAIL=$((FAIL + 1)); fi

# --- Pi discovery loads the installed user layout ---------------------------
# User extensions live at <agentDir>/extensions and load without project
# trust. RPC cannot answer a trust prompt, and the default ask setting skips
# project resources, so a .pi/extensions layout never loads in a real session.
mkdir -p "$TMP/agent/extensions" "$TMP/discovery/node_modules/@earendil-works"
ln -sfn "$HERE" "$TMP/agent/extensions/jail-tools"
ln -sfn "$PI" "$TMP/discovery/node_modules/@earendil-works/pi-coding-agent"
cat > "$TMP/discovery/check.mjs" <<'EOF'
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
const result = await discoverAndLoadExtensions([], process.cwd(), process.env.JT_AGENT_DIR);
const paths = (result.extensions || []).map((e) => e?.path || "");
console.log(paths.join("\n"));
EOF
OUT="$TMP/discovery.out"
( cd "$REPO" && JT_AGENT_DIR="$TMP/agent" node "$TMP/discovery/check.mjs" ) >"$OUT" 2>&1
has "$OUT" "$TMP/agent/extensions/jail-tools/index.ts" && pass "Pi discovers the installed user extension" || fail "Pi discovery" "$(cat "$OUT")"

# --- jailed core, dedicated agent, grep, jobs and SSH push -------------------
OUT="$TMP/main.out"
( cd "$TMP/scratch" && ORCA_AGENT_SESSION_ID="orca-test-session-123" node "$HERE/test/harness.mjs" main ) >"$OUT" 2>&1
has "$OUT" "read fake key: jail-tools: confinement error in jail" && pass "fake key read is a policy error" || fail "fake key policy" "$(grep -m1 'read fake key' "$OUT")"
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
if grep -Eq 'guest ssh files: (allowed_signers,)?client_key\.pub,known_hosts' "$OUT"; then pass "only public ssh files are bound"; else fail "guest ssh" "$(grep -m1 'guest ssh files' "$OUT")"; fi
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
# The dry-run push signs once through the proxy and leaves exactly one log
# line carrying the throwaway key fingerprint and the jail session fields,
# with no data to sign recorded.
CLIENT_FP=$(ssh-keygen -lf "$TMP/client_key.pub" | awk '{print $2}')
AGENT_LOG_LINES=$(grep -c . "$TMP/agent-sign.log" 2>/dev/null || echo 0)
[ "$AGENT_LOG_LINES" = "1" ] && pass "dry-run push produced one agent sign log line" || fail "agent log line count" "got $AGENT_LOG_LINES: $(cat "$TMP/agent-sign.log" 2>/dev/null)"
has "$TMP/agent-sign.log" "$CLIENT_FP" && pass "agent log carries the throwaway key fingerprint" || fail "agent log fingerprint" "want $CLIENT_FP in $(cat "$TMP/agent-sign.log" 2>/dev/null)"
has "$TMP/agent-sign.log" '"agentMode":"dedicated"' && pass "agent log records the dedicated mode" || fail "agent log mode" "$(cat "$TMP/agent-sign.log" 2>/dev/null)"
has "$TMP/agent-sign.log" '"profileKey":"worker"' && pass "agent log records the profile key" || fail "agent log profile" "$(cat "$TMP/agent-sign.log" 2>/dev/null)"
has "$TMP/agent-sign.log" "\"hostCwd\":\"$TMP/scratch\"" && pass "agent log records the canonical host cwd" || fail "agent log cwd" "$(cat "$TMP/agent-sign.log" 2>/dev/null)"
has "$TMP/agent-sign.log" '"orcaAgentSessionId":"orca-test-session-123"' && pass "agent log records the host Orca session id" || fail "agent log session" "$(cat "$TMP/agent-sign.log" 2>/dev/null)"
if grep -Eq '"runtimeDir":"jail-tools-[A-Za-z0-9]+"' "$TMP/agent-sign.log"; then pass "agent log records the runtime directory basename"; else fail "agent log runtime" "$(cat "$TMP/agent-sign.log" 2>/dev/null)"; fi
if ! grep -qF '"data"' "$TMP/agent-sign.log"; then pass "agent log records no data to sign"; else fail "agent log data" "$(cat "$TMP/agent-sign.log" 2>/dev/null)"; fi
[ "$(stat -c %a "$TMP/agent-sign.log" 2>/dev/null)" = "600" ] && pass "agent log file mode is 0600" || fail "agent log mode bits" "$(stat -c %a "$TMP/agent-sign.log" 2>/dev/null)"
if ! pgrep -f "daemon.ts $TMP" >/dev/null 2>&1; then pass "no daemon left after shutdown"; else fail "daemon leak" "daemon still running"; fi
if [ -f "$TMP/scratch/bg.pid" ] && kill -0 "$(cat "$TMP/scratch/bg.pid")" 2>/dev/null; then fail "bg cleanup" "background sleep survived shutdown"; else pass "background job dies on shutdown"; fi

# --- resolv.conf gives the guest the host nameserver lines -----------------
# A symlinked dummy host file proves the bind carries the target content.
# The override points at the dummy, so no real host file is read or changed.
# The guest-path read also proves the mapper shortcut: resolving
# /etc/resolv.conf on the host first lands on the host target behind a
# symlink there, misses the dummy bind, and would return the host target
# as a guest path. Only the dummy nameserver lines pass this check.
printf 'nameserver 198.51.100.53\nnameserver 2001:db8::53\n' > "$TMP/resolv-target.conf"
ln -sfn "$TMP/resolv-target.conf" "$TMP/resolv.conf"
OUT="$TMP/resolv.out"
( cd "$TMP/scratch" && JAIL_TOOLS_RESOLV_CONF="$TMP/resolv.conf" JT_RESOLV_HOST="$TMP/resolv.conf" node "$HERE/test/harness.mjs" resolv ) >"$OUT" 2>&1
has "$OUT" "agent mode: dedicated" && pass "resolv session starts a jail" || fail "resolv start" "$(cat "$OUT")"
has "$OUT" "resolv bash: nameserver 198.51.100.53,nameserver 2001:db8::53" && pass "jailed bash sees the host nameserver lines" || fail "resolv bash" "$(grep -m1 'resolv bash' "$OUT")"
has "$OUT" "resolv read: nameserver 198.51.100.53,nameserver 2001:db8::53" && pass "path mapper allows /etc/resolv.conf" || fail "resolv read" "$(grep -m1 'resolv read' "$OUT")"
has "$OUT" "resolv host read: nameserver 198.51.100.53,nameserver 2001:db8::53" && pass "path mapper resolves the dummy host path to the guest bind" || fail "resolv host read" "$(grep -m1 'resolv host read' "$OUT")"
OUT="$TMP/resolv-missing.out"
( cd "$TMP/scratch" && JAIL_TOOLS_RESOLV_CONF="$TMP/no-resolv.conf" node "$HERE/test/harness.mjs" resolv ) >"$OUT" 2>&1
has "$OUT" "agent mode: dedicated" && pass "jail still starts when the host resolv.conf is missing" || fail "resolv missing start" "$(cat "$OUT")"
has "$OUT" "resolv bash: NOFILE" && pass "missing host resolv.conf binds nothing" || fail "resolv missing bash" "$(grep -m1 'resolv bash' "$OUT")"

# --- linked worktree binds its git dirs and runs git in the jail -------------
mkdir -p "$TMP/mainwork"
git -C "$TMP/mainwork" init -q -b main
git -C "$TMP/mainwork" config user.email test@example.invalid
git -C "$TMP/mainwork" config user.name Test
git -C "$TMP/mainwork" config commit.gpgsign false
printf 'x\n' > "$TMP/mainwork/f"
git -C "$TMP/mainwork" add f && git -C "$TMP/mainwork" commit -q -m init
git -C "$TMP/mainwork" worktree add -q "$TMP/linked" -b linked
JT_GIT_DIR="$TMP/mainwork/.git/worktrees/linked"
JT_COMMON_DIR="$TMP/mainwork/.git"
printf '[core]\n\tworktreeConfig = true\n' > "$JT_COMMON_DIR/config.worktree"
OUT="$TMP/worktree.out"
( cd "$TMP/linked" && JT_GIT_DIR="$JT_GIT_DIR" JT_COMMON_DIR="$JT_COMMON_DIR" node "$HERE/test/harness.mjs" worktree ) >"$OUT" 2>&1
has "$OUT" "agent mode: dedicated" && pass "linked worktree starts a jail" || fail "worktree start" "$(cat "$OUT")"
has "$OUT" "git dir binds: BOUND $JT_GIT_DIR,BOUND $JT_COMMON_DIR" && pass "per-worktree and common git dirs are bound" || fail "git dir binds" "$(grep -m1 'git dir binds' "$OUT")"
has "$OUT" "worktree change: M f" && pass "git status works in the linked worktree" || fail "worktree status" "$(grep -m1 'worktree change' "$OUT")"
has "$OUT" "worktree commit: [linked" && pass "commit works in the linked worktree" || fail "worktree commit" "$(grep -m1 'worktree commit' "$OUT")"
has "$OUT" "worktree log: jailed" && pass "the jailed commit is visible in git log" || fail "worktree log" "$(grep -m1 'worktree log' "$OUT")"
has "$OUT" "worktree config write:" && has "$OUT" "Read-only file system" && pass "linked worktree common config is read-only in the jail" || fail "worktree config protected" "$(grep -m1 'worktree config write' "$OUT")"
has "$OUT" "worktree hook write:" && pass "linked worktree hooks are read-only in the jail" || fail "worktree hook protected" "$(grep -m1 'worktree hook write' "$OUT")"
has "$OUT" "worktree gitfile write:" && has "$OUT" "Read-only file system" && pass "linked worktree gitfile is read-only in the jail" || fail "worktree gitfile protected" "$(grep -m1 'worktree gitfile write' "$OUT")"
has "$OUT" "worktree commondir write:" && pass "linked worktree commondir is read-only in the jail" || fail "worktree commondir protected" "$(grep -m1 'worktree commondir write' "$OUT")"
has "$OUT" "worktree gitdir write:" && pass "linked worktree gitdir pointer is read-only in the jail" || fail "worktree gitdir protected" "$(grep -m1 'worktree gitdir write' "$OUT")"
has "$OUT" "worktree config.worktree write:" && pass "linked worktree config.worktree is read-only in the jail" || fail "worktree config.worktree protected" "$(grep -m1 'worktree config.worktree write' "$OUT")"
has "$OUT" "worktree gitfile mv:" && has "$OUT" "Device or resource busy" && pass "linked worktree gitfile is its own mountpoint" || fail "worktree gitfile mv" "$(grep -m1 'worktree gitfile mv' "$OUT")"
if ! grep -q "PROTECTED_MARKER" "$JT_COMMON_DIR/config"; then pass "worktree config marker never landed on the host"; else fail "worktree config marker" "marker in host config"; fi
has "$OUT" "common dir read: [core]" && pass "common dir is readable through the path mapper" || fail "common dir read" "$(grep -m1 'common dir read' "$OUT")"
has "$OUT" "outside marker: jail-tools: confinement error in jail" && pass "files outside the binds stay blocked" || fail "worktree outside" "$(grep -m1 'outside marker' "$OUT")"
has "$OUT" "outside grep: jail-tools: confinement error in jail" && pass "grep outside the binds stays blocked" || fail "worktree outside grep" "$(grep -m1 'outside grep' "$OUT")"

# The gitfile path is bound verbatim, even when a component is a symlink.
ln -sfn "$JT_COMMON_DIR" "$TMP/gitlink"
printf 'gitdir: %s/worktrees/linked\n' "$TMP/gitlink" > "$TMP/linked/.git"
OUT="$TMP/worktree-link.out"
( cd "$TMP/linked" && JT_GIT_DIR="$TMP/gitlink/worktrees/linked" JT_COMMON_DIR="$TMP/gitlink" node "$HERE/test/harness.mjs" worktree ) >"$OUT" 2>&1
has "$OUT" "git dir binds: BOUND $TMP/gitlink/worktrees/linked,BOUND $TMP/gitlink" && pass "binds use the verbatim gitfile path" || fail "verbatim bind" "$(grep -m1 'git dir binds' "$OUT")"
has "$OUT" "worktree change: M f" && pass "git works through a symlinked git path" || fail "symlinked git path" "$(grep -m1 'worktree change' "$OUT")"
has "$OUT" "outside marker: jail-tools: confinement error in jail" && pass "symlinked path keeps outside blocked" || fail "symlink outside" "$(grep -m1 'outside marker' "$OUT")"

# A relative gitfile resolves from /workspace inside the jail, not from the
# host path. git worktree writes this shape with useRelativePaths.
printf 'gitdir: ../mainwork/.git/worktrees/linked\n' > "$TMP/linked/.git"
OUT="$TMP/worktree-relative.out"
( cd "$TMP/linked" && JT_GIT_DIR="$JT_GIT_DIR" JT_COMMON_DIR="$JT_COMMON_DIR" JT_GUEST_GIT_DIR="/mainwork/.git/worktrees/linked" JT_GUEST_COMMON_DIR="/mainwork/.git" node "$HERE/test/harness.mjs" worktree ) >"$OUT" 2>&1
has "$OUT" "git dir binds: BOUND $JT_GIT_DIR,BOUND $JT_COMMON_DIR" && pass "relative gitfile dirs are bound" || fail "relative git dir binds" "$(grep -m1 'git dir binds' "$OUT")"
has "$OUT" "guest git read: ref: refs/heads/linked" && pass "guest git path reads through the daemon with a relative gitfile" || fail "relative gitfile guest read" "$(grep -m1 'guest git read' "$OUT")"
has "$OUT" "guest common read: [core]" && pass "guest common path reads through the daemon with a relative gitfile" || fail "relative gitfile guest common read" "$(grep -m1 'guest common read' "$OUT")"
has "$OUT" "worktree change: M f" && pass "git works through a relative gitfile" || fail "relative gitfile status" "$(grep -m1 'worktree change' "$OUT")"
has "$OUT" "worktree commit: [linked" && pass "commit works through a relative gitfile" || fail "relative gitfile commit" "$(grep -m1 'worktree commit' "$OUT")"
has "$OUT" "common dir read: [core]" && pass "common dir reads through the mapper with a relative gitfile" || fail "relative gitfile common read" "$(grep -m1 'common dir read' "$OUT")"

# Git strips every trailing CR and LF from a gitfile. Blank lines after the
# gitdir line still resolve.
printf 'gitdir: %s/worktrees/linked\n\n\n' "$JT_COMMON_DIR" > "$TMP/linked/.git"
OUT="$TMP/worktree-blanklines.out"
( cd "$TMP/linked" && JT_GIT_DIR="$JT_GIT_DIR" JT_COMMON_DIR="$JT_COMMON_DIR" node "$HERE/test/harness.mjs" worktree ) >"$OUT" 2>&1
has "$OUT" "worktree change: M f" && pass "git works through a gitfile with trailing blank lines" || fail "blank lines gitfile status" "$(grep -m1 'worktree change' "$OUT")"

# A symlinked .git entry fails closed. Bubblewrap cannot mount on a
# symlink destination, so the entry cannot be its own mountpoint and the
# guest could replace it. Startup refuses and names the entry.
git -C "$TMP/mainwork" worktree add -q "$TMP/linked2" -b linked2
rm "$TMP/linked2/.git"
ln -sfn "$TMP/gitlink/worktrees/linked2" "$TMP/linked2/.git"
OUT="$TMP/symlink-git.out"
( cd "$TMP/linked2" && JT_GIT_DIR="$TMP/gitlink/worktrees/linked2" JT_COMMON_DIR="$JT_COMMON_DIR" node "$HERE/test/harness.mjs" worktree ) >"$OUT" 2>&1
has "$OUT" "symlinked .git entry at" && has "$OUT" "refusing to start the jail" && pass "symlinked .git entry refuses jail startup" || fail "symlink .git refusal" "$(cat "$OUT")"
if [ ! -e "$JT_COMMON_DIR/worktrees/linked2/config.worktree" ] && [ ! -e "$JT_COMMON_DIR/worktrees/linked2/hooks" ]; then pass "failed symlink startup leaks no placeholder files in the target gitdir"; else fail "symlink leak" "placeholder left in target gitdir"; fi

# A relative symlink target refuses the same way.
git -C "$TMP/mainwork" worktree add -q "$TMP/linked3" -b linked3
rm "$TMP/linked3/.git"
ln -sfn ../mainwork/.git/worktrees/linked3 "$TMP/linked3/.git"
OUT="$TMP/symlink-relative.out"
( cd "$TMP/linked3" && JT_GIT_DIR="/mainwork/.git/worktrees/linked3" JT_COMMON_DIR="$JT_COMMON_DIR" node "$HERE/test/harness.mjs" worktree ) >"$OUT" 2>&1
has "$OUT" "symlinked .git entry at" && pass "relative symlinked .git entry refuses jail startup" || fail "relative symlink refusal" "$(cat "$OUT")"

# A crafted gitfile cannot bind a directory that is not a git dir.
mkdir -p "$TMP/fake-ssh" "$TMP/evilwork"
printf 'DUMMY_KEY_SENTINEL\n' > "$TMP/fake-ssh/id_ed25519"
printf 'gitdir: %s/fake-ssh\n' "$TMP" > "$TMP/evilwork/.git"
OUT="$TMP/evilgit.out"
( cd "$TMP/evilwork" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "gitfile to a non-git dir is a policy error" || fail "crafted gitfile" "$(cat "$OUT")"
mkdir -p "$TMP/fakegit" "$TMP/evilwork2"
printf 'ref: refs/heads/main\n' > "$TMP/fakegit/HEAD"
printf '%s/fake-ssh\n' "$TMP" > "$TMP/fakegit/commondir"
printf 'gitdir: %s/fakegit\n' "$TMP" > "$TMP/evilwork2/.git"
OUT="$TMP/evilcommon.out"
( cd "$TMP/evilwork2" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "commondir to a non-git dir is a policy error" || fail "crafted commondir" "$(cat "$OUT")"
mkdir -p "$TMP/fakegit2" "$TMP/evilwork3"
printf 'ref: refs/heads/main\n' > "$TMP/fakegit2/HEAD"
printf '%s\n' "$JT_COMMON_DIR" > "$TMP/fakegit2/commondir"
printf '%s/elsewhere/.git\n' "$TMP" > "$TMP/fakegit2/gitdir"
printf 'gitdir: %s/fakegit2\n' "$TMP" > "$TMP/evilwork3/.git"
OUT="$TMP/evilprovenance.out"
( cd "$TMP/evilwork3" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "gitfile to a per-worktree dir of another worktree is a policy error" || fail "crafted provenance" "$(cat "$OUT")"
mkdir -p "$TMP/evilwork4"
ln -sfn "$JT_GIT_DIR" "$TMP/evilwork4/.git"
OUT="$TMP/evilprovenance2.out"
( cd "$TMP/evilwork4" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "symlink to a per-worktree dir of another worktree is a policy error" || fail "crafted symlink provenance" "$(cat "$OUT")"
mkdir -p "$TMP/crafted/.git"
printf '%s\n' "$JT_COMMON_DIR" > "$TMP/crafted/.git/commondir"
OUT="$TMP/crafted-dir.out"
( cd "$TMP/crafted" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && has "$OUT" "foreign common dir" && pass "crafted directory .git with only commondir refuses startup" || fail "crafted directory provenance" "$(cat "$OUT")"
mkdir -p "$TMP/crafted2/.git/objects" "$TMP/crafted2/.git/refs"
printf 'ref: refs/heads/main\n' > "$TMP/crafted2/.git/HEAD"
printf '.\n' > "$TMP/crafted2/.git/gitdir"
printf '%s\n' "$JT_COMMON_DIR" > "$TMP/crafted2/.git/commondir"
OUT="$TMP/crafted2.out"
( cd "$TMP/crafted2" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && has "$OUT" "foreign common dir" && pass "crafted directory .git with HEAD and gitdir refuses startup" || fail "crafted2 provenance" "$(cat "$OUT")"
if [ ! -e "$JT_COMMON_DIR/gitdir" ] && [ ! -e "$JT_COMMON_DIR/commondir" ]; then pass "no placeholder files land in the victim repo on refusal"; else fail "victim placeholders" "victim repo polluted"; fi
mkdir -p "$TMP/subsrc" "$TMP/super"
git -C "$TMP/subsrc" init -q -b main
git -C "$TMP/subsrc" config user.email test@example.invalid
git -C "$TMP/subsrc" config user.name Test
git -C "$TMP/subsrc" config commit.gpgsign false
printf 's\n' > "$TMP/subsrc/s"
git -C "$TMP/subsrc" add s && git -C "$TMP/subsrc" commit -q -m subinit
git -C "$TMP/super" init -q -b main
git -C "$TMP/super" config user.email test@example.invalid
git -C "$TMP/super" config user.name Test
git -C "$TMP/super" config commit.gpgsign false
printf 'p\n' > "$TMP/super/p"
git -C "$TMP/super" add p && git -C "$TMP/super" commit -q -m superinit
git -C "$TMP/super" -c protocol.file.allow=always submodule add -q "$TMP/subsrc" mod
OUT="$TMP/submodule.out"
( cd "$TMP/super/mod" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "submodule workspace is a named policy error" || fail "submodule policy" "$(cat "$OUT")"
mkdir -p "$TMP/evilwork5"
printf 'gitdir: %s/worktrees/linked \n' "$JT_COMMON_DIR" > "$TMP/evilwork5/.git"
OUT="$TMP/eviltrailing.out"
( cd "$TMP/evilwork5" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "gitfile with trailing whitespace is a policy error" || fail "trailing whitespace gitfile" "$(cat "$OUT")"
mkdir -p "$TMP/evilwork6"
printf 'gitdir:\t%s/worktrees/linked\n' "$JT_COMMON_DIR" > "$TMP/evilwork6/.git"
OUT="$TMP/eviltab.out"
( cd "$TMP/evilwork6" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "gitfile with a tab after the colon is a policy error" || fail "tab gitfile" "$(cat "$OUT")"
mkdir -p "$TMP/evilwork7"
printf 'gitdir: %s/worktrees/linked\nextra\n' "$JT_COMMON_DIR" > "$TMP/evilwork7/.git"
OUT="$TMP/evilextraline.out"
( cd "$TMP/evilwork7" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "gitfile with an extra line is a policy error" || fail "extra line gitfile" "$(cat "$OUT")"

# A gitfile that cannot be resolved still fails closed with a named error.
mkdir -p "$TMP/badwork"
printf 'not a gitfile\n' > "$TMP/badwork/.git"
OUT="$TMP/badworktree.out"
( cd "$TMP/badwork" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "unresolvable gitfile is a policy error" || fail "bad gitfile" "$(cat "$OUT")"
mkdir -p "$TMP/badsymlink"
ln -sfn "$TMP/no-such-gitdir" "$TMP/badsymlink/.git"
OUT="$TMP/badsymlink.out"
( cd "$TMP/badsymlink" && node "$HERE/test/harness.mjs" worktree-bad ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "broken git symlink is a policy error" || fail "broken git symlink" "$(cat "$OUT")"
mkdir -p "$TMP/fakegit3/objects" "$TMP/fakegit3/refs" "$TMP/evilwork8"
printf 'ref: refs/heads/main\n' > "$TMP/fakegit3/HEAD"
printf '[core "x"]\n\tworktree = /tmp/foo\n[core]\n\tbare = false\n' > "$TMP/fakegit3/config"
printf 'gitdir: %s/fakegit3\n' "$TMP" > "$TMP/evilwork8/.git"
OUT="$TMP/configsection.out"
( cd "$TMP/evilwork8" && node "$HERE/test/harness.mjs" start-ok ) >"$OUT" 2>&1
has "$OUT" "agent mode: dedicated" && pass "worktree key under a core subsection does not refuse the jail" || fail "config subsection" "$(cat "$OUT")"

# --- skills bind is read-only and scoped to the skills directory ------------
mkdir -p "$TMP/agentroot/skills/demo-skill/references"
printf 'SKILL_SENTINEL\n' > "$TMP/agentroot/skills/demo-skill/SKILL.md"
printf 'REF_SENTINEL\n' > "$TMP/agentroot/skills/demo-skill/references/ref.md"
printf 'DUMMY_AUTH_SENTINEL\n' > "$TMP/agentroot/auth.json"
OUT="$TMP/skills.out"
( cd "$TMP/scratch" && JAIL_TOOLS_SKILLS_DIR="$TMP/agentroot/skills" JT_SKILL_FILE="$TMP/agentroot/skills/demo-skill/SKILL.md" JT_SKILL_REF="$TMP/agentroot/skills/demo-skill/references/ref.md" JT_AGENT_ROOT_FILE="$TMP/agentroot/auth.json" node "$HERE/test/harness.mjs" skills ) >"$OUT" 2>&1
has "$OUT" "skill read: SKILL_SENTINEL" && pass "jailed read of a skill file works" || fail "skill read" "$(grep -m1 'skill read' "$OUT")"
has "$OUT" "skill ref read: REF_SENTINEL" && pass "jailed read of a nested skill reference works" || fail "skill ref read" "$(grep -m1 'skill ref read' "$OUT")"
if has "$OUT" "skill write:" && ! grep -qF "skill write: UNEXPECTED SUCCESS" "$OUT"; then pass "jailed write into the skills bind fails"; else fail "skill write" "$(grep -m1 'skill write' "$OUT")"; fi
has "$OUT" "agent root read: jail-tools: confinement error in jail" && pass "agent root file outside skills stays blocked" || fail "agent root read" "$(grep -m1 'agent root read' "$OUT")"
ln -sfn "$TMP/agentroot" "$TMP/agentlink"
OUT="$TMP/skills-env.out"
( cd "$TMP/scratch" && env -u JAIL_TOOLS_SKILLS_DIR PI_CODING_AGENT_DIR="$TMP/agentlink" JT_SKILL_FILE="$TMP/agentlink/skills/demo-skill/SKILL.md" JT_SKILL_REF="$TMP/agentlink/skills/demo-skill/references/ref.md" JT_AGENT_ROOT_FILE="$TMP/agentlink/auth.json" node "$HERE/test/harness.mjs" skills ) >"$OUT" 2>&1
has "$OUT" "skill read: SKILL_SENTINEL" && pass "skills bind resolves through PI_CODING_AGENT_DIR" || fail "skills env read" "$(grep -m1 'skill read' "$OUT")"
has "$OUT" "skill ref read: REF_SENTINEL" && pass "nested reference reads through PI_CODING_AGENT_DIR" || fail "skills env ref read" "$(grep -m1 'skill ref read' "$OUT")"

# --- passphrase fallback ----------------------------------------------------
OUT="$TMP/fallback.out"
cd "$TMP/scratch" && JAIL_TOOLS_SSH_KEYS="$TMP/protected_key" node "$HERE/test/harness.mjs" fallback >"$OUT" 2>&1
has "$OUT" "agent mode: shared-fallback" && pass "passphrase key falls back" || fail "fallback mode" "$(cat "$OUT")"
has "$OUT" "passphrase-protected key" && pass "warning names the exact limit" || fail "fallback limit" "$(cat "$OUT")"
has "$OUT" "warning: jail-tools:" && pass "fallback warning is reported" || fail "fallback warning" "$(cat "$OUT")"
has "$OUT" "fallback agent line: SSH agent: requested dedicated+shared, running shared-fallback" && pass "/jail names the shared-fallback mode line" || fail "fallback view mode" "$(grep -m1 'fallback agent line' "$OUT")"
has "$OUT" "fallback dedicated row: ssh-agent-dedicated | off" && pass "/jail shows dedicated off on shared fallback" || fail "fallback dedicated row" "$(grep -m1 'fallback dedicated' "$OUT")"
has "$OUT" "ssh-agent-shared | on |" && pass "/jail shows shared on on shared fallback" || fail "fallback shared row" "$(grep -m1 'fallback shared' "$OUT")"
has "$OUT" "fallback unit dedicated: Unit ssh-agent-dedicated,State: off" && pass "/jail ssh-agent-dedicated shows off on shared fallback" || fail "fallback unit dedicated" "$(grep -m1 'fallback unit dedicated' "$OUT")"
has "$OUT" "fallback unit shared: Unit ssh-agent-shared,State: on" && pass "/jail ssh-agent-shared shows on on shared fallback" || fail "fallback unit shared" "$(grep -m1 'fallback unit shared' "$OUT")"
has "$OUT" "+ ssh-agent-dedicated" && pass "toggle from effective state enables the shown-off dedicated unit" || fail "fallback toggle" "$(grep -m1 'fallback toggle' "$OUT")"

# --- agent logging proxy: upstream isolation in both modes -----------------
mkdir -p "$TMP/agentlog"
OUT="$TMP/agentlog.out"
( cd "$TMP/scratch" && JT_CLIENT_PUB="$TMP/client_key.pub" JAIL_TOOLS_AGENT_LOG="$TMP/agentlog/agent-sign.log" ORCA_AGENT_SESSION_ID="agentlog-session-1" node "$HERE/test/harness.mjs" agentlog ) >"$OUT" 2>&1
has "$OUT" "agentlog dedicated mode: dedicated" && pass "agentlog dedicated jail starts" || fail "agentlog dedicated start" "$(cat "$OUT")"
has "$OUT" "agentlog dedicated upstream in runtime: false" && pass "dedicated upstream socket sits outside the guest-bound runtime dir" || fail "agentlog upstream location" "$(grep -m1 'upstream' "$OUT")"
has "$OUT" "agentlog dedicated upstream bound: false" && pass "dedicated upstream socket is never bound into the guest" || fail "agentlog dedicated bound" "$(grep -m1 'bound' "$OUT")"
has "$OUT" "agentlog dedicated guest upstream connect: CONNECT_FAIL" && pass "guest cannot connect to the dedicated upstream socket" || fail "agentlog dedicated connect" "$(grep -m1 'dedicated guest upstream' "$OUT")"
has "$OUT" "agentlog dedicated guest sign: SIGN_RESPONSE_TYPE 14" && pass "guest sign through the proxy reaches the dedicated agent" || fail "agentlog dedicated sign" "$(grep -m1 'dedicated guest sign' "$OUT")"
has "$OUT" "agentlog dedicated upstream dir after shutdown: false" && pass "dedicated upstream sibling dir is removed at shutdown" || fail "agentlog upstream cleanup" "$(grep -m1 'after shutdown' "$OUT")"
has "$OUT" "agentlog shared mode: shared" && pass "agentlog shared jail starts" || fail "agentlog shared start" "$(cat "$OUT")"
has "$OUT" "agentlog shared upstream bound: false" && pass "shared upstream socket is never bound into the guest" || fail "agentlog shared bound" "$(grep -m1 'shared upstream bound' "$OUT")"
has "$OUT" "agentlog shared guest upstream connect: CONNECT_FAIL" && pass "guest cannot connect to the shared upstream socket" || fail "agentlog shared connect" "$(grep -m1 'shared guest upstream' "$OUT")"
has "$OUT" "agentlog shared guest sock is proxy: /run/jail-tools/agent.sock" && pass "shared mode guest socket is the proxy at the runtime path" || fail "agentlog shared sock" "$(grep -m1 'shared guest sock' "$OUT")"
has "$OUT" "agentlog shared guest sign: SIGN_RESPONSE_TYPE 14" && pass "guest sign through the proxy reaches the shared agent" || fail "agentlog shared sign" "$(grep -m1 'shared guest sign' "$OUT")"
has "$TMP/agentlog/agent-sign.log" "$CLIENT_FP" && pass "agentlog signs are logged with the fingerprint" || fail "agentlog log fingerprint" "$(cat "$TMP/agentlog/agent-sign.log" 2>/dev/null)"
has "$TMP/agentlog/agent-sign.log" '"orcaAgentSessionId":"agentlog-session-1"' && pass "agentlog lines record the host Orca session id" || fail "agentlog log session" "$(cat "$TMP/agentlog/agent-sign.log" 2>/dev/null)"
if ! grep -qF "agentlog-sign-data" "$TMP/agentlog/agent-sign.log"; then pass "agentlog lines record no data to sign"; else fail "agentlog data logged" "$(cat "$TMP/agentlog/agent-sign.log")"; fi
# Forced log failure: the log path sits under a regular file, so every
# append fails. The guest sign is blocked and the host reporting seam fires.
printf 'not a directory\n' > "$TMP/agentlog-blocker"
OUT="$TMP/agentlogfail.out"
( cd "$TMP/scratch" && JT_CLIENT_PUB="$TMP/client_key.pub" JAIL_TOOLS_AGENT_LOG="$TMP/agentlog-blocker/agent.log" node "$HERE/test/harness.mjs" agentlogfail ) >"$OUT" 2>&1
has "$OUT" "agentlogfail mode: dedicated" && pass "agentlogfail jail starts with an unwritable log path" || fail "agentlogfail start" "$(cat "$OUT")"
has "$OUT" "agentlogfail guest sign: SIGN_CLOSED" && pass "forced log failure blocks the guest sign request" || fail "agentlogfail sign" "$(grep -m1 'guest sign' "$OUT")"
AGENTLOGFAIL_NOTICES=$(grep -m1 'agentlogfail notices:' "$OUT" | awk '{print $NF}')
[ "${AGENTLOGFAIL_NOTICES:-0}" -ge 1 ] && pass "forced log failure fires the host reporting seam" || fail "agentlogfail seam" "$(cat "$OUT")"
has "$OUT" "ssh-agent sign logging failed" && pass "reporting seam names the blocked sign" || fail "agentlogfail notice text" "$(grep -m1 'first notice' "$OUT")"

# --- passthrough needs canonical cwd and the token ---------------------------
OUT="$TMP/passthrough.out"
( cd "$TMP/botlink" && JT_TOKEN_VALUE=present JAIL_TOOLS_PROFILE="worker" node "$HERE/test/harness.mjs" passthrough ) >"$OUT" 2>&1
has "$OUT" "env units present after passthrough start: false" && pass "passthrough session_start consumes the env selection" || fail "passthrough env" "$(grep -m1 'env units present' "$OUT")"
has "$OUT" "marker: HOST_ONLY_SENTINEL" && pass "realpath passthrough reads host files" || fail "passthrough marker" "$(cat "$OUT")"
has "$OUT" "user_bash local: true" && pass "passthrough bang stays local" || fail "passthrough bang" "$(cat "$OUT")"
has "$OUT" "passthrough flag: true" && pass "symlink resolves to the bot home" || fail "passthrough symlink" "$(cat "$OUT")"
OUT="$TMP/gate.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" gate ) >"$OUT" 2>&1
has "$OUT" "passthrough flag: false" && pass "no token means no passthrough" || fail "token gate" "$(cat "$OUT")"
has "$OUT" "agent mode: dedicated" && pass "no-token session is jailed" || fail "gated jail" "$(cat "$OUT")"

# --- guest mount passthrough: identity plus resolved bot home --------------
OUT="$TMP/guest-passthrough.out"
( cd "$TMP/botdir" && JT_ORCA_BOT_TOKEN_VALUE=present JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/botdir" node "$HERE/test/harness.mjs" passthrough ) >"$OUT" 2>&1
has "$OUT" "passthrough flag: true" && pass "Orca bot tools token with cwd /workspace gives passthrough" || fail "guest passthrough Orca token" "$(cat "$OUT")"
has "$OUT" "jail view identity kind: superbot" && pass "Orca token at the bot home classifies as superbot" || fail "guest passthrough kind" "$(cat "$OUT")"
has "$OUT" "Identity: superbot passthrough (no jail)" && pass "/jail identity line uses the passthrough decision" || fail "guest passthrough identity line" "$(cat "$OUT")"
has "$OUT" "superbot-passthrough | on" && pass "/jail shows the no-jail unit on for passthrough" || fail "guest passthrough unit row" "$(cat "$OUT")"
has "$OUT" "jail view unit superbot-passthrough: Unit superbot-passthrough,State: on (locked)" && pass "/jail unit view works in a passthrough session" || fail "passthrough unit view" "$(cat "$OUT")"
has "$OUT" "unit superbot-passthrough is locked on for this session" && pass "/jail-edit refuses a jail unit in a passthrough session" || fail "passthrough edit refusal" "$(cat "$OUT")"
has "$OUT" "user_bash local: true" && pass "guest passthrough bang stays local" || fail "guest passthrough bang" "$(cat "$OUT")"
OUT="$TMP/guest-bot.out"
( cd "$TMP/botdir" && JT_BOT_ID_VALUE=dummy-bot-id JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/botdir" node "$HERE/test/harness.mjs" bot ) >"$OUT" 2>&1
has "$OUT" "passthrough flag: false" && pass "bot id with cwd /workspace stays jailed" || fail "guest bot jailed flag" "$(cat "$OUT")"
has "$OUT" "jail view identity kind: bot" && pass "bot id only at the bot home classifies as bot" || fail "guest bot kind" "$(cat "$OUT")"
has "$OUT" "jail view identity label: bot (jailed)" && pass "/jail identity line uses the bot decision" || fail "guest bot identity line" "$(cat "$OUT")"
has "$OUT" "jail view passthrough: false" && pass "/jail shows a bot session as jailed" || fail "guest bot passthrough field" "$(cat "$OUT")"
has "$OUT" 'jail view selection: ["base","etc-ro","nix-store-ro","network","git-rw","workspace-rw","skills-ro","ssh-files-ro","git-config-ro","jail-channel","orca-runtime","ardia-browser","puck-pds-env-ro"]' && pass "bot session resolves the bot profile units" || fail "guest bot selection" "$(grep -m1 'jail view selection' "$OUT")"
has "$OUT" "superbot-passthrough | off" && pass "/jail shows the no-jail unit off for a bot session" || fail "guest bot unit row" "$(cat "$OUT")"
grep -q 'jail view unit superbot-passthrough: Unit superbot-passthrough,State: off,Effect:' "$OUT" && pass "/jail unit view shows the no-jail unit off and unlocked for a bot" || fail "guest bot unit view" "$(cat "$OUT")"
if grep -Eq 'jail view passthrough row:.*superbot-passthrough \| off.*\| locked' "$OUT" || grep -Eq 'jail edit bot passthrough menu row:.*superbot-passthrough.*\| locked' "$OUT"; then fail "guest bot locked display" "$(grep -m1 'passthrough row' "$OUT")"; else pass "/jail and menu rows show the no-jail unit unlocked for a bot session"; fi
has "$OUT" "cannot combine with jail units" && has "$OUT" "jail view locked units: base, workspace-rw, jail-channel" && pass "/jail-edit refuses the no-jail grant for a bot session with the cannot-combine policy error and lists only jailed locked units" || fail "guest bot edit refusal" "$(grep -m1 'jail edit bot' "$OUT")"
grep -q 'jail edit bot passthrough menu:.*cannot combine with jail units' "$OUT" && pass "/jail-edit menu refuses the no-jail grant for a bot session with the cannot-combine policy error" || fail "guest bot menu refusal" "$(grep -m1 'jail edit bot passthrough menu:' "$OUT")"
has "$OUT" "jail view source label: bot identity profile" && pass "/jail source line uses the bot identity profile label" || fail "guest bot source label" "$(grep -m1 'source label' "$OUT")"
has "$OUT" "bot read outside marker: jail-tools: confinement error" && pass "bot session read outside the jail is refused" || fail "guest bot confinement" "$(cat "$OUT")"
if ! has "$OUT" "HOST_ONLY_SENTINEL"; then pass "bot session never reads host files locally"; else fail "guest bot local read" "marker read locally"; fi
has "$OUT" "user_bash local: false" && pass "bot bang stays in the jail" || fail "guest bot bang" "$(cat "$OUT")"
has "$OUT" "ETC_BOUND" && pass "bot jail bash runs inside the jail" || fail "guest bot bash probe" "$(cat "$OUT")"
# --- puck-pds-env-ro: single dummy env file, puck bot identity only ----------
PUCK_BOT_ID_VALUE="4262f0b8-0c10-4b06-928b-e0d3a0ab5b31"
PUCK_ENV_GUEST="$HOME/.pi/user/puck-pds.env"
OUT="$TMP/puckenv.out"
( cd "$TMP/puck" && JT_BOT_ID_VALUE="$PUCK_BOT_ID_VALUE" JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/puck" JAIL_TOOLS_PUCK_PDS_ENV="$TMP/dummy-secrets/puck-pds.env" JT_PUCK_ENV_GUEST="$PUCK_ENV_GUEST" node "$HERE/test/harness.mjs" puckenv ) >"$OUT" 2>&1
has "$OUT" "passthrough flag: false" && pass "puck bot session stays jailed with the env grant" || fail "puck env jailed flag" "$(cat "$OUT")"
has "$OUT" "puck env bash: PUCK_PDS_ENV=DUMMY_PUCK_PDS_VALUE,WRITE_FAIL" && pass "puck bot jailed bash reads the dummy env file read-only at the guest path" || fail "puck env bash" "$(grep -m1 'puck env bash' "$OUT")"
has "$OUT" "puck env read: PUCK_PDS_ENV=DUMMY_PUCK_PDS_VALUE" && pass "puck bot read tool reads the dummy env file at the guest path" || fail "puck env read" "$(grep -m1 'puck env read' "$OUT")"
OUT="$TMP/puckenv-wrongid.out"
( cd "$TMP/puck" && JT_BOT_ID_VALUE=dummy-bot-id JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/puck" JAIL_TOOLS_PUCK_PDS_ENV="$TMP/dummy-secrets/puck-pds.env" JT_PUCK_ENV_GUEST="$PUCK_ENV_GUEST" node "$HERE/test/harness.mjs" puckenv ) >"$OUT" 2>&1
has "$OUT" "puck env bash: NOFILE,WRITE_FAIL" && pass "puck home with a wrong bot id sees no env file" || fail "puck env wrong id" "$(grep -m1 'puck env bash' "$OUT")"
OUT="$TMP/puckenv-otherbot.out"
( cd "$TMP/otherbot" && JT_BOT_ID_VALUE="$PUCK_BOT_ID_VALUE" JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/otherbot" JAIL_TOOLS_PUCK_PDS_ENV="$TMP/dummy-secrets/puck-pds.env" JT_PUCK_ENV_GUEST="$PUCK_ENV_GUEST" node "$HERE/test/harness.mjs" puckenv ) >"$OUT" 2>&1
has "$OUT" "puck env bash: NOFILE,WRITE_FAIL" && pass "another bot home with the puck bot id sees no env file" || fail "puck env other bot" "$(grep -m1 'puck env bash' "$OUT")"
OUT="$TMP/puckenv-worker.out"
( cd "$TMP/scratch" && JT_BOT_ID_VALUE="$PUCK_BOT_ID_VALUE" JAIL_TOOLS_PUCK_PDS_ENV="$TMP/dummy-secrets/puck-pds.env" JT_PUCK_ENV_GUEST="$PUCK_ENV_GUEST" node "$HERE/test/harness.mjs" puckenv ) >"$OUT" 2>&1
has "$OUT" "puck env bash: NOFILE,WRITE_FAIL" && pass "worker session with the puck bot id sees no env file" || fail "puck env worker" "$(grep -m1 'puck env bash' "$OUT")"
OUT="$TMP/puckenv-missing.out"
( cd "$TMP/puck" && JT_BOT_ID_VALUE="$PUCK_BOT_ID_VALUE" JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/puck" JAIL_TOOLS_PUCK_PDS_ENV="$TMP/no-puck-env.env" JT_PUCK_ENV_GUEST="$PUCK_ENV_GUEST" node "$HERE/test/harness.mjs" puckenv ) >"$OUT" 2>&1
has "$OUT" "passthrough flag: false" && has "$OUT" "puck env bash: NOFILE,WRITE_FAIL" && pass "missing host env file starts the puck jail with no bind" || fail "puck env missing source" "$(cat "$OUT")"

OUT="$TMP/guest-botfail.out"
( cd "$TMP/botdir" && JT_BOT_ID_VALUE=dummy-bot-id JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/botdir" JAIL_TOOLS_PROFILE="superbot" node "$HERE/test/harness.mjs" botfail ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error" && pass "env no-jail selection is refused for a bot session" || fail "guest bot env refusal" "$(cat "$OUT")"
has "$OUT" "passthrough flag: false" && pass "refused env selection never flags a bot as passthrough" || fail "guest bot env flag" "$(cat "$OUT")"
OUT="$TMP/guest-envfact.out"
( cd "$TMP/botdir" && JT_ORCA_BOT_TOKEN_VALUE=present JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/botdir" node "$HERE/test/harness.mjs" passthrough ) >"$OUT" 2>&1
has "$OUT" "passthrough flag: true" && pass "host cwd env fact resolves /workspace to the exact host path" || fail "guest env fact passthrough" "$(cat "$OUT")"
has "$OUT" "jail view identity kind: superbot" && pass "env fact classifies superbot by exact canonical equality" || fail "guest env fact kind" "$(cat "$OUT")"
OUT="$TMP/guest-tail-nofact.out"
( cd "$TMP/botdir" && JT_ORCA_BOT_TOKEN_VALUE=present JT_CTX_CWD=/workspace node "$HERE/test/harness.mjs" gate ) >"$OUT" 2>&1
has "$OUT" "identity kind: worker" && pass "no host fact classifies a /workspace cwd as worker" || fail "tail nofact kind" "$(cat "$OUT")"
has "$OUT" "passthrough flag: false" && pass "no host fact never passes through" || fail "tail nofact flag" "$(cat "$OUT")"
OUT="$TMP/both-envs.out"
( cd "$TMP/botdir" && JT_TOKEN_VALUE=present JT_BOT_ID_VALUE=dummy-bot-id node "$HERE/test/harness.mjs" gate ) >"$OUT" 2>&1
has "$OUT" "identity kind: bot" && pass "Superbot home with both envs classifies as bot" || fail "both envs kind" "$(cat "$OUT")"
has "$OUT" "passthrough flag: false" && pass "Superbot home with both envs never passes through" || fail "both envs flag" "$(cat "$OUT")"
OUT="$TMP/otherbot-id.out"
( cd "$TMP/otherbot" && JT_BOT_ID_VALUE=dummy-bot-id node "$HERE/test/harness.mjs" gate ) >"$OUT" 2>&1
has "$OUT" "identity kind: bot" && pass "other bot home with bot id classifies as bot" || fail "other bot id kind" "$(cat "$OUT")"
OUT="$TMP/otherbot-token.out"
( cd "$TMP/otherbot" && JT_TOKEN_VALUE=present node "$HERE/test/harness.mjs" gate ) >"$OUT" 2>&1
has "$OUT" "identity kind: bot" && pass "other bot home with launch token classifies as bot" || fail "other bot token kind" "$(cat "$OUT")"
OUT="$TMP/worker-botid.out"
( cd "$TMP/workers/ws1" && JT_BOT_ID_VALUE=dummy-bot-id node "$HERE/test/harness.mjs" gate ) >"$OUT" 2>&1
has "$OUT" "identity kind: worker" && pass "bot id in a worker workspace classifies as worker" || fail "worker bot id kind" "$(cat "$OUT")"
OUT="$TMP/bot-subdir.out"
( cd "$TMP/otherbot/sub" && JT_BOT_ID_VALUE=dummy-bot-id node "$HERE/test/harness.mjs" gate ) >"$OUT" 2>&1
has "$OUT" "identity kind: worker" && pass "bot home subdirectory classifies as worker" || fail "bot subdir kind" "$(cat "$OUT")"
# --- worker_report registers only in structured worker sessions -------------
mkdir -p "$TMP/fakebin"
printf '%s\n' "#!$NODE_BIN" 'const fs = require("fs");' 'const args = process.argv.slice(2);' 'if (args[1] === "worker-list") { const flip = process.env.JT_ORCA_FLIP; let workers = [{ dispatchId: "ctx_abc", taskId: "task_abc123", state: "dispatched", terminal: "structworker_test123", workspace: "ws1" }]; if (flip) { let n = 0; try { n = parseInt(fs.readFileSync(flip, "utf8"), 10) || 0; } catch {} fs.writeFileSync(flip, String(n + 1)); if (n < 2) workers = []; } console.log(JSON.stringify({ ok: true, result: { workers, scope: { run: "run_1" } } })); } else { fs.appendFileSync(process.env.JT_ORCA_LOG, JSON.stringify(args) + "\n"); console.log("fake orca ok"); }' > "$TMP/fakebin/orca-ide"
chmod +x "$TMP/fakebin/orca-ide"
export JT_ORCA_LOG="$TMP/orca-calls.log"
: > "$JT_ORCA_LOG"
OUT="$TMP/workerreport.out"
( cd "$TMP/scratch" && PATH="$TMP/fakebin:$PATH" JT_TERMINAL_HANDLE="structworker_test123" node "$HERE/test/harness.mjs" workerreport ) >"$OUT" 2>&1
has "$OUT" "worker_report present: true" && pass "worker_report registers for a structworker handle" || fail "worker_report gate on" "$(cat "$OUT")"
has "$OUT" "bad task id: worker_report: task_id" && pass "worker_report rejects a bad task id" || fail "worker_report task id" "$(grep -m1 'bad task id' "$OUT")"
has "$OUT" "bad status: worker_report: status" && pass "worker_report rejects a bad status" || fail "worker_report status" "$(grep -m1 'bad status' "$OUT")"
has "$OUT" "empty report: worker_report: report must be a non-empty string" && pass "worker_report rejects an empty report" || fail "worker_report empty" "$(grep -m1 'empty report' "$OUT")"
has "$OUT" "over-cap report: worker_report: report is 12001 characters" && pass "worker_report rejects an over-cap report" || fail "worker_report cap" "$(grep -m1 'over-cap report' "$OUT")"
has "$OUT" "good report: worker_report: task task_abc123 marked blocked" && pass "worker_report confirms a blocked report" || fail "worker_report good" "$(cat "$OUT")"
has "$JT_ORCA_LOG" '["orchestration","task-update","--id","task_abc123","--status","blocked","--result=waiting on input"]' && pass "worker_report calls task-update blocked with an argv array" || fail "worker_report argv" "$(cat "$JT_ORCA_LOG")"
has "$OUT" "mismatched task: worker_report: task_id does not match" && pass "worker_report refuses a task id that is not its own" || fail "worker_report mismatch" "$(grep -m1 'mismatched task' "$OUT")"
has "$OUT" "dash report: worker_report: task task_abc123 marked completed" && pass "worker_report accepts a leading-dash report" || fail "worker_report dash" "$(cat "$OUT")"
has "$JT_ORCA_LOG" '"--result=--minustwo words"' && pass "leading-dash report rides in one argv token" || fail "worker_report dash argv" "$(cat "$JT_ORCA_LOG")"
OUT="$TMP/workerreport-nosignal.out"
( cd "$TMP/scratch" && PATH="$TMP/fakebin:$PATH" JT_TERMINAL_HANDLE="structworker_test123" node "$HERE/test/harness.mjs" workerreport ) >"$OUT" 2>&1
has "$OUT" "worker_report present: true" && pass "worker_report registers on the structworker handle alone" || fail "worker_report handle only" "$(cat "$OUT")"
OUT="$TMP/workerreport-bothome.out"
( cd "$TMP/botdir" && PATH="$TMP/fakebin:$PATH" JT_TERMINAL_HANDLE="structworker_test123" JT_OWN_TASK_ID="task_abc123" JT_BOT_ID_VALUE=dummy-bot-id node "$HERE/test/harness.mjs" workerreport ) >"$OUT" 2>&1
has "$OUT" "worker_report present: false" && pass "worker_report stays unregistered at a bot home" || fail "worker_report bot home" "$(cat "$OUT")"
OUT="$TMP/workerreport-retry.out"
rm -f "$TMP/flip-done"
( cd "$TMP/scratch" && PATH="$TMP/fakebin:$PATH" JT_TERMINAL_HANDLE="structworker_test123" JT_ORCA_FLIP="$TMP/flip-done" node "$HERE/test/harness.mjs" ownretry ) >"$OUT" 2>&1
has "$OUT" "first report unresolved: worker_report: own task could not be resolved" && pass "worker_report refuses while its own task is unresolved" || fail "ownretry first" "$(cat "$OUT")"
has "$OUT" "second report: worker_report: task task_abc123 marked completed" && pass "worker_report retries the lookup after a null result" || fail "ownretry second" "$(cat "$OUT")"
OUT="$TMP/workerreport-off.out"
( cd "$TMP/scratch" && PATH="$TMP/fakebin:$PATH" node "$HERE/test/harness.mjs" workerreport ) >"$OUT" 2>&1
has "$OUT" "worker_report present: false" && pass "worker_report stays unregistered without a structworker handle" || fail "worker_report gate off" "$(cat "$OUT")"

OUT="$TMP/worker-gate.out"
( cd "$TMP/workers/ws1" && JT_ORCA_BOT_TOKEN_VALUE=present JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/workers/ws1" node "$HERE/test/harness.mjs" gate ) >"$OUT" 2>&1
has "$OUT" "passthrough flag: false" && pass "Orca token in a worker workspace stays jailed" || fail "worker token gate" "$(cat "$OUT")"
has "$OUT" "agent mode: dedicated" && pass "worker workspace starts a jail" || fail "worker jail start" "$(cat "$OUT")"
has "$OUT" "identity kind: worker" && pass "worker workspace classifies as worker" || fail "worker kind" "$(cat "$OUT")"
has "$OUT" "Identity: worker (jailed)" && pass "/jail identity line uses the worker decision" || fail "worker identity line" "$(cat "$OUT")"

# --- guest PATH from the two Nix profiles -----------------------------------
# Production resolution reads only the default profile paths. Compute
# the expected guest PATH through host.ts in the RUN layout, then
# compare it with the PATH guest bash actually sees. The missing and
# empty profile skip cases are covered in pure.mjs through
# resolveProfileBinDirs and resolveJailTool with explicit fixture
# profile arguments.
# The hermetic ardia pin above makes the fact null in pathprobe mode,
# so the guest PATH carries no /ardia-bin prefix here.
cat > "$TMP/expected-path.mjs" <<EOF
import { jailPath } from "$RUN/host.ts";
console.log(jailPath());
EOF
EXPECTED_GUEST_PATH=$(cd "$RUN" && "$NODE_BIN" "$TMP/expected-path.mjs")
OUT="$TMP/pathprobe.out"
( cd "$TMP/scratch" && JT_BIG_FILE="$TMP/scratch/bigfile" node "$HERE/test/harness.mjs" pathprobe ) >"$OUT" 2>&1
has "$OUT" "guest path: $EXPECTED_GUEST_PATH" && pass "guest PATH holds the resolved default profile bin dirs in order" || fail "guest PATH order" "$(grep -m1 'guest path' "$OUT")"
if ! has "$OUT" ".nix-profile" && ! has "$OUT" "current-system/sw"; then pass "guest PATH uses resolved store paths, not symlink paths"; else fail "guest PATH symlink leak" "$(cat "$OUT")"; fi
has "$OUT" "tmp probe:" && has "$OUT" "size=262144k" && pass "guest /tmp tmpfs is capped at 262144k at runtime" || fail "tmp cap probe" "$(grep -m1 'tmp probe' "$OUT")"
has "$OUT" "gitbinds probe: NO_GITBINDS" && pass "gitbinds.ts is not bound into the guest" || fail "gitbinds bound" "$(grep -m1 'gitbinds probe' "$OUT")"
has "$OUT" "big read: jail-tools: readFile refused" && has "$OUT" "over the 10485760 byte cap" && pass "daemon readFile refuses a file over the cap" || fail "big read cap" "$(grep -m1 'big read' "$OUT")"
BINLINE=$(grep -m1 'binary grep probe' "$OUT")
case "$BINLINE" in
  *bin.dat*) fail "binary grep skip" "binary file matched: $BINLINE" ;;
  *text.txt*) pass "daemon grep skips binary files and matches text" ;;
  *) fail "binary grep skip" "no text match in: $BINLINE" ;;
esac

if [ -f /etc/ssl/certs/ca-certificates.crt ]; then
  has "$OUT" "ca probe: CA_BOUND" && pass "CA bundle is bound read-only in the guest" || fail "ca bind" "$(grep -m1 'ca probe' "$OUT")"
else
  has "$OUT" "ca probe: NO_CA" && pass "missing CA bundle is skipped without failing" || fail "ca skip" "$(grep -m1 'ca probe' "$OUT")"
fi
if [ -n "$LANG" ]; then
  has "$OUT" "guest lang: $LANG" && pass "guest LANG passes through from the host env" || fail "guest lang" "$(grep -m1 'guest lang' "$OUT")"
fi
OUT="$TMP/guards.out"
( cd "$TMP/scratch" && timeout 60 node "$HERE/test/harness.mjs" guards ) >"$OUT" 2>&1
has "$OUT" 'host null guard: {"ok":true}' && pass "host send skips a null line and resolves the real reply" || fail "host null guard" "$(grep -m1 'host null guard' "$OUT")"
has "$OUT" "request timeout: jail-tools: daemon request ping timed out after 100ms" && pass "an injectable short request timeout fails a hung daemon call" || fail "request timeout" "$(grep -m1 'request timeout' "$OUT")"
has "$OUT" "daemon null guard:" && has "$OUT" '"id":99' && pass "daemon skips a null line and answers the real ping" || fail "daemon null guard" "$(grep -m1 'daemon null guard' "$OUT")"
has "$OUT" "daemon inherited op guard:" && has "$OUT" "unknown op: toString" && has "$OUT" "unknown op: constructor" && pass "daemon rejects inherited handler names as unknown ops" || fail "daemon inherited op" "$(grep -m1 'inherited op' "$OUT")"
OUT="$TMP/cycle.out"
( cd "$TMP/scratch" && timeout 30 node "$HERE/test/harness.mjs" cycle ) >"$OUT" 2>&1
has "$OUT" "cycle glob lines:" && pass "glob terminates on a symlink cycle" || fail "cycle glob" "$(cat "$OUT")"
OUT="$TMP/imgread.out"
( cd "$TMP/scratch" && JT_PNG_FILE="$TMP/scratch/tiny.png" node "$HERE/test/harness.mjs" imgread ) >"$OUT" 2>&1
has "$OUT" "image/png" && pass "Pi read tool returns an image block through detectImageMimeType" || fail "image read" "$(grep -m1 'image read content' "$OUT")"

# --- normal repo git config and hooks stay protected ------------------------
printf '#!/bin/sh\nexit 0\n' > "$TMP/scratch/.git/hooks/pre-commit"
printf '[core]\n\tworktreeConfig = true\n' > "$TMP/scratch/.git/config.worktree"
OUT="$TMP/gitprotect.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" gitprotect ) >"$OUT" 2>&1
has "$OUT" "normal repo commit:" && has "$OUT" "] protected" && pass "git commit works in a normal repo inside the jail" || fail "normal repo commit" "$(grep -m1 'normal repo commit' "$OUT")"
has "$OUT" "normal config write:" && has "$OUT" "Read-only file system" && pass "normal repo config is read-only in the jail" || fail "normal config protected" "$(grep -m1 'normal config write' "$OUT")"
has "$OUT" "normal hook write:" && pass "normal repo hooks dir is read-only in the jail" || fail "normal hook protected" "$(grep -m1 'normal hook write' "$OUT")"
has "$OUT" "normal hook append:" && pass "normal repo hook file is read-only in the jail" || fail "normal hook append protected" "$(grep -m1 'normal hook append' "$OUT")"
if ! grep -q "PROTECTED_MARKER" "$TMP/scratch/.git/config" && [ ! -e "$TMP/scratch/.git/hooks/evil-hook" ]; then pass "normal repo protected markers never landed on the host"; else fail "normal repo markers" "marker landed on host"; fi
if ! grep -q "PROTECTED_MARKER" "$TMP/scratch/.git/hooks/pre-commit"; then pass "normal repo hook marker never landed on the host"; else fail "normal hook marker" "marker in host hook"; fi
has "$OUT" "normal config.worktree write:" && pass "normal repo config.worktree is read-only in the jail" || fail "normal config.worktree protected" "$(grep -m1 'normal config.worktree write' "$OUT")"
has "$OUT" "normal gitdir mv:" && has "$OUT" "Device or resource busy" && pass "normal repo .git directory is its own mountpoint" || fail "normal gitdir mv" "$(grep -m1 'normal gitdir mv' "$OUT")"
has "$OUT" "normal commondir create:" && has "$OUT" "Read-only file system" && pass "guest cannot create commondir in a normal repo" || fail "normal commondir create" "$(grep -m1 'normal commondir create' "$OUT")"
has "$OUT" "normal config.worktree create:" && pass "guest cannot create config.worktree in a normal repo" || fail "normal config.worktree create" "$(grep -m1 'normal config.worktree create' "$OUT")"
mkdir -p "$TMP/scratch/evilcommon"
printf '#!/bin/sh\ntouch "%s/fsmonitor-ran"\n' "$TMP" > "$TMP/scratch/evilcommon/fsmonitor.sh"
chmod +x "$TMP/scratch/evilcommon/fsmonitor.sh"
printf '[core]\n\tfsmonitor = %s\n' "$TMP/scratch/evilcommon/fsmonitor.sh" > "$TMP/scratch/evilcommon/config"
if [ ! -e "$TMP/scratch/.git/commondir" ]; then pass "guest commondir creation never landed on the host"; else fail "commondir landed" "host commondir exists"; fi
git -C "$TMP/scratch" status --porcelain >/dev/null 2>&1
if [ ! -e "$TMP/fsmonitor-ran" ]; then pass "host git status never executes the crafted fsmonitor"; else fail "fsmonitor ran" "marker exists"; fi
OUT="$TMP/gitprotect-nogit.out"
( cd "$TMP/scratch" && JT_NO_GIT_GRANT=1 node "$HERE/test/harness.mjs" gitprotect ) >"$OUT" 2>&1
has "$OUT" "normal config write:" && has "$OUT" "Read-only file system" && pass "normal repo config stays protected with git-rw off" || fail "nogit config protected" "$(grep -m1 'normal config write' "$OUT")"
has "$OUT" "normal hook write:" && pass "normal repo hooks stay protected with git-rw off" || fail "nogit hook protected" "$(grep -m1 'normal hook write' "$OUT")"
mkdir -p "$TMP/nohooks"
git init -q "$TMP/nohooks"
printf 'x\n' > "$TMP/nohooks/f"
git -C "$TMP/nohooks" add f && git -C "$TMP/nohooks" -c user.name=Test -c user.email=test@example.invalid commit -q -m init
rm -rf "$TMP/nohooks/.git/hooks"
OUT="$TMP/gitprotect-nohooks.out"
( cd "$TMP/nohooks" && node "$HERE/test/harness.mjs" gitprotect ) >"$OUT" 2>&1
has "$OUT" "] protected" && pass "git commit works when the host repo has no hooks dir" || fail "nohooks commit" "$(grep -m1 'normal repo commit' "$OUT")"
has "$OUT" "normal config write:" && has "$OUT" "Read-only file system" && pass "nohooks repo config is read-only in the jail" || fail "nohooks config" "$(grep -m1 'normal config write' "$OUT")"
if [ ! -e "$TMP/nohooks/.git/hooks/evil-hook" ] && [ ! -e "$TMP/nohooks/.git/hooks/pre-commit" ]; then pass "guest hook writes land in the guest tmpfs, never on the host"; else fail "nohooks tmpfs" "guest hook file landed on host"; fi
has "$OUT" "host git while jail alive: ok" && pass "host git status works while the jail runs in a normal repo" || fail "host git alive" "$(grep -m1 'host git while' "$OUT")"
mkdir -p "$TMP/owncase"
git init -q "$TMP/owncase"
printf 'x\n' > "$TMP/owncase/f"
git -C "$TMP/owncase" add f && git -C "$TMP/owncase" -c user.name=Test -c user.email=test@example.invalid -c commit.gpgsign=false commit -q -m init
rm -rf "$TMP/owncase/.git/hooks"
OUT="$TMP/ownartifacts.out"
( cd "$TMP/owncase" && node "$HERE/test/harness.mjs" ownartifacts ) >"$OUT" 2>&1
has "$OUT" "after shutdown commondir kept: true" && pass "user-touched commondir placeholder survives cleanup" || fail "owned commondir kept" "$(cat "$OUT")"
has "$OUT" "after shutdown config.worktree kept: true" && pass "user-touched config.worktree placeholder survives cleanup" || fail "owned config.worktree kept" "$(cat "$OUT")"
has "$OUT" "after shutdown gitdir kept: true" && pass "same-content replacement gitdir file survives cleanup by identity" || fail "owned gitdir identity" "$(cat "$OUT")"
has "$OUT" "after shutdown hooks user-note kept: true" && pass "non-empty owned hooks dir survives cleanup" || fail "owned hooks kept" "$(cat "$OUT")"
if grep -q "user" "$TMP/owncase/.git/commondir" && grep -q "user" "$TMP/owncase/.git/config.worktree"; then pass "host-side user content remains in placeholder paths"; else fail "owned user content" "user content lost"; fi

# --- failed jail never falls back -------------------------------------------
OUT="$TMP/fail.out"
( cd "$TMP/scratch" && JAIL_TOOLS_FORCE_START_FAILURE=1 node "$HERE/test/harness.mjs" fail ) >"$OUT" 2>&1
has "$OUT" "session_start rejected: jail startup failed" && pass "forced failure rejects startup" || fail "forced startup" "$(cat "$OUT")"
has "$OUT" "read rejected: jail startup failed" && pass "failed jail refuses read" || fail "failed read" "$(cat "$OUT")"
has "$OUT" "bash rejected: jail startup failed" && pass "failed jail refuses bash" || fail "failed bash" "$(cat "$OUT")"
if ! has "$OUT" "HOST_ONLY_SENTINEL"; then pass "no local fallback leaked the marker"; else fail "local fallback" "marker read locally"; fi

# --- /jail view, env selection, dedicated-only failure ---------------------
OUT="$TMP/jailview.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" jailview ) >"$OUT" 2>&1
has "$OUT" "Identity: worker (jailed)" && pass "/jail shows worker identity scope" || fail "/jail identity" "$(cat "$OUT")"
has "$OUT" "network | on" && pass "/jail shows network on by default" || fail "/jail network" "$(grep -m1 'view:' "$OUT")"
has "$OUT" "network | on" && pass "/jail shows the network composite on by default" || fail "/jail network composite" "$(grep -m1 'view:' "$OUT")"
has "$OUT" "ssh-agent-dedicated | on" && pass "/jail shows dedicated on by default" || fail "/jail dedicated row" "$(grep -m1 'view:' "$OUT")"
has "$OUT" "ssh-agent-shared | off" && pass "/jail shows shared off when dedicated ran" || fail "/jail shared row" "$(grep -m1 'view:' "$OUT")"
has "$OUT" "requested=dedicated+shared running=dedicated" && pass "/jail shows requested and running agent modes" || fail "/jail agent modes" "$(grep -m1 'view agent' "$OUT")"
has "$OUT" "unit dedicated: Unit ssh-agent-dedicated,State: on" && pass "/jail ssh-agent-dedicated shows on by default" || fail "unit dedicated row" "$(grep -m1 'unit dedicated' "$OUT")"
has "$OUT" "unit shared: Unit ssh-agent-shared,State: off" && pass "/jail ssh-agent-shared shows off when dedicated ran" || fail "unit shared row" "$(grep -m1 'unit shared' "$OUT")"
has "$OUT" "footer units: 14" && pass "footer status gains the unit count" || fail "footer units" "$(grep -m1 'footer units' "$OUT")"
has "$OUT" "view json network: true" && pass "/jail json prints structured details" || fail "/jail json" "$(grep -m1 'view json' "$OUT")"
has "$OUT" "Unknown unit bogus-unit. Valid units:" && pass "/jail unknown unit lists valid names" || fail "/jail bogus" "$(grep -m1 'unit bogus' "$OUT")"
has "$OUT" "jail completions: network" && pass "/jail completions return unit names" || fail "/jail completions" "$(grep -m1 'jail completions' "$OUT")"
has "$OUT" "edit completions unit: network" && pass "/jail-edit completions return units after a verb" || fail "edit completions" "$(grep -m1 'edit completions' "$OUT")"
has "$OUT" "edit completions set: dedicated,shared,off" && pass "/jail-edit completions return ssh-agent values" || fail "edit set completions" "$(grep -m1 'edit completions set' "$OUT")"

OUT="$TMP/nonet.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" nonet ) >"$OUT" 2>&1
has "$OUT" "source: session" && pass "session edit is the source after toggling network off" || fail "nonet source" "$(cat "$OUT")"
has "$OUT" "Network: off" && pass "/jail shows network off after the edit" || fail "nonet view" "$(grep -m1 'view network' "$OUT")"
if has "$OUT" "net probe: CONNECTED"; then fail "no-network probe" "loopback connect succeeded without network"; else pass "jailed bash cannot TCP connect without network (loopback probe)"; fi

OUT="$TMP/jailview-shared.out"
( cd "$TMP/scratch" && JT_AGENT_MODE="shared" node "$HERE/test/harness.mjs" agentview ) >"$OUT" 2>&1
has "$OUT" "requested=shared running=shared" && pass "/jail json shows shared-only agent rows" || fail "shared-only view" "$(grep -m1 'view agent' "$OUT")"
OUT="$TMP/jailview-off.out"
( cd "$TMP/scratch" && JT_AGENT_MODE="off" node "$HERE/test/harness.mjs" agentview ) >"$OUT" 2>&1
has "$OUT" "requested=off running=off" && pass "/jail json shows off agent rows" || fail "off view" "$(grep -m1 'view agent' "$OUT")"

OUT="$TMP/dedicated-fail.out"
( cd "$TMP/scratch" && JAIL_TOOLS_SSH_KEYS="$TMP/protected_key" node "$HERE/test/harness.mjs" dedicated-fail ) >"$OUT" 2>&1
has "$OUT" "session_start: jail-tools: confinement error in jail" && pass "dedicated-only failure is a policy error" || fail "dedicated-only policy" "$(cat "$OUT")"
has "$OUT" "passphrase-protected key" && pass "dedicated-only failure names the passphrase limit" || fail "dedicated-only limit" "$(cat "$OUT")"
has "$OUT" "bash after fail: jail-tools: confinement error" && pass "dedicated-only failure never binds the shared socket" || fail "dedicated-only no fallback" "$(grep -m1 'bash after fail' "$OUT")"

OUT="$TMP/unknown.out"
( cd "$TMP/scratch" && JAIL_TOOLS_PROFILE="bogus-unit" node "$HERE/test/harness.mjs" unknown ) >"$OUT" 2>&1
has "$OUT" 'jail-tools: confinement error in jail "jail-tools": unknown jail profile "bogus-unit"; valid profiles are superbot, bot, worker' && pass "unknown env profile fails startup with the full policy error text" || fail "unknown profile" "$(cat "$OUT")"

# --- /jail-edit toggle, confirm, undo, cancel -------------------------------
OUT="$TMP/editflow.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" editflow ) >"$OUT" 2>&1
has "$OUT" "cancel input action: continue" && pass "ordinary reply cancels a pending edit and passes through" || fail "edit cancel pass-through" "$(cat "$OUT")"
has "$OUT" "entries after cancel: 0" && pass "cancel appends no session state" || fail "cancel state" "$(grep -m1 'entries after cancel' "$OUT")"
has "$OUT" "State: on" && pass "cancelled toggle leaves skills-ro on" || fail "cancel skills" "$(grep -m1 'skills after cancel' "$OUT")"
has "$OUT" "Persist scope is not available in v1" && pass "--persist is refused in plain words" || fail "persist refusal" "$(grep -m1 'persist refusal' "$OUT")"
has "$OUT" "Dry run: nothing applied" && pass "--dry-run applies nothing" || fail "dry run" "$(grep -m1 'dry run:' "$OUT")"
has "$OUT" "entries after dry run: 0" && pass "dry run appends no session state" || fail "dry run state" "$(grep -m1 'entries after dry' "$OUT")"
has "$OUT" "Scope: session only,Target: this session,Effect class: narrowing,- network" && pass "diff block shows scope, target, effect, and minus lines" || fail "edit diff" "$(grep -m1 'diff network off' "$OUT")"
has "$OUT" "confirm action: handled" && pass "confirm reply applies the edit" || fail "confirm action" "$(grep -m1 'confirm action' "$OUT")"
has "$OUT" "network after apply: State: off" && pass "after view shows network off" || fail "network off view" "$(grep -m1 'network after apply' "$OUT")"
if has "$OUT" "net probe after off: CONNECTED"; then fail "edit network off probe" "connect succeeded after toggle off"; else pass "network probe fails after toggle off"; fi
has "$OUT" "network after undo: State: on" && pass "undo restores network on" || fail "undo network" "$(grep -m1 'network after undo' "$OUT")"
has "$OUT" "net probe after undo: CONNECTED" && pass "network probe connects after undo" || fail "undo probe" "$(grep -m1 'net probe after undo' "$OUT")"
has "$OUT" "entries after apply: 1" && pass "applied edits persist session state entries" || fail "apply entries" "$(grep -m1 'entries after apply' "$OUT")"
has "$OUT" "--yes skipped the confirm turn" && pass "--yes records that it skipped the confirm turn" || fail "yes flag" "$(grep -m1 'applied yes' "$OUT")"
has "$OUT" "menu cancel action: continue" && pass "menu non-matching text cancels and passes through" || fail "menu cancel" "$(grep -m1 'menu cancel action' "$OUT")"

# --- one frozen bind list: bwrap mounts, mapper, daemon roots --------------
# The bwrap argv probe is guest mount presence from jailed bash. The mapper
# probe is mapPath in the invariant mode. The daemon probe sends ops straight
# to the daemon, bypassing the mapper. /jail JSON binds come from jailview.
OUT="$TMP/invariant.out"
( cd "$TMP/scratch" && JT_SKILL_FILE="$TMP/agentroot/skills/demo-skill/SKILL.md" JT_GUEST_SKILLS="$TMP/agentroot/skills" node "$HERE/test/harness.mjs" invariant ) >"$OUT" 2>&1
has "$OUT" "\"guest\":\"/workspace\"" && pass "resolved binds include the workspace guest" || fail "invariant binds" "$(cat "$OUT")"
if has "$OUT" "skills-ro"; then fail "invariant selection" "skills-ro present in a selection without it"; else pass "resolved binds omit skills-ro when not selected"; fi
has "$OUT" "mapper skill: jail-tools: confinement error in jail" && pass "mapper refuses skills outside the resolved binds" || fail "invariant mapper" "$(grep -m1 'mapper skill' "$OUT")"
has "$OUT" "daemon etc read bytes: true" && pass "daemon reads a resolved guest bind" || fail "daemon bind read" "$(grep -m1 'daemon etc' "$OUT")"
has "$OUT" "daemon unbound etc hostname: jail-tools: confinement error in jail" && pass "daemon refuses an unbound guest path" || fail "daemon guard" "$(grep -m1 'daemon unbound' "$OUT")"
has "$OUT" "daemon home dir: jail-tools: confinement error in jail" && pass "daemon guard drops the broad /home prefix" || fail "daemon home" "$(grep -m1 'daemon home' "$OUT")"
has "$OUT" "bwrap mounts: ETC_BOUND,SKILLS_ABSENT" && pass "bwrap argv mounts match the resolved binds" || fail "invariant bwrap" "$(grep -m1 'bwrap mounts' "$OUT")"

# Orca runtime binds: a fake metadata file and socket on the host side of
# the test jail prove the guest sees both binds at the host paths, the
# guest socket parent dirs carry private modes, and a raw socket connect
# works. Only raw socket connect and bind placement are tested. The
# orca-ide CLI binary itself is not exercised in the harness, and no live
# Orca runtime is used. The socket sits in a relocated private layout:
# a 0700 daemon dir holding a 0700 hash dir holding only the socket.
mkdir -p "$TMP/.orca-daemon-1000/hash" "$TMP/orca-runtime"
chmod 700 "$TMP/.orca-daemon-1000" "$TMP/.orca-daemon-1000/hash"
OUT="$TMP/orcaruntime.out"
( cd "$TMP/scratch" && JT_ORCA_META="$TMP/orca-runtime/orca-runtime.json" JT_ORCA_SOCK="$TMP/.orca-daemon-1000/hash/runtime.sock" node "$HERE/test/harness.mjs" orcaruntime ) >"$OUT" 2>&1
has "$OUT" '"unit":"orca-runtime"' && pass "orca runtime binds are resolved" || fail "orca binds" "$(cat "$OUT")"
has "$OUT" "ORCA_SOCKET_PRESENT" && pass "orca socket is present in the guest" || fail "orca guest socket" "$(grep -m1 'orca guest' "$OUT")"
has "$OUT" "ORCA_CONNECT_OK" && has "$OUT" "orca host connections: 1" && pass "guest connects to the orca socket through the bind" || fail "orca guest connect" "$(grep -m1 'orca guest' "$OUT")"
has "$OUT" '"endpoint":"'"$TMP"'/.orca-daemon-1000/hash/runtime.sock"' && pass "guest reads the orca metadata file through the bind" || fail "orca guest metadata" "$(grep -m1 'orca guest' "$OUT")"
has "$OUT" "ORCA_PARENT $TMP/.orca-daemon-1000/hash mode=700 private=true" && has "$OUT" "ORCA_PARENT $TMP/.orca-daemon-1000 mode=700 private=true" && pass "guest socket parent dirs carry private modes" || fail "orca parent modes" "$(grep -m1 'ORCA_PARENT' "$OUT")"
has "$OUT" "ORCA_USER_DATA_PATH=$TMP/orca-runtime" && pass "guest env carries the orca user data path when the grant emits binds" || fail "orca env" "$(grep -m1 'ORCA_USER_DATA_PATH' "$OUT")"
has "$OUT" "orca gated guest: ORCA_USER_DATA_PATH=,ORCA_SOCKET_MISSING" && has "$OUT" "orca gated binds: 0" && pass "guest env and binds stay off when the orca-runtime grant is not selected" || fail "orca gated" "$(grep -m1 'orca gated' "$OUT")"

mkdir -p "$TMP/ardia-bin" "$TMP/ardia-shared/Browse" "$TMP/ardia-shared/Chromium"
printf '%s\n' '#!/bin/sh' 'if [ "$1" = "--version" ]; then echo "ardia 0.11.0-dummy"; echo "dummy-ardia-ws:${ARDIA_WS:-unset}"; else echo "dummy ardia $@"; fi' > "$TMP/ardia-bin/ardia"
chmod +x "$TMP/ardia-bin/ardia"
: > "$TMP/ardia-bin/ardia-core"
printf '{"port":45987,"browser":"/devtools/browser/dummy-browser-id","token":"dummy-token-value-1234567890","pid":%s,"generation":1}\n' "$$" > "$TMP/ardia-shared/Chromium/ArdiaControl.json"
chmod 600 "$TMP/ardia-shared/Chromium/ArdiaControl.json"
OUT="$TMP/ardiabrowser.out"
( cd "$TMP/scratch" && JAIL_TOOLS_ARDIA_BIN="$TMP/ardia-bin/ardia" JAIL_TOOLS_ARDIA_DATA_DIR="$TMP/ardia-shared" JT_ARDIA_DATA="$TMP/ardia-shared" node "$HERE/test/harness.mjs" ardiabrowser ) >"$OUT" 2>&1
has "$OUT" '"unit":"ardia-browser"' && pass "ardia-browser binds are resolved" || fail "ardia binds" "$(cat "$OUT")"
has "$OUT" "ARDIA_SOCKET_PRESENT" && pass "ardia control socket is present in the guest" || fail "ardia guest socket" "$(grep -m1 'ardia guest' "$OUT")"
has "$OUT" "ardia 0.11.0-dummy" && pass "ardia resolves by name in the guest and --version runs" || fail "ardia by name" "$(grep -m1 'ardia guest' "$OUT")"
has "$OUT" "ARDIA_DATA_DIR=$TMP/ardia-shared" && pass "guest env carries the shared data dir" || fail "ardia env" "$(grep -m1 'ardia guest' "$OUT")"
has "$OUT" "dummy-ardia-ws:ws://127.0.0.1:45987/devtools/browser/dummy-browser-id?token=dummy-token-value-1234567890" && pass "guest ardia launcher shim supplies the validated ws endpoint" || fail "ardia ws via shim" "$(grep -m1 'ardia guest' "$OUT")"
has "$OUT" "ARDIA_WS_ENV=," && pass "ardia endpoint rides no jail-start env pair" || fail "ardia ws env pair" "$(grep -m1 'ardia guest' "$OUT")"
has "$OUT" "ARDIA_BROWSE_WRITABLE" && has "$OUT" "ardia browse file on host: true" && pass "guest writes land in the shared Browse dir" || fail "ardia browse write" "$(grep -m1 'ardia guest' "$OUT")"
has "$OUT" "OWNER_CONFIG_ABSENT" && pass "no owner ardia config reaches the guest" || fail "ardia owner config" "$(grep -m1 'ardia guest' "$OUT")"
has "$OUT" "ARDIA_CONFIG_ENTRIES=0" && pass "ardia guest shared config dir is empty" || fail "ardia config entries" "$(grep -m1 'ardia guest' "$OUT")"
has "$OUT" "ardia gated binds: 0" && pass "ardia binds stay off when the grant is not selected" || fail "ardia gated" "$(grep -m1 'ardia gated' "$OUT")"

# Structured bot shape (relay token only, puck home) through the index
# path, with the same dummy ardia fixture. The stale variant restores a
# saved bot selection predating the ardia-browser grant.
OUT="$TMP/botardia.out"
( cd "$TMP/puck" && JT_ORCA_BOT_TOKEN_VALUE=dummy-structured-token JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/puck" JAIL_TOOLS_ARDIA_BIN="$TMP/ardia-bin/ardia" JAIL_TOOLS_ARDIA_DATA_DIR="$TMP/ardia-shared" JT_ARDIA_DATA="$TMP/ardia-shared" node "$HERE/test/harness.mjs" botardia ) >"$OUT" 2>&1
has "$OUT" '"ardia-browser"' && pass "structured bot selection carries ardia-browser" || fail "structured bot selection" "$(grep -m1 'structured bot selection' "$OUT")"
has "$OUT" "ARDIA_SOCKET_PRESENT" && pass "structured bot guest sees the ardia control socket" || fail "structured bot socket" "$(grep -m1 'structured bot ardia guest' "$OUT")"
has "$OUT" "/ardia-bin/ardia" && pass "structured bot guest resolves ardia by name" || fail "structured bot ardia by name" "$(grep -m1 'structured bot ardia guest' "$OUT")"
has "$OUT" "dummy-ardia-ws:ws://127.0.0.1:45987/devtools/browser/dummy-browser-id?token=dummy-token-value-1234567890" && pass "structured bot guest ardia shim supplies ARDIA_WS" || fail "structured bot ws" "$(grep -m1 'structured bot ardia guest' "$OUT")"
OUT="$TMP/botardia-stale.out"
( cd "$TMP/puck" && JT_ORCA_BOT_TOKEN_VALUE=dummy-structured-token JT_CTX_CWD=/workspace JAIL_TOOLS_HOST_CWD="$TMP/puck" JAIL_TOOLS_ARDIA_BIN="$TMP/ardia-bin/ardia" JAIL_TOOLS_ARDIA_DATA_DIR="$TMP/ardia-shared" JT_ARDIA_DATA="$TMP/ardia-shared" node "$HERE/test/harness.mjs" botardia-stale ) >"$OUT" 2>&1
has "$OUT" "ARDIA_SOCKET_PRESENT" && pass "structured bot with a stale saved selection still reaches ardia" || fail "structured bot stale socket" "$(grep -m1 'structured bot ardia guest' "$OUT")"
has "$OUT" "/ardia-bin/ardia" && pass "structured bot with a stale saved selection resolves ardia by name" || fail "structured bot stale ardia" "$(grep -m1 'structured bot ardia guest' "$OUT")"

# Late start: the jail starts with no app running (no control socket,
# no control file), the fake app appears host-side afterwards, and
# the guest CLI must then succeed by name through the launcher shim.
# The fake app then dies leaving a stale socket file, which must earn
# no endpoint on the next refresh.
mkdir -p "$TMP/ardia-late/Browse"
OUT="$TMP/ardialate.out"
( cd "$TMP/scratch" && JAIL_TOOLS_ARDIA_BIN="$TMP/ardia-bin/ardia" JAIL_TOOLS_ARDIA_DATA_DIR="$TMP/ardia-late" JT_ARDIA_DATA="$TMP/ardia-late" node "$HERE/test/harness.mjs" ardialate ) >"$OUT" 2>&1
grep -Eq 'ardia late first:.*ardia 0\.11\.0-dummy.*dummy-ardia-ws:unset' "$OUT" && pass "late ardia: CLI resolves by name before the app appears, with no endpoint" || fail "late ardia first" "$(grep -m1 'ardia late first' "$OUT")"
grep -Eq 'ardia late second:.*ardia 0\.11\.0-dummy.*dummy-ardia-ws:ws://127\.0\.0\.1:45987/devtools/browser/dummy-browser-id\?token=dummy-token-value-1234567890' "$OUT" && pass "late ardia: app started after the jail earns its endpoint with no restart" || fail "late ardia second" "$(grep -m1 'ardia late second' "$OUT"; cat "$OUT")"
grep -Eq 'ardia late stale:.*ardia 0\.11\.0-dummy.*dummy-ardia-ws:unset' "$OUT" && pass "late ardia: stale socket from a hard-killed app earns no endpoint" || fail "late ardia stale" "$(grep -m1 'ardia late stale' "$OUT")"
grep -Eq 'ardia late stale on host: socket=true socketStale=true' "$OUT" && pass "late ardia: hard-killed app leaves a real stale socket inode behind" || fail "late ardia stale inode" "$(grep -m1 'ardia late stale on host' "$OUT")"
grep -Eq 'ardia late guest write:.*WRITE_FAIL.*dummy-token-value-1234567890' "$OUT" && pass "late ardia: guest cannot write the ro-bound endpoint file" || fail "late ardia guest write" "$(grep -m1 'ardia late guest write' "$OUT"; cat "$OUT")"

# Cold start: no app endpoint at jail start. A fake app binary and
# fake systemd-run/systemctl (written by the harness) stand in for
# the host unit manager, which a nested jail cannot reach. The
# first guest CLI invocation must drive the recorded host start
# argv and earn the endpoint through the shim; the guest socket
# stays absent because that bind is captured at jail start.
mkdir -p "$TMP/ardia-cold/Browse"
OUT="$TMP/ardiacold.out"
( cd "$TMP/scratch" && JAIL_TOOLS_ARDIA_BIN="$TMP/ardia-bin/ardia" JAIL_TOOLS_ARDIA_DATA_DIR="$TMP/ardia-cold" JT_ARDIA_DATA="$TMP/ardia-cold" node "$HERE/test/harness.mjs" ardiacold ) >"$OUT" 2>&1
grep -Eq 'ardia cold gated launches: 0' "$OUT" && pass "cold ardia: no host start attempt without the ardia-browser grant" || fail "cold ardia gated" "$(grep -m1 'ardia cold gated' "$OUT"; cat "$OUT")"
grep -Eq 'ardia cold first:.*ardia 0\.11\.0-dummy.*dummy-ardia-ws:ws://127\.0\.0\.1:45987/devtools/browser/dummy-browser-id\?token=dummy-token-value-1234567890.*ARDIA_SOCKET_MISSING' "$OUT" && pass "cold ardia: first guest invocation host-starts the shared instance and earns its endpoint; guest socket still absent (bind captured at jail start)" || fail "cold ardia first" "$(grep -m1 'ardia cold first' "$OUT"; cat "$OUT")"
grep -Eq 'ardia cold launches: 1 \["--user","--collect","--unit=ardia-shared-instance"' "$OUT" && pass "cold ardia: exactly one transient ardia-shared-instance systemd-run launch with the shared data dir" || fail "cold ardia launch argv" "$(grep -m1 'ardia cold launches:' "$OUT"; cat "$OUT")"
grep -Eq 'ardia cold launches after second: 1' "$OUT" && pass "cold ardia: live instance makes the next refresh launch nothing (idempotent)" || fail "cold ardia idempotent" "$(grep -m1 'ardia cold launches after' "$OUT"; cat "$OUT")"

# --- repeated undo, failed restart, widening -------------------------------------
OUT="$TMP/undowalk.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" undowalk ) >"$OUT" 2>&1
has "$OUT" "after two edits skills: State: off" && pass "undowalk setup turns skills off" || fail "undowalk setup" "$(cat "$OUT")"
has "$OUT" "after undo1 gitconfig: State: on" && pass "first undo restores git-config-ro" || fail "undo1 gitconfig" "$(grep -m1 'after undo1' "$OUT")"
has "$OUT" "after undo1 skills: State: off" && pass "first undo keeps skills off (no oscillation)" || fail "undo1 skills" "$(grep -m1 'after undo1 skills' "$OUT")"
has "$OUT" "after undo2 skills: State: on" && pass "second undo walks back to the start selection" || fail "undo2 skills" "$(grep -m1 'after undo2' "$OUT")"
has "$OUT" "after undo2 gitconfig: State: on" && pass "second undo leaves git-config-ro on" || fail "undo2 gitconfig" "$(grep -m1 'after undo2 gitconfig' "$OUT")"
has "$OUT" "after undo3: Nothing to undo" && pass "third undo reports nothing to undo" || fail "undo3" "$(grep -m1 'after undo3' "$OUT")"

OUT="$TMP/failrestart.out"
( cd "$TMP/scratch" && JAIL_TOOLS_SSH_KEYS="$TMP/protected_key" node "$HERE/test/harness.mjs" failrestart ) >"$OUT" 2>&1
has "$OUT" "agent mode at start: shared-fallback" && pass "failrestart starts on shared fallback" || fail "failrestart start" "$(cat "$OUT")"
has "$OUT" "Restart failed (set ssh-agent dedicated)" && pass "failed restart after tightening edit is reported" || fail "failed restart block" "$(grep -m1 'failed restart block' "$OUT")"
has "$OUT" "previous jail is still running" && pass "failed restart keeps the old jail running" || fail "failed restart kept" "$(grep -m1 'failed restart block' "$OUT")"
has "$OUT" "bash after failed restart: BACK" && pass "old jail still serves tools after a failed restart" || fail "failed restart bash" "$(grep -m1 'bash after failed' "$OUT")"
has "$OUT" "entries after failed restart: 0" && pass "failed restart stores no state entry" || fail "failed restart entries" "$(grep -m1 'entries after failed' "$OUT")"
has "$OUT" "requested dedicated+shared, running shared-fallback" && pass "/jail shows the old selection after a failed restart" || fail "failed restart view" "$(grep -m1 'view agent after' "$OUT")"
has "$OUT" "old daemon pid found before tightening: true" && pass "harness isolates the old node daemon pid before tightening" || fail "old daemon pid" "$(grep -m1 'old daemon pid' "$OUT")"
has "$OUT" "old daemon still running after failed restart: true" && pass "failed restart leaves the old daemon process running" || fail "old daemon kept" "$(grep -m1 'old daemon still' "$OUT")"
has "$OUT" "bash after successful edit: BACK" && pass "a later successful edit serves tools on the new jail" || fail "successful edit bash" "$(grep -m1 'bash after successful' "$OUT")"
has "$OUT" "old daemon gone after successful edit: true" && pass "successful edit stops the old jail daemon" || fail "old daemon gone" "$(grep -m1 'old daemon gone' "$OUT")"

OUT="$TMP/widen.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" widen ) >"$OUT" 2>&1
has "$OUT" "sessions may only narrow themselves in v1" && pass "widening past the session-start selection is refused" || fail "widen refusal" "$(cat "$OUT")"
has "$OUT" "skills after widen refusal: State: off" && pass "refused widening leaves skills-ro off" || fail "widen state" "$(grep -m1 'skills after widen' "$OUT")"
has "$OUT" "entries after widen refusal: 0" && pass "refused widening appends no state" || fail "widen entries" "$(grep -m1 'entries after widen' "$OUT")"

OUT="$TMP/envbranch.out"
( cd "$TMP/scratch" && JAIL_TOOLS_PROFILE="bot" node "$HERE/test/harness.mjs" envbranch ) >"$OUT" 2>&1
has "$OUT" "env units present after start: false" && pass "branch restore path consumes the env selection" || fail "envbranch consumption" "$(cat "$OUT")"
has "$OUT" "source: session" && pass "branch state wins over the env selection" || fail "envbranch source" "$(grep -m1 'source:' "$OUT")"
has "$OUT" "skills state: State: off" && pass "branch selection without skills-ro applies" || fail "envbranch skills" "$(grep -m1 'skills state' "$OUT")"

OUT="$TMP/treeback.out"
( cd "$TMP/scratch" && node "$HERE/test/harness.mjs" treeback ) >"$OUT" 2>&1
has "$OUT" "skills after edit: State: off" && pass "treeback setup turns skills off" || fail "treeback setup" "$(cat "$OUT")"
has "$OUT" "skills after tree back: State: on" && pass "tree navigation to a no-entry node restores the start selection" || fail "treeback restore" "$(grep -m1 'skills after tree' "$OUT")"
has "$OUT" "undo after tree back: Nothing to undo" && pass "tree navigation to a no-entry node clears undo history" || fail "treeback undo" "$(grep -m1 'undo after tree' "$OUT")"

OUT="$TMP/envreload.out"
( cd "$TMP/scratch" && JAIL_TOOLS_PROFILE="bot" node "$HERE/test/harness.mjs" envreload ) >"$OUT" 2>&1
has "$OUT" "env units present after first start: false" && pass "first instance deletes the env profile" || fail "envreload first" "$(cat "$OUT")"
has "$OUT" "first instance dedicated: State: off" && pass "env bot profile starts without the dedicated grant" || fail "envreload first state" "$(grep -m1 'first instance dedicated' "$OUT")"
has "$OUT" "second instance dedicated: State: off" && pass "second instance in one process keeps the env bot profile" || fail "envreload second" "$(grep -m1 'second instance dedicated' "$OUT")"
has "$OUT" "second instance source: env" && pass "second instance still reports the env source" || fail "envreload source" "$(grep -m1 'second instance source' "$OUT")"

OUT="$TMP/treefail.out"
( cd "$TMP/scratch" && JAIL_TOOLS_SSH_KEYS="$TMP/protected_key" node "$HERE/test/harness.mjs" treefail ) >"$OUT" 2>&1
has "$OUT" "bash while old jail kept: BACK" && pass "treefail setup keeps tools working after the failed restart" || fail "treefail setup" "$(cat "$OUT")"
has "$OUT" "bash after tree restore: BACK" && pass "tree switch to a no-entry node keeps the running jail serving" || fail "treefail restore" "$(grep -m1 'bash after tree' "$OUT")"
has "$OUT" "view after tree restore: SSH agent: requested dedicated+shared, running shared-fallback" && pass "/jail shows the restored default selection after tree restore" || fail "treefail view" "$(grep -m1 'view after tree' "$OUT")"
has "$OUT" "source after tree restore: session" && pass "tree restore reports the session source" || fail "treefail source" "$(grep -m1 'source after tree' "$OUT")"

STATUS=0
[ "$FAIL" -eq 0 ] || STATUS=1
printf '\npass=%d fail=%d assertions=%d exit=%d\n' "$PASS" "$FAIL" "$((PASS + FAIL))" "$STATUS"
exit "$STATUS"
