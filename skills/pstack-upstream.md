# pstack upstream record

Source repo: https://github.com/cursor/plugins , path pstack/skills, plugin version 0.15.51 (pstack/plugin.json).
Copied on 2026-12-20.

A future update is a deliberate re-copy from a named upstream version. Re-run the poteto-help and poteto-mode adaptations after any re-copy. Do not edit vendored skills in place without recording the change here.

## Selected skills

Copied whole, including references, playbooks, scripts, and assets inside each folder:

architect, arena, benchmark-checklist, blast-radius, bro, correct, create-formal-verification-skill, create-verification-skill, figure-it-out, how, in-your-own-words, interrogate, maintain-formal-verification-skill, maintain-verification-skill, no-prose, poteto-help, poteto-mode, principle-attack-the-premise, principle-boundary-discipline, principle-build-the-lever, principle-encode-lessons-in-structure, principle-exhaust-the-design-space, principle-experience-first, principle-explain-the-number, principle-fix-root-causes, principle-foundational-thinking, principle-guard-the-context-window, principle-laziness-protocol, principle-make-operations-idempotent, principle-migrate-callers-then-delete-legacy-apis, principle-minimize-reader-load, principle-model-the-domain, principle-never-block-on-the-human, principle-outcome-oriented-execution, principle-prove-it-works, principle-redesign-from-first-principles, principle-separate-before-serializing-shared-state, principle-sequence-verifiable-units, principle-subtract-before-you-add, principle-test-behavior-not-implementation, principle-type-system-discipline, reflect, reframe, sharpen, statechart, why, unslop, technical-writing

Total: 48 skills.

## Not copied

From pstack: setup-pstack, swarm, automate-me, make-bot-ui, ketchup, ketchup-video, recall, tdd, teach, typescript-best-practices, no-comments, show-me-your-work. The local tdd, teach, and typescript-best-practices skills in this repo predate this copy and stay as they are.

pstack agents were not added as registered agent types. poteto-mode/worker.md shipped inside the poteto-mode folder upstream and was copied with it.

## Adaptations on top of the copy

poteto-help and poteto-mode were rewritten for Orca and Pi as the task required. The bot-rules skill in this repo is the model authority. Cursor-only steps are skipped with one line. The bot review triage reference was renamed from its upstream Bugbot name and generalized to bot review comments.

Small fixes in other selected skills, each listed in the commit report: arena model and todolist lines, how worker spawn line, interrogate reviewer line, verification skill paths in create-verification-skill and maintain-verification-skill, reflect destination paths, figure-it-out todolist and decision log lines, and the optional transcript scan in poteto-mode/scripts/worktree-audit.sh.
