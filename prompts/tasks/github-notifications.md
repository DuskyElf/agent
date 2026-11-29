# github-notifications

Due at 08:00 and 20:00. It runs in the heartbeat itself, because its whole job
is bookkeeping on `notes/tasks.md`, and a child works on a branch where an edit
to that note does not land.

## What it does

1. `gh api 'notifications?all=false&per_page=50'` and read each item's
   `reason`, `subject.title`, `repository.full_name` and `subject.url`.
2. Keep `review_requested`, `mention` and `assignee`. Drop `subscribed`,
   `state_change`, and anything from a repo in the "not now" list below.
3. One call per survivor, `gh api <subject.url> --jq .state`, and drop it when
   the state is `closed` or `merged`. Nothing left to investigate there.
4. Drop an item that is already in the tasks note. Match on `repo#number`.
5. Add one line per survivor under `## queued` in `notes/tasks.md`:

       - `<repo>#<number>`, <what it is> (<review request|mention|assigned>),
         investigate, added <date>. No code changes. Brief
         `prompts/tasks/investigate-item.md`.

   The line is a task, not a summary: three or four words on what the item is,
   nothing from the description.

6. Stop. No digging, no per-item summaries, no children. The investigation is
   each item's own thread, started from the queue.

## Not now

Repos I do not want to work in, from 2026-11-29. Skip their items silently.

- `peteonrails/voxtype`. Muted on the account; the two review requests still
  stand because only the maintainer can drop a requested reviewer.
