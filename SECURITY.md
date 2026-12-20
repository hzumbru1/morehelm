# Security Policy

Overseeker is orchestration software deployed on your own infrastructure that connects AI coding and computer-use agents to real machines, terminals, filesystems, desktop GUIs, and Model Context Protocol (MCP) servers. Because agent access is equivalent to code execution on connected devices, operators must harden deployments before exposing them to teams.

## Built-In Security Controls

- **Authentication & Provisioning:** Session cookies (`HttpOnly`, `SameSite=Lax`, `Secure` over HTTPS), CSRF double-submit tokens + Origin enforcement, auth rate limiting, **OIDC SSO**, **SCIM 2.0** automated provisioning/deprovisioning with immediate session revocation, and **RFC 6238 TOTP 2FA** with replay protection and single-use recovery codes.
- **Encryption at Rest:** `INSTANCE_SECRET_KEY` (32-byte AES-256-GCM key) seals provider API keys, OIDC client secrets, SMTP passwords, per-user MCP credentials, SIEM webhook secrets, TOTP secrets, and managed OpenChamber credentials.
- **Tenancy & Governance:** Per-org and per-user device/conversation isolation, mandatory non-overridable org system instructions, feature toggles (`allowComputerUse`, `allowEphemeralChats`, `allowOrgArtifactLinks`, `requireSsoLogin`), allowed-model lists, per-user/org monthly token quotas, **conversation retention archival and compression** (never hard deletion; see [`docs/retention.md`](docs/retention.md)), and HMAC-SHA256 signed SIEM audit webhooks.
- **Diagnostics:** Run `npm run doctor` (or `npm run doctor -- --json`) from the repository root to verify secret keys, TLS/HTTPS enforcement, proxy safety, and control-plane shell isolation (`OVERSEEKER_ALLOW_LOCAL_TERMINAL=0`).

## Operator Responsibilities

- Always front non-loopback deployments with HTTPS (Tailscale Serve, HexOS Anywhere, Cloudflare Tunnel, reverse proxy, or built-in TLS).
- Keep `OVERSEEKER_ALLOW_LOCAL_TERMINAL=0` on multiuser hubs and isolate untrusted agent workloads inside containers or VMs.
- Review [`TERMS.md`](TERMS.md) and [`DISCLAIMER.md`](DISCLAIMER.md).

## Reporting a Vulnerability

Please report security vulnerabilities privately using **GitHub Private Vulnerability Reporting**:

- **Submit a private advisory:** <https://github.com/hzumbru1/overseeker/security/advisories/new>

Do **not** open a public GitHub issue for suspected security vulnerabilities. When submitting a report, please include:

- A clear description of the vulnerability and its potential impact.
- Step-by-step reproduction instructions or a minimal proof of concept.
- Affected version, deployment mode (Docker, HexOS, native installer, or desktop shell), and any relevant configuration flags (with all secrets and tokens redacted).
