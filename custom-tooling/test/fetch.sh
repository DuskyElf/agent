# Fetch against local stub pages. The plain path runs the real article
# extractor, so no test copy of production logic is kept.
#
# The public-address rule refuses loopback, so the reads go to the host's own
# globally-scoped address. That address is a public literal the rule allows, so
# the service fetches the stub through the real check.
# Every assertion runs the service once and compares stdout, stderr and
# status against goldens/fetch.json; the run stamps in the fetch object are
# normalised, because two runs cannot share them.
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
  unset FETCH_RUNS FETCH_KEYS FETCH_MODELS FETCH_LLM_BASE_URL
}

FETCH_GOLDEN="$AGENT/custom-tooling/test/goldens/fetch.json"
fetch_slug() { printf '%s' "$1" | tr -cs 'A-Za-z0-9' '-' | sed 's/^-*//;s/-*$//'; }
# Blank this run's tmp dir, stub addresses and port, which differ per run.
fetch_normalize() {
  sed -e "s|$FTMP|__FTMP__|g" -e "s|$FBASE|__FBASE__|g" -e "s|$FLOCAL|__FLOCAL__|g" \
      -e "s|$FPORT|__FPORT__|g" -e "s|$FGLOBAL|__FGLOBAL__|g" "$1"
}
fetch_golden() {
  local name="$1" code="$2" out_file="$3" err_file="$4"
  fetch_normalize "$out_file" >"$FTMP/g.out"
  fetch_normalize "$err_file" >"$FTMP/g.err"
  local mode=check
  [ -n "${CT_RECORD_GOLDEN:-}" ] && mode=record
  if node "$CT_GOLDEN_PY" "$mode" "$FETCH_GOLDEN" "fetch-$(fetch_slug "$name")" "$code" "$FTMP/g.out" "$FTMP/g.err" >"$FTMP/g.log" 2>&1; then
    pass "$name"
  else
    fail "$name" "$(head -4 "$FTMP/g.log" | tr '\n' ' ')"
  fi
}

FSTUB="$AGENT/custom-tooling/test/stubs/fetch-server.ts"
printf '200:stub answer\n' >"$FTMP/llm.out"
: >"$FTMP/llm.log"
FETCH_STUB_LLM="$FTMP/llm.out" FETCH_STUB_LLM_LOG="$FTMP/llm.log" \
  node "$FSTUB" 0 >"$FTMP/port" 2>"$FTMP/stub.log" &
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

export CUSTOM_TOOLING_STATE_DIR="$FTMP/state"
export FETCH_RUNS="$FTMP/runs"
export FETCH_KEYS="$FTMP/keys.env"
export FETCH_MODELS="$FTMP/models"
export FETCH_LLM_BASE_URL="http://127.0.0.1:$FPORT/llm"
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

# One run against the frozen answer.
fcheck() {
  local _name="$1"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$_name" ]; then return 0; fi

  shift
  local _code
  "$CLI" fetch "$@" >"$FTMP/ts.out" 2>"$FTMP/ts.err"
  _code=$?
  fetch_golden "$_name" "$_code" "$FTMP/ts.out" "$FTMP/ts.err"
}

# The same, with the one field two runs cannot share blanked first.
fstamp() {
  sed -E 's/^ "fetched_at": .*/ "fetched_at": "STAMP"/' "$1"
}
# A shared --out keeps text_file identical and under this run's tmp dir,
# which fetch_normalize blanks.
fcheck_json() {
  local _name="$1"
  if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "$_name" ]; then return 0; fi

  shift
  local _code
  case " $* " in
  *" --out "*) ;;
  *) set -- "$@" --out "$FTMP/jout" ;;
  esac
  rm -rf "$FTMP/jout"
  "$CLI" fetch "$@" >"$FTMP/ts.out" 2>"$FTMP/ts.err"
  _code=$?
  fstamp "$FTMP/ts.out" >"$FTMP/ts.norm"
  fetch_golden "$_name" "$_code" "$FTMP/ts.norm" "$FTMP/ts.err"
}

# The command line surface, independent of the network. Help and pure
# formatter refusals are sampled once (one help, two refusals); the address
# guards and the flag-combination refusals below are behaviour, kept.
fcheck "fetch --help" --help
fcheck "fetch no url" 
fcheck "fetch unknown flag" --bogus
fcheck "fetch non-http url" "ftp://example.com/x"
fcheck "fetch loopback url" "$FLOCAL/article"
fcheck "fetch private url" "http://10.1.2.3/"
fcheck "fetch unresolvable url" "https://nothing.invalid/"
fcheck "fetch negative-number url" -5
fcheck "fetch end of options" -- --json

if [ -z "$FBASE" ]; then
  # A green skip would hide a read that never happened, so this is loud: the
  # suite needs a globally-scoped address on the host to exercise the rule.
  fail "fetch reads need a globally-scoped address on this host" "none found; the read assertions did not run"
  fcleanup
  return 0
fi

# The plain path: the article, its chrome dropped, the same bytes twice.
fcheck "fetch plain read" "$FBASE/article"
fcheck_json "fetch plain read --json" "$FBASE/article" --json
fcheck "fetch stdout is the text only" "$FBASE/article" --query "Building the image"
fcheck "fetch percent-encodes a non-ASCII path" "$FBASE/köln"
fcheck "fetch percent-encodes a space" "$FBASE/a b"
fcheck_json "fetch follows a redirect" "$FBASE/hop" --json
fcheck_json "fetch json body as it is" "$FBASE/json" --json
fcheck_json "fetch text body as it is" "$FBASE/text" --json
fcheck_json "fetch short page" "$FBASE/short" --json

# A redirect chain that ends private, on both paths.
fcheck "fetch redirect to private" "$FBASE/bounce"
fcheck_json "fetch redirect to private --json" "$FBASE/bounce" --json
fcheck "fetch redirect loop" "$FBASE/loop"

# A page that looks like a shell: the note on stderr and in the object.
fcheck "fetch shell note on stderr" "$FBASE/shell"
fcheck_json "fetch shell note in the object" "$FBASE/shell" --json
fcheck_json "fetch javascript shell note" "$FBASE/jsshell" --json

# Refusals that come from the page.
fcheck "fetch pdf refused" "$FBASE/pdf"
fcheck "fetch empty page refused" "$FBASE/empty"
fcheck "fetch 403 refused" "$FBASE/blocked"
fcheck "fetch 404 refused" "$FBASE/missing"
fcheck "fetch long reason is one line" "$FBASE/noisy"
fcheck "fetch --out dir" "$FBASE/article" --out "$FTMP/out"
if [ -n "${CUSTOM_TOOLING_CASE:-}" ] && [ "$CUSTOM_TOOLING_CASE" != "fetch --out dir" ]; then
  :
elif [ -f "$FTMP/out/text.md" ]; then pass "fetch wrote text.md"; else fail "fetch text.md" "no file"; fi

# --query: keyword fallback with no key, then the model, then a refused key.
export FETCH_KEYS="$FTMP/keys-none.env"
fcheck_json "fetch query keyword fallback" "$FBASE/article" --query "Building the image" --json
fcheck_json "fetch query keyword miss" "$FBASE/article" --query "zzzz" --json
fcheck_json "fetch query empty" "$FBASE/article" --query "   " --json
export FETCH_KEYS="$FTMP/keys.env"

printf 'opencode-go/fake-free\n' >"$FETCH_MODELS"
fcheck_json "fetch query answers from the model" "$FBASE/article" --query "Building" --json
# The request body, headers and path, with the one thing two runs cannot share
# (the per-run session id) blanked on both sides.
fnoise() { sed -E 's/"session": "[0-9a-f-]+"/"session": "UUID"/' "$1"; }
: >"$FTMP/llm.log"
"$CLI" fetch "$FBASE/article" --query "Building" --json >/dev/null 2>&1
fnoise "$FTMP/llm.log" >"$FTMP/llm-ts.log"
fetch_golden "fetch model request" 0 "$FTMP/llm-ts.log" "/dev/null"

printf '401:' >"$FTMP/llm.out"
fcheck_json "fetch query refused key" "$FBASE/article" --query "Building" --json
printf '200:' >"$FTMP/llm.out"
fcheck_json "fetch query empty answer" "$FBASE/article" --query "Building" --json
printf '200:stub answer\n' >"$FTMP/llm.out"
mv "$FETCH_MODELS" "$FTMP/models.gone"
fcheck_json "fetch query no models" "$FBASE/article" --query "Building" --json
mv "$FTMP/models.gone" "$FETCH_MODELS"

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
