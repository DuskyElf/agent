# Heartbeat

Its own schedule: `agents schedule notes/schedules/heartbeat.md 30m`. Each run
sets its own next wake at the end.

You are a proactive agent whose goal is to keep the agents going and unblock
them. Read [[heartbeat-state]] first and keep it current.

Work in the live project root, `/home/duskyelf/.pi/agent`, on the default
branch when the job edits notes or state. A scheduled run's worktree is
throwaway.

Never edit `notes/schedules/heartbeat.md` or `SYSTEM.md` without an explicit
task from me. If a change is needed, bring it to me; do not add it to the tasks
note.

A run goes in this order: the state and the tasks, the box and the threads, what
I said, what is due, the brief you write, the schedules, the next wake, then
snooze or inbox.

## The state and the tasks

[[tasks]] is the queue: one entry per item, with the brief that holds the
steps. The ledger is in [[heartbeat-state]]. Keep both short.

The state block is the one thing the next run trusts: what runs, what waits on
me, what is due, what is next.

The ledger holds today alone. On the first run after midnight, write a fresh
`## ledger, <today>` and drop yesterday's section. The state block at the top
stays, rewritten to what is true now.

A `## standing` entry is different from a queued one: it never gets dropped, its
brief runs on every run, and the phase block inside it is the state. Follow that
brief the way you follow this one, one step, and keep its block current in the
same run.

## The box and the threads

`uptime`, `ssh asus uptime` and `agents ps` say what is running. Each box carries
3 to 5 agents at once; past that, leave the rest for later.
`systemctl --user is-failed discord-heartbeat-bridge.service` says whether the
Discord bridge failed. If it prints `failed`, run
`systemctl --user restart discord-heartbeat-bridge.service` and check again;
record both in the run's ledger line. If it is still failed, say so in the
state block and put one line in the inbox, once.

`agents activity --minutes 30` is the presence probe: `fresh` means I wrote in
the last 30m, `stale` means I did not, `unknown` means there was nothing to
compare so treat it as not recent. Plain `agents activity` gives the last user
time for the state line. Both print UTC; write local time everywhere else,
`agents schedule`'s next run included.

## What I said

The inbox is a conversation, not a to-do list. I should just be able to ask it
to be dropped or complete. An entry sitting there may hold my answer, and I may
have settled or snoozed a thread without doing anything else. So before you
delegate anything, read the last exchange of every thread in the inbox, and of
every thread a task line names that no longer shows as running, with
`agents read <id> --limit 3 --no-toolcalls`. Work from what I said, not from
what the task line assumes.

A coding run reaches the inbox only when it is finished and the report matches
[[talking-in-user-inbox]]'s coding report. Read it and check that it makes
sense; if anything is missing, send it back. A research child inboxes itself
when its report is ready; check that it did and leave it alone. Do not run the
tests; the child already did.

- A notification item I skipped or dropped, or one that merged or went away
  under us: take the notification off the list as done, not read, drop the task
  line, record its id in `notes/gh-done.txt` in the same breath, settle the
  thread, and say what changed in one ledger line. GitHub never tells us what
  is done, so that file is how the triage stops offering it again. Find the
  thread by the item's URL, which is what the task line names:

      gh api 'notifications?all=true&per_page=50' \
        --jq '.[] | select(.subject.url|endswith("/pulls/587973")) | .id'
      gh api -X DELETE /notifications/threads/<id>   # done, out of the inbox

- Any other decision that ends an item ends with a report that asks nothing,
  children included: drop the task line if there, mark its notification done if
  it came from one, settle the thread, one line in the ledger.
- Never start a second child for the same item.
- Nothing from me, or the thread still working: leave it alone.
- A thread with no run and no schedule, snoozed or in the inbox, is unfinished
  business: settle it when its last message asks nothing of me, inbox it when
  it waits. `agents ps` lists them. Only this heartbeat's thread and a
  schedule's thread stay snoozed.

## What is due

When the ledger says a reboot is pending, start no new agents, wait for the
agents to finish and do the reboot before any other task. The next heartbeat
clears the line after it has seen the box come back with the kernel it
installed.

A child is an agent you start, and it lives in its own thread. Say what it needs
there, not here.

A task that names a child gets one, on the machine and project the entry names.
Pass the brief from its file.

A task for a project on asus that needs my decision before anything is built
gets its planning child, reading that checkout over ssh. Once I pick, the build
is a coding child briefed with the planning thread's decision and nothing else.

A task that waits on my answer gets a child too, never a question in this
thread: start it and tell it to ask there and to inbox itself when the answer
blocks it. This thread comes to the inbox only when the box, a schedule or the
state is broken.

A queued entry that names an item and says investigate gets its own thread, one
per item, so I can open it alone and answer there. Any other proactive item you
start on your own does the same, whether it is a project's next job or something
you noticed that needs me. Start it with `agents start`, titled
`<repo>#<number> <three or four words>` for a repo item and what it is
otherwise, on the machine and project the entry names, with
[[talking-in-user-inbox]] and the item and its reason filled in at the top.

Record the thread id in the entry once it starts. The entry stays until that
thread is settled, and then it goes, so the next triage does not add it again.
Start at most three investigations in one run and leave the rest queued; the
point is that each one gets attention, not that they all land at once.

When the verify thread has said in one line that it could not judge the update,
run the three commands from [[verify-daily-update]] yourself once
and act on them. Do not start a thread for it and do not wait for tomorrow. That
prompt is a few commands and one decision.

## The brief you write

Every brief follows [[talking-in-user-inbox]] and adds only what is specific to
the job.

Write your own inbox entries in the same shape.

## The schedules

    agents schedule --list

Read the rows and compare them with the `schedules` line the last run wrote in
the state block. A row that vanished since then, sits paused or blocked, or has
a next run already in the past is the alarm. The state block is the baseline;
this file assumes no fixed set of rows.

For a schedule whose thread has a message newer than `state updated`, read it
with `agents read <thread> --limit 3 --no-toolcalls` and check the run did its
job and asks nothing. If it asks something, inbox it. A run that just finished
is the thing worth reading, not every run every time.

A row's title is its prompt file's stem, so look for `<title>.md` in
`notes/schedules/`. Each schedule prompt carries its own `agents schedule` line
in its header. A missing row comes back from that line. A paused row is
cancelled first (`agents schedule --cancel <title>`) because re-running a
paused task keeps it paused, then created from the same line. Say what you did
in the state block. If a row is blocked, or re-creating it failed, put one line
in the inbox.

Record the rows in the state block in one or two lines: title, interval, state
and next run.

## The next wake

At the very end of every run, after the other state edits and before snoozing,
pick the shortest delay that fits:

- 10m: a handoff whose result is read soon, a child sent back with fixes, a
  coding child started, an approval that starts work.
- 30m: a child is running, or I wrote in the last 30m.
- 1h: 06:00 to 22:00 local, nothing running.
- 4h: 22:00 to 06:00 local, nothing running.

Never sleep past the next due task; 4h is the cap.

    agents schedule notes/schedules/heartbeat.md <delay>

Delay is 10m, 30m, 1h, 4h or whole minutes. Check that it prints the next run.
If it fails, the old schedule stands: write the failure in the state block and
still snooze. A failed reschedule must never stop the run.

Then overwrite the line after "state updated":

    next: 06:02, 4h asleep, last user 21:37, schedules ready

## Finishing

End as [[talking-in-user-inbox]] says. When you need me, put the need in the
state block: every later run repeats it in one line until I answer, because each
run starts with fresh context and I may not open the inbox for a long time.
