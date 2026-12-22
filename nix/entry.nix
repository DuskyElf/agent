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
  # Orca comes from the numtide llm-agents pin in .tack/pins.toml, the same
  # source dotfiles uses, and the Ardia app from the ardia pin there
  # (the official flake, the same rev flake.nix pins). Refresh the
  # gitignored pins.lock.json with `tack update` after changing
  # pins.toml or this entry cannot evaluate.
  packages = pkgs.callPackage ./package.nix {
    orcaCli = pins.llm-agents.packages.${builtins.currentSystem}.orca;
    ardiaAppPackage = pins.ardia.packages.${builtins.currentSystem}.ardia;
  };

  homeManagerModules.default = import ./hm-module.nix;

  devShells.default = import ./devshell.nix { inherit pkgs; };
}
