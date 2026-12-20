---
name: implement
description: "Implement a piece of work based on a spec or set of tickets, run through Orca workers from a coordinator."
disable-model-invocation: true
---

# Implement

A bot coordinator runs this skill. The coordinator does not write the code itself. It starts an implementer worker in Orca, reviews the reported commits with a fresh reviewer worker, and lands the work from the host checkout. The coordinator must load the bot-rules skill before starting any worker. Bot-rules governs model choice, the reviewer opposite class rule, DeepSeek peak hours, one item per deliverable, and landing. If the `orca orchestration worker-start` command is unavailable in the current session, stop and tell the user a bot coordinator must run this skill. Do not fall back to doing the work in the coordinator session.

## Input

Ticket and spec input comes from Orca items. Read an item with `orca bot item show <n>`. A ticket reference is a parent item number plus a ticket number, for example item 42 ticket 03. Read the spec from the parent item description and the ticket from its numbered comment. State the ticket title before starting any worker. If the reference is ambiguous, ask the user.

Run the frontier check before starting. A ticket can start when every ticket in its Blocked by list has a completion comment on the parent item. If a blocking ticket has no completion comment, stop and name the blocking tickets.

## Starting the implementer worker

Start one implementer worker for the ticket, based on the repo main branch. Write the worker spec to a temp file and pass it with `--spec-file`. Never use heredocs to write the spec. Delete the temp file after the worker starts.

```sh
orca orchestration worker-start --environment local --item <parent n> --worktree new-child --name <short-name> --repo <project> --agent pi --model opencode-go/muse-ember-1.1 --spec-file <path>
```

The implementer worker spec must instruct the worker to do the following.

- Load the tdd skill and build the ticket at the seams pre-agreed in the spec item.
- Confirm its branch is based on the stated base branch before starting, and reset onto it if not.
- Run typechecking and single test files regularly, and run the full test suite once at the end.
- Commit signed per the git-commits skill, on its own branch, with no pull request unless the spec says the repo uses PRs.
- Report the exact HEAD, its parent, the signed status, and the test evidence.

The worker must not try to land on main or close the ticket. Landing stays with the coordinator, because jailed workers cannot write the host checkout.

The coordinator does not poll. Orca wakes the coordinator when the worker reports. End the turn after starting the worker.

## Review

After the implementer reports, verify HEAD and diff scope from the host checkout. Then start one fresh reviewer worker for the exact head commits. The reviewer must be a different model class from the implementer author, per bot-rules. Check the DeepSeek peak hours in bot-rules before dispatching a DeepSeek reviewer. The reviewer model id is `opencode-go/deepseek-v4.1-flash`, unless bot-rules puts DeepSeek in its peak window, in which case bot-rules gives the fallback.

The reviewer spec must instruct the reviewer to load the code-review skill, review the exact head commit range against the ticket acceptance criteria read from the parent item and the repo standards, and report findings only, with no edits.

Send the findings to the implementer dispatch with `orca orchestration send --to dispatch:<id>`. The implementer commits any fixes on top of its branch. A reopened worker done signal can be rejected by Orca, so the coordinator verifies the fix head directly in git instead of trusting the signal. Repeat the review only on the fix commits if fixes were made.

## Landing

Landing is coordinator work, from the host checkout.

1. Verify the diff scope touches only what the ticket allows.
2. Rebase or fast-forward onto the base branch.
3. Push main over SSH when the https credential helper fails.
4. Post the ticket completion comment on the parent item, parsed as "Ticket <NN> done", with the landed head and the test evidence from the implementer report.

A single ticket never closes the parent item. The parent closes only when all tickets are done and its done-means is met.
