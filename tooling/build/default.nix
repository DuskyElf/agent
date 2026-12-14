# Shim for the gcroot build. The definition lives in nix/package.nix. This
# file only keeps the old interface working:
#
#   ~/.pi/agent/tooling/build/build   rebuild the service and point the GC root at it
#   nix-build . -A all --no-out-link   build the service wrapper without touching links
#
# The built wrapper lives behind the GC root at
# ~/.local/state/nix/gcroots/pi-tools, which the systemd unit starts.
{ pkgs ? import <nixpkgs> { } }:
let
  inherit (pkgs) lib;
  packageSet = pkgs.callPackage ../../nix/package.nix { };
  tools = {
    # The service itself. The gcroot holds this one entry, and the unit
    # starts it from there: no store path typed into a unit file.
    inherit (packageSet) custom-tooling-service;
  };
in
tools
// {
  # One store path holding the service wrapper, so build can point the GC
  # root at it after a single nix-build.
  all = pkgs.linkFarm "pi-tools" (lib.mapAttrsToList (name: path: { inherit name path; }) tools);
}
