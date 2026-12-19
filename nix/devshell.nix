# Dev shell for the TypeScript tooling only. It provides node and npm from
# the caller's pkgs. Run `npm ci` at the repo root, not in custom-tooling/.
# That one install fills the root ./node_modules from the root
# package-lock.json, and it is the toolchain that runs the full check and
# the custom-tooling suite. The runtime service never reads it:
# nix/package.nix runs the sources with node type stripping. The test
# entry pins TMPDIR=/tmp because the suite's frozen goldens record /tmp
# paths, and nix-shell sets its own TMPDIR.
{ pkgs }:
pkgs.mkShell {
  packages = [ pkgs.nodejs_24 ];
}
