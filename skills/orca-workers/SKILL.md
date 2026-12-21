---
name: orca-workers
description: Use before dispatching Orca workers or supervising a Run of them. Coordinator side only; a dispatched worker reads the orca-worker skill instead.
disable-model-invocation: true
---

# Orca workers (coordinator side)

Read when: you are about to start a worker, send follow-up work, or act on a
worker report. Load the [orca-worker](../orca-worker/SKILL.md) contract only
to check what a worker owes you in its report.

## Resolve the CLI once

- `ORCA_CLI_COMMAND` set: use its value.
- Otherwise in a dev checkout with `ORCA_DEV_REPO_ROOT`: `orca-dev`.
- Otherwise on Linux outside an Orca-managed terminal: `orca-ide`. Never run
  bare `orca` there; outside Orca terminals it is the GNOME screen reader.
- Otherwise: `orca`.

Substitute the resolved executable everywhere `ORCA` appears below. Do not
create a shell variable and do not fall through to another executable when
the chosen one fails; report its exact error. A `runtime_unavailable` error
is usually transient: wait a few seconds and retry, checking first whether a
mutating command already took effect. Never run `ORCA open` to retry a failed
command; it can cover the user's screen. Run it only on the owner's ask, or
when Orca really is not running (`status` says not running and not restarting,
or nothing connects after about 30 seconds of retries).

## Start a worker

```text
ORCA orchestration worker-start --environment local --spec-file <spec.md> --worktree current --agent <agent>
```

- `--environment local` pins the start to this machine's Orca. A start on a
  paired server takes `--on <server>` instead, and only a coordinator places
  work on another machine.
- `--worktree current` keeps the worker in your workspace (the default for
  continuing work already in progress there). For fresh, unrelated Git code
  work, use `--worktree new-child --name <short-name>`; for one with no
  parent, `--worktree new-top-level --repo id:<repoId> --name <short-name>`.
  Let `worker-start` create the workspace; never check one out yourself.
- `--agent` is an Orca agent id: the one the owner named, else the agent you
  are running as when the worker shares your host. Add `--model` only when
  the owner named one; if it is not one of that agent's models, run
  `ORCA agent models` to find the agent that has it.
- Start independent workers in parallel, up to about 4 at once, from one
  shell command with a spec file and its own receipt file per start. Separate
  tool calls run one after another and do not overlap. Read every receipt: a
  `next` field is followed, a `failedStage` means do not rerun the start, and
  a missing receipt is an unknown outcome — check
  `ORCA orchestration worker-list --environment local` before anything else
  and never start that spec again blindly. Then end your turn. Orca wakes
  you; "report back" still means end your turn.
- Give each Task its own workspace when workers edit the same files at once.
  A Task needs a Run: `run-create`, then `task-create` with `--deps` for a
  DAG, then start what `task-list --ready` shows on every wake.

## Specs: write once, self-contained

State the target, the change, constraints, what the worker may edit, and the
evidence that proves it done. A failing check the worker runs is a result to
report, not a failed Task, unless it keeps the worker from finishing. Name
the worker contract file in the spec so the worker reads it first. When the
owner named the machine, or placement picked it, end the spec with the
placement line `Placement: <machine name> (<kind> <id>), <reason>.` (`this
machine (local)` for here).

## House law, no upstream source

- Model allowlist: Muse Ember 1.1 and DeepSeek v4.1 flash only, for
  workers and reviewers alike. A fresh reviewer comes from the opposite
  model class. Never use any other model, however fresh the context.
- DeepSeek peak: do not dispatch DeepSeek V4.1 flash Monday to Friday
  06:30–09:30 IST or 11:30–15:30 IST. Check the current IST time first. In a
  peak window, do the non-review work first and hold the review dispatch; a
  Muse review is the fallback.
- Quick-change override: when the owner says "quick change", do the work
  yourself in this session and start no worker. It covers only a small,
  confined, reversible change you can verify directly. If it turns large or
  risky, stop, say so, and use the normal worker path.
- Fresh workers by default. Give a fix round, a retry, or the next item to a
  fresh worker with the original spec, every later directive, and the prior
  report and branch. Reuse a finished worker only when the work needs state
  that lives in it: its checkout, its uncommitted changes, or a process it
  still runs.
- Spec once, no polling. Do not poll status, reread output for progress, or
  rerun checks the report already proved. Rerun only for a gap or
  contradiction in the report. Act on reports and tell the owner results,
  not progress.
- Jail limits: a jailed worker's own worktree is writable; host checkouts
  bind read-only and partial; the agent dir bind carries only the skills
  folder. A worker cannot land, merge, or push main, and cannot verify the
  host tree is clean. It leaves a signed commit on its branch and reports the
  exact HEAD; you verify the diff scope from the host and land it.
- Closing remarks: every worker ends with closing remarks on the item
  (tool friction, errors, bugs found while doing other work). Read them from
  every report and put them on the item, especially when the worker cannot
  comment there itself.

## Messaging and reports

- Talk to a worker with
  `ORCA orchestration send --to dispatch:<dispatch_id> --subject '<title>' --body '<message>'`
  in any state. It works mid-turn when the provider accepts input; otherwise
  the mail waits for the turn to end. Quote bodies so backticks and `$()`
  stay literal; write multiline text to a file and pass `--body-file`. Never
  use heredocs. If send or reply fails, do only what the CLI prints; never
  retry under a new ID.
- A finished worker you started can take follow-up work by `send` to its
  dispatch instead of a second `worker-start`: Orca continues it in place or
  reopens it as a follow-up Task. Use the default `--type status`, not
  `--type question`, which refuses finished workers. Only the chat that
  coordinated the Run can send follow-ups to its workers; on a
  `consumer_fenced` or `dispatch_inactive` refusal, start a new worker in
  that workspace.
- Bots: status never wakes. A status to another bot goes on an item and is
  read there. Answer a waiting bot with `reply --id <message_id>`; to make a
  bot act, send `--type question` or `--type handoff`. While a bot waits on
  your answer, a status to it is refused: reply instead.
- Answer a worker's `question` with
  `ORCA orchestration reply --id <message_id> --body '<answer>'` when the
  answer follows from the task or the owner's instructions; otherwise ask the
  owner first, and tell the waiting worker you asked
  (`send --to dispatch:<id> --thread-id <message_id> --subject 'Asking the
  user'`).
- A `worker_done` settles its Task. Never mark a reported failure completed.
  An escalation with `stopReason: lost` means the original agent may still be
  running: inspect `worker-show` before sending mail or retrying, and report
  the uncertainty when liveness is `unverifiable`. `exited` confirms the
  process is gone.
- When every worker has settled, report per Task: outcome, evidence, open
  blockers. Summarize the worker's evidence; rerun a check only for a gap or
  contradiction.

Never: poll or run watch scripts (a script's plain `check` takes your mail
hidden from you); steer or read a worker through its terminal (a worker may
be a chat with none — use `send` and
`ORCA orchestration worker-read --dispatch <id>`); make checkouts yourself.

## Long tails behind gates

Read only when the situation names it:

- Another machine, a folder project, SSH, WSL, or a paired server: placement
  decides the machine and repo before any start. Only a coordinator places
  work on another machine; a worker never passes `--on`.
- A failed or unknown worker, retry, stop, reset: act only on proof from
  `worker-list` and `worker-show`. Retry the same Task with `--retry-of`, only
  after the cause changes. Three failed starts in one `--retry-of` chain trip
  the circuit breaker and fail the Task; never route around it. Silence,
  a timeout, or `unverifiable` liveness never proves exit.
- How a worker ends (settled, ended, destroyed), keep-open, and release:
  keep Task outcome, Dispatch attempt, and process liveness separate.
  `--keep-open` at start keeps a worker's chat open for the owner after it
  reports; `worker-keep-open` applies it later.
- Group messages (`@all`, `@worktree:<id>`): deliberate fan-out to live
  workers of your Run only. Handle a whole `check` batch before the next one.
- Custom argv or terminal layout: the low-level topology path
  (`terminal create`, `dispatch --inject`) is for terminals Orca did not
  start; normal dispatch stays `worker-start`.
