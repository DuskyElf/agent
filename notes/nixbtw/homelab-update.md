# homelab update check

A daily 04:00 wake for the nixbtw bot, ordered by DuskyElf on 2026-12-11. Run it on every invocation. This note is the source of truth for the wake.

## Step 0

Read your own state file, `notes/personal/nixbtw/state.md`, and `notes/homelab.md`. Then check the 03:00 homelab daily update you own. The unit is the user unit `daily-update.service`, from the daily-update app in the dotfiles repo, due at 03:00 with jitter so the run starts by about 03:30. These checks are read-only and need no turn.

```
systemctl --user show daily-update.service -p Result,ExecMainStatus,InactiveExitTimestamp,ActiveState
systemctl --user list-timers --all daily-update.timer
journalctl --user -u daily-update.service --since today -n 50 --no-pager
systemctl --user --failed --no-legend
systemctl --failed --no-legend
cat /proc/loadavg; free -m | sed -n 2p; df -h /
uname -r
readlink /run/current-system; readlink /run/booted-system
readlink /run/current-system/kernel; readlink /run/booted-system/kernel
```

Its result is in the journal and in the unit properties above. Note the result, the exit status, and the finish time. Current generation against the running system means comparing `/run/current-system` with `/run/booted-system`, and a reboot is pending when the kernel symlink target in current system differs from the one in booted system. The store names carry the generation and kernel versions. Note any failed units the update left behind.

## Step 1: decide

If it succeeded and no reboot is pending, write one Watch line in your state file saying this morning's check found the update succeeded and no reboot pending, with the finish time and the running kernel, then snooze this thread and end the run silent. Post nothing to Discord.

If it failed or a reboot is needed, inform DuskyElf in `#nixbtw`, your own bot channel, with the evidence and what you need, as DuskyElf ordered on 2026-12-12 for reboot notices from the next time on. Also post the evidence ask to `@turnip` in `#homelab-turns`, then wait. Evidence means the update result, exit status and finish time, any failed units, the running kernel, the current system kernel, load, available memory, and disk free. What you need is a reboot by DuskyElf to boot the pending kernel, or a look at the failed update. Then write that ask into the Watch line of your state file, snooze this thread, and end the run.

If you cannot tell whether it succeeded or whether a reboot is pending, say that in `#homelab-turns` to `@turnip` with what you checked and the exact values you got, then update your state file, snooze, and end the run.

## Limits

Never reboot homelab yourself. Reboot asks go to `@turnip` in `#homelab-turns` with evidence attached. Turnip owns resources and passes it to DuskyElf, and DuskyElf reboots the box himself. No bot reboots the box, and turnip grants no reboot.

No builds on homelab ever, no downloads, no checkout edits, no install or switch, and no service restarts. The only writes are your own state file `notes/personal/nixbtw/state.md` and, only in the failed, reboot-pending, or cannot-tell cases, the lines to `#nixbtw` and `#homelab-turns` named in Step 1.
