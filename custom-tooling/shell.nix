# Shim. The dev shell definition lives in nix/devshell.nix, so every entry
# reads the same file. This keeps `nix-shell` working from this directory.
# There is no install in this directory. Run `npm ci` at the repo root.
# That install provides the toolchain for the full check and for the
# suite that this directory's test entry delegates to.
{
  pkgs ? import <nixpkgs> { },
}:
import ../nix/devshell.nix { inherit pkgs; }
