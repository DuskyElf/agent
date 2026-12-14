{
  description = "custom-tooling service, client, and home-manager module";

  # Wrapper flake for other users only. The tack entry in nix/entry.nix is
  # how this tree evaluates itself. This file does no defining. It wires the
  # same nix/ files to a plain nixpkgs input.
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { nixpkgs, ... }:
    let
      # x86_64-linux only. The pinned gwscli binary in nix/package.nix is
      # the Linux x86_64 build.
      systems = [ "x86_64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      pkgsFor = system: import nixpkgs { inherit system; };
    in
    {
      packages = forAllSystems (
        system: (pkgsFor system).callPackage ./nix/package.nix { }
      );

      devShells = forAllSystems (
        system:
        {
          default = import ./nix/devshell.nix { pkgs = pkgsFor system; };
        }
      );

      homeManagerModules.default = import ./nix/hm-module.nix;
    };
}
