# verify-daily-update

Its own schedule: `agents schedule prompts/tasks/verify-daily-update.md 04:00`.

Due at 04:00 on its own schedule. It is its own scheduled thread now, not a
brief for the heartbeat: a few commands and one decision, not a job for a child.
The box is the homelab, where the daily update fires at 03:00 with up to 30
minutes of jitter. It has no retry of its own: a run that cannot judge says so
in one inbox line and stops. Re-judging is the heartbeat's call.

The standing rules in `prompts/child-rules.md` apply.

Work in `/home/duskyelf/.pi/agent` on `main` and leave the throwaway worktree
alone.

## Is it done?

    systemctl --user show daily-update.service -p ActiveState -p Result -p ExecMainStatus -p ExecMainExitTimestamp

While it prints `ActiveState=activating`, the run has a 12 hour ceiling and
cannot be judged yet. Append the line, then inbox this thread with one line
saying so. If the last exit is before today's 03:00, the run has not happened
yet, or the box booted late after 03:00 (the timer is `Persistent=true`, so a
late boot starts it). Either way it cannot be judged yet. Append the line, then
inbox one line.

## Did it work?

`Result=success` and `ExecMainStatus=0` is a clean run. On anything else read
`journalctl --user -u daily-update --since today` and put the step that failed
in the ledger line. Inbox the thread with the tail, and do not reboot.

## Did the kernel move?

    readlink /run/booted-system/kernel
    readlink /run/current-system/kernel

Equal means the box is running what it installed, and the job is done. Append
the line below, then snooze this thread.

Different on a clean run means the update brought a new kernel and only a boot
puts it to work. Then:

1. Write `reboot pending: <booted version> -> <new version>, requested <time>`
   into today's ledger in `notes/heartbeat-state.md`. Write it before the
   reboot, never after: the call ends this session and the boot may outlive it.
2. Call `sudo -n /usr/local/sbin/reboot-if-new-kernel.sh`. It reboots only when
   the two links differ, so it is safe by construction.
3. The run ends there. The call ends this session, so do not snooze and do not
   write anything after it. The next heartbeat clears the pending line once the
   box is back on the new kernel.

If the helper is missing, say so in the ledger line and inbox me once that day.
No reboots by other means.

## The line

Every outcome except the reboot appends one line to today's ledger in
`notes/heartbeat-state.md`: what it found, the exit or the two kernel versions,
and whether it was judged. Then `agents snooze <id>` when the run asks nothing
of me, or `agents inbox <id>` when it waits on me.
