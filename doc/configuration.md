# Configuration

This page explains how Etherpad is configured and documents the
reverse-proxy and subpath behaviour in detail. It is **not** an exhaustive list
of every setting — for that, see the fully-commented
[`settings.json.template`](https://github.com/ether/etherpad/blob/develop/settings.json.template),
which is the authoritative reference.

## Where settings live

Etherpad reads its configuration from `settings.json` in the installation root.
A new install copies `settings.json.template` to `settings.json` on first run.

* **Override the file location** by passing the `-s` / `--settings` flag to
  the launcher, e.g. `bin/run.sh -s /etc/etherpad/settings.json`. This lets
  you run multiple instances from one installation. (`bin/run.sh` forwards the
  flag to `pnpm run prod`, which is the supported entrypoint — there is no
  `server.js`; the runtime is `src/node/server.ts`, loaded via `tsx`.)
* **Environment-variable substitution** — any string value may reference an
  environment variable using the syntax `"${ENV_VAR}"` or
  `"${ENV_VAR:default}"`. The variable name **must** be quoted, even when the
  resolved value is a number or boolean. A few rules worth remembering:
  * `"${PORT:9001}"` → the value of `PORT`, or `9001` if unset.
  * `"${MINIFY:true}"` → the boolean `true`/`false`, not the string.
  * `"${UNSET_VAR:null}"` → `null`; `"${UNSET_VAR:}"` → the empty string.
  * Substitution happens at load time, in memory only — env vars never
    overwrite `settings.json` on disk.

When running in Docker, almost every setting is wired to an environment
variable in the shipped `settings.json.docker`. See the
[Docker page](/docker.md) for the full env-var list.

## Trusting a reverse proxy

If Etherpad runs behind NGINX, Traefik, HAProxy, a Kubernetes ingress, or any
other reverse proxy, set:

```json
"trustProxy": true
```

This makes Etherpad trust the standard `X-Forwarded-*` headers, so it:

* uses the real client IP (from `X-Forwarded-For`) in logs and rate limits
  instead of the proxy's IP;
* respects the forwarded protocol and host, so the `secure` flag is set on
  cookies when the proxy terminates TLS (required for `SameSite=None`).

Leave it at the default `false` when Etherpad is reachable directly on a public
IP — otherwise any client could forge these headers.

## Pad message rate limiting

In production mode, `commitRateLimiting` caps how many socket.io messages
(edits, chat, plugin messages) each connection can send. The budget is per
connection (browser tab), not per IP, so users behind one NAT or TCP proxy do
not share it.

```json
"commitRateLimiting": {
  "duration": 1,
  "points": 10,
  "burstDuration": 10,
  "burstPoints": 50
}
```

* `points` per `duration` seconds is the steady rate.
* `burstPoints` per `burstDuration` seconds is extra headroom for short
  spikes, such as a WebRTC plugin negotiating with every peer when a tab
  joins. Because the burst budget refills too, the highest rate a connection
  can sustain is `points/duration + burstPoints/burstDuration` (15 messages
  per second with the defaults).

A connection that uses up both is sent `{disconnect: 'rateLimited'}` and has
to reconnect.

## Login failure rate limiting

Failed logins already wait one second before the answer, but a client that
opens many connections at once gets one guess per connection.
`loginFailureRateLimiting` limits the number of failed logins per window:

```json
"loginFailureRateLimiting": {
  // duration of the window (milliseconds)
  "windowMs": 900000,
  // failed logins allowed per client IP per window (0 = no per-IP limit)
  "maxPerIp": 100,
  // failed logins allowed per username per window, from any IP (0 = no per-account limit)
  "maxPerAccount": 50
}
```

Once either limit is reached, logins from that IP, or for that username, are
answered with HTTP 429 and a `Retry-After` header, without checking the
password, until the window ends. Successful logins and requests without
credentials do not count.

This covers HTTP basic auth (pads with `requireAuthentication` and
`/admin-auth/`, including passwords checked by an `authenticate` plugin), the
built-in OIDC provider's login form, client authentication at the built-in
OIDC provider (a wrong `client_secret` at `/oidc/token` and the provider's
other endpoints) and the HTTP API key. The HTTP API key and OIDC client
authentication each have their own per-IP counter with the `maxPerIp` limit,
separate from logins. An OIDC request that authenticates a client holds its
point until it is answered, so more than `maxPerIp` such requests in flight at
once from one IP are refused too; the authorization, userinfo and logout
endpoints are not counted. Plugins that read
credentials from somewhere other than an `Authorization: Basic` header are not
covered.

Things to know:

- Anyone who knows a username can keep that account from logging in by
  failing its logins, from a single IP. Set `maxPerAccount` to `0` if that is a
  bigger risk for you than password guessing.
- The client IP is Express's `req.ip`. Behind a reverse proxy without
  `trustProxy: true`, every client has the proxy's IP, so one client's failures
  block everyone. With `trustProxy: true`, the proxy must overwrite
  `X-Forwarded-For` rather than append to it, or clients can choose their IP.
- IPv6 clients are counted per /56 network.

## Running under a subpath / ingress

Etherpad can be served under a URL-path prefix (for example
`https://example.com/etherpad/`) without recompiling anything. The prefix is
discovered per-request from upstream headers, so the same Etherpad process works
whether it is mounted at the root or under a path.

Three headers are checked, **in this order**; the first non-empty value (after
sanitization) wins:

| Order | Header | Origin | Requires `trustProxy: true`? |
| ----- | ------ | ------ | ---------------------------- |
| 1 | `x-proxy-path` | Etherpad's own convention | No — always honoured |
| 2 | `X-Forwarded-Prefix` | HAProxy / Traefik / Spring | Yes |
| 3 | `X-Ingress-Path` | Kubernetes / Home Assistant ingress | Yes |

`x-proxy-path` is always honoured because an operator must deliberately
configure their proxy to send Etherpad's custom header. The two standard
headers (`X-Forwarded-Prefix`, `X-Ingress-Path`) are honoured **only when
`trustProxy` is `true`**, because otherwise a client on a public IP could forge
them.

Once detected, the prefix is woven into the responses that would otherwise
break under a subpath:

* `manifest.json` (PWA install metadata);
* the social-media meta tags (`og:url` / `og:image`), unless an explicit
  `publicURL` is configured;
* the bootstrap script entrypoint and the asset / reconnect links in the pad,
  index, and timeslider pages.

### Sanitization

The header value is treated as untrusted input even when read from a trusted
header, because it ends up inside HTML, JS, CSS, and HTTP `Location` headers.
The sanitizer (`src/node/utils/sanitizeProxyPath.ts`):

* strips every character outside `[A-Za-z0-9_./-]`;
* collapses a leading `//+` to a single `/`, so the value can never be read as
  a protocol-relative URL;
* prepends `/` if the result doesn't already start with one;
* **rejects** any value containing a `..` path segment (returns empty).

The output is therefore always either empty, or a string that starts with
exactly one `/` and contains only `[A-Za-z0-9_./-]`.

### Example: Traefik

```yaml
http:
  middlewares:
    etherpad-prefix:
      stripPrefix:
        prefixes:
          - "/etherpad"
    etherpad-headers:
      headers:
        customRequestHeaders:
          X-Forwarded-Prefix: "/etherpad"
```

Apply both middlewares to the router and set `trustProxy: true` in
`settings.json`.

### Example: NGINX

```nginx
location /etherpad/ {
    proxy_pass http://127.0.0.1:9001/;
    proxy_set_header X-Proxy-Path /etherpad;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Here `X-Proxy-Path` is used, which works regardless of `trustProxy`. Use
`X-Forwarded-Prefix` instead if you prefer the standard header (and set
`trustProxy: true`).

## Embedding pads and the admin UI

Pads, the timeslider and the other public pages can be embedded in an
`<iframe>` on any site. Etherpad sends no framing restriction for them.

The admin UI (`/admin` and `/admin-auth`) is different. It can install plugins,
which runs code on the server, so it only allows Etherpad's own origin to frame
it:

```
Content-Security-Policy: frame-ancestors 'self'
X-Frame-Options: SAMEORIGIN
```

This keeps other sites from showing the admin UI inside their own pages.

If you deliberately show the admin UI inside another site, list that site's
origin in `adminFrameAncestors`:

```json
"adminFrameAncestors": ["https://portal.example.com"]
```

Entries are CSP `frame-ancestors` sources. When the list is not empty,
`X-Frame-Options` is left out, because it cannot name other origins. The page
that frames the admin UI still needs to be allowed to open the admin sockets;
see `socketIo.allowedOrigins`.

If that page is on a different site (not just a different subdomain), the
browser will not send Etherpad's session cookie into the frame with the
default `cookie.sameSite: "Lax"`, so the admin cannot stay signed in. Set
`cookie.sameSite` to `"None"`, serve Etherpad over HTTPS (browsers reject
`SameSite=None` cookies without `Secure`), and set `trustProxy: true` if TLS
ends at a reverse proxy. See the `cookie` section of `settings.json.template`.

## security.txt (RFC 9116)

Etherpad can publish a [security.txt](https://www.rfc-editor.org/rfc/rfc9116)
so that people who find a problem can reach whoever runs the instance. Set
`securityContact`:

```json
"securityContact": ["admin@example.org", "https://example.com/.well-known/contact"]
```

* Each entry is either a plain email address (`admin@example.org`, served as
  `mailto:admin@example.org`) or a URI starting with `mailto:`, `https://` or
  `tel:`. An array keeps the order you list the entries in; a single string,
  or an individual array entry, may also hold several contacts separated by
  commas or semicolons, which is how several contacts entered in the
  one-line admin settings field arrive. A single address containing a comma
  followed by something that looks like another contact (for example
  `https://example.org/contact?topic=bug,area:web`) is rejected, because the
  comma is read as a list separator and the part after it is not a valid
  contact.
* Entries containing control characters or spaces, anything that is not a plain
  email address or one of those three schemes (`http://` URLs are not allowed by
  RFC 9116), and malformed values such as `admin..ops@example.org` or
  `https://example.org:abc` are skipped. When settings load, Etherpad logs one
  warning per skipped entry that names the value and the reason (for example
  `Security Team <security@example.org>` is skipped because only the address
  may be given), and the admin home page says that a contact is set but was
  rejected, with the reasons, instead of saying that none is configured.
* The default is `null`, which means no contact is configured: both paths answer
  `404`. Etherpad never invents a contact for you.

The file is served at `/.well-known/security.txt` and, for scanners that only
probe the root, at `/security.txt`. It is public even when
`requireAuthentication` is `true`, contains one `Contact:` line per configured
entry plus an `Expires:` line about 180 days out (recomputed on every request),
and nothing else. In Docker, `SECURITY_CONTACT` sets a single contact.

### Before you set it

* **It is public.** The address is served at `/.well-known/security.txt`, so
  anyone who asks can read it. Use a role address such as
  `security@your-domain` rather than a personal one.
* **The Etherpad project only uses it to tell you about a security problem with
  your instance** — for example running a version with known vulnerabilities for
  more than 7 days after a security release. It is never used for anything else:
  no newsletters, no marketing.
* **Other people use it too.** Security researchers and scanners may use the
  address to report security issues to you.

## Accounts in `users`

The `users` object in `settings.json` lists the accounts that Etherpad's built-in
HTTP basic authentication knows (`password`, `is_admin`, `readOnly`, `canCreate`;
see the fully-commented template for the full list). Sessions created by an
authentication plugin (one that registers the `authenticate` hook, such as
`ep_openid_connect` or `ep_hash_auth`) are managed by that plugin and are not
affected by what is described here, except that they end when no authentication
plugin is installed any more. To switch authentication plugins from the admin
page, install the new one before removing the old one.

* **Account changes reach existing sessions.** Etherpad reads `settings.json` when
  it starts and when an admin restarts it from the admin page. After that, every
  request, including messages on open pad and admin connections, re-checks the
  session against the current `users` entry. A changed password or a removed
  account ends the session, and the user has to log in again. Changed flags
  (`is_admin`, `readOnly`, ...) are applied to the session in place. Before, a
  session kept the rights it had at login until it expired.
* **The key file.** Sessions from the built-in login store a keyed hash of the
  password (never the password itself). The key is kept in
  `var/session-credential.key`, not in the database. Deleting that file and
  restarting Etherpad makes every built-in login session log in again. A key file
  shorter than 32 bytes is replaced with a new key. If Etherpad cannot read or create the file,
  it logs a warning and uses a temporary key, so those sessions have to log in
  again after each restart. In Docker, keep `var/` on a volume so the key survives
  a new container.
* **Logging out.** The admin page has a **Log out** button. It ends the session
  (`POST /admin-auth/logout`): the stored session is replaced with a marker that
  keeps requests still running with it from bringing it back, its cookie is
  cleared, and the pad and admin connections it opened on this Etherpad process
  are closed, so the next visit asks for the password again. Browsers must send
  the `X-Requested-With` header the admin page sends, so another site cannot log
  an admin out. If you typed the password into the browser's own basic-auth
  prompt (with `requireAuthentication`), the browser keeps sending it until it is
  closed, which logs the admin page and pads straight back in. With several
  Etherpad processes sharing one database, connections open on the other
  processes are not closed by the logout.
* **After upgrading**, sessions created by the built-in login of an older version
  have to log in once more. A session from an older version is ended when no
  authentication plugin is installed, when its user name is an account in `users`,
  or when it has `is_admin` set. Other sessions are left to the plugins.

## Self-update, email, database, and metrics

These areas have their own pages:

* **Self-update** and **outbound email** (`adminEmail`, `mail.*` SMTP) —
  see [Updates](/admin/updates.md). The corresponding Docker env vars
  (`MAIL_HOST`, `MAIL_FROM`, …) are listed on the [Docker page](/docker.md).
* **Database** — choose a backend with `dbType` / `dbSettings`. The
  supported drivers and example settings are documented in
  [`settings.json.template`](https://github.com/ether/etherpad-lite/blob/develop/settings.json.template),
  and the Docker equivalents (`DB_TYPE`, `DB_HOST`, …) are listed on the
  [Docker page](/docker.md). The on-disk keyspace layout is described in
  [`doc/database.adoc`](https://github.com/ether/etherpad-lite/blob/develop/doc/database.adoc).
* **Metrics** — Etherpad exposes Prometheus-compatible metrics; see
  [Stats](/stats.md).
