# The one definition of the custom-tooling packages. The entries call this
# with their own pkgs: nix/entry.nix through the tack pin, flake.nix through
# its plain nixpkgs input, and nix/hm-module.nix through the consumer's
# home-manager pkgs. Call it with pkgs.callPackage and read
# .custom-tooling-service, .custom-tooling and .agent off the attrset.
#
# The `agent` output is the complete working whole: Pi plus every
# external tool the Pi-process extensions spawn. The wrapper puts the
# declared tools on PATH and sets JAIL_TOOLS_BWRAP and JAIL_TOOLS_NODE, so
# jail-tools resolution works from the package alone. The profile bin dir
# lookup in extensions/jail-tools/host.ts stays as a fallback for existing
# profile consumers, behind the env overrides.
#
# pi-coding-agent is a package input with a floor of 0.81. callPackage fills
# it from the caller's pkgs when present; a caller whose pkgs carries an
# older Pi passes its own newer pi-coding-agent. The agent output refuses
# to build below the floor. orcaCli is the Orca IDE command package,
# passed by the consumer (dotfiles defines Orca under apps/orca). It is
# named orcaCli, not orca, because pkgs.orca is the GNOME screen reader
# and callPackage would silently fill that into an `orca` parameter. This
# package does not define Orca. A null orcaCli leaves the wrapper PATH
# without Orca, and worker_report then resolves orca-ide or orca from the
# inherited PATH, which is how the Orca terminal spawn provides it today.
#
# The service in custom-tooling/src/service.ts answers every route, and
# agents reach it through the custom-tooling Pi tool, so there are no
# per-tool clients to build. The service wrapper carries the Playwright
# driver its fetch browser path needs, so driver and Chromium stay the pair
# nixpkgs tested, not a runtime download. node is pinned to nodejs_24 here,
# because both the service and the client run the sources through node type
# stripping.
{
  lib,
  fetchurl,
  runCommand,
  writeShellScript,
  writeShellScriptBin,
  nodejs_24,
  gh,
  chromium,
  playwright-driver,
  coreutils,
  util-linux,
  bash,
  bubblewrap,
  openssh,
  git,
  systemd,
  curl,
  pi-coding-agent ? null,
  orcaCli ? null,
}:
let
  # gwscli is the official Google Workspace CLI. It is not in nixpkgs, so
  # the Linux x86_64 binary is pinned by hash from the guide's download
  # URL (aarch64 needs the linux_arm64 URL instead, with its own hash).
  # That URL is mutable (it always serves the latest build), and the
  # hash is what keeps the build honest: a new upstream binary fails the
  # build instead of slipping in. Bump the version and hash together.
  gwscliVersion = "1.0.24.1047115588";
  gwscliSrc = fetchurl {
    url = "https://dl.google.com/workspace-cli/linux/gwscli";
    hash = "sha256-DfUjBIlJinOYP94/FnEGjoAb7iHvk/xk3G4YbJAvAVA=";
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
  # the wrapper and restart the live service. node_modules also stays out.
  # The only npm install is the dev-only one at the repo root, outside this
  # tree, and the service runs the sources with node type stripping, never
  # through it.
  # Every host-side tool the Pi extensions spawn, by where the code looks
  # for it: bwrap and node through host.ts resolution, ssh-agent, ssh-add
  # and ssh-keygen through PATH in tryDedicatedAgent, git through PATH in
  # gitbinds.ts gitBin, bash through PATH in realBin for JAIL_SHELL,
  # systemctl through PATH in extensions/custom-tooling.ts unitState,
  # orca-ide and orca through PATH in worker-report.ts findCliBin, and
  # curl for the WSL-only hook bridge in orca-agent-status.ts. coreutils
  # and util-linux ride along for guest and service shell use. The daemon
  # read, write, edit, ls, find and grep ops are node fs calls and spawn
  # nothing; the bash op runs JAIL_SHELL, which host.ts sets from PATH.
  agentTools =
    [
      bubblewrap
      openssh
      git
      bash
      nodejs_24
      systemd
      coreutils
      util-linux
      curl
    ]
    ++ lib.optional (orcaCli != null) orcaCli;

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

in
{
  # The service itself: node, the sources, and every dependency the routes
  # need. `gwscli`, `playwright-cli` and `gh` live on PATH here, so a route
  # that shells out to one finds it without the unit naming a store path. The
  # fetch browser path loads playwright-core from the driver store path
  # named below.
  custom-tooling-service = writeShellScript "custom-tooling-service" ''
    export PATH=${
      lib.makeBinPath [
        nodejs_24
        gwscliBin
        playwrightCliBin
        chromium
        gh
        coreutils
        util-linux
        bash
      ]
    }:$PATH
    export PLAYWRIGHT_BROWSERS_PATH=${playwright-driver.browsers}
    export PLAYWRIGHT_CLI_EXECUTABLE_PATH=${chromium}/bin/chromium
    export CUSTOM_TOOLING_FETCH_PLAYWRIGHT_CORE=${playwright-driver}/index.mjs
    umask 077
    exec node ${serviceSrc}/src/service.ts
  '';

  # The human client. It runs custom-tooling/bin/custom-tooling with the
  # pinned node, so the store copy never relies on the shebang in the tree
  # or on whichever node happens to be on PATH.
  custom-tooling = writeShellScriptBin "custom-tooling" ''
    exec ${nodejs_24}/bin/node ${serviceSrc}/bin/custom-tooling "$@"
  '';

  # The complete whole: a `pi` wrapper binary. It puts every declared
  # runtime tool on PATH and names bwrap and node behind the env vars
  # jail-tools reads first, then execs the caller's Pi. One home.packages
  # entry for this output replaces piecemeal pi-coding-agent and bubblewrap
  # entries. The agent config tree (extensions, settings, auth) stays the
  # live checkout Pi already defaults to; the wrapper does not set
  # PI_CODING_AGENT_DIR, because the store is read-only and the agent dir
  # holds mutable state.
  agent =
    if pi-coding-agent == null then
      throw "agent package: no pi-coding-agent input; pass a pi-coding-agent package of version 0.81 or newer through callPackage"
    else if !(lib.versionAtLeast pi-coding-agent.version "0.81") then
      throw "agent package: pi-coding-agent ${pi-coding-agent.version} is below the 0.81 floor; pass pi-coding-agent 0.81 or newer through callPackage"
    else
      writeShellScriptBin "pi" ''
        export PATH=${lib.makeBinPath agentTools}:$PATH
        export JAIL_TOOLS_BWRAP=${bubblewrap}/bin/bwrap
        export JAIL_TOOLS_NODE=${nodejs_24}/bin/node
        exec ${pi-coding-agent}/bin/pi "$@"
      '';
}
