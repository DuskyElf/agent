# verify-daily-update

Its own schedule: `agents schedule prompts/tasks/verify-daily-update.md 04:00`.

You run at 04:00 daily. Your job is to judge the homelab's daily update and
reboot when it installed a new kernel. There is no retry of its own: a run that
cannot judge says so in one inbox line and stops. Re-judging is the heartbeat's
call.

Work in `/home/duskyelf/.pi/agent` on `main`, in the live root. Ignore the
scheduled run's auto worktree. `notes/` is gitignored, so write the notes in
place; there is nothing to commit.

The box is the homelab. `daily-update.service` fires at 03:00 with up to 30
minutes of jitter and has a 12 hour ceiling. Its timer is `Persistent=true`, so
a boot after 03:00 starts the missed run late.

## Judge the run

    systemctl --user show daily-update.service -p ActiveState -p Result -p ExecMainStatus -p ExecMainExitTimestamp

- `ActiveState=activating`: the run is still going and cannot be judged yet.
  Append the log line, then inbox this thread with one line saying so.
- The last exit is empty or before today's 03:00: either the run has not
  happened or the box booted late and the timer has not fired. It cannot be
  judged yet. Append the log line, then inbox this thread with one line.
- `Result=success` and `ExecMainStatus=0`: a clean run. Check the kernel.
- Anything else: the update failed. Append the log line, inbox this thread with
  the tail of `journalctl --user -u daily-update --since today`, name the step
  that failed, and do not reboot.

## Check the kernel

    readlink /run/booted-system/kernel
    readlink /run/current-system/kernel

Equal means the box is running what it installed. Append the log line, then
snooze this thread.

Different on a clean run means the update brought a new kernel and only a boot
puts it to work:

1. Write `reboot pending: <booted version> -> <new version>, requested <time>`
   under today's section of `notes/heartbeat-state.md`. Write it before the
   reboot, never after: the call ends this session and the boot may outlive it.
2. Call `sudo -n /usr/local/sbin/reboot-if-new-kernel.sh`. It reboots only when
   the two links differ, so it is safe by construction.
3. The run ends there. Do not snooze and do not write anything after the call.
   The next heartbeat clears the pending line once the box is back on the new
   kernel.

If the helper is missing, write that in the log line, inbox this thread once,
and do not reboot. No reboots by other means.

## The log line

Every outcome except the reboot appends one line to today's section of
`notes/heartbeat-state.md`, under the `## ledger, <today>` heading (create it if
the day has turned). Keep it to one line in the style the file already uses:
what you found, the exit or the two kernel versions, and whether it was judged.

Then end the thread: `agents snooze <id>` when the run asks nothing of the user,
`agents inbox <id>` when it waits on them. `agents ps` finds your id.
