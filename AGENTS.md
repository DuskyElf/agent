# Agent instructions

This repo is a DIY Pi setup of Orca bots, a jailed-worker Pi
extension, and a small search and fetch service.
It stays practical and easy to tweak rather than a polished platform.
Jailed workers see only the paths their profile binds.
A grant with no host fact emits no bind.
The nix `agent` output installs as one whole.

## Install

Run `npm ci` once at the repo root. It is the only npm install here.
Do not run it in `custom-tooling/`. Its package delegates only its
`test` script to the root. It has no `check` script.

## Check and test

Run `npm run check` at the root. It runs five stages on every
invocation. `scripts/check.sh` holds the stage list.

Run `npm test` at the root to run the custom-tooling suite first and
the root check second. Both stages always run. The suite prints its
pass count before the check runs, so its result stays visible while
the check is red. One optional argument after `--` names the suites
to run and skips the main body. Extra arguments are ignored.

## The nix package

`nix/package.nix` is the one definition. See ADR-0002 and ADR-0003
for the rationale. The package refuses a Pi below 0.81. A consumer
overrides with `piPackage` or a newer `pkgs`. Orca enters through
`orcaCli`. The tack entry and the flake supply it from the numtide
llm-agents pin by default.
The home-manager module supplies no pin. Its consumer passes
`orcaPackage`. This repo does not define Orca. Never pass
`pkgs.orca` as `orcaCli`. That package is the GNOME screen reader.
Install the whole with one `home.packages` entry for `.agent`, or
with `services.custom-tooling.agent.enable`. That option works
whether or not the service is enabled.

## The Orca-managed files are exempt from check

Three files in `extensions/` are managed by Orca and may be
overwritten at any time. `orca-agent-status.ts`, `orca-prefill.ts`,
and `orca-titlebar-spinner.ts` ship as Orca sent them, with no local
edits. See ADR-0005, `extensions/tsconfig.json`, and
`eslint.config.js`. Do not add local
fixes to make a type or lint error go away. If Orca ships a fourth
managed file, add its name to the `exclude` list in
`extensions/tsconfig.json` and the `ignores` list in
`eslint.config.js` in the same change.

## Issue tracker and domain docs

Issues and specs are tracked in Orca Items, one item per deliverable. See `docs/agents/issue-tracker.md`.

Single-context layout: one root `GLOSSARY.md` and root `docs/adr/`. See `docs/agents/domain.md`.
