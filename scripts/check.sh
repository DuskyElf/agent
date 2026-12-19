#!/bin/sh
# Run every check stage on every invocation and report each one.
# The script exits nonzero if any stage failed, and zero only if all pass.
# It does not stop at the first failure, so a red stage cannot hide the
# later stages.
set -u

cd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"

fail=0

stage() {
  name="$1"
  shift
  printf '\n==> %s\n' "$name"
  if "$@"; then
    printf 'ok: %s\n' "$name"
  else
    code="$?"
    printf 'FAILED: %s (exit %d)\n' "$name" "$code"
    fail=1
  fi
}

stage "tsc custom-tooling" ./node_modules/.bin/tsc -p custom-tooling/tsconfig.json
stage "tsc custom-tooling tests" ./node_modules/.bin/tsc -p custom-tooling/test/tsconfig.json
stage "tsc extensions" ./node_modules/.bin/tsc -p extensions/tsconfig.json
stage "tsc orca extensions" ./node_modules/.bin/tsc -p extensions/tsconfig.orca.json
stage "eslint" ./node_modules/.bin/eslint \
  "custom-tooling/**/*.ts" \
  "extensions/**/*.ts" \
  "custom-tooling/bin/custom-tooling"

if [ "$fail" -ne 0 ]; then
  printf '\ncheck: FAILED\n'
else
  printf '\ncheck: ok\n'
fi
exit "$fail"
