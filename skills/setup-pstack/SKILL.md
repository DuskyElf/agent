---
name: setup-pstack
description: Configure which models pstack uses per role and at what budget. Use for /setup-pstack, "configure pstack models", "pstack budget", "cheaper panels", or changing the model choices or panel size.
disable-model-invocation: true
---

# Setup pstack

Adapted from cursor/plugins pstack 0.15.51 for Orca and Pi in this repo. This skill picks a model class and an effort per worker role, and records the choices the owner changed from the [bot-rules](../bot-rules/SKILL.md) defaults in [`poteto-mode`](../poteto-mode/references/model-roles.md). Read that file when it is present. Bot-rules wins on conflict.

## Hard invariants

Setup never overrides these. Restate them at the top of your reply before you ask for a budget. Stop if a choice would break one.

- Only Muse Ember 1.1 (`opencode-go/muse-ember-1.1`) and DeepSeek V4.1 flash (`opencode-go/deepseek-v4.1-flash`) may be dispatched, for workers and reviewers alike.
- A reviewer always comes from the opposite model class to the author of the work under review.
- DeepSeek dispatch follows the peak-hour rule in [bot-rules](../bot-rules/SKILL.md). Check the current IST time before any DeepSeek dispatch, and use the Muse fallback bot-rules names during the peak window.

If bot-rules has changed since this skill was written, follow bot-rules. This skill only records choices inside those limits.

## Detect

Read [bot-rules](../bot-rules/SKILL.md). Confirm which of the two allowlisted models the current session can dispatch through `worker-start`. Never write a model id outside the allowlist. If the session can dispatch neither model, say so in one line and write nothing.

Done when every model you are about to offer is one of the two ids above and you have named which of them this session can dispatch.

## Load current choices

Read `../poteto-mode/references/model-roles.md` when it is present. Treat its budget line and its role lines as the current choices. Otherwise start from the defaults in the table below.

On a rerun, keep each role line the owner set, and drop any line whose role is not in the table below. A dropped line names a retired role. Tell the owner which lines you dropped. Never resurrect slug migration rules from upstream. They decide nothing here.

Done when every kept line names a role in the table and a model inside the allowlist, and every retired line is listed for the owner.

## Budget

Ask for a budget in plain text. Offer these three options, and name the current budget when the loaded file records one. With no file, say that `large` matches the defaults below.

- `large`. Full panel seats. Each role runs at the effort in the table, up to `xhigh`.
- `medium`. Panel seats first. Arena runners run one seat per model class. Interrogate reviewers run one seat on the class opposite the author. Effort stays as the table gives it.
- `small`. Arena runners stay at two seats. Interrogate reviewers run one seat on the class opposite the author. The coordinator review replaces a separate cross-judge dispatch. Non-panel effort drops one step on the ladder in the table, and never below `low`.

Effort values are the Pi `worker-start` effort levels, `low`, `medium`, `high`, and `xhigh`. No role runs above `xhigh` at any budget.

## Role table

Defaults at `large`. The model column names a class inside the allowlist. The seat column counts workers in that role. The effort column is the `worker-start` effort for that role.

| Role | Model class | Seats at large | Effort at large |
|---|---|---|---|
| feature, refactoring workers | Muse Ember 1.1 | 1 | xhigh |
| bug-fix workers | Muse Ember 1.1 | 1 | xhigh |
| perf-issue workers | Muse Ember 1.1 | 1 | xhigh |
| hillclimb workers | Muse Ember 1.1 | 1 | xhigh |
| judgment and prose workers | Muse Ember 1.1 | 1 | xhigh |
| arena runners | Either allowlisted class, per brief. Repeat one class when the work is generation-bound. | The seat count the arena skill asks for, at least 2 | high |
| arena cross-judge pool | Opposite class to the author. DeepSeek V4.1 flash when the author is Muse, Muse Ember 1.1 when the author is DeepSeek. | 1 judge | xhigh |
| swarm workers | Muse Ember 1.1 unless a race arm names another allowlisted class | One per slice the swarm skill frames | high |
| interrogate reviewers | Opposite class to the author of the work under review | The seat count the interrogate skill asks for | high |

At `medium`, arena runners run one seat per model class. Interrogate reviewers run one seat on the class opposite the author. An arena seat count the routed skill asks for above two comes down to two. At `small`, arena runners stay at two seats. Interrogate reviewers run one seat on the class opposite the author. The arena cross-judge dispatch is replaced by the coordinator review, and non-panel effort drops one step. Swarm slices are the job partition, not panel seats. Small keeps one worker per required slice and drops effort one step.

## Confirm

Show every role with its model class, its seat count at the chosen budget, and its effort. Mark each line that differs from the table above. List each retired line you dropped. Ask in plain text whether to accept as-is or change specific roles. Offer only the two allowlisted models as choices.

The arena cross-judge pool is a class order, not a fixed model. The arena cross-judge is always the class opposite the author, whatever class the author ran on. There is no same-class fallback. When the opposite class is unavailable, skip the judge per arena.

Done when the owner has accepted the table or named the role changes to make, and every line in it passes the hard invariants above.

## Write the choices

Write `../poteto-mode/references/model-roles.md` in this repo. Overwrite the whole file on every run, so reruns stay idempotent.

Write a `# budget:` line with the chosen label. Write one line per role the owner changed from the bot-rules defaults in the table above. A role line names the role, its model class or class order, its seat count at the chosen budget when that differs from `large`, and its effort when that differs from the table. A role the owner left at its default gets no line. With no changed roles, the file holds only the budget line and a note that defaults apply.

Validate before you write. Every model id must be one of the two allowlisted ids. Every effort must be `xhigh` or below. Every reviewer line must name the opposite class to its author. If a choice fails a check, stop and ask again instead of writing it.

Done when the file on disk holds the budget line and exactly the changed role lines, and rerunning this skill against it yields the same file.

## Confirm to the owner

Tell the owner the choices were written to `skills/poteto-mode/references/model-roles.md` in this repo, that they apply to new dispatches in this repo, and that rerunning `/setup-pstack` updates them. Name the budget and each changed role.

## Offer a verification skill

Check whether the project has a way to drive the real app for proof, such as a verification skill or an existing harness. If it has none, offer once to generate one with [`/create-verification-skill`](../create-verification-skill/SKILL.md), so agents can drive the app the way a user does and prove changes work. On yes, run that skill. On no, move on without pushing.

## Offer a formal verification skill

Check whether the project has a formal verification skill, meaning a project skill that runs a model checker, a proof, or another verifier against the code. If it has none, offer once to generate one with [`/create-formal-verification-skill`](../create-formal-verification-skill/SKILL.md), so agents can prove a key property holds in every case in scope, not only the cases tests reach. On yes, run that skill. On no, move on without pushing.
