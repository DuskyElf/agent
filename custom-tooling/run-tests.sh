#!/bin/sh
# Run the custom-tooling shell suite (test.sh) in a fresh temporary state
# directory, and exit with the suite's exit code.
#
# An optional first argument names the suites to run and skips the main
# body, as the old test script did. CUSTOM_TOOLING_SUITES names the suites
# when no argument is given.
set -u

dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

state_dir=$(mktemp -d)
trap 'rm -rf "$state_dir"' EXIT
export TMPDIR=/tmp

if [ -n "${1:-}" ]; then
  export CUSTOM_TOOLING_SKIP_BODY="${CUSTOM_TOOLING_SKIP_BODY:-1}"
fi

CUSTOM_TOOLING_REPO=$(dirname -- "$dir") \
CUSTOM_TOOLING_STATE_DIR="$state_dir" \
CUSTOM_TOOLING_SUITES="${1:-${CUSTOM_TOOLING_SUITES:-}}" \
  sh "$dir/test.sh"
code="$?"
exit "$code"
