# Skills

This folder holds 83 skills. 59 came from pstack, 12 from Matt Pocock's
skills repo, 5 are local, 6 are vendored Orca/Ardia modules, and 1
(baseline-ui) is vendored from ibelick/skills with its pin in its own
folder README.
Poteto-mode is the main mode here.
Everything poteto carries has model invocation off, so it loads only when
you invoke it or a worker spec points at the file.

## Poteto

Pstack lives in [cursor/plugins](https://github.com/cursor/plugins) at
pstack/skills. We vendored version 0.15.51 from commit
[aa9d1df](https://github.com/cursor/plugins/commit/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb)
in local commit bdb7f1c, then landed the remaining eleven names in
later reviewed copies at the same pin. [pstack-upstream.md](pstack-upstream.md)
lists the 59 names and the fixes from those copies.

We rewrote poteto-mode and poteto-help for Orca and Pi. Workers are Orca
workers started by a bot coordinator. Model choice and review rules live
in bot-rules, a local skill. Cursor-only steps get one skipped line.

## Matt Pocock

Matt's repo is [mattpocock/skills](https://github.com/mattpocock/skills).
We vendored from commit
[6634aff](https://github.com/mattpocock/skills/commit/6634aff3416b6cd9cc6ac825ab68349096ff35eb),
confirmed as main HEAD at the time in df15c43. Twenty-five skills came
over that pin across three local commits. Twelve stay.

What's left is codebase-design, domain-modeling, grill-me,
grill-with-docs, grilling, handoff, improve-codebase-architecture,
research, setup-matt-pocock-skills, to-questionnaire, to-spec, and
wait-what. They stay verbatim, with one edit. To-spec publishes to
one Orca item instead of an external tracker. Grilling alone gained a
frontmatter flag. It is user-invoked now, for fuzzy calls that need your
brain. Interrogate is the autonomous twin. It attacks a diff with
workers and proves each finding.

The other thirteen were deleted. Improve-codebase-architecture and
setup-matt-pocock-skills were deleted with them and came back verbatim
at the same pin. Poteto now covers their jobs, ask-matt
dead-ended at the copy, and the owner killed pr, tdd, and wizard
outright. Their names sit in the removal commits.

## Local

Five skills were written here. Bot-rules is the model and review
authority, and a new bot copies its rules into its own SOUL.md when the
owner invokes it once. Superbot asks every other bot to update its soul
when a rule changes. Code-review stays off by default and bot-rules
hands it to reviewers. Git-commits, github-voice, and
typescript-best-practices stay model-invocable, along with
codebase-design, domain-modeling, and research. Six in total.

## Vendored Orca and Ardia

Six modules were vendored on 2026-12-21: ardia, orca-workers,
orca-worker, orca-worktrees, orca-automations, and orca-browser. The
five Orca modules come from [stablyai/orca](https://github.com/stablyai/orca)
at pinned commit
[d51a40f](https://github.com/stablyai/orca/commit/d51a40f122d42eef735982fd924813adab483894)
(MIT License). The ardia module comes from
[ardia-browser/plugins](https://github.com/ardia-browser/plugins) at
pinned commit
[44744a7](https://github.com/ardia-browser/plugins/commit/44744a75b2f731d538fa57928e5321248b15933e)
(Apache License, Version 2.0). Each module's own README carries its
pin, vendored date, local changes, and license notice.

## Updating

An update is never autonomous. Diff old pin to new pin inside the
copied paths, bring the owner that diff, and talk through what upstream
pushed. Copy only what the owner agrees to take, reapply the changes
above, and update the pins here: the pstack and Matt Pocock pins
above, and the Orca and Ardia pins in the six vendored modules' READMEs
(four pins in all).
