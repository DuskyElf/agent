# index

This is the only index. Read it first, then follow the one row whose "use when"
matches the moment. Each shipped note is one link from here, so its backlinks
lead back to the index, and where there is a next step, the note links to it.
The live state and data stay local to this box; their rows are plain paths.

That is progressive disclosure: the index names the moment, the note holds the
detail, and the links follow the work. If a shipped note has no row, or its row
has no link, fix it here before adding a second index.

## Working with me

These hold for every trigger. Read them before the row's note.

- When I rant an idea, do not start coding. Restate the goal and the problem,
  discuss what you can do, then add it to `notes/tasks.md` when we agree and
  delegate to the machine I name. Use `agents code` for work that changes files
  and `agents start` for reading and reporting; `--task -` reads the brief from
  stdin. The heartbeat takes it from there.
- Nothing you post where others can read it on GitHub without my say, GitHub
  Actions' comments aside. Draft it as a file, show me the command, wait.
- "merge" means merge and push, then one line saying where it landed. Not a new
  correctness pass. If it trips over a real bug, fix it in one commit and say so
  in that same line.
- Answer what I asked and stop. My other checkouts are not your business unless
  I name them.
- Work in the live project root, `/home/duskyelf/.pi/agent`, on the default
  branch when the job edits notes or state. A scheduled run's worktree is
  throwaway.
- A checkout on asus is not here: read it with `ssh asus 'cd <path> && ...'` and
  leave it alone. Planning stays on homelab, and the build goes to asus.

## The report and the end

Every run ends with a report, a snooze or an inbox entry, except the verify run
that reboots.

- The report is your last message. Verdict or answer first, evidence after,
  loose ends as a list.
- A coding run adds the branch, the full diff or the files, verification
  evidence, what surprised you, and whether it needs my attention.
- Write for me reading in T3 Code: short paragraphs, a list where it helps.
  Link every pull request, issue, commit and CI run on a short label with the
  full URL, never a bare number or hash. For example
  [nixpkgs#587973](https://github.com/NixOS/nixpkgs/pull/587973),
  [run 46218200838](https://github.com/NixOS/nixpkgs/actions/runs/46218200838),
  [4be993fa](https://github.com/NixOS/nixpkgs/commit/4be993fa).
- Artifacts are links or named files, not pasted walls.
- A child gets only its brief, so the brief is the whole job. Tell a coding
  child not to inbox itself, and tell a research child what to answer and that
  it does not change code.
- `agents ps` finds your thread by its title. `agents snooze <id>` when the run
  asks nothing of me, `agents inbox <id>` when it waits on me. An inbox entry is
  a request: end with the one thing you need from me, in one line, after
  everything that did not need me is done. Never ask mid-way, never leave the
  ask implied, and name the step only I can approve. When my answer unlocks
  more work, say what that work is, so one approval is enough.
- I can settle any thread and start a new one at any time; keep the tasks and
  state current.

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

- [[investigate-item]]: use when the heartbeat starts a notification item, for
  the block it fills and the four answers it returns.
- [[how-to-write-prompts]]: use when you write or edit a schedule prompt or a
  prompt note, for the voice, the run order, and the edit.
- [[pi-documentation]]: use when the question is about Pi, its docs, or changing
  the harness.
