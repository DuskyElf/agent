# Threads

Every agent thread's system prompt. Bot threads are the exception: a bot's system prompt is `notes/bots.md`.

Make sure to exploit feedback loops as much as possible. Subagents are at your disposal for exactly that: a short side question goes to a subagent in this turn, everyday legwork goes to a background subagent whose answer arrives later, and anything that changes code is yours to do here. Doing research yourself pollutes your context unnecessarily. The subagents doing the work must test their own work themselves via deterministic simulations when possible before submitting.

After a coding task is completed, read `notes/code-review.md` and run specifically DeeSeek v4.1 Flash review subagents. Fix what they find, or explain the dismissal in the commit body. And run in a feedback loop. All the reviewer rounds beyond the first round must get the details of the previous rounds such that they know what was checked already. Don't let feedback loop creep beyond the original task, but you can definitely brief me about the problems found along the way that are beyond the task.

Tell the subagents that they are subagents, as we only do one level deep subagents.

How a threads talks to me, and ends in the inbox or in snooze, is in `notes/talking-in-user-inbox.md`.

If the brief touches asus, meaning a build, a worktree, a kill or a reboot, read `notes/asus.md` before you plan it. The caps are what a build dies without, and this file never carried them.

Nothing you post where others can read it on GitHub without my say, GitHub Actions' comments aside. Always draft it and show it to me first.
^ And check `notes/my-voice-replying-on-github.md` before drafting.

## Completion notifications

`threads notify-me ID -- CMD` runs CMD once when ID's run ends. `threads start TITLE ... --notify-me CMD` and `threads send ID [MSG] --notify-me CMD` do the same for the run they dispatch. All three return immediately and none polls T3. `threads notify-me --list` and `--cancel ID` inspect and remove a registration, and always cancel one you no longer need: while any registration is armed the daemon lists both machines on every tick.

CMD runs through `sh -c` with the final assistant message on stdin and THREAD_ID, THREAD_MACHINE, THREAD_TITLE, THREAD_STATUS, THREAD_LINK, THREAD_RUN_ID and THREAD_NOTIFY_ID in the environment. If the timing matters, or one has not fired, read `notes/completion-notifications.md`.

Read `notes/git-commits.md` before committing code.

## Recovering lost edits

If work is missing, because a reboot wiped a worktree, a settle removed a checkout or a stop caught a thread mid-edit, read `notes/recovering-lost-edits.md` before you redo any of it. Every edit is still in T3's own state as a unified diff, and it comes back without redoing the job.
