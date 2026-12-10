# fetch parity: local stub pages, a fake trafilatura and a fake crawl4ai.
#
# The public-address rule refuses loopback, so the reads go to the host's own
# globally-scoped address. That address is a public literal the rule allows, so
# both tools fetch the stub through the real check; Python's own unit tests
# instead stub is_public in-process, which a subprocess comparison cannot do.
# Every assertion compares bin/fetch against the service, byte for byte, on
# stdout, stderr and status; the two run stamps in the fetch object are the only
# thing normalised, because two runs cannot share them.
#
# Started here and killed at the end: the stub web server and this suite's own
# service instance, on its own state directory. The environment this suite
# exports is put back at the end, because more suites are appended after it.

FTMP=$(mktemp -d)
FPIDS=""
FSVC_PID=""
FSAVED_STATE_DIR="${CUSTOM_TOOLING_STATE_DIR-__unset__}"

fstop() {
  for _pid in $FPIDS $FSVC_PID; do
    [ -n "$_pid" ] && kill "$_pid" 2>/dev/null
  done
}

fcleanup() {
  fstop
  rm -rf "$FTMP"
  if [ "$FSAVED_STATE_DIR" = "__unset__" ]; then
    unset CUSTOM_TOOLING_STATE_DIR
  else
    export CUSTOM_TOOLING_STATE_DIR="$FSAVED_STATE_DIR"
  fi
  unset PYTHONPATH CUSTOM_TOOLING_FETCH_PYTHON CUSTOM_TOOLING_FETCH_BROWSER_PYTHON
  unset FETCH_RUNS FETCH_KEYS FETCH_MODELS FETCH_LLM_BASE_URL
  unset FAKE_EXTRACT_LOG FAKE_CRAWL_LOG FAKE_CRAWL_SCRIPT
}

# The Python spec is the wrapper the build generated into the main worktree's
# bin/, which the repository ignores: a checkout has no copy of it. The main
# worktree is where this one's git directory points.
FSPEC="$AGENT/bin"
if [ ! -x "$FSPEC/fetch" ]; then
  FSPEC="$(dirname "$(git -C "$AGENT" rev-parse --path-format=absolute --git-common-dir)")/bin"
fi

FSTUB="$AGENT/custom-tooling/stub-fetch-server.py"
printf '200:stub answer\n' >"$FTMP/llm.out"
: >"$FTMP/llm.log"
FETCH_STUB_LLM="$FTMP/llm.out" FETCH_STUB_LLM_LOG="$FTMP/llm.log" \
  python3 "$FSTUB" 0 >"$FTMP/port" 2>"$FTMP/stub.log" &
FPIDS=$!
for _ in $(seq 1 50); do
  [ -s "$FTMP/port" ] && break
  sleep 0.1
done
FPORT=$(head -1 "$FTMP/port" 2>/dev/null)
if [ -z "$FPORT" ]; then
  fail "fetch stub start" "$(cat "$FTMP/stub.log")"
  fcleanup
  return 0
fi
FLOCAL="http://127.0.0.1:$FPORT"
# The host's own globally-scoped address: a public literal, so the rule lets it
# through and the peer of the response is global too.
FGLOBAL=$(ip -6 addr show scope global 2>/dev/null |
  sed -n 's/.*inet6 \([0-9a-fA-F:]*\)\/.*/\1/p' | head -1)
if [ -n "$FGLOBAL" ]; then
  FBASE="http://[$FGLOBAL]:$FPORT"
else
  FBASE=""
fi

# The fakes: one trafilatura module and one crawl4ai package, shared by both
# tools through PYTHONPATH, so the text on both sides comes from one fixture.
mkdir -p "$FTMP/fake/crawl4ai" "$FTMP/bin"
cp "$AGENT/custom-tooling/stub-fetch-trafilatura.py" "$FTMP/fake/trafilatura.py"
cp "$AGENT/custom-tooling/stub-fetch-crawl4ai.py" "$FTMP/fake/crawl4ai/__init__.py"
printf 'from crawl4ai import AsyncPlaywrightCrawlerStrategy\n' \
  >"$FTMP/fake/crawl4ai/async_crawler_strategy.py"
printf 'from crawl4ai import AsyncLogger\n' >"$FTMP/fake/crawl4ai/async_logger.py"
cat >"$FTMP/bin/extract-python" <<FEXTRACT
#!/bin/sh
PYTHONPATH="$FTMP/fake"
export PYTHONPATH
exec python3 "\$@"
FEXTRACT
cat >"$FTMP/bin/browser-python" <<FBROWSER
#!/bin/sh
PYTHONPATH="$FTMP/fake"
export PYTHONPATH
exec python3 "$AGENT/custom-tooling/fetch-browser.py" "\$@"
FBROWSER
chmod +x "$FTMP/bin/extract-python" "$FTMP/bin/browser-python"

export PYTHONPATH="$FTMP/fake"
export CUSTOM_TOOLING_STATE_DIR="$FTMP/state"
export CUSTOM_TOOLING_FETCH_PYTHON="$FTMP/bin/extract-python"
export CUSTOM_TOOLING_FETCH_BROWSER_PYTHON="$FTMP/bin/browser-python"
export FETCH_RUNS="$FTMP/runs"
export FETCH_KEYS="$FTMP/keys.env"
export FETCH_MODELS="$FTMP/models"
export FETCH_LLM_BASE_URL="http://127.0.0.1:$FPORT/llm"
export FAKE_EXTRACT_LOG="$FTMP/extract.log"
export FAKE_CRAWL_LOG="$FTMP/crawl.log"
export FAKE_CRAWL_SCRIPT="$FTMP/crawl.json"
printf 'OPENAI_API_KEY=stub-key\n' >"$FETCH_KEYS"
chmod 600 "$FETCH_KEYS"

node "$SVC" >"$FTMP/service.log" 2>&1 &
FSVC_PID=$!
FSOCK="$CUSTOM_TOOLING_STATE_DIR/custom-tooling.sock"
for _ in $(seq 1 50); do [ -S "$FSOCK" ] && break; sleep 0.1; done
if [ ! -S "$FSOCK" ]; then
  fail "fetch service start" "$(cat "$FTMP/service.log")"
  fcleanup
  return 0
fi

# Byte-for-byte parity of stdout, stderr and status.
fparity() {
  local _name="$1"
  shift
  local _pycode _tscode
  "$FSPEC/fetch" "$@" >"$FTMP/py.out" 2>"$FTMP/py.err"
  _pycode=$?
  "$CLI" fetch "$@" >"$FTMP/ts.out" 2>"$FTMP/ts.err"
  _tscode=$?
  if [ "$_pycode" = "$_tscode" ] && cmp -s "$FTMP/py.out" "$FTMP/ts.out" &&
    cmp -s "$FTMP/py.err" "$FTMP/ts.err"; then
    pass "$_name"
  else
    fail "$_name" "code=$_tscode/$_pycode out=[$(diff "$FTMP/py.out" "$FTMP/ts.out")] err=[$(diff "$FTMP/py.err" "$FTMP/ts.err")]"
  fi
}

# The same, with the one field two runs cannot share blanked on both sides.
fstamp() {
  sed -E 's/^ "fetched_at": .*/ "fetched_at": "STAMP"/' "$1"
}
# A shared --out keeps text_file identical; without one, the run directory name
# is random by design, so there would be nothing to compare.
fparity_json() {
  local _name="$1"
  shift
  local _pycode _tscode
  case " $* " in
  *" --out "*) ;;
  *) set -- "$@" --out "$FTMP/jout" ;;
  esac
  rm -rf "$FTMP/jout"
  "$FSPEC/fetch" "$@" >"$FTMP/py.out" 2>"$FTMP/py.err"
  _pycode=$?
  "$CLI" fetch "$@" >"$FTMP/ts.out" 2>"$FTMP/ts.err"
  _tscode=$?
  fstamp "$FTMP/py.out" >"$FTMP/py.norm"
  fstamp "$FTMP/ts.out" >"$FTMP/ts.norm"
  if [ "$_pycode" = "$_tscode" ] && cmp -s "$FTMP/py.norm" "$FTMP/ts.norm" &&
    cmp -s "$FTMP/py.err" "$FTMP/ts.err"; then
    pass "$_name"
  else
    fail "$_name" "code=$_tscode/$_pycode out=[$(diff "$FTMP/py.norm" "$FTMP/ts.norm")] err=[$(diff "$FTMP/py.err" "$FTMP/ts.err")]"
  fi
}

# The command line surface, independent of the network.
fparity "fetch --help" --help
fparity "fetch -h" -h
fparity "fetch no url" 
fparity "fetch unknown flag" --bogus
fparity "fetch unknown flag with url" "$FLOCAL/article" --bogus
fparity "fetch --images without --crawl4ai" "$FLOCAL/article" --images
fparity "fetch non-http url" "ftp://example.com/x"
fparity "fetch loopback url" "$FLOCAL/article"
fparity "fetch private url" "http://10.1.2.3/"
fparity "fetch unresolvable url" "https://nothing.invalid/"
fparity "fetch --query without a value" "$FLOCAL/article" --query
fparity "fetch --json with a value" "$FLOCAL/article" --json=1
fparity "fetch negative-number url" -5
fparity "fetch end of options" -- --json

if [ -z "$FBASE" ]; then
  # A green skip would hide a read that never happened, so this is loud: the
  # suite needs a globally-scoped address on the host to exercise the rule.
  fail "fetch reads need a globally-scoped address on this host" "none found; the read assertions did not run"
  fcleanup
  return 0
fi

# The plain path: the article, its chrome dropped, the same bytes twice.
fparity "fetch plain read" "$FBASE/article"
fparity_json "fetch plain read --json" "$FBASE/article" --json
fparity "fetch stdout is the text only" "$FBASE/article" --query "Building the image"
fparity "fetch percent-encodes a non-ASCII path" "$FBASE/köln"
fparity "fetch percent-encodes a space" "$FBASE/a b"
fparity_json "fetch follows a redirect" "$FBASE/hop" --json
fparity_json "fetch json body as it is" "$FBASE/json" --json
fparity_json "fetch text body as it is" "$FBASE/text" --json
fparity_json "fetch short page" "$FBASE/short" --json

# A redirect chain that ends private, on both paths.
fparity "fetch redirect to private" "$FBASE/bounce"
fparity_json "fetch redirect to private --json" "$FBASE/bounce" --json
fparity "fetch redirect loop" "$FBASE/loop"

# A page that looks like a shell: the note on stderr and in the object.
fparity "fetch shell note on stderr" "$FBASE/shell"
fparity_json "fetch shell note in the object" "$FBASE/shell" --json
fparity_json "fetch javascript shell note" "$FBASE/jsshell" --json

# Refusals that come from the page.
fparity "fetch pdf refused" "$FBASE/pdf"
fparity "fetch empty page names the browser" "$FBASE/empty"
fparity "fetch 403 names the browser" "$FBASE/blocked"
fparity "fetch 404 stays quiet about the browser" "$FBASE/missing"
fparity "fetch long reason is one line" "$FBASE/noisy"
fparity "fetch same --out dir for both" "$FBASE/article" --out "$FTMP/out"
[ -f "$FTMP/out/text.md" ] && pass "fetch wrote text.md" || fail "fetch text.md" "no file"

# --query: keyword fallback with no key, then the model, then a refused key.
export FETCH_KEYS="$FTMP/keys-none.env"
fparity_json "fetch query keyword fallback" "$FBASE/article" --query "Building the image" --json
fparity_json "fetch query keyword miss" "$FBASE/article" --query "zzzz" --json
fparity_json "fetch query empty" "$FBASE/article" --query "   " --json
export FETCH_KEYS="$FTMP/keys.env"

printf 'opencode-go/fake-free\n' >"$FETCH_MODELS"
fparity_json "fetch query answers from the model" "$FBASE/article" --query "Building" --json
# The request body, headers and path, with the one thing two runs cannot share
# (the per-run session id) blanked on both sides.
fnoise() { sed -E 's/"session": "[0-9a-f-]+"/"session": "UUID"/' "$1"; }
: >"$FTMP/llm.log"
"$FSPEC/fetch" "$FBASE/article" --query "Building" --json >/dev/null 2>&1
fnoise "$FTMP/llm.log" >"$FTMP/llm-py.log"
: >"$FTMP/llm.log"
"$CLI" fetch "$FBASE/article" --query "Building" --json >/dev/null 2>&1
fnoise "$FTMP/llm.log" >"$FTMP/llm-ts.log"
cmp -s "$FTMP/llm-py.log" "$FTMP/llm-ts.log" && pass "fetch model request matches" ||
  fail "fetch model request" "$(diff "$FTMP/llm-py.log" "$FTMP/llm-ts.log")"

printf '401:' >"$FTMP/llm.out"
fparity_json "fetch query refused key" "$FBASE/article" --query "Building" --json
printf '200:' >"$FTMP/llm.out"
fparity_json "fetch query empty answer" "$FBASE/article" --query "Building" --json
printf '200:stub answer\n' >"$FTMP/llm.out"
mv "$FETCH_MODELS" "$FTMP/models.gone"
fparity_json "fetch query no models" "$FBASE/article" --query "Building" --json
mv "$FTMP/models.gone" "$FETCH_MODELS"

# The browser path, through the fake crawl4ai: a plain render, a redirect chain
# that ends private, a private WebSocket beside a public one, an error line,
# and the images. The guard's calls are compared between the two tools.
cat >"$FAKE_CRAWL_SCRIPT" <<FSCRIPT
{"events": [{"route": {"url": "$FBASE/article", "resource_type": "document"},
             "responses": [{"status": 200, "headers": {"content-length": "319"}}]}],
 "result": {"success": true, "markdown": "# Rendered\n\nBody from the browser.", "status_code": 200}}
FSCRIPT
fparity_json "fetch browser read" "$FBASE/article" --crawl4ai --json
fguard() {
  : >"$FAKE_CRAWL_LOG"
  "$FSPEC/fetch" "$@" >/dev/null 2>&1
  mv "$FAKE_CRAWL_LOG" "$FTMP/crawl-py.log"
  : >"$FAKE_CRAWL_LOG"
  "$CLI" fetch "$@" >/dev/null 2>&1
  cmp -s "$FTMP/crawl-py.log" "$FAKE_CRAWL_LOG"
}
fguard "$FBASE/article" --crawl4ai && pass "fetch guard calls match" ||
  fail "fetch guard calls" "$(diff "$FTMP/crawl-py.log" "$FAKE_CRAWL_LOG")"

cat >"$FAKE_CRAWL_SCRIPT" <<FSCRIPT
{"events": [{"route": {"url": "$FBASE/start", "resource_type": "document"},
             "responses": [{"status": 302, "headers": {"location": "$FLOCAL/private"}}]}],
 "result": {"success": false, "markdown": "", "error_message": ""}}
FSCRIPT
fparity "fetch browser redirect to private" "$FBASE/start" --crawl4ai

cat >"$FAKE_CRAWL_SCRIPT" <<FSCRIPT
{"events": [{"ws": "ws://127.0.0.1:3773/"}, {"ws": "wss://1.1.1.1/socket"},
            {"route": {"url": "$FBASE/article", "resource_type": "document"},
             "responses": [{"status": 200, "headers": {}}]},
            {"route": {"url": "http://127.0.0.1:3773/x.png", "resource_type": "image"},
             "responses": []}],
 "result": {"success": true, "markdown": "# Rendered\n\nText.", "status_code": 200}}
FSCRIPT
fparity "fetch private socket and private request" "$FBASE/article" --crawl4ai
fguard "$FBASE/article" --crawl4ai && pass "fetch socket refusals match" ||
  fail "fetch socket refusals" "$(diff "$FTMP/crawl-py.log" "$FAKE_CRAWL_LOG")"

cat >"$FAKE_CRAWL_SCRIPT" <<FSCRIPT
{"events": [{"route": {"url": "$FBASE/article", "resource_type": "document"},
             "responses": ["ConnectionError: refused"]}],
 "result": {"success": false, "markdown": "",
            "error_message": "Page.goto: net::ERR_CONNECTION_REFUSED at $FBASE/article\nCall log:\n  - navigating"}}
FSCRIPT
fparity "fetch browser error is one line" "$FBASE/article" --crawl4ai

PNG_B64=$(printf '\211PNG\r\n\032\nstub-image-body' | base64 -w0)
cat >"$FAKE_CRAWL_SCRIPT" <<FSCRIPT
{"events": [{"route": {"url": "$FBASE/article", "resource_type": "document"},
             "responses": [{"status": 200, "headers": {}}]}],
 "result": {"success": true, "markdown": "# Rendered\n\nText.", "status_code": 200,
            "media": {"images": [{"src": "$FBASE/image.png"}, {"src": "$FBASE/img-hop"},
                                 {"src": "data:image/svg+xml;base64,PHN2Zy8+"}]},
            "screenshot": "$PNG_B64"}}
FSCRIPT
rm -rf "$FTMP/out-images"
fparity_json "fetch images" "$FBASE/article" --crawl4ai --images --json --out "$FTMP/out-images"
# The second image is behind a redirect, so the port's hop check is exercised
# on an image too, and the third is an SVG, which neither tool keeps.
[ -f "$FTMP/out-images/image-01.png" ] && [ -f "$FTMP/out-images/image-02.png" ] &&
  [ -f "$FTMP/out-images/screenshot.png" ] && [ ! -f "$FTMP/out-images/image-03.svg" ] &&
  pass "fetch wrote the images and the screenshot" ||
  fail "fetch images written" "$(ls "$FTMP/out-images" 2>&1)"

# The run directory is 0700 and text.md is 0600, the way the wrapper's umask
# makes them.
printf 'OPENAI_API_KEY=stub-key\n' >"$FETCH_KEYS"
rm -rf "$FTMP/runs"
"$CLI" fetch "$FBASE/article" >/dev/null 2>&1
FRUN=$(find "$FTMP/runs/runs" -mindepth 1 -maxdepth 1 -type d | head -1)
FMODE=$(stat -c '%a' "$FRUN" 2>/dev/null)
[ "$FMODE" = "700" ] && pass "fetch run dir is 0700" || fail "fetch run dir mode" "got ${FMODE:-none}"
FTEXTMODE=$(stat -c '%a' "$FRUN/text.md" 2>/dev/null)
[ "$FTEXTMODE" = "600" ] && pass "fetch text.md is 0600" || fail "fetch text.md mode" "got ${FTEXTMODE:-none}"

fcleanup
