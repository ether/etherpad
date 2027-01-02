#!/bin/bash
set -euo pipefail

# Specify the path to your package.json file
PACKAGE_JSON_PATH="./src/package.json"

# Check if the file exists
if [ ! -f "$PACKAGE_JSON_PATH" ]; then
    echo "Error: package.json not found in the specified path."
    exit 1
fi

# Read the version from package.json into a variable
VERSION=$(jq -r '.version' "$PACKAGE_JSON_PATH")

# If these tags ship trusted signing keys, refuse to push tags they don't sign.
ALLOWED_SIGNERS_PATH="src/node/updater/allowed_signers"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

# True when the given commit carries an allowed_signers file with at least one
# key line (comments don't count).
has_key_lines() {
    local source="$1" file="$WORK_DIR/probe"
    git show "$source:$ALLOWED_SIGNERS_PATH" > "$file" 2>/dev/null || return 1
    grep -qvE '^[[:space:]]*(#|$)' "$file"
}

for T in "$VERSION" "v$VERSION"; do
    # Trust only the keys listed by the tag's own tree, never the working copy,
    # and SSH signatures only: a GPG signature from any key in this maintainer's
    # keyring must not pass.
    SIGNERS="$WORK_DIR/allowed-signers-$T"
    if ! git show "refs/tags/$T^{commit}:$ALLOWED_SIGNERS_PATH" > "$SIGNERS" 2>/dev/null; then
        continue
    fi
    if ! has_key_lines "refs/tags/$T^{commit}"; then
        continue
    fi
    if ! git -c gpg.ssh.allowedSignersFile="$SIGNERS" \
              -c gpg.program=false -c gpg.x509.program=false \
         verify-tag -- "refs/tags/$T"; then
        echo "Error: tag $T is not signed with a key listed in $ALLOWED_SIGNERS_PATH." >&2
        echo "Use bin/sign-release-tags.sh <version> <private-key-file> instead of pushing by hand." >&2
        exit 1
    fi
done

# --atomic: if any ref is rejected (e.g. by branch protection), push none of
# them and fail the job instead of shipping a tag with develop left behind.
git push --atomic origin master develop "$VERSION" "v$VERSION"
(cd ../ether.github.com && git push)
