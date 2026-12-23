# Vendored skills carry pin provenance, gated by check

This setup vendors skills instead of using them in place for two
reasons. Poteto mode had to work with our DIY Orca setup, where a bot
coordinator starts Orca workers and bot-rules owns model and review
rules, so pstack was copied here and rewritten for that shape. And
Orca's default skills are bloated with poor descriptions, the text an
agent reads to decide whether a skill fires, so the six Orca and Ardia
modules were vendored compressed and pinned instead of taken whole.

Every vendored skill and module names the exact upstream commit it was
copied from, but not every one carries that pin in its own README. The
59 pstack skills and the 12 Matt Pocock skills carry their pins together
in `skills/README.md` (82 skills in all, the rest being 5 local skills
and the 6 modules below), while each of the six vendored Orca/Ardia
modules carries its pin in its own folder README. An update is never
autonomous: diff the
old pin to the new one inside the copied paths, take the diff to the
owner, copy only what the owner agrees to take, reapply the local edits,
and move the pins. The six vendored Orca/Ardia modules landed this way,
each behind its own pin and license notice (187fd45), and the pins in
`skills/README.md` were corrected to count them (a99dd26).

The `vendored skills` stage of `npm run check` (`scripts/check-skills.mjs`)
gates the three invariants nothing else watched: the invocation flag
matches the actor, bot-side off and the worker side invocable, every
module README names its pinned commit, and relative links resolve
(e695e19). The flag is read from the first YAML frontmatter block alone,
because a flag line anywhere in the body satisfied the old whole-file
test and let a bot-side module lose its frontmatter flag and still pass
(8c70c01).

## Consequences

- A vendored copy with no pin, a wrong flag, or a dead relative link
  fails the check gate, loudly, at commit time.
- Four pins move together when an update is agreed: the pstack and Matt
  Pocock pins in `skills/README.md`, and the Orca and Ardia pins in the
  six module READMEs.
- Bot-facing rules reference only skills vendored in the agent skills
  folder, never upstream Orca skills. The compressed rewrites exist to
  replace the bloated upstream guides, so a rule that sends a bot to an
  upstream skill defeats the vendoring.
