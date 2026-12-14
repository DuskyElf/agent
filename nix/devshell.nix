# Dev shell for the TypeScript tooling only. It provides node and npm from
# the caller's pkgs. npm then installs the pinned dev dependencies from
# package-lock.json into ./node_modules, which the runtime service never
# reads: nix/package.nix runs the sources with node type stripping. The npm
# test script pins TMPDIR=/tmp because the suite's frozen goldens record
# /tmp paths, and nix-shell sets its own TMPDIR.
{ pkgs }:
pkgs.mkShell {
  packages = [ pkgs.nodejs_24 ];
}
