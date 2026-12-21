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
`custom-tooling/bin/custom-tooling`, then the vendored-skills stage
(`scripts/check-skills.mjs`: invocation flag per actor, README pin
field, and relative links in the six vendored Orca/Ardia modules).
Each stage prints its own result. The command exits nonzero if any
stage failed, and zero only if all five stages pass.
`scripts/check.sh` holds the stage list.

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

## The nix package is the whole

`nix/package.nix` is the one definition. Its `agent` output is a `pi`
wrapper. The wrapper PATH carries the other runtime tools the
Pi-process extensions spawn, openssh (ssh-agent, ssh-add, ssh-keygen),
git, bash, systemd (systemctl), coreutils, util-linux and Orca, and the
wrapper sets no jail-tools variables. `extensions/jail-tools/host.ts`
resolves bwrap and node by absolute path from the resolved Nix
profile bin dirs, user profile
`~/.nix-profile` first, then system profile `/run/current-system/sw`,
never from PATH and never from an env override. The guest PATH is those
profile dirs joined. A consumer with no Nix profiles loses the jail
binaries and the guest PATH source. That cost is accepted. This laptop
always has profiles, and the home profile must carry bubblewrap and node
for the jail to start.

`pi-coding-agent` is a callPackage input with a 0.81 floor. The entries
fill it from their own pkgs, and a consumer whose pkgs carries an older
Pi passes its own newer package. Orca is the `orcaCli` callPackage
input. The tack entry and the flake supply it from the numtide llm-agents
pin by default (`.tack/pins.toml` and the flake `llm-agents` input), and
the home-manager module takes it through `services.custom-tooling.orcaPackage`.
This repo does not define Orca, and `pkgs.orca` must never fill the slot
because that package is the GNOME screen reader. A consumer installs the
whole thing with one `home.packages` entry for `.agent`, or with
`services.custom-tooling.agent.enable` in the home-manager module, which
works whether or not the service is enabled. The agent config tree stays
the live checkout Pi defaults to. The wrapper does not set
`PI_CODING_AGENT_DIR`.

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

## Agent skills

### Issue tracker

Issues and specs are tracked in Orca Items, one item per deliverable. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context layout: one root `GLOSSARY.md` and root `docs/adr/`. See `docs/agents/domain.md`.
