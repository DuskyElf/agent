# Every tool the pi agent runs, in one build.
#
#   ~/.pi/agent/tooling/build/build   rebuild all of them and relink ~/.pi/agent/bin/*
#   nix-build . -A fetch --no-out-link builds one Python tool without touching links
#   nix-build . -A all --no-out-link   build everything, zk included
#   python3 ../tests/test-avatar.py    the avatar CLI's PNG output, needs bin/avatar and rsvg-convert
#
# This directory holds `build` and `default.nix`. The service's routes are
# clients onto custom-tooling/src/service.ts (mkServiceTool below); avatar is the
# Go module in `../avatar`, zk is the nixpkgs binary, and the service wrapper
# carries the one Python interpreter fetch's browser path still needs.
# It is not `~/.pi/agent/tools`: Pi reads that name as a deprecated extension
# directory and warns about anything in it but fd and rg. The built wrappers do
# not live here either, build links them into `~/.pi/agent/bin`, which Pi adds
# to the PATH of every command it runs. To add a route, add one line to
# `tools` below. A nixpkgs binary is wrapped in the same attrset. Run `build`
# either way.
#
# Built against `<nixpkgs>` from NIX_PATH, the channel this host already pins,
# not a flake input, so the interpreter and the browser are the system's.
#
# One interpreter serves the service's fetch browser path.
#
# Crawl4AI is not packaged in nixpkgs and its PyPI metadata asks for three
# things this box does not need: the unclecode fork of litellm, patchright and
# playwright >= 1.64. None is required to render a page. The LLM hook is only
# used when fetch.py has a query and a key, and fetch.py answers those over
# OpenCode Go's HTTP API directly, so litellm is left out. patchright and
# playwright-stealth are optional at import time (crawl4ai guards them), so a
# plain Playwright from nixpkgs renders the page.
#
# The one version lie to know about: nixpkgs ships Playwright 1.59 and Crawl4AI
# declares >= 1.64.1. Nothing enforces the metadata at run time, and the parts
# fetch.py uses (launch, navigate, networkidle, screenshot, media, context
# routes) are stable across that gap. The browser is the matching build from
# playwright-driver, so the driver and Chromium are the pair nixpkgs tested,
# not a runtime download.
{ pkgs ? import <nixpkgs> { } }:
let
  inherit (pkgs) lib;
  python = pkgs.python3;
  ps = python.pkgs;

  crawl4ai = ps.buildPythonPackage rec {
    pname = "crawl4ai";
    version = "0.9.6";
    format = "wheel";

    src = pkgs.fetchurl {
      url = "https://files.pythonhosted.org/packages/a2/9f/86b352e11d898d9a2d0249c1ff4d3408aac0646a45a9a69115329891ba80/crawl4ai-${version}-py3-none-any.whl";
      hash = "sha256-OEcaq9E367JuSHtPunTO53RgtSwa2buAu6hU/M7TOts=";
    };

    # The wheel's own list minus what is answered over HTTP or optional, plus
    # the imports it forgot to declare (tiktoken, mmh3, bitarray, packaging).
    dependencies = with ps; [
      aiofiles
      aiohttp
      aiosqlite
      anyio
      beautifulsoup4
      bitarray
      brotli
      chardet
      click
      cssselect
      fake-useragent
      httpx
      humanize
      lark
      lxml
      mmh3
      nltk
      numpy
      packaging
      pillow
      playwright
      psutil
      pydantic
      pyopenssl
      python-dotenv
      pyyaml
      rank-bm25
      requests
      rich
      shapely
      snowballstemmer
      tiktoken
      xxhash
    ];

    # Drop the packages the wheel requires but this tool does not use, and
    # relax the version pin nixpkgs trails, then let the runtime dependency
    # check run: everything still listed must actually be installed.
    #
    # pythonRelaxDeps runs first and its `playwright` pattern also rewrites the
    # playwright-stealth requirement, so that one is relaxed away rather than
    # removed. alphashape is named by the wheel and imported nowhere in 0.9.6.
    pythonRemoveDeps = [
      "unclecode-litellm"
      "patchright"
      "alphashape"
    ];
    pythonRelaxDeps = [
      "playwright"
      "snowballstemmer"
    ];

    doCheck = false;
    # Crawl4AI creates its cache directory while being imported, and still
    # expands ~ there. The sandbox sets HOME to /homeless-shelter, which is
    # unwritable, so the import check fails with PermissionError. Point HOME
    # at a writable dir for every phase via the derivation attribute.
    CRAWL4_AI_BASE_DIRECTORY = "/build/crawl4ai-home";
    HOME = CRAWL4_AI_BASE_DIRECTORY;
    preFixup = ''
      mkdir -p $HOME
    '';
    pythonImportsCheck = [ "crawl4ai" ];
  };

  # The service's fetch browser path runs fetch-browser.py under this
  # interpreter: Crawl4AI to render, trafilatura to extract.
  pythonEnv = python.withPackages (_: [
    crawl4ai
    ps.trafilatura
  ]);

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

  # A route the TypeScript service answers is two lines: bash, then the node
  # client for the service, with `$HOME` naming the live tree so the file keeps
  # working wherever the checkout it was built from has gone. The tool name is
  # the service's own (`custom-tooling threads ps` is `bin/threads ps`), and
  # nothing else is exported: the service holds the dependencies now, not the
  # wrapper. `$HOME` is a literal here, not a nix interpolation, so the same
  # binary serves a worktree and the installed tree.
  mkServiceTool =
    { name }:
    pkgs.writeTextFile {
      name = name;
      executable = true;
      text = ''
        #!/usr/bin/env bash
        exec node "$HOME/.pi/agent/custom-tooling/bin/custom-tooling" ${name} "$@"
      '';
    };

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

  # The service itself: node, the sources, and every dependency the routes
  # need. `zk` and `gwscli` live on PATH here, so a route that shells out to
  # either finds it without the unit naming a store path. python3 is the same
  # shared interpreter, because the browser path in tools-fetch.ts runs
  # fetch-browser.py and needs Crawl4AI and Playwright from it.
  custom-tooling-service = pkgs.writeShellScript "custom-tooling-service" ''
    export PATH=${
      lib.makeBinPath [
        pkgs.nodejs
        pythonEnv
        gwscliBin
        pkgs.zk
        pkgs.librsvg
        pkgs.coreutils
        pkgs.util-linux
        pkgs.bash
      ]
    }:$PATH
    export PLAYWRIGHT_BROWSERS_PATH=${pkgs.playwright-driver.browsers}
    export CRAWL4AI_CHROMIUM_SANDBOX=true
    export CRAWL4AI_NO_CLOUD_NOTICE=1
    export ZK_NOTEBOOK_DIR="''${ZK_NOTEBOOK_DIR:-$HOME/.pi/agent/notes}"
    umask 077
    exec node ${serviceSrc}/src/service.ts
  '';

  # avatar draws one 128px PNG per bot name from a small Go CLI over the
  # vendored boring-avatars-go generators (beam, bauhaus, ring) in
  # tooling/avatar. The module needs nothing outside the standard library, so
  # vendorHash is null and the build never reaches the network. rsvg-convert
  # turns the SVG into the PNG, pinned here so the tool has no PATH dependency.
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

  tools = {
    # avatar is the Go CLI behind every bot picture: bots create runs it when
    # no --avatar file was given. It only needs rsvg-convert, exported above.
    inherit avatar;
    # Every route below is answered by custom-tooling/src/service.ts, so the entry
    # point is the node client for that route and nothing else. life has no
    # entry here: it is a route in the service, reached as
    # `custom-tooling life`, and no caller runs it as a bare command.
    fetch = mkServiceTool { name = "fetch"; };
    search = mkServiceTool { name = "search"; };
    threads = mkServiceTool { name = "threads"; };
    # The completion registry and the T3 poller are the service's own notify
    # component now: this name is the register/list/cancel client, and the
    # daemon behind it is the service's socket.
    threads-notify-service = mkServiceTool { name = "threads-notify-service"; };
    discord = mkServiceTool { name = "discord"; };
    # bots provisions channels and wakes bot threads: list, create, retire,
    # refresh, notify and group verbs over routes.json, which the service reads.
    bots = mkServiceTool { name = "bots"; };
    # bot-cli is what each bot runs: list-channels, then send and read by
    # readable channel name, posted as the bot calling it.
    bot-cli = mkServiceTool { name = "bot-cli"; };
    # The service itself, in the same directory as the clients because the unit
    # starts it from there: no store path typed into a unit file.
    inherit custom-tooling-service;
    # zk is the nixpkgs binary behind the agent's notebook. The variable is
    # a default, not an override: a notebook at or above cwd still wins.
    zk = pkgs.writeShellScript "zk" ''
      export ZK_NOTEBOOK_DIR="''${ZK_NOTEBOOK_DIR:-$HOME/.pi/agent/notes}"
      exec ${pkgs.zk}/bin/zk "$@"
    '';
  };
in
tools
// {
  # One store path holding every binary under its own name, so tools/build can
  # link them all after a single nix-build.
  all = pkgs.linkFarm "pi-tools" (lib.mapAttrsToList (name: path: { inherit name path; }) tools);
}
