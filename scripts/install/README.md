# Bundled installers (macOS / Linux / Windows)

`scripts/install/install.sh` (macOS, Linux) and `scripts/install/install.ps1`
(Windows) install a complete MoreHelm machine with one command — the **hub**
(MoreHelm server + Open Terminal on the same computer) or a **device host**
(Open Terminal only) — without `sudo`/administrator rights wherever possible,
entirely under a per-user prefix. They install everything except Tailscale:
Node.js, the source checkout, npm dependencies and the web build, uv + Open
Terminal, an API key, launchers, and the per-user services. Hub installs also
persist a 32-byte `INSTANCE_SECRET_KEY` and, on fresh configuration, a 32-byte
first-run `MOREHELM_SETUP_TOKEN` in a private environment file.

For adding a macOS or Linux computer to an existing hub, the pairing wizard
hands you a `curl ... | bash` command pointed at your hub with `--hub`: the hub
serves `install.sh` and the launchd/systemd templates under `/install/`, so the
new machine needs no checkout at all (whether the hub runs in Docker or
natively). The commands below are the checkout route, which clones the public
repository to `~/.morehelm/src` (`%USERPROFILE%\.morehelm\src` on Windows)
and runs `scripts/install/install.*` directly from the checkout root (legacy
checkouts where the app sits at `src/morehelm` remain supported automatically).

```sh
# macOS / Linux hub (server + Open Terminal on this machine)
git clone --depth 1 https://github.com/hzumbru1/morehelm.git ~/.morehelm/src && bash ~/.morehelm/src/scripts/install/install.sh --mode hub

# macOS / Linux device host (register it later from the hub's Devices page)
git clone --depth 1 https://github.com/hzumbru1/morehelm.git ~/.morehelm/src && bash ~/.morehelm/src/scripts/install/install.sh --mode node
```

```powershell
# Windows hub (PowerShell)
git clone --depth 1 https://github.com/hzumbru1/morehelm.git "$env:USERPROFILE\.morehelm\src"; powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.morehelm\src\scripts\install\install.ps1" -Mode hub

# Windows device host
git clone --depth 1 https://github.com/hzumbru1/morehelm.git "$env:USERPROFILE\.morehelm\src"; powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.morehelm\src\scripts\install\install.ps1" -Mode node
```

Both installers are **idempotent** and **non-destructive**: re-run them to repair
or change installation options. They never delete the prefix or unrelated
services, back up files they replace (`<file>.bak.<timestamp>`), and reuse every
existing hub/device secret rather than rotating it. `--dry-run` / `-DryRun`
prints every action without touching the prefix or the service managers. **For a
production update, use [`scripts/update/`](../update/) instead**: its updater
performs a private config/database backup, fast-forward-only pull, typecheck,
build, health check and automatic rollback. The leading `git clone` command
above is only for the first install; it fails once `<prefix>/src` exists.

## Modes

| Mode | What it installs |
| --- | --- |
| `hub` (default) | Node.js ≥ 24.9 (the shell installer downloads the official Node 24.22.3 tarball into `<prefix>/node` when no suitable Node exists; the Windows installer uses winget when elevated or the official per-user zip), the repository checkout at `<prefix>/src` cloned/updated with `git`, `npm ci` + web build, uv + open-terminal, an API key, launchers, and the user services for **Open Terminal and the MoreHelm server**. Creates/reuses the private instance key and fresh setup token, defaults later registration and local PTY to off, and prints the hub URL, device URL, API token, database path and next steps. A new setup token is printed once with first-account instructions. |
| `node` | uv + open-terminal, OpenCode 2.x (which runs the agent, with Node.js when the machine has none), an API key, launchers, and the user service for **Open Terminal only**. The shell installer does no source checkout; the Windows installer still clones the repository into `<prefix>\src` (the launcher lives there) and runs `npm ci`. Prints the device URL and token to register in a hub. **Node mode creates no hub environment, instance key or setup token.** |

## Requirements

- macOS (arm64 or x64) or Linux (x64 or arm64) for `install.sh`;
  Windows PowerShell 5.1 or PowerShell 7 for `install.ps1` (both are supported
  and the file is ASCII-only, so Windows PowerShell parses it without a BOM).
- `curl` and `tar` (macOS/Linux); PowerShell 5.1+ (Windows).
- Hub mode (and Windows installs) additionally need `git` to clone and update
  `https://github.com/hzumbru1/morehelm.git`. `install.ps1` installs Git with winget
  when it is missing (Windows asks for permission if the Git installer needs it).
- A C/C++ toolchain for `node-pty` during `npm ci`: macOS Xcode Command Line
  Tools (`xcode-select --install`), Linux `build-essential` + `python3`.
  Windows `node-pty` ships `win32-x64`/`win32-arm64` prebuilds; install **Visual
  Studio Build Tools** (Desktop development with C++) only if npm compiles it.
  The installers warn (never install toolchains) when they look missing.
- Optional: a user-managed Tailscale tailnet (or a Cloudflare Tunnel) for
  phone/remote access. MoreHelm does not create tunnels or ACLs, and
  neither installer touches Tailscale or cloudflared.
- Windows installs need no administrator rights for the source checkout, the
  Node zip, uv, Open Terminal or the per-user Scheduled Tasks; for Node, winget is
  used only when the shell is already elevated or `-AcceptAll` is passed (the
  Node MSI is machine-wide). Pass `-AcceptAll` (alias `-InstallAll`) to check
  all missing administrator prerequisites (Git, Node.js when winget is used, and
  the inbound Windows Firewall rule for Tailscale node access) and install them
  together in **one** single upfront UAC prompt while keeping
  `%USERPROFILE%\.morehelm`, uv, Open Terminal, OpenCode, keys, and per-user
  logon tasks strictly under your normal user account.

## Options

`install.sh` (macOS/Linux):

```
--mode hub|node       hub (default) or device host
--prefix DIR          install prefix (default ~/.morehelm)
--repo OWNER/REPO     MoreHelm source repository (default hzumbru1/morehelm)
--branch NAME         branch to clone/update (default main)
--host ADDR           hub bind address (default 127.0.0.1)
--port PORT           hub port (default 8787)
--public-url URL      hub public URL (e.g. https://host.tailnet.ts.net)
--hub URL             hub base URL (node): templates are fetched from it
                      when they aren't next to the script, and --pair-code
                      pairs with it
--pair-code CODE      one-time pairing code from the hub's Devices panel
--terminal-bind ADDR  Open Terminal bind address (default 127.0.0.1)
--terminal-port PORT  Open Terminal port (default 18080)
--with-codex          set up Codex although its program is not installed (~400 MB);
                      see docs/claude-codex.md
--with-gemini         set up Gemini CLI (@google/gemini-cli) although gemini is not
                      installed; see docs/claude-codex.md
--bundle-node         always install Node 24.22.3 into <prefix>/node
--no-services         write files but do not load/start services
--dry-run             print every action, change nothing
--version / --help
```

The same values can be set with environment variables:
`MOREHELM_PREFIX`, `MOREHELM_REPO`, `MOREHELM_BRANCH`, `MOREHELM_HOST`,
`MOREHELM_PORT`, `MOREHELM_PUBLIC_URL`, `MOREHELM_TERMINAL_BIND`,
`MOREHELM_TERMINAL_PORT`.

`--join-file PATH` (`-JoinFile PATH`) joins a node from a `morehelm-join.json`; see
[add-computers.md](../../docs/add-computers.md#the-join-file).

Secrets are read from the environment or a file, never from command-line arguments:
`MOREHELM_TUNNEL_TOKEN` (both installers) and `MOREHELM_OPEN_TERMINAL_API_KEY`
(`install.ps1`, to supply your own Open Terminal key).

`install.ps1` (Windows):

```
-Mode hub|node              hub (default) or device host
-InstallRoot DIR            state directory (default %USERPROFILE%\.morehelm)
-Repo OWNER/REPO            source repository (default hzumbru1/morehelm)
-Ref NAME                   branch to check out/update (default main)
-ServerPort PORT            hub port, loopback only (default 8787)
-TerminalPort PORT          Open Terminal port (default 18080)
-TerminalBind ADDR          Open Terminal bind (node: Tailscale IPv4 if found)
-PublicUrl URL              public hub origin; persisted in protected hub.env
-NodeInstall auto|winget|zip  how to install Node when it is missing
-AcceptAll                  check missing admin prerequisites (Git, Node.js via
                            winget, and Tailscale firewall rule) and run them in
                            one upfront UAC prompt (or inline if already admin)
                            while keeping user state and agents unelevated
                            (alias: -InstallAll)
-WithCodex                  set up Codex although its program is not installed
-WithGemini                 set up Gemini CLI (@google/gemini-cli) although gemini
                            is not installed
-DryRun                     print every action, change nothing
```

On Windows, `MOREHELM_PUBLIC_URL` can supply the public origin instead of
`-PublicUrl`. The explicit parameter wins; otherwise an existing `PUBLIC_URL`
in the protected hub env is reused. HTTPS on the loopback hub writes
`TRUST_PROXY=loopback`. Without that deployment shape, an existing `TRUST_PROXY`
choice is left untouched.

## Layout

```
$PREFIX/                         default ~/.morehelm (shell installer)
├── bin/
│   ├── morehelm-server        hub launcher (reads etc/hub.env, runs npm start)
│   ├── morehelm-terminal      Open Terminal launcher (reads etc/open-terminal.env)
│   ├── open-terminal            uv tool shim (installed by uv)
│   └── uv                       uv, when the installer had to provide it
├── src/                         repository checkout (hub only; apps/web/dist is the built SPA served by the API)
├── node/                        Node 24.22.3 runtime (only when downloaded)
├── data/                        persistent embedded-PGlite data directory (hub; mode 700)
├── backups/                     private updater backups (created by scripts/update/)
├── etc/
│   ├── hub.env                  hub env + instance key/setup token (mode 600)
│   ├── open-terminal.env        Open Terminal env, incl. the API key (mode 600)
│   └── install.env              install metadata (mode 600)
├── logs/
│   ├── server.log               hub stdout/stderr (mode 600)
│   └── open-terminal.log        Open Terminal stdout/stderr (mode 600)
└── cache/                       uv cache
```

```
%USERPROFILE%\.morehelm\       default -InstallRoot (Windows installer)
├── src\                          repository checkout (apps\web\dist is the built SPA)
├── node\                         Node 24 LTS per-user zip (only when installed)
├── node-path.txt                 absolute path of the node.exe in use
├── open-terminal-path.txt        absolute path of open-terminal.exe
├── open-terminal.key             Open Terminal API key (current-user-only ACL)
├── etc\
│   └── hub.env                   hub env + instance key/setup token (current-user-only ACL)
├── backups\                      private updater backups (created by scripts/update/)
├── data\                         persistent embedded-PGlite data directory
├── run\                          server.pid / terminal.pid (child-process cleanup)
└── logs\                         server.log / terminal.log (+ .error.log,
                                  .launcher.log and one *.previous generation)
```

Services are the only things written outside the prefix:

- macOS: `~/Library/LaunchAgents/dev.morehelm.server.plist` and
  `dev.morehelm.open-terminal.plist`
- Linux: `~/.config/systemd/user/morehelm-server.service` and
  `morehelm-open-terminal.service`
- Windows: per-user Scheduled Tasks **MoreHelm Server** and
  **MoreHelm Open Terminal** (registered at logon, hidden, limited rights)

## Services

The installers only load/enable/restart their own units and tasks; they never
stop or start unrelated services. Re-running rewrites the unit/task from the
template and restarts *its* service.

macOS (launchd user agents, no root):

```sh
launchctl print   gui/$(id -u)/dev.morehelm.server        # hub status
launchctl kickstart -k gui/$(id -u)/dev.morehelm.server   # hub restart
launchctl print   gui/$(id -u)/dev.morehelm.open-terminal
launchctl kickstart -k gui/$(id -u)/dev.morehelm.open-terminal
tail -n 100 ~/.morehelm/logs/server.log
```

Linux (systemd `--user`, no root):

```sh
systemctl --user status  morehelm-server.service
systemctl --user restart morehelm-server.service
systemctl --user status  morehelm-open-terminal.service
systemctl --user restart morehelm-open-terminal.service
tail -n 100 ~/.morehelm/logs/server.log
```

User units run while the user has a session. To keep them running after logout
/ at boot, optionally enable lingering for your own account:
`loginctl enable-linger "$USER"` (the installer does not do this for you).

If the service manager is not reachable from the current session (for example a
headless SSH login without a user D-Bus), the installer still writes the unit
files, warns, and prints the exact `launchctl`/`systemctl` commands to run from a
desktop login session.

Windows (Scheduled Tasks, per-user):

```powershell
Stop-ScheduledTask  -TaskName 'MoreHelm Server'
Start-ScheduledTask -TaskName 'MoreHelm Server'
Stop-ScheduledTask  -TaskName 'MoreHelm Open Terminal'
Start-ScheduledTask -TaskName 'MoreHelm Open Terminal'
Get-ScheduledTask   -TaskName 'MoreHelm Server' | Format-List State,TaskPath
Get-Content "$env:USERPROFILE\.morehelm\logs\server.log" -Tail 100
```

The tasks start at logon of the installing user and run the launcher
`src\scripts\install\windows-task.ps1` hidden. The server launcher
parses `<root>\etc\hub.env` as data (never dot-sources it); secrets and
`PUBLIC_URL` are absent from task command lines, and env values are not logged.
Task Scheduler restarts a failed launch three times at one-minute intervals.

## Configuration

The shell installer generates small shell-sourced env files; edit them and
restart the service. Keys the installer manages are rewritten on re-run, any
other lines (for example `OIDC_ISSUER`, `AUTH_RATE_LIMIT_MAX`) are preserved. Use
`--no-services` to prepare files without starting anything.

`<prefix>/etc/hub.env` (mode 600):

```sh
NODE_ENV='production'
HOST='127.0.0.1'                              # 0.0.0.0 to accept tailnet/LAN traffic
PORT='8787'
PUBLIC_URL='http://127.0.0.1:8787'            # the URL users actually visit
DATABASE_URL='pglite://$HOME/.morehelm/data'
WEB_DIST='$HOME/.morehelm/src/apps/web/dist'
INSTANCE_SECRET_KEY='<32 bytes as 64 hex characters>'
MOREHELM_SETUP_TOKEN='<fresh installs only; 32 random bytes as hex>'
ALLOW_REGISTRATION='false'                     # first account is still allowed
MOREHELM_ALLOW_LOCAL_TERMINAL='0'            # register Open Terminal instead
# TRUST_PROXY='loopback' is added for HTTPS via Tailscale Serve on loopback.
```

`INSTANCE_SECRET_KEY` is exactly 32 random bytes (hex from `install.sh`, URL-safe
base64 from `install.ps1`) and seals stored device/OIDC credentials. A fresh hub
also gets a random 32-byte `MOREHELM_SETUP_TOKEN`. The installer displays that
token **once**, with instructions to choose **Create account** and paste it into
**Setup token**. The first account becomes the owner even though
`ALLOW_REGISTRATION=false`; that flag blocks only later public registration.
Re-running reuses both values and never regenerates them, and does not echo the
setup token again. If the first-account screen asks for it later, retrieve
`MOREHELM_SETUP_TOKEN` from the private env file. An already-installed hub
whose config predates setup tokens is left without one; the token is only needed
while no user exists. Treat config backups as secrets too.

`DATABASE_URL=pglite://<prefix>/data` is the persistent embedded-Postgres
database: the server creates `<prefix>/data` if needed, keeps the schema and all
rows in it, and flushes on shutdown, so the hub survives restarts with no
database server. Only one MoreHelm server process may use a given data
directory at a time. For a Postgres server instead, replace the value with a
`postgres://…` URL; `:memory:` (or any other non-`postgres:`/`pglite:` value)
selects the in-memory database, whose contents are lost on exit.

On **Windows**, hub configuration lives in `<root>\etc\hub.env` with a
current-user-only ACL (inheritance and other ACEs removed). `windows-task.ps1`
uses a non-executing parser to load every `KEY=VALUE`; it never dot-sources the
file. The Scheduled Task command line contains only the launcher path, role,
root, ports and terminal bind—no instance key, setup token, API key or public
URL. Launcher logs contain no env values or database URLs.

Fresh Windows hubs receive the same secrets/defaults as Unix. `-PublicUrl` (or
`MOREHELM_PUBLIC_URL`) sets `PUBLIC_URL`; when it is HTTPS on the loopback hub,
the installer also writes `TRUST_PROXY=loopback`. Otherwise an existing explicit
`TRUST_PROXY` is preserved. Edit `<root>\etc\hub.env` to change configuration or
add `OIDC_*`, then restart **MoreHelm Server**. Re-running the installer keeps
existing secrets and unmanaged lines, backs up a changed env file with the same
current-user-only ACL, and rewrites only installer-managed settings. The server
requires `INSTANCE_SECRET_KEY`; if it is missing, re-run the installer rather
than inventing or rotating a value while encrypted device records exist.

OIDC SSO and hardening variables go in the same `hub.env` (see
[`.env.example`](../../.env.example) and [`docs/cross-platform.md`](../../docs/cross-platform.md)):

```sh
OIDC_ISSUER='https://idp.example.com/realms/acme'
OIDC_CLIENT_ID='morehelm'
OIDC_REDIRECT_URI='https://host.tailnet.ts.net/api/auth/oidc/callback'
AUTH_RATE_LIMIT_MAX='20'
```

`<prefix>/etc/open-terminal.env` (mode 600) holds the Open Terminal bind
address, port and the generated `OPEN_TERMINAL_API_KEY` (256-bit hex, reused on
re-runs). On Windows the key lives in `<root>\open-terminal.key` with an ACL for
the current user only. The launchers hand it to Open Terminal through the
`OPEN_TERMINAL_API_KEY` environment variable — never on the command line,
where any local process could read it from the process list. Keep the file
private and do not share the key. It is not placed in Windows Scheduled
Task definitions or launcher logs.

The file also carries `OPEN_TERMINAL_CORS_ALLOWED_ORIGINS`, set to the hub
origin only: Open Terminal's own default allows **any** web origin to
call its API cross-origin (with credentials), so the installer restricts it
to the one origin that legitimately drives it — the hub the device is paired
with. Override it with `MOREHELM_OT_CORS_ORIGINS` (shell installer) or
`-OpenTerminalCorsOrigins` (Windows) when the browser reaches the hub at a
different origin than the one the installer derived; the value used is
printed at install time. On Windows the value lives in
`<root>\open-terminal.cors-origins` beside the key file, and the launcher
(`windows-task.ps1`) exports it before starting Open Terminal.

The hub install starts its own Open Terminal but deliberately does **not** use a
direct local PTY (`MOREHELM_ALLOW_LOCAL_TERMINAL=0`). After creating/signing in
to the owner account, open the **Devices** panel in the left sidebar (owners and
admins), complete the inline new-device form, and save it:

- **Name:** `This machine` (or another label);
- **Kind:** `open-terminal`;
- **Base URL:** `http://127.0.0.1:18080` for the hub's own terminal;
- **Token:** the Open Terminal API token from the installer/env/key file.

Then select that **Open Terminal device** and open its **Terminal**, **Files**,
**Browser** or **Desktop** pane. Do not choose the legacy `local` kind for a
multi-user hub. Remote node installs follow the same Devices-panel form using
the URL/token printed on that node; they need no hub authentication secrets.

## Health and device URL

After starting the services the installers probe
`GET http://127.0.0.1:18080/health` (Open Terminal) and, in hub mode,
`GET http://127.0.0.1:8787/health` (MoreHelm), and warn with the log path if a
service does not answer in time.

Open Terminal binds `127.0.0.1:18080` by default, so the advertised device URL
is `http://127.0.0.1:18080`. To attach this host to a hub on **another** machine,
bind a reachable address (`--terminal-bind <tailnet-ip>`, or `0.0.0.0` only
behind a firewall/ACL) or put `tailscale serve` in front of port 18080. A
specific bind address is advertised as-is; `0.0.0.0` advertises the Tailscale
IPv4 address when the `tailscale` CLI is installed, falling back to the primary
LAN address. The hub's own Open Terminal lives on the same machine, so the
loopback URL works as-is. The Windows hub binds its server and terminal to
loopback. Windows node mode, like Unix node mode, selects the Tailscale IPv4
when available; otherwise pass `-TerminalBind` deliberately and configure the
firewall/tailnet ACL. Prefer `tailscale serve` or an SSH tunnel for loopback
services rather than exposing them on a LAN interface.

## Upgrading

Use the dedicated **safe production updater** in [`scripts/update/`](../update/),
not a live installer re-run. It requires a clean existing checkout, creates a
private backup before changes, fast-forwards without discarding local edits,
runs install/typecheck/build, restarts only the hub, checks health, and attempts
rollback on failure. A rollback still produces a nonzero exit so automation
cannot mistake it for a successful update.

macOS / Linux:

```sh
bash "$HOME/.morehelm/src/scripts/update/update.sh" --dry-run
bash "$HOME/.morehelm/src/scripts/update/update.sh"
```

Windows:

```powershell
$Updater = "$env:USERPROFILE\.morehelm\src\scripts\update\update.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File $Updater -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File $Updater
```

Backups remain in `<prefix>/backups/<timestamp>-<unique>` after success and
rollback. They can include `hub.env`, encrypted/plaintext credentials, user data
and a PGlite/PostgreSQL dump, so protect them as secret material. There is no
automatic pruning; establish a reviewed retention/off-host backup policy and
monitor disk use. See [`scripts/update/README.md`](../update/README.md) for
PostgreSQL/PGlite behavior and manual recovery. Do not run an installer,
updater, `npm ci` or build concurrently.

Re-run the installer only for repair, installer-level configuration changes or a
device-only node. It reuses all existing secrets. Node 24.22.3 in
`<prefix>/node` is replaced only when requested/needed (the old tree is kept as
`node.bak.<timestamp>`); a suitable system Node ≥ 24.9 is reused unless
`--bundle-node` is passed. The production hub updater moves Open Terminal to
the pinned version below as a deliberate final step (it reports current vs
target and skips when they already match); it does not upgrade Node. To move
Open Terminal independently of a hub update, install the pinned version
explicitly — `<prefix>/bin/uv tool install --force 'open-terminal==0.18.9'`
(`uv tool install --force 'open-terminal==0.18.9'` on Windows) — and restart
its service/task. Do not use `uv tool upgrade open-terminal`: it floats to
whatever PyPI serves newest.

## Uninstall

```sh
# macOS
launchctl bootout gui/$(id -u)/dev.morehelm.server 2>/dev/null || true
launchctl bootout gui/$(id -u)/dev.morehelm.open-terminal 2>/dev/null || true
rm -f ~/Library/LaunchAgents/dev.morehelm.server.plist \
      ~/Library/LaunchAgents/dev.morehelm.open-terminal.plist

# Linux
systemctl --user disable --now morehelm-server.service morehelm-open-terminal.service 2>/dev/null || true
systemctl --user daemon-reload
rm -f ~/.config/systemd/user/morehelm-server.service \
      ~/.config/systemd/user/morehelm-open-terminal.service

# remove the prefix (deletes database, hub secrets, API key and backups; export securely first)
rm -rf ~/.morehelm
```

```powershell
# Windows (no administrator needed)
Stop-ScheduledTask -TaskName 'MoreHelm Server' -ErrorAction SilentlyContinue
Stop-ScheduledTask -TaskName 'MoreHelm Open Terminal' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'MoreHelm Server' -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'MoreHelm Open Terminal' -Confirm:$false -ErrorAction SilentlyContinue
# remove the prefix (deletes database, hub secrets, API key and backups; export securely first)
Remove-Item -LiteralPath "$env:USERPROFILE\.morehelm" -Recurse -Force
```

## Security notes

- The uv the installers provide is pinned (0.13.15) and verified against the
  publisher's SHA-256 before anything from it runs — the same pattern as the
  Node bootstrap. The installers never pipe an unversioned vendor install
  script into a shell; a checksum mismatch aborts the install.
- The installers bind MoreHelm to `127.0.0.1` and its own Open Terminal to
  `127.0.0.1` by default. Hub/device secrets are mode 600 on macOS/Linux;
  Windows removes inherited/other access and grants the current user only.
  Existing values are reused, never regenerated by an installer re-run.
- A fresh hub's setup token is displayed once, then only read from the private
  env file. `ALLOW_REGISTRATION=false` still permits the token-protected first
  account but blocks subsequent public sign-up. Local PTY is off by default;
  register the hub's own `open-terminal` device instead.
- The Open Terminal API key grants command/file access as your OS user. Register
  it through the **Devices** panel form (kind `open-terminal`); MoreHelm stores
  it server-side and never returns it to the browser. Current servers encrypt it
  with `INSTANCE_SECRET_KEY` (legacy plaintext rows may remain readable), so
  losing/rotating the instance key can make device credentials undecryptable.
  Treat every config/database backup as secret material.
- For phone or cross-machine access use a user-managed Tailscale tailnet and
  preferably HTTPS (`tailscale serve --bg 8787`). Re-run the Unix installer with
  `--public-url=https://<host>.<tailnet>.ts.net` or the Windows installer with
  `-PublicUrl https://<host>.<tailnet>.ts.net`; on a loopback hub this persists
  `PUBLIC_URL` and `TRUST_PROXY=loopback`. A user-managed Cloudflare Tunnel
  is the alternative to Tailscale here: point cloudflared at the loopback
  hub and re-run with `--public-url=https://<tunnel-hostname>` instead (see
  `docs/cloudflare-tunnel.md`). Other existing proxy choices are not
  cleared for non-HTTPS deployments. The hub also ships built-in TLS
  (off by default) for direct access without a proxy — see `docs/tls-and-csrf.md`.
  Keep `HOST`
  on loopback unless a proxy/firewall protects it.
- The macOS Desktop pane needs Screen Recording + Accessibility permissions for
  Open Terminal; Linux desktop/browser panes need Open Terminal's extra deps
  (`open-terminal install-deps`, run separately, needs sudo on Debian/Ubuntu).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `git` missing | Install Git (`xcode-select --install` on macOS, `apt install git` on Debian/Ubuntu, or `winget install --id Git.Git --exact` on Windows) and re-run. |
| `git clone` says the destination exists | `~/.morehelm/src` is already a checkout: use `scripts/update/update.sh` (`scripts/update/update.ps1` on Windows) for a hub update, or re-run only the installer for repair/configuration. |
| `npm ci` fails building `node-pty` | macOS: `xcode-select --install`. Linux: install `build-essential` and `python3`. Windows: install Visual Studio Build Tools (C++ workload) or rely on the prebuilds. Delete `<prefix>/src/node_modules` (`<root>\src\node_modules` on Windows) and re-run. |
| Node download fails or checksum mismatch | The shell installer fetches `https://nodejs.org/dist/v24.22.3` and verifies `SHASUMS256.txt`. Fix network/proxy access, or install Node ≥ 24.9 and re-run without `--bundle-node`. The Windows installer queries `nodejs.org/dist/index.json` and falls back to a pinned zip. |
| `launchctl bootstrap` fails (macOS) | Run the printed `launchctl bootstrap gui/$(id -u) <plist>` from a logged-in desktop session; SSH-only sessions may lack the GUI domain. |
| `systemctl --user` says no bus (Linux) | Log in on the desktop, or run the printed `systemctl --user …` commands from a session with `XDG_RUNTIME_DIR`/`DBUS_SESSION_BUS_ADDRESS`, then optionally `loginctl enable-linger "$USER"`. |
| Scheduled task exits immediately (Windows) | Check `<root>\logs\server.launcher.log` and `server.error.log`; confirm the task runs as the interactive user (Task Scheduler → "Run only when user is logged on"), `<root>\etc\hub.env` is readable by that user and contains `INSTANCE_SECRET_KEY`, and the paths in `node-path.txt`/`open-terminal-path.txt` exist. Re-run the installer if a fresh hub env is missing; do not rotate an existing instance key casually. |
| First-account page asks for a setup token | Use the token shown by the fresh install. On a re-run it is intentionally not printed: read `MOREHELM_SETUP_TOKEN` from `<prefix>/etc/hub.env` (Windows: `<root>\etc\hub.env`). Once a user exists, sign in instead; the setup token is not a login password. |
| Service runs but the page is unreachable | Check `tail -n 100 <prefix>/logs/server.log` (Windows: `Get-Content <root>\logs\server.log -Tail 100`); confirm `HOST`/`PORT`/`PUBLIC_URL` in `hub.env` and that the firewall/tailnet allows the port. For Tailscale Serve or a Cloudflare Tunnel on loopback, use `TRUST_PROXY=loopback`. |
| Open Terminal answers 401/502 in MoreHelm | The device token must be the current key from `<prefix>/etc/open-terminal.env` (`<root>\open-terminal.key` on Windows). If deliberately rotating it, restart Open Terminal, then use **Devices → Edit** on the existing row, paste the new token and save. |
| Hub lost all data after restart | Keep `DATABASE_URL=pglite://<prefix>/data` (persistent embedded Postgres, one server process per directory) or a `postgres://…` URL in `hub.env`; `:memory:` and other values are in-memory. |
| Port already in use | Another process (or an older install) owns :8787/:18080. Stop it or re-run with `--port` / `--terminal-port` (`-ServerPort` / `-TerminalPort` on Windows); the installers never kill unrelated processes. |

## Dry-run validation & file layout

Before modifying a host, preview every action without touching files or
service managers:

- macOS / Linux: `bash scripts/install/install.sh --mode hub --dry-run` (or
  `--mode node --dry-run`). Use `--no-services` to write files without
  loading `launchctl` / `systemctl --user`.
- Windows: `powershell -ExecutionPolicy Bypass -File .\scripts\install\install.ps1 -Mode hub -DryRun`.
  `install.ps1` and `windows-task.ps1` are ASCII-only so both Windows
  PowerShell 5.1 and PowerShell 7 parse them without a BOM. Validate on the
  target Windows host with `-DryRun` before registering Scheduled Tasks.

```
scripts/install/
├── install.sh                    macOS/Linux bundled installer
├── install.ps1                   Windows bundled installer
├── windows-task.ps1              Windows per-user logon task launcher
├── launchd.plist.template        macOS user-agent template
├── systemd.service.template      Linux user-unit template
└── README.md                     this file
```

## Using an existing local clone

If you cloned the repository yourself, run the installer with `--source`
(`-Source` on Windows); it uses that checkout directly instead of cloning:

```sh
bash scripts/install/install.sh --mode hub --source "$PWD"
```

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install\install.ps1 -Mode hub -Source (Get-Location)
```

`--source` accepts the repository root (`apps/server/package.json`) or a legacy checkout containing `morehelm/apps/server/package.json`.

Node mode now binds Open Terminal to the machine's Tailscale IPv4 automatically
when `tailscale ip -4` is available, so a hub on another machine can reach it.
Override with `--terminal-bind <ip>` (macOS/Linux) or `-TerminalBind <ip>`
(Windows); loopback remains the fallback when Tailscale is unavailable.
