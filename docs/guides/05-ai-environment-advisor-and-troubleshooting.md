# 05 — AI Environment & Security Advisor + Troubleshooting

> **Jump to:** [In-app searchable guides](#1-in-app-searchable-how-to-guides) · [AI Environment & Security Advisor](#2-using-the-ai-environment--security-advisor) · [Hooking up your own AI model](#3-hooking-up-your-own-ai-model-cloud-or-local) · [CLI `doctor` & common fixes](#4-cli-doctor--quick-troubleshooting)

---

## 1. In-App Searchable How-To Guides

You don't need to leave MoreHelm to look up how a feature works:

1. Click **Help & legal (?)** in the sidebar footer → **Setup & help** (or press `Cmd/Ctrl+K` → **Open Setup & help**).
2. Use the top jump chips (**Searchable guides**, **AI security advisor**, **Setup checklist**, **Remote computers**, **Linked apps & SSO**, **Troubleshooting**) to navigate straight to any section.
3. Type any keyword (e.g. `HexOS`, `SCIM`, `TOTP`, `MCP`, `DCR`, `subscriptions`, `agent browser`, `folder picker`, `signing`, `SIEM`) or click a category chip (**Setup**, **Chat & Tools**, **MCP & Skills**, **Enterprise Security**, **AI Troubleshooting**) to filter the built-in step-by-step guides instantly.

![Setup and Help view showing Searchable How-To Guides with keyword search and category filters](images/14-help-guides-ai-advisor.png)

---

## 2. Using the AI Environment & Security Advisor

Workspace **Owners** and **Admins** get a live, **100% secret-free** security & environment posture panel right below the searchable guides (powered by `GET /api/org/diagnostics`).

![AI Environment and Security Advisor displaying live OK and WARN checks and one-click AI audit prompt button](images/15-ai-security-advisor.png)

### What the Advisor Inspects Live
- **Runtime metadata:** MoreHelm version, Node.js version, DB schema version, database backend (`postgres` vs `pglite`), member/device/MCP/skill counts.
- **Encryption key check:** Verifies `INSTANCE_SECRET_KEY` is valid 32-byte AES-256-GCM sealing.
- **Transport & proxy safety:** Checks whether `PUBLIC_URL` uses `https://` and flags loopback or non-HTTPS remote origins.
- **Control-plane isolation:** Confirms `MOREHELM_ALLOW_LOCAL_TERMINAL` is disabled on multi-user servers.
- **Identity strength:** Checks whether OIDC SSO, SCIM 2.0, and/or TOTP 2FA are active.
- **Governance & telemetry:** Checks whether conversation retention archival policies and signed SIEM webhooks are configured.
- **Desktop updates feed:** Reports whether `MOREHELM_UPDATES_DIR` is active for internal signed desktop releases.

> **Zero secret leakage:** The diagnostics payload and copied AI prompt **never** include `INSTANCE_SECRET_KEY`, `DATABASE_URL` credentials, OIDC secrets, SCIM bearer tokens, API keys, user emails, or chat content.

---

## 3. Hooking Up Your Own AI Model (Cloud or Local)

You can analyze and troubleshoot your deployment using **any AI model you choose**:

### Workflow 1 — Paste the Secret-Free Audit Prompt into Any Chat AI
1. Click **AI security advisor** in **Setup & help**.
2. Click **Copy secret-free AI audit prompt** (accent primary button).
3. Paste it into:
   - A **local private model** (even inside a MoreHelm Private Chat!)
   - Any AI coding assistant or LLM (or your company's approved enterprise model).
4. Ask follow-up questions like *"Generate a hardened `docker-compose.yml` for TrueNAS SCALE that fixes all `[WARN]` items"* or *"Walk me through connecting Okta OIDC + SCIM 2.0 step by step."*

### Workflow 2 — Point an AI Coding / Ops Agent at the Playbook
If you use any AI coding assistant or operations agent, give it this single instruction:

> *"Read [`docs/AGENT-SETUP-SECURITY-TROUBLESHOOT.md`](../AGENT-SETUP-SECURITY-TROUBLESHOOT.md), run `npm run doctor -- --json --url https://morehelm.example.com` from the repository root, and help me fix every warning without printing any secrets."*

The playbook enforces strict secret hygiene rules and includes decision trees for Docker/TrueNAS permissions, reverse proxy SSE buffering, OIDC callback mismatches, SCIM 401/409 errors, and workstation pairing.

---

## 4. CLI `doctor` & Quick Troubleshooting

Run the offline + live health check from the repository root anytime:

```sh
npm run doctor -- --json --url https://morehelm.example.com
```

| Issue | Fast Fix |
| --- | --- |
| Container `EACCES` on `/data` (TrueNAS / HexOS) | Run `chown -R 1000:1000 /mnt/<pool>/apps/morehelm/data` |
| Production boot fails on `PUBLIC_URL` | Set `PUBLIC_URL=https://morehelm.example.com` and `TRUST_PROXY=1` behind TLS reverse proxy |
| OIDC login or 1-click Remote MCP DCR fails on callback | Register `<PUBLIC_URL>/api/auth/oidc/callback`, ensure `PUBLIC_URL` uses `https://`, and forward `X-Forwarded-Proto: https` |
| Chat streaming drops after 60s on Nginx | Set `proxy_buffering off;` and `proxy_read_timeout 3600s;` |
| SCIM returns `401` | Verify Base URL ends in `/api/scim/v2` and header is `Authorization: Bearer ovk_scim_...` |
| Windows Claude/Codex/Gemini CLI fails to start or sign in | Re-run the Windows updater (`scripts/update/update.ps1`) so `claude.cmd` shims resolve cleanly to `cli.js`/`.exe`, and run `"claude"`, `"codex login"`, or `"gemini"` on that PC |
| Live Desktop stream shows timeout / black screen | Confirm Screen Recording permission (macOS) or interactive desktop session (Windows), or click **Switch to Screenshots** in the **Desktop** tab |
| Offline computer feels slow in Settings | Unreachable computers fail fast (~4.5s) and are cached briefly; click **Refresh** once the computer comes back online |
| Need internal free desktop code signing | Hand [`AGENT-INTERNAL-SIGNING.md`](../AGENT-INTERNAL-SIGNING.md) to your AI coding agent |

---

**Previous:** [← 04 — Enterprise Security: People, Governance, SSO, SCIM 2.0 & 2FA](04-enterprise-security-sso-scim-2fa.md) · **Index:** [Back to All Guides](README.md)
