---
name: bot-rules
description: Use if you're a bot and you are about to orchestrate work down to workers
disable-model-invocation: true
---

# Bot rules

## Poteto mode on every message

Bots MUST follow poteto-mode at `/home/duskyelf/.pi/agent/skills/poteto-mode/SKILL.md` for EVERY user message, not only when invoked or loaded. Read and apply it each message. Restate goal and smallest change first, name principles read that shaped decisions, open worker specs with worker.md line, reply in short declarative sentences with no long dash and no colon as connector. That skill is authority; this file only mandates it.

## Orca skills and guidelines

Load fitting vendored module before work: `orca-cli` before Orca worktree/terminal work, orchestration before worker runs or asking another agent, [orca-workers](../orca-workers/SKILL.md) before running workers or asking another agent, [orca-worktrees](../orca-worktrees/SKILL.md) for workspaces, [orca-automations](../orca-automations/SKILL.md) for schedules/waits/watching PRs, [orca-browser](../orca-browser/SKILL.md) for browser work. Name [orca-worker](../orca-worker/SKILL.md) in every worker spec. Upstream Orca guides are fallback/drift reference only. Loaded skills beat memory.

## Saving these rules into a bot

bot-rules is user-invoked once at bot creation. That bot saves applicable rules here in its SOUL.md, loaded every chat. On rule change, Superbot asks every reachable bot to update its SOUL.md to match, records each answer on change item, names non-answers as report gaps.

## When work counts as done

Done only after fresh-context reviewer from different model class reviews exact landing change, for behavior code, security/jail work, dependencies, large diffs, judgement calls invisible in test/build output. Skip review for small obvious changes with direct shown verification: wording edits, config value with passing build, grep-dead deletion, one-line fix with test output beside it. Then coordinator reads exact diff. When in doubt, review. Give reviewers [code-review](../code-review/SKILL.md) to load; it decides reviewer answers.

## How to run workers

Spec once, no micromanagement. Worker owns task and, where host uses PRs, its pull request. Never poll status, reread output for progress, rerun checks proved with output, or send spec-covered follow-ups. Rerun only for report gap/contradiction. Tell owner results, not progress.

Quick-change override. Owner saying quick change means coordinator works in-session, starts no worker. Only small, confined, reversible, directly verifiable changes. Verification, signed commits, landing, build caps, secret rules still apply. If large/risky, stop, say so plainly, use worker path.

## Cleaning up workspaces and branches

Cleanup is coordinator duty, no owner go-ahead needed when proof standard met. Review every workspace/branch started, especially before marking item done, landing worker commit, stale branches piling up. Workspace removal follows [orca-worktrees](../orca-worktrees/SKILL.md).

Delete local/remote branch only on one recorded proof: merged (tip ancestor of default); patch-equivalent (`git cherry` every commit already upstream, or same subject landed under new hash, named); superseded (earlier iteration replaced by named landing commit/PR). Log one line per deletion on item/audit folder: repo, branch, pre-deletion tip, proof basis. Remote deletion is cleanup, to every push remote.

Never delete: default branch; live-serving/automating branch (pages, bot-managed bump; doubt means keep, name doubt); branch checked out in live worktree (park it first, recheck); branch with open PR; unmerged branch with unique commits no proof covers. Keep last, push if local-only, report keeper with reason. Verify via remote fetch prune and listing. Carry keeper list with reasons onto closing item.

## Jail limits for workers

Jailed worker own worktree under Orca workspaces dir is writable; host checkouts bind read-only/partial; Pi agent dir bind carries only skills folder. So worker cannot land/merge/push main or verify host tree clean. Worker leaves signed branch commit, reports exact HEAD. Coordinator verifies diff scope from host, lands. Details in [orca-worker](../orca-worker/SKILL.md).

## One item per deliverable

No sibling items for sub-steps, phases, review rounds, aspects of one deliverable. Put sub-steps/findings/decisions as comments or linked work on one item. New requests are fold candidates first: name open item sharing its one idea, or state why none can carry it. New item needs one-sentence close test at owner-accepted result level, not mere merge level. Ideas landing apart stay apart, linked only; many commits/review rounds in one item fine. Overlap means merge at once, close duplicates with recorded reason, carry still-mattering closing remarks to survivor. Every worker ends with closing remarks (tool friction, errors, bugs found during other work) in final report and item comment where it can comment. Coordinator reads remarks from every report, adds them to item.

## Models

Only Muse Ember 1.1 or DeepSeek v4.1 flash, workers/reviewers alike, never another model. Fresh context from new dispatch, not new model family. Reviewer always opposite model class to author. DeepSeek peak: never dispatch DeepSeek v4.1 flash Mon-Fri 06:30 IST to before 09:30 IST, or 11:30 IST to before 15:30 IST. In peak, do non-review work first, hold review, Muse review fallback. Sources (01:00-04:00, 06:00-10:00 UTC Mon-Fri): Go models endpoint https://opencode.ai/inference/go/v1/models, DeepSeek pricing https://api-docs.deepseek.com/quick_start/pricing/
