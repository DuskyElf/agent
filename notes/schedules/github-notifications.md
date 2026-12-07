# github-notifications

Its own schedule: find id via `threads ps --search github-notifications`, then `threads schedule <id> notes/schedules/github-notifications.md 8h`. If none, `threads start github-notifications` with a one-line snooze-until-woken brief first, then schedule onto it.

It has no fixed run time, so do not reason about the time of day. It is its own
scheduled thread, not a job for the heartbeat. Its whole job is bookkeeping:
reading GitHub's inbox, writing task lines into `notes/state/tasks.md`, and taking
finished notifications off the list.

The edits go to `notes/state/tasks.md`, `notes/state/gh-done.txt` and
`notes/state/heartbeat-state.md`.

Work in the live project root, `~/.pi/agent`, on the default
branch when the job edits notes or state.

A run goes in this order: the list and the record, not now, the triage, the
queue, the ledger, trouble.

## The list and the record

The list is GitHub's inbox: one line per thread I have not finished, every page.

    gh api --paginate 'notifications?all=true&is_done=false&per_page=50' \
      --jq '.[] | [.id, .updated_at, .reason, .subject.type, (.subject.url // ""), .repository.full_name, .subject.title] | @tsv'

`all=true` without `is_done=false` hands back done threads too, which is how the
triage used to see finished work again. `--jq` runs per page, so the paginated
run still prints one line per thread.

A thread id is stable per subject. New activity keeps the id, moves `updated_at`,
and puts the thread back in the inbox. So the id is not what to compare, the
time is. `notes/state/gh-done.txt` holds one row per thread,
`<thread_id> <updated_at>`: the newest time this triage has seen for it. A thread
whose stored time is at or past its `updated_at` is settled: skip it whole, no
fetch, no delete, no row, no queue line. A thread with no row is new. A row with
no time counts as older than any, so an id written without a time gets one
triage. Both times are UTC, so they compare as strings.

A thread I mark done by hand in the web UI leaves nothing behind that we can see,
so it is gone from the list and, if it revives, it triages once more.

## Not now

Repos and items I do not want to work in, from 2026-11-29.

- `<owner>/<repo>`, an example of a muted repo. Muted on the account, and its review requests stay
  standing because only the maintainer can drop a requested reviewer, so the
  threads will keep arriving.

A dismissal I give in a thread reaches this list in the same commit: `<owner>/<repo>`
for a whole repo, `<owner>/<repo>#<number>` for one item, spelled the way
`repository.full_name` spells it.

## The triage

Decide from the list alone, and fetch nothing yet. Name an item from the last
segment of `subject.url` and the repo from `repository.full_name`:
`NixOS/nixpkgs#589032`. Mark done, do not read, with

    gh api -X DELETE /notifications/threads/<id>

- a repo in "not now", or a dismissed `<owner>/<repo>#<number>`;
- a subject that is not an Issue or a Pull, a Release or a Discussion among them,
  which has no pull or issue to work.

What is left is Issue and Pull threads, and their state is the only per-item
call:

    gh api <subject.url> --jq .state

`closed` marks it done, merged or not: a merged pull is closed.

Every open one is a survivor. Done, not read: a thread marked read sits in the
inbox for me to click, which is the one thing this task exists to stop.

A fetch or a delete that fails leaves the thread as it was: no row, say so in
the ledger, and the next run tries again.

Record the thread's time once it is triaged, deleted or kept, one row per thread
at the newest time, never an older one: the row is how a revived thread differs
from a settled one.

## The queue

A survivor gets one line under `## queued` in `notes/state/tasks.md`, unless the
same `repo#number` is already there:

    - `<repo>#<number>`, <what it is> (<reason>), investigate, added <date>. No
      code changes. Brief references [[talking-in-user-inbox]].

The parens hold GitHub's own `reason` word, copied and not translated: `mention`,
`review_requested`, `comment`, `author` is what today's list carries. The line is
a task, not a summary: three or four words on what the item is.

It writes task lines only; it never starts threads or children, because the
heartbeat does that. No digging, no per-item summaries. Each item's own thread
does the work.

## The ledger

Write one line into today's ledger in `notes/state/heartbeat-state.md`: how many
threads the inbox had, how many it kept, how many it marked done, what it added to
the queue, and anything that would not fetch or delete. Append the ledger only;
the heartbeat owns the state block.

## Trouble

Inbox this thread only when something needs me, such as `gh` answering 401 or a
token problem. Otherwise snooze.
