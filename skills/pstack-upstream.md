# pstack upstream record

Source repo: https://github.com/cursor/plugins , path pstack/skills, plugin version 0.15.51 (pstack/plugin.json).
Copied on 2026-12-20.

A future update is a deliberate re-copy from a named upstream version. Re-run the poteto-help and poteto-mode adaptations after any re-copy. Do not edit vendored skills in place without recording the change here.

## Selected skills

Copied whole, including references, playbooks, scripts, and assets inside each folder:

architect, arena, automate-me, benchmark-checklist, blast-radius, bro, correct, create-formal-verification-skill, create-verification-skill, figure-it-out, how, in-your-own-words, interrogate, maintain-formal-verification-skill, ketchup, ketchup-video, make-bot-ui, maintain-verification-skill, no-comments, no-prose, poteto-help, poteto-mode, principle-attack-the-premise, principle-boundary-discipline, principle-build-the-lever, principle-encode-lessons-in-structure, principle-exhaust-the-design-space, principle-experience-first, principle-explain-the-number, principle-fix-root-causes, principle-foundational-thinking, principle-guard-the-context-window, principle-laziness-protocol, principle-make-operations-idempotent, principle-migrate-callers-then-delete-legacy-apis, principle-minimize-reader-load, principle-model-the-domain, principle-never-block-on-the-human, principle-outcome-oriented-execution, principle-prove-it-works, principle-redesign-from-first-principles, principle-separate-before-serializing-shared-state, principle-sequence-verifiable-units, principle-subtract-before-you-add, principle-test-behavior-not-implementation, principle-type-system-discipline, recall, reflect, reframe, setup-pstack, sharpen, show-me-your-work, statechart, swarm, why, unslop, technical-writing

Total: 57 skills.

make-bot-ui and setup-pstack joined last, in the pack completion copy. All 60 upstream pstack skill names existed in this repo when the set was completed. The local tdd, teach, and typescript-best-practices filled the other three names then. The owner deleted tdd and teach later on 2026-12-20, so 58 upstream names are present now. The local typescript-best-practices still fills its name.

## Not copied

From pstack: the pstack versions of tdd, teach, and typescript-best-practices. The local versions predated this copy. Tdd and teach were deleted at owner direction on 2026-12-20. The local typescript-best-practices stays as it was.

pstack agents were not added as registered agent types. poteto-mode/worker.md shipped inside the poteto-mode folder upstream and was copied with it. The comment-sicko agent upstream was copied into skills/no-comments/references/comment-sicko.md at the second copy, with a provenance line, and no-comments rewrites its spawn as a fresh Orca worker brief pointing at that file.

## Adaptations on top of the copy

poteto-help and poteto-mode were rewritten for Orca and Pi as the task required. The bot-rules skill in this repo is the model authority. Cursor-only steps are skipped with one line. The bot review triage reference was renamed from its upstream Bugbot name and generalized to bot review comments.

The seven skills added in the second copy (automate-me, ketchup, ketchup-video, no-comments, recall, show-me-your-work, swarm) were adapted per the commit report: Task spawns and model picks became Orca workers and bot-rules pointers, transcript paths became the host-named path for this workspace, AskQuestion became a plain text or item question, and automate-me now points at the Authoring a skill playbook plus writing-for-agents. Ketchup visuals use the orca-chat-visuals skill when the session offers it, Mermaid written in the reply, and screenshots or generated files attached to the reply. Ketchup-video render steps stayed generic.

Small fixes in other selected skills, each listed in the commit report: arena model and todolist lines, how worker spawn line, interrogate reviewer line, verification skill paths in create-verification-skill and maintain-verification-skill, reflect destination paths, figure-it-out todolist and decision log lines, and the optional transcript scan in poteto-mode/scripts/worktree-audit.sh.

make-bot-ui and setup-pstack were adapted per the pack completion commit report. make-bot-ui builds a page whose local server POSTs to an Orca automation with a webhook trigger, with the sender key held only on that server. setup-pstack chooses a model class, seat count, and effort per role inside the bot-rules allowlist and writes changed choices to poteto-mode/references/model-roles.md. Neither keeps upstream host-specific model, slug, or webhook machinery.

- Commit 1f96a06 routing-fix edits removed stale pstack routing text. Arena generation seats sit under the setup-pstack budget. Long work routes to the show-me-your-work decision-log pointer. Recall trigger wording now names a catch-up on a named topic. The swarm model-pointer merge points model choice at bot-rules and the Workers and models section of poteto-mode. The make-bot-ui webhook.call event names the event a webhook URL call starts. This fix round splits the setup-pstack budget between arena and interrogate, drops the dead poteto-help budget condition, and names swarm in the hillclimb fan-out.
