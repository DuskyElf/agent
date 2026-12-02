# github-notifications

Its own schedule: `agents schedule notes/schedules/github-notifications.md 8h`.

It has no fixed run time, so do not reason about the time of day. It is its own
scheduled thread, not a job for the heartbeat. Its whole job is bookkeeping:
reading GitHub's list, writing task lines into `notes/state/tasks.md`, and taking
finished notifications off the list.

The edits go to `notes/state/tasks.md`, `notes/state/gh-done.txt` and
`notes/state/heartbeat-state.md`.

Work in the live project root, `~/.pi/agent`, on the default
branch when the job edits notes or state.

A run goes in this order: the list and the record, not now, the triage, trouble.

## The list and the record

GitHub's inbox is not the unread list. A thread stays in it until it is marked
done, so `?all=false` hides everything I read and never finished, and the inbox
fills up behind the triage's back. Read `?all=true&per_page=50`, and treat the
`unread` flag as nothing more than a priority hint.

GitHub does not expose the done state. `all=true` returns every thread it still
has, done or not, and neither REST nor GraphQL reports which ones are done
(GraphQL has no notification threads at all). So a thread's presence in the list
says nothing about my inbox, and the count never drops after `DELETE`.

What we have instead is our own record: `notes/state/gh-done.txt`, one thread id per
line, everything this box has marked done. Read it first and skip those ids
entirely. After every `DELETE`, append the id to it.

A thread I mark done by hand in the web UI leaves nothing behind that we can
see, so it can be offered once more. That is the one leak, and it closes as soon
as I settle it: the id gets recorded then.

## Not now

Repos I do not want to work in, from 2026-11-29. Their notifications get marked
done like everything else that needs no work.

- `<owner>/<repo>`, an example of a muted repo. Muted on the account, and its review requests stay
  standing because only the maintainer can drop a requested reviewer, so the
  threads will keep arriving.

## The triage

1. `gh api 'notifications?all=true&per_page=50'` and read each thread's `id`,
   `reason`, `subject.type`, `subject.title`, `subject.url` and
   `repository.full_name`.
2. Mark done everything that needs no work, with

       gh api -X DELETE /notifications/threads/<id>

   That means: a repo in the "not now" list above; a `subscribed` or
   `state_change` reason, which is a notice and not a request; a Release or
   Discussion subject; and a pull or issue whose `state` is `closed` or
   `merged` (one `gh api <subject.url> --jq .state` per item, skipped for
   releases and discussions). Done, not read: a thread marked read sits in the
   inbox for me to click, which is the one thing this task exists to stop.
3. The survivors are `review_requested`, `mention` and `assignee` on something
   still open. Add one line per survivor under `## queued` in
`notes/state/tasks.md`,
   unless the item is already there, matched on `repo#number`:

       - `<repo>#<number>`, <what it is> (<review request|mention|assigned>),
         investigate, added <date>. No code changes. Brief references
         [[talking-in-user-inbox]].

   The line is a task, not a summary: three or four words on what the item is.
4. Write one line into today's ledger in `notes/state/heartbeat-state.md`: how many
   items it kept, how many it marked done, and what it added to the queue.
   Append the ledger only; the heartbeat owns the state block.

It writes task lines only; it never starts threads or children, because the
heartbeat does that. No digging, no per-item summaries. Each item's own thread
does the work.

## Trouble

Inbox this thread only when something needs me, such as `gh` answering 401 or a
token problem. Otherwise snooze.
