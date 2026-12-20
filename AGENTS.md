# Agent instructions

## Install

Install once at the repo root with `npm ci`. That install is the only npm
install in this repo. Do not run `npm ci` in `custom-tooling/`. That
directory has no lockfile and no dependencies of its own. Its package
delegates to the root scripts.

## Check and test

Run `npm run check` to check every TypeScript tree. The check runs all
three tsc projects and ESLint on every invocation, in this order:
`custom-tooling/tsconfig.json`, `custom-tooling/test/tsconfig.json`,
`extensions/tsconfig.json`, then ESLint over `custom-tooling/`,
`extensions/` (except the three Orca-managed files named below), and
`custom-tooling/bin/custom-tooling`. Each stage prints its own result.
The command exits nonzero if any stage failed, and zero only if all
four stages pass. `scripts/check.sh` holds the stage list.

Run `npm test` at the root to run the custom-tooling suite first and the
root check second. Both stages always run, and the command exits nonzero
if either stage failed. The suite prints its pass count before the check
runs, so the suite result is visible even while the check is red.
Running `npm test` inside `custom-tooling/` delegates to the root test
script and does the same thing in the same order. An argument after `--`
goes to the suite. It names the suites to run and skips the main body, as
`custom-tooling/run-tests.sh` describes.

The check gate is green since 234b49f typed the Pi contexts and tool
params in `extensions/jail-tools/`.

## The Orca-managed files are exempt from check

Three files in `extensions/` are managed by Orca and Orca may overwrite
them at any time: `orca-agent-status.ts`, `orca-prefill.ts`, and
`orca-titlebar-spinner.ts`. They ship as Orca sent them, with no local
edits. No check stage reads them.

No tsconfig project includes them. There is no Orca tsconfig project.
`extensions/tsconfig.json` also names all three in its `exclude` list,
so they stay out even if the include list changes. The ESLint config
names all three in its `ignores` list, so they stay out of lint too.
An Orca overwrite therefore cannot fail `npm run check`, and there is
nothing to restore after one. Do not add local fixes to these files to
make a type or lint error go away. If Orca ships a fourth managed file,
add its name to the `exclude` list in `extensions/tsconfig.json` and to
the `ignores` list in `eslint.config.js` in the same change.
