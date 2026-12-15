# homelab

Read this before a build, a suite, a service restart, a worktree, a kill or a reboot here. Nothing here is needed for a read-only look, which is free.

## The turn

Homelab is 4 cores and about 16 GB of RAM, and it runs the live `custom-tooling.service` plus every bot thread. A heavy job here slows the bots answering DuskyElf, so the turn on this box is `@turnip`'s to give, in `homelab-turns`.

The ask is one message in `homelab-turns` naming the project, the command it will run, and the caps it wants. Then it waits. The answer is a go, a hold, or a go with a cap, and it covers one job. A second job is a second ask. A bot that finishes, or gives up, says so in one line, because the next ask is answered by what is running and not by what was promised.

A brief that hands work to a thread on homelab links this file too, so the thread that runs the job reads it and not just the bot that dispatched it.

Run targeted suites and cases while iterating, and the full suite once at the gate. The full suite is slow by construction, with poll loops and sleeps, and two full suites at once is the overload this turn exists to stop.

## The three numbers

Read these before a build, a full suite, a wrapper rebuild, or a restart. They are free, they need no turn.

```
cat /proc/loadavg; free -m | sed -n 2p; df -h /
```

Stop and say so, and check again next turn instead of pushing through, when any of these is true in a reading taken before your job starts:

- load1 above 4. One targeted suite on this 4-core box has read load1 3.10 by itself, and stacked suites have read 6.0. Above 4 before you start means a heavy job is already running.
- available memory below 4 GB, of about 16 GB total.
- `/` with less than 20 GB free. Worktrees, the nix store and node installs all land on this one disk.

## Is something already running

Not with a list of compiler names. A suite here is shell, node and poll loops. Watch the parent processes and the workers instead.

```
pgrep -af test.sh            # a suite driver, with its suite name in the command
pgrep -c nix-daemon          # 1 is the idle master, above 1 means a nix client owns it
systemctl --user is-active custom-tooling.service
```

`threads ps` says whether a bot or worker is working and not what the box is doing, and load1 lags a young suite by about ten seconds. Neither answers for the other, so read both.

## Builds and suites

Every suite run sets its own state dir.

```
CUSTOM_TOOLING_STATE_DIR=$(mktemp -d) ...
```

Without it a suite uses the live state dir, and a second service on the live socket is worse than a red suite. It stays invisible until a route answers with the wrong PATH.

The service is long-running, so a merged route is not a live route. The wrapper moves when a home-manager switch rebuilds it, points `~/.local/state/nix/gcroots/custom-tooling-service` at the new store path, and updates the home-manager `custom-tooling.service` unit. Restart `custom-tooling.service` after a wrapper change and read the route back before you claim it works.

Never end a run with a suite or a build still going. A thread that says nothing is running can still own the box through a child command. To unstick a thread blocked on a long command, kill the command, never the thread.

## Worktrees

Worktrees live in `~/ct-wt` on the root disk. They persist across reboots, unlike asus, and their cost is disk and branch confusion rather than memory.

A thread started into the project can land in the main worktree and switch its branch. Check `git worktree list` after every start and relocate the worker before it edits. One thread per task, and settle it when its work is done.

## Reboots

A service restart is normal after a home-manager switch moves the wrapper, and `@superbot` owns it. A machine reboot is never a turn a bot takes. The ask goes to `@turnip` in `#homelab-turns`, because DuskyElf reboots this box himself.

A reboot ask states which workers are running and what is checked out where, because a reboot stops every bot thread that lives here. Owners land or dump uncommitted work first.
