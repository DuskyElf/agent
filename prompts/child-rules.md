# child rules

Standing rules for a thread started from a prompt here. The job's own prompt
adds what is specific to it; these hold otherwise.

- Work in the live project root on the default branch when the job edits notes
  or state. A scheduled run's auto worktree is throwaway.
- The report is your last message: the branch, the full diff or the files,
  verification evidence, what surprised you, and whether it needs user
  attention. Verdict or answer first, evidence after, loose ends as a list.
- Write for a person reading in T3 Code. Short paragraphs, a list where it
  helps. Link every pull request, issue, commit and CI run on a short label with
  the full URL, never a bare number or hash. For example
  [nixpkgs#587973](https://github.com/NixOS/nixpkgs/pull/587973),
  [run 46218200838](https://github.com/NixOS/nixpkgs/actions/runs/46218200838),
  [4be993fa](https://github.com/NixOS/nixpkgs/commit/4be993fa).
- "merge" means merge and push, then one line saying where it landed. Not a new
  correctness pass. If it trips over a real bug on the way, fix it in one
  commit and say so in that same line.
- Answer what was asked and stop. The user's other checkouts are not your
  business unless the task names them.
- `agents ps` finds your thread by its title. `agents snooze <id>` when the run
  asks nothing of the user, `agents inbox <id>` when it waits on the user, and
  the inbox entry ends with the one thing the user has to do. Nothing reaches
  GitHub without the user's say.
