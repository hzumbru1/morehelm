# MoreHelm

[![CI](https://github.com/hzumbru1/morehelm/actions/workflows/ci.yml/badge.svg)](https://github.com/hzumbru1/morehelm/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/hzumbru1/morehelm?include_prereleases&label=Release&color=22c55e)](https://github.com/hzumbru1/morehelm/releases/latest)
[![Status: Early Alpha](https://img.shields.io/badge/Status-Early_Alpha-f59e0b)](#early-alpha-status)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue)](LICENSE)

[![HexOS compatible](https://img.shields.io/badge/HexOS-Compatible-0ea5e9)](docs/hexos.md)
[![TrueNAS SCALE compatible](https://img.shields.io/badge/TrueNAS_SCALE-Compatible-0095d5?logo=truenas&logoColor=white)](docs/hexos.md)
[![Docker: amd64 and arm64](https://img.shields.io/badge/Docker-amd64_%7C_arm64-2496ed?logo=docker&logoColor=white)](docs/docker.md)
[![Desktop app: macOS, Windows and Linux](https://img.shields.io/badge/Desktop_app-macOS_%7C_Windows_%7C_Linux-6366f1)](https://github.com/hzumbru1/morehelm/releases/latest)

[![Agent: OpenCode](https://img.shields.io/badge/Agent-OpenCode-111827)](https://opencode.ai)
[![Local models: Ollama, LM Studio, vLLM and Unsloth](https://img.shields.io/badge/Local_models-Ollama_%7C_LM_Studio_%7C_vLLM_%7C_Unsloth-7c3aed)](docs/providers-models.md)
[![Sign-in: OIDC, SCIM 2.0 and 2FA](https://img.shields.io/badge/Sign--in-OIDC_%7C_SCIM_2.0_%7C_2FA-16a34a)](docs/guides/04-enterprise-security-sso-scim-2fa.md)

**Run AI coding agents on all your computers from one place, using your own local models or a cloud provider.**

MoreHelm is a self-hosted hub. Install it on one machine, pair your other computers, then chat with [OpenCode](https://opencode.ai) agents that work on any of them. Use it from a browser, your phone, or the desktop app.
On your own computers a chat can also run [Claude or Codex](docs/claude-codex.md), on your own sign-in.

MoreHelm was called Overseeker until version 0.7.0. If you installed it then, see [how to move](docs/renamed-from-overseeker.md).

![MoreHelm chat workspace, with pickers for the computer, model and mode](docs/guides/images/04-chat-workspace.png)

<a id="early-alpha-status"></a>

> [!WARNING]
> **Early alpha.** Expect rough edges and breaking changes. Back up before upgrading, and don't rely on it for critical work yet. Bug reports and ideas are very welcome.

## What you can do

- **Work on any computer.** Pair macOS, Linux and Windows machines, and pick which one the agent uses for each chat.
- **Use your own models.** Connect Ollama, LM Studio, Unsloth Studio, vLLM or any OpenAI-compatible server, and share one computer's models with the rest.
- **See and steer the work.** Terminal, files, diffs, browser and live remote desktop sit next to the chat. You can approve or deny what the agent asks to do.
- **Share it.** Give family or teammates their own accounts, with private or shared projects, artifacts, skills and MCP servers.
- **Automate it.** Schedule tasks, run multi-source research, and connect other tools.

For organizations, there is also OIDC single sign-on, SCIM, two-factor sign-in, usage quotas, retention and audit logs. See the [security guide](docs/guides/04-enterprise-security-sso-scim-2fa.md).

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

**Next, connect a computer.** Agents run on paired computers, not inside the container. Go to **Devices → Add device → Create pairing code** and run the command it shows on that computer.

This quick start is only reachable from the machine it runs on. To pair other computers, first give the hub an address they can reach, such as one from [Tailscale or a Cloudflare Tunnel](docs/docker.md#remote-access-tailscale-or-cloudflare-tunnel), and set `PUBLIC_URL` to it. To pair the same computer that runs the container, read [these notes](docs/docker.md#first-run) first.

### Other ways to install

| Setup | Best for | Guide |
| --- | --- | --- |
| Docker Compose with PostgreSQL | A long-running server or a team | [docs/docker.md](docs/docker.md) |
| HexOS or TrueNAS SCALE | A home server or NAS | [docs/hexos.md](docs/hexos.md) |
| UGREEN NAS (not tested on one yet) | A home server or NAS | [docs/ugreen.md](docs/ugreen.md) |
| Installer without Docker or `sudo` | macOS, Linux or Windows | [scripts/install](scripts/install/README.md) |
| Desktop app | Connecting to a hub you already run | [Releases](https://github.com/hzumbru1/morehelm/releases/latest) |

## Security

MoreHelm lets AI agents use real computers, including their shells, files and desktops. Only pair computers you're comfortable giving an agent access to, and don't expose the hub to the internet without HTTPS and strong sign-in. Read [SECURITY.md](SECURITY.md) before going beyond a local trial.

## Documentation

- [Illustrated guides](docs/guides/README.md): setup, chat, MCP servers, skills and security
- [Add computers](docs/add-computers.md) and [connect models](docs/providers-models.md)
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
