#!/bin/sh
# Run the custom-tooling suite first, then the root check.
# Both stages always run. The script exits nonzero if either stage
# failed, so the suite result stays visible even while the check is red.
#
# Any argument goes to custom-tooling/run-tests.sh. It names the suites
# to run and skips the main body. See that file.
set -u

cd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"

fail=0

printf '\n==> custom-tooling suite\n'
if sh custom-tooling/run-tests.sh "$@"; then
  printf 'ok: custom-tooling suite\n'
else
  code="$?"
  printf 'FAILED: custom-tooling suite (exit %d)\n' "$code"
  fail=1
fi

printf '\n==> root check\n'
if sh scripts/check.sh; then
  printf 'ok: root check\n'
else
  code="$?"
  printf 'FAILED: root check (exit %d)\n' "$code"
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  printf '\ntest: FAILED\n'
else
  printf '\ntest: ok\n'
fi
exit "$fail"
