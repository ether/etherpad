#!/bin/sh
#
# Checks which folder the installers install into. git is real; node and
# pnpm are stubs, so no dependencies are downloaded and nothing is built.
#
# Usage:
#   sh bin/installer.test.sh          # bin/installer.sh
#   sh bin/installer.test.sh pwsh     # bin/installer.ps1 under PowerShell 7

# The check expressions are eval'd later, so they are single-quoted on purpose.
# shellcheck disable=SC2016

set -eu

BIN=$(cd "$(dirname "$0")" && pwd)
if [ "${1:-sh}" = pwsh ]; then
  RUNNER='pwsh'; SCRIPT="$BIN/installer.ps1"
else
  RUNNER='sh'; SCRIPT="$BIN/installer.sh"
fi
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# Stub node (reports v24) and pnpm (does nothing).
mkdir -p "$WORK/stubs"
printf '#!/bin/sh\nif [ "$1" = --version ]; then echo v24.0.0; else echo 24; fi\n' >"$WORK/stubs/node"
printf '#!/bin/sh\nexit 0\n' >"$WORK/stubs/pnpm"
chmod +x "$WORK/stubs/node" "$WORK/stubs/pnpm"

# A tiny local repo stands in for github.com/ether/etherpad.
REPO="$WORK/repo"
git init -q -b master "$REPO"
echo 'var/' >"$REPO/.gitignore"
git -C "$REPO" add .gitignore
git -C "$REPO" -c user.name=t -c user.email=t@example.invalid \
  commit -q -m init

fail=0
run_case() {
  name=$1; shift
  if ! out=$(cd "$CASE" && env PATH="$WORK/stubs:$PATH" NO_COLOR=1 \
      ETHERPAD_REPO="$REPO" "$@" "$RUNNER" "$SCRIPT" 2>&1); then
    printf 'FAIL %s: installer exited non-zero\n%s\n' "$name" "$out"
    fail=1
    return 1
  fi
}
check() {
  if eval "$2"; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n%s\n' "$1" "$out"; fail=1; fi
}

# 1. Fresh directory: installs into ./etherpad.
CASE="$WORK/fresh"; mkdir -p "$CASE"
if run_case fresh; then
  check 'fresh dir installs into ./etherpad' '[ -d "$CASE/etherpad/.git" ] && [ ! -e "$CASE/etherpad-lite" ]'
  check 'fresh dir prints no legacy note' '! printf "%s" "$out" | grep -q "etherpad-lite"'
fi

# 2. Existing ./etherpad-lite install: keeps using it and says so.
CASE="$WORK/legacy"; mkdir -p "$CASE"
git clone -q "$REPO" "$CASE/etherpad-lite"
mkdir -p "$CASE/etherpad-lite/var"
echo keep >"$CASE/etherpad-lite/var/data"
if run_case legacy; then
  check 'existing etherpad-lite is reused' '[ ! -e "$CASE/etherpad" ]'
  check 'existing etherpad-lite keeps its data' '[ "$(cat "$CASE/etherpad-lite/var/data")" = keep ]'
  check 'legacy note is printed once' '[ "$(printf "%s\n" "$out" | grep -c "existing .[/\\]etherpad-lite install")" = 1 ]'
fi

# 3. Both folders exist: ./etherpad wins.
CASE="$WORK/both"; mkdir -p "$CASE"
git clone -q "$REPO" "$CASE/etherpad-lite"
git clone -q "$REPO" "$CASE/etherpad"
if run_case both; then
  check 'both folders: ./etherpad is used' 'printf "%s" "$out" | grep -q "installed in etherpad\$"'
  check 'both folders: no legacy note' '! printf "%s" "$out" | grep -q "existing .[/\\]etherpad-lite install"'
fi

# 4. ETHERPAD_DIR set: always wins, even next to ./etherpad-lite.
CASE="$WORK/custom"; mkdir -p "$CASE"
git clone -q "$REPO" "$CASE/etherpad-lite"
if run_case custom ETHERPAD_DIR=mypad; then
  check 'ETHERPAD_DIR is used' '[ -d "$CASE/mypad/.git" ] && [ ! -e "$CASE/etherpad" ]'
  check 'ETHERPAD_DIR: no legacy note' '! printf "%s" "$out" | grep -q "existing .[/\\]etherpad-lite install"'
fi

exit "$fail"
