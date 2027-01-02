#!/usr/bin/env bash
# Checks a pull request description against the "### UI changes" section of
# .github/PULL_REQUEST_TEMPLATE.md.
#
# The rule: when the pull request changes user-interface files, the second box
# ("I clicked through it myself") must be ticked. When it does not change any
# UI file, nothing is required and the check passes.
#
# Inputs come from the environment only, so this script never has to
# interpolate user-controlled text into a shell command:
#   PR_BODY             the pull request description
#   CHANGED_FILES_FILE  path to a file listing one changed filename per line
#
# Exit status: 0 = fine, 1 = not fine.

set -uo pipefail

# ---------------------------------------------------------------------------
# Which files count as UI changes. Keep these lists in sync by hand.
# ---------------------------------------------------------------------------
# A changed file counts as UI when it matches one of these globs:
UI_PATTERNS=(
  'src/static/*'
  'src/templates/*'
  'admin/*'
  'ui/*'
)
# ... plus these exact paths:
UI_EXACT_PATHS=(
  'src/locales/en.json'
)
# Test files are never UI, wherever they live:
TEST_GLOBS=(
  'src/tests/*'
  'admin/tests/*'
  'ui/tests/*'
  '*.test.ts'
  '*.test.tsx'
  '*.spec.ts'
  '*.spec.tsx'
)
# ---------------------------------------------------------------------------

BOX_A_PHRASE="doesn't add or change anything users see"
BOX_B_PHRASE="I clicked through it myself"

fail() {
  echo "::error::$1 Restore the \"### UI changes\" section from .github/PULL_REQUEST_TEMPLATE.md, click through the change in a browser and tick the second box (\"I clicked through it myself\"). Editing the pull request description re-runs this check." >&2
  exit 1
}

isTestFile() {
  local f=$1 g
  for g in "${TEST_GLOBS[@]}"; do
    # shellcheck disable=SC2254
    case $f in $g) return 0 ;; esac
  done
  return 1
}

isUiFile() {
  local f=$1 g p
  for p in "${UI_EXACT_PATHS[@]}"; do
    [ "$f" = "$p" ] && return 0
  done
  for g in "${UI_PATTERNS[@]}"; do
    # shellcheck disable=SC2254
    case $f in $g|"$g"/*) return 0 ;; esac
  done
  return 1
}

changedFilesFile=${CHANGED_FILES_FILE-}
if [ -z "$changedFilesFile" ]; then
  fail "CHANGED_FILES_FILE is not set, so the changed files of this pull request are unknown."
fi
if [ ! -f "$changedFilesFile" ]; then
  fail "CHANGED_FILES_FILE ($changedFilesFile) does not exist, so the changed files of this pull request are unknown."
fi

# Collect the UI files that were actually changed (tests excluded).
uiFiles=()
while IFS= read -r line; do
  f=$(printf '%s' "$line" | tr -d '\r')
  [ -z "$f" ] && continue
  isTestFile "$f" && continue
  isUiFile "$f" && uiFiles+=("$f")
done < "$changedFilesFile"

if [ "${#uiFiles[@]}" -eq 0 ]; then
  echo "No UI change was found in this pull request, so no \"### UI changes\" box is needed."
  exit 0
fi

body=${PR_BODY-}

# Drop everything inside HTML comments (the template carries a comment block),
# so a commented-out example can never count as a ticked box. Comments may span
# several lines. Strip Windows line endings too.
stripped=$(printf '%s\n' "$body" | tr -d '\r' | awk '
  BEGIN { incomment = 0 }
  {
    line = $0
    out = ""
    while (length(line) > 0) {
      if (!incomment) {
        start = index(line, "<!--")
        if (start == 0) { out = out line; break }
        out = out substr(line, 1, start - 1)
        line = substr(line, start + 4)
        end = index(line, "-->")
        if (end == 0) { incomment = 1; line = "" } else { line = substr(line, end + 3) }
      } else {
        end = index(line, "-->")
        if (end == 0) { line = "" } else { incomment = 0; line = substr(line, end + 3) }
      }
    }
    print out
  }
')

# A box counts as ticked when a line starts with an optional indent, a "-" or
# "*", a "[x]" or "[X]", and then mentions the phrase.
countTicked() {
  printf '%s\n' "$stripped" \
    | grep -Ec "^[[:space:]]*[-*][[:space:]]*\[[xX]\].*$1" || true
}

countPresent() {
  printf '%s\n' "$stripped" \
    | grep -Ec "^[[:space:]]*[-*][[:space:]]*\[[ xX]\].*$1" || true
}

tickedA=$(countTicked "$BOX_A_PHRASE")
tickedB=$(countTicked "$BOX_B_PHRASE")
presentA=$(countPresent "$BOX_A_PHRASE")
presentB=$(countPresent "$BOX_B_PHRASE")

# Up to ten of the UI files that triggered this check.
fileList=""
n=0
for f in "${uiFiles[@]}"; do
  if [ "$n" -lt 10 ]; then
    fileList="$fileList $f"
  elif [ "$n" -eq 10 ]; then
    fileList="$fileList ..."
  fi
  n=$((n + 1))
done

if [ "$((presentA + presentB))" -eq 0 ]; then
  fail "This pull request changes UI files ($fileList) but its description has no \"### UI changes\" section."
fi

if [ "$tickedB" -eq 0 ]; then
  if [ "$tickedA" -gt 0 ]; then
    fail "This pull request changes UI files ($fileList), so ticking \"This PR doesn't add or change anything users see or interact with.\" does not count."
  fi
  fail "This pull request changes UI files ($fileList) but the \"I clicked through it myself\" box is not ticked."
fi

exit 0
