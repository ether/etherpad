# Security Policy

## Reporting a Vulnerability

Please report security problems privately on GitHub: [Report a vulnerability](https://github.com/ether/etherpad/security/advisories/new).

If you do not have a GitHub account, email contact@etherpad.org instead.

## Supported versions

Only the [latest Etherpad release](https://github.com/ether/etherpad/releases/latest) receives security fixes. Fixes are **not** backported to older release lines, so any version other than the latest is exposed to every published issue whose code exists in it. The complete list of published advisories is available at https://github.com/ether/etherpad/security/advisories.

Etherpad **1.x** and **2.x** are **end of life**. They no longer receive security fixes and will never do so. Administrators running these lines should upgrade; upgrading to the latest release is the only way to get the fixes.

### Upgrading

Back up your database and `settings.json` before you start, and check that your installed plugins are still maintained. For git installs, follow the upgrade instructions in the README: https://github.com/ether/etherpad#upgrade-etherpad — pull the current source, check out the latest release tag, run `./bin/run.sh` once, then restart your service. Docker users should pull the current image: see https://github.com/ether/etherpad/blob/develop/doc/docker.md.

### Staying up to date

Recent releases include a built-in update checker controlled by the `updates.tier` setting in `settings.json`. The default `"notify"` tier shows administrators an update banner in the admin UI and pad users a notice when a newer release exists, while `"manual"`, `"auto"` and `"autonomous"` offer progressively more automated application of updates. Details are in https://github.com/ether/etherpad/blob/develop/doc/admin/updates.md.
