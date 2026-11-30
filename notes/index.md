# index

The map. Each row names the moment in "use when", then the note. The rules that
hold for every run are in `SYSTEM.md`, not here.

If a note has no row, or its row has no link, fix it here before adding a second
index.

## Schedules

- [[schedules/heartbeat]]: use when a heartbeat run starts, to read the state,
  the queue and the next wake, then delegate what is due.
- [[schedules/github-notifications]]: use when the 8h GitHub triage runs, to
  read the list, mark done what needs no work, and queue the rest.
- [[schedules/verify-daily-update]]: use when the 04:00 check runs, to judge the
  daily update and the kernel.

## State and data (live box only)

Their paths are from the repo root.

- `notes/heartbeat-state.md`: use when you need what runs, what waits on me,
  what is due, or the next wake.
- `notes/tasks.md`: use when the heartbeat is choosing work, or an idea becomes
  a task.
- `notes/gh-done.txt`: use when the GitHub triage needs the thread ids already
  marked done.

## Jobs and references

- [[talking-in-user-inbox]]: use when a run has something to tell me, to write
  the report and end in the inbox or in snooze.
- [[how-to-write-prompts]]: use when you write or edit a schedule prompt or a
  prompt note, for the voice, the run order, and the edit.
- [[pi-documentation]]: use when the question is about Pi, its docs, or changing
  the harness.
