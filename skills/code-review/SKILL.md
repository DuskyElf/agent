---
name: code-review
description: >-
  Use before calling a coding task done, or when asked to review changes
  since a fixed point.
---

# Code review

Run as many feedback loops as possible before calling coding work done.
Fresh context review agents beat self-review, because the coding agent
already assumes its own assumptions. A fresh reviewer sees what one agent
could not think of.

Two axes, kept separate on purpose:

- Standards: does the code conform to this repo's documented coding
  standards?
- Spec: does the code faithfully implement the originating issue or spec?

Run both axes as parallel sub-agents with fresh context windows, so neither
pollutes the other. Then aggregate. Never merge or rerank across axes.

## 1. Pin the fixed point

Whatever the user said is the fixed point: a commit SHA, branch name, tag,
`main`, `HEAD~5`, and so on. If they did not specify one, ask for it.

The diff is `git diff --merge-base <fixed-point>` plus untracked files
(`git ls-files --others --exclude-standard`). List commits with
`git log <fixed-point>..HEAD --oneline`.

Confirm the fixed point resolves first (`git rev-parse <fixed-point>`) and
that the diff is non-empty. A bad ref or empty diff fails here, not inside
two parallel sub-agents.

## 2. Identify the spec source

Look in this order:

1. Issue references in commit messages (`#123`, `Closes #45`, GitLab `!67`),
   fetched via the workflow in the tracker doc.
2. A path the user passed as an argument.
3. A spec file under `docs/`, `specs/`, or `.scratch/` matching the branch
   name or feature.
4. Nothing found means ask the user where the spec is. If they say there is
   not one, skip the Spec sub-agent and report "no spec available" in the
   final report.

## 3. Identify the standards sources

Search the repo for every file documenting how code should be written.
`CODING_STANDARDS.md` and `CONTRIBUTING.md`, when present, must be on the
list.

On top of the repo's documents, the Standards axis always carries the smell
baseline below: Fowler smells (_Refactoring_, ch.3) that apply even where a
repo documents nothing. Two rules bind it:

- The repo overrides. A documented repo standard always wins. Where it
  endorses something the baseline would flag, suppress the smell.
- Always a judgement call. Each smell is a labelled heuristic ("possible
  Feature Envy"), never a hard violation. Skip anything tooling already
  enforces.

Also check the big picture: does the change miss something that must change
alongside it?

Match each smell against the diff. Format is what it is, then how to fix it:

- Mysterious Name: a name that does not reveal what it does or holds. Rename
  it. If no honest name comes, the design is murky.
- Duplicated Code: the same logic shape in more than one hunk or file. Extract
  the shared shape and call it from both.
- Feature Envy: a method reaching into another object's data more than its
  own. Move the method onto the data it envies.
- Data Clumps: the same fields or params travelling together. Bundle them
  into one type and pass that.
- Primitive Obsession: a primitive or string standing in for a domain
  concept. Give the concept its own small type.
- Repeated Switches: the same switch or if-cascade on the same type recurring.
  Replace with polymorphism, or one map both sites share.
- Shotgun Surgery: one logical change forcing scattered edits across many
  files. Gather what changes together into one module.
- Divergent Change: one file or module edited for several unrelated reasons.
  Split so each module changes for one reason.
- Speculative Generality: abstraction, parameters, or hooks for needs the
  spec does not have. Delete it and inline back until a real need shows.
- Message Chains: long `a.b().c().d()` navigation the caller should not depend
  on. Hide the walk behind one method on the first object.
- Middle Man: a class or function that mostly delegates onward. Cut it and
  call the real target direct.
- Refused Bequest: a subclass ignoring or overriding most of what it inherits.
  Drop the inheritance and use composition.

## 4. Spawn both sub-agents in parallel

Issue both calls together, in the foreground, and aggregate what they return.
Start every sub-agent with a fresh context window. Tell each sub-agent that
it is a subagent and must not spawn further subagents.

Standards sub-agent prompt includes:

- Both diff commands and the commit list.
- The standards-source files from step 3, plus the smell baseline from step 3
  pasted in full. The sub-agent has no other access to it.
- This brief: "Report, per file/hunk where relevant, (a) every place the diff
  violates a documented standard: cite the standard (file + the rule); and
  (b) any baseline smell you spot: name it and quote the hunk. Distinguish
  hard violations from judgement calls: documented-standard breaches can be
  hard, but baseline smells are always judgement calls, and a documented repo
  standard overrides the baseline. Skip anything tooling enforces. Under 400
  words."

Spec sub-agent prompt includes:

- Both diff commands and the commit list.
- The path or fetched contents of the spec.
- This brief: "Report: (a) requirements the spec asked for that are missing
  or partial; (b) behaviour in the diff that was not asked for (scope creep);
  (c) requirements that look implemented but where the implementation looks
  wrong. Quote the spec line for each finding. Under 400 words."

## 5. Aggregate

Present the two reports under `## Standards` and `## Spec`, verbatim or
lightly cleaned. Do not merge or rerank findings. The separation is the
point: code can follow every standard and implement the wrong thing
(Standards pass, Spec fail), or do exactly what was asked and break project
conventions (Spec pass, Standards fail). Reporting separately stops one axis
masking the other.

End with one line: total findings per axis, and the worst issue within each
axis, if any. Do not pick a single winner across axes.
