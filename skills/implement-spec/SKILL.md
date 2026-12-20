---
name: implement-spec
description: "Implement the result of /to-spec and /to-tickets in code, run through Orca workers from a coordinator."
disable-model-invocation: true
---

# Implement Spec

A bot coordinator runs this skill. The coordinator does not write the code itself. It builds the task graph from the Orca item, starts one implementer worker per ready ticket, merges each reported branch into an integration branch from the host checkout, and lands the result. The coordinator must load the bot-rules skill before starting any worker. Bot-rules governs model choice, the reviewer opposite class rule, DeepSeek peak hours, one item per deliverable, and landing. If the `orca orchestration worker-start` command is unavailable in the current session, stop and tell the user a bot coordinator must run this skill. Do not fall back to doing the work in the coordinator session.

The spec lives on a parent Orca item, and the tickets are numbered comments on that item. The goal is the entire spec implemented on a single integration branch, with every ticket marked done on the parent item. The tickets are not a list of steps. They form a task graph with blocking relationships, so at any point there is a frontier of tickets that are ready to start. Each worker starts with fresh context. Communicate through pointers to the spec item, the ticket comment, and previous commits. Do not duplicate text the worker can read from those places.

## Input and frontier

Read the parent item with `orca bot item show <n>`. Read the spec from the item description and every ticket from its numbered comment. A ticket reference is a parent item number plus a ticket number, for example item 42 ticket 03. Build the task graph from the Blocked by text in the ticket comments. State each ticket title before starting its worker. If a reference is ambiguous, ask the user.

A ticket can start when every ticket in its Blocked by list has a completion comment on the parent item. If a ticket is blocked, do not start it. Name the blocking tickets when you report or stop.

## Starting workers

Start each worker with `worker-start`. Write the worker spec to a temp file and pass it with `--spec-file`. Never use heredocs to write the spec. Delete the temp file after the worker starts.

```sh
orca orchestration worker-start --environment local --item <parent n> --worktree new-child --name <short-name> --repo <project> --agent pi --model opencode-go/muse-ember-1.1 --spec-file <path>
```

The implementer worker spec must instruct the worker to do the following.

- Load the tdd skill and build the ticket at the seams pre-agreed in the spec item.
- Confirm its branch is based on the stated base branch, which is the integration branch for this skill, before starting, and reset onto it if not.
- Run typechecking and single test files regularly, and run the full test suite once at the end.
- Commit signed per the git-commits skill, on its own branch, with no pull request unless the spec says the repo uses PRs.
- Report the exact HEAD, its parent, the signed status, and the test evidence.

The worker must not try to land on main, merge into the integration branch, or close the ticket. The coordinator merges from the host checkout, because jailed workers cannot write the host checkout. Do not ask implementers to merge the integration branch sideways into their own branches.

The coordinator does not poll. Orca wakes the coordinator when a worker reports. End the turn after starting workers.

## Process

1. Read the spec item description and all ticket comments. Build the task graph from the Blocked by text edges.

2. Optional exploration. If the tickets need codebase or external facts gathered up front, start one explorer worker first. Its findings come back in its report. The coordinator posts those findings as one comment on the parent item. Do not send workers to a shared notes directory outside the repo. Jailed workers cannot share scratch reliably.

3. Create the integration branch from the host checkout, named per this repo branch convention, for example `DuskyElf/<slug>-integration`.

```sh
git branch DuskyElf/<slug>-integration origin/main
```

4. Run the frontier loop. Start one implementer worker per ready ticket, each in its own new-child worktree, each spec stating the integration branch as its base branch. Run up to about 4 workers at once. As each worker reports, the coordinator verifies the diff scope from the host, merges its branch into the integration branch from the host checkout, runs the repo checks on the merged result when cheap, posts the ticket completion comment on the parent item, and starts workers for tickets the merge just unblocked.

5. Keep the scope guard. The coordinator merge replaces any implementer merge of the integration branch tip into its own branch. Do not ask implementers to merge sideways.

6. When all tickets are complete, start one fresh reviewer worker on the integration branch head against the full spec acceptance read from the parent item. The reviewer must be a different model class from the implementer authors, per bot-rules. Check the DeepSeek peak hours in bot-rules before dispatching a DeepSeek reviewer. The reviewer model id is `opencode-go/deepseek-v4.1-flash`, unless bot-rules puts DeepSeek in its peak window, in which case bot-rules gives the fallback. The reviewer spec must instruct the reviewer to load the code-review skill, review the exact head commit range against the spec acceptance criteria and the repo standards, and report findings only, with no edits. Send findings to the implementer dispatch with `orca orchestration send --to dispatch:<id>`. A reopened worker done signal can be rejected by Orca, so the coordinator verifies the fix head directly in git instead of trusting the signal. Fix all findings in one fresh implementer worker based on the integration branch. The coordinator merges the fix branch into the integration branch.

7. Close out. If the repo uses PRs per the spec, open the draft PR after the first merge, with the poteto opening-a-pr playbook shaping the body, comment the review report on it, and mark it ready after fixes. Otherwise land the integration branch onto main from the host checkout, rebase first if main moved, push main over SSH when the https credential helper fails, and post a closing comment on the parent item with the landed head and the test evidence. Close the parent item only when its done-means is met. A single ticket never closes the parent item.

8. Clean up. The coordinator closes merged implementer worker workspaces. Branches pointing at landed commits may be deleted locally.
