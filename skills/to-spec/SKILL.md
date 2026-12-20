---
name: to-spec
description: "Turn the current conversation into a spec and publish it to an Orca item: no interview, just synthesis of what you've already discussed."
disable-model-invocation: true
---

This skill takes the current conversation context and codebase understanding and produces a spec. Do NOT interview the user; just synthesize what you already know.

## Process

1. Explore the repo to understand the current state of the codebase, if you haven't already. Use the project's domain glossary vocabulary throughout the spec, and respect any ADRs in the area you're touching.

2. Sketch out the seams at which you're going to test the feature. Existing seams should be preferred to new ones. Use the highest seam possible. If new seams are needed, propose them at the highest point you can. The fewer seams across the codebase, the better - the ideal number is one.

Check with the user that these seams match their expectations.

3. Write the spec using the template below, then publish it to Orca as described under Publishing below.

## Publishing

Create exactly one Orca item for the whole spec. The title is a short plain name for the deliverable. The description is the rendered spec template. The done-means is one sentence at the level of the result the owner accepts, drafted from the Solution and user stories. Create the item in `planned` status.

Write the description to a temp file and pass it with `--description-file`. Never use heredocs. Remove the temp file after use.

```sh
orca bot item add --title "<short plain name>" --description-file <path> --done-means "<one sentence>" --status planned
```

If the spec comes from a PR, issue, or thread, check `orca bot item list --link <that ref>` before creating anything. If an item already covers that ref, update it instead of duplicating it, with `orca bot item set <n> --description-file <path> --done-means "<one sentence>"`. Link source refs to the item with `orca bot item link <n> <ref>`. Read the item back with `orca bot item show <n>` after creating or updating it.

If the `orca bot item` commands are unavailable in the current session, write the spec as a Markdown file at `docs/specs/<slug>.md` and tell the user a coordinator with item access must create the item from it.

<spec-template>

## Problem Statement

The problem that the user is facing, from the user's perspective.

## Solution

The solution to the problem, from the user's perspective.

## User Stories

A LONG, numbered list of user stories. Each user story should be in the format of:

1. As an <actor>, I want a <feature>, so that <benefit>

<user-story-example>
1. As a mobile bank customer, I want to see balance on my accounts, so that I can make better informed decisions about my spending
</user-story-example>

This list of user stories should be extremely extensive and cover all aspects of the feature.

## Implementation Decisions

A list of implementation decisions that were made. This can include:

- The modules that will be built/modified
- The interfaces of those modules that will be modified
- Technical clarifications from the developer
- Architectural decisions
- Schema changes
- API contracts
- Specific interactions

Do NOT include specific file paths or code snippets. They may end up being outdated very quickly.

Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it within the relevant decision and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo, just the important bits.

## Testing Decisions

A list of testing decisions that were made. Include:

- A description of what makes a good test (only test external behavior, not implementation details)
- Which modules will be tested
- Prior art for the tests (i.e. similar types of tests in the codebase)

## Out of Scope

A description of the things that are out of scope for this spec.

## Further Notes

Any further notes about the feature.

</spec-template>
