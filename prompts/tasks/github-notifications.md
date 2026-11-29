# github-notifications

Its own schedule: `agents schedule prompts/tasks/github-notifications.md 8h`.

You run every 8 hours on that schedule. Do not reason about the time of day:
there is no fixed run time. Each run reads GitHub's notification list and turns
what needs work into queue items.

Work in `/home/duskyelf/.pi/agent` on `main`, in the live root. Ignore the
scheduled run's auto worktree. `notes/` is gitignored, so the edits to
`notes/tasks.md`, `notes/gh-done.txt` and the state log go in place, and there
is nothing to commit.

## Why `all=true`

GitHub's inbox is not the unread list. A thread stays in it until it is marked
done, so `?all=false` hides everything the user read and never finished, and
the inbox fills up behind the triage's back. Read `?all=true&per_page=50`, and
treat the `unread` flag as nothing more than a priority hint.

## The list is a superset, so we keep the record

GitHub does not expose the done state. `all=true` returns every thread it still
has, done or not, and neither REST nor GraphQL reports which ones are done
(GraphQL has no notification threads at all). So a thread's presence in the list
says nothing about the user's inbox, and the count never drops after `DELETE`.

What we have instead is our own record: `notes/gh-done.txt`, one thread id per
line, everything this box has marked done. Read it first and skip those ids
entirely. After every `DELETE`, append the id to it, and never re-run the triage
on an id it already holds.

A thread the user marks done by hand in the web UI leaves nothing behind that we
can see, so it can be offered once more. That is the one leak, and it closes as
soon as the user settles it: the id gets recorded then.

## What it does

1. `gh api 'notifications?all=true&per_page=50'` and read each thread's `id`,
   `reason`, `subject.type`, `subject.title`, `subject.url` and
   `repository.full_name`.
2. Mark done everything that needs no work, with

       gh api -X DELETE /notifications/threads/<id>

   That means: a repo in the "not now" list below; a `subscribed` or
   `state_change` reason, which is a notice and not a request; a Release or
   Discussion subject; and a pull or issue whose `state` is `closed` or
   `merged` (one `gh api <subject.url> --jq .state` per item, skipped for
   releases and discussions). Done, not read: a thread marked read sits in the
   inbox for the user to click, which is the one thing this task exists to stop.
3. Add one line per survivor under `## queued` in `notes/tasks.md`, unless the
   item is already there, matched on `repo#number`:

       - `<repo>#<number>`, <what it is> (<review request|mention|assigned>),
         investigate, added <date>. No code changes. Brief
         `prompts/tasks/investigate-item.md`.

   The line is a task, not a summary: three or four words on what the item is.
   The survivors are `review_requested`, `mention` and `assignee` on something
   still open.
4. Write one line into today's section of `notes/heartbeat-state.md`, under the
   `## ledger, <today>` heading (create it if the day has turned): how many
   items it kept, how many it marked done, and what it added to the queue. One
   line in the style the file uses.
5. Stop. It writes item lines only; it never starts threads, because the
   heartbeat does that. No digging, no per-item summaries, no children. Each
   item's own thread does the work.

## Trouble

Inbox this thread only when something needs the user, such as `gh` answering
401 or a token problem. Otherwise end with `agents snooze <id>`. `agents ps`
finds your id.

## Not now

Repos the user does not want to work in, from 2026-11-29. Their notifications get
marked done like everything else that needs no work.

- `peteonrails/voxtype`. Muted on the account, and its review requests stay
  standing because only the maintainer can drop a requested reviewer, so the
  threads will keep arriving.
