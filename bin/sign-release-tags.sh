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
