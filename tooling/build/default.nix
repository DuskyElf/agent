# Every tool the pi agent runs, in one build.
#
#   ~/.pi/agent/tooling/build/build   rebuild the service and point the GC root at it
#   nix-build . -A all --no-out-link   build the service wrapper without touching links
#
# This directory holds `build` and `default.nix`. The service in
# custom-tooling/src/service.ts answers every route, and agents reach it
# through the custom-tooling Pi tool, so there are no per-tool clients to
# build. avatar is the Go module in `../avatar`, on the service wrapper's
# PATH. The service wrapper carries the Playwright driver its fetch browser
# path needs.
#
# The built wrapper lives behind the GC root at
# ~/.local/state/nix/gcroots/pi-tools, which the systemd unit starts. To add
# a route, add it in the service; there is nothing to build per route.
#
# Built against `<nixpkgs>` from NIX_PATH, the channel this host already pins,
# not a flake input, so the interpreter and the browser are the system's.
#
# The fetch browser path drives Chromium through Playwright. The wrapper
# points the service at `playwright-driver`, the playwright-core package
# nixpkgs ships, and at the matching browsers under PLAYWRIGHT_BROWSERS_PATH,
# so driver and Chromium are the pair nixpkgs tested, not a runtime download.
{ pkgs ? import <nixpkgs> { } }:
let
  inherit (pkgs) lib;
  # gwscli is the official Google Workspace CLI. It is not in nixpkgs, so
  # the Linux x86_64 binary is pinned by hash from the guide's download
  # URL (aarch64 needs the linux_arm64 URL instead, with its own hash).
  # That URL is mutable (it always serves the latest build), and the
  # hash is what keeps the build honest: a new upstream binary fails the
  # build instead of slipping in. Bump the version and hash together.
  gwscliVersion = "1.0.6.1026726559";
  gwscliSrc = pkgs.fetchurl {
    url = "https://dl.google.com/workspace-cli/linux/gwscli";
    hash = "sha256-RDpJBcUh3xhISAX+bnicAqv3lDW0rI/qMhnrOjEVsdU=";
  };
  gwscliBin = pkgs.runCommand "gwscli-${gwscliVersion}" { } ''
    mkdir -p $out/bin
    install -m755 ${gwscliSrc} $out/bin/gwscli
  '';

  # The service lives at the repo root, not under tooling/, so its sources are
  # copied from there. The test directory stays out, so editing a test does not
  # move the wrapper and restart the live service. node_modules also stays out:
  # it holds the dev-only npm installs from custom-tooling/shell.nix, and the
  # service runs the sources with node type stripping, never through them.
  serviceSrc = lib.cleanSourceWith {
    src = ../../custom-tooling;
    filter =
      path: type:
      !(
        type == "directory"
        && (
          baseNameOf (toString path) == "test"
          || baseNameOf (toString path) == "node_modules"
        )
      );
  };

  # avatar draws one 128px PNG per bot name from a small Go CLI over the
  # vendored boring-avatars-go generators (beam, bauhaus, ring) in
  # tooling/avatar. The module needs nothing outside the standard library, so
  # vendorHash is null and the build never reaches the network. rsvg-convert
  # turns the SVG into the PNG, pinned here so the tool has no PATH dependency.
  # It is not a gcroot entry: the service wrapper puts it on PATH, and the
  # bots route spawns plain `avatar`.
  avatarCli = pkgs.buildGoModule {
    pname = "avatar";
    version = "0.1.0";
    src = ../avatar;
    vendorHash = null;
  };
  avatar = pkgs.writeShellScript "avatar" ''
    export RSVG_CONVERT=${pkgs.librsvg}/bin/rsvg-convert
    exec ${avatarCli}/bin/avatar "$@"
  '';

  # The service itself: node, the sources, and every dependency the routes
  # need. `zk`, `gwscli` and `avatar` live on PATH here, so a route that
  # shells out to one finds it without the unit naming a store path. The
  # fetch browser path loads playwright-core from the driver store path named
  # below.
  custom-tooling-service = pkgs.writeShellScript "custom-tooling-service" ''
    export PATH=${
      lib.makeBinPath [
        pkgs.nodejs
        gwscliBin
        avatarCli
        pkgs.zk
        pkgs.librsvg
        pkgs.coreutils
        pkgs.util-linux
        pkgs.bash
      ]
    }:$PATH
    export PLAYWRIGHT_BROWSERS_PATH=${pkgs.playwright-driver.browsers}
    export CUSTOM_TOOLING_FETCH_PLAYWRIGHT_CORE=${pkgs.playwright-driver}/index.mjs
    export ZK_NOTEBOOK_DIR="''${ZK_NOTEBOOK_DIR:-$HOME/.pi/agent/notes}"
    umask 077
    exec node ${serviceSrc}/src/service.ts
  '';

  tools = {
    # The service itself. The gcroot holds this one entry, and the unit
    # starts it from there: no store path typed into a unit file.
    inherit custom-tooling-service;
  };
in
tools
// {
  # One store path holding the service wrapper, so build can point the GC
  # root at it after a single nix-build.
  all = pkgs.linkFarm "pi-tools" (lib.mapAttrsToList (name: path: { inherit name path; }) tools);
}
