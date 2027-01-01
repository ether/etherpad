# FAQ

This page answers common operational questions about running and maintaining
an Etherpad instance. It collects material previously kept on the project wiki.

## How do I install Etherpad?

There are several supported ways to install Etherpad. Pick whichever suits your
environment.

### Docker

The official image is published to Docker Hub (`etherpad/etherpad`) and to the
GitHub Container Registry (`ghcr.io/ether/etherpad`) with identical tags.

```bash
docker pull etherpad/etherpad
docker run -p 9001:9001 etherpad/etherpad
```

See the [Docker chapter](./docker.md) for building personalized images, enabling plugins, and
configuring office-format import/export.

### One-line installer (macOS / Linux / WSL)

```bash
curl -fsSL https://raw.githubusercontent.com/ether/etherpad/master/bin/installer.sh | sh
```

On Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/ether/etherpad/master/bin/installer.ps1 | iex
```

The installer clones Etherpad, installs dependencies and builds the frontend.
Set `ETHERPAD_RUN=1` to also start it once the install finishes.

### apt repository (Debian / Ubuntu)

Etherpad publishes a signed APT repository (`stable` channel). Import the signing
key, add the repository and install:

```bash
curl -fsSL https://etherpad.org/key.asc \
  | sudo gpg --dearmor -o /usr/share/keyrings/etherpad.gpg

echo "deb [signed-by=/usr/share/keyrings/etherpad.gpg] https://etherpad.org/apt stable main" \
  | sudo tee /etc/apt/sources.list.d/etherpad.list

sudo apt-get update
sudo apt-get install etherpad
```

The repository provides `amd64` and `arm64` builds. Etherpad depends on
Node.js >= 24, so on older distributions you may also need NodeSource's apt
repository to satisfy that dependency.

### From source

Etherpad requires [Node.js](https://nodejs.org/) >= 24 (26 LTS recommended) and `pnpm`.

```bash
git clone -b master https://github.com/ether/etherpad
cd etherpad
pnpm i
pnpm run build:etherpad
pnpm run prod
```

Then open `http://localhost:9001`.

## What URL paths does Etherpad serve?

| Path | Description |
|------|-------------|
| `/admin` | Administration dashboard (requires admin login). |
| `/admin/plugins` | Install, update and remove plugins from the web UI. |
| `/admin/settings` | Edit `settings.json` from the web UI. |
| `/p/:padID` | Open (or create) the pad with the given `padID`, e.g. `/p/foo`. |
| `/p/:padID/timeslider` | Open the pad's history/timeslider view. Append `#N` to jump to a specific revision, e.g. `/p/foo/timeslider#5`. |
| `/p/:padID/export/:type` | Export the pad in the given format, e.g. `/p/foo/export/html`. Append `?revs=N` to export a specific revision. |

Supported export types:

- **Native (no extra dependencies):** `txt`, `html`, `etherpad`, `docx`, `pdf`.
- **Via LibreOffice:** `odt`, `doc` — these require the `soffice` setting
to point at a LibreOffice executable. See
[How do I enable more import and export formats?](#how-do-i-enable-more-import-and-export-formats)

### Fonts in native PDF export

Without LibreOffice, PDF export is rendered in-process and only the PDF
standard fonts are guaranteed to be present. A `font-family` applied in the
pad (for example by `ep_font_family`) is mapped onto the closest built-in
family — Helvetica for sans-serif faces, Times for serif faces, Courier for
monospace ones — so serif, sans and monospace text stay visually distinct
even though the exact face is not embedded. A family that is not recognised
leaves the text on whatever font it would otherwise use — the surrounding
font, or monospace inside `<code>`/`<pre>` — rather than changing it.

To embed a real face, list the font files under `exportPdfFonts` in
`settings.json`:

```json
"exportPdfFonts": {
  "Garamond": {
    "regular":    "/usr/share/fonts/truetype/EBGaramond-Regular.ttf",
    "bold":       "/usr/share/fonts/truetype/EBGaramond-Bold.ttf",
    "italic":     "/usr/share/fonts/truetype/EBGaramond-Italic.ttf",
    "boldItalic": "/usr/share/fonts/truetype/EBGaramond-BoldItalic.ttf",
    "fallback":   "times"
  },
  "Inter": "/usr/share/fonts/truetype/Inter-Regular.ttf"
}
```

Keys are CSS family names; matching ignores case and treats `-`, `_` and
spaces alike, so `Times New Roman` and `times-new-roman` are the same key. A
bare string value is used for every variant. Relative paths resolve against
the Etherpad root, and `fallback` chooses the built-in family (`helvetica`,
`times` or `courier`) to use if a file is missing or unreadable — a bad font
path degrades the export, it never fails it. Etherpad ships no fonts for this
setting; point it at fonts you are licensed to embed.

Configuring `soffice` bypasses all of this: LibreOffice renders PDFs with the
fonts installed on the server.

## How do I list all pads?

The recommended way is the HTTP API method `listAllPads`, combined with `jq`:

```bash
ETHERPAD_HOST='https://pad.example.com'
ETHERPAD_API_KEY='...'      # the APIKEY.txt file in the Etherpad root
ETHERPAD_API_VERSION='...'  # see https://pad.example.com/api

curl -s "${ETHERPAD_HOST}/api/${ETHERPAD_API_VERSION}/listAllPads?apikey=${ETHERPAD_API_KEY}" \
  | jq -r '.data.padIDs[]'
```

An API key only works when `authenticationMethod` is set to `apikey` in
`settings.json`. With the default, `sso`, send an OAuth token instead; see
[Authentication](./api/http_api.md#authentication) in the HTTP API chapter.

For an interactive list with management actions, install the `ep_adminpads2`
plugin and browse to `/admin/pads`.

As a last resort you can query the database directly. The exact query depends on
your configured backend; pad records use keys of the form `pad:<padID>` and
`pad:<padID>:revs:<n>`. For example, with SQLite:

```bash
sqlite3 ./var/sqlite.db "select key from store where key like 'pad:%'" \
  | grep -Eo '^pad:[^:]+' \
  | sed -e 's/pad://' \
  | sort -u
```

Prefer the API or admin plugin over direct SQL: the schema is an implementation
detail and may change.

## How do I delete or manage pads?

Use the HTTP API `deletePad` method:

```bash
curl -s "${ETHERPAD_HOST}/api/${ETHERPAD_API_VERSION}/deletePad?apikey=${ETHERPAD_API_KEY}&padID=foo"
```

The API also offers `copyPad`, `movePad`, `getRevisionsCount` and more — see the
[HTTP API chapter](./api/http_api.md).

For a web UI, install the `ep_adminpads2` plugin and manage pads from
`/admin/pads`, where you can search, view and delete pads.

The `deletePad` CLI tool is also available for operators:

```bash
pnpm run --filter bin deletePad <padID>
```

## How do I back up and restore pads?

### Back up the whole instance

All pad data lives in the configured database. Back it up using the tool
appropriate to your backend (for example `mysqldump` for MySQL/MariaDB,
`pg_dump` for PostgreSQL, or a file copy of `var/*.db` for the file-based
`dirty`/`rusty` engines while Etherpad is stopped). A regular, automated dump of
the database is the canonical backup for a production instance.

For example, with a database and user both called `etherpad`:

```bash
# MySQL / MariaDB: back up, then restore into an empty database
mysqldump --single-transaction -u etherpad -p etherpad > etherpad.sql
mysql -u etherpad -p etherpad < etherpad.sql

# PostgreSQL: back up, then restore into an empty database
pg_dump -Fc -U etherpad etherpad > etherpad.dump
pg_restore -U etherpad -d etherpad etherpad.dump
```

Run the dump from cron or a systemd timer, keep several days of copies, and
keep at least one copy off the server. Stop Etherpad before you restore.

Besides the database, keep a copy of these files from the Etherpad folder:
`settings.json` (and `credentials.json` if you use one), `APIKEY.txt`,
`SESSIONKEY.txt` and `var/session-credential.key`. Without the key files a
restored instance still has every pad, but API clients need the new key and
everyone has to log in again. Note which plugins you installed, too
(`pnpm run plugins ls`), so you can install them again.

### Back up a single pad

Export the pad over HTTP by appending `/export/<type>` to its URL. Plain text,
HTML and the round-trippable `etherpad` format are most useful for backups:

```bash
curl -o mypad.txt   https://pad.example.com/p/foo/export/txt
curl -o mypad.html  https://pad.example.com/p/foo/export/html
curl -o mypad.etherpad https://pad.example.com/p/foo/export/etherpad
```

The `etherpad` export preserves the pad's full history and can be re-imported,
making it the best choice for migrating or archiving an individual pad.

### Restore or inspect an old revision

Every state the pad has been in is stored in the database, so you can retrieve
an earlier revision without a separate backup:

- Open `/p/:padID/timeslider` to browse the history and find the revision
number you want.
- Export a specific revision directly with the `?revs=N` query parameter, e.g.
`https://pad.example.com/p/foo/export/html?revs=1000`.

### Repairing a damaged pad

If a pad is corrupt, use the CLI repair tools (`checkPad`, `repairPad`,
`rebuildPad`) documented in the [CLI chapter](./cli.md). Always back up the database before
running write operations.

## How do I enable more import and export formats?

Without any extra software Etherpad imports `.txt`, `.html`, `.etherpad` and
`.docx` files, and exports plain text, HTML, Etherpad, Word (`.docx`) and PDF.

To import `.pdf`, `.odt`, `.doc` and `.rtf` files, and to export `.odt` and
`.doc`, install [LibreOffice](https://www.libreoffice.org/) on the server and
tell Etherpad where its `soffice` program is:

```bash
# Debian / Ubuntu
sudo apt-get install libreoffice
# Fedora / RHEL
sudo dnf install libreoffice

which soffice   # for example /usr/bin/soffice
```

On macOS with Homebrew (`brew install --cask libreoffice`) the program is
`/Applications/LibreOffice.app/Contents/MacOS/soffice`.

Then set the path in `settings.json` and restart Etherpad:

```json
"soffice": "/usr/bin/soffice"
```

Once `soffice` is set, LibreOffice also handles the `.docx` and `.pdf`
conversions that otherwise run inside Etherpad. If the path is wrong, Etherpad
logs an error at startup and carries on without LibreOffice. For the Docker
image, see the office-format notes in the [Docker chapter](./docker.md).

## How do I stop people from creating new pads?

Set `editOnly` to `true` in `settings.json`. People can still open and edit
pads that exist, but a pad that does not exist yet can only be created through
the [HTTP API](./api/http_api.md), for example with `createPad`.

If people log in with Etherpad's own accounts (`requireAuthentication` and the
`users` list in `settings.json`), you can decide per account instead: an
account with `"canCreate": false` can edit but not create pads, and one with
`"readOnly": true` can only read. See [Accounts in `users`](./configuration.md#accounts-in-users).

To go further and let people into pads only through your own application, set
`requireSession` to `true`. Then only group pads can be opened, and only by
someone with a session that your application created through the API
(`createSession`).

## How do I limit history or prune revisions?

Etherpad keeps the full revision history of every pad, so the database grows
over time. To reclaim space, use the pad-compaction CLI tools, which collapse or
trim revision history for one pad, every pad, or only stale pads:

```bash
# Collapse all history of one pad
pnpm run --filter bin compactPad <padID>

# Keep only the last 50 revisions of one pad
pnpm run --filter bin compactPad <padID> --keep 50

# Compact every pad on the instance
pnpm run --filter bin compactAllPads

# Compact only pads not edited in the last 90 days, keeping the last 50 revisions
pnpm run --filter bin compactStalePads --older-than 90 --keep 50
```

These tools require `cleanup.enabled = true` in `settings.json` and are
**destructive** — history is collapsed or trimmed. Export anything you can't
afford to lose via the pad's `/export/etherpad` route first. The same primitive
is available over the wire as the `compactPad` HTTP API method. See the [CLI chapter](./cli.md) for full details.

## How do I delete pads nobody uses any more?

Turn on `padRetention` in `settings.json`. It deletes pads that nobody has
edited for `deleteAfterDays` days, and warns people who open a pad that is
about to go. It starts in dry-run mode, which only logs what it would
delete. See [Pad retention](./privacy.md#pad-retention-optional).
