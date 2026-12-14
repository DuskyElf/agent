# The tack entry point. `import ../.tack` reads the pin lock straight off
# disk, so this file is evaluated impurely against the working tree:
# uncommitted edits apply, the gitignored lock is visible, and nothing is
# copied to the store. That is the dotfiles pattern.
#
#   nix-instantiate --eval -E '(import ./nix/entry.nix).packages.custom-tooling-service.name'
#   nix-shell nix/entry.nix -A devShells.default
#
# flake.nix exposes the same sets for other users who ask with --flake.
let
  pins = import ../.tack { };
  pkgs = pins.nixpkgs.legacyPackages.${builtins.currentSystem};
in
{
  packages = pkgs.callPackage ./package.nix { };

  homeManagerModules.default = import ./hm-module.nix;

  devShells.default = import ./devshell.nix { inherit pkgs; };
}
