# Etherpad updates

Etherpad ships with a built-in update subsystem.

- **Tier 1 (notify)** — default for Docker and for settings files that do not set `updates.tier`. A banner appears in the admin UI when a new release is available, and pad users see a dismissable gritter notification if the running version is at least one minor version behind the latest release. No execution.
- **Tier 2 (manual click)** — admins on a git install can click "Apply update" at `/admin/update`. Etherpad drains active sessions, runs `git fetch / checkout / pnpm install / pnpm run build:ui`, and exits with code 75 so a process supervisor restarts it on the new version. Auto-rolls back on failure.
- **Tier 3 (auto with grace window)** — default in `settings.json.template`, so new git installs get it (see [Defaults for new installs](#defaults-for-new-installs)). On a git install, a newly detected release transitions execution state to `scheduled` and is applied after `preApplyGraceMinutes`. During the grace window, `/admin/update` shows a live countdown plus Cancel and Apply now buttons; an admin email (if `adminEmail` is set) fires once per scheduled tag.
- **Tier 4 (autonomous in maintenance window)** — opt-in. Tier 3 + `updates.maintenanceWindow` is required; the scheduler only fires while the wall clock is inside the configured window. Updates detected outside the window queue for the next opening.

## Settings

In `settings.json` (the values below are the built-in defaults, used when a key is missing; `settings.json.template` sets some of them differently, see [Defaults for new installs](#defaults-for-new-installs)):

```jsonc
{
  "updates": {
    "tier": "notify",
    "source": "github",
    "channel": "stable",
    "installMethod": "auto",
    "checkIntervalHours": 6,
    "githubRepo": "ether/etherpad",
    "requireAdminForStatus": false,
    // Tier 2+ knobs (only meaningful at tier "manual" or higher):
    "preApplyGraceMinutes": 0,
    "drainSeconds": 60,
    "rollbackHealthCheckSeconds": 60,
    "diskSpaceMinMB": 500,
    "requireSignature": false,
    "requireSupervisor": false,
    "trustedKeysPath": null,
    "allowedSignersPath": null
  },
  "adminEmail": null,
  // SMTP transport for the admin notification emails. host=null keeps
  // log-only behaviour ("(would send email)"); set host+from to deliver.
  "mail": {
    "host": null,
    "port": 587,
    "secure": false,
    "from": null,
    "auth": null
  }
}
```

| Setting | Default | Notes |
| --- | --- | --- |
| `updates.tier` | `"notify"` (`"auto"` in `settings.json.template`) | One of `"off"`, `"notify"`, `"manual"`, `"auto"`, `"autonomous"`. All tiers are implemented. Higher tiers are silently downgraded if the install method does not allow them (only `"git"` installs can run the write tiers `manual` / `auto` / `autonomous`). |
| `updates.source` | `"github"` | Reserved for future alternative sources. Only `"github"` is implemented. |
| `updates.channel` | `"stable"` | Reserved. Stable releases only. |
| `updates.installMethod` | `"auto"` | One of `"auto"`, `"git"`, `"docker"`, `"npm"`, `"managed"`. Auto-detects via filesystem heuristics. Set explicitly to override. |
| `updates.checkIntervalHours` | `6` | How often to poll GitHub Releases. |
| `updates.githubRepo` | `"ether/etherpad"` | Override for forks. |
| `updates.requireAdminForStatus` | `false` | Lock the `/admin/update/status` endpoint to authenticated admin sessions. Default `false` matches existing Etherpad behavior — `/health` already exposes `releaseId` publicly, and changelog data comes from a public GitHub release. Set `true` to hide the full update payload from non-admins without disabling the updater (`tier: "off"` is the heavier opt-out that removes the endpoints entirely). |
| `updates.preApplyGraceMinutes` | `0` (`1440` in `settings.json.template`) | **Tier 3 only.** Wait this many minutes between detecting a new release and starting the drain so the admin can cancel via `/admin/update`. `0` applies immediately when allowed. Clamped to `[0, 7*24*60]` (one week). Has no effect at tier `"manual"`. |
| `updates.drainSeconds` | `60` | How long to broadcast "restart imminent" announcements to active pads before exiting. T-60 / T-30 / T-10 broadcasts fire automatically at the matching offsets within this window. |
| `updates.rollbackHealthCheckSeconds` | `60` | After a fresh boot post-update, give `/health` this long to come up. If it doesn't, RollbackHandler restores the previous SHA. |
| `updates.diskSpaceMinMB` | `500` | Pre-flight refuses to start an update unless the install volume has at least this many MB free. |
| `updates.requireSignature` | `false` (`true` in `settings.json.template`) | When `true`, refuse updates whose target tag is not an annotated tag signed by a key this install trusts. The updater fetches the target tag into a private namespace, checks it is annotated with a matching name, verifies its signature with `git verify-tag` (SSH signatures against `src/node/updater/allowed_signers`; GPG signatures only when `trustedKeysPath` is set) and then checks out that exact commit. Default `false`: only recent releases are signed, so turning the check on by default would block every Tier 2 update. A later release turns it on for automatic updates. See [Release tag signing](#release-tag-signing). |
| `updates.requireSupervisor` | `false` (`true` in `settings.json.template`) | When `true`, tiers `"auto"` and `"autonomous"` only apply an update when a process supervisor that starts Etherpad again after exit code 75 is detected at boot (see [Process supervisor detection](#process-supervisor-detection)). Without one they act like `"manual"`: the banner shows the update, `policy.reason` in `/admin/update/status` is `no-supervisor`, and a warning is logged at boot. `"manual"` is not affected. |
| `updates.trustedKeysPath` | `null` | GPG keyring location passed to `git verify-tag` via `$GNUPGHOME`. **Setting this is what enables GPG signatures**: with `null`, only SSH signatures are accepted, so a good signature from any key in the service user's default keyring is rejected. Etherpad's own release tags are SSH-signed and need no keyring. Only meaningful when `requireSignature: true`. |
| `updates.allowedSignersPath` | `null` | Allowed-signers file used to check SSH-signed tags (`gpg.ssh.allowedSignersFile`). `null` = `src/node/updater/allowed_signers` from this install. Set it for forks that sign releases with their own key. Only meaningful when `requireSignature: true`. |
| `adminEmail` | `null` | Top-level. Contact for admin notifications. Setting it enables the email nudges below. |
| `mail.host` | `null` | Top-level SMTP host. **`null` keeps log-only behaviour** — notifications are logged as `(would send email)` and never delivered. Set a host (and `mail.from`) to deliver over SMTP via nodemailer. The `nodemailer` dependency is lazy-loaded, so installs that leave `mail.host` unset pay no runtime cost. |
| `mail.port` | `587` | SMTP port. |
| `mail.secure` | `false` | `true` for an implicit-TLS connection (typically port 465); `false` uses STARTTLS upgrade when offered. |
| `mail.from` | `null` | Envelope/From address. **Required for delivery** — if `mail.from` is unset (even with a host) the updater falls back to log-only `(would send email)`. |
| `mail.auth` | `null` | SMTP credentials object `{ "user": "...", "pass": "..." }`, passed through to nodemailer. Leave `null` for unauthenticated relays. |

## Defaults for new installs

`settings.json.template` is copied to `settings.json` when none exists (by `bin/run.sh` / `bin/installDeps.sh`, by the `.deb` package on install and by the snap on first start). From 3.6.0 it sets:

```jsonc
"updates": {
  "tier": "auto",
  "preApplyGraceMinutes": 1440,
  "requireSignature": true,
  "requireSupervisor": true
}
```

What that does depends on the install:

| Install | Result |
| --- | --- |
| git checkout run by systemd (`Restart=on-failure` or `always`), pm2 or supervisord | A new release is applied automatically one day after it is found, if its tag is signed. |
| git checkout run without a detected supervisor (a terminal, `screen`, a plain `pnpm run prod`) | Nothing runs automatically; you get the notify banner. |
| Docker (including the Home Assistant add-on), snap, `.deb` | Nothing changes: the updater can't write to these installs, so it only shows the banner. Docker uses `settings.json.docker`, which keeps `"notify"`. |
| Existing installs | Nothing changes: your `settings.json` is not rewritten, and a file without `updates.tier` still gets `"notify"`. |

To keep the old behaviour, set `"tier": "notify"` (or the `UPDATES_TIER=notify` environment variable). To keep automatic updates but apply them only at night, use `"autonomous"` with a `maintenanceWindow`.

Only the latest release is ever applied, whatever its version number: a minor or major release is applied like a patch release. Before a release that needs an admin to do something, read the release notes during the grace day and press **Cancel** on `/admin/update` if needed.

### Process supervisor detection

The write tiers apply an update by exiting with code 75; without a supervisor that starts Etherpad again, the instance stays down. With `updates.requireSupervisor: true` the updater looks for one at boot and only runs `"auto"` / `"autonomous"` when it finds one:

- **systemd:** `INVOCATION_ID` is set, the unit is read from `/proc/self/cgroup`, and `systemctl show --property=Restart` must return `on-failure` or `always`. systemd's default, `Restart=no`, does not count.
- **pm2:** `pm_id` is set.
- **supervisord:** `SUPERVISOR_ENABLED=1` is set (its default `autorestart=unexpected` restarts on 75 unless you listed 75 in `exitcodes`).

Any check that can't be completed counts as "no supervisor". If yours is not detected (runit, s6, a container restart policy around a git checkout, a shell loop), set `updates.requireSupervisor` to `false`.

## What "outdated" means

- **`minor`** — the running server is at least one minor version behind the latest published release. Patch-only deltas (same major and minor, higher patch) do not fire the notice.

## Email cadence (when `adminEmail` is set)

These are the "nudge" emails sent by the periodic checker when the instance is behind:

| Trigger | First send | Repeat |
| --- | --- | --- |
| Outdated (minor or more behind) detected | Immediate | Every 30 days while still outdated (`SEVERE_INTERVAL`) |
| Up to date | No email | — |

The write tiers also email about **apply outcomes** so admins learn about failures without watching the UI:

| Outcome | When | Dedupe |
| --- | --- | --- |
| `update-preflight-failed` | An auto/autonomous apply was blocked at preflight (e.g. `node-engine-mismatch`, dirty tree, low disk). Subject: *Auto-update to `<tag>` blocked at preflight*. | Deduped on `<outcome>:<targetTag>` — one email per outcome per target tag. |
| `update-rolled-back` | An apply failed mid-flow and Etherpad auto-recovered to the previous version. Subject: *Auto-update to `<tag>` rolled back*. | Deduped on `<outcome>:<targetTag>`. |
| `update-rollback-failed` | **Terminal.** The apply failed *and* the rollback failed — manual intervention required. Subject: *Auto-update FAILED and could not be rolled back — manual intervention required*. | **Always sends**, bypassing dedupe, because the admin must learn about it even if a transient failure shared the same key. |

A different outcome or a different target tag resets the dedupe key and fires a fresh email. Manual (Tier 2) failures surface in the admin UI banner; the outcome emails are tied to the auto/autonomous flows.

If `adminEmail` is unset, the updater never sends mail. The admin UI banner and the pad-side notice still work without it.

SMTP delivery is wired via [nodemailer](https://nodemailer.com/) (lazy-loaded). When `mail.host` and `mail.from` are both set, emails are delivered over SMTP. When either is unset the updater falls back to logging each message as `(would send email)` — the dedupe state still advances correctly, so admins are not bombarded once SMTP is configured. An SMTP send failure is caught and logged (`email send failed: …`) and never disrupts the updater state machine.

## Pad-side notice

Pad users see no version information by default. A dismissable gritter notification appears only when:

- The running server is at least one minor version behind the latest published release (patch-only deltas do not fire), **and**
- The requesting user is the first author of the pad.

The notice auto-fades after 8 seconds and can be dismissed immediately. The public endpoint `/api/version-status` accepts an optional `?padId=<id>` query parameter and returns `{outdated: "minor" | null, isFirstAuthor: boolean}` — it never leaks the running version, so attackers do not gain a fingerprint vector. Results are cached per `(padId, authorId)` for 60 seconds.

## Disabling everything

Set `updates.tier` to `"off"`. The self-updater goes silent — no request to the GitHub Releases API leaves the instance and no banner or badge renders. `GET /api/version-status` is not registered, and the pad client does not request it either: the server sends `clientVars.updateCheck: false`, so the browser's network tab shows no version-status call. Note this does **not** cover the separate legacy version check in `UpdateCheck.ts`, which still fetches `${updateServer}/info.json` until you also set `privacy.updateCheck` to `false` (see [PRIVACY.md](https://github.com/ether/etherpad/blob/develop/PRIVACY.md)).

With the tier off, the admin UI does not request `/admin/update/status` either. It learns the tier from its admin settings socket and shows a notice instead: update notifications are turned off, so you may not hear about security updates. The notice names the setting to change (`updates.tier` in `settings.json`, or the `UPDATES_TIER` environment variable) and links to this page. Admins can dismiss it for the rest of the browser session. To turn update notifications back on, set `updates.tier` to `"notify"` (or a higher tier) and restart Etherpad. If `privacy.updateCheck` is `false`, the admin troubleshooting page says the latest-version check is off instead of showing a latest version.

On Docker / air-gapped installs you can do both without editing `settings.json` inside the image by setting `UPDATES_TIER=off` **and** `PRIVACY_UPDATE_CHECK=false` (add `PRIVACY_PLUGIN_CATALOG=false` to also disable the admin plugin browser's catalogue fetch). See the [Updates & privacy](../docker.md#updates--privacy-offline--air-gapped) table in the Docker docs for the full set of environment variables.

## Privacy

The version check sends no telemetry. Etherpad fetches the public GitHub Releases API (`api.github.com/repos/<repo>/releases/latest`) with `If-None-Match` to be cache-friendly. The only metadata GitHub sees is the same as any other GitHub API client — your IP and a `User-Agent: etherpad-self-update` header. No instance ID, no version, no identifiers travel upstream.

## How install method is detected

`updates.installMethod` defaults to `"auto"`, which uses these heuristics in order:

1. `/.dockerenv` exists → `"docker"`.
2. `.git/` directory present and the install root is writable → `"git"`.
3. `package-lock.json` present and writable → `"npm"`.
4. Otherwise → `"managed"`.

Set the value explicitly if the heuristics get it wrong (e.g., a docker container that bind-mounts a writable git checkout).

Every install method gets the Tier 1 banner. The install method gates whether the write tiers (manual click, auto, autonomous) can run: only `"git"` installs are supported for the write tiers — other methods are silently downgraded to notify.

## Tier 2 — manual click

Tier 2 is opt-in. To enable: set `updates.tier: "manual"` and ensure your install was deployed via git (not docker / npm / managed package).

### Process supervisor is required

Etherpad applies an update by **exiting with code 75** so a process supervisor restarts it. Without a supervisor the instance simply exits and stays down. Common supervisor setups:

- **systemd:** add `Restart=on-failure` + `RestartSec=5` to your unit file.
- **pm2:** the default behaviour restarts on exit.
- **docker:** add `--restart=unless-stopped` (Tier 2 itself is not supported on docker installs anyway, but if you wrap your own image around a git checkout this applies).

### What clicking "Apply update" does

1. **Lock acquire** — `var/update.lock` (PID-based, stale locks reaped automatically).
2. **Pre-flight checks** — install method writable, working tree clean (files the updater itself writes under `var/` — `update.lock`, `update-state.json`, `update-backup/`, `log/` — are ignored), free disk ≥ `diskSpaceMinMB`, `pnpm` on `PATH`, no lock held, target tag exists at the configured remote, signature verifies (if `requireSignature: true`), and the target's Node engine matches the running Node. The Node-engine check runs *after* signature verification (so the `engines.node` range comes from a trusted tag): Etherpad reads `engines.node` from the target tag's `package.json` via `git show <tag>:package.json` and refuses the update via `semver.satisfies` if the running Node does not satisfy it. On failure, state goes to `preflight-failed` with a typed reason; the admin sees a banner and clicks **Acknowledge** to clear it. No filesystem mutation has happened — nothing to roll back.
3. **Drain** — `drainSeconds` window during which T-60 / T-30 / T-10 announcements broadcast to every connected pad and new socket connections are refused. Click **Cancel** during this window to abort cleanly.
4. **Execute** — `git fetch --tags origin`, `git checkout <tag>`, `pnpm install --frozen-lockfile`, `pnpm run build:ui`. Output streams to `var/log/update.log` (rotated 10 MB × 5).
5. **Exit 75** — the supervisor restarts on the new version.
6. **Health check** — RollbackHandler arms a `rollbackHealthCheckSeconds` timer at boot. When `/health` responds 200 (i.e., Etherpad reaches the `RUNNING` state) the timer cancels and the state lands on `verified`.

### Failure modes

| What went wrong | Resulting state | Admin action |
| --- | --- | --- |
| Pre-flight check fails | `preflight-failed` | Click **Acknowledge** after fixing the underlying issue (free up disk, clean working tree, etc.). |
| Target tag requires a newer (or different) Node than the one running | `preflight-failed` (reason `node-engine-mismatch`) | Fails cleanly at preflight with a detail like *"target requires Node >=X, running Y"*. No drain, no `git checkout`, no restart, nothing to roll back — the install is untouched. Upgrade Node to a version that satisfies the target's `engines.node`, then **Acknowledge** and retry. |
| `git fetch` / `git checkout` fails mid-flow | `rolled-back` | Informational. The working tree is back where it started; click **Acknowledge** to clear. |
| `pnpm install` or `pnpm run build:ui` fails | `rolled-back` | Same as above. The lockfile and SHA are restored. |
| `/health` doesn't come up within `rollbackHealthCheckSeconds` | `rolled-back` | Same — RollbackHandler restores the previous SHA + lockfile and exits 75 again. |
| The new version crashes at boot more than twice (`bootCount > 2`) | `rolled-back` | Crash-loop guard kicks in regardless of the health-check timer. |
| Status stays on `pending-verification` although the server is up and serving | `verified` or `pending-verification` | If the running version is the target, the status changes to `verified` on its own. If not, the update didn't take: click **Acknowledge** to return to `idle`. |
| Rollback itself fails (e.g., `pnpm install` errors restoring old lockfile) | `rollback-failed` | **Manual intervention required.** The admin banner switches to a strong red alert. Restore the install by hand, then click **Acknowledge** to clear the lock and re-allow Tier 2 attempts. |

### Endpoints

All Tier 2 endpoints require an authenticated admin session (`is_admin: true`) regardless of `requireAdminForStatus`.

A browser `POST` to these endpoints, one that sends an `Origin` or `Sec-Fetch-Site` header, must also send an `X-Requested-With` header; the admin UI does this. Without it the request gets `403 {"error": "missing-admin-action-header"}`. Scripts and `curl` with basic auth send neither header and are not affected.

- `POST /admin/update/apply` — start an apply. Returns `202 {accepted, drainEndsAt}` once the drain begins. Body unused.
- `POST /admin/update/cancel` — cancel during pre-flight or drain. Returns `409` once the executor has begun mutating the filesystem (state machine guarantees we either complete or roll back from there).
- `POST /admin/update/acknowledge` — clear a terminal `preflight-failed` / `rolled-back` / `rollback-failed` state back to `idle`. Also clears a `pending-verification` state that is left over once the server is already up (no boot health check armed); while the health check is still running it returns 409.
- `GET /admin/update/log` — tail the last 200 lines of `var/log/update.log`. Plain text. Used by the in-progress UI.

### Signature verification

Off unless set (`settings.json.template` sets it from 3.6.0). Only recent Etherpad releases are signed, and an install verifies with the keys of the version it runs, so turning it on for existing installs would block every update. To enable:

```jsonc
"updates": {
  "requireSignature": true
  // "allowedSignersPath": "/srv/etherpad/allowed_signers", // optional — defaults to src/node/updater/allowed_signers
  // "trustedKeysPath": "/srv/etherpad/keys"                // optional — GPG keyring, only for GPG-signed tags
}
```

The check shells out to `git verify-tag`. SSH signatures are checked against the allowed-signers file above; GPG signatures are checked against the keyring at `trustedKeysPath` (passed to git via `GNUPGHOME`). With `trustedKeysPath` unset — the default — only SSH signatures count, so keys sitting in the service user's default GPG keyring are never trusted.

### Release tag signing

Etherpad's release workflow signs both release tags (`X.Y.Z` and `vX.Y.Z`) with an SSH key held as a GitHub Actions secret, in a separate job that never runs dependency install scripts. Tags of earlier releases are unsigned.

What the updater verifies when `updates.requireSignature: true`:

- only the **target** tag — updating *from* an older, unsigned release keeps working;
- the tag must be an **annotated** tag (a lightweight tag fails) whose own `tag` header equals the ref name, so an old signed tag object can't be republished under a new name;
- its signature is checked with `git verify-tag` against `src/node/updater/allowed_signers` **from the currently running install**;
- the verified object id is resolved to a commit and that exact commit is checked out, so what was verified is what runs.

A GPG keyring is only used when `updates.trustedKeysPath` is set. That is a change for anyone who relied on their default keyring: without it, a GPG-signed tag is rejected.

Server requirements: `git` >= 2.34 and `ssh-keygen` (Debian/Ubuntu: the `openssh-client` package). No GPG keyring is needed for Etherpad's own release tags.

`updates.requireSignature` is still `false` when the key is missing, so existing settings files are not affected. `settings.json.template` sets it to `true` from 3.6.0, so new installs only apply signed releases. Installs running 3.5.0 or earlier can't turn it on yet: they verify with their own `allowed_signers`, which lists no keys, unless `allowedSignersPath` points at a file that does.

Pushing by hand with `bin/push-after-release.sh` also refuses to publish unsigned tags once the release's own `src/node/updater/allowed_signers` lists any key.

To check a tag by hand, from the install directory:

```sh
git -c gpg.ssh.allowedSignersFile=src/node/updater/allowed_signers verify-tag v3.4.1
```

#### For maintainers: the signing key

Signing protects against someone who can push tags, edit GitHub Releases or sit on the network path. It does **not** protect against someone who can change the workflow on `develop`, or a dependency whose install script runs during release preparation — such an attacker still gets a release, they just get a *signed* one, which is visible in git history. Keep `develop` protected and review workflow changes.

Generate **two** keys from day one: the CI key used by the workflow, and an offline backup key. List both public halves in `allowed_signers`, so a rotation can always move to a key that is already trusted.

Set the environment up **before** adding any key: the `sign-and-push` job runs `bin/sign-release-tags.sh` from the ref you dispatch, so required reviewers and the branch restriction on `release` are a hard prerequisite for holding the secret at all.

1. Generate the keys **offline** (never on a build server):
   `ssh-keygen -t ed25519 -C "etherpad-release-signing" -N "" -f etherpad-release-signing`
   (repeat for the backup key, e.g. `-f etherpad-release-signing-backup`).
2. Create the GitHub environment `release` (repository Settings → Environments), restrict its deployment branches to `develop`, and **add required reviewers**. They are the only control against someone with write access dispatching an edited workflow: without them, anyone who can push to `develop` can get a *signed* release. Then add the contents of the CI private key file as the environment secret `RELEASE_TAG_SIGNING_KEY`. The key is only ever read by the `sign-and-push` job, which has no `setup-node`, no `pnpm` and no third-party actions besides checkout/token/artifact. Use this key for Etherpad release tags and nothing else — never sign tags in any other repository with it.
3. Bootstrap: add both public keys to `src/node/updater/allowed_signers` in a normal PR —
   `release@etherpad.org namespaces="git" <contents of the .pub file without its comment>`
   — merge it, then dispatch the release with the input `allow_signers_change=true`. That release is **already signed**: the key-change gate is passed by the override, and the previous-release check is skipped because the previous release lists no keys. Installs only trust these keys once they run that release. Do not try to release the keys first and add the secret afterwards — a tree that lists keys always requires signing, so that order fails.
4. Optional belt and braces: once the first signed release has been verified, set the repository variable `RELEASE_REQUIRE_SIGNED_TAGS=true` so a missing key fails the release even if `allowed_signers` somehow holds no keys.
5. A release whose `src/node/updater/allowed_signers` key lines differ from the previous release's is refused unless the dispatch input `allow_signers_change` is set. Leave it unset for routine releases.
6. Keep an offline backup of the private key and delete local copies afterwards.
7. Rotation: add the new public key in a release signed by the old key (with `allow_signers_change` set), then swap the secret, then later remove the old line. Rotate **only** to a key that has already shipped in `allowed_signers` for a long time — normally the offline backup key listed from day one. The updater only ever targets the latest release, and an install several releases behind trusts only the keys of the version it runs, while the workflow only compares against the immediately previous release. So a key added yesterday and rotated into today would be trusted by nobody but the newest installs.
8. Removing a key line only protects installs that have taken the release carrying that removal: older installs keep trusting the removed key, because they verify with their own copy of `allowed_signers`.
9. `valid-before="YYYYMMDD"` only retires a key; it is **not** revocation — git checks key validity against the tag's own date, which the signer chooses. To revoke a key, remove its line in a release.
10. Never re-tag a published version. Fix mistakes with a new version: installs keep the tag they already fetched.

### Docker-friendly update flows (future work)

Tier 2 deliberately refuses to apply on `installMethod: "docker"` because in-container `git fetch / pnpm install / build:ui` doesn't survive a container restart — the orchestrator brings the container back up on the same image tag and the work is lost. Docker installs stay on Tier 1 (banner + version status) for now.

## Tier 3 — auto with grace window

Tier 3 builds on Tier 2 by scheduling the apply automatically when a new release is detected. The same `git fetch / checkout / pnpm install / build:ui / exit 75` pipeline runs — only the trigger changes.

To enable, on a git install: set `updates.tier: "auto"` and (optionally) `updates.preApplyGraceMinutes` to the grace duration you want.

### What happens when a new release lands

1. The periodic version checker (`updates.checkIntervalHours`) hits GitHub Releases.
2. If `policy.canAuto` is true (install is git, no terminal `rollback-failed` state, tier is `"auto"` or `"autonomous"`), the scheduler transitions `execution.status` to `scheduled` with `scheduledFor = now + preApplyGraceMinutes`.
3. The schedule is persisted to `var/update-state.json`, so an Etherpad restart inside the grace window rehydrates the timer rather than losing the schedule.
4. `/admin/update` shows a live countdown panel plus two buttons:
    - **Cancel** — `POST /admin/update/cancel` returns the state to `idle` and drops the in-process timer.
    - **Apply now** — `POST /admin/update/apply` skips the remaining grace; the regular Tier 2 pipeline runs immediately.
5. When the timer fires, the scheduler runs the exact same pipeline as a manual Tier 2 click: pre-flight → drain → execute → exit 75.

### Re-scheduling and stale state

- If a newer release tag appears while a schedule is pending, the scheduler re-arms the timer for the new tag. The `email.graceStartTag` dedupe field guards against duplicate `grace-start` notifications.
- If `updates.tier` is flipped back to `"manual"` or `"notify"` while a schedule is pending, the next periodic check cancels the schedule (state back to `idle`).
- `rollback-failed` disables Tier 3 globally. The admin must `POST /admin/update/acknowledge` (or visit `/admin/update` and click Acknowledge) before any further auto-schedules are armed. Tier 2 manual click stays available because the admin click *is* the intervention the terminal state requires.

### Email (`adminEmail` set)

A single `grace-start` notification fires per scheduled tag:

> [Etherpad] Auto-update scheduled for 2.7.2

with the `scheduledFor` timestamp. Delivery follows the same SMTP path as every other notification: when `mail.host` and `mail.from` are set the message is sent via nodemailer, otherwise it logs as `(would send email)`. Cadence and dedupe update correctly either way.

The right way to give docker admins an in-product Apply button is to delegate to the orchestrator rather than mutate the container. Two patterns to consider in a follow-up PR:

- **Instructions-only.** When the page detects `installMethod: docker` *and* a newer release exists, swap the policy-denial copy for actionable instructions (`docker pull etherpad/etherpad:<tag>` for plain docker; `docker compose pull && docker compose up -d` for compose). Cheap, no new attack surface.
- **Deploy webhook.** New setting `updates.dockerWebhook`. When set, the Apply button on a docker install POSTs to the configured URL and trusts the orchestrator (Render / Railway / Fly / Portainer / Coolify / GitHub Actions — they all expose redeploy webhooks) to do the actual pull-and-recreate.

Direct Docker-socket access (mount `/var/run/docker.sock` into the container) is **out of scope** — anyone who escapes the Etherpad process via that socket gets root on the host. Admins who want fully autonomous docker updates should run [Watchtower](https://containrrr.dev/watchtower/) alongside Etherpad rather than bake equivalent privilege into Etherpad itself.

## Tier 4 — autonomous in a maintenance window

Tier 4 layers a wall-clock window on top of Tier 3 so autonomous updates only run while it is safe to drain sessions (typically nightly).

To enable, on a git install:

```jsonc
{
  "updates": {
    "tier": "autonomous",
    "preApplyGraceMinutes": 15,
    "maintenanceWindow": { "start": "03:00", "end": "05:00", "tz": "local" }
  }
}
```

`start` and `end` are 24-hour `HH:MM` wall-clock times in the configured `tz` (`"local"` or `"utc"`). `end` is exclusive; `end < start` denotes a cross-midnight window (`22:00–02:00` runs from 22:00 through 01:59).

### How the window gate works

1. `evaluatePolicy` returns `canAutonomous: true` only when the install is `git`, tier is `"autonomous"`, no terminal `rollback-failed` is set, and `updates.maintenanceWindow` is set and parse-valid. Missing/malformed windows return `canAutonomous: false` with `policy.reason` equal to `maintenance-window-missing` / `maintenance-window-invalid`, and the rest of the policy degrades to Tier 3 (`canAuto: true`). An admin banner surfaces the misconfiguration so the autonomous behavior is never silently disabled.
2. When the scheduler picks up a new release while `canAutonomous: true`, it computes `scheduledFor = now + preApplyGraceMinutes`. If that timestamp falls **outside** the window, it is snapped forward to the **next opening** of the window.
3. When the timer fires, the scheduler re-checks the clock. If the window has already closed (long grace, clock skew, host suspend), the fire is **deferred**: `var/update-state.json` is updated with a new `scheduledFor` pointing at the next opening, the timer is re-armed, and the actual apply runs at the next valid moment.

### DST and timezone notes

- `tz: "utc"` is recommended for hosts running across DST boundaries — the window is interpreted against the same wall clock every day of the year.
- `tz: "local"` follows the host's local time. On DST spring-forward days, a window starting at a non-existent local time (e.g. `02:30` in `America/New_York` on the second Sunday of March) silently lands at the next valid wall-clock minute via the host JS `Date` constructor's normalization. On fall-back days, the first occurrence of the wall-clock start time is used.
- Cross-midnight windows (`end < start`) span at most 24 hours; longer "windows" should be split into two settings, e.g. by running Tier 3 instead.

### Admin UI

`/admin/update` shows a "Maintenance window" section when `updates.tier == "autonomous"`:

- Configured: summary `HH:MM–HH:MM (tz)` plus "Next window opens at …".
- Not configured: a clear "Not configured" message and a top-of-page banner that links back to the page.
- During a deferred-grace schedule, the scheduled panel shows both the countdown to `scheduledFor` and an explanatory "Outside maintenance window. Update will start when the window opens at …" line.

Admins edit `updates.maintenanceWindow` via the parsed JSONC settings editor at `/admin/settings`. Saving an invalid shape is caught at boot — the warning is logged via the `updater` log4js category and the policy downgrades to Tier 3.
