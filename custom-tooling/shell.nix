# Shim. The dev shell definition lives in nix/devshell.nix, so every entry
# reads the same file. This keeps `nix-shell` working from this directory.
{ pkgs ? import <nixpkgs> { } }:
import ../nix/devshell.nix { inherit pkgs; }
