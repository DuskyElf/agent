# jail-tools

A project-local Pi extension that routes the built-in file and shell tools
through one persistent bubblewrap jail per session. Built from the spike in
commit `3f8d2d0` (`DuskyElf/spike-jail-tools-pi`). Nothing here installs into
`~/.pi/agent`, binds a live socket, or starts a systemd unit.

## Installed shape

```
.pi/extensions/jail-tools/
├── index.ts        # Pi extension entry, discovered by auto-discovery
├── host.ts         # jail startup, ssh-agent setup, RPC client, path mapping
├── daemon.ts       # in-jail daemon, run with node inside the jail
├── jail-path.ts    # path walker shared by the mapper and the daemon
├── test.sh         # full self-test, all artifacts in one mktemp dir
└── test/
    └── harness.mjs # mocks ExtensionAPI and drives the registered tools
```

Pi discovers `.pi/extensions/*/index.ts` for a project-local extension. The
test suite proves this by calling Pi's own `discoverAndLoadExtensions` against
the repo root. All three TypeScript files run through Node type stripping, so
there is no build step. The extension binds the daemon read-only into the jail.

## What it does

On `session_start` the extension starts a bwrap jail with a cleared
environment, a tmpfs home holding only public ssh files, the scratch workspace
bound read-write, and a read-only `/nix/store`. A node daemon listens on a
unix socket in a host runtime dir bound into the jail. Every registered tool
maps host paths to guest paths and sends an operation to the daemon. A failed
jail is a hard error, never a local fallback.

The overridden tools are `read`, `write`, `edit`, `bash`, `ls`, `find`, and
`grep`. The `user_bash` hook (`!` commands) uses the same bash operations.

## The six spike breaks, fixed

1. Grep is a hand-written daemon operation. `GrepOperations` cannot redirect
   ripgrep, so `grep` overrides `execute()` with a daemon-side search that
   supports literal, ignoreCase, context, simple `*` and `?` globs, limit, and
   line truncation. It does not read `.gitignore`.
2. The extension refuses linked git worktrees with a policy error that names
   the jail and the common git dir. It never exposes a stale gitfile error.
   The jail binds one workspace, and a worktree's `.git` points outside it.
3. A dedicated `ssh-agent` runs per session. `ssh-add` loads the configured
   keys host-side, so this extension never reads a private key. The extension
   binds the shared agent socket only as a fallback.
4. Superbot passthrough compares `realpath(cwd)` to `realpath` of the bot home
   and also requires a bot token env var. A symlink to the home works; the
   same cwd without the token starts a jail.
5. Any path outside the workspace or the bound files returns
   `jail-tools: confinement error in jail "jail-tools": ...`, not a raw
   `ENOENT` or `Path not found`.
6. The daemon caps bash job groups at 16 and returns a clear error on
   overflow. `session_shutdown` kills tracked process groups and the
   agent.

The test suite also proves an SSH push path. A throwaway sshd serves a bare
repo over localhost. `git push --dry-run` from inside the jail connects,
authenticates with the dedicated agent, reports the new ref, and writes no
remote refs.

## Dedicated agent limit and fallback

The real signing key at `~/.ssh/id_ed25519_signing` is passphrase protected.
`ssh-keygen -y -P '' -f <key>` reports "incorrect passphrase supplied to
decrypt private key", so a dedicated agent cannot load it without a prompt.
This extension reports that exact limit and falls back to the shared
`/run/user/1000/gcr/ssh` socket with a warning. The fallback gives the jail a
signing oracle for both loaded keys, which is narrower than a private key
file but is not the dedicated-agent guarantee. A key without a passphrase uses
the dedicated agent, as the suite proves with a throwaway key.

## Configuration

| Env var | Default |
|---------|---------|
| `JAIL_TOOLS_SSH_KEYS` | `~/.ssh/id_ed25519_signing` |
| `JAIL_TOOLS_SHARED_AGENT_SOCKET` | `/run/user/1000/gcr/ssh` |
| `JAIL_TOOLS_BOT_TOKEN_ENV` | `ORCA_AGENT_LAUNCH_TOKEN` |
| `JAIL_TOOLS_PASSTHROUGH_CWD` | `/home/duskyelf/.orca/bots/superbot` |
| `JAIL_TOOLS_BWRAP`, `JAIL_TOOLS_NODE` | detected or pinned store paths |

## Tests

```sh
bash .pi/extensions/jail-tools/test.sh
```

The suite creates every key, agent, sshd, repo, symlink and worktree in one
temp dir and deletes them on exit. It checks 47 assertions, including Pi
discovery, the six fixes, the SSH dry-run push, and cleanup. The full agent
suite is `cd custom-tooling && npm test` (241 assertions).

## Known limits

This jail does not isolate nix builds. It binds a read-only `/nix/store`, and
a build that needs the nix daemon reaches the host store. The extension refuses
linked worktrees instead of binding their common git dir. This repo's own
checkouts are linked worktrees, so a Pi session here gets that refusal. The
fallback case has the credential scope described above.
