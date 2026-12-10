# A bot's own schedule

Decided by DuskyElf 2026-12-10 08:15 ("Yes on all of it"), with one addition: each bot must get its right system prompt on every wake, and the old "Read notes/bots.md as your system prompt" pre-text is retired. Read this before binding or renaming a scheduled task, or before touching `pointer_prompt`.

## The problem

A scheduled run's prompt was six lines of wrapper built by `pointer_prompt` (`tooling/threads.py`), it went to every wake, and he called it too much ("should just be a ping", 07:41, then "a wake word, not a literal ping", 08:04). A bot's own schedule should wake it with one word.

## What the bots said (2026-12-10, `#bots-lounge`)

- **taskie**: the task title already comes from the prompt file's stem, so a one-word file is already a one-word title. What is missing is one sentence in `bots.md` saying a lone word is a wake word and where its file lives. A flat `schedules/` collides across bots, so use a per-bot folder. Renaming means rebinding first and moving the file second, because the title is the stem, and the old task is left with no title to match, only an id. Several schedules may share one word: the time lives in the schedule and the job in the word, and its own `taskie-1400`/`-bank-check`/`-bank-confirm` were one job written three times. The file must be time-agnostic.
- **nixbtw**: dropping the pointer prompt also drops the base path, and a scheduled run's cwd is a worktree, not the project root, so a bare word has nothing to resolve against. With `freshSession` off the wake starts no session, so `bots.md` reaches the model from history, and a long-lived bot would follow rules from days ago. Both bots said drop `freshSession: off`.

## The shape

- Wake word is the task title and the prompt file stem: `notes/personal/schedules/<bot>/<word>.md`.
- The file is self-contained and time-agnostic, because the wake may come hours after it was written.
- Several schedules may share a word.
- `freshSession: true`, so every wake starts a session and `custom-tooling-prompt` injects the current `notes/bots.md` and state file.
- The base path lives once, in `bots.md`, not once per task.
- Renaming: rebind the task to the new file, then move the file, then cancel the old task by id.

## What it costs

`threads schedule` always builds `pointer_prompt` and hardcodes `freshSession: true` (`tooling/threads.py:2337`), so a bare-word wake needs a flag in the Python and the same in the TypeScript port that replaces it.

## The proof that `freshSession: off` is wrong

The injection hook runs on `before_agent_start`, which fires when a session starts. A continuing session keeps the prompt it was born with: on 2026-12-10 the driver task ran with `freshSession: false` and its prompt still carried the state file as it read 07:44 while the file on disk said 08:09.
