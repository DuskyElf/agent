# Every tool the pi agent runs, in one build.
#
#   ~/.pi/agent/tools/src/build        rebuild all of them and relink tools/*
#   nix-build . -A fetch --no-out-link builds one Python tool without touching links
#   nix-build . -A all --no-out-link   build everything, zk included
#   python3 src/test-fetch.py          the fetch tests, against local servers
#
# Besides this file and `src/`, the top of `tools/` holds only the built
# symlinks. To add a Python tool, drop `src/<name>.py` in place and add one
# line to `tools` below. A nixpkgs binary is wrapped in the same attrset.
# Run `src/build` either way.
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
    # Crawl4AI creates its cache directory while being imported. Set the base
    # for every phase, because the import check runs with HOME unset.
    CRAWL4_AI_BASE_DIRECTORY = "/build/crawl4ai-import-check";
    pythonImportsCheck = [ "crawl4ai" ];
  };

  # mcp is t3mcp.py's transport, and httpx the client it configures for it.
  # t3mcp calls the current streamable_http_client, not the deprecated shim
  # 1.26 still ships, so a later nixpkgs bump does not break it at import.
  pythonEnv = python.withPackages (_: [
    crawl4ai
    ps.trafilatura
    ps.mcp
    ps.httpx
  ]);

  # Everything a tool needs, minus what running it leaves behind. Nix does not
  # read .gitignore, so a stray __pycache__ would otherwise land in the store
  # and give every Python wrapper a new source path on the next build.
  src = lib.cleanSourceWith {
    src = ./src;
    filter =
      path: type:
      let
        name = baseNameOf (toString path);
      in
      !(type == "directory" && name == "__pycache__") && !(lib.hasSuffix ".pyc" name);
  };

  # A Python tool is `src/<name>.py` run by the shared interpreter. `variables`
  # are exported first; fetch uses them to keep Crawl4AI off its cloud notice, to
  # keep Chromium's renderer sandbox (Crawl4AI strips --no-sandbox), and to
  # name the browser that ships with playwright-driver instead of downloading
  # one. The wrapper stays a plain file with an `exec` line, because
  # src/test-fetch*.py read this line to find the interpreter and the sources.
  mkTool =
    {
      name,
      variables ? { },
    }:
    pkgs.writeShellScript name ''
      ${lib.concatStringsSep "\n" (
        lib.mapAttrsToList (key: value: "export ${key}=${lib.escapeShellArg value}") variables
      )}
      umask 077
      exec ${pythonEnv}/bin/python ${src}/${name}.py "$@"
    '';

  tools = {
    fetch = mkTool {
      name = "fetch";
      variables = {
        CRAWL4AI_NO_CLOUD_NOTICE = "1";
        CRAWL4AI_CHROMIUM_SANDBOX = "true";
        PLAYWRIGHT_BROWSERS_PATH = "${pkgs.playwright-driver.browsers}";
      };
    };
    search = mkTool { name = "search"; };
    agents = mkTool { name = "agents"; };
    t3mcp = mkTool { name = "t3mcp"; };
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
  # One store path holding every binary under its own name, so src/build can
  # link them all after a single nix-build.
  all = pkgs.linkFarm "pi-tools" (lib.mapAttrsToList (name: path: { inherit name path; }) tools);
}
