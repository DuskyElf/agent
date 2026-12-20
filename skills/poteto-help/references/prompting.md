# Word the prompt

A prompt states the intent and the check for done. The playbook supplies the steps.

## Put in

- The goal. Say what is wrong or what the user wants.
- The done check. It can pass or fail. "Make it better" and a duration are not checks.
- The proof to show. Ask for the real command output, a video of the flow, the stored value, or a before and after number.
- What the user already knows, such as a symptom, a repro step, a log, or a link.
- The real constraints, such as "repro first", "don't change any code yet", "zero behavior change", and "let me review before proceeding".

## Leave out

- The how. Say what to achieve, and leave the agent room to find a better way.
- A list of skills or steps. Name a skill only to override one choice.
- The user's theory of the cause, until the agent restates the problem.

## Load the context first

- For a noisy report, ask the agent to restate the underlying issue in its own words and in plain English before it does anything else.
- In a fresh chat, use `/recall` for earlier work on a topic across recent chats, or the Session pickup playbook for one specific prior chat or branch.
- Before a change to unfamiliar code, ask `/how` for the mechanics and `/why` for the reasons.
- Ask `/teach` to make the case for a choice, as in "convince me it fixes the cause and not the symptom".

## Design before the plan

- Compare prototypes before picking a design. Ask for prototypes of a few options, with screenshots or videos for UI, and pick from the evidence.
- Let prototypes answer the open questions. Review a settled prototype, not an abstract plan.
- For a shared package or API, ask for the README or a tutorial first, then work back to the code.
- Ask for the plan only after the design is settled. Each step of the plan ends in a check.

## Follow up short

- "do it", "continue", and "keep going until done" are whole prompts once the chat holds the task.
- Start with "new task" when the subject changes.

## Before stepping away

- Say "im going to bed" or "im stepping away".
- Write done as checks every iteration can run, and put that predicate on the work list. Skipped in Pi/Orca: /loop. The coordinator checks back on a cadence it sets.
- Ask for a fresh worktree off a named base.
- Pre-answer what the agent would stop for, such as "don't ask me before committing".
- Ask for a decision log file on the item.
- Give an exit: "if you're truly stuck after a few hours, stop and write up why".

## Steer in one line

- Restate the goal: "i said the goal is to repro. i did not ask for a fix yet."
- Name the principle: "apply prove it works. show me the real output, not the build log."
- Ask its reply to name the decision the rule changed.
