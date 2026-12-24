# Cross-platform deployment

How to install Overseeker on macOS, Windows and Linux (bundled one-command
installer, bare Node, or Docker), use other machines as device hosts through
Open Terminal, and open the app on a phone as a PWA over a user-managed
Tailscale tailnet.

Overseeker targets Node.js 24+ across macOS, Linux, and Windows, and ships a
Docker image (`node:24-bookworm-slim`) alongside per-user installers for Unix
(`scripts/install/install.sh`) and Windows (`scripts/install/install.ps1`).
See §8 for platform notes and [`scripts/install/README.md`](../scripts/install/README.md)
for installer options and `-DryRun` / `--dry-run` validation.

Overseeker is three things on the network:

```
 phone / laptop / tablet ── HTTPS or tailnet ──► Overseeker server  (Node + Postgres)
                                                     │  serves API + built SPA
                                                     │  talks to devices
                                                     ▼
                                      Open Terminal on each device host
                                          (PTY, files, browser, desktop)
```

- **Server** — `apps/server` (Fastify, TypeScript via `tsx`) + `apps/web`
  (React/Vite bundle). State is Postgres: a `pg` pool when `DATABASE_URL` is a
  `postgres://` URL, otherwise embedded PGlite — in-memory by default (dev,
  data lost on restart) or persistent on disk with a `pglite:///abs/path` URL
  (what the bundled installer configures).
- **Device host** — a machine running
  [Open Terminal](https://github.com/open-webui/open-terminal), registered in
  **Devices**. The built-in `local` device opens a shell on the server host
  itself.
- **Phone/PWA** — the same web UI, reachable over Tailscale and installed to the
  home screen. Overseeker does not create tunnels or manage the tailnet.

---

## 0. One-command install (bundled, macOS / Linux / Windows)

`scripts/install/install.sh` (macOS, Linux) and
`scripts/install/install.ps1` (Windows) install a complete machine —
the **hub** (Overseeker server + Open Terminal) or a **node** (device host) —
without `sudo`/administrator rights, entirely under a per-user prefix. They
install everything except Tailscale.

macOS / Linux — hub:

```sh
git clone --depth 1 https://github.com/hzumbru1/overseeker.git ~/.overseeker/src && bash ~/.overseeker/src/scripts/install/install.sh --mode hub
```

macOS / Linux — node:

```sh
git clone --depth 1 https://github.com/hzumbru1/overseeker.git ~/.overseeker/src && bash ~/.overseeker/src/scripts/install/install.sh --mode node
```

Windows (PowerShell) — hub:

```powershell
git clone --depth 1 https://github.com/hzumbru1/overseeker.git "$env:USERPROFILE\.overseeker\src"; powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.overseeker\src\scripts\install\install.ps1" -Mode hub
```

Windows — node:

```powershell
git clone --depth 1 https://github.com/hzumbru1/overseeker.git "$env:USERPROFILE\.overseeker\src"; powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.overseeker\src\scripts\install\install.ps1" -Mode node
```

The repository checkout lives directly at `~/.overseeker/src` (Windows:
`%USERPROFILE%\.overseeker\src`). The installer updates that checkout
on re-runs; **to upgrade, re-run only the installer command** (the trailing
`bash …` / `powershell …`), because the leading `git clone` fails once the
destination exists.

**Bundled components** (nothing in this list needs a separate install):

| Component | Where |
| --- | --- |
| Node.js ≥ 24.9 | reused from the system, or the official Node 24.22.3 tarball in `<prefix>/node` (Windows: per-user zip, or winget when elevated) |
| OpenCode 2.x | reused when already installed, or `@opencode/cli` pinned in `<prefix>/opencode`; not used with a container sandbox |
| Repository checkout | `<prefix>/src` (Windows: `<root>\src`) |
| npm dependencies + built SPA | `npm ci` + `npm run build -w apps/web` → `<prefix>/src/apps/web/dist` |
| uv + Open Terminal | uv 0.13.15 pinned + SHA-256 verified; `uv tool install 'open-terminal==0.18.9'`, shim in `<prefix>/bin` (Windows: `%USERPROFILE%\.local\bin`) |
| Open Terminal API token | `<prefix>/etc/open-terminal.env` (mode 600); Windows: `<root>\open-terminal.key` (current-user ACL) |
| Persistent database | `<prefix>/data` via `DATABASE_URL=pglite://<prefix>/data` (Windows: `<root>\data`) |
| Launchers + services | `<prefix>/bin/overseeker-server`, `overseeker-terminal`; launchd agents, systemd user units or Scheduled Tasks (below) |

**Ports and URLs.** The hub listens on `127.0.0.1:8787` (web UI, API, WebSocket)
and Open Terminal on `127.0.0.1:18080` (device panes). Both bind loopback by
default. Use `--host` / `--public-url` (or `HOST` / `PUBLIC_URL` in
`<prefix>/etc/hub.env`) to accept tailnet/LAN traffic or to put an HTTPS origin
in front; the Windows installer keeps both on loopback and its launcher sets
`HOST`/`PUBLIC_URL` itself (edit `windows-task.ps1` to change them).

**Token.** The installer generates a 256-bit Open Terminal API key, prints it in
the summary, and reuses it on re-runs. It is the **device token**: in the hub UI
open **Devices → Add device**, kind `open-terminal`, name e.g. "This machine",
base URL `http://127.0.0.1:18080` (hub's own Open Terminal) and the token. The key grants command/file access as your OS user; the server encrypts device
tokens at rest with AES-256-GCM using `INSTANCE_SECRET_KEY` and never returns
them to the browser. Still treat database backups and `INSTANCE_SECRET_KEY` as
sensitive material.

**Default database.** Hub mode sets
`DATABASE_URL=pglite://<prefix>/data` — a persistent, embedded Postgres in the
prefix. It needs no database server, survives restarts and is flushed on
shutdown; only one Overseeker server process may use a directory at a time. Edit
`<prefix>/etc/hub.env` (or the `windows-task.ps1` assignment) to use a
`postgres://…` server instead; `:memory:` is in-memory and data is lost on exit.

**Services** (per-user; the installers only manage their own units/tasks):

| OS | Hub service | Device service | Status / restart |
| --- | --- | --- | --- |
| macOS | launchd agent `dev.overseeker.server` | `dev.overseeker.open-terminal` | `launchctl print gui/$(id -u)/dev.overseeker.server`, `launchctl kickstart -k gui/$(id -u)/dev.overseeker.server` |
| Linux (systemd `--user`) | `overseeker-server.service` | `overseeker-open-terminal.service` | `systemctl --user status overseeker-server.service`, `systemctl --user restart overseeker-server.service` |
| Windows | Scheduled Task `Overseeker Server` | `Overseeker Open Terminal` | `Get-ScheduledTask -TaskName 'Overseeker Server'`, `Start-ScheduledTask` / `Stop-ScheduledTask` |

Logs: `<prefix>/logs/server.log` and `open-terminal.log` (Windows:
`<root>\logs\server.log`, `terminal.log`, plus `.error.log`/`.launcher.log`).
Linux user units run only while the user has a session; `loginctl
enable-linger "$USER"` keeps them running after logout.

**Upgrade / re-run.** Re-run the installer command: it fast-forwards the
checkout, runs `npm ci`, rebuilds the SPA and restarts its own services. It is
idempotent and non-destructive (files it replaces are backed up as
`.bak.<timestamp>`; it never deletes the prefix and never touches unrelated
services). `<prefix>/data` must be backed up before major upgrades — see §9.

**Tailscale is manual.** Neither installer installs or configures Tailscale:
join the tailnet yourself, then expose the hub with `tailscale serve --bg 8787`
(HTTPS) or bind a tailnet address. Everything else is in
[`scripts/install/README.md`](../scripts/install/README.md).

---

## 1. Server on macOS (Node)

Prerequisites:

- Node.js **24+** (`brew install node@24`, `nvm install 24`, or nodejs.org).
- Xcode Command Line Tools for the `node-pty` native build:
  `xcode-select --install`.
- npm 11 (ships with Node 24).

Or run the bundled installer from §0 and skip the manual steps below (its
services are already running); the manual path is for development or when you
want to control every step.

Run from the repository root:

```sh
npm ci
npm run dev          # API on :8787 + Vite UI on :5173 (dev)
# or:
npm run build -w apps/web
npm start -w apps/server        # API on http://127.0.0.1:8787
```

Every npm command runs from the repository root. `npm run dev` runs both
processes and proxies `/api` (HTTP + WebSocket) from the Vite UI to the API. For
a local production-style run, build the SPA first: the server serves
`apps/web/dist` (resolved from `apps/server/src/app.ts`, or a `WEB_DIST`
override) and `npm start -w apps/server` opens <http://127.0.0.1:8787>.

The server listens on `127.0.0.1` by default. To accept connections from other
machines, set `HOST=0.0.0.0` (and use a firewall/ACL), or keep it on loopback and
front it with `tailscale serve` / a reverse proxy:

```sh
HOST=0.0.0.0 PORT=8787 PUBLIC_URL='https://overseeker.example.com' npm start -w apps/server
```

Optional convenience script: `scripts/host/bootstrap.sh` checks Node, runs
`npm ci`, and with `--build` typechecks and builds the SPA. The bundled
one-command installer (§0) does all of this plus the services, Open Terminal and
the token.

## 2. Server on Windows (Node)

Windows is supported for the server (not just for device hosts). The bundled
installer (§0) is the recommended path on Windows; the manual steps below are
the equivalent:

1. Install Node 24+ (`winget install OpenJS.NodeJS.LTS`, or the
   nodejs.org installer). npm 11 is bundled.
2. Install dependencies from PowerShell at the repository root:

   ```powershell
   npm ci
   npm run typecheck
   npm run build -w apps/web
   npm start -w apps/server
   ```

   `node-pty` ships `win32-x64`/`win32-arm64` prebuilds, so no Visual Studio
   build tools are required for a normal install. If npm falls back to
   compiling, install **Visual Studio Build Tools** with the "Desktop
   development with C++" workload and re-run `npm ci`.

3. The server defaults to `127.0.0.1:8787`. To reach it from the tailnet/LAN,
   allow the port on the **Private** profile, then set `HOST`:

   ```powershell
   New-NetFirewallRule -DisplayName "Overseeker 8787" -Direction Inbound `
     -Protocol TCP -LocalPort 8787 -Action Allow -Profile Private

   $env:HOST = "0.0.0.0"
   $env:PUBLIC_URL = "http://<your-host>:8787"
   npm start -w apps/server
   ```

   Use `setx` for persistence, or run the server as a Windows Service (NSSM,
   Task Scheduler at logon, or a Windows container).

4. **Local terminal:** on Windows the local PTY spawns `%ComSpec%` (usually
   `cmd.exe`) and falls back to `powershell.exe` with `-NoLogo` when `ComSpec`
   is unset (see `apps/server/src/device/local.ts`). node-pty drives ConPTY
   (Windows 10 1809+). On POSIX hosts the shell is `$SHELL`, falling back to
   `/bin/zsh`. The bundled Docker image is Linux and uses `/bin/bash`.

5. Prefer WSL2 if you want the Linux behavior end-to-end: run the Docker/Linux
   instructions inside WSL2 and reach the server from Windows via
   `http://localhost:8787` (WSL2 forwards localhost).

`scripts/host/bootstrap.ps1` automates the Node check, `npm ci`, optional
`-Build`, and optional `-OpenTerminal` install.

## 3. Server on Linux (Node)

The bundled installer from §0 is the one-command alternative (it installs Node
if needed, the checkout, deps, the web build, Open Terminal, the token and
systemd user units); the manual path is:

```sh
# Node 24+: NodeSource, nvm, or your distro's nodejs 24 package.
sudo apt-get update && sudo apt-get install -y build-essential python3 git
# From the repository root:
npm ci
npm run build -w apps/web
HOST=0.0.0.0 PUBLIC_URL='https://overseeker.example.com' npm start -w apps/server
```

A minimal systemd unit (adjust `User`, `WorkingDirectory` and the npm path):

```ini
[Unit]
Description=Overseeker server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=overseeker
WorkingDirectory=/opt/overseeker
EnvironmentFile=/etc/overseeker.env
ExecStart=/usr/bin/npm start -w apps/server
Restart=on-failure
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

`/etc/overseeker.env` holds `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=8787`,
`DATABASE_URL=…`, `PUBLIC_URL=…` and any `OIDC_*` values. Put a TLS reverse
proxy (Caddy/nginx/`tailscale serve`) in front for anything beyond localhost;
the app does not terminate TLS itself. Set `PUBLIC_URL=https://…` (or
`COOKIE_SECURE=1`) so the `wb_session` cookie is sent with `Secure`; the auth
rate limiter (`AUTH_RATE_LIMIT_*`) and audit retention
(`AUDIT_RETENTION_DAYS`) are optional and documented in the runbook.

## 4. Server via Docker (all host OSes)

`Dockerfile` is a multi-stage Node 24 build: it installs dependencies, builds the
web bundle (`apps/web/dist`), installs production dependencies in a separate
stage, and produces a slim runtime image that runs
`apps/server/src/index.ts` with `tsx` as a **non-root** user. The image exposes
`GET /health` as its healthcheck. Both `Dockerfile` and `docker-compose.yml` live
at the repository root.

```sh
docker build -t overseeker:latest .
docker run --rm -p 127.0.0.1:8787:8787 \
  -e DATABASE_URL='postgres://overseeker:overseeker@host.docker.internal:5432/overseeker' \
  -e PUBLIC_URL='http://127.0.0.1:8787' \
  overseeker:latest
curl -fsS http://127.0.0.1:8787/health
```

- The container sets `HOST=0.0.0.0`, `PORT=8787`, `SHELL=/bin/bash`,
  `NODE_ENV=production` and `WEB_DIST=/app/apps/web/dist` (the static
  integration's SPA directory; its default resolves to the same path from
  `apps/server/src/app.ts`). `PUBLIC_URL` must be the URL users actually visit
  (it also builds the default OIDC callback URL).
- The local terminal inside the container is a shell **in the container**, not
  on the Docker host. Register the host itself as an `open-terminal` device if
  you want host control.
- Linux hosts: `host.docker.internal` needs
  `--add-host=host.docker.internal:host-gateway`; on Docker Desktop it works
  out of the box.

### Docker Compose (app + Postgres 16)

`docker-compose.yml` (at the repository root, next to `Dockerfile`) runs the app plus
`postgres:16` with a named `pgdata` volume, healthchecks and ordering. This is
the primary install path — the full guide is [`docs/docker.md`](docker.md)
(first run, env file, data volume, updates, Tailscale); the short version:

```sh
cp .env.example .env                  # then set POSTGRES_PASSWORD + INSTANCE_SECRET_KEY
docker compose up -d --build          # Compose v2 plugin
docker-compose up -d --build          # standalone docker-compose
docker compose ps
curl -fsS http://127.0.0.1:8787/health
```

`POSTGRES_PASSWORD` and `INSTANCE_SECRET_KEY` are **required** — the stack
refuses to start without them, and there are deliberately no default
credentials or keys. The remaining environment is optional (see
`.env.example`): `POSTGRES_USER`, `POSTGRES_DB`, `PUBLIC_URL`,
`OVERSEEKER_BIND`, `OVERSEEKER_PORT`, and `OIDC_*` (empty
`OIDC_ISSUER`/`OIDC_CLIENT_ID` disables SSO). The app is published on loopback
by default; set `OVERSEEKER_BIND=<tailnet-ip>` or `0.0.0.0` to reach it from
other devices. Update a running stack with `bash scripts/docker-update.sh`
(pull + recreate, `pgdata` preserved); never `docker compose down -v` on a
live install — that deletes the database.

Compose also documents the Tailscale patterns (bind to the tailnet IP, or
`tailscale serve` in front of a loopback-bound app); on a Linux host that must
join the tailnet itself, `network_mode: host` is an option.

## 5. Configuration reference

| Variable | Default | Notes |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Set `0.0.0.0` in containers or to accept LAN/tailnet traffic. |
| `PORT` | `8787` | API and (with the static integration) the SPA. |
| `DATABASE_URL` | `:memory:` | Unset/anything else = embedded PGlite, in-memory and lost on restart. `pglite:///abs/dir` = persistent embedded Postgres in that directory (one server process per directory; the bundled installer uses `pglite://<prefix>/data`). `postgres://…` = durable `pg` pool. Postgres 14+ works; the compose file pins 16. |
| `PUBLIC_URL` | `http://127.0.0.1:<PORT>` | Public origin; default OIDC redirect is `${PUBLIC_URL}/api/auth/oidc/callback`. |
| `WEB_DIST` | resolved from `apps/server/src/app.ts` (`../../web/dist`) | Directory served as the SPA. The Docker image sets it to `/app/apps/web/dist`; override it if you serve the bundle from another path. |
| `SHELL` | POSIX: `$SHELL` → `/bin/zsh`; Windows: `%ComSpec%` → `powershell.exe` | Shell used by the local terminal. The Docker image sets `/bin/bash`. |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | unset | All three (issuer + client id at least) enable SSO. |
| `OIDC_REDIRECT_URI` | `${PUBLIC_URL}/api/auth/oidc/callback` | Must match the IdP registration exactly. |
| `OIDC_SCOPES` | `openid email profile` | |
| `OIDC_DEFAULT_ORG_SLUG`, `OIDC_ROLE`, `OIDC_AUTO_PROVISION` | unset / `member` / `true` | See [Enterprise Security, SSO, SCIM & 2FA](guides/04-enterprise-security-sso-scim-2fa.md). |

`npm run dev` starts the Vite UI on `:5173` with a proxy to `:8787`; a
production deployment serves `apps/web/dist` from the server (or from any static
host that proxies `/api` and WebSocket upgrades to `:8787`). The bundled
installer writes the hub's variables to `<prefix>/etc/hub.env` (Windows:
`windows-task.ps1` sets them in the launcher), so the table above also documents
what to edit there.

## 6. Device hosts (Open Terminal)

Open Terminal is a separate self-hosted service that gives Overseeker a shell,
files, browser tabs and (optionally) a desktop on another machine. Install it on
each device host; Overseeker only stores its base URL and API key.

> The API key grants command/file access as the Open Terminal OS user. Keep it
> secret, bind Open Terminal to loopback or the tailnet, and don't expose it to
> the public internet.

### macOS device host

```sh
brew install uv                    # the bundled installer instead pins uv 0.13.15 and verifies its SHA-256
uv tool install 'open-terminal==0.18.9'

# local-only (Overseeker on this machine, or over an SSH/Tailscale tunnel)
open-terminal run --host 127.0.0.1 --port 18080 --api-key "$OPEN_TERMINAL_API_KEY"

# reachable from another Overseeker server on the tailnet
open-terminal run --host "$(tailscale ip -4)" --port 18080 --api-key "$OPEN_TERMINAL_API_KEY"
```

For the **Desktop** pane, Open Terminal host mode needs macOS Screen Recording
and Accessibility permissions for the process (System Settings → Privacy &
Security). Browser tabs need Open Terminal's browser dependencies
(Playwright/Chromium); see the Open Terminal docs for macOS setup.

### Linux device host

```sh
# uv: package manager, or the pinned release the bundled installer uses
# (0.13.15, SHA-256 verified) — never pipe the unversioned vendor script into a shell
uv tool install 'open-terminal==0.18.9'
open-terminal run --host 127.0.0.1 --port 18080 --api-key "$OPEN_TERMINAL_API_KEY"
```

- Debian/Ubuntu: `open-terminal install-deps` installs the desktop/browser
  packages; Linux desktop mode uses a virtual XFCE/GNOME session (no physical
  monitor needed) unless you opt into host mode.
- Bind to `0.0.0.0` only behind a firewall/tailnet ACL; on a tailnet, bind the
  tailscale IP instead.
- Docker alternative: `docker run -d --name open-terminal --restart
  unless-stopped -p 127.0.0.1:18080:8000 -v open-terminal:/home/user
  -e OPEN_TERMINAL_API_KEY=… ghcr.io/open-webui/open-terminal:latest`. Note
  this gives a shell **inside the container**, not on the host.

### Windows device host

```powershell
winget install astral-sh.uv        # the bundled installer instead pins uv 0.13.15 and verifies its SHA-256
uv tool install 'open-terminal==0.18.9'

$env:OPEN_TERMINAL_API_KEY = "change-me"
open-terminal run --host 127.0.0.1 --port 18080 --api-key $env:OPEN_TERMINAL_API_KEY
```

- Use the full path to `open-terminal.exe` (e.g.
  `%USERPROFILE%\.local\bin\open-terminal.exe`) if the tool shim is not on
  `PATH` for the process.
- To reach it from another machine, allow the port on the Private firewall
  profile and bind `--host 0.0.0.0` or the tailnet IP; loopback + Tailscale
  Serve/SSH forwarding is safer.
- The terminal/files panes work with the Windows shell; browser and desktop
  panes depend on Playwright/Chromium and the logged-in desktop session (and
  FFmpeg for desktop audio), so macOS/Linux device hosts are the better-tested
  option for those panes. On Windows, prefer WSL2 + the Linux instructions if
  you want the Linux desktop stack.
- Open Terminal also supports private local IPC on Windows (named pipes, e.g.
  `--ipc \\.\pipe\open-terminal-private`) for same-machine clients.

Node mode now binds Open Terminal to the machine's Tailscale IPv4 automatically
when `tailscale ip -4` is available, so a hub on another machine can reach it.
Override with `--terminal-bind <ip>` (macOS/Linux) or `-TerminalBind <ip>`
(Windows); loopback remains the fallback when Tailscale is unavailable.

### Register a device

1. In the UI open **Devices** → Kind `open-terminal`.
2. Enter a **Name**, the **Base URL** the *server* can reach
   (`http://100.x.y.z:18080`, `http://device.tailnet.ts.net:18080`, …) and the
   device token (the `--api-key` value).
3. A configured device enables Files/Terminal/Browser/Desktop panes. A device
   without a token is registered but its panes stay disabled. A device the
   server cannot route to returns 502, not a timeout in the UI.

The built-in **local** device needs no configuration: it opens a shell on the
server host (POSIX shell or Windows ComSpec/PowerShell, see §2).

## 7. Phone PWA over user-managed Tailscale

Overseeker ships a web-app manifest and a production-only service worker, so
the UI can be installed to a phone home screen. Overseeker does not create
tunnels, wireguard configs or ACLs — the tailnet is yours to manage.

1. **Join the tailnet.** Install Tailscale on the server host and the phone,
   log both into the same tailnet, and enable **MagicDNS** in the admin console
   (DNS → MagicDNS). `tailscale status` should list the server by name.
2. **Reach the server.**
   - Plain tailnet HTTP: `http://<server>.<tailnet>.ts.net:8787` (WireGuard-
     encrypted in transit). Set `OVERSEEKER_BIND`/`HOST` so the server listens
     on the tailnet interface.
   - HTTPS (recommended, and required for the service worker/PWA install):
     ```sh
     tailscale serve --bg 8787        # HTTPS on https://<server>.<tailnet>.ts.net
     ```
     Requires MagicDNS + HTTPS certificates enabled for the tailnet; then set
     `PUBLIC_URL=https://<server>.<tailnet>.ts.net` so OIDC redirect URLs match.
     A reverse proxy with a real certificate works the same way.
3. **Install it.** Open the URL on the phone:
   - iOS/iPadOS Safari → Share → **Add to Home Screen**.
   - Android Chrome → menu → **Install app** / **Add to Home screen**.
   On plain-HTTP tailnet URLs the service worker cannot register (not a secure
   context), so offline/app-shell caching and the Android install prompt are
   unavailable; iOS still adds a home-screen shortcut. Use HTTPS for the full
   PWA experience.
4. **Restrict access with ACLs.** Example (adapt tags to your tailnet):
   ```jsonc
   {
     "tagOwners": { "tag:overseeker": ["autogroup:admin"], "tag:device": ["autogroup:admin"] },
     "acls": [
       // members may use the web app
       { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:overseeker:8787"] },
       // only the Overseeker server may reach device Open Terminal ports
       { "action": "accept", "src": ["tag:overseeker"], "dst": ["tag:device:18080"] }
     ]
   }
   ```
   Put the server and device hosts behind ACL tags, and don't expose the
   Overseeker port to the public internet.
5. **Mixed-content caveat.** The Browser pane loads the device's capability URL
   in an iframe. If Overseeker is served over HTTPS, the browser blocks an
   `http://` device frame ("mixed content"). Fixes: put Open Terminal behind
   HTTPS on the device (or use `tailscale serve` there too), or access
   Overseeker over HTTP on the tailnet/localhost instead of HTTPS. Desktop,
   terminal and files panes are proxied by the server and are not affected.

The phone experience: chats, terminals and panes work on a phone browser, but
the UI is designed for a desktop first — expect cramped panes, and use the
device's own browser when a pane needs a wide screen.

## 8. Cross-platform behavior and CI

| Area | macOS / Linux | Windows |
| --- | --- | --- |
| Local terminal shell | `$SHELL`, fallback `/bin/zsh` | `%ComSpec%` (cmd.exe), fallback `powershell.exe -NoLogo` |
| PTY layer | node-pty POSIX PTY | node-pty ConPTY (Windows 10 1809+) |
| `node-pty` install | prebuilds on macOS; compiles on Linux (needs `build-essential` + `python3`) | prebuilds (`win32-x64`, `win32-arm64`); VS Build Tools only if compiling |
| npm workspace scripts | POSIX shell | npm's cmd shell; `npm run …` scripts are portable |
| Docker image | native | Docker Desktop / WSL2 |
| Tests | full suite | unit-level only (no POSIX PTY suites) |

CI can run `npm ci`, `npm run typecheck`, `npm run build -w apps/web`, and the
**full test suite on Linux** (Ubuntu has the C++ toolchain preinstalled for
`node-pty`), while macOS and Windows verify install, typecheck, and bundle build.
Why: the terminal, e2e and remote suites spawn a real POSIX PTY and expect POSIX
shell behavior (`$SHELL`, `/bin/zsh` fallbacks, Unix sockets/ports). PGlite is
WASM, so no external database service is required in CI. When changing
`Dockerfile`, verify it locally with `docker build -t overseeker:latest .` from
the repository root, and let `docker compose up -d --build` pick it up for
deployments.

## 9. Backup and upgrade

**What to back up:** the Postgres database and `INSTANCE_SECRET_KEY`. There
are no separate uploads or blob stores; everything (users, orgs, sessions,
devices including their AES-256-GCM encrypted Open Terminal tokens,
conversations, messages, usage, audit, OIDC state) lives in Postgres. Device
tokens and other sealed secrets are encrypted at rest with AES-256-GCM using
`INSTANCE_SECRET_KEY` — treat both database backups and `INSTANCE_SECRET_KEY`
as sensitive material, and back up the key alongside the database so sealed
records remain decryptable on restore.

**No database means no durability.** With no `DATABASE_URL` the server uses
embedded in-memory PGlite: restarting the server loses all data. Hub mode of the
bundled installer (§0) sets `DATABASE_URL=pglite://<prefix>/data`, so a machine
installed that way is durable by default; otherwise set `DATABASE_URL` (to a
`pglite://…` directory or a `postgres://…` server) or use the compose stack for
anything you want to keep.

Backing up the bundled installer's persistent embedded database means copying
`<prefix>/data` while the hub is stopped (one server process per data directory):

```sh
# macOS (stop the hub agent, copy the data directory, start it again)
launchctl bootout gui/$(id -u)/dev.overseeker.server 2>/dev/null || true
cp -a ~/.overseeker/data "$HOME/overseeker-data-$(date +%F)"
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.overseeker.server.plist

# Linux (systemd user unit)
systemctl --user stop overseeker-server.service
cp -a ~/.overseeker/data "$HOME/overseeker-data-$(date +%F)"
systemctl --user start overseeker-server.service
```

```powershell
# Windows
Stop-ScheduledTask -TaskName 'Overseeker Server'
Copy-Item "$env:USERPROFILE\.overseeker\data" "$env:USERPROFILE\overseeker-data-$(Get-Date -Format yyyy-MM-dd)" -Recurse
Start-ScheduledTask -TaskName 'Overseeker Server'
```

Docker Compose:

```sh
# logical dump (recommended; restores into a same-or-later Postgres 16)
docker compose exec -T postgres pg_dump -U overseeker -d overseeker -Fc \
  > overseeker-$(date +%F).dump

# restore after recreating the stack
docker compose up -d postgres
docker compose exec -T postgres pg_restore -U overseeker -d overseeker --clean --if-exists \
  < overseeker-<YYYY-MM-DD>.dump

# or snapshot the volume while the stack is stopped
docker compose stop app postgres
docker run --rm -v overseeker_pgdata:/data -v "$PWD":/backup alpine \
  tar czf /backup/pgdata-$(date +%F).tgz -C /data .
docker compose start postgres app
```

(Node/Postgres install) `pg_dump`/`pg_restore` work the same way; put them in a
cron/systemd timer. Stop the app or dump during low activity — there is no WAL
archiving or point-in-time recovery.

**Upgrade.**

- Bundled installer (§0): re-run **only the installer command** (the trailing
  `bash …` / `powershell …`). It fast-forwards `<prefix>/src`, runs `npm ci`,
  rebuilds the SPA and restarts its own services; it is idempotent and
  non-destructive (backups as `.bak.<timestamp>`). Do not re-run the leading
  `git clone` — that destination exists after the first install. Back up the
  database first (above).
- Docker: `docker compose build --pull && docker compose up -d` (or
  `docker pull` a pinned image tag). The old image keeps running until the new
  container is healthy; `docker compose logs -f app` and `curl /health` verify
  it. Roll back by re-running the previous image tag.
- Node: stop the server, run `git pull` at the repository root,
  `npm ci`, `npm run build -w apps/web`, and restart.
- Schema changes are additive `CREATE TABLE IF NOT EXISTS` /
  `ALTER TABLE … ADD COLUMN IF NOT EXISTS` applied at startup. There is **no
  migration tooling and no down migration** — back up before upgrading, and
  expect a rollback only to a DB snapshot, not an automatic schema downgrade.
- Node version: keep Node 24+ (CI and the Docker image target Node 24).
- Upgrade Open Terminal on device hosts separately (`uv tool upgrade
  open-terminal` or pull a newer image) and re-check the device in the UI.

## 10. Troubleshooting (cross-platform)

| Symptom | Fix |
| --- | --- |
| `node-pty` build error during `npm ci` | macOS: `xcode-select --install`. Linux: `build-essential python3 make g++`. Windows: install VS Build Tools (C++ workload) or rely on the win32 prebuilds. Then `rm -rf node_modules && npm ci` at the repository root. |
| `git clone` fails: destination already exists | `~/.overseeker/src` is already a checkout. Upgrade by re-running only the installer command (see §0); the installer updates that checkout itself. |
| Bundled-install hub serves the API but the UI is 404 | Hub mode builds the SPA itself; re-run the installer and check `<prefix>/logs/server.log`. The built bundle is at `<prefix>/src/apps/web/dist` (`WEB_DIST` in `hub.env`). |
| Windows Scheduled Task won't start or the service exits | Check `<root>\logs\server.launcher.log` and `terminal.error.log`; confirm `node-path.txt`/`open-terminal-path.txt` point at existing executables and that the task runs only when the user is logged on (`Get-ScheduledTask -TaskName 'Overseeker Server'`). |
| Local terminal fails immediately on Windows | Check `%ComSpec%` / PowerShell is on `PATH`; the terminal spawns `ComSpec` (fallback `powershell.exe -NoLogo`). For PowerShell 7, set `ComSpec` to the shim or run the server from a PowerShell session where `pwsh` resolves. |
| Docker container healthy but UI is API-only/404 | The static SPA must be served from `apps/web/dist`; build it (`npm run build -w apps/web`) so the image contains it, and start the server from the app root (`/app` in the image). |
| `docker compose` says `unknown command` | The Compose v2 plugin isn't installed; use standalone `docker-compose`, or install the plugin (`docker-compose-plugin`). |
| App unreachable from phone over Tailscale | Server must bind the tailnet interface: `HOST=0.0.0.0` / `OVERSEEKER_BIND=<tailnet-ip>`, host firewall allows :8787, and ACLs allow the source device. Try `curl http://<server>:8787/health` from the phone's tailnet context. |
| PWA doesn't install / no offline page | Service worker needs a secure context: use `tailscale serve` (HTTPS) or localhost. Plain-HTTP tailnet URLs fall back to a home-screen bookmark. |
| Browser pane says "Mixed content" | Page is HTTPS and the device iframe is HTTP; serve the device over HTTPS or access Overseeker over HTTP on the tailnet/localhost. |
| Device panes 502 | The server can't route to the device base URL or the token is wrong: check `baseUrl` from the server's network namespace, that `open-terminal run` is listening, and the `--api-key`. |
| OIDC redirect URI mismatch after a deploy | `PUBLIC_URL` changed (HTTP→HTTPS, new hostname); set it to the exact external origin and re-register `${PUBLIC_URL}/api/auth/oidc/callback` at the IdP. |
| Windows service/terminal session issues | Desktop/browser panes need an interactive logged-in session; run Open Terminal as that user (Task Scheduler "Run only when user is logged on"), or use WSL2/Linux. |
