#!/usr/bin/env bash
# Tests bin/checkPrTemplate.sh against a set of pull request descriptions.
# Exits non-zero if any case gives the wrong result.

set -uo pipefail

MY_DIR=$(cd "${0%/*}" && pwd -P) || exit 1
CHECKER="${MY_DIR}/checkPrTemplate.sh"

SECTION='### UI changes

- [ ] This PR doesn'"'"'t add or change anything users see or interact with.
- [ ] This PR changes the UI, and I clicked through it myself in a browser and I'"'"'m happy with the UI/UX.'

failures=0

# run <name> <expected exit status> <body>
run() {
  local name=$1 expected=$2 body=$3 actual
  PR_BODY="$body" bash "$CHECKER" >/dev/null 2>&1
  actual=$?
  if [ "$actual" -eq "$expected" ]; then
    echo "ok   - $name"
  else
    echo "FAIL - $name (expected exit $expected, got $actual)"
    failures=$((failures + 1))
  fi
}

run "first box ticked" 0 '### UI changes

- [x] This PR doesn'"'"'t add or change anything users see or interact with.
- [ ] This PR changes the UI, and I clicked through it myself in a browser.'

run "second box ticked" 0 "$(printf '%s\n' "$SECTION" \
  | sed "s/^- \[ \] This PR changes/- [x] This PR changes/")"

run "both boxes ticked" 1 "$(printf '%s\n' "$SECTION" \
  | sed 's/^- \[ \]/- [x]/')"

run "no box ticked" 1 "$SECTION"

run "section deleted" 1 "Just a description of my change."

run "empty body" 1 ""

run "ticked box only inside an HTML comment" 1 '<!--
'"$SECTION"'
-->

A description without any checkbox.'

run "* [X] style with capital X" 0 '* [ ] This PR doesn'"'"'t add or change anything users see or interact with.
* [X] This PR changes the UI, and I clicked through it myself in a browser.'

run "Windows line endings" 0 "$(printf '%s\r\n%s\r\n' \
  '- [x] This PR doesn'"'"'t add or change anything users see or interact with.' \
  '- [ ] This PR changes the UI, and I clicked through it myself in a browser.')"

if [ "$failures" -ne 0 ]; then
  echo "$failures case(s) failed."
  exit 1
fi

echo "All cases passed."
