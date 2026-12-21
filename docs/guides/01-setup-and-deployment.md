# 01 — Setup, Deployment & Connecting Devices

> **Jump to:** [Deployment options](#1-deployment-options) · [First-run sign-in & Legal Gate](#2-first-run-sign-in--legal-acceptance-gate) · [Connect your first computer](#3-connect-your-first-computer) · [Verify health with `doctor`](#4-verify-your-deployment-with-doctor)

---

## 1. Deployment Options

Clone the public repository first (or grab the Compose pack directly for NAS installs):

```sh
git clone https://github.com/hzumbru1/overseeker.git ./overseeker-hub
cd ./overseeker-hub
```

Choose the deployment path that fits your environment:

### Option A — Docker Compose (Recommended for Servers & Teams)
The repository root includes [`docker-compose.yml`](../../docker-compose.yml) (Overseeker + PostgreSQL 16) and [`Dockerfile`](../../Dockerfile). Full guide: [`docs/docker.md`](../docker.md).

```sh
cp .env.example .env
# Set POSTGRES_PASSWORD and INSTANCE_SECRET_KEY (openssl rand -hex 32) in .env
npm run doctor
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/health
```

### Option B — HexOS / TrueNAS SCALE (Docker Compose Custom App)
Overseeker ships two ready-to-paste Compose packs in [`deploy/hexos/`](../../deploy/hexos/) (full walkthrough in [`docs/hexos.md`](../hexos.md)):
- **Lite (1–10 users, single container with embedded PGlite):** `deploy/hexos/docker-compose.hexos-lite.yml`
- **Business (teams, PostgreSQL 16 + Overseeker):** `deploy/hexos/docker-compose.hexos.yml`

1. Create a persistent dataset on your NAS (e.g. `/mnt/tank/apps/overseeker/data`) and set ownership to UID/GID `1000:1000` (the non-root `node` user inside the image):
   ```sh
   mkdir -p /mnt/tank/apps/overseeker/data
   chown -R 1000:1000 /mnt/tank/apps/overseeker/data
   ```
2. Build the local image on the NAS from a checkout of this repository:
   ```sh
   git clone https://github.com/hzumbru1/overseeker.git /mnt/tank/apps/overseeker-src
   docker build -t overseeker:local /mnt/tank/apps/overseeker-src
   ```
3. Generate a 32-byte encryption key:
   ```sh
   openssl rand -hex 32
   ```
4. Paste the key into `INSTANCE_SECRET_KEY`, set `PUBLIC_URL=https://overseeker.your-domain.com` and `TRUST_PROXY=1`, and deploy the Compose stack.

### Option C — Native Per-User Installers (macOS, Linux, Windows)
Install a complete **hub** (Overseeker server + Open Terminal + persistent PGlite + user service) or a **node** (remote Open Terminal device host) with zero `sudo` required using [`scripts/install/`](../../scripts/install/README.md):

**macOS / Linux:**
```sh
# Hub
git clone --depth 1 https://github.com/hzumbru1/overseeker.git ~/.overseeker/src && bash ~/.overseeker/src/scripts/install/install.sh --mode hub

# Remote node
git clone --depth 1 https://github.com/hzumbru1/overseeker.git ~/.overseeker/src && bash ~/.overseeker/src/scripts/install/install.sh --mode node
```

**Windows (PowerShell):**
```powershell
# Hub
git clone --depth 1 https://github.com/hzumbru1/overseeker.git "$env:USERPROFILE\.overseeker\src"; powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.overseeker\src\scripts\install\install.ps1" -Mode hub

# Remote node
git clone --depth 1 https://github.com/hzumbru1/overseeker.git "$env:USERPROFILE\.overseeker\src"; powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.overseeker\src\scripts\install\install.ps1" -Mode node
```

### Option D — Local Development / Evaluation (Bare Node)
From the repository root:
```sh
npm ci
npm run build
INSTANCE_SECRET_KEY="$(openssl rand -hex 32)" npm start -w apps/server
```
Open `http://127.0.0.1:8787` in your browser.

---

## 2. First-Run Sign-In & Legal Acceptance Gate

When you visit a brand-new Overseeker hub, the **Create owner account** / **Sign in** screen appears.

![Overseeker login and workspace sign-in screen](images/01-login.png)

1. Enter your **Name**, **Email**, and a strong **Password** (12–256 characters), then submit to create the initial workspace **Owner** account.
2. On your first sign-in (and whenever `LEGAL_VERSION` is updated), Overseeker displays the **Terms of Use & Liability Disclaimer** gate summarizing Apache-2.0 (`LICENSE`), `TERMS.md`, and `DISCLAIMER.md`.

![Mandatory Terms of Use and Liability Disclaimer acceptance gate](images/02-legal-gate.png)

3. Review the terms, check the acceptance box, and click **Accept & continue**. Every acceptance is recorded in the workspace audit log (`audit_events`) with user ID, timestamp, and legal document version.

---

## 3. Connect Your First Computer

Overseeker itself is a lightweight hub; your actual AI coding agents (OpenCode, Ollama, local tools, and project folders) run on **paired computers** (your Mac, Linux workstation, Windows PC, or a remote dev box).

1. Click **Devices** in the left sidebar (or **Add your first device** on the empty New Conversation canvas), then click **Add device**.

![Dedicated Devices view with the Add device pairing wizard for local or remote workstations](images/03-add-device.png)

2. Choose **Pair a new node** for a one-line installer command (macOS, Linux, or Windows) that registers the machine automatically, **or** click **Add manually instead** to enter a friendly **Name**, **Kind** (`open-terminal` or `local`), **Base URL**, and **Token** (stored encrypted at rest with AES-256-GCM using `INSTANCE_SECRET_KEY`).
3. Click **Add Open Terminal device** (or **Add local**) — return to **New conversation**, and your computer + discovered models (including local **Unsloth Studio** or **Ollama** providers configured under **Settings → Providers & models**) appear directly in the bottom bar of the chat composer.

> **Security tip:** On shared or multi-user servers, keep `OVERSEEKER_ALLOW_LOCAL_TERMINAL` unset (`0`) so no user can execute commands on the hub server itself—always pair individual workstations instead.

---

## 4. Verify Your Deployment with `doctor`

Before inviting your team, run the built-in health checker from the repository root:

```sh
npm run doctor -- --url https://overseeker.company.internal
```

Use `--json` to produce a secret-free machine-readable report you can hand to any AI model (see [05 — AI Environment & Security Advisor](05-ai-environment-advisor-and-troubleshooting.md)).

---

**Next guide:** [02 — Chat, Folder Picker, Research & Artifacts →](02-chat-and-productivity.md)
