---
name: to-tickets
description: Break a plan, spec, or the current conversation into a set of tracer-bullet tickets, each declaring its blocking edges, published as comments on an Orca item.
disable-model-invocation: true
---

# To Tickets

Break a plan, spec, or conversation into a set of **tickets**: tracer-bullet vertical slices, each declaring the tickets that **block** it.

## Process

### 1. Gather context

Work from whatever is already in the conversation context. If the user passes a reference (a spec path, an Orca item number, or a URL) as an argument, fetch it and read its full body and comments. If the reference is an Orca item number, read it with `orca bot item show <n>`.

### 2. Explore the codebase (optional)

If you have not already explored the codebase, do so to understand the current state of the code. Ticket titles and descriptions should use the project's domain glossary vocabulary, and respect ADRs in the area you're touching.

Look for opportunities to prefactor the code to make the implementation easier. "Make the change easy, then make the easy change."

### 3. Draft vertical slices

Break the work into **tracer bullet** tickets.

<vertical-slice-rules>

- Each slice cuts a narrow but COMPLETE path through every layer (schema, API, UI, tests): vertical, NOT a horizontal slice of one layer
- A completed slice is demoable or verifiable on its own
- Each slice is sized to fit in a single fresh context window
- Any prefactoring should be done first

</vertical-slice-rules>

Give each ticket its **blocking edges**: the other tickets that must complete before it can start. A ticket with no blockers can start immediately.

**Wide refactors are the exception to vertical slicing.** A **wide refactor** is one mechanical change (rename a column, retype a shared symbol) whose **blast radius** fans across the whole codebase, so a single edit breaks thousands of call sites at once and no vertical slice can land green. Don't force it into a tracer bullet; sequence it as **expand–contract**. First expand: add the new form beside the old so nothing breaks. Then migrate the call sites over in batches sized by blast radius (per package, per directory), each batch its own ticket blocked by the expand, keeping CI green batch to batch because the old form still exists. Finally contract: delete the old form once no caller remains, in a ticket blocked by every migrate batch. When even the batches can't stay green alone, keep the sequence but let them share an integration branch that all block a final integrate-and-verify ticket; green is promised only there.

### 4. Quiz the user

Present the proposed breakdown as a numbered list. For each ticket, show:

- **Title**: short descriptive name
- **Blocked by**: which other tickets (if any) must complete first
- **What it delivers**: the end-to-end behaviour this ticket makes work

Ask the user:

- Does the granularity feel right? (too coarse / too fine)
- Are the blocking edges correct: does each ticket only depend on tickets that genuinely gate it?
- Should any tickets be merged or split further?

Iterate until the user approves the breakdown.

### 5. Publish the tickets as comments on an Orca item

Publish each approved ticket as one comment on the parent Orca item. Do NOT create one Orca item per ticket. The owner rule is one item per deliverable, with no sibling items for sub-steps.

The parent item is the item carrying the spec, passed as an argument or the item created by to-spec. If no parent item exists, create one parent item for the whole breakdown first, with the breakdown summary as its description and a one sentence done-means, in `planned` status. Write long text to a temp file and pass the `-file` flag. Never use heredocs. Remove temp files after use.

```sh
orca bot item add --title "<short plain name>" --description-file <path> --done-means "<one sentence>" --status planned
```

Publish the ticket comments in dependency order, blockers first. Number the tickets from `01` in that order. For each ticket, write the comment text to a temp file and post it with `orca bot item comment <n> --text-file <path>`. Use the comment form below. Read the parent item back with `orca bot item show <n>` after posting.

Orca items have no native blocking links, so the text edges in the comments are the record.

Work the **frontier**: a ticket can start when every ticket in its Blocked by list has a completion comment on the parent item. For a purely linear chain that means top to bottom. Completion is recorded as a further comment on the parent item by whoever lands the ticket, never by editing the original ticket comment.

Do NOT close or modify the parent item beyond adding ticket comments.

If the `orca bot item` commands are unavailable in the current session, write one Markdown file per ticket under `docs/specs/<slug>/tickets/` and tell the user a coordinator with item access must create the parent item and post the tickets as comments from those files.

<ticket-comment-template>

Ticket <NN>: <title>

**What to build:** the end-to-end behaviour this ticket makes work, from the user's perspective, not a layer-by-layer implementation list.

**Acceptance criteria:**

- [ ] Acceptance criterion 1
- [ ] Acceptance criterion 2

**Blocked by:** the numbers and titles of the tickets that gate this one, or "None (can start immediately)".

</ticket-comment-template>

In ticket comments, avoid specific file paths or code snippets: they go stale fast. Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo, just the important bits.
