#!/usr/bin/env bash
set -euo pipefail

# Sign the two release tags with an SSH key and verify them twice.
#
# Usage: bin/sign-release-tags.sh <version> <private-key-file>
# Run from the etherpad repository root, with both release tags already
# created (bin/release.ts does that) but nothing pushed yet.
#
# Check 1 verifies against src/node/updater/allowed_signers of the released
# commit. Check 2 verifies against the file of the PREVIOUS release, because
# installs check signatures with the file of the version they currently run.
# Together they catch a key rotation where the new key was not shipped first.
#
# A release whose allowed_signers key lines differ from the previous release's
# is refused unless ALLOW_SIGNERS_CHANGE=true. That covers the bootstrap
# release (first keys added) and any deliberate key change.

VERSION="${1:-}"
KEY_FILE="${2:-}"
if [ -z "$VERSION" ] || [ -z "$KEY_FILE" ]; then
  echo "usage: $0 <version> <private-key-file>" >&2
  exit 2
fi
if [ ! -r "$KEY_FILE" ]; then
  echo "sign-release-tags: private key file '$KEY_FILE' is not readable" >&2
  exit 2
fi

ALLOWED_SIGNERS_PATH="src/node/updater/allowed_signers"

WORK_DIR="$(mktemp -d)"
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT

# Re-create the tag signed on the same commit, with the same message.
sign_tag() {
  local tag="$1"
  local commit
  commit="$(git rev-parse --verify "refs/tags/$tag^{commit}")"
  git -c gpg.format=ssh -c user.signingkey="$KEY_FILE" \
    tag -f -s -m "$tag" "$tag" "$commit"
}

# verify_tag <tag> <commit-ish for allowed_signers> <label>
verify_tag() {
  local tag="$1" source="$2" label="$3"
  local file="$WORK_DIR/allowed-signers-$label"
  if ! git show "$source:$ALLOWED_SIGNERS_PATH" > "$file" 2>/dev/null; then
    echo "sign-release-tags: no $ALLOWED_SIGNERS_PATH in $source ($label)" >&2
    return 1
  fi
  if ! git -c gpg.ssh.allowedSignersFile="$file" verify-tag -- "refs/tags/$tag"; then
    echo "sign-release-tags: tag $tag does not verify against $label allowed signers" >&2
    return 1
  fi
}

# True when the given commit carries an allowed_signers file with at least one
# key line (comments don't count).
has_keys() {
  local source="$1" file="$WORK_DIR/probe"
  git show "$source:$ALLOWED_SIGNERS_PATH" > "$file" 2>/dev/null || return 1
  grep -qvE '^[[:space:]]*(#|$)' "$file"
}

# The key lines of allowed_signers at a commit, normalised and sorted. A
# missing file counts as no keys. Comments and blank lines are ignored.
key_lines() {
  local source="$1"
  { git show "$source:$ALLOWED_SIGNERS_PATH" 2>/dev/null || true; } \
    | { grep -vE '^[[:space:]]*(#|$)' || true; } \
    | sed 's/[[:space:]]\{1,\}/ /g; s/^ //; s/ $//' \
    | sort -u
}

RELEASE_COMMIT="$(git rev-parse --verify "refs/tags/$VERSION^{commit}")"

# Gate on changes to the trusted keys: someone who can push to develop could
# otherwise add their own key line and have the next routine release sign with
# it, which every later install would then trust.
PREV_RELEASE="$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$RELEASE_COMMIT^" 2>/dev/null || true)"
if [ -z "$PREV_RELEASE" ]; then
  # Fail closed: the commit graph comes from a bundle built by another job, so
  # a missing previous release may mean the history was shaped to hide one.
  if [ "${ALLOW_SIGNERS_CHANGE:-}" != "true" ]; then
    echo "sign-release-tags: no previous release found for $VERSION; refusing to sign" >&2
    echo "sign-release-tags: set ALLOW_SIGNERS_CHANGE=true only for the bootstrap release" >&2
    exit 1
  fi
  echo "sign-release-tags: ALLOW_SIGNERS_CHANGE=true, no previous release found; skipping the checks"
else
  NEW_KEYS="$(key_lines "$RELEASE_COMMIT")"
  OLD_KEYS="$(key_lines "$PREV_RELEASE")"
  if [ "$NEW_KEYS" != "$OLD_KEYS" ]; then
    echo "sign-release-tags: allowed_signers key lines changed since $PREV_RELEASE:" >&2
    diff -u <(printf '%s\n' "$OLD_KEYS") <(printf '%s\n' "$NEW_KEYS") >&2 || true
    if [ "${ALLOW_SIGNERS_CHANGE:-}" != "true" ]; then
      echo "sign-release-tags: refusing to release a key change without ALLOW_SIGNERS_CHANGE=true" >&2
      exit 1
    fi
    echo "sign-release-tags: ALLOW_SIGNERS_CHANGE=true, allowing the key change"
  fi
fi

for TAG in "$VERSION" "v$VERSION"; do
  sign_tag "$TAG"
done

for TAG in "$VERSION" "v$VERSION"; do
  COMMIT="$(git rev-parse --verify "refs/tags/$TAG^{commit}")"

  # Check 1: the released tree trusts this key.
  verify_tag "$TAG" "$COMMIT" "released"

  # Check 2: the previous release also trusts it, unless this is the bootstrap
  # release (no allowed_signers file, or none with keys yet).
  PREV=""
  if PREV="$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$COMMIT^" 2>/dev/null)"; then
    if has_keys "$PREV"; then
      verify_tag "$TAG" "$PREV" "previous release ($PREV)"
    else
      echo "sign-release-tags: note: previous release $PREV has no trusted keys; skipping the previous-release check"
    fi
  else
    echo "sign-release-tags: note: no previous release found; skipping the previous-release check"
  fi
done

echo "sign-release-tags: $VERSION and v$VERSION are signed and verified"
