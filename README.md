# agent

Install once at the repo root with `npm ci`. That install is the only
npm install in this repo. Do not run `npm ci` in `custom-tooling/`. That
directory has no lockfile and no dependencies of its own. Its package
delegates to the root scripts.

## Check and test

Run `npm run check` to check every TypeScript tree. The check runs all
four tsc projects and ESLint on every invocation, in this order:
`custom-tooling/tsconfig.json`, `custom-tooling/test/tsconfig.json`,
`extensions/tsconfig.json`, `extensions/tsconfig.orca.json`, then ESLint
over `custom-tooling/`, `extensions/`, and `custom-tooling/bin/custom-tooling`.
Each stage prints its own result. The command exits nonzero if any stage
failed, and zero only if all five stages pass. `scripts/check.sh` holds
the stage list.

Run `npm test` at the root to run the custom-tooling suite first and the
root check second. Both stages always run, and the command exits nonzero
if either stage failed. The suite prints its pass count before the check
runs, so the suite result is visible even while the check is red.
Running `npm test` inside `custom-tooling/` delegates to the root test
script and does the same thing in the same order. An argument after
`--` goes to the suite. It names the suites to run and skips the main
body, as `custom-tooling/run-tests.sh` describes.

The check gate stays red until the jail-tools fixes tracked as item 24
land. At the time of writing, every failure sits in
`extensions/jail-tools/`. That tree has 12 tsc errors in the extensions
project and 21 ESLint errors. Every other tree passes both stages.

## The Orca carve-out

`extensions/tsconfig.orca.json` covers the three Orca-managed files by
explicit name, `orca-agent-status.ts`, `orca-prefill.ts`, and
`orca-titlebar-spinner.ts`. It sets `"strict": false`. That setting
turns off every strict flag, including `strictNullChecks` and
`noImplicitAny`, not only implicit any errors. The config also sets
`"noImplicitAny": false` on its own line to state that part plainly.

Turning strict back on, with `noImplicitAny` still off, reports 14
errors in those three files. The carve-out suppresses all 14.

- `extensions/orca-agent-status.ts(488,119)` TS18047, `postQueue.latestPost` is possibly null.
- `extensions/orca-agent-status.ts(985,28)` TS18048, `lifecycleState.runGeneration` is possibly undefined.
- `extensions/orca-agent-status.ts(1002,5)` TS18048, `lifecycleState.runGeneration` is possibly undefined.
- `extensions/orca-titlebar-spinner.ts(160,5)` TS2322, type Timeout is not assignable to type null.
- `extensions/orca-titlebar-spinner.ts(161,16)` TS18047, `markerTimer` is possibly null.
- `extensions/orca-titlebar-spinner.ts(161,50)` TS18047, `markerTimer` is possibly null.
- `extensions/orca-titlebar-spinner.ts(206,5)` TS2322, type Timeout is not assignable to type null.
- `extensions/orca-titlebar-spinner.ts(214,15)` TS2339, property `isIdle` does not exist on type never.
- `extensions/orca-titlebar-spinner.ts(223,5)` TS2322, type Timeout is not assignable to type null.
- `extensions/orca-titlebar-spinner.ts(224,16)` TS18047, `pendingAgentEndCheck` is possibly null.
- `extensions/orca-titlebar-spinner.ts(224,59)` TS18047, `pendingAgentEndCheck` is possibly null.
- `extensions/orca-titlebar-spinner.ts(257,5)` TS2322, type Timeout is not assignable to type null.
- `extensions/orca-titlebar-spinner.ts(258,16)` TS18047, `pendingAgentEndCheck` is possibly null.
- `extensions/orca-titlebar-spinner.ts(258,59)` TS18047, `pendingAgentEndCheck` is possibly null.

## Orca may overwrite two files

Orca may overwrite `extensions/orca-agent-status.ts` and
`extensions/orca-titlebar-spinner.ts`. Both files now carry a string
annotation on `CONFIGURED_HOOK_PATH`, written as
`const CONFIGURED_HOOK_PATH: string = '/hook/pi'`. The annotation makes
the later comparison against `'/hook/omp'` legal. Without it, the
compiler narrows the constant to the literal `'/hook/pi'` type and the
comparison fails with TS2367.

After an Orca overwrite, `npm run check` fails on that literal
comparison in whichever file lost the annotation. The fix is to restore
the `: string` annotation on `CONFIGURED_HOOK_PATH` in that file. This
fragility is accepted. There is no mechanism in this repo that stops
Orca from overwriting the files.
