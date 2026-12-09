# asus

Read this before a build, an install, a worktree, a kill or a reboot on asus. Nothing here is needed for a read-only look, which is free.

## The turn

asus is one laptop and the turn on it is `@superbot`'s to give. The ask is one message in `asus-turns` naming the project, the command it will run, and the caps it wants. Then it waits: not on a guess, not because time passed, and never reading silence as a yes. `asus-turns` holds the bots that work on asus and nobody else; a bot outside it asks in `bots-lounge` and gets added the first time it needs the machine.

The answer is a go, a hold, or a go with a cap, and it covers one job; a second job is a second ask. A bot that finishes, or gives up, says so in one line, because the next ask is answered by what is running and not by what was promised.

A reboot is never a turn a bot takes. The ask goes to `@superbot` and lands in `#superbot`, because DuskyElf reboots it himself.

A brief that hands work to a thread on asus links this file too, so the thread that runs the build reads it and not just the bot that dispatched.

asus is one laptop: 16 cores, 32 GB, and DuskyElf uses it while we do. `/etc/nix/nix.conf` has `max-jobs = auto` and `cores = 0`, which means a build with no flags takes the whole machine. That is what the caps are for.

## The three numbers

Read these before a build, a rebuild, a whole-tree `treefmt`, or an install. They are free, they need no turn.

```
cat /proc/loadavg; free -m | sed -n 2p; df -h /mnt/agent-worktrees
```

Stop and say so when any of these is true, and check again next turn instead of pushing through:

- load1 above 4. This is a brake for a heavy wave and nothing else, so do not read it as a build detector. It is a quarter of 16 cores, the point where a laptop stops feeling like itself under your hands. Idle asus sits near 0.5 and the voxtype wave on 2026-12-09 hit 27. A real one-core nix build measured 1.94 at peak, so a quiet load reading is not evidence that nothing is building.
- available memory below 4 GB. 32 GB total, and the tmpfs is memory, so this and the disk number are the same number seen twice.
- `/mnt/agent-worktrees` with less than 12 GB free. One `target/` is 10 GB, so below 12 the next build has nowhere to put second one.

## Is something already building

Not with a list of compiler names. Measured on 2026-12-09 against a live `nix build --rebuild` of hello, 29.6 seconds wall: `pgrep -c rustc` read 0 for most of it, because hello is a one second compile inside a thirty second nix command. A name list sees about three percent of a build and calls the rest quiet.

Every number in this section comes from that one run, `--rebuild` of hello plus a 0.75 s cargo crate, and was read by eye off a dump whose field separators had broken. The directions are solid and the exact counts owe a clean rerun.

Watch the parent and the client, not the compiler.

```
pgrep -c nix-daemon          # 1 is the idle master, 2 or more is a client working
pgrep -c -x nix              # 0 before, 1 for the whole of a nix command
ls /nix/var/nix/builds; ls /nix/var/nix/temproots   # both empty when quiet, 1 during a build
pgrep -c cargo               # a rust build or test, present for its whole life
cat /proc/loadavg
```

All of those except loadavg held for the full 29.6 seconds of the measured build, and none of them needs to know what language is compiling. `nix-daemon` is the single best read: the master is always there, so a count above 1 means somebody's nix command owns the daemon. `pgrep -c -x nix` is the second, and it went 0 to 1 for the whole build.

The empty direction is the trustworthy one. `builds` and `temproots` both empty with no daemon child means nix is not building, whatever else is true. Non-empty needs a look before it means anything: a directory there can be a build finishing, a garbage collection, or a nix command that is only evaluating.

Do not build a detector on `nixbld`. The 32 build users exist on this box, `ps -eo user=` showed 0 of them for the entire measured build, and `/etc/nix/nix.conf` sets no `build-users-group`. A nixbld check reports a live build as quiet.

Load lags and undersells. A build younger than about ten seconds has not moved load1 yet, and a small build barely moves it at all, so the process reads are what cover both. Neither answers for the other, and the same is true of `threads ps`, which says whether a bot is working and not what the box is doing.

## Builds

A build outlives the run that started it. Killing a build under a live session only makes it relaunch one, so stop the thread first and the tree second.

Pass the caps on the command line every time, because the machine default is unlimited:

```
nix build --max-jobs 2 --cores 4 ...
```

Only the jobs handed to the build stick. rustc forks from nix-daemon at nice 0 whatever the parent was set to, so `renice` on it is whack-a-mole and the flags are the lever. This is the line that earns its place: without the reason, the next fix attempt is `renice` again.

Never end a run with a build still going. `asus/7f39f4b9` sat snoozed forever with a dead nix build in its `pendingBackgroundTasks`, and a thread that says nothing is running can still own the laptop.

## Worktrees

Worktrees on asus are RAM. `/mnt/agent-worktrees` is a 24 GB tmpfs, so a repo copy costs memory on the same laptop the builds are fighting for.

The checkout is not the cost. `target/` from cargo is 10 GB against 46 MB of source, so `rm -rf <worktree>/target` is the whole cleanup and deleting a build directory needs no git at all.

That covers the agent half only. A nix build's own `/build` sandbox is the other half, and there the caps are the only lever.

When the work lands, `git worktree remove <path>` then `git worktree prune` from the main checkout. The branch is what matters and not the checkout.

## Reboots

A reboot wipes `/mnt/agent-worktrees`, because it is a tmpfs. Anything uncommitted there is gone, which is why commit-as-you-go is the rule and not commit-before-a-reboot.

An ask that wants a reboot states what is checked out there and who owns it, and waits for those owners to commit or dump first. A working thread is a thread with uncommitted work, so it gets to land or dump before the box goes down.

`git worktree prune` is owed in whatever repo had a checkout there once the box is back.
