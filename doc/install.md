# Install Etherpad

There are several ways to get Etherpad. Pick the one that matches who will use it.

| Who is it for? | Use |
| --- | --- |
| Just me, on my own computer | [Desktop app](#desktop-app) |
| A team or an organisation | A server: [apt](#debian-and-ubuntu-apt), [Docker](#docker) or [Node.js](#from-source-with-node-js) |
| Me, on my phone | [A browser or the Android app](#on-a-phone) |

## Just me: the desktop app

### Desktop app

Etherpad Desktop is an app for Windows, macOS and Linux. It can run a local
Etherpad with no internet connection, and it can connect to Etherpad servers you
already use.

Download it from the
[Etherpad Desktop releases page](https://github.com/ether/etherpad-desktop/releases/latest).
Pick the file for your system:

| System | File |
| --- | --- |
| Windows | `Etherpad-Desktop-Setup-<version>.exe` (installer) or `Etherpad-Desktop-<version>-portable.exe` |
| macOS (Apple silicon) | `Etherpad-Desktop-<version>-arm64.dmg` |
| macOS (Intel) | `Etherpad-Desktop-<version>-x64.dmg` |
| Linux | `Etherpad-Desktop-<version>.AppImage` or `etherpad-desktop_<version>_amd64.deb` |

The app is not code-signed yet, so your system warns you the first time you open it:

- **macOS:** open the app once and close the warning. Then go to
  **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
- **Windows:** on the SmartScreen warning, click **More info**, then **Run anyway**.

The desktop app is in beta. Report problems on the
[etherpad-desktop issue tracker](https://github.com/ether/etherpad-desktop/issues).

## A team or an organisation: run a server

A server lets everyone open the same pads in their browser. Each option below
starts Etherpad on port `9001`. Before you open it to other people, read
[Configuration](./configuration.md) and [Deployment](./deployment.md).

### Debian and Ubuntu (apt)

Etherpad publishes a signed apt repository for `amd64` and `arm64`. Import the
signing key, add the repository and install:

```bash
curl -fsSL https://etherpad.org/key.asc \
  | sudo gpg --dearmor -o /usr/share/keyrings/etherpad.gpg

echo "deb [signed-by=/usr/share/keyrings/etherpad.gpg] https://etherpad.org/apt stable main" \
  | sudo tee /etc/apt/sources.list.d/etherpad.list

sudo apt-get update
sudo apt-get install etherpad
```

The package installs a systemd service called `etherpad`. Later releases arrive
through `sudo apt-get upgrade`.

Etherpad needs Node.js 24 or newer. On older distributions you may need
[NodeSource's apt repository](https://github.com/nodesource/distributions) to
provide it.

If you would rather not add a repository, each
[release](https://github.com/ether/etherpad/releases/latest) also has a `.deb` you
can install directly:

```bash
curl -fsSL -o etherpad-latest_amd64.deb \
  https://github.com/ether/etherpad/releases/latest/download/etherpad-latest_amd64.deb
sudo apt install ./etherpad-latest_amd64.deb
```

### Snap

A snap package is being prepared, but it is not in the Snap Store yet. Use apt,
Docker or Node.js for now.

### Docker

The official image is `etherpad/etherpad` on Docker Hub and
`ghcr.io/ether/etherpad` on the GitHub Container Registry. See the
[Docker guide](./docker.md) for `docker run`, Docker Compose and every setting
you can pass in.

### From source with Node.js

Etherpad needs [Node.js](https://nodejs.org/) 24 or newer (26 LTS is recommended)
and `git`.

The quickest way is the installer script. It clones Etherpad, installs the
dependencies and builds the frontend.

On macOS, Linux or WSL:

```bash
curl -fsSL https://raw.githubusercontent.com/ether/etherpad/master/bin/installer.sh | sh
```

On Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/ether/etherpad/master/bin/installer.ps1 | iex
```

When it finishes, start Etherpad. The installer puts it in a folder called
`etherpad-lite` unless you set `ETHERPAD_DIR` to another folder name.

```bash
cd etherpad-lite && pnpm run prod
```

Set `ETHERPAD_RUN=1` before running the installer to start Etherpad straight away.

To do the same steps by hand, install [pnpm](https://pnpm.io/) 12 or newer
(`npm install -g pnpm`), then:

```bash
git clone -b master https://github.com/ether/etherpad.git
cd etherpad
git checkout "$(git describe --tags --abbrev=0)"
pnpm i
pnpm run build:etherpad
pnpm run prod
```

Then open `http://localhost:9001` in your browser.

The `master` branch always holds the latest release, and the `git checkout`
line pins you to that release's tag. Development happens on `develop`.

## On a phone

### In the browser

Etherpad works in the browser on any phone, Android or iPhone. Open your
team's Etherpad address and use it as you would on a computer. There is no
iPhone app.

### Android app

An Android app is in beta. Its APK is not attached to a release yet; it will
ship with the next
[Etherpad Desktop release](https://github.com/ether/etherpad-desktop/releases).
It will not be on Google Play, so you install the APK yourself.

Until then you can build it from source. The
[mobile build instructions](https://github.com/ether/etherpad-desktop/tree/main/packages/mobile#android)
list what you need.

## Next steps

- [Configuration](./configuration.md): `settings.json` and environment variables.
- [Plugins](./plugins.md): add features.
- [Security](./security.md): report a problem and keep your instance updated.
