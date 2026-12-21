# Vendoring

- Source repo and path: `stablyai/orca`,
  `src/cli/skills/guides/orca-cli/references/browser.md` (the embedded
  browser guide this wrapper replaced) and the vendored Ardia skill in
  `../ardia/` (`ardia-browser/plugins` pin `44744a75b2f731d538fa57928e5321248b15933e`,
  Command Line plugin 0.11.0).
- Pinned commit: `d51a40f122d42eef735982fd924813adab483894` (Orca guide);
  Ardia pin as above.
- Upstream version: Orca 1.4.214 (repo `package.json` at the pin); Ardia
  CLI 0.11.0.
- Vendored: 2026-12-21.
- Local changes: rewritten as a thin wrapper over the vendored Ardia
  skill with `disable-model-invocation: true`. Ardia unavailable is a
  strict failure; there is no embedded-browser fallback. House deltas:
  background tabs by default, visible only on owner ask, close what we
  opened, no `ardia computer`/`call`/`config`/themes/hooks/daily-reports
  unless the owner names them, and the nix binary fact (pinned prebuilt
  CLI 0.11.0 and app 0.2.52 in `nix/package.nix`, no local compile).
- License: MIT License (Orca guide) and Apache License, Version 2.0
  (Ardia skill). Required notice lines: Orca — "MIT License / Copyright
  (c) 2026 Lovecast Inc. / The above copyright notice and this permission
  notice shall be included in all copies or substantial portions of the
  Software." Ardia — retain the copyright notice and this permission
  notice in copies; "Licensed under the Apache License, Version 2.0 (the
  "License"); you may not use this file except in compliance with the
  License. You may obtain a copy of the License at
  http://www.apache.org/licenses/LICENSE-2.0".

## Updating

Never autonomous. Diff the old pin to the new pin inside the copied paths,
bring the owner that diff, copy only what the owner agrees to take,
reapply the local changes above, and bump the pin here.
