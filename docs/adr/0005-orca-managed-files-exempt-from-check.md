# Orca-managed extension files are exempt from check

Three files in `extensions/` are managed by Orca and Orca may overwrite
them at any time: `orca-agent-status.ts`, `orca-prefill.ts`, and
`orca-titlebar-spinner.ts`. They ship as Orca sent them, with no local
edits, and no check stage reads them: `extensions/tsconfig.json` names
all three in its `exclude` list, and the ESLint config names all three
in its `ignores` list (3d1eba3). The arrangement they replaced kept a
non-strict Orca tsconfig project and a string annotation added only to
survive `tsc`, and both existed to keep the check green against files
this repo does not own. A local type fix in them only lived until the
next overwrite (4ef387c, then 3d1eba3).

## Consequences

- An Orca overwrite cannot fail `npm run check`, and there is nothing to
  restore after one.
- Do not add local fixes to these files to make a type or lint error go
  away. If Orca ships a fourth managed file, add its name to the
  `exclude` list in `extensions/tsconfig.json` and to the `ignores` list
  in `eslint.config.js` in the same change.
