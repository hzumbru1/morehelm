# Deploying Overseeker on HexOS & TrueNAS SCALE

Overseeker runs on **HexOS / TrueNAS SCALE** as a Custom App, with ZFS dataset storage mapping, healthchecks, and `x-portals` Web Portal metadata for **HexOS Anywhere**.

One thing to know before you start: **the HexOS Compose files default to building `overseeker:local` locally** (so TrueNAS/HexOS installs have zero registry auth friction and automatically match your NAS CPU architecture). Step 2.5 builds the image on the NAS from this repository's root `Dockerfile`. Tagged GitHub releases also publish multi-arch (`linux/amd64` + `linux/arm64`) images (`ghcr.io/hzumbru1/overseeker`) via `.github/workflows/docker-publish.yml` — see the section at the end if you prefer pulling a published release image or hosting one in your own registry.

---

## Choose Your Stack

| Stack | File | Best For |
| --- | --- | --- |
| **Lite (1 container)** | [`deploy/hexos/docker-compose.hexos-lite.yml`](../deploy/hexos/docker-compose.hexos-lite.yml) | Personal NAS, homelabs, small teams (uses embedded persistent PGlite on ZFS) |
| **Full (Postgres 16)** | [`deploy/hexos/docker-compose.hexos.yml`](../deploy/hexos/docker-compose.hexos.yml) | Production teams, multi-org companies, high concurrency |

---

## Step 1 — Create ZFS Datasets on HexOS / TrueNAS

In HexOS Storage (or TrueNAS SCALE → **Datasets**), create a dataset for Overseeker so data survives app updates and snapshots cleanly:

- For **Lite (1 container):**
  - `/mnt/<YOUR_POOL>/apps/overseeker/data` (owned by UID `1000` / GID `1000` — the container's `node` user)
- For **Full (Postgres 16):**
  - `/mnt/<YOUR_POOL>/apps/overseeker/data` (UID `1000:1000`)
  - `/mnt/<YOUR_POOL>/apps/overseeker/postgres` (Postgres manages ownership automatically)

---

## Step 2 — Generate Secrets

Run locally (or in TrueNAS Shell) to generate a unique 32-byte encryption key for sealing provider API keys, per-user MCP credentials, and SIEM secrets:

```sh
openssl rand -hex 32
```

---

## Step 2.5 — Build the Image on the NAS

The Compose files name `overseeker:local` with `pull_policy: never`, so the NAS needs that image before you install the Custom App. In the TrueNAS shell (or over SSH), clone the repository onto a dataset and build from the repository root:

```sh
git clone https://github.com/hzumbru1/overseeker.git /mnt/<YOUR_POOL>/apps/overseeker-src
docker build -t overseeker:local /mnt/<YOUR_POOL>/apps/overseeker-src
docker image inspect overseeker:local --format '{{.Id}}'
```

The build runs the same `Dockerfile` every other deployment uses: it compiles `node-pty`, builds the web bundle, and pins its Node base image by digest. Building on the NAS matches your NAS CPU architecture automatically with no external registry login required.

Prefer building somewhere faster? Build there, then move the image across:

```sh
docker save overseeker:local | ssh <nas> docker load
```

Just make sure the build machine's architecture matches the NAS, or pass `--platform linux/amd64` (or `linux/arm64`) to `docker build` to say which one you mean.

---

## Step 3 — Install as a Custom App via YAML

1. Open **HexOS Deck → Apps** (or **TrueNAS SCALE → Apps → Discover Apps → Custom App → Install via YAML**).
2. Name the app `overseeker`.
3. Paste either [`docker-compose.hexos-lite.yml`](../deploy/hexos/docker-compose.hexos-lite.yml) or [`docker-compose.hexos.yml`](../deploy/hexos/docker-compose.hexos.yml).
4. Replace the placeholders:
   - `<YOUR_POOL>` — your ZFS pool name (e.g., `HDDs` or `tank`)
   - `<64_HEX_CHAR_SECRET>` — the `openssl rand -hex 32` value
   - `<SET_STRONG_DB_PASSWORD>` — unique password (Full stack only; avoid URL-reserved characters like `@`, `#`, `?`, `/`)
   - `<YOUR_HEXOS_HTTPS_HOST>` — your **HTTPS** URL (HexOS Anywhere, Tailscale Serve `https://<host>.<tailnet>.ts.net`, or reverse proxy). *Note:* in `NODE_ENV=production`, Overseeker refuses to boot with a non-loopback `http://` `PUBLIC_URL` so session cookies are never exposed over plaintext HTTP; uncomment `TRUST_PROXY: "1"` and `TRUST_PROXY_ALLOW_ANYWHERE: "1"` when fronted by a reverse proxy or HexOS Anywhere.
5. Click **Save / Install**.

Because both Compose files declare `x-portals` on port `8787`, HexOS / TrueNAS automatically registers the **Web Portal** shortcut and integrates cleanly with **HexOS Anywhere** (no port conflict with port `80`/`443`).

---

## Step 4 — First Run & Connecting Devices

1. Click **Open Web Portal** (via your HTTPS URL / HexOS Anywhere / Tailscale Serve).
2. Register the first account — it becomes the **workspace owner** and **instance admin**.
3. Review and accept the Apache-2.0 Terms & AI Risk Disclaimer.
4. Add your Mac/Windows/Linux workstations as **Open Terminal** devices (**Devices → Add device**) or run local agent harnesses directly.


---

## Updating & Backups

- **Update:** Update the checkout, rebuild `overseeker:local` the same way as Step 2.5, then restart the Custom App; your ZFS datasets are preserved. Because the tag doesn't change, TrueNAS won't notice a new image on its own — the restart is the update. Tagging builds by release version or commit (`overseeker:0.2.0`) and editing the YAML to match makes rollbacks a one-line change, and it's worth doing once the NAS matters to you.
- **Backup:** Use ZFS snapshots on `/mnt/<YOUR_POOL>/apps/overseeker` and/or Overseeker's built-in encrypted hub backup in **Settings → Instance → Backup & Restore**.

## Unraid, Portainer & CasaOS

Both Compose files work the same way — including the local image build, which each platform needs before the stack will start — on **Portainer**, **Dockge**, **Unraid (Compose Manager)**, and **CasaOS**—just swap `/mnt/<YOUR_POOL>/apps/overseeker/...` for your host's appdata path (e.g., `/mnt/user/appdata/overseeker/...` on Unraid or `/DATA/AppData/overseeker/...` on CasaOS).

---

## Pulling Prebuilt Release Images or Publishing to Your Own Registry (Optional)

Tagged GitHub releases publish multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/hzumbru1/overseeker` via `.github/workflows/docker-publish.yml`. If you prefer pulling a prebuilt image instead of building `overseeker:local` on the NAS:

- **Use a published release image:** replace `image: overseeker:local` with a pinned release tag or digest (for example `ghcr.io/hzumbru1/overseeker:0.2.0`) and remove `pull_policy: never` from the Compose file.
- **Or build and push to your own container registry:**
  1. Build and push a multi-arch image from the repository root (`Dockerfile` at the root):
     ```sh
     docker buildx build --platform linux/amd64,linux/arm64 \
       -t ghcr.io/<your-org>/overseeker:X.Y.Z --push .
     ```
  2. Choose package visibility in your registry (if private, sign in on the NAS with `docker login` using a read-packages token; if public, no login is required).
  3. Pin both Compose files to your digest (`ghcr.io/<your-org>/overseeker:X.Y.Z@sha256:<digest>`) and remove `pull_policy: never`.

If you want zero registry dependencies, the local build in Step 2.5 remains the default Compose path.
