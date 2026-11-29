# github-notifications

Due at 08:00 and 20:00, on the homelab, as a research child. `gh` is
authenticated there as my account.

## Read only

Nothing you run may write to GitHub: no comment, no review, no label, no
marking read, no push, no branch. The reads are yours: `gh api
'notifications?all=false&per_page=50'`, `gh pr view`, `gh pr diff`, `gh pr
checks`, `gh issue view`, `gh search`.

The one thing you may write is a draft file on disk.

## What to do

1. Pull the unread notifications and group them by reason: `review_requested`,
   `mention`, `assignee`, `state_change`, `subscribed`.
2. Do the work behind the ones that want it. A review request means reading the
   description, the diff, the checks, and the code it touches, then saying what
   the change does and where you would look. An assigned or mentioning issue
   means finding the code it is about and saying what a fix would touch. A
   subscription notice gets one line at the bottom, nothing more.
3. Write the report to the inbox: one or two lines per item with `repo#number`,
   what it is, what you would do, then the two or three that actually matter
   and the rest as a list. No preamble.
4. Find your own row with `agents ps`, then
   `agents inbox <id>`, and stop. Do not ask item by item.

## After I answer

You stay in the thread. When I pick an item, draft one of two things: a local
review plan with the commands you would run, or the comment text as a file in
`/tmp`. Post nothing until I say post. Then comment or approve with `gh` on
that item alone, and report what you posted.
