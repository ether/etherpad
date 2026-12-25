#!/usr/bin/env bash
# Checks that a pull request description ticks exactly one of the two boxes in
# the "### UI changes" section of .github/PULL_REQUEST_TEMPLATE.md.
#
# The description is read from the PR_BODY environment variable only, so this
# script never has to interpolate user-controlled text into a shell command.
#
# Exit status: 0 = the description is fine, 1 = it is not.

set -uo pipefail

# The two boxes, matched by a short phrase that is unique within the template.
BOX_A_PHRASE="doesn't add or change anything users see"
BOX_B_PHRASE="I clicked through it myself"

fail() {
  echo "::error::$1 Restore the \"### UI changes\" section from .github/PULL_REQUEST_TEMPLATE.md and tick exactly one of its two boxes. Editing the pull request description re-runs this check." >&2
  exit 1
}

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

if [ "$((presentA + presentB))" -eq 0 ]; then
  fail "The pull request description has no \"### UI changes\" section."
fi

if [ "$((tickedA + tickedB))" -eq 0 ]; then
  fail "Neither box in the \"### UI changes\" section is ticked."
fi

if [ "$((tickedA + tickedB))" -gt 1 ]; then
  fail "Both boxes in the \"### UI changes\" section are ticked."
fi

exit 0
