# Security

## Report a vulnerability

Please report security problems privately on GitHub:
[Report a vulnerability](https://github.com/ether/etherpad/security/advisories/new).

If you do not have a GitHub account, email
[contact@etherpad.org](mailto:contact@etherpad.org) instead.

Please do not open a public issue or pull request for a security problem. Tell
us which version you tested, what you did and what happened. We will reply
and work with you on a fix, and we credit reporters in the advisory unless they
would rather not be named.

## Supported versions

Only the
[latest Etherpad release](https://github.com/ether/etherpad/releases/latest)
receives security fixes. Fixes are not backported to older release lines, so
any other version is exposed to every published issue whose code exists in it.

Etherpad 1.x and 2.x are end of life. They no longer receive security fixes and
never will. If you still run one of them, upgrade.

## Advisories

Published security advisories are listed on GitHub:
<https://github.com/ether/etherpad/security/advisories>.

Each release also lists its security fixes under a **Security** heading in the
[release notes](https://github.com/ether/etherpad/releases) and in the
[CHANGELOG](https://github.com/ether/etherpad/blob/develop/CHANGELOG.md).

## Keep your instance updated

Upgrading to the latest release is the only way to get security fixes.

- **Back up first.** Copy your database and `settings.json` before you upgrade,
  and check that your plugins are still maintained.
- **apt:** `sudo apt-get update && sudo apt-get upgrade`.
- **Docker:** pull the current image and recreate the container. See the
  [Docker guide](./docker.md).
- **git install:** `master` always holds the latest release. Pull it, then
  follow the
  [upgrade steps in the README](https://github.com/ether/etherpad#upgrade-etherpad).
- **Desktop app:** on Linux and Windows the app offers updates itself. On macOS,
  download the new version from the
  [releases page](https://github.com/ether/etherpad-desktop/releases/latest).

Etherpad can tell you when a new release is out. The `updates.tier` setting in
`settings.json` controls this. `"notify"` shows administrators a banner in the
admin UI; it is the default for Docker and for settings files that do not set
the tier. A `settings.json` created from `settings.json.template` (git installs,
`.deb` and snap) sets `"auto"`: on a git install run by a process supervisor,
signed releases are applied automatically a day after they are found. See
[Etherpad updates](./admin/updates.md).
