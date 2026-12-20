# Docker-first server deployment

This is the primary way to run the Overseeker hub: the app plus Postgres 16
in two containers, started with one command. Running on **HexOS** or **TrueNAS
SCALE**? Use the HexOS Custom App templates and guide in [`docs/hexos.md`](hexos.md).
The per-user installer (`scripts/install/`) remains the fallback for machines without Docker, and is
still the only way to install a device host (Open Terminal) — clients stay
installer-script based; there is no device-side container.

## Prerequisites

- Docker Engine + the Compose plugin (`docker compose`) **or** the standalone
  `docker-compose` binary. Either spelling works with the commands below. If
  neither is installed yet, follow Docker's own instructions first:
  [Install Docker Engine](https://docs.docker.com/engine/install/) (or
  [Docker Desktop](https://docs.docker.com/desktop/)) and the
  [Compose plugin](https://docs.docker.com/compose/install/).
- No Docker? The per-user installer is the supported fallback for hub
  machines and the only route for device hosts — see
  [`scripts/install/README.md`](../scripts/install/README.md).
- On macOS with Docker Desktop + Homebrew, `docker compose` may answer
  `unknown command` even though `docker-compose` works: the Compose binary
  lives in Homebrew's plugin directory, which the Docker CLI does not search.
  Fix it once with a user-local symlink (reversible, no software installed):

  ```sh
  mkdir -p ~/.docker/cli-plugins
  ln -s "$(which docker-compose)" ~/.docker/cli-plugins/docker-compose
  docker compose version   # should now print a version
  ```

- A checkout of the repository, and ports free on the host (default `8787`).

## Install — one command

```sh
git clone https://github.com/hzumbru1/overseeker.git ./overseeker-hub
cd ./overseeker-hub
cp .env.example .env
```

Edit `.env` and set the two required secrets — the stack refuses to start
without them, and there are deliberately no defaults:

```sh
# unique password for the Postgres user (avoid @ : / ? # — it is embedded
# in DATABASE_URL, so those characters would need URL-encoding)
POSTGRES_PASSWORD=$(openssl rand -hex 16)

# 32-byte key that seals stored secrets (OIDC client secret, workspace
# passwords). Back it up with the database: rotating it invalidates them.
INSTANCE_SECRET_KEY=$(openssl rand -hex 32)
```

Then:

```sh
npm run doctor         # verify .env secrets, TLS/proxy safety, and config
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/health   # {"ok":true,"status":"ok",...}
```

What that starts:

| Service | Image | Data |
| --- | --- | --- |
| `app` | built from `Dockerfile` (multi-stage Node 24, non-root, built SPA, `GET /health` healthcheck) | stateless |
| `postgres` | `postgres:16` | named volume `pgdata` (`overseeker_pgdata`) |

`docker compose down` (without `-v`) keeps `pgdata`; `docker compose down -v`
**deletes the database** — never run it on a live install.

## Desktop app updates (the feed)

The hub can serve the desktop app's update feed, so the Tauri shell checks
its own hub for new releases instead of a third-party host — see
[`docs/desktop-shell.md`](desktop-shell.md) (and [`docs/AGENT-INTERNAL-SIGNING.md`](AGENT-INTERNAL-SIGNING.md)
for zero-cost internal corporate signing + MDM/GPO distribution). To publish a
release to a Docker hub:

```sh
# 1. Build the desktop app (signed — TAURI_SIGNING_PRIVATE_KEY set) and
#    generate the feed into ./updates (latest.json + signed artifacts):
node scripts/make-update-feed.mjs --base-url https://<hub-host>:8787/updates
# 2. Mount it into the app container (uncomment the volume in
#    docker-compose.yml) and set OVERSEEKER_UPDATES_DIR=/updates in .env,
#    then recreate the app container:
docker compose up -d
# 3. Check it: curl -fsS http://127.0.0.1:8787/updates/latest.json
```

The feed directory is mounted read-only; the hub never writes to it. With
`OVERSEEKER_UPDATES_DIR` unset the feed is disabled (`GET /updates/*`
answers 404) and desktop apps report updates as not set up. Publishing a new
release is just regenerating `./updates` and recreating the app container —
the `pgdata` volume (accounts, orgs, audit history) is untouched.

## First run

1. Open http://127.0.0.1:8787 and register the first account. It becomes the
   org owner **and** the deployment's instance admin (Settings → Instance).
2. Later accounts are created by an owner/admin in **Settings → Members** —
   open registration stays closed (`ALLOW_REGISTRATION=false` by default).
3. Optional: set `OVERSEEKER_SETUP_TOKEN` in `.env` before the first boot to
   require that token for the first registration (it is not needed for login
   afterwards, and is ignored once a user exists).
4. Add computers through **Devices → Add device → Pair a new node**. The
   image ships `scripts/install/`, so the hub serves `/install.sh`,
   `/install.ps1` and the launchd/systemd templates under `/install/`, and
   the wizard's one-liner works from a Docker hub exactly as it does from a
   native one — on macOS and Linux the new machine needs nothing but `curl`
   and a route to the hub, since node mode clones no source and the templates
   come from the hub it was told about. (That wasn't always true: the image
   used to omit `scripts/`, which 404'd the wizard in this deployment and
   quietly sent Docker users to the manual path. A test now derives every
   path the server reads off the repo layout and fails when the runtime
   stage doesn't ship it.) Windows still needs Git installed, because
   `install.ps1` clones the public repository in node mode too. The
   manual path — run the per-user installer in `--mode node`, then register
   the printed token in **Devices → Add device → open-terminal** — remains a
   real option, and it's described in [`docs/add-computers.md`](add-computers.md).
   **The Docker host itself is the exception, so don't run the wizard's
   command on it unchanged.** Pairing registers whatever address the
   installer picked for Open Terminal, and the installer picks from the
   host's point of view: the Tailscale IPv4 when Tailscale is up, and
   `127.0.0.1` when it isn't. Inside the container, `127.0.0.1:18080` is
   the container itself, so that second case gives you a device that looks
   paired, sits in the list looking plausible, and never answers. Nothing
   in the claim checks reachability, which is why this is worth getting
   right by hand rather than discovering later.

   Give the installer an address the container can actually reach, and make
   it explicit instead of depending on what it detected. If the host is on
   your tailnet, append `--terminal-bind "$(tailscale ip -4)"` to the
   wizard's macOS/Linux command (`-TerminalBind (tailscale ip -4 | Select-Object -First 1)`
   on Windows). The claim then carries the tailnet address, which is also
   the address your browser can reach, and that matters because the Browser
   pane loads the device directly rather than through the hub. Without
   Tailscale, use the host's LAN IP the same way, and treat that as the
   exposure it is: Open Terminal wants a token, but it's still a shell
   listening on your network, so keep it behind a firewall or an ACL you
   trust.

   `http://host.docker.internal:18080` is the other address you'll see in
   these guides, and it isn't equivalent. The compose file maps that name to
   the host *inside the container*, so registering it by hand can give the
   hub a route to the host's Open Terminal, provided Open Terminal is
   listening on an interface the container can reach rather than on loopback
   alone. Your browser has never heard of that name, though, so the Browser
   pane won't load for a device registered that way. Prefer the tailnet or
   LAN address, and reach for `host.docker.internal` only when neither is
   available and you can live without that pane. The plain
   `127.0.0.1:18080` in the other guides is for native hubs, where the hub and
   the device really are the same machine.

## Configuration

All of it lives in `.env` next to `docker-compose.yml` (see `.env.example`
for the full list). The ones that matter most for a Docker install:

| Variable | Default | Notes |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | *(required)* | Postgres password; also embedded in `DATABASE_URL`. |
| `INSTANCE_SECRET_KEY` | *(required)* | 32 bytes hex/base64; seals stored secrets. |
| `OVERSEEKER_BIND` | `127.0.0.1` | Loopback by default. Tailnet IP or `0.0.0.0` for remote access. |
| `OVERSEEKER_PORT` | `8787` | Host port the hub is published on. |
| `PUBLIC_URL` | `http://127.0.0.1:8787` | Origin users visit; also builds the OIDC callback URL. |
| `OVERSEEKER_SETUP_TOKEN` | *(unset)* | First-registration token; see above. |
| `OIDC_*` | *(unset)* | SSO; also configurable in Settings → Instance (stored value wins). |
| `ALLOW_REGISTRATION` | `false` | Open registration after the first account; normally leave `false`. |
| `TLS_ENABLED` / `TLS_CERT_FILE` / `TLS_KEY_FILE` | *(unset = off)* | Built-in TLS: serve HTTPS directly (see below). Leave off behind `tailscale serve` or a reverse proxy. |

CSRF tokens are always on for browser requests and need no configuration:
the SPA fetches `GET /api/auth/csrf` and sends the token as the
`x-csrf-token` header; non-browser API clients (`curl`, scripts) are
unaffected. See [`docs/tls-and-csrf.md`](tls-and-csrf.md).

After editing `.env`, apply with `docker compose up -d` (recreates the app
container on changed env; Postgres keeps its data).

## Updates — hub container

The hub cannot update itself from inside its own container (that would need
the Docker socket mounted into the hub — a deliberate non-goal: it would hand
the web app host root-equivalent Docker access). Updates run on the **host**:

```sh
bash scripts/docker-update.sh            # from the repository root
```

The script does, in order: fast-forward-only `git pull` of the checkout,
tags the currently running app image as `overseeker:rollback`,
`docker compose pull postgres` (Postgres image), `docker compose up -d --build`
(rebuilds the app image and recreates the `app` container), then polls
`GET /health` until the hub answers (120 s budget) and reports the result.
If the updated hub never becomes healthy, the script restores the
`overseeker:rollback` image and restarts without rebuilding, then reports
the rollback with exit code 5. Roll back by hand at any time with
`docker tag overseeker:rollback overseeker:local && docker compose up -d --no-build`.
The `pgdata` volume is never touched, so accounts, orgs and audit history
survive; a failed build leaves the running containers alone (fix the tree and
re-run). See the script header for its `--no-pull` / `--skip-health-check`
flags and exit codes.

Why there is no button for this in **Settings → Instance → Effective
runtime**: recreating the hub itself from a request the hub is serving would
kill the request mid-flight, and it needs the Docker socket, which this stack
deliberately doesn't mount. The host-side script is the safe shape.

**Control-plane only:** A containerised hub is a control
plane only — no Docker socket is mounted, and the image carries no `docker` or
`tailscale` CLI, OpenCode, or `git`. **Settings → Instance → Effective runtime**
reports `deploymentMode: "container"` and displays a plain notice explaining
this. Managed OpenChamber / Open Terminal provisioning, image pulls and updates
(`POST /api/admin/system/pull` and `POST /api/admin/system/update`, both `503`
with a containerised control-plane message), hub-local OpenCode chat, and
hub-local git require a native hub or a connected device. Devices, remote
chats, and workspaces you add by URL work normally.

## Remote access (Tailscale or Cloudflare Tunnel)

Overseeker never creates tunnels or ACLs; both are user-managed. The
compose file documents the patterns; the common ones:

- **Tailnet IP bind** — run Tailscale on the Docker host, bind the app to the
  host's tailnet address (`OVERSEEKER_BIND=100.x.y.z`), reach it at
  `http://<host>.<tailnet>.ts.net:8787` or `http://100.x.y.z:8787`.
- **HTTPS via `tailscale serve`** (recommended — session cookies are not
  `Secure` over plain HTTP): `tailscale serve --bg 8787`, keep
  `OVERSEEKER_BIND=127.0.0.1`, and set `PUBLIC_URL` to the
  `https://<host>.<tailnet>.ts.net` URL.
- **HTTPS via a Cloudflare Tunnel** — run `cloudflared` on the host (or as
  a token sidecar) pointed at `http://127.0.0.1:8787`, keep
  `OVERSEEKER_BIND=127.0.0.1`, set `PUBLIC_URL` to the tunnel's
  `https://` hostname and `TRUST_PROXY=1` plus
  `TRUST_PROXY_ALLOW_ANYWHERE=1` (the app binds `0.0.0.0` inside
  the container, so the loopback trust mode does not apply, and the hub
  requires the acknowledgement for full trust on a non-loopback bind —
  safe only while the published port stays on host loopback). Full guide:
  [`docs/cloudflare-tunnel.md`](cloudflare-tunnel.md).
- **HTTPS via built-in TLS** (direct access without a proxy): generate a
  local certificate with `scripts/generate-local-cert.sh`, mount it
  read-only into the app container (`~/.overseeker/tls:/tls:ro`, see the
  commented volume in `docker-compose.yml`), and set `TLS_ENABLED=1`,
  `TLS_CERT_FILE=/tls/fullchain.pem`, `TLS_KEY_FILE=/tls/privkey.pem`, plus
  `PUBLIC_URL=https://<host>:8787`. Do **not** enable this and `tailscale
  serve` at the same time — pick one TLS terminator. The container's
  healthcheck is protocol-aware and probes HTTPS when TLS is on, so the
  container reports healthy either way. Full steps, fingerprint comparison,
  and how clients trust a self-signed certificate:
  [`docs/tls-and-csrf.md`](tls-and-csrf.md).

On a Linux host that must itself join the tailnet, `network_mode: host` on
`app` is an option (drop the `ports:` mapping, set `PORT=8787`); host
networking is not available in Docker Desktop on macOS/Windows.

## Operations

```sh
docker compose ps                        # status + health
docker compose logs -f app               # hub logs (no secrets are logged)
docker compose logs -f postgres
docker compose exec -T postgres pg_dump -U overseeker -d overseeker -Fc > backup.dump
docker compose stop app postgres         # stop, keep data
docker compose start                     # start again
docker compose down                      # stop + remove containers/network, KEEP pgdata
```

Backup is the `pgdata` volume (or a `pg_dump` as above) **plus** `.env` — the
`INSTANCE_SECRET_KEY` in it is needed to read back any sealed secret stored
in the database. Restore: fresh stack, restore the dump into `postgres`, put
the same `.env` back.

## Troubleshooting

- `docker compose` → `unknown command`: the plugin symlink is missing; see
  Prerequisites above. `docker-compose` (standalone) works as a drop-in.
- `Set POSTGRES_PASSWORD in .env` / `Set INSTANCE_SECRET_KEY in .env`: the
  variable is missing from `.env` (or the shell environment) — copy
  `.env.example` to `.env` and fill both in.
- App container unhealthy / `/health` fails: `docker compose logs app` —
  usually Postgres not ready yet (the app waits on `service_healthy`) or a
  bad `DATABASE_URL` (special characters in `POSTGRES_PASSWORD`).
- `docker compose up` on an existing install after editing `.env`: the app
  container is recreated; Postgres is not, and its password only takes effect
  on a fresh volume — changing `POSTGRES_PASSWORD` on an existing `pgdata`
  does not change the database password.
- Port already in use on `8787`: another hub is running (the per-user
  installer uses the same default) — set `OVERSEEKER_PORT` in `.env` or stop
  the other install. If you change the port, keep `PUBLIC_URL` in sync: it
  must name the origin users actually visit, new port included (e.g.
  `PUBLIC_URL=http://127.0.0.1:8788`) — OIDC callbacks and absolute URLs
  are built from it. Never run two hubs against the same data.
- The local terminal inside the container is a shell **in the container**,
  not on the Docker host. Register the host as an `open-terminal` device for
  host control.

## What Docker does not do

- **Devices**: Open Terminal on a machine is installed with the per-user
  installer (`--mode node`); there is no device-side container. The hub does
  serve that installer and its service templates, so pairing needs no clone
  on macOS or Linux, but the install itself happens on the device.
- **Managed containers**: with no Docker CLI in the image and no socket
  mounted, the hub can't provision OpenChamber or Open Terminal containers
  or pull their images. See the updates section above for what that leaves
  working and what it doesn't.
- **Host-side scripts**: `scripts/doctor.mjs`, `scripts/docker-update.sh`,
  `scripts/generate-local-cert.sh`, `scripts/make-update-feed.mjs` and
  `scripts/openchamber-multiuser/` aren't in the image, and they aren't meant
  to be — they run on the Docker host from your checkout, against `.env`, the
  compose stack and the host's own Docker. Only `scripts/install/` ships,
  because only that one is something the running hub serves. The practical
  consequence is that an image moved to a machine with no checkout (the
  build-elsewhere route in [`docs/hexos.md`](hexos.md)) can run the hub and
  pair devices, but it can't update itself, mint a certificate or publish a
  desktop release until a checkout shows up beside it.
- **TLS by default**: none built in — use `tailscale serve` (above, still
  recommended) or a reverse proxy. Built-in TLS is available as an opt-in
  for direct access; see [`docs/tls-and-csrf.md`](tls-and-csrf.md).
- **Automatic upgrades**: updates are the explicit host-side script above;
  the in-app upgrade check (`POST /api/admin/system/upgrade-check`) reports
  newer OpenChamber/OpenCode/Open Terminal versions but never applies them.
