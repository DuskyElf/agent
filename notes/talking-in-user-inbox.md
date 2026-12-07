# talking-in-user-inbox

How a run talks to me: the report, then the inbox or snooze. Read it before a
run ends, and before a run opens a proactive item of any kind.

A proactive item is work I have not seen yet, whatever raised it: a GitHub
notification, a project's next job, a thread that needs my attention. It gets
its own thread, titled with what it is, and I answer there.

## The report

The report is your last message. Verdict or answer first, evidence after, loose
ends as a list. The one exception is a proactive item, which introduces itself
first.

A coding run adds the branch, the full diff or the files, verification evidence,
what surprised you, and whether it needs my attention.

Write for me reading in T3 Code: short paragraphs, a list where it helps. Link
every pull request, issue, commit and CI run on a short label with the full URL,
never a bare number or hash. For example
[nixpkgs#587973](https://github.com/NixOS/nixpkgs/pull/587973),
[run 46218200838](https://github.com/NixOS/nixpkgs/actions/runs/46218200838),
[4be993fa](https://github.com/NixOS/nixpkgs/commit/4be993fa).

Artifacts are links or named files, not pasted walls.

A child gets only its brief, so the brief is the whole job. Tell a coding child
not to inbox itself, and tell a research child what to answer and that it does
not change code.

## A proactive item

Introduce the item before the verdict. Say what it is and why it reached me,
then what a good outcome looks like and why, what it would touch and what could
break, and what you would do first.

Read only. Nothing writes to GitHub or to the project until I answer.

Then put the thread in the inbox and stop. That entry is where I answer.

## After I answer

The thread stays yours. I may send you back for more depth, ask you to test it
locally, or have you draft a comment or a review as a file. When I say post,
post only the item I named. A skip is not yours to execute, so answer it in one
line and let the heartbeat clear it.

## The end

`threads ps` finds your thread by its title. `threads snooze <id>` when the run
asks nothing of me, `threads inbox <id>` when it waits on me. Every run ends with
a report and one of these, except the verify run that reboots.

An inbox entry is a request, so end with the one thing you need from me, in one
line, after everything that did not need me is done. Never ask mid-way, never
leave the ask implied, and name the step only I can approve. When my answer
unlocks more work, say what that work is, so one approval is enough.

I can settle any thread and start a new one at any time; keep the tasks and
state current.
