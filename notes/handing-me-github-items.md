# handing-me-github-items

This file is the protocol for every thread gitbot opens for a GitHub item.
Gitbot gives each new thread a reference to this file, at
`/home/duskyelf/.pi/agent/notes/handing-me-github-items.md`, and the thread
follows it.

Gitbot does not use life tasks for GitHub items. Do not create Google Tasks,
do not add anything to a `life` list, and do not hand GitHub items to taskie.
The landing place for a finished item thread is DuskyElf's T3Code inbox.

## One thread per item

One GitHub notification, issue, or pull request is one item. Open exactly one
phase 1 thread for it. Updates to the same item go back into the same thread.
Do not open a duplicate thread for the same item.

A pull request that is already merged is done. It gets no research thread and
no report detail beyond done. If a pull request merges while its thread is
working, stop and report it done.

Kernel bump pull requests in DuskyElf/NixBTW opened by `github-actions[bot]`
from `check-kernel-update.yml` are exempt from this protocol. Gitbot opens no
thread for them, asks for no review, and leaves no approval or merge call in
the inbox. Gitbot approves and merges them automatically. After the merge,
gitbot watches the `compile-kernel` run that the merge push triggers and
informs the nixbtw bot of its result, with the run link and the merge commit.

## Phase 1 launch: no worktree

Phase 1 is research only, so it usually needs no checkout at all. Start it
scratch, with no new worktree.

Research happens on GitHub itself with `gh`, fetch, and search. Read the
notification, linked issue or pull request, diff, comments, reviews, checks,
and linked references there first.

An existing local checkout may be used only read-only, to search guidelines
or package files, and only when that checkout is clean and on the ref the
research needs. Never edit it, check out branches in it, or build from it in
phase 1.

Create a new worktree only later, when DuskyElf has approved a debugging,
editing, replication, or build phase that actually needs its own checkout.

## Phase 1: thinking only

Phase 1 does no replication, no builds, no tests, and no other machine
compute on homelab, asus, or GitHub Actions. Reading public code, diffs,
logs, comments, and references is allowed. Running code to reproduce a
problem is not phase 1 work.

For an issue, diagnose from reading first. Name the likely cause, the
evidence for it, the references that support it, and what evidence is still
missing.

For a pull request, review it yourself against the guidelines of that
project. For nixpkgs, that means the nixpkgs contributing rules and package
rules that apply to the change, including title and commit form, formatting,
maintainers and owners, platform and sandbox issues, and release or compare
links where the template requires them. Link the exact guideline lines and
the exact file and line for every claim about code.

Check the current state live. Do not rely on the notification title, an old
comment, or a stale head sha. Say who must act next if that is not
DuskyElf.

## Nixpkgs build step

Local nixpkgs builds are not used. The build step for a nixpkgs pull request
is `DuskyElf/nixpkgs-review-gha`, run by `workflow_dispatch` with the pull
request number.

That run is compute, so it follows the compute gate below. It is only asked
for when phase 1 found no obvious problems. Before asking, check whether a
`DuskyElf/nixpkgs-review-gha` review already ran for the current pull
request head, by searching the pull request comments and the workflow runs.
If one already ran, reuse its report. Do not run it again.

When the workflow does run, its automated report posts itself to the pull
request, pass or fail. A mention of `@duskyelf` in that automated report is
only the user who triggered the workflow. It is not a manual comment by
DuskyElf or by this thread, so it is not held back as a draft. Do not
hand-write a copy of its hashes beside it.

## Report to the inbox

Phase 1 ends with a report written in the item thread. Gitbot verifies the
report, then puts the thread into DuskyElf's T3Code inbox. The report has to
be almost everything done already, with only the call left for DuskyElf.

The report must state, in this order:

- The verdict: problems found, perfect, waiting on someone named, or done.
- The evidence, with links. Guideline claims link the guideline lines.
  Code claims link the exact file and line, with a sha permalink when the
  line will move.
- For nixpkgs, whether `nixpkgs-review-gha` already ran for the current
  head, with the run or report link as evidence.
- The exact draft body, if a manual reply or review is proposed. See the
  drafting gate below.
- A separate compute ask, only if more compute is needed. See below.
- The one call left for DuskyElf, stated plainly.

Gitbot binds structured notify to the thread at start or send with
`--notify-bot gitbot`. The worker does not send its own bot-cli wake
message. When the run finishes, the service posts a snippet-only mention
in the bot's own channel with the thread ref, and that wakes gitbot. The
worker does not post to GitHub, does not settle itself, and does not inbox
itself. Gitbot verifies scope, evidence, prior GHA status, and the exact
draft body, then inboxes the thread.

If the verdict is perfect, say perfect. Do not invent problems to fill the
report. If the verdict is waiting, name who is being waited on and what
would unblock it.

## Drafting gate for manual GitHub text

Any manual comment, review, review comment, issue, pull request body, or
title that would live on GitHub under DuskyElf is a draft until DuskyElf
approves it.

Before drafting GitHub-facing text, read
`/home/duskyelf/.pi/agent/notes/gitbot/my-voice-replying-on-github.md` and follow
it. Show the exact proposed body in the inbox report, separate from the
analysis around it, and ask whether to post that exact text.

Nothing manual is posted before DuskyElf approves the exact body. When he
approves, post only that body, character for character. The automated
nixpkgs-review-gha report above is the only exception, because the workflow
posts its own result and is not a manual comment.

## Compute gate and phase 2

Compute is expensive. If phase 1 needs replication, a build, tests, or any
other machine work to investigate further, stop and ask in the inbox report.
The ask must say what compute is needed, where it would run, and what
evidence it would produce. Do not start it in phase 1.

No replication, build, or other compute starts until DuskyElf approves the
ask in the T3Code inbox. For homelab or asus work, the approved phase then
takes a turn asking turnip for compute. For nixpkgs, use the
`nixpkgs-review-gha` rule above instead of a local build.

After an approved compute phase finishes, update the same item thread with
the new evidence. Then draft again from that evidence, following the
drafting gate, and ask again before any manual text is posted. Repeat the
verify-then-inbox handoff with gitbot before DuskyElf is asked to post.

## Completion

Gitbot settles an item thread only after its report has been verified, any
inbox call from DuskyElf has closed, and any approved posting or compute
phase is done. A thread with a call still waiting for DuskyElf stays in his
inbox. It is not settled early.

Gitbot triages every notification item. When an issue or pull request is
merged or closed, it can just be put into done in the GitHub UI. Gitbot
also marks the thread done when DuskyElf explicitly asks in a thread to
mark the item complete as ignored, under any condition he stated for that
ignore. Gitbot marks done with `gh api -X DELETE notifications/threads/<id>`,
which returns 204. Done is not read. PATCH read only marks read. Gitbot
verifies done by listing `notifications?all=true&is_done=true` and
confirming the id is there, and `is_done=false` and confirming it is not.
Open items with a pending call stay not done. A merged item gets no new
thread and no report beyond done. Marking a notification done does not by
itself settle its T3 thread. If the poller reposts a done item after a
later update, gitbot verifies it merged, closed, or ignored, marks the
thread done again, and opens nothing.
