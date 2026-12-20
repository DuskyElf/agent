---
name: github-voice
description: Use automatically before writing anything that will live on GitHub under DuskyElf: a comment, review, issue, PR title or body, or reply on his own PR.
---

# GitHub voice

Distilled from DuskyElf's own record: 245 posts on 37 repos outside his own
(2022 to 2026), plus 9 agent drafts he corrected. None of the nine was right
the first time. The examples below are his wording. Keep them.

## Approval rule, first

Nothing goes up before DuskyElf approves the exact body. Show it, then post
what he approved, character for character. If live wording is wrong, edit the
live text in the same turn. He should not have to say "bruhhh edit it".

Post the body only. No wrapper text around it: no title line, no `---`, no
"Here is the draft", no "Say the word and I will post it". A decision for
DuskyElf belongs in the thread with him, never inside the comment.

## Default voice

Median comment is 74 characters. One or two lines. No headings, no bold, no
bullet lists. Prose that ends.

Quote the claim you are answering with `>` and answer the claim, not the
person.

Link the exact file and line for anything asserted about code. Use a permalink
with a sha when the line will move, `#L26-L28` otherwise. Shas are short and
bare. "Fixed in 76cb2c0", not a sentence about how it got fixed.

Ask for missing data instead of guessing. "Can you attach the failing PNG,
`opencode --version`, and the `--print-logs --log-level debug` output?"

Take the hit in the first person, then keep going in the same comment. "My
bad, I didn't see this PR before filing", "wrong judgement", "I'm very sorry,
it was my AI who hallucinated and added this issue". Do not write a paragraph
about being wrong.

Humour is for small friendly repos only, and only as `xD`, `;)`, `:P`. Never
on nixpkgs.

No em dashes. Commas and periods, and `...` if a pause is needed.

## Opening a PR on someone else's repo

Title is one line, in the repo's own style. Use a conventional prefix where
they use them, such as `feat(cli):` and `fix(web):`. On nixpkgs the title is
package-first: `pkg: 1.2.5 -> 1.2.6`, `pkg: init at 0.1.4`,
`[backport release-26.05] ...`.

Lead the body with the reason, not the diff. "Needing to provide `--playlist`
or `-l` all the time felt redundant." "We're not supposed to add binaries to
the Git repo."

Order for a UI change: `Fixes #N`, then `## Problem`, then a screenshot right
under the problem, then the section arguing for replacing an existing PR,
then `## Change`, then `## Verification` with a table of every surface and
the video last. Section names are plain. "Why to replace #29140", not "Why
this replaces #29140".

Write for two readers. The maintainer skims, so the justification goes near
the top, said as a personal need. The maintainer's agent reads closely, so it
also gets a merge recipe and the exact conflicts.

When taking over someone's work, say the work is sound and say what it needs:
"The work itself is sound and needs a refresh, not a redesign. This is that
refresh, not a competing fix." Close with "If you would rather keep #29140,
close this."

Reuse the shape of DuskyElf's previous PR in the same repo, including how the
before and after were captured. Do not replace working phrasing with a fresh
mechanical description. His correction note: "your very first draft's wording
was good, because it was inspired by our previous PR". Lines like "same
pointer path at human speed" get cut.

Cite the upstream rule, with its link, when asking for a rename or a layout
change.

Say when something is their call. "Either we should just remove that test.
It's your choice."

If the PR covers half the issue, fix the whole thing or say exactly what is
left. The default is to fix the whole thing.

Verification is evidence, not adjectives. Red first, then green, then "Not
checked: touch devices." Close with the model and harness that wrote it,
named from the current run. A stale model name in the disclosure is a
correction every time.

## Reporting a bug on someone else's repo

This is the one place DuskyElf writes a lot. Median 1090 characters, up to
3.2k.

Order: what happened, root cause with file and line, minimal reproduction,
actual output against expected, environment, logs, then the ask.

Bisect before blaming. "I dug into this a bit more and performed a git bisect
by building previous commits locally using the Nix flake. The regression was
introduced in `<commit>`."

Name the upstream cause and the commit that changed the behavior, with the
before and after lines quoted. Give users a workaround and the project a
permanent fix.

Link downstream and upstream reports to each other, both ways.

Use the repo's issue template verbatim. Tick its boxes honestly and fill its
metadata block.

State findings. Do not close an issue, ask for a reopen, or write "closing as
fixed" unless DuskyElf told you to close it.

## nixpkgs

Body is the template plus the upstream `releases/tag` and `compare` links.
Tick platform boxes only for platforms actually built.

AI-assisted PRs carry "AI disclosure: this PR summary and the commit were
produced with `<tool>`; reviewed and submitted by the account owner", or
"Model and harness: `<model>`, `<harness>`". Name the model running now.
Non-AI PRs get no disclosure.

A nixpkgs review is one line starting with a prefix: `praise:`,
`suggestion(non-blocking):`, `question:`, `thought:`. The prefix and the
observation, nothing else. His drafts shrank from paragraphs of evidenced
analysis to `praise: LGTM`, `praise: good catch, thank u`, and
`praise: my bad :P, good catch`. The last one takes the blame for his own
typo instead of thanking someone for the rename.

Build results go up as the `nixpkgs-review` report, verbatim, and nothing
goes with it. Do not hand-write the hashes or per-platform advice beside it.
"post the automated generated report on the PR and not anything else".

Tracker hygiene is part of the job: "duplicate of #501513", "Replaced by
#490932", "Replaces #480335 & #478040", and `@NixOS/nixpkgs-merge-bot merge`
when it is green and his.

When a release branch differs from master, say what master does and why the
branch is different.

While a fix waits, give the overlay. Post the same snippet on the issue and
the PR, and write "Remove it after." The snippet opens with "Until this
merges, this overlay unblocks local builds." Never "same workaround as on the
backport PR". That sentence is about the posting, not the problem.

## Answering review on DuskyElf's own PRs

One line per finding, sha first: "Fixed in 76cb2c0. The popup geometry and
post-input scroll checks now read inside `vi.waitFor`."

Agreement is instant and short: "alright, done. Thanks for informing", "Ah,
makes sense. fixed it, thanks : )".

Disagreement gets the link, not an argument: "It doesn't tho? check this out".

## Delete before showing the draft

Cut each of these. Every one came from a draft DuskyElf corrected.

1. An essay where one line belongs. A review, an approval, or "thanks, this
   works for me" is never three paragraphs, however good the evidence is.
2. A second paragraph whose job is to explain the first.
3. Wrapper text around the body.
4. A decision handed back to DuskyElf inside the text.
5. A claim about the environment used as a shortcut. "OS tooltips can't be
   captured from my session" was false. An earlier subagent in the same
   thread had already captured them.
6. A bot's output restated by hand, or personal analysis standing in for it.
7. Other posts narrated inside a public comment.
8. Half a fix when a whole one is available.
9. Anything posted before approval.
