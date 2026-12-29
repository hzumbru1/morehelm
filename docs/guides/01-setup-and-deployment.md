# 01 — Setup, Deployment & Connecting Devices

> **Jump to:** [Deployment options](#1-deployment-options) · [First-run sign-in & Legal Gate](#2-first-run-sign-in--legal-acceptance-gate) · [Connect your first computer](#3-connect-your-first-computer) · [Device privacy, sharing & shared workspace models](#4-device-privacy-sharing--shared-workspace-models) · [Verify health with `doctor`](#5-verify-your-deployment-with-doctor)

---

## 1. Deployment Options

Clone the public repository first (or grab the Compose pack directly for NAS installs):

```sh
git clone https://github.com/hzumbru1/morehelm.git ./morehelm-hub
cd ./morehelm-hub
```

Choose the deployment path that fits your environment:

### Option A — Docker Compose (Recommended for Servers & Teams)
The repository root includes [`docker-compose.yml`](../../docker-compose.yml) (MoreHelm + PostgreSQL 16) and [`Dockerfile`](../../Dockerfile). Full guide: [`docs/docker.md`](../docker.md).

```sh
cp .env.example .env
# Set POSTGRES_PASSWORD, INSTANCE_SECRET_KEY (openssl rand -hex 32), and PUBLIC_URL in .env
npm run doctor
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/health
```

### Option B — HexOS / TrueNAS SCALE (Docker Compose Custom App)
MoreHelm ships two ready-to-paste Compose packs in [`deploy/hexos/`](../../deploy/hexos/) (full walkthrough in [`docs/hexos.md`](../hexos.md)):
- **Lite (1–10 users, single container with embedded PGlite):** `deploy/hexos/docker-compose.hexos-lite.yml`
- **Business (teams, PostgreSQL 16 + MoreHelm):** `deploy/hexos/docker-compose.hexos.yml`

1. Create a persistent dataset on your NAS (e.g. `/mnt/tank/apps/morehelm/data`) and set ownership to UID/GID `1000:1000` (the non-root `node` user inside the image):
   ```sh
   mkdir -p /mnt/tank/apps/morehelm/data
   chown -R 1000:1000 /mnt/tank/apps/morehelm/data
   ```
2. Build the local image on the NAS from a checkout of this repository:
   ```sh
   git clone https://github.com/hzumbru1/morehelm.git /mnt/tank/apps/morehelm-src
   docker build -t morehelm:local /mnt/tank/apps/morehelm-src
   ```
3. Generate a 32-byte encryption key:
   ```sh
   openssl rand -hex 32
   ```
4. Paste the key into `INSTANCE_SECRET_KEY`, set `PUBLIC_URL=https://morehelm.example.com` and `TRUST_PROXY=1`, and deploy the Compose stack.

### Option C — Native Per-User Installers (macOS, Linux, Windows)
Install a complete **hub** (MoreHelm server + Open Terminal + persistent PGlite + user service) or a **node** (remote Open Terminal device host) using [`scripts/install/`](../../scripts/install/README.md). Agents always run under your normal user account — never elevated.

**macOS / Linux (bash / zsh):**
```sh
# Hub
git clone --depth 1 https://github.com/hzumbru1/morehelm.git ~/.morehelm/src
bash ~/.morehelm/src/scripts/install/install.sh --mode hub

# Remote node (also supports optional --with-codex and --with-gemini)
git clone --depth 1 https://github.com/hzumbru1/morehelm.git ~/.morehelm/src
bash ~/.morehelm/src/scripts/install/install.sh --mode node
```

**Windows (PowerShell 5.1 & PowerShell 7 — newline-separated, no `&&`):**
```powershell
# Hub
git clone --depth 1 https://github.com/hzumbru1/morehelm.git "$env:USERPROFILE\.morehelm\src"
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.morehelm\src\scripts\install\install.ps1" -Mode hub

# Remote node (pass -AcceptAll for one upfront administrator prompt for Git, Node.js, and Windows Firewall)
git clone --depth 1 https://github.com/hzumbru1/morehelm.git "$env:USERPROFILE\.morehelm\src"
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.morehelm\src\scripts\install\install.ps1" -Mode node -AcceptAll
```

> **Windows single-acceptance setup:** Passing `-AcceptAll` (used automatically by the desktop app's **Set up this computer** flow) checks which admin-only prerequisites are actually missing (Git, Node.js via winget, and the inbound Windows Firewall rule scoped to your hub's Tailscale IP) and installs them in **one single upfront UAC prompt**, while keeping `%USERPROFILE%\.morehelm`, `uv`, Open Terminal, OpenCode, keys, and Scheduled Tasks strictly under your normal user profile.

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

When you visit a brand-new MoreHelm hub, the **Create account** / **Sign in** screen appears.

![MoreHelm login and workspace sign-in screen](images/01-login.png)

1. Enter your **Name**, **Email**, and a strong **Password** (12–256 characters), then submit to create the initial workspace **Owner** account.
2. On your first sign-in (and whenever `LEGAL_VERSION` is updated), MoreHelm displays the **Terms of Use & Liability Disclaimer** gate summarizing Apache-2.0 (`LICENSE`), `TERMS.md`, and `DISCLAIMER.md`.

![Mandatory Terms of Use and Liability Disclaimer acceptance gate](images/02-legal-gate.png)

3. Review the terms, check the acceptance box, and click **Accept & continue**. Every acceptance is recorded in the workspace audit log (`audit_events`) with user ID, timestamp, and legal document version.

---

## 3. Connect Your First Computer

MoreHelm itself is a lightweight hub; your actual AI coding agents (OpenCode, optional personal Claude/Codex/Gemini CLIs, Ollama, Unsloth Studio, and project folders) run on **paired computers** (your Mac, Linux workstation, Windows PC, or remote dev box).

### One-Click Setup (Desktop App) or Pairing Code (Web)
1. On a brand-new workspace with no paired computer, MoreHelm opens the **First-run setup wizard** — or open **Devices** in the left sidebar and click **Add device** (or **Set up this computer** inside the desktop app on macOS or Windows).

![Dedicated Devices view with the Add device pairing wizard for local or remote workstations](images/03-add-device.png)

2. Choose the folder agents may use and click **Create pairing code** to generate a copy-paste command for **macOS / Linux** or **Windows (PowerShell 5.1 & 7 safe — newline-separated commands without `&&`)**. Running that command installs Open Terminal + OpenCode, configures firewall access on Windows, and registers the computer automatically.
3. Prefer manual registration? Click **Add manually instead**, enter a friendly **Name**, **Kind** (`open-terminal` or `local`), **Base URL** (e.g. `http://100.64.0.1:18080`), and **Token** (stored encrypted at rest with AES-256-GCM under `INSTANCE_SECRET_KEY`), then click **Add Open Terminal device**.
4. Return to **+ New chat** — your computer displays a live status dot (`ready / total` in the sidebar **Devices** row), and discovered models appear directly in the composer bottom bar.

---

## 4. Device Privacy, Sharing & Shared Workspace Models

### Hub Lockdown (Multi-User Security)
On shared or multi-user servers (Docker, HexOS, TrueNAS, Linux VPS), keep `MOREHELM_ALLOW_LOCAL_TERMINAL` unset (`0`) so nobody can execute commands on the hub server itself — pair individual workstations instead. Inside a container without a mounted Docker socket, **Settings → Instance** reports honest **control-plane** status instead of pretending host-local actions are available.

### Device Privacy & Sharing (`Devices → Sharing`)
Every paired computer is private to the person who paired it until explicitly shared:
1. Open **Devices** and click **Sharing** on a computer card.
2. Choose between two access levels for teammates:
   - **Look:** Teammate can inspect status without terminal, edit, or device-credential access.
   - **Full use:** Teammate can run tasks, terminals, and file edits on that computer. Granting **Full use** displays an explicit capability disclosure (*"Full use is the same as sitting at this machine signed in as you."*) and requires your current password (plus TOTP 2FA code if enabled).
3. You can **Revoke** access at any time — active runs and terminal sessions on that computer terminate promptly.
4. Personal CLI subscriptions (**Claude**, **Codex**, **Gemini**) are **strictly owner-only** and are never shared with other users even on a shared computer.

### Workspace Shared Models & `PUBLIC_URL`
Configure cloud API keys (Anthropic, OpenAI, Google, OpenRouter, xAI, DeepSeek, etc.) or local model servers (**Ollama**, **Unsloth Studio**, LM Studio, vLLM) once in **Settings → Providers & models** so every teammate can use workspace-approved models across paired computers.

> **Important for remote computers & OAuth callbacks:** Set `PUBLIC_URL=https://morehelm.example.com` (and `TRUST_PROXY=1` behind a reverse proxy or Cloudflare Tunnel) on the hub so remote workstations can reach built-in MCP proxies, shared model gateways, and OAuth 2.1 callbacks cleanly.

---

## 5. Verify Your Deployment with `doctor`

Before inviting your team, run the built-in health checker from the repository root:

```sh
npm run doctor -- --url https://morehelm.example.com
```

Use `--json` to produce a secret-free machine-readable report you can hand to any AI model (see [05 — AI Environment & Security Advisor](05-ai-environment-advisor-and-troubleshooting.md)).

---

**Next guide:** [02 — Chat-First Workspace, Agent Browser, Rich Office Suite & 3D Studio →](02-chat-and-productivity.md)
