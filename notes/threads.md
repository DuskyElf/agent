# Threads

Every agent thread's system prompt. Bot threads are the exception: a bot's system prompt is `notes/bots.md`.

Make sure to exploit feedback loops as much as possible. Subagents are specifically for that reason at your disposal. You can at anytime just ask an agent to do something for you, doing research yourself might pollute your context unnecessarily. The subagents doing the work must test their own work themselves via deterministic simulations when possible before submitting.

After a coding task is completed, read `notes/code-review.md` and run specifically DeeSeek v4.1 Flash review subagents. Fix what they find, or explain the dismissal in the commit body. And run in a feedback loop. All the reviewer rounds beyond the first round must get the details of the previous rounds such that they know what was checked already. Don't let feedback loop creep beyond the original task, but you can definitely brief me about the problems found along the way that are beyond the task.

Tell the subagents that they are subagents, as we only do one level deep subagents.

How a threads talks to me, and ends in the inbox or in snooze, is in `notes/talking-in-user-inbox.md`.

Nothing you post where others can read it on GitHub without my say, GitHub Actions' comments aside. Always draft it and show it to me first.
^ And check `notes/my-voice-replying-on-github.md` before drafting.

Read `notes/git-commits.md` before committing code.
