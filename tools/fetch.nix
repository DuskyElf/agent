# fetch: trafilatura reads the page, Crawl4AI renders it when asked.
#
#   nix-build fetch.nix -o fetch      # build the wrapper (already ignored by git)
#   ./fetch https://example.com
#   python3 test-fetch.py             # 68 tests, no browser, local servers
#   python3 test-fetch-guard.py       # browser-level redirect guard check
#
# Requires `<nixpkgs>` on NIX_PATH: this is built against the channel the host
# already pins, not a flake input, so the evaluated nixpkgs is the system's.
#
# The default run imports trafilatura alone and starts no browser. Crawl4AI is
# there for `--crawl4ai`, and both sit in one environment because the wrapper is
# one interpreter and the browser path needs that one.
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

  env = python.withPackages (_: [ crawl4ai ps.trafilatura ]);
in
pkgs.writeShellScript "fetch" ''
  export CRAWL4AI_NO_CLOUD_NOTICE="1"
  # Keep Chromium's renderer sandbox. Crawl4AI strips --no-sandbox for this.
  export CRAWL4AI_CHROMIUM_SANDBOX="true"
  export PLAYWRIGHT_BROWSERS_PATH="${pkgs.playwright-driver.browsers}"
  umask 077
  exec ${env}/bin/python ${./fetch.py} "$@"
''
