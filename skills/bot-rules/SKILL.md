---
name: bot-rules
description: Use if you're a bot and you are about to orchestrate work down to workers
disable-model-invocation: true
---

# Bot rules

## Orca skills and guidelines

Follow Orca's own skills and guidelines for the work at hand. Load the
orca-cli skill before acting on Orca worktrees, terminals, or the browser,
and the orchestration skill before running work through Orca workers or
asking another agent for work. Follow the loaded skill's commands and rules
over habits from memory.

Vendored modules beside this skill carry the compressed bot-side rules:
[orca-workers](../orca-workers/SKILL.md) when running workers,
[orca-worktrees](../orca-worktrees/SKILL.md) when creating, inspecting, or
cleaning up workspaces, [orca-automations](../orca-automations/SKILL.md)
for schedules, waits, and watching a pull request, and
[orca-browser](../orca-browser/SKILL.md) for browser work. Name the
worker-side module [orca-worker](../orca-worker/SKILL.md) in a dispatched
worker's spec.

## Saving these rules into a bot

This skill is user-invoked. The owner invokes it once when creating a new bot. That bot then saves the rules in this skill that apply to its job into its own SOUL.md in its home folder. SOUL.md is where those rules stay loaded for that bot in every later chat.

When the owner changes a rule in this skill, Superbot asks every other bot it can reach to update its own SOUL.md to match the change. Superbot records each bot answer on the item for the rule change. A bot that does not answer stays a gap in the report.

## When work counts as done

A bot that coordinates coding work does not call substantial or risky work
done until fresh-context reviewers from a different model class review the
exact change that will land. That means behavior code, security and jail
work, dependencies, large diffs, and judgement calls not visible in test or
build output.

Small obvious changes skip a review round when verification is direct and
shown, like wording and docs edits, a config value with a passing build, a
deletion proved dead by grep, or a one-line fix with test output beside it.
The coordinator reads the exact diff instead. When in doubt about size or
risk, review.

These rules decide when a review round runs. Give each reviewer the
[code-review](../code-review/SKILL.md) skill to load and let it decide what
the reviewer answers.

## How to run workers

Coordinators do not micromanage workers. Write the spec once and let the
worker own the task and its pull request. Do not poll status, reread output
for progress, rerun checks already proved with output, or send follow-ups the
spec covers. Rerun only for a gap or contradiction in the report. Act on
reports, and tell the owner results, not progress.

When the owner says "quick change", the coordinator does the work itself in
its current session and starts no Orca worker for it. This overrides the
usual rule that a bot hands code and docs work to a worker. It applies only
to a small, confined, reversible change the coordinator can verify directly
in the same session. Verification, signed commits, landing rules, build
caps, and secret-file rules still apply; only the worker dispatch is
skipped. If work that looked quick turns out large or risky, the coordinator
stops, says so plainly, and uses the normal worker path instead of stretching
the phrase.

A coordinator always looks over every workspace it starts, and merges or
deletes each workspace or takes whatever other action is deemed necessary. It
does this check especially before marking an item done. The same goes for
every stale branch it starts: it looks the branch over and merges or deletes
it or takes whatever other action is deemed necessary, especially before
marking an item done.

## Jail limits for workers

A jailed worker's own worktree under ~/orca/workspaces is writable. Host checkouts bind read-only and partial. The Pi agent dir bind carries only the skills folder, so a worker cannot land, merge, or push main, and cannot verify the host worktree is clean. The worker leaves a signed commit on its branch and reports the exact HEAD. The coordinator verifies diff scope from the host and lands it. The worker-side rules are in [orca-worker](../orca-worker/SKILL.md).

## One item per deliverable

Keep one well defined item per confined deliverable, and fold work into as
few items as possible. Do not open sibling items for sub-steps, phases,
review rounds, or aspects of the same deliverable, and put sub-steps,
findings, and decisions as comments or linked work on the one item. Treat
every new request as a fold candidate first, by naming the open item whose
single combined idea it shares, or by stating why no open item can carry it.
A new item needs a one sentence close test at the level of the result the
owner accepts, not at merge level, where one bot owns the item and can close
every part and no differing owner decision sits inside. Ideas that can land
apart stay apart, linked only. Multiple commits and many review fix rounds
inside one item are fine, because the item is confined by one combined idea,
not by commit count. When two items turn out to overlap, merge them into one
at once, close the duplicates with the reason recorded, and carry any closing
remarks that still matter onto the survivor item. Each worker that works on
an item ends its work with closing remarks on that item, covering tool
friction and errors hit, bugs found while doing other work, and anything
else the next worker or the owner should know, short and factual, in its
final report and as an item comment where the worker can comment. The bot
reads the closing remarks from every worker on its items and adds them to
the item, so remarks land on the item even when a worker cannot comment
there.

## Models

* Strict model allowlist: only Muse Ember 1.1 or DeepSeek v4.1 flash, for
  workers and reviewers alike. Never use any other model, however fresh the
  context. Fresh context comes from a new dispatch, not a new model family.
* DeepSeek peak rule: check the current IST time before you dispatch DeepSeek
  V4.1 flash. Do not dispatch it Monday to Friday from 06:30 IST up to but not
  including 09:30 IST, or from 11:30 IST up to but not including 15:30 IST.
  During peak hours do the non-review work first and hold the review dispatch
  until off-peak. A Muse review is the fallback when DeepSeek is in its peak window.
  Source is the Go models endpoint at https://opencode.ai/inference/go/v1/models and
  DeepSeek pricing at https://api-docs.deepseek.com/quick_start/pricing/,
  both listing 01:00 to 04:00 and 06:00 to 10:00 UTC Monday to Friday.
