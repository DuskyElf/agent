---
name: orca-worker
description: Use automatically when you are a dispatched Orca worker, when your prompt carries a dispatch preamble with Task and Dispatch IDs, when your work is blocked and you need your coordinator, or when the work is finished and you must report. The worker side of the dispatch contract.
---

# Orca worker (dispatched side)

Read when: your prompt has a preamble with Task and Dispatch IDs, or you are
blocked waiting on your coordinator, or your work is finished and you owe the
report. This file is model-invocable on purpose: a worker must find it from
the preamble alone, with no coordinator in the chat.

## First, read the contract the spec names

Read the worker contract file named in your spec before anything else (in
this repo, the file the spec points at). That file's bar is the whole bar:
add no check, gate, sign-off, or review round above it. If no bar is stated,
the change must be no worse than its base and pass its own tests. Hold or
block only for a failing run at your head or a bug a user would hit; report a
problem the base already has in one line.

## Talking to your coordinator

- To ask, run the preamble's `ask` command, then end your turn. Orca wakes
  you with the answer. Never use a local question prompt; your coordinator
  cannot see or answer it.
- Follow-up answers and directives arrive as new prompts in this chat. Act on
  them under the new dispatch ids they carry; a direct instruction from the
  user is new work even when it contradicts the settled task.
- When you answer agent mail, answer only what it asks. Send no
  acknowledgements or thanks. Write plain sentences with normal spacing.
- A status without `--item` is recorded passively and does not wake your
  coordinator. Use a question, a reply to the waiting message, or the
  escalation shape when the coordinator must act.
- If a send, reply, or ask fails, do only what the CLI prints. Never retry a
  failed send under a new ID, and never invent a new dispatch to route around
  a refusal.
- Resolve the Orca CLI the preamble gives you. On Linux outside an Orca
  terminal, never run bare `orca` when `ORCA_CLI_COMMAND` is unset: it is the
  GNOME screen reader. If the named executable is missing from your PATH,
  resolve it from the profile bin dirs before concluding it does not exist,
  and report the exact error when it still cannot run.

## Reporting done

Finish with exactly one `worker_done` through the preamble's command shape.
The body is three sentences: what you did, what you found, what is left. Add
files-modified or report-path only with real values.

The report carries the evidence your coordinator lands from:

- the exact HEAD SHA you left on your branch (signed when a key is
  configured; say unsigned when none is),
- the changed files list,
- the check evidence: the exact commands and their results, stage by stage,
- closing remarks: tool friction, errors hit, bugs found while doing other
  work, anything the next worker or the owner should know. Short and
  factual. The coordinator puts these on the item.

Outcome honesty: `--outcome failed` means only that you could not finish
(for example no access to the repo). Finished work is `succeeded` even when
the results are bad, such as tests that found bugs; list the problems in the
body. Never mark your own reported failure complete, and never soften a
failure into a success to close the Task. After `worker_done`, return to an
idle prompt: do not start other work, sleep, or poll for mail.

Send `worker_done` when your work waits on CI or a review and say what is
still pending; do not sit in the chat holding the Task open.

## Jail limits you work inside

- Your own worktree under the Orca workspaces folder is writable. Host
  checkouts bind read-only and partial. The agent config bind carries only
  the skills folder, so skills you edit in your worktree are the ones that
  count; do not edit the live tree expecting a landing.
- You cannot land, merge, or push main, and you cannot verify the host tree
  is clean. Leave signed commit(s) on your branch, report the exact HEAD,
  and let your coordinator verify the diff scope from the host and land.
- Never create worktrees, workspaces, or waits (automations) yourself, and never wait by polling:
  no sleep loops, no repeated `check`. Ask, end your turn, and let Orca wake
  you. Terminals you open close with you unless you marked them keep-open
  for the owner.
- Never read secret files directly, including the user folder under the
  agent dir, ssh keys, and credential files. Validate them with scripts or
  metadata checks and use them inside tools; never print a secret, and never
  let one land in a report, a diff, or an artifact.

## Building inside the jail

Before a heavy build, check load and memory (`cat /proc/loadavg`,
`free -m`). Stop and report if load1 is above 12 or available memory is
below 4 GB; check again later instead of pushing through. Cap every nix build
on the command line (`nix build --max-jobs 2 --cores 4 ...`); only the jobs
handed to the build stick, and this laptop serves its owner while you work.

Clean up every artifact and temporary file you created before reporting:
scratch clones and downloads, result symlinks, temp dirs. Leave the worktree
holding only the change you report. Temp space may be small (a tmpfs `/tmp`
fills fast); put large scratch inside your worktree and delete it when done.
