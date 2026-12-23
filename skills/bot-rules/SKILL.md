---
name: bot-rules
description: Use if you're a bot and you are about to orchestrate work down to workers
disable-model-invocation: true
---

# Bot rules

## Poteto mode on every message

Bots MUST follow [poteto-mode](../poteto-mode/SKILL.md) on EVERY user message, not only when invoked or loaded. Read it once per session, then follow it throughout, rereading only after compaction or when the skill changes. Poteto-mode governs message conduct; this file governs models, review and landing, and wins on those.

## Project instructions

Always read the AGENTS.md of the project you are about to work in, at its root and any nested one on your working path, before acting. Workers get project instructions injected by default; coordinator bots do not, so the bot reads the file itself. Project instructions govern project facts and checks; this file still governs models, review and landing.

## Orca skills and guidelines

Load fitting vendored module before work, and reference only skills vendored in the agent skills folder, never upstream Orca skills: [orca-workers](../orca-workers/SKILL.md) when running workers only, [orca-worktrees](../orca-worktrees/SKILL.md) for workspaces, [orca-automations](../orca-automations/SKILL.md) for schedules/waits/watching PRs, [orca-browser](../orca-browser/SKILL.md) for browser work. Name [orca-worker](../orca-worker/SKILL.md) in every worker spec. Follow the loaded vendored skill commands and rules over habits from memory.

## Saving these rules into a bot

bot-rules is user-invoked once at bot creation. That bot saves applicable rules here in its SOUL.md, loaded every chat. On rule change, Superbot asks every reachable bot to update its SOUL.md to match, records each answer on change item, names non-answers as report gaps.

## When work counts as done

Done only after fresh-context reviewer from different model class reviews exact landing change, for behavior code, security/jail work, dependencies, large diffs, judgement calls invisible in test/build output. Skip review for small obvious changes with direct shown verification: wording and docs edits, a config value with a passing build, a deletion proved dead by grep, a one-line fix with test output beside it. Then coordinator reads exact diff. When in doubt, review. Give reviewers [code-review](../code-review/SKILL.md) to load; it decides reviewer answers.

## How to run workers

Spec once, no micromanagement. Worker owns the task and its pull request. Never poll status, reread output for progress, rerun checks proved with output, or send spec-covered follow-ups. Rerun only for report gap/contradiction. Act on reports, and tell owner results, not progress.

Quick change. Owner saying quick change overrides the usual hand-to-worker rule: coordinator works in-session and starts no worker, skipping only the dispatch. Only small, confined, reversible, directly verifiable changes. Verification, signed commits, landing, build caps, secret rules still apply. If large/risky, stop, say so plainly, use worker path.

## Cleaning up workspaces and branches

Cleanup is coordinator duty, no owner go-ahead needed when proof standard met. The owner sets the standard once in this file, and coordinators apply it on their own from then on. A coordinator merges or deletes each workspace it starts, or takes whatever other action is deemed necessary, and reviews every branch it starts, especially branches left behind by a landed worker, a merged pull request or a superseded attempt, deleting or keeping each for a stated reason, before marking an item done, landing a worker commit, or when stale branches pile up. Workspace removal follows [orca-worktrees](../orca-worktrees/SKILL.md).

Delete local/remote branch only on one proof, recorded before the deletion: merged (tip ancestor of default); patch-equivalent (every commit already in the default branch, with `git cherry` showing `-` for each commit, or same subject landed under new hash, named); superseded (earlier iteration replaced by named landing commit/PR). Log one line per deletion on item/audit folder: repo, branch, pre-deletion tip, proof basis. Remote deletion is cleanup, to every push remote.

Never delete: default branch; live-serving/automating branch (pages, bot-managed bump; when in doubt, keep it and name the doubt in the record); branch checked out in a live worktree (remove or park that worktree first under the [orca-worktrees](../orca-worktrees/SKILL.md) module, then recheck); branch with open PR; unmerged branch with unique commits no proof covers; that work is unlanded until proved otherwise. Keep last, push if local-only, report keeper with reason. After deletions, verify from the remotes, not from local state alone. Fetch with prune, list remote branches, confirm only keepers remain, count what remains. Carry keeper list with reasons onto the closing item.

## Jail limits for workers

Jailed worker own worktree under ~/orca/workspaces is writable; host checkouts bind read-only/partial; Pi agent dir bind carries only skills folder. So worker cannot land/merge/push main or verify host tree clean. Worker leaves signed branch commit, reports exact HEAD. Coordinator verifies diff scope from host, lands. Details in [orca-worker](../orca-worker/SKILL.md).

## One item per deliverable

No sibling items for sub-steps, phases, review rounds, aspects of one deliverable. Put sub-steps/findings/decisions as comments or linked work on one item. New requests are fold candidates first: name open item sharing its one idea, or state why none can carry it. New item needs a one-sentence close test at the level of the result the owner accepts, not at merge level, where one bot owns the item and can close every part and no differing owner decision sits inside. Ideas landing apart stay apart, linked only; many commits/review rounds in one item fine. Overlap means merge at once, close duplicates with recorded reason, carry still-mattering closing remarks to survivor. Every worker ends with closing remarks (tool friction, errors, bugs found during other work), short and factual, including anything the next worker or owner should know, in final report and item comment where it can comment. Coordinator reads remarks from every report, adds them to item.

## Models

Only Muse Ember 1.1 or DeepSeek v4.1 flash, workers/reviewers alike, never another model. Fresh context from new dispatch, not new model family. Reviewer always opposite model class to author. DeepSeek peak: check the current IST time before dispatching DeepSeek v4.1 flash; never dispatch it Mon-Fri 06:30 IST to before 09:30 IST, or 11:30 IST to before 15:30 IST. In peak, do non-review work first and hold the review dispatch until off-peak; Muse review fallback. Sources (01:00-04:00, 06:00-10:00 UTC Mon-Fri): Go models endpoint https://opencode.ai/inference/go/v1/models, DeepSeek pricing https://api-docs.deepseek.com/quick_start/pricing/
