---
name: catch-up
description: >-
  Use when the user says catch up or catch me up on an old thread, PR, or
  item, to decide whether the work is still needed and to bring the user
  back into flow or clear the work out.
---

# Catch up

Get the user back into flow on an old thread with minimal cognitive load, or
clear it out if the work is no longer needed.

This skill runs under Pi, in Orca. Live state comes from Orca first. Read
the item with `orca bot item show <n>` (the installed binary may be named by
the `ORCA_CLI_COMMAND` environment variable) and the running work with
`orca bot work list`. Read PR state and checks with `gh pr view`. Do not
trust an older listing, a chat summary, or memory for current state.

A catch up request authorizes closing this thread's own PRs and issues,
posting the teammate handoff comment, rebasing with `--force-with-lease`,
cleaning up task-started resources, and settling the item on Drop. Never
merge or close a teammate's PR. Use the github-voice skill for every GitHub
comment. If you are a dispatched worker, you do not close or settle anything
yourself. Report your findings to your coordinator and let the coordinator
act.

## 1. Check if the work is still needed

Fetch latest `origin` and verify against live GitHub, the current default
branch, and the Orca item:

- Was our PR already merged or closed?
- Does the problem still exist on the default branch? It may be fixed,
  removed, or obsoleted by newer architecture.
- Is a core teammate already further along, with a merged fix or a
  further-along open PR?
- Is it still significant enough to deserve the user's attention?

Choose DROP only when the evidence is clear. Choose CONTINUE when the work
is still needed or when dropping is a borderline call.

## 2A. DROP. Close, notify, clean up, settle

1. Close. Close this thread's open PRs and obsolete issues we opened, with a
   one-line reason. If closing in favor of a teammate's open PR, leave the
   shared bug or feature issue open for their PR to close.
2. Notify. If closed in favor of a teammate's open PR, comment on their PR
   saying ours, with its link, was closed in favor of theirs. Ask them to
   tell the user directly if theirs will not merge.
3. Clean up. Stop task-started processes and resources, such as dev servers,
   watchers, tunnels, preview processes, temp databases, and branches,
   strictly by recorded handle. A recorded handle is a task or dispatch ID,
   a PID after you check its command line, or a DB or branch name you
   recorded. Never stop by port, process name, or pattern. Leave shared
   data, unhandled items, and user-owned dirty worktree files untouched and
   note them. Remove any Orca PR watch for this PR with `orca automations
   list`, then `orca automations remove <id>`.
4. Settle. If every close and comment succeeded, settle the item as your
   last action. Close it with `orca bot item done <n>` when the work is
   finished, or `orca bot item cancel <n> --reason '<one line>'` when it is
   dropped, and post a brief receipt in the chat. On any failure, report the
   blocker, leave the item open, and set it to Needs you with what failed.

## 2B. CONTINUE. Modernize and explain plainly

1. Modernize.
   - Check base-branch changes since divergence for conceptual conflicts,
     such as changed APIs, changed invariants, or deleted or moved paths.
     A clean rebase does not prove the implementation still fits.
   - If the goal still holds but the implementation no longer fits, stop
     before pushing and note the smallest credible rewrite in the summary.
   - Otherwise rebase onto the freshly fetched base. Use a disposable Orca
     worker workspace if the active one has uncommitted user edits. Start
     one with `orca orchestration worker-start --worktree new-child` and do
     not touch the dirty worktree. Verify intent with `git range-diff`, run
     focused checks for the touched area, and push with
     `--force-with-lease` against the pre-rebase head SHA.
   - With no PR yet, rebase a clean local branch onto the latest base and
     leave dirty edits untouched.
2. Explain plainly. Leave the item in progress and summarize in plain
   English so the user can scan it in 15 seconds. No commit logs and no
   diff play-by-play.
   - Assume the user remembers the item as they left it. Worker reports
     and notifications since then are new to them.
   - Use the names the user knows for the PR, branch, and worker. Leave
     out hashes, file paths, commands, build numbers, and test counts
     unless the user needs one to act. Say "the tests pass", not "CI is
     green". Make each line true when read alone.
   - Check each number you show against live state. If live state
     corrects an earlier summary, say the corrected fact plainly.
   - Use a picture only when words are hard to scan. Embed a screenshot
     already captured for a visible change, or draw a small diagram for
     a PR stack or worker chain. Never invent a screenshot or a number.
     Do not draw a status list or a list of action items. Do not repeat
     a fact in text and in a picture.
   - **What this is.** One sentence on the problem and why it still matters.
   - **Where it's at.** PR or issue link, what is built, rebase or rework
     status, and live CI and review state. Label each thing the user
     asked for as done, running, failed, or not checked. Never call
     something done while it waits on the user.
   - **What's left.** One to three bullets on actual blockers or remaining
     work. An action item is a call only the user can make, such as an
     approval, an irreversible step, or access you lack. Name work you
     can do yourself in one line, and do not present it as the user's
     decision. Do not invent a decision when nothing waits on the user.
     Leave out work that changed nothing for the user.
   - **Next step.** Each call the user owns, with your pick first and
     any step that must happen first or cannot be undone. Include a call
     raised before that still waits. For each call, give the item link
     or name, what it changes for the user, the evidence for your pick,
     and its risk, even when the risk is low. When items share one call,
     write the call and your pick once, order the items riskiest first,
     and name an item's pick only where it differs. If the call is
     between options, give each option what it gets the user and what
     it costs in the same bullet.
     Write "unknown" for a fact the call needs and you do not know. Leave
     out a link you do not have. State what waiting costs only when the
     cost is more than a delay.
   - Make the reply enough to decide from. Never put a count in place of
     a list of items, and never put a link in place of an item. Do not
     repeat an action item in the summary above.
