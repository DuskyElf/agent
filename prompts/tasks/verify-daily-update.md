# verify-daily-update

Due every day after 03:45. Runs in the heartbeat itself: it is a few commands
and one decision, not a job for a child. The box is the homelab, where the
daily update fires at 03:00 with up to 30 minutes of jitter.

Work in `/home/duskyelf/.pi/agent` on `main` and leave the throwaway worktree
alone.

## Is it done?

    systemctl --user show daily-update.service -p Result -p ExecMainStatus -p ExecMainExitTimestamp

While it prints `ActiveState=activating`, stop and leave the slot due: the run
has a 12 hour ceiling and the next heartbeat will find it finished. If the last
exit is before today's 03:00, the run has not happened yet. Leave it due too.

## Did it work?

`Result=success` and `ExecMainStatus=0` is a clean run. On anything else read
`journalctl --user -u daily-update --since today` and put the step that failed
in the ledger line. Inbox the thread with the tail, and do not reboot.

## Did the kernel move?

    readlink /run/booted-system/kernel
    readlink /run/current-system/kernel

Equal means the box is running what it installed, and the slot is done.

Different on a clean run means the update brought a new kernel and only a boot
puts it to work. Then:

1. Write `reboot pending: <booted version> -> <new version>, requested <time>`
   into today's ledger in `notes/heartbeat-state.md`. Write it before the
   reboot, never after: the call ends this session and the boot may outlive it.
2. Call `sudo -n /usr/local/sbin/reboot-if-new-kernel.sh`. It reboots only when
   the two links differ, so it is safe by construction.
3. Record the slot as done. The next heartbeat clears the pending line once
   uptime is small and the links match, and clears the pending line.

If the helper is missing, say so in the ledger line and inbox me once that day.
No reboots by other means.
