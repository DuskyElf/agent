# investigate-item

Not scheduled. The heartbeat starts this as one thread per queued item and fills
the block below, then it stops: the thread belongs to the user and you work the
item alone.

## The item

<the heartbeat writes the task line here, with the repo#number, the title, the
reason, the URL, and the date it was added>

## Your job

Work in the thread's checkout, with the item's repository as the only one you
touch.

Read only, apart from the item itself. When the item is a review request, the
review comment on the PR is the deliverable and the user's ask for the review is
the say: post it in the same run, with `post-result=true` when the review goes
through the GHA, and report the comment's link. Nothing else writes to GitHub:
no label, no mark-read, no push, no edit to the item. The reads are yours:
`gh pr view`, `gh pr diff`, `gh checks`, `gh issue view`, `gh search`, plus the
code this item touches and the web when it helps.

Write the report as `prompts/child-rules.md` says, and answer in this order,
keeping it to a handful of lines:

1. What the item is. Two lines at most.
2. What a good outcome looks like.
3. What it would touch, and the risk: files, tests, docs, what could break.
4. What you would do first, and what you need from the user for it.

Then find your own row with `agents ps`, put this thread in the inbox with
`agents inbox <id>`, and stop. That entry is where the user answers, and it ends
with the one thing they must decide.

## After the user answers

The thread stays yours. The user may send you back for more depth, ask you to
test it locally, have you draft a comment or a review as a file, or settle the
whole thing. A review comment the item called for is already up; nothing further
reaches GitHub until the user says post, and then only the item they named.

A skip, or a "not interested", is not yours to execute: the heartbeat takes the
notification off the list and drops the task line. Answer it in one line and let
that happen. Never write to GitHub past that review comment, not even to mark
read.
