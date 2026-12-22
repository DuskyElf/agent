{
  description = "agent whole (pi wrapper), custom-tooling service and client, and home-manager module";

  # Wrapper flake for other users only. The tack entry in nix/entry.nix is
  # how this tree evaluates itself. This file does no defining. It wires the
  # same nix/ files to a plain nixpkgs input. packages.agent is the pi
  # wrapper whole; it refuses a pi-coding-agent below 0.81, and Orca comes
  # from the llm-agents input below, because nixpkgs has no Orca IDE
  # package (pkgs.orca is the GNOME screen reader).
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
  # Rev-pinned to match .tack/pins.toml (Orca 1.4.315 at this rev). The
  # URL rev is the pin; flake.lock records the narHash.
  inputs.llm-agents.url = "github:numtide/llm-agents.nix/413e23fe4d8be2d4316dfb80a2049beefc77c26a";
  # The Ardia app itself, from the official flake at a pinned rev. Its
  # `ardia` package is the one app source; nix/package.nix takes it as
  # the ardiaAppPackage input the way it takes orcaCli. The tack entry
  # (.tack/pins.toml, nix/entry.nix) pins the same rev.
  inputs.ardia.url = "github:ardia-browser/ardia/1e67723a78c6cdd0747c9a8669eb8575eae6575e";

  outputs =
    {
      nixpkgs,
      llm-agents,
      ardia,
      ...
    }:
    let
      # x86_64-linux only. The pinned gwscli binary in nix/package.nix is
      # the Linux x86_64 build.
      systems = [ "x86_64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      pkgsFor = system: import nixpkgs { inherit system; };
    in
    {
      packages = forAllSystems (
        system:
        (pkgsFor system).callPackage ./nix/package.nix {
          orcaCli = llm-agents.packages.${system}.orca;
          ardiaAppPackage = ardia.packages.${system}.ardia;
        }
      );

      devShells = forAllSystems (system: {
        default = import ./nix/devshell.nix { pkgs = pkgsFor system; };
      });

      homeManagerModules.default = import ./nix/hm-module.nix;
    };
}
