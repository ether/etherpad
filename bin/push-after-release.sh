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

# If this release ships trusted signing keys, refuse to push unsigned tags.
ALLOWED_SIGNERS_PATH="src/node/updater/allowed_signers"
has_key_lines() {
    git show "HEAD:$ALLOWED_SIGNERS_PATH" 2>/dev/null | grep -qvE '^[[:space:]]*(#|$)'
}
if has_key_lines; then
    for T in "$VERSION" "v$VERSION"; do
        if ! git -c gpg.ssh.allowedSignersFile="$ALLOWED_SIGNERS_PATH" verify-tag -- "refs/tags/$T"; then
            echo "Error: tag $T is not signed with a key listed in $ALLOWED_SIGNERS_PATH." >&2
            echo "Use bin/sign-release-tags.sh <version> <private-key-file> instead of pushing by hand." >&2
            exit 1
        fi
    done
fi

# --atomic: if any ref is rejected (e.g. by branch protection), push none of
# them and fail the job instead of shipping a tag with develop left behind.
git push --atomic origin master develop "$VERSION" "v$VERSION"
(cd ../ether.github.com && git push)
