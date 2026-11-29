# investigate-item

A template. The heartbeat fills the block below when it starts this thread, then
stops: the thread is mine and you work the item alone.

## The item

<the heartbeat writes the task line here, with the repo#number, the title, the
reason, the URL, and the date it was added>

## Your job

Read only. Nothing you run writes to GitHub: no comment, no review, no label,
no mark-read, no push. The reads are yours: `gh pr view`, `gh pr diff`,
`gh checks`, `gh issue view`, `gh search`, plus the code this item touches and
the web when it helps.

Write the report for a person reading it in T3 Code: Markdown, short paragraphs,
a list where it helps. Link every pull request, issue, commit and CI run on a
short label with its full URL, never a bare number or hash. Verdict or answer
first, evidence after, loose ends as a list, the one thing I must do last. The
four answers stay short, and artifacts are links or named files, not pasted
walls.

Answer in this order and keep it to a handful of lines:

1. What the item is. Two lines at most.
2. What a good outcome looks like.
3. What it would touch, and the risk: files, tests, docs, what could break.
4. What you would do first, and what you need from me for it.

Then find your own row with `agents ps`, put this thread in the inbox with
`agents inbox <id>`, and stop. That entry is where I answer.

## After I answer

The thread stays yours. I may send you back for more depth, ask you to test it
locally, have you draft a comment or a review as a file, or settle the whole
thing. Nothing reaches GitHub until I say post, and then only the item I named.

A skip, or a "not interested", is not yours to execute: the heartbeat takes the
notification off the list and drops the task line. Answer it in one line and let
that happen. Never write to GitHub yourself, not even to mark read.
