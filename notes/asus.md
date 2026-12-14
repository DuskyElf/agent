# asus

Read this before a build, an install, a worktree, a kill or a reboot on asus. Nothing here is needed for a read-only look, which is free.

## The turn

asus is one laptop and the turn on it is `@turnip`'s to give. The ask is one message in `asus-turns` naming the project, the command it will run, and the caps it wants. Then it waits: not on a guess, not because time passed, and never reading silence as a yes. `asus-turns` holds the bots that work on asus and nobody else; a bot outside it asks in `bots-lounge` and gets added the first time it needs the machine.

The answer is a go, a hold, or a go with a cap, and it covers one job; a second job is a second ask. A bot that finishes, or gives up, says so in one line, because the next ask is answered by what is running and not by what was promised.

A reboot is never a turn a bot takes. The ask goes to `@turnip` in `#asus-turns`, because DuskyElf reboots it himself.

A brief that hands work to a thread on asus links this file too, so the thread that runs the build reads it and not just the bot that dispatched.

asus is one laptop: 16 cores, 32 GB, and DuskyElf uses it while we do. `/etc/nix/nix.conf` has `max-jobs = auto` and `cores = 0`, which means a build with no flags takes the whole machine. That is what the caps are for.

## The three numbers

Read these before a build, a rebuild, a whole-tree `treefmt`, or an install. They are free, they need no turn.

```
cat /proc/loadavg; free -m | sed -n 2p; df -h /mnt/agent-worktrees
```

Stop and say so when any of these is true, and check again next turn instead of pushing through:

- load1 above 12. This is a brake for a heavy wave and nothing else, so do not read it as a build detector. DuskyElf raised this gate from 4 to 12 on 2026-12-14 and accepts load up to 12 while he uses the laptop. Idle asus sits near 0.5 and the voxtype wave on 2026-12-09 hit 27. A clean hello rerun on 2026-12-10 peaked at 1.42, so a quiet load reading is not evidence that nothing is building.
- available memory below 4 GB. 32 GB total, and the tmpfs is memory, so this and the disk number are the same number seen twice.
- `/mnt/agent-worktrees` with less than 12 GB free. One `target/` is 10 GB, so below 12 the next build has nowhere to put second one.

## Is something already building

Not with a list of compiler names. Measured clean on 2026-12-10 with caps `--max-jobs 2 --cores 4` and `-j 2`, 133 samples over a 1.401 second cargo build and then an 18.269 second `nix build --rebuild` of hello: `rustc` was nonzero in only 6 samples, and it read 0 in 4 of the samples inside the cargo window. A name list misses most of a build and calls the rest quiet.

Every number in this section comes from that clean rerun. `@superbot` ran it with asus at load1 1.38 and nothing else of his running, and removed `/tmp/cap-probe` after.

Watch the parent and the client, not the compiler.

```
pgrep -c nix-daemon          # 1 is the idle master, 2 in the rerun with one nix client working
pgrep -c -x nix              # 0 outside nix, 1 in all 109 samples of the nix command
ls /nix/var/nix/builds; ls /nix/var/nix/temproots   # temproots 0 when quiet, 1 in 108 samples. builds never read 0 in this run, max 2
pgrep -c cargo               # a rust build or test, nonzero in 13 samples
cat /proc/loadavg            # peaked at 1.42 in the rerun
```

In the rerun, `-x nix` held at 1 for the whole 18.269 second nix command and read 0 outside it, and `temproots` held 1 in 108 samples. None of them needs to know what language is compiling. `nix-daemon` is the single best read for a nix client: the master is always there, so a count above 1 means somebody's nix command owns the daemon. In the rerun it reached 2 and never went higher.

The empty direction is the trustworthy one, for `temproots`. `temproots` empty with no daemon child means nix is not building, whatever else is true. Do not use `builds` that way. In the rerun `builds` held entries in all 133 samples, including the second before and the second after the builds, and reached max 2. Non-empty needs a look before it means anything. A directory there can be a build finishing, a garbage collection, or a nix command that is only evaluating.

The 2026-12-09 eyeballed run said `nixbld` read 0 for the whole build. The clean rerun moved that count. `ps -eo user=` counted `nixbld` processes in 94 samples, max 13, so a nixbld check does see this build. It still missed samples inside the nix window, 94 nonzero against 109 nix samples, so use it as support and not as the only read.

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
