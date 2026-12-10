# Every tool the pi agent runs, in one build.
#
#   ~/.pi/agent/tooling/build/build   rebuild all of them and relink ~/.pi/agent/bin/*
#   nix-build . -A fetch --no-out-link builds one Python tool without touching links
#   nix-build . -A all --no-out-link   build everything, zk included
#   python3 ../tests/test-fetch.py      the fetch tests, against local servers
#   python3 ../tests/test-threads.py     the threads state, launch, schedule and flag tests, no server
#   python3 ../tests/test-thread-notify.py  the completion watcher and CLI flags, fake MCP only
#   python3 ../tests/test-discord.py    the thin discord client's local checks, no service
#   python3 ../tests/test-discord-service.py  the service helpers and request routing, no network
#   python3 ../tests/test-bots.py       the bots channel mapping CLI, temp state only, no network
#   python3 ../tests/test-avatar.py    the avatar CLI's PNG output, needs bin/avatar and rsvg-convert
#   python3 ../tests/test-bot-cli.py    the bot channel forms over a fake backend, no network
#
# This directory holds `build` and `default.nix`. The tools live one level up,
# one `<name>.py` per Python tool, with the tests in `../tests` and the examples
# in `../examples`.
# It is not `~/.pi/agent/tools`: Pi reads that name as a deprecated extension
# directory and warns about anything in it but fd and rg. The built wrappers do
# not live here either, build links them into `~/.pi/agent/bin`, which Pi adds
# to the PATH of every command it runs. To add a Python tool, drop `<name>.py`
# in place and add one line to `tools` below. A nixpkgs binary is wrapped in
# the same attrset. Shared modules work the same way: channels.py sits beside
# the tools and the ones that import it find it on their own path. Run `build`
# either way.
#
# Built against `<nixpkgs>` from NIX_PATH, the channel this host already pins,
# not a flake input, so the interpreter and the browser are the system's.
#
# One interpreter serves every Python tool. Splitting it would only shorten the
# dependency list of the stdlib-only ones, at the price of a second closure,
# and every tool runs on this one machine.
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

  # mcp is t3mcp.py's transport, and httpx2 the client type its current
  # streamable_http_client takes. Keep them paired so a nixpkgs bump cannot
  # leave t3mcp building a timeout of the wrong type. httpx stays for the
  # tools that speak plain HTTP directly. discordpy is discord-bot-service's
  # only Discord transport: the gateway listener plus every send, read and
  # provision call the service routes through it.
  pythonEnv = python.withPackages (_: [
    crawl4ai
    ps.discordpy
    ps.trafilatura
    ps.mcp
    ps.httpx
    ps.httpx2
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

  # Only the sources reach the store. `default.nix`, `build`, the tests and the
  # `.example` files stay in the working tree, so editing one of them does not
  # change the hash and force every wrapper to rebuild. Nix does not read
  # .gitignore either, so bytecode directories are left out by the same filter.
  # `avatar` is left out for the same reason: it is the Go module built just
  # above from its own source, and a Go edit only has to rebuild that one.
  #
  # This keeps whole directories, so a helper module or a package added later
  # still reaches the store. mkPythonTool throws when a declared tool has no source,
  # which turns a filter mistake into a build error instead of a wrapper that
  # fails at run time.
  src = lib.cleanSourceWith {
    src = ../.;
    filter =
      path: type:
      let
        name = baseNameOf (toString path);
      in
      if type == "directory" then
        name != "__pycache__"
        && name != "tests"
        && name != "examples"
        && name != "build"
        && name != "avatar"
      else
        !(
          name == "default.nix"
          || name == "build"
          || lib.hasPrefix "test-" name
          || lib.hasSuffix ".example" name
        );
  };

  # A Python tool is `<name>.py` run by the shared interpreter. This is what a
  # route the service does not answer yet gets; `mkServiceTool` below is what
  # every ported route gets. The wrapper stays a plain file with an `exec`
  # line, because the Python suites read that line to find the interpreter.
  mkPythonTool =
    { name }:
    if !(builtins.pathExists "${src}/${name}.py") then
      throw "${name}.py is missing from the sources of the ${name} tool"
    else
      pkgs.writeShellScript name ''
        umask 077
        exec ${pythonEnv}/bin/python ${src}/${name}.py "$@"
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
  # copied from there: src above is tooling/, which holds the .py files and no
  # service. The test directory stays out, so editing a test does not move the
  # wrapper and restart the live service.
  serviceSrc = lib.cleanSourceWith {
    src = ../../custom-tooling;
    filter =
      path: type:
      !(
        type == "directory"
        && baseNameOf (toString path) == "test"
      );
  };

  # The service itself: node, the sources, and every dependency the old Python
  # wrappers used to export. `bin/zk` and `bin/life` were the only two that
  # needed a store path in their environment, and both live on PATH here, so a
  # route that shells out to `zk` or `gwscli` finds it without the unit naming
  # a store path. python3 is the same shared interpreter, because the browser
  # path in tools-fetch.ts runs fetch-browser.py and needs Crawl4AI and
  # Playwright from it.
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
    exec node ${serviceSrc}/service.ts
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
    # Every route below is answered by custom-tooling/service.ts, so the entry
    # point is the node client for that route and nothing else. The Python that
    # used to sit behind these names is the oracle the suites measure against,
    # not a program on PATH.
    fetch = mkServiceTool { name = "fetch"; };
    search = mkServiceTool { name = "search"; };
    threads = mkServiceTool { name = "threads"; };
    # The completion registry and the T3 poller are the service's own notify
    # component now: this name is the register/list/cancel client, and the
    # daemon behind it is the service's socket.
    threads-notify-service = mkServiceTool { name = "threads-notify-service"; };
    # life is the only Google Workspace tool: calendar events and to-dos in
    # one command. gwscli comes from the service wrapper's PATH, which is why
    # the client exports nothing.
    life = mkServiceTool { name = "life"; };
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
    # t3mcp has no route in the service yet: its CLI is still the Python one.
    t3mcp = mkPythonTool { name = "t3mcp"; };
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
