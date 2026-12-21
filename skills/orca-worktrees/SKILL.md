---
name: orca-worktrees
description: Use when creating, listing, inspecting, cleaning up, or removing Orca worktrees and workspaces, or linking them to pull requests and issues. Coordinator side.
disable-model-invocation: true
---

# Orca worktrees

Read when: work needs its own workspace, a workspace must be found by an
exact selector, worktrees carry review or issue references, or cleanup is
due. Workers normally arrive already placed by `worker-start`; this file is
for the coordinator who creates and cleans up around them.

## Exact selectors, always

An Orca worktree id is a two-part address, `<repoId>::<worktreePath>`, copied
whole from `worktree create --json` or `worktree list --json`. A bare repo id
names only the repo. Selectors: `id:<repoId>::<worktreePath>`, `name:<displayName>`,
`path:<absolutePath>`, `branch:<branchName>`, `issue:<number>`,
`identity:<identityKey>`, and `folder:<folderId>` for a folder workspace.

- When several workspaces match a loose selector, the error lists each
  choice with its exact selector. Pass one of those exact selectors, quoted
  as one argument. Never guess which workspace was meant.
- `worktree ps` and `worktree show` print an `address`. Copy `address.line`
  as is (it keeps its `--environment`), or pass `address.environment` and
  `address.worktree` as the two flags. When `address` is null, follow
  `addressUnavailable`; never construct a route yourself.
- `active`/`current` means the workspace enclosing your cwd; the innermost
  wins. `worktree rm` refuses `active`/`current` and needs an explicit
  selector; its error prints what `current` resolved to.
- `--environment` picks which Orca receives the command (`local` is this
  machine's). Never derive an environment from a host name.

## Create

```text
ORCA worktree create --name child-task --parent-worktree active --json
ORCA worktree create --name review-task --parent-worktree active --pr 123 --json
ORCA worktree create --name independent-task --no-parent --json
ORCA worktree create --repo id:<repoId> --name folder-child --parent-worktree folder:<folderId> --json
```

- Omit `--repo`/`--project` to stay in the caller's project. Use
  `--parent-worktree active` for an explicit child, `folder:<folderId>` or
  `worktree:<repoId>::<path>` when the parent context must be explicit, and
  `--no-parent` only for independent work. Lineage is not the Git base:
  never base independent work on the current feature branch unless the owner
  asked for stacked work.
- `--agent <id> --prompt <text>` starts an agent in the new worktree;
  `--setup run|skip|inherit` controls repo setup hooks (default `inherit`).
  `--activate` switches the owner's view; pass it only when asked.
- Address a started agent through exactly one handle,
  `launch.outcome.handle`. Handles are runtime-scoped: after a restart or a
  stale-handle error, re-list and continue with the replacement; never
  dual-send. `--agent` already started it, so do not start it again.
- For fresh work in the current checkout, use `agent launch`, not a new
  worktree.

## Inspect, mark, remove

```text
ORCA worktree list --repo id:<repoId> --json
ORCA worktree ps --json
ORCA worktree show --worktree <exact-selector> --json
ORCA worktree set --worktree id:<repoId>::<path> --comment "fix implemented; running tests" --json
ORCA worktree set --worktree active --workspace-status in-review --json
ORCA worktree rm --worktree id:<repoId>::<path> --force --json
```

- A worktree comment is the short status line on the workspace card. Update
  it at meaningful checkpoints: repro, fix, validation, handoff, blocker.
  Card status (`--workspace-status`) defaults among `todo`, `in-progress`,
  `in-review`, `completed`. `--unread` asks for the owner's attention.
- `worktree rm` from a terminal inside the workspace it removes answers
  `removing: true` with `stopsCaller: true` once pre-stop checks pass, then
  Orca stops that session and continues. That is not confirmation; say
  anything you still need before running it.
- Ports tied to a workspace: `ORCA ports --json` (add `--worktree <selector>`
  or `--all`). Read the row's `owner` and `advertisedUrl`; do not run `lsof`
  yourself.

## References and session search

```text
ORCA reference list --worktree name:api --json
ORCA reference add https://github.com/acme/api/pull/5123 --worktree name:api --json
ORCA reference remove --key <key-from-list> --worktree name:api --json
ORCA reference find ENG-123 --json
ORCA search "exact sentence an agent said" --json
```

- Add and remove always take an explicit `--worktree`, including `current`
  or a folder selector. URLs need no authentication; bare Jira keys resolve
  on the selected host's Jira site. Every input must validate before any
  write; duplicate adds and absent removals do nothing. Seed links at create
  time with repeated `--reference`, never combined with the legacy
  `--pr`/`--issue` flags.
- `reference find` accepts a full URL or a native issue key and searches
  stored links, not conversation text. Check `truncated` before assuming
  complete coverage. A hit with `linked: false` means ownership is unknown;
  check `liveness` and never infer ownership from workspace membership.
  Message the returned `mailbox` (`dispatch:<id>` is a supervised worker) or
  its exact terminal handle.
- `search` is full-text over agent sessions on one Orca host. Quote multi-word
  queries and search for a distinctive phrase, not a description. It runs
  only where the owner turned on Agent Session History in Settings; when
  `--index-status` says disabled, say so and stop. There is no CLI switch.

## Your cleanup duty (house law)

A coordinator looks over every workspace it starts, and merges or deletes
each one, or takes whatever other action is deemed necessary, especially
before marking an item done. The same goes for every stale branch it starts:
look it over and merge or delete it before the item closes.

```text
ORCA workspace cleanup preview --json
ORCA workspace cleanup run --json
ORCA workspace cleanup report --json
```

`preview` shows what the owner's cleanup rules would remove now and why each
other workspace stays. `run` executes those rules now, rechecking every
workspace right before removal and forcing nothing; run it only when the
owner asks for cleanup. The commands never change the rules themselves.

Read only when the situation names it: folder workspaces (one folder, no
Git, or several repos under one parent) take `folder:` selectors and
`--kind folder` on `repo add`; a remote workspace gets its exact selector
from that server's own listing, never reused from this machine.
