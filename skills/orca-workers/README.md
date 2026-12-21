# Vendoring

- Source repo and path: `stablyai/orca`, `skills/orchestration/SKILL.md`
  (discovery stub) and the version-matched guide it loads,
  `src/cli/skills/guides/orchestration.md` with
  `src/cli/skills/guides/orchestration/references/`.
- Pinned commit: `d51a40f122d42eef735982fd924813adab483894`
- Upstream version: Orca 1.4.214 (repo `package.json` at the pin).
- Vendored: 2026-12-21.
- Local changes: compressed into a bot-side module with
  `disable-model-invocation: true`; house law added (model allowlist and
  opposite-class reviewer, DeepSeek peak windows, quick-change override,
  jail limits, fresh workers by default, closing remarks on the item,
  spec-once and no polling). Commands and flags verified against the
  pinned guide; no command invented.
- License: MIT License. Required notice lines: "MIT License / Copyright
  (c) 2026 Lovecast Inc. / The above copyright notice and this permission
  notice shall be included in all copies or substantial portions of the
  Software."

## Updating

Never autonomous. Diff the old pin to the new pin inside the copied paths,
bring the owner that diff, copy only what the owner agrees to take,
reapply the local changes above, and bump the pin here.
