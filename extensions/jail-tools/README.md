# jail-tools

A Pi extension installed in the user agent dir that routes the built-in file
and shell tools through one persistent bubblewrap jail per session. Built from
the spike in commit `3f8d2d0` (`DuskyElf/spike-jail-tools-pi`). Nothing here
binds a live socket or starts a systemd unit.

## Installed shape

```
extensions/jail-tools/
├── index.ts        # Pi extension entry, /jail and /jail-edit commands
├── permissions.ts  # generic engine: leaves, composites, resolver
├── config.ts       # profiles, classification, and grants composed from combinators
├── host.ts         # jail startup, ssh-agent setup, RPC client, path mapping
├── gitbinds.ts     # linked-worktree git bind and protected-bind resolution, host only
├── worker-report.ts # host-side worker_report tool for structured workers
├── tsconfig.json   # strict typecheck config, not a runtime file
├── daemon.ts       # in-jail daemon, run with node inside the jail
├── jail-path.ts    # path walker shared by the mapper and the daemon
├── test.sh         # full self-test, all artifacts in one mktemp dir
└── test/
    ├── harness.mjs # mocks ExtensionAPI and drives the registered tools
    └── pure.mjs    # argv tests for the combinators, no jail needed
```

Pi discovers `<agentDir>/extensions/*/index.ts` for user extensions. Those load
in every session without a project trust decision. Project-local
`.pi/extensions` need trust, RPC cannot prompt, and the default ask setting
skips project resources, so that layout never loads in a real Orca session.
The suite proves the user layout by symlinking this directory into a temp agent
dir and calling Pi's own `discoverAndLoadExtensions`. All eight TypeScript files
run through Node type stripping, so there is no build step. The extension binds
the daemon read-only into the jail.

To install it, check out this commit at `apps/pi/agent` in dotfiles, which is
where `~/.pi/agent` points on this machine. For a standalone checkout, symlink
`extensions/jail-tools` into your agent dir's `extensions` folder. Pi picks it
up on the next session start.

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
2. A linked worktree resolves its workspace-root `.git` entry to the
   per-worktree git dir and the common git dir named by `commondir`. The
   jail binds both at their exact host paths read-write, so `git status`
   and commits work inside the jail. This covers a relative gitfile
   target. A symlinked `.git` entry refuses startup instead, as below.
   The jail also binds those targets at the guest path git resolves from
   `/workspace`.
   A gitfile or commondir that does not point at a real git dir (a HEAD
   file, plus objects and refs on the common dir) gets a policy error that
   names the jail, never a stale gitfile error. A per-worktree git dir must
   also carry a `gitdir` back-pointer to this worktree, so a crafted entry
   cannot bind another worktree's git dir. The bind guest paths go to the
   daemon too, so read and grep work on a guest-resolved git path.
   A submodule workspace gets a policy error instead. Its git dir sets
   `core.worktree` to a path that does not land on `/workspace` inside the
   jail, so git would fail with a raw chdir error there. One limit
   remains. A gitfile that points at a different
   repo's main git dir (no commondir file, so no back-pointer to check)
   still binds that git dir read-write. The marker checks stop a crafted
   entry from binding a private directory that is not a git dir, such as
   an ssh dir. They do not stop it from binding a real git dir that
   belongs to another repo. Whenever `workspace-rw` is selected, git
   metadata binds read-only on top of every read-write bind, for a normal
   checkout and for a linked worktree. That covers the `.git` gitfile,
   `config`, `config.worktree`, `commondir`, `gitdir`, and hooks
   directories, so a jailed worker cannot rewrite config or hooks that host
   git executes later. A repo with no config file at its common dir
   refuses jail startup. A repo with no hooks dir gets an empty guest
   tmpfs at the hooks path, so guest writes never reach the host.
   A symlinked `.git` entry refuses jail startup with a policy error
   naming the entry and the worktree. Bubblewrap cannot mount on a
   symlink destination, so the entry cannot be its own mountpoint and a
   guest could otherwise replace it. Absent `commondir`,
   `config.worktree`, and `gitdir` files get pre-created placeholder
   files in the repo (a single dot for commondir, empty for the others)
   bound read-only, so the guest cannot create metadata that host git
   later reads, and host git reads valid content during the session.
   Placeholders the extension created are removed at shutdown only when
   their recorded identity still matches exactly (device, inode, ctime,
   and content for files, and still empty for dirs). A user file that
   replaces a placeholder, even with identical content, stays. A normal
   `.git` directory binds as an explicit mountpoint at `/workspace/.git`,
   so the guest cannot rename it.
3. A dedicated `ssh-agent` runs per session when `ssh-agent-dedicated` is
   selected. `ssh-add` loads the configured keys host-side, so this extension
   never reads a private key. The shared agent socket binds only when
   `ssh-agent-shared` is explicitly selected. There is no silent
   fallback. A dedicated-only grant set with a key it cannot load fails
   startup closed and names the passphrase limit.
4. Superbot passthrough needs a token identity and the bot home. Identity is
   the configured launch token env var or Orca's `ORCA_BOT_TOOLS_TOKEN`. A
   cwd under `/workspace` resolves through the `JAIL_TOOLS_HOST_CWD` fact
   startJail sets from the canonical host cwd at launch. When that fact is
   absent from the Pi host process env, the cwd resolves to itself and
   classifies worker, with no mountinfo reconstruction. No identity at the
   bot home path also stays
   jailed. A passthrough session runs the passthrough profile and no jail.
   That profile expands to no binds,
   starts no jail, and stays locked on. The bot id env var alone at the bot
   home classifies as bot and runs jailed under the bot profile, never with
   the passthrough profile. `/jail` and `/jail-edit` use the same grants
   for it, and the `/jail` identity line comes from the same identity
   decision that gates startup. A symlink to the home works too.
5. Any path outside the workspace or the bound files returns
   `jail-tools: confinement error in jail "jail-tools": ...`, not a raw
   `ENOENT` or `Path not found`.
6. The daemon caps bash job groups at 16 and returns a clear error on
   overflow. `session_shutdown` kills tracked process groups and the
   agent.

Jailed workers can also read Pi skills. The host resolves the agent dir
the way Pi does (`PI_CODING_AGENT_DIR` when set, else `~/.pi/agent`) and
binds only its `skills` directory read-only, at the verbatim path and at
its resolved form. The agent root stays outside the jail, so `auth.json`
and other agent state stay unreachable inside. `JAIL_TOOLS_SKILLS_DIR`
overrides the skills directory, for tests with a dummy skills tree.

The jail also binds the host `/etc/resolv.conf` read-only at the same guest
path when the host has it, resolving any symlink so the guest holds the
target content. The jail shares the host network, so the bind adds name
lookup only. A host without the file starts the jail without it.
`JAIL_TOOLS_RESOLV_CONF` overrides the host source, for tests with a dummy
file.

The suite uses only throwaway keys and files. A fake key in the temp dir
proves the confinement error, so no real key is opened. A throwaway sshd
serves a bare repo over localhost. `git push --dry-run` from inside the jail
connects, authenticates with the dedicated agent, reports the new ref, and
writes no remote refs.

## Profiles and grants, /jail, and /jail-edit

Everything is made of combinators. `permissions.ts` is the generic
engine. Its leaves emit raw argv tokens, binds, and env pairs over a
jail state. Its composites (`base`, `etcRo`, `nixStoreRo`, `network`,
`workspaceRw`, `skillsRo`, `sshFilesRo`, `gitConfigRo`,
`sshAgentDedicated`, `sshAgentShared`, `jailChannel`, `puckPdsEnvRo`,
`ardiaBrowser`) build
only from
leaves and `compose`. `resolvePermission(permission, facts)` folds one
composed permission into the frozen resolved value. Its argv feeds the
bwrap spawn. Its ordered bind list drives the host path mapper, the
daemon guard roots, and the `/jail` view. The engine knows nothing
about profiles or identities.

`config.ts` is the only module that knows profiles. Each profile is
data: a display label, a passthrough boolean, a composition of
combinators, and labeled editable grants for `/jail-edit`. Base grants
(`base`, `etc-ro`, `nix-store-ro`, `jail-channel`) underlay every jailed
profile. Bot grants are the network composite, `workspace-rw` with
protected git metadata inside it, `git-rw`, `skills-ro`,
`ssh-files-ro`, `git-config-ro`, and `puck-pds-env-ro`, and no agent grant by
default.
Worker adds the dedicated agent grant. Superbot is passthrough data,
not a permission: its build emits nothing and starts no jail. Session
classification also lives in `config.ts`, called by host.ts with plain
inputs. Grant labels are display and Pi session state only. Nothing in
`permissions.ts` resolves by label. Config turns the running agent
mode into a bind kind in the resolve facts, and the agent composites
compare that kind. Renaming an agent grant label in `config.ts` alone
keeps the agent bind working. The daemon guard allows the exact
guest bind paths plus `/tmp`, `/dev`, and `/proc`. It no longer allows
broad `/etc`, home, or `/run` prefixes for tool operations. Bash
children still see bwrap mounts directly.

Profile choice at session start comes from classification, unless the
host launcher sets `JAIL_TOOLS_PROFILE` to a profile name. That env var
is read once, deleted from the process env, and cached for the process.
Only the launcher on the host sets it, and it can replace the classified
profile for that session, so the bot profile above is not guaranteed
under an env override. Dedicated is the worker default agent path.
Shared is explicit opt-in through `/jail-edit`, and the shared fallback
runs only when both agent grants are selected. An unknown profile name
or an unknown grant label fails startup with a policy error. A label
set without `workspace-rw` is read-only and still resolves. No repo
local profile file influences selection.

`/jail` prints the view as one custom message. `/jail json` prints the
same state as JSON. `/jail <grant>` shows one grant. Locked grants in
v1 are `base`, `workspace-rw`, and `jail-channel`. The passthrough
grant does not appear in a jailed session locked list, and it cannot
combine with jail grants in a jailed selection. The footer status
shows the grant count next to the agent mode.

The `orca-runtime` grant is a worker and bot default. Host launch reads
the Orca runtime metadata file at jail start and binds that single file
read-only plus the unix socket it names, each at its host path in the
guest. The daemon chmods the two guest socket parent directories to
0700 at startup, because the CLI requires both parents owned by the
user with no group or other permission bits and bwrap `--dir`
placeholders come out 0755. Missing, unreadable, or malformed runtime
metadata, or a socket path that no longer exists, starts the jail with
no runtime binds and no CLI access, fail-safe.
The metadata file contains the runtime auth token, so any process in the jail can read it and call the runtime as the host user, and that tradeoff is accepted for worker and bot sessions.
The binds capture the socket path at jail start, so after Orca restarts and publishes a new socket path the session needs a restart to pick it up.

The `puck-pds-env-ro` grant is a bot default only, and it binds only for
Puck's own bot session. `config.ts` decides that identity: the exact
Puck bot home under the bots root, classified as bot, and either the
trusted Puck bot id in the bot id env var or, when no bot id env is
present at all, a bot token. Structured Orca bot sessions set
`ORCA_BOT_TOOLS_TOKEN` and never set `ORCA_BOT_ID`, so a bot id env
that is present must still match the trusted id while its absence
must not block the token shape; contradictory signals fail closed.
`host.ts` consumes that decision and
passes one fact, the host `~/.pi/user/puck-pds.env` file bound read-only
at that same absolute guest path. It is a single file bind, never the
directory. Every other bot, worker, and default session gets no fact
and no bind, and a missing host file also gets no bind, so Puck sessions
then fail exactly as they did before the grant existed.
`JAIL_TOOLS_PUCK_PDS_ENV` overrides the host source, for tests with a
dummy file. The guest path never moves.
The suite tests bind placement, the private guest parent dir modes, and a
raw socket connect against a fake server. It does not run the
`orca-ide` CLI binary inside the guest, so CLI protocol behaviour
against the real runtime stays unproven in the harness.

The `ardia-browser` grant is a worker and bot default. A bot session
restoring a saved selection from before the grant landed regains it on
restore when no saved selection ever contained it; a selection that
contained it and turned it off stays off. Worker restore is unchanged.
It binds the
shared clean-profile Ardia instance only: the real ardia CLI bin dir
(the dir holding `ardia` and `ardia-core` beside it) read-only at
`/ardia-real-bin`, plus a generated launcher shim bound read-only as
`/ardia-bin/ardia`, with `/ardia-bin` prepended to the guest PATH only
when those binds ran, so the guest PATH stays profile-only for every
other tool and `ardia` by name lands on the shim. The guest
shows the shared data dir at its host path (`ARDIA_DATA_DIR` in the
daemon-forwarded env), with an empty guest `config` folder as the
synthesized minimal config view, the host `Browse` dir bound
read-write when it exists (a guest placeholder otherwise), and
`ArdiaControl.sock` bound read-write when the shared app runs at
jail start. A
socket file left behind by a hard-killed app does not count as
running: resolution probes it with one connect-and-close and only a
connectable socket earns the bind or the endpoint. The token-gated
DevTools endpoint is rebuilt host-side from the app's
`ArdiaControl.json` control file (0600, user-owned, live pid checked
host-side) and never rides a jail-start env pair: the host keeps it
in a host-only endpoint file outside every guest bind (created
empty before jail start, updated in place on the same inode, and
truncated when validation fails) that ro-binds over the fixed guest
path `/run/jail-tools/ardia-ws` on top of the read-write runtime
dir, so the guest can read the endpoint but can never write or
replace the file the host maintains. A guest reading a token that
its own CLI invocation would receive anyway is already accepted
exposure; guest writing the endpoint is not. Revocation is
refresh-driven and this is a known limit: the host revalidates
ahead of its own daemon requests at most once per 1s throttle
window, the daemon `ardiaWs` op itself does not trigger a host
refresh, and a stale endpoint can be served briefly after the app
dies (for example to a guest invoking the CLI repeatedly inside one
long-running bash call) until the next host request refresh
truncates it. At CLI invocation time the launcher shim asks the
in-jail daemon for the last host-refreshed value over the existing
jail socket and exports it as `ARDIA_WS` for the real CLI only.
When no live shared instance answers, that host refresh (ahead of
a host tool call, so ahead of the bash call a guest CLI invocation
rides) first starts the one shared instance host-side as a
transient `ardia-shared-instance` systemd user unit
(`systemd-run --user --collect --unit=ardia-shared-instance
<appBin> --data-dir <sharedDir>`, appBin from the ardia grant fact:
`JAIL_TOOLS_ARDIA_APP_BIN`, else the first `ardia` on the host PATH
or profile bins whose dir carries no `ardia-core` sibling), waits
bounded (30s default, `JAIL_TOOLS_ARDIA_START_TIMEOUT_MS`) for a
validated endpoint, and only then serves it. A live control
socket or an already-active unit means no new launch. Any failure
serves no endpoint and the shim unsets `ARDIA_WS` exactly as
before, so the guest CLI never launches its own app core in the
jail; a failed attempt suppresses retries for 10s. Nested-jail
tests fake the unit manager, so a live `systemd-run` start against
the host user manager is proven host-side after landing, not here. That
ordering matters because the guest CLI otherwise liveness-checks the
app pid with `kill(pid, 0)` before connecting, which always fails
for a host pid seen from the guest pid namespace, while an explicit
endpoint env skips that check and connects directly; it also means
an app started after the jail earns its endpoint with no restart,
whereas socket-only commands (`tabs`, `call`) still need the app
running at jail start because the socket bind itself is captured
then. Measured live in a nested-bwrap prototype against the real
CLI: binding the whole shared data dir instead does make a late
socket and control file visible, but the CLI still exits unreachable
and never connects, so the shim shape won. The control-file path
is canonicalized like the data dir and must stay inside the
canonical shared dir and outside every owner dir, so a symlinked
`Chromium` dir pointing at the owner profile emits no endpoint
(the Browse and socket binds, validated at the shared paths
themselves, stay). A bare `--ws`/`--port`
without the token is rejected by the DevTools server, so the token
is part of the URL. One residual stays accepted: the host-side
`kill(pid, 0)` proves the app pid is alive, not that it is the app.
Exploiting that needs pid wrap or reuse by an unrelated alive
process, a rebinding of the loopback DevTools port, and a jail
start inside that window; a same-uid attacker able to write the
0600 control file already holds its token, so no sound cheap
identity check (there is no `/proc` exe or cmdline precedent in
this codebase, and argv is writer-controlled) is invented for it.
Host
resolution needs the CLI on the Pi process PATH with its `ardia-core`
sibling, and a real user-owned shared data dir that is neither the
owner config dir (`~/.config/ardia`) nor the installed app default
(`~/.local/share/ardia-gpui`); any miss emits no binds, like the Orca
fact. The daemon chmods the guest data dir (and a placeholder Browse
dir) to 0700 for the CLI private-dir guard. The grant needs
`nix-store-ro` for the CLI interpreter and a guest `node` (the shim
uses the same profile node as the daemon). Running the shared instance
itself needs no setup beyond the app package: the host refresh
starts it on demand as above. Launching it by hand still works the
same way (the Ardia app with `--data-dir` at the shared dir,
default `~/.local/share/ardia-shared` here, and Command Line
control enabled in that instance); a manually started instance is
left alone and never duplicated. The suite proves bind placement, PATH entry, env,
endpoint validation and refresh (including a late-started fake app,
a SIGKILLed fake app leaving a real stale socket inode that earns
nothing, and a guest write to the endpoint failing through the
read-only bind), and a dummy CLI by name through
the shim against a fake socket; it does not run the real CLI or a real
shared app, so page-level smoke against a live shared instance stays
unproven in the harness (measured separately in a nested jail against
the running shared instance: the plain documented smoke fails
unreachable without the endpoint env and prints the page title with
it).

`/jail-edit` changes this session only. Verbs are `toggle`, `enable`,
`disable`, `set ssh-agent dedicated|shared|off`, `undo`, `reset`, and
`menu`. Flags are `--dry-run` and `--yes`. `--persist` is refused in
plain words. The host-only bot store is a later phase. Typed edits
print a diff and wait for a reply of `1` or `yes`. The menu form
toggles numbered rows over chat turns. Applying starts the new jail
first, then persists the grant labels and profile key to session state
with `pi.appendEntry` and shuts the old jail down. A failed restart
keeps the old jail running and stores no state for the failed label
set. Sessions may only narrow themselves in v1, apart from ssh-agent
mode changes and undo or reset back toward the session-start labels.

## Dedicated agent limit

The real signing key at `~/.ssh/id_ed25519_signing` is passphrase protected.
`ssh-keygen -y -P '' -f <key>` reports "incorrect passphrase supplied to
decrypt private key", so a dedicated agent cannot load it without a prompt.
The worker profile default selects both agent grants. The owner
granted the shared unit to coding workers explicitly on 2026-12-20,
because a dedicated-only worker jail fails closed on this machine
before any tool can run, and workers must never receive the key or
its passphrase. In either mode the guest gets only a socket bind.
It asks an agent to sign, and the private key stays in the host
agent process. On this machine the dedicated attempt cannot load
the passphrase protected key, so the explicit shared grant runs the
host agent socket as fallback and warns. A shared agent gives the
jail a signing oracle for both loaded keys, which is narrower than
a private key file but is not the dedicated-agent guarantee. A key without a
passphrase uses the dedicated agent, as the suite proves with a throwaway
key. A dedicated-only grant set fails closed instead.

## Worker sessions

In a structured worker session this extension registers one extra tool,
`worker_report`. It runs host side in the Pi process and calls
`orca-ide orchestration task-update` with an argument array. The tool
call itself passes no token to the guest. The guest separately gets
the `orca-runtime` binds described above, which the CLI path uses.
The tool takes exactly three arguments. `task_id`
is a task id such as `task_<id>`. `status` is `completed`, `blocked`, or
`failed`, and blocked maps to the Orca task-update `blocked` status.
`report` is non-empty text capped at 12000 characters, and longer input is
rejected instead of truncated. Registration gates on the host process env:
the tool registers only when `ORCA_TERMINAL_HANDLE` starts with
`structworker_`, the handle a dispatched structured worker terminal
carries, and the classified profile is report eligible, which is the
worker profile. Installed Orca puts no own-task
id in that env, so the tool resolves its own task host side at first use
through `orchestration worker-list --json`, matching the row whose
terminal handle equals its own. An explicit `JAIL_TOOLS_OWN_TASK_ID` env
var, when a launcher sets it, overrides that lookup. Registration refuses
bot and passthrough identity kinds, and the tool refuses any task id
other than its own. Coordinator and bot home sessions do not register
it. The CLI
binary resolves at module load from the host PATH, trying
`orca-ide` then `orca`, with a 15 second timeout.

## Configuration

| Env var | Default |
|---------|---------|
| `JAIL_TOOLS_SSH_KEYS` | `~/.ssh/id_ed25519_signing` |
| `JAIL_TOOLS_SHARED_AGENT_SOCKET` | `/run/user/1000/gcr/ssh` |
| `JAIL_TOOLS_BOT_TOKEN_ENV` | `ORCA_AGENT_LAUNCH_TOKEN` |
| `JAIL_TOOLS_BOT_ID_ENV` | `ORCA_BOT_ID` |
| `ORCA_TERMINAL_HANDLE` | set by Orca at terminal spawn; `structworker_` prefix gates `worker_report` |
| `JAIL_TOOLS_OWN_TASK_ID` | unset by default; explicit own-task override for `worker_report` |
| `JAIL_TOOLS_PASSTHROUGH_CWD` | `<host home>/.orca/bots/superbot` |
| bwrap and node binaries | the Nix profile bin dirs only, user profile first, then the system profile. No env override, and PATH is never consulted. A consumer with no Nix profiles gets a policy error naming the searched profile dirs |
| `JAIL_TOOLS_SKILLS_DIR` | `<agentDir>/skills` |
| `JAIL_TOOLS_RESOLV_CONF` | `/etc/resolv.conf` |
| `JAIL_TOOLS_CA_CERTS` | `/etc/ssl/certs/ca-certificates.crt` |
| `JAIL_TOOLS_PROFILE` | classified profile; host launch override by profile name |
| `JAIL_TOOLS_PUCK_PDS_ENV` | `~/.pi/user/puck-pds.env`; test override for the host source of the puck-pds-env-ro bind |
| `JAIL_TOOLS_ORCA_RUNTIME_FILE` | unset by default; test override for the Orca runtime metadata path |
| `JAIL_TOOLS_ARDIA_BIN` | unset by default; test override for the host ardia CLI binary path |
| `JAIL_TOOLS_ARDIA_APP_BIN` | unset by default; host Ardia app binary override for the bounded cold start (tests) |
| `JAIL_TOOLS_SYSTEMD_RUN_BIN` / `JAIL_TOOLS_SYSTEMCTL_BIN` | unset by default (`systemd-run` / `systemctl`); unit-manager overrides for the shared-instance start (tests) |
| `JAIL_TOOLS_ARDIA_START_TIMEOUT_MS` | `30000` by default; bounded wait for a cold-started shared instance to serve a validated endpoint |
| `JAIL_TOOLS_ARDIA_DATA_DIR` | `<XDG_DATA_HOME or ~/.local/share>/ardia-shared`; host shared Ardia data dir for the ardia-browser grant |

## Tests

```sh
bash extensions/jail-tools/test.sh
```

The suite runs a strict typecheck first and fails the run on any type
error. `tsconfig.json` sets `strict`, `noEmit`, `skipLibCheck`, and
`allowImportingTsExtensions` with ESNext modules, so the check needs no
build step and no package.json. `test.sh` resolves tsc from
`JAIL_TOOLS_TSC` when set, otherwise the newest typescript 5.x `bin/tsc`
under `/nix/store` by extracted typescript version, and it runs tsc in the same temp layout
the runtime suite uses, with the pi types symlink and a `@types/node`
link from the pi store package. To typecheck alone, copy the `.ts` files
and `tsconfig.json` into a temp dir with `node_modules` symlinks for
`@earendil-works/pi-coding-agent` and `@types/node` from the pi store
package, then run `tsc -p tsconfig.json` there.

The suite creates every key, agent, sshd, repo, symlink and worktree in one
temp dir and deletes them on exit. It checks 444 assertions, including 108 pure assertions for the
combinators and profiles, Pi
user discovery, the six fixes, the linked worktree, the SSH dry-run push,
/jail and /jail-edit flows, env profile selection, the dedicated-only failure,
the daemon guard roots, and cleanup. The one-list invariant mode asserts
one bind set across bwrap mounts, the mapper, daemon reads, and resolved
binds. The network probe is a TCP connect from jailed bash to the harness
sshd port on loopback. The full agent suite is `cd custom-tooling && npm
test` (241 assertions).

## Known limits

This jail does not isolate nix builds. It binds a read-only `/nix/store`, and
a build that needs the nix daemon reaches the host store. A linked worktree
binds its git dirs read-write, so a jailed process can change git state in
that worktree. Turning `nix-store-ro` off in a session whose node binary
lives in the store stops the daemon from starting. The shared-agent case has
the credential scope described above. The guest PATH is the bin dirs of
the user and system Nix profiles, resolved host side to their store
paths, user first. The host bwrap and node binaries resolve from those
same profile bin dirs. Profiles are the only source. A consumer with no
Nix profiles gets no jail binaries and an empty guest PATH, and the jail
fails with a policy error. That cost is accepted. Production resolution
uses only the default profile paths, `~/.nix-profile` and
`/run/current-system/sw`, and no env var can redirect them. Each default
profile must resolve under `/nix/store` or it is skipped like a missing
profile. Tests pass fixture profile paths directly to the resolver
helpers instead. A profile that does not resolve or has no bin dir is
skipped. This
stops working if the whole-store bind is replaced by a fixed closure set,
unless that set includes both profiles. Guest `/tmp` is capped at 256 MiB.
Daemon `readFile` refuses files over 10 MiB with a clear error, so Pi read
and edit flows work for normal source files and one huge file cannot make
the daemon buffer unbounded content.

Deferred, not built here: a fake guest passwd file (the guest sees the host
`/etc/passwd` bind), Nix closure binds in place of the whole-store bind, a
persistent per-bot profile store, an Orca worker-start profile flag, and
splitting `test.sh` into smaller suites.
