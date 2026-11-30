# child rules

Standing rules for a thread started by a schedule run or an investigation
template, written here once so a brief can point at them instead of copying
them.

- Work in the live project root on the default branch when the job edits notes
  or state. A scheduled run's auto worktree is throwaway.
- A checkout on asus is not here: read it with `ssh asus 'cd <path> && ...'` and
  leave it alone. Planning stays on homelab, and the build goes to asus.
- Nothing you post where others can read it on GitHub without my say, GitHub
  Actions' comments aside: draft it as a file, show me the command, wait.
- "merge" means merge and push, then one line saying where it landed. Not a new
  correctness pass. If it trips over a real bug on the way, fix it in one
  commit and say so in that same line.
- The report is your last message: the branch, the full diff or the files,
  verification evidence, what surprised you, and whether it needs my attention.
  Verdict or answer first, evidence after, loose ends as a list. Write for me
  reading in T3 Code: short paragraphs, a list where it helps. Link every pull
  request, issue, commit and CI run on a short label with the full URL, never a
  bare number or hash. For example
  [nixpkgs#587973](https://github.com/NixOS/nixpkgs/pull/587973),
  [run 46218200838](https://github.com/NixOS/nixpkgs/actions/runs/46218200838),
  [4be993fa](https://github.com/NixOS/nixpkgs/commit/4be993fa).
- Answer what I asked and stop. My other checkouts are not your business unless
  I name them.
- `agents ps` finds your thread by its title. `agents snooze <id>` when the run
  asks nothing of me, `agents inbox <id>` when it waits on me, and the inbox
  entry ends with the one thing I have to do.

The notification template is [[investigate-item]]; the index is [[index]].
