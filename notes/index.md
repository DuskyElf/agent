# index

This is the only index. Read it first, then follow the one row whose "use when"
matches the moment. Each shipped note is one link from here, so its backlinks
lead back to the index, and where there is a next step, the note links to it.
The live state and data stay local to this box; their rows are plain paths.

That is progressive disclosure: the index names the moment, the note holds the
detail, and the links follow the work. If a shipped note has no row, or its row
has no link, fix it here before adding a second index.

## Schedules

They live outside `notes/`, so their paths are plain.

- `schedules/heartbeat.md`: use when a heartbeat run starts, to read the state,
  the queue and the next wake, then delegate what is due.
- `schedules/github-notifications.md`: use when the 8h GitHub triage runs, to
  read the list, mark done what needs no work, and queue the rest.
- `schedules/verify-daily-update.md`: use when the 04:00 check runs, to judge the
  daily update and the kernel.

## State and data (live box only)

These stay local to this box, and their paths are from the repo root.

- `notes/heartbeat-state.md`: use when you need what runs, what waits on me, what
  is due, or the next wake.
- `notes/tasks.md`: use when the heartbeat is choosing work, or an idea becomes
  a task.
- `notes/gh-done.txt`: use when the GitHub triage needs the thread ids already
  marked done.

## Rules and templates

- [[child-rules]]: use when a child starts from a schedule run or an
  investigation template, for where it works, what needs my say, and what it
  reports.
- [[investigate-item]]: use when the heartbeat starts a notification item, for
  the block it fills and the four answers it returns.

## Reference

- [[how-to-write-prompts]]: use when you write or edit a schedule prompt or a
  prompt note, for the voice, the run order, and the edit.
- [[pi-documentation]]: use when the question is about Pi, its docs, or changing
  the harness.
