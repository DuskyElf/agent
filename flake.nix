{
  description = "agent whole (pi wrapper), custom-tooling service and client, and home-manager module";

  # Wrapper flake for other users only. The tack entry in nix/entry.nix is
  # how this tree evaluates itself. This file does no defining. It wires the
  # same nix/ files to a plain nixpkgs input. packages.agent is the pi
  # wrapper whole; it refuses a pi-coding-agent below 0.81, and Orca comes
  # from the llm-agents input below, because nixpkgs has no Orca IDE
  # package (pkgs.orca is the GNOME screen reader).
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
  inputs.llm-agents.url = "github:numtide/llm-agents.nix";

  outputs =
    {
      nixpkgs,
      llm-agents,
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
        }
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
