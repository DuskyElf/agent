---
name: poteto-help
description: Guides users through pstack setup, /poteto-mode, and picking the skill, playbook, or principle for a task.
disable-model-invocation: true
---

# Poteto help

Adapted from cursor/plugins pstack 0.15.51 for Orca and Pi in this repo. The bot-rules skill ([bot-rules](../bot-rules/SKILL.md)) is the model and review authority here. Host project rules govern forge and pull request practice. Skip Cursor-only steps with no equivalent here with one line.

For a help question, answer the question, hand them a prompt they can send, and link the file the answer came from.

A message that asks for work, such as "use pstack to fix this bug", is not a help question. Read [`poteto-mode`](../poteto-mode/SKILL.md), do the work under it, and mention once that each new task starts the mode fresh.

This file maps questions to the skills in this repo that hold the answers. Those files own the details. Read the file you route to before you quote it, and trust it when it disagrees with this map. Links here point to files in this repo, under `skills/`.

## How work runs here

Orca workers, models, and skipped Cursor steps follow [`poteto-mode`](../poteto-mode/SKILL.md) Workers and models. Use **unslop** for prose and the host project checks before a commit.

## Find out what they need

Infer the need from the message and the conversation. A named situation, such as "which skill reviews a PR?", goes straight to its section. If the need is still unclear, ask one multiple-choice question with these options, then answer only the section they pick:

- Get set up
- Start a task with `/poteto-mode`
- Pick a skill for a situation
- Fix a run that went wrong
- Make pstack my own

Check the state that changes the answer, and mention it only when it does:

- Mention `/setup-pstack` when the question is about model choices, panel size, or budget, and no budget is recorded in [`model-roles.md`](../poteto-mode/references/model-roles.md). Setup runs under the bot-rules invariants and records the choices there.
- Mention `/create-verification-skill` when the question is about proving a change works and the project has no verification skill.
- Mention `/create-formal-verification-skill` when the question is about a race, an invariant, or another case tests rarely hit and the project has no formal verification skill. When one exists and the code it covers changed after the commit it records as last in sync, mention `/maintain-formal-verification-skill` if the question touches that code.

## Get set up

1. These skills live in this repo under `skills/`. A checkout of this repo puts them in place. There is no plugin install step.
2. Set models up with [`/setup-pstack`](../setup-pstack/SKILL.md). It runs under the bot-rules invariants, which setup may never override. It asks for a budget, shows the roles, and writes the choices the owner changed to [`model-roles.md`](../poteto-mode/references/model-roles.md). Read bot-rules before you dispatch review work, and bot-rules wins on conflict.
3. Start a real task with `/poteto-mode`, a goal, and a check that can pass or fail.

Offer to word their first prompt with them, per [`references/prompting.md`](references/prompting.md).

If cost is the worry, name the token drivers, workers and review panels, and the cheaper option bot-rules allows at that hour. A shorter panel runs fewer workers, one for each seat. The `setup-pstack` budgets control this directly. `large` runs the full seats at up to `xhigh` effort, `medium` cuts panel seats first and keeps effort, and `small` cuts to a single panel runner plus the coordinator review. Save `/poteto-mode` for work that needs rigor. Check the peak-hour rule before you promise a saving.

## Start a task with `/poteto-mode`

`/poteto-mode` matches the task to a playbook, copies the playbook's steps into a work list on the item, and runs the other skills as the steps need them. A good prompt states the goal and how to tell it's done. Name skills only to override one choice. Read [`references/prompting.md`](references/prompting.md) before you help word one.

## Pick a skill

The default answer is `/poteto-mode`, which runs most of the others when its steps need them. Name a skill directly when the user wants more or less of something than the playbook gives. Read the skill before you recommend it, and give one example prompt.

| The user wants to | Skill |
|---|---|
| Do any non-trivial task with rigor | [`/poteto-mode`](../poteto-mode/SKILL.md) |
| Check that the agent understood their goal and the problem before it starts | [`/in-your-own-words`](../in-your-own-words/SKILL.md) |
| Get a prompt rewritten deeper, not bigger, before sending it: what a top professional would add, their raw material and methods, and an outside check. It returns the prompt and doesn't do the task | [`/sharpen`](../sharpen/SKILL.md) |
| Learn the expert words for what they're building, including words borrowed from neighboring fields, with every cited source checked, and get their description rewritten with them | [`/reframe`](../reframe/SKILL.md) |
| Know how code works now, or where new code should live | [`/how`](../how/SKILL.md) |
| Know why code is shaped this way, or where a number came from | [`/why`](../why/SKILL.md) |
| Understand a change or subsystem, explained plainly | [`/teach`](../teach/SKILL.md) |
| Catch up on what changed in this chat since their last message, in plain words and small visuals, with every item waiting on them listed and decidable from the reply alone | [`/ketchup`](../ketchup/SKILL.md) |
| Catch up in the same way as `/ketchup`, with a short subtitled video of slides instead of the written summary | [`/ketchup-video`](../ketchup-video/SKILL.md) |
| Know what a small diff could break outside itself | [`/blast-radius`](../blast-radius/SKILL.md) |
| Settle types and module shape before code that crosses a function boundary | [`/architect`](../architect/SKILL.md) |
| Get several attempts at one brief, merged into the best one | [`/arena`](../arena/SKILL.md) |
| Fan out many parallel workers over slices, coverage, a race, or a gauntlet, and get one consolidated report back | [`/swarm`](../swarm/SKILL.md) |
| Have different models review a diff and try to break it | [`/interrogate`](../interrogate/SKILL.md) |
| Have a fresh reviewer kill narration and workaround comments in a diff, fix what it accepts, and offer code encodings for kept constraints | [`/no-comments`](../no-comments/SKILL.md) |
| Reconstruct recent working context across recent chats, live state, and the shared record before resuming work | [`/recall`](../recall/SKILL.md) |
| Keep a reviewable decision trail for a long or unattended run, one row per decision with evidence | [`/show-me-your-work`](../show-me-your-work/SKILL.md) |
| Turn working conventions and preferences into a personal `-mode` skill agents follow | [`/automate-me`](../automate-me/SKILL.md) |
| Fix a bug test-first when a cheap local test exists | [`/tdd`](../tdd/SKILL.md) |
| Apply TypeScript rules to `.ts` or `.tsx` work | [`/typescript-best-practices`](../typescript-best-practices/SKILL.md) |
| Clean AI tells out of prose | [`/unslop`](../unslop/SKILL.md) |
| Write docs, an RFC, a README, a PR description, or a commit message to a standard | [`/technical-writing`](../technical-writing/SKILL.md) |
| Hear the last reply again in plain words | [`/bro`](../bro/SKILL.md) |
| Give agents a scripted way to drive the app and prove behavior | [`/create-verification-skill`](../create-verification-skill/SKILL.md) |
| Build a page, dashboard, or buttons that wake an Orca bot over a webhook, with the sender key held on a local server and the page exposed on Tailscale | [`/make-bot-ui`](../make-bot-ui/SKILL.md) |
| Bring a verification skill and its feature map back in line with the app | [`/maintain-verification-skill`](../maintain-verification-skill/SKILL.md) |
| Formally verify a race, invariant, or other property that tests rarely reach | [`/create-formal-verification-skill`](../create-formal-verification-skill/SKILL.md) |
| Bring a formal verification back in line after the code it covers changed, and learn whether a failure is drift or a bug | [`/maintain-formal-verification-skill`](../maintain-formal-verification-skill/SKILL.md) |
| Show a TLA+ model or a Lean 4 proof as Mermaid charts, with the shortest path to each rule break or unproven gap | [`/statechart`](../statechart/SKILL.md) |
| Vet a performance number before reporting or acting on it | [`/benchmark-checklist`](../benchmark-checklist/SKILL.md) |
| Run a large or cross-cutting change, or one to review after stepping away | [`/figure-it-out`](../figure-it-out/SKILL.md) |
| Keep a decision log during a run, and review it afterward | [`/show-me-your-work`](../show-me-your-work/SKILL.md) for the log format and review. [`/figure-it-out`](../figure-it-out/SKILL.md) Phase D is the run-design step that weaves the trail through a designed run. |
| Turn what a finished task taught into skill edits | [`/reflect`](../reflect/SKILL.md) |
| Stop agents from repeating the same mistakes in this repo | [`/correct`](../correct/SKILL.md) |
| Audit agent-facing prose, replace enforceable rules with code and checks, and prune the rest by blinded ablation | [`/no-prose`](../no-prose/SKILL.md) |
| Choose the model for each role, set the budget, or make panels cheaper | [`/setup-pstack`](../setup-pstack/SKILL.md) |
| Find their way around pstack | `/poteto-help` |

If a skill directory next to this one is missing from the table, read its frontmatter and route by its description. The `principle-*` directories are covered under principles below.

Close calls:

- `/how` explains what the code does. `/why` explains the reasons. `/teach` runs one or both and explains the result plainly.
- `/arena` gives every worker the same brief and grafts the strongest parts of the losers into the winner. `/swarm` splits one job into slices or race arms, drains the workers, and returns one report under the race rule declared up front. It does not graft.
- `/recall` rebuilds working context across recent chats on a topic before work starts. `/ketchup` covers what changed in this chat since the user's last message, and `/ketchup-video` is its video form. Resuming one specific chat or branch is the Session pickup playbook.
- `/no-comments` sends a fresh worker into code comments in a diff. `/unslop` cleans AI tells out of prose.
- `/automate-me` mines history and asks the owner to build a personal `-mode` skill. `/reflect` turns the lessons of one finished task into edits to existing skills.
- `/show-me-your-work` owns the decision log format. A run that keeps a trail routes its log there instead of inventing one.
- `/interrogate` reviews the diff. `/blast-radius` looks for breakage outside the diff and proves the one fact that makes the change safe.
- `/figure-it-out` designs one rigorous run. The Autonomous run playbook drives one task to a finish condition.
- `/correct` starts from recurring agent mistakes and encodes fixes. `/no-prose` audits existing docs, rules, and skills top-down and deletes prose that fails blinded ablation.

Not in this repo:

- The slop-strip step and the control skills ship in a different Cursor plugin and are not available here.
- There is no loop command or Custom Mode here. Those are Cursor features, skipped as above.

## Playbooks and principles

Playbooks are step lists inside `/poteto-mode`, not skills, so they have no slash command. Inside `/poteto-mode`, describing the task picks one, and these phrases name one directly:

- "babysit this pr" or "check on pr 123" runs Babysit. It drives the PR to merge-ready and stops there. It doesn't merge unless the user asks to merge, land, or ship.
- "land the stack" runs Shipping.
- "take over this branch" runs Session pickup.
- "pause safely" runs Pause safely.
- "full autopilot on this queue" runs Autopilot-full. "autopilot, don't merge" runs Autopilot-stack.
- "run the eval playbook" runs Eval.

The Playbooks section of [`poteto-mode`](../poteto-mode/SKILL.md) lists every playbook.

For work that spans phases or stacked PRs, asking `/poteto-mode` for a plan runs the [Multi-phase plan playbook](../poteto-mode/playbooks/multi-phase-plan.md), which writes the plan and doesn't implement it. For a design question, the Prototype playbook or `/architect` settles it in code first.

Principles are one-rule skills that `/poteto-mode` reads and cites in its replies. Users steer with the names instead, as in "apply prove it works. show me the real output." Typing `/principle-<name>` still loads one on demand.

## Fix a run that went wrong

| Symptom | Fix |
|---|---|
| The mode stopped applying after a few turns | It attached to one task. Start each new task with `/poteto-mode` named. |
| A question got treated as the next step of the last task | Say "new task", or say the turn doesn't need the mode. |
| A model choice had no effect | Models come from bot-rules and the choices `setup-pstack` recorded in [`model-roles.md`](../poteto-mode/references/model-roles.md). Check the dispatch followed bot-rules, including the reviewer rule and the peak-hour rule, and that it read the recorded choices after bot-rules. |
| Runs cost more than expected | See the cost paragraph under Get set up. |
| A skill didn't load on its own | Skills load when the user types them or when `/poteto-mode` runs them, and it doesn't run every skill. |
| Parallel workers overwrote each other | Give each worker its own Orca worktree. |
| An overnight run moved but finished nothing | Keep a done check that can pass or fail on the work list. Check back on a cadence the coordinator sets. |
| The reply claims success from a green build | Ask for the real command, flow, stored value, or profile. That's the prove-it-works principle. |

For a run that drifts, [`references/prompting.md`](references/prompting.md) has one-line steers. [`references/recipes.md`](references/recipes.md) has the recipes worth copying.

## Make pstack my own

- [`/reflect`](../reflect/SKILL.md) after a session turns its lessons into skill edits the user approves.
- `/poteto-mode write a skill for <workflow>` runs the authoring playbook. The eval playbook tests a skill change blind.
- Fix a misbehaving skill in its own commit, separate from the feature work where it went wrong.

## Reply

Lead with the answer. Give at most one example prompt in a code block, adapted from [`references/recipes.md`](references/recipes.md) when one fits, then the link to that file. Keep it short unless the user asked for the whole map.
