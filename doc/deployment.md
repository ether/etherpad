# Deployment

This page collects working configurations for deploying Etherpad in production:
running it behind a reverse proxy, hosting it under a subdirectory, terminating
HTTPS natively, running it as a service on Linux, Windows or macOS, load
testing it, and deploying it on Kubernetes.

Etherpad listens on port `9001` by default. Throughout this page the upstream
Etherpad server is assumed to be reachable at `http://127.0.0.1:9001`.

## Running behind a reverse proxy

The recommended production setup is to run Etherpad on `127.0.0.1:9001` and put a
reverse proxy in front of it to terminate TLS, serve a virtual host, and forward
requests.

Etherpad uses WebSockets (via socket.io). The load-bearing part of every proxy
config below is the WebSocket upgrade: the proxy **must** forward the `Upgrade`
and `Connection` headers, or real-time editing will silently fail back to slow
long-polling (or break entirely).

When Etherpad runs behind a proxy you should also set `trustProxy: true` in your
settings so that Etherpad honours the `X-Forwarded-*` headers (correct client IP,
secure-cookie flag, etc.). See the `trustProxy` section in the [Configuration documentation](./configuration.md) for the full details of which headers are trusted.

### Nginx

```nginx
# Map the Upgrade header so WebSockets work. Place this in the http context.
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen      443 ssl;
    listen      [::]:443 ssl;
    server_name pad.example.com;

    ssl_certificate     /etc/nginx/ssl/etherpad.crt;
    ssl_certificate_key /etc/nginx/ssl/etherpad.key;

    location / {
        proxy_pass         http://127.0.0.1:9001;
        proxy_buffering    off;
        proxy_set_header   Host $host;
        proxy_pass_header  Server;

        proxy_set_header   X-Real-IP $remote_addr;
        proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;

        # WebSocket support
        proxy_http_version 1.1;
        proxy_set_header   Upgrade $http_upgrade;
        proxy_set_header   Connection $connection_upgrade;
    }
}

# Redirect plain HTTP to HTTPS
server {
    listen      80;
    listen      [::]:80;
    server_name pad.example.com;
    return 301  https://$host$request_uri;
}
```

### Apache

Enable `mod_proxy`, `mod_proxy_http`, `mod_proxy_wstunnel` and `mod_headers`.
The `mod_proxy_wstunnel` `upgrade=websocket` syntax requires Apache 2.4.47 or
newer.

```apache
<VirtualHost *:443>
    ServerName pad.example.com

    SSLEngine on
    SSLCertificateFile    /etc/ssl/etherpad/etherpad.crt
    SSLCertificateKeyFile /etc/ssl/etherpad/etherpad.key

    ProxyVia On
    ProxyRequests Off
    ProxyPreserveHost On

    # WebSocket traffic (socket.io) must be matched first.
    <Location "/socket.io">
        ProxyPass        "ws://127.0.0.1:9001/socket.io" upgrade=websocket timeout=30
        ProxyPassReverse "ws://127.0.0.1:9001/socket.io"
    </Location>

    <Location "/">
        ProxyPass        "http://127.0.0.1:9001/" retry=0 timeout=30
        ProxyPassReverse "http://127.0.0.1:9001/"
    </Location>
</VirtualHost>
```

### Caddy

Caddy v2 proxies WebSocket connections automatically and obtains/renews a
certificate for you, so the configuration is minimal:

```caddy
pad.example.com {
    reverse_proxy 127.0.0.1:9001
}
```

### Traefik

Traefik v2 also proxies WebSockets transparently. For a Docker deployment, attach
these labels to the Etherpad container:

```yaml
labels:
  - "traefik.enable=true"
  - "traefik.http.routers.etherpad.rule=Host(`pad.example.com`)"
  - "traefik.http.routers.etherpad.entrypoints=websecure"
  - "traefik.http.routers.etherpad.tls.certresolver=myresolver"
  - "traefik.http.services.etherpad.loadbalancer.server.port=9001"
  - "traefik.http.services.etherpad.loadbalancer.passhostheader=true"
```

### HAProxy

HAProxy detects the `Connection: Upgrade` exchange automatically and switches to
tunnel mode once the WebSocket is established. The important value is
`timeout tunnel`, which governs the lifetime of the upgraded connection.

```haproxy
frontend http
    mode http
    bind *:80
    bind *:443 ssl crt /etc/haproxy/certs/etherpad.pem alpn h2,http/1.1
    http-request redirect scheme https code 301 unless { ssl_fc }
    http-request add-header X-Forwarded-Proto https if { ssl_fc }
    default_backend etherpad

backend etherpad
    mode http
    option forwardfor
    timeout client  25s
    timeout server  25s
    timeout tunnel  3600s
    server pad 127.0.0.1:9001
```

### Other proxies

Any other reverse proxy or load balancer works if it does three things:

* Passes WebSocket upgrades through for `/socket.io/` (on a cache such as
  Varnish, send those requests straight to Etherpad, uncached).
* Keeps idle connections open well beyond a minute. socket.io sends a ping
  every 25 seconds and gives up after 20 more, so a proxy timeout of 30
  seconds or less cuts pads off. An hour, as in the HAProxy example, is safe.
* If more than one Etherpad server sits behind it, sends each client to the
  same server every time (sticky sessions). That alone is not enough to run
  several servers; see the warning in the [Kubernetes](#kubernetes-istio)
  section below.

### Let security.txt through

When [`securityContact`](./configuration.md) is set, Etherpad serves a
`security.txt` file ([RFC 9116](https://www.rfc-editor.org/rfc/rfc9116)) at
`/.well-known/security.txt` and `/security.txt`. Many proxy setups send all of
`/.well-known/` to a local certbot/ACME folder, so requests for the first never
reach Etherpad. If yours does, forward that one path to Etherpad and leave
`/.well-known/acme-challenge/` as it is.

Nginx, inside the HTTPS `server` block. An exact (`=`) location wins over any
other location that matches the same path:

```nginx
location = /.well-known/security.txt {
    proxy_pass       http://127.0.0.1:9001;
    proxy_set_header Host $host;
}
```

Apache, inside the `VirtualHost`, after any `<Location>` block that also matches
the path (the last match wins):

```apache
<Location "/.well-known/security.txt">
    ProxyPass "http://127.0.0.1:9001/.well-known/security.txt"
</Location>
```

Caddy, inside the site block. `handle` blocks are mutually exclusive and the
most specific path is tried first:

```caddy
handle /.well-known/security.txt {
    reverse_proxy 127.0.0.1:9001
}
```

Traefik, as extra labels on the Etherpad container. The high priority puts this
router ahead of one that matches the whole of `/.well-known/`:

```yaml
labels:
  - "traefik.http.routers.etherpad-securitytxt.rule=Host(`pad.example.com`) && Path(`/.well-known/security.txt`)"
  - "traefik.http.routers.etherpad-securitytxt.priority=1000"
  - "traefik.http.routers.etherpad-securitytxt.entrypoints=websecure"
  - "traefik.http.routers.etherpad-securitytxt.tls.certresolver=myresolver"
  - "traefik.http.routers.etherpad-securitytxt.service=etherpad"
```

HAProxy, in the `frontend`, above any other `use_backend` rule that matches
`/.well-known/` (the first match wins):

```haproxy
use_backend etherpad if { path /.well-known/security.txt }
```

To check the result, run the command below. The response should contain one or
more `Contact:` lines.

```bash
curl -i https://your-host/.well-known/security.txt
```

## Hosting under a subdirectory

To serve Etherpad from a path such as `https://example.com/pad` rather than from
the root of a domain, the proxy must send the `X-Proxy-Path` header so that
Etherpad rewrites its own asset and API URLs to include the prefix. This header
is honoured regardless of the `trustProxy` setting — see the [Configuration documentation](./configuration.md).

```nginx
location /pad/ {
    rewrite           ^/pad/(.*)$ /$1 break;
    proxy_pass        http://127.0.0.1:9001;
    proxy_buffering   off;
    proxy_set_header  Host $host;
    proxy_set_header  X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header  X-Proxy-Path /pad;

    # WebSocket support
    proxy_http_version 1.1;
    proxy_set_header   Upgrade $http_upgrade;
    proxy_set_header   Connection $connection_upgrade;
}
```

## Native HTTPS without a proxy

Etherpad can terminate TLS itself using Node's native HTTPS server, with no
reverse proxy required. Configure the `ssl` block in `settings.json`:

```json
"ssl": {
  "key":  "/path-to-your/etherpad-server.key",
  "cert": "/path-to-your/etherpad-server.crt",
  "ca":   ["/path-to-your/intermediate-cert1.crt", "/path-to-your/intermediate-cert2.crt"]
}
```

* `key` — path to the private key file.
* `cert` — path to the certificate file.
* `ca` — an (optional) array of intermediate/chain certificate paths.

Restart Etherpad after editing the settings. It will now serve HTTPS on its
configured port.

For local testing you can generate a self-signed certificate with a single
command:

```bash
openssl req -x509 -newkey rsa:4096 -nodes -days 365 \
  -keyout etherpad-server.key -out etherpad-server.crt \
  -subj "/CN=localhost"
```

Make sure the files are readable only by the user that runs Etherpad:

```bash
chmod 400 etherpad-server.key etherpad-server.crt
chown etherpad etherpad-server.key etherpad-server.crt
```

With a self-signed certificate, users can only tell that they reached your
server, and not someone in between, by comparing the certificate's fingerprint
with the one their browser shows (in the certificate details of the address
bar). Print it on the server and give it to your users by another channel:

```bash
openssl x509 -noout -fingerprint -sha256 -in etherpad-server.crt
```

Once the pad is served over HTTPS, a plugin or a custom script that loads
anything over plain `http://` makes the page mixed content: browsers block it
or flag the page as insecure. Load everything over `https://`, or from the
Etherpad server itself.

::: tip
Self-signed certificates trigger browser warnings and are only suitable for
testing. For production, obtain a free, trusted certificate from
[Let's Encrypt](https://letsencrypt.org/), or terminate TLS at a reverse proxy
(see above) and let it manage certificate issuance and renewal.
:::

## Running as a service

Run Etherpad as a service so it starts on boot and is restarted if it stops.
Whatever the operating system, the service starts Etherpad the way
`pnpm run prod` does, as a dedicated user that is not root or an
administrator, and that user owns the Etherpad folder (Etherpad writes to `var/` and, when you
install plugins, to `node_modules/`).

If you installed Etherpad from the apt repository, the package already
installs a systemd service; this section is for installs from source.

### Linux (systemd)

Create a dedicated unprivileged user and install Etherpad into its home
directory (for example `/opt/etherpad`), owned by that user. Don't run
Etherpad as root: `bin/run.sh` refuses to, and a plugin then runs with root's
rights too.

```bash
sudo adduser --system --group --home /opt/etherpad etherpad
```

Create `/etc/systemd/system/etherpad.service`:

```ini
[Unit]
Description=Etherpad collaborative editor
After=network.target

[Service]
Type=simple
User=etherpad
Group=etherpad
WorkingDirectory=/opt/etherpad
Environment=NODE_ENV=production
ExecStart=/usr/bin/pnpm run prod
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Adjust `WorkingDirectory` to your install path and the `ExecStart` path to
wherever `pnpm` lives (`which pnpm`). Then enable and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now etherpad.service

# check status and follow logs
sudo systemctl status etherpad.service
sudo journalctl -u etherpad.service -f
```

To restart Etherpad later, for example after changing `settings.json` or
installing a plugin from the command line, run
`sudo systemctl restart etherpad.service`.

### Windows (NSSM)

Windows has no built-in way to run a Node.js program as a service, so use
[NSSM](https://nssm.cc/), the Non-Sucking Service Manager. The service runs
Node.js directly with the same command that `pnpm run prod` runs, which avoids
depending on where `pnpm` was installed.

In an administrator command prompt, with Etherpad in `C:\etherpad` and
`nssm.exe` on your `PATH` (`where node` shows the path to `node.exe`):

```bat
nssm install etherpad "C:\Program Files\nodejs\node.exe" --require tsx/cjs node/server.ts
nssm set etherpad AppDirectory C:\etherpad\src
nssm set etherpad AppEnvironmentExtra NODE_ENV=production
nssm set etherpad AppStdout C:\etherpad\var\etherpad.log
nssm set etherpad AppStderr C:\etherpad\var\etherpad.log
nssm start etherpad
```

NSSM creates the service under the Local System account, which has full rights
on the machine. To run it as an ordinary local user instead, give that user
write access to `C:\etherpad` and run
`nssm set etherpad ObjectName .\etherpad <password>`. Restart the service with
`nssm restart etherpad`, and remove it with `nssm remove etherpad confirm`.

### macOS (launchd)

Create a user called `etherpad` (in **System Settings → Users & Groups**), install
Etherpad into a folder it owns, for example `/usr/local/etherpad`, and save the
following as `/Library/LaunchDaemons/org.etherpad.etherpad.plist`. Replace the
path to `node` with the output of `which node` (`/opt/homebrew/bin/node` with
Homebrew on Apple silicon, `/usr/local/bin/node` on Intel):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>org.etherpad.etherpad</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>--require</string>
    <string>tsx/cjs</string>
    <string>node/server.ts</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/usr/local/etherpad/src</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key>
    <string>production</string>
  </dict>
  <key>UserName</key>
  <string>etherpad</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/usr/local/etherpad/var/etherpad.log</string>
  <key>StandardErrorPath</key>
  <string>/usr/local/etherpad/var/etherpad.log</string>
</dict>
</plist>
```

Load it, and restart it later, with:

```bash
sudo launchctl bootstrap system /Library/LaunchDaemons/org.etherpad.etherpad.plist
sudo launchctl kickstart -k system/org.etherpad.etherpad
```

## Load testing

To find out how many people your server can take, on one pad or across many
pads, use [etherpad-load-test](https://github.com/ether/etherpad-load-test). It
connects simulated readers ("lurkers") and writers ("authors") to a pad and
keeps adding them until Etherpad stops keeping up:

```bash
npm install -g etherpad-load-test
etherpad-loadtest https://pad.example.com/p/loadtest -l 50 -a 10 -d 60
```

The tool connects the way a browser does, without logging in, so it only works
while `loadTest` is `true` in `settings.json`:

```json
"loadTest": true
```

::: danger
With `loadTest` set to `true`, Etherpad skips authentication and authorization
for every request, not only the load tester's, and logs a warning saying so at
startup. Use it on a test instance, or set it back to `false` and restart
Etherpad as soon as the test is over.
:::

The tool's README lists the other modes, such as testing many pads at once and
the sweep mode that writes a report. To see what the server was doing during a
test, turn on the metrics described on the [Stats](./stats.md) page.

## Kubernetes (Istio)

The following manifest deploys Etherpad behind an Istio ingress gateway. It
defines three resources: a `Gateway` (TLS + hostname), a `VirtualService`
(routing with WebSocket-friendly timeouts), and a `DestinationRule` (sticky
sessions via the socket.io `io` cookie).

It assumes:

* Istio >= 1.18
* A `Service` named `etherpad` in the `etherpad` namespace, on port `9001`
* A TLS secret `etherpad-tls` provisioned in the gateway namespace
* You replace `<your-host>` with your own hostname

::: warning
Sticky sessions are necessary but **not** sufficient for a multi-replica
Etherpad deployment. Multi-replica also needs the socket.io Redis adapter so
that pad state is shared across pods. Without it, two clients editing the same
pad but routed to different pods will see divergent state.

Recommendation: start with `replicas: 1` plus good failover, and only go
multi-replica once the Redis adapter is wired up.
:::

```yaml
apiVersion: networking.istio.io/v1beta1
kind: Gateway
metadata:
  name: etherpad
  namespace: etherpad
spec:
  selector:
    istio: ingressgateway
  servers:
    - port:
        number: 443
        name: https
        protocol: HTTPS
      tls:
        mode: SIMPLE
        credentialName: etherpad-tls
      hosts:
        - <your-host>
    - port:
        number: 80
        name: http
        protocol: HTTP
      hosts:
        - <your-host>
      tls:
        httpsRedirect: true

---
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: etherpad
  namespace: etherpad
spec:
  hosts:
    - <your-host>
  gateways:
    - etherpad
  http:
    - match:
        - uri:
            prefix: /
      route:
        - destination:
            host: etherpad
            port:
              number: 9001
      # No per-request timeout — websockets and long-polling sit on the
      # connection indefinitely. The default of 15s kills WS upgrades.
      timeout: 0s

---
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: etherpad
  namespace: etherpad
spec:
  host: etherpad
  trafficPolicy:
    loadBalancer:
      # Sticky sessions on the socket.io session cookie. Required so that
      # long-polling fallback requests land on the same pod that owns the
      # session state.
      consistentHash:
        httpCookie:
          name: io
          ttl: 0s   # session cookie, expires with the browser tab
    connectionPool:
      tcp:
        maxConnections: 10000
      http:
        # Must comfortably exceed socket.io's pingInterval (25s) +
        # pingTimeout (20s). 1h is conservative.
        idleTimeout: 3600s
        h2UpgradePolicy: UPGRADE
        http1MaxPendingRequests: 1000
```
