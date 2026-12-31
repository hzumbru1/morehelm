# MoreHelm

[![CI](https://github.com/hzumbru1/morehelm/actions/workflows/ci.yml/badge.svg)](https://github.com/hzumbru1/morehelm/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/hzumbru1/morehelm?include_prereleases&label=Release&color=22c55e)](https://github.com/hzumbru1/morehelm/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue)](LICENSE)

[![Local models: Unsloth, Ollama, LM Studio and vLLM](https://img.shields.io/badge/Local_models-Unsloth_%7C_Ollama_%7C_LM_Studio_%7C_vLLM-7c3aed)](docs/providers-models.md)
[![HexOS & TrueNAS SCALE](https://img.shields.io/badge/HexOS_%7C_TrueNAS_SCALE-Compatible-0ea5e9)](docs/hexos.md)
[![Docker: amd64 and arm64](https://img.shields.io/badge/Docker-amd64_%7C_arm64-2496ed?logo=docker&logoColor=white)](docs/docker.md)
[![Desktop app: macOS, Windows and Linux](https://img.shields.io/badge/Desktop_app-macOS_%7C_Windows_%7C_Linux-6366f1)](https://github.com/hzumbru1/morehelm/releases/latest)
[![Sign-in: OIDC, SCIM 2.0 and 2FA](https://img.shields.io/badge/Sign--in-OIDC_%7C_SCIM_2.0_%7C_2FA-16a34a)](docs/guides/04-enterprise-security-sso-scim-2fa.md)

**Self-hosted multi-user AI agent hub for all your computers — local models (Unsloth, Ollama, LM Studio, vLLM), live desktop & terminal control, collaborative docs/sheets/3D CAD, and zero-VPN tunnels.**

Install MoreHelm on one machine (Docker, HexOS/TrueNAS, or native macOS/Linux/Windows), pair your workstations, and drive [OpenCode](https://opencode.ai) — plus your own [Claude, Codex, or Gemini](docs/claude-codex.md) sign-ins — from any browser, phone, or the native desktop app.

![MoreHelm demo — local Unsloth/Ollama models, cross-OS computer control, live desktop, built-in browser, collaborative Docs/Sheets/3D CAD, and zero-VPN Cloudflare Tunnels](docs/guides/images/morehelm-demo.gif)

## Why MoreHelm?

| Capability | MoreHelm | Open WebUI | Claude Desktop | OpenClaw |
| --- | :---: | :---: | :---: | :---: |
| Self-hosted & permissive open source | Yes (Apache-2.0) | Source-available | No | Yes (MIT) |
| Multi-user accounts + per-user device isolation | Yes | Chat only (no devices) | Team / Enterprise (cloud) | Shared UI (no isolation) |
| Remote cross-OS computer control (shell, files, diffs, GUI) | Yes (paired PCs) | Code sandbox only | Local machine only | Single host / gateway |
| Built-in ephemeral Agent Browser + human takeover | Yes | No | Local computer use | Vision / browser automation |
| Local model hub (Unsloth, Ollama, LM Studio, vLLM) | Yes (shared across PCs) | Yes | No | Yes (single host) |
| Collaborative Docs (`.docx`), Sheets (`.xlsx`), Slides (`.pptx`) & 3D CAD | Yes | HTML / code only | Single-user artifacts | No |
| Built-in zero-VPN outbound tunnels (Cloudflare Tunnel / Tailscale) | Yes | Manual proxy | Cloud-hosted | Messaging / manual proxy |
| Enterprise OIDC SSO, SCIM 2.0, TOTP 2FA, quotas & audit logs | Yes | Yes (SSO + SCIM) | Paid Enterprise | No |

## What you can do

- **Run your own local models everywhere.** Point MoreHelm at **Unsloth Studio**, **Ollama**, **LM Studio**, **vLLM**, or any OpenAI-compatible server on your GPU rig and share those models across every laptop and phone in your workspace.
- **Control any paired computer safely.** Pair macOS, Windows, and Linux machines — optionally sandboxed to a single folder — and watch live terminal output, files, git diffs, built-in Agent Browser sessions (with one-click human takeover), and Live Desktop streams right beside your chat.
- **Pair with zero client VPN or open firewall ports.** Connect workstations out to your hub over HTTPS using **Outbound Reverse Tunnels** (rides straight through Cloudflare Tunnel & Cloudflare Access Service Tokens, or Tailscale/LAN).
- **Co-edit rich artifacts with teammates and AI.** Work together live on formatted Documents (`.docx`/PDF), multi-sheet Spreadsheets (`.xlsx` with live formulas), Slides (`.pptx`), interactive HTML apps, and Parametric 3D CAD (`STEP`/`GLB`/`STL`/`3MF`) with inline `@ai` comments and 1-click undo checkpoints.
- **Share with family or a team.** Give everyone their own private account, devices, and memories — or share projects, skills, one-click OAuth/MCP servers, and scheduled automations, backed by OIDC SSO, SCIM 2.0, TOTP 2FA, quotas, and audit logs.

## Try it

You need Docker. In a macOS or Linux terminal:

```sh
# Encrypts the secrets you save in MoreHelm. Create it once, and keep a backup.
echo "INSTANCE_SECRET_KEY=$(openssl rand -hex 32)" > morehelm.env

docker run -d --name morehelm --init --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  --env-file morehelm.env \
  -e DATABASE_URL=pglite:///var/lib/morehelm/db \
  -v morehelm:/var/lib/morehelm \
  ghcr.io/hzumbru1/morehelm:latest
```

Open <http://127.0.0.1:8787> and create the first account. It becomes the owner, and sign-ups close after that.

*Note: MoreHelm is under active development — back up `morehelm.env` and your database before upgrading. (Previously named Overseeker before v0.7.0 — see [how to move](docs/renamed-from-overseeker.md).)*

**Next, connect a computer.** Agents run on paired computers, not inside the container. Go to **Devices → Add device → Create pairing code** and run the command it shows on that computer.

To reach your hub from a phone or pair remote PCs without a VPN on client devices, enable **Cloudflare Tunnel** (or **Tailscale Funnel**) under **Admin → Remote access**, or set `PUBLIC_URL` in Docker ([see guide](docs/docker.md#remote-access-tailscale-or-cloudflare-tunnel)). To pair the same machine running the container, read [these notes](docs/docker.md#first-run) first.

### Other ways to install

| Setup | Best for | Guide |
| --- | --- | --- |
| Docker Compose with PostgreSQL | A long-running server or a team | [docs/docker.md](docs/docker.md) |
| HexOS or TrueNAS SCALE | A home server or NAS | [docs/hexos.md](docs/hexos.md) |
| UGREEN NAS (community guide) | A home server or NAS | [docs/ugreen.md](docs/ugreen.md) |
| Installer without Docker or `sudo` | macOS, Linux or Windows | [scripts/install](scripts/install/README.md) |
| Native Desktop app | Connecting to a hub you already run | [Releases](https://github.com/hzumbru1/morehelm/releases/latest) |

## Security

MoreHelm lets AI agents operate real computers, including their shells, files, browsers, and desktops. Only pair computers you're comfortable giving an agent access to, use folder sandboxing when appropriate, and require HTTPS + 2FA/SSO before exposing a hub externally. Read [SECURITY.md](SECURITY.md) before going beyond a local trial.

## Documentation

- [Illustrated guides](docs/guides/README.md): setup, chat, MCP servers, skills and security
- [Add computers](docs/add-computers.md) and [connect local & cloud models](docs/providers-models.md)
- [Back up and restore](docs/backup-restore.md) and [operations](docs/operations.md)
- [Architecture](docs/architecture.md) and [design system](docs/DESIGN.md)
- [Setup and troubleshooting playbook for AI assistants](docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md)

## Development

You need Node.js 24 or later, plus native build tools: Xcode Command Line Tools on macOS, or `build-essential` and `python3` on Linux.

```sh
git clone https://github.com/hzumbru1/morehelm.git
cd morehelm
npm ci
npm run dev
```

Open <http://127.0.0.1:5173>. Development uses an in-memory database, so data is lost on restart unless you set `DATABASE_URL`.

| Folder | Contents |
| --- | --- |
| `apps/server` | API, sign-in, agent sessions and device connections (Fastify) |
| `apps/web` | Web app (React and Vite) |
| `apps/desktop` | Desktop app (Tauri) |
| `packages/shared` | Shared TypeScript types |
| `deploy`, `scripts` | Deployment files, installers and updaters |

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE), provided as is and without warranty. See also [TERMS.md](TERMS.md), [DISCLAIMER.md](DISCLAIMER.md) and [NOTICE](NOTICE).
