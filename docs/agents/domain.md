# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root. This repo is single-context, so
  there is one glossary for the whole agent setup, subsystems included.
- **`docs/adr/`**: read ADRs that touch the area you're about to work
  in. Jail, packaging, and check decisions all live there, at the root,
  because they bind the subsystems together.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

Single-context repo:

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-named-jail-permissions-in-config.md
│   ├── 0002-nix-profiles-are-the-binary-source.md
│   ├── 0003-agent-whole.md
│   ├── 0004-vendored-skills-pin-provenance.md
│   ├── 0005-orca-managed-files-exempt-from-check.md
│   ├── 0006-shared-clean-profile-ardia-for-jailed-workers.md
│   ├── 0007-ssh-agent-sign-logging-fails-closed.md
│   └── 0008-protected-git-metadata-with-workspace-rw.md
├── docs/agents/
│   ├── domain.md
│   └── issue-tracker.md
└── extensions/, custom-tooling/, nix/, skills/
```

There is no `GLOSSARY-MAP.md` and no per-context glossary. The folders
under the root are subsystems of one live agent config, not bounded
contexts with separate models. Terms that cross them, such as the
**guest PATH**, are defined once in the root glossary.

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0003 (the agent whole), but worth reopening because…_
