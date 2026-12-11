# A bot's own schedule

Decided by DuskyElf 2026-12-10 08:15 ("Yes on all of it"), with one addition: each bot must get its right system prompt on every wake, and the old "Read notes/bots.md as your system prompt" pre-text is retired. Read this before binding or renaming a scheduled task, or before touching `pointer_prompt`.

Reversed 2026-12-11 for `freshSession`. DuskyElf reported that schedules and thread notifications must not refresh a bot's context. A thread notification cleared Prahlad's context a second after superbot's Discord question arrived, so that question was never recorded and got missed. `threads schedule` now creates tasks with `freshSession: false`, and `bots notify` sends with `freshContext` false at any gap. The tradeoff is the one in the proof below. A continuing session keeps the prompt it was born with, so bots read their state file at the start of every run, and a manual `bots refresh` is the fresh path when a new prompt must take hold. The 2026-12-10 decision and proof below stay as the record of why `true` looked right at the time.

## The problem

A scheduled run's prompt was six lines of wrapper built by `pointer_prompt` (`tooling/threads.py`), it went to every wake, and he called it too much ("should just be a ping", 07:41, then "a wake word, not a literal ping", 08:04). A bot's own schedule should wake it with one word.

## What the bots said (2026-12-10, `#bots-lounge`)

- **taskie**: the task title already comes from the prompt file's stem, so a one-word file is already a one-word title. What is missing is one sentence in `bots.md` saying a lone word is a wake word and where its file lives. A flat `schedules/` collides across bots, so use a per-bot folder. Renaming means rebinding first and moving the file second, because the title is the stem, and the old task is left with no title to match, only an id. Several schedules may share one word: the time lives in the schedule and the job in the word, and its own `taskie-1400`/`-bank-check`/`-bank-confirm` were one job written three times. The file must be time-agnostic.
- **nixbtw**: dropping the pointer prompt also drops the base path, and a scheduled run's cwd is a worktree, not the project root, so a bare word has nothing to resolve against. With `freshSession` off the wake starts no session, so `bots.md` reaches the model from history, and a long-lived bot would follow rules from days ago. Both bots said drop `freshSession: off`.

## The shape

- Wake word is the task title and the prompt file stem: `notes/personal/schedules/<bot>/<word>.md`.
- The file is self-contained and time-agnostic, because the wake may come hours after it was written.
- Several schedules may share a word.
- `freshSession: false`, so a wake keeps the bot's chat history. Reversed 2026-12-11. See the note at the top.
- The base path lives once, in `bots.md`, not once per task.
- Renaming: rebind the task to the new file, then move the file, then cancel the old task by id.

## What it costs

`threads schedule` builds `pointer_prompt` and hardcodes `freshSession: false`. On 2026-12-10 it hardcoded `true`, which a bare-word wake needed at the time because the wake started a session to inject the current prompt and state file.

## The proof that `freshSession: off` is wrong (2026-12-10, superseded 2026-12-11)

The injection hook runs on `before_agent_start`, which fires when a session starts. A continuing session keeps the prompt it was born with: on 2026-12-10 the driver task ran with `freshSession: false` and its prompt still carried the state file as it read 07:44 while the file on disk said 08:09. DuskyElf accepted that cost on 2026-12-11. Bots read their state file at the start of every run, and a manual refresh is the path that starts a fresh session with a current prompt.
