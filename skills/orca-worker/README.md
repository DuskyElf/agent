# Vendoring

- Source repo and path: `stablyai/orca`, `skills/orchestration/SKILL.md`
  (discovery stub) and the version-matched guide it loads,
  `src/cli/skills/guides/orchestration.md` (worker obligations).
- Pinned commit: `d51a40f122d42eef735982fd924813adab483894`
- Upstream version: Orca 1.4.214 (repo `package.json` at the pin).
- Vendored: 2026-12-21.
- Local changes: worker-side module written from the pinned guide's
  worker obligations plus house law (read the contract file the spec
  names first, report contents exact HEAD/changed files/check
  evidence/closing remarks, never retry a failed send under a new ID,
  never mark own failure complete, jail limits, secrets metadata-only,
  capped builds with a load check, artifact cleanup). Model-invocable on
  purpose: no `disable-model-invocation` flag, so a dispatched worker
  finds it from the preamble alone.
- License: MIT License. Required notice lines: "MIT License / Copyright
  (c) 2026 Lovecast Inc. / The above copyright notice and this permission
  notice shall be included in all copies or substantial portions of the
  Software."

## Updating

Never autonomous. Diff the old pin to the new pin inside the copied paths,
bring the owner that diff, copy only what the owner agrees to take,
reapply the local changes above, and bump the pin here.
