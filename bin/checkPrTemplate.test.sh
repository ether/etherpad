#!/usr/bin/env bash
# Tests bin/checkPrTemplate.sh. Exits non-zero if any case gives a wrong result.

set -uo pipefail

here=$(cd "$(dirname "$0")" && pwd)
checker="$here/checkPrTemplate.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

BODY_A="""### UI changes

- [x] This PR doesn't add or change anything users see or interact with.
- [ ] This PR changes the UI, and I clicked through it myself in a browser and I'm happy with the UI/UX."""

BODY_B="""### UI changes

- [ ] This PR doesn't add or change anything users see or interact with.
- [x] This PR changes the UI, and I clicked through it myself in a browser and I'm happy with the UI/UX."""

BODY_NONE="""### UI changes

- [ ] This PR doesn't add or change anything users see or interact with.
- [ ] This PR changes the UI, and I clicked through it myself in a browser and I'm happy with the UI/UX."""

BODY_EMPTY=''
BODY_NO_SECTION='Some description without the section.'
BODY_COMMENT_ONLY="""<!--
- [x] This PR changes the UI, and I clicked through it myself
-->
### UI changes

- [ ] This PR doesn't add or change anything users see or interact with.
- [ ] This PR changes the UI, and I clicked through it myself in a browser."""

BODY_STAR_X="""### UI changes

- [ ] This PR doesn't add or change anything users see or interact with.
* [X] This PR changes the UI, and I clicked through it myself in a browser."""

BODY_CRLF=$(printf '%s\n' "$BODY_B" | awk '{ printf "%s\r\n", $0 }')

UI_FILES="$tmp/ui.txt"
cat > "$UI_FILES" <<'LIST'
src/static/js/pad.js
README.md
LIST

NO_UI_FILES="$tmp/noui.txt"
printf 'docs/readme.md\ntsconfig.json\n' > "$NO_UI_FILES"

TEST_ONLY="$tmp/tests.txt"
printf 'src/tests/frontend/x.spec.ts\nadmin/tests/a.test.ts\n' > "$TEST_ONLY"

EN_JSON="$tmp/en.json"
printf 'src/locales/en.json\n' > "$EN_JSON"

FR_JSON="$tmp/fr.json"
printf 'src/locales/fr.json\n' > "$FR_JSON"

failures=0

# run <name> <expected: pass|fail> <changed-files-file-or-MISSING> <body>
run() {
  local name=$1 expected=$2 files=$3 body=$4 out status
  if [ "$files" = MISSING ]; then
    out=$(PR_BODY="$body" CHANGED_FILES_FILE="$tmp/does-not-exist.txt" bash "$checker" 2>&1)
  else
    out=$(PR_BODY="$body" CHANGED_FILES_FILE="$files" bash "$checker" 2>&1)
  fi
  status=$?
  local actual=fail
  [ "$status" -eq 0 ] && actual=pass
  if [ "$actual" != "$expected" ]; then
    echo "FAIL: $name (expected $expected, got $actual)"
    echo "$out" | sed 's/^/      /'
    failures=$((failures + 1))
  else
    echo "ok:   $name ($actual)"
  fi
}

run "no UI files, empty body" pass "$NO_UI_FILES" "$BODY_EMPTY"
run "no UI files, no section" pass "$NO_UI_FILES" "$BODY_NO_SECTION"
run "UI file, second box ticked" pass "$UI_FILES" "$BODY_B"
run "UI file, first box only" fail "$UI_FILES" "$BODY_A"
run "UI file, none ticked" fail "$UI_FILES" "$BODY_NONE"
run "UI file, section deleted" fail "$UI_FILES" "$BODY_NO_SECTION"
run "UI file, tick only inside HTML comment" fail "$UI_FILES" "$BODY_COMMENT_ONLY"
run "only test files changed" pass "$TEST_ONLY" "$BODY_EMPTY"
run "src/locales/en.json changed, no tick" fail "$EN_JSON" "$BODY_NONE"
run "src/locales/fr.json only" pass "$FR_JSON" "$BODY_EMPTY"
run "UI file, '* [X]' capital X style" pass "$UI_FILES" "$BODY_STAR_X"
run "UI file, CRLF body with second box" pass "$UI_FILES" "$BODY_CRLF"
run "CHANGED_FILES_FILE missing" fail MISSING "$BODY_B"

if [ "$failures" -gt 0 ]; then
  echo "$failures case(s) failed."
  exit 1
fi
echo "All cases passed."
