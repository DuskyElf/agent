# The one definition of the custom-tooling packages. The entries call this
# with their own pkgs: nix/entry.nix through the tack pin, flake.nix through
# its plain nixpkgs input, and nix/hm-module.nix through the consumer's
# home-manager pkgs. Call it with pkgs.callPackage and read
# .custom-tooling-service and .custom-tooling off the attrset.
#
# The service in custom-tooling/src/service.ts answers every route, and
# agents reach it through the custom-tooling Pi tool, so there are no
# per-tool clients to build. avatar is the Go module in tooling/avatar, on
# the service wrapper PATH. The service wrapper carries the Playwright
# driver its fetch browser path needs, so driver and Chromium stay the pair
# nixpkgs tested, not a runtime download. node is pinned to nodejs_24 here,
# because both the service and the client run the sources through node type
# stripping.
{
  lib,
  fetchurl,
  runCommand,
  buildGoModule,
  writeShellScript,
  writeShellScriptBin,
  nodejs_24,
  gh,
  zk,
  chromium,
  playwright-driver,
  librsvg,
  coreutils,
  util-linux,
  bash,
}:
let
  # gwscli is the official Google Workspace CLI. It is not in nixpkgs, so
  # the Linux x86_64 binary is pinned by hash from the guide's download
  # URL (aarch64 needs the linux_arm64 URL instead, with its own hash).
  # That URL is mutable (it always serves the latest build), and the
  # hash is what keeps the build honest: a new upstream binary fails the
  # build instead of slipping in. Bump the version and hash together.
  gwscliVersion = "1.0.6.1026726559";
  gwscliSrc = fetchurl {
    url = "https://dl.google.com/workspace-cli/linux/gwscli";
    hash = "sha256-RDpJBcUh3xhISAX+bnicAqv3lDW0rI/qMhnrOjEVsdU=";
  };
  gwscliBin = runCommand "gwscli-${gwscliVersion}" { } ''
    mkdir -p $out/bin
    install -m755 ${gwscliSrc} $out/bin/gwscli
  '';

  # playwright-cli is the npm @playwright/cli package. It is not in nixpkgs,
  # so the release tarball is pinned by hash like gwscli above. The entry
  # point is package.json's bin field: playwright-cli.js, a node script with
  # a #!/usr/bin/env node shebang. That script requires
  # playwright-core/lib/tools/cli-client/program and
  # playwright-core/lib/coreBundle, so the tarball alone cannot run. The
  # CLI's own package.json pins playwright-core to the version below, and
  # that tarball carries both required files and declares no dependencies
  # of its own. The full playwright package is not needed: neither the CLI
  # nor skillCheck.js requires it. Both tarballs unpack into the npm
  # layout, CLI in lib/playwright-cli with playwright-core in its
  # node_modules, and bin/playwright-cli symlinks to the entry script.
  # No browser is downloaded here. The service wrapper points the CLI at
  # the nixpkgs Chromium below through PLAYWRIGHT_CLI_EXECUTABLE_PATH.
  playwrightCliVersion = "0.1.26";
  playwrightCoreVersion = "1.66.0-alpha-2026-12-10";
  playwrightCliSrc = fetchurl {
    url = "https://registry.npmjs.org/@playwright/cli/-/cli-${playwrightCliVersion}.tgz";
    hash = "sha256-qvfcFr5Jsu3U8OrQukD53kaXD8j1gxF6Y5nguXV8wL4=";
  };
  playwrightCoreSrc = fetchurl {
    url = "https://registry.npmjs.org/playwright-core/-/playwright-core-${playwrightCoreVersion}.tgz";
    hash = "sha256-/tDU5EtjgVB9NbaCEvPeRFyLGi12TegzN8igFAThMHU=";
  };
  playwrightCliBin = runCommand "playwright-cli-${playwrightCliVersion}" { } ''
    mkdir -p $out/bin $out/lib/playwright-cli/node_modules/playwright-core
    tar -xzf ${playwrightCliSrc} -C $out/lib/playwright-cli --strip-components=1
    tar -xzf ${playwrightCoreSrc} -C $out/lib/playwright-cli/node_modules/playwright-core --strip-components=1
    chmod +x $out/lib/playwright-cli/playwright-cli.js
    ln -s ../lib/playwright-cli/playwright-cli.js $out/bin/playwright-cli
  '';

  # The sources live at the repo root, not under tooling/, so they are copied
  # from there. The test directory stays out, so editing a test does not move
  # the wrapper and restart the live service. node_modules also stays out: it
  # holds the dev-only npm installs from custom-tooling/shell.nix, and the
  # service runs the sources with node type stripping, never through them.
  serviceSrc = lib.cleanSourceWith {
    src = ../custom-tooling;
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
  # is on the service wrapper PATH too, so the Go binary finds it with no
  # PATH dependency.
  avatarCli = buildGoModule {
    pname = "avatar";
    version = "0.1.0";
    src = ../tooling/avatar;
    vendorHash = null;
  };
in
{
  # The service itself: node, the sources, and every dependency the routes
  # need. `zk`, `gwscli`, `gh` and `avatar` live on PATH here, so a route that
  # shells out to one finds it without the unit naming a store path. The
  # fetch browser path loads playwright-core from the driver store path
  # named below.
  custom-tooling-service = writeShellScript "custom-tooling-service" ''
    export PATH=${
      lib.makeBinPath [
        nodejs_24
        gwscliBin
        avatarCli
        playwrightCliBin
        chromium
        gh
        zk
        librsvg
        coreutils
        util-linux
        bash
      ]
    }:$PATH
    export PLAYWRIGHT_BROWSERS_PATH=${playwright-driver.browsers}
    export PLAYWRIGHT_CLI_EXECUTABLE_PATH=${chromium}/bin/chromium
    export CUSTOM_TOOLING_FETCH_PLAYWRIGHT_CORE=${playwright-driver}/index.mjs
    export ZK_NOTEBOOK_DIR="''${ZK_NOTEBOOK_DIR:-$HOME/.pi/agent/notes}"
    umask 077
    exec node ${serviceSrc}/src/service.ts
  '';

  # The human client. It runs custom-tooling/bin/custom-tooling with the
  # pinned node, so the store copy never relies on the shebang in the tree
  # or on whichever node happens to be on PATH.
  custom-tooling = writeShellScriptBin "custom-tooling" ''
    exec ${nodejs_24}/bin/node ${serviceSrc}/bin/custom-tooling "$@"
  '';
}
