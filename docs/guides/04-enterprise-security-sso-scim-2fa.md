# 04 — Enterprise Security: People, Governance, SSO, SCIM 2.0 & 2FA

> **Jump to:** [People, roles & invites](#1-people-roles--invitations) · [Org Governance, retention & SIEM](#2-org-governance-retention--siem-webhooks) · [OIDC SSO & SCIM 2.0 provisioning](#3-oidc-sso--scim-20-provisioning) · [Two-Factor Authentication (TOTP) & Sessions](#4-two-factor-authentication-totp--active-sessions)

---

## 1. People, Roles & Invitations

MoreHelm enforces three workspace roles:
- **Owner:** Full control over instance settings, OIDC, SCIM tokens, governance, legal settings, and member roles.
- **Admin:** Manage devices, org MCPs/skills/plugins, OAuth apps, invites, diagnostics, and governance.
- **Member:** Use paired devices, chats, projects, research, artifacts, and approved org tools.

1. Open **Settings** (bottom-left sidebar footer) → **People**.

![Settings People panel for managing workspace members, roles, and invitations](images/09-settings-people.png)

2. Invite teammates by email (generating an expiring invite link) or let your Identity Provider provision them automatically via **SCIM 2.0**.
3. Promote/demote roles or disable accounts directly from the member roster.

---

## 2. Org Governance, Retention & SIEM Webhooks

Configure organization-wide guardrails, data retention, and real-time security telemetry in **Settings → Workspace → Governance**.

![Settings Workspace Governance panel showing Org System Prompt, retention, tool guardrails, and SIEM webhooks](images/11-settings-governance.png)

### What You Can Enforce Here
- **Mandatory Org Instructions:** Prepend non-overridable corporate policy instructions (e.g. PII handling, compliance reminders, coding standards) to every standard and private workspace conversation.
- **Feature & Model Guardrails:** Toggle desktop Computer Use, private/temporary chats, org-internal artifact share links, or **Require SSO login**, restrict **Allowed models**, and set a **Per-user monthly token limit**.
- **Conversation Retention (Cold Archival & Compression — Never Deletion):** Off by default (`1–3650` days; blank = off). When enabled, MoreHelm archives and gzip-compresses conversations inactive longer than the configured window on a daily schedule — or on demand via **Compress inactive conversations now** — and **never deletes** chats, rich artifacts, or cross-chat memories. Artifacts, org share links, usage records, and cross-chat memories remain fully intact the whole time; compressed chats stay in the sidebar list with a **compressed** badge and restore losslessly (messages, attachments, and checkpoints included) the moment you open, export, fork, or prompt them. Explicit user deletion still deletes a conversation permanently (compressed copy included). Full details: [`docs/retention.md`](../retention.md).
- **Signed SIEM Webhook (Durable Outbox):** Stream security and admin events (`login`, `legal_accept`, `scim_user_deactivated`, `totp_enabled`, `governance_updated`, etc.) to Splunk, Datadog, Sentinel, or an internal collector over HTTPS, signed with **HMAC-SHA256** (`X-MoreHelm-Signature`). Events wait in a durable per-workspace outbox (up to 500 events) with ordered, rate-limited backoff and live delivery stats so collector outages or hub restarts do not silently drop events.
- **Audit Log & CSV Export:** Switch to **Settings → Workspace → Audit log** to inspect events live or download a full CSV export for compliance audits.

> **Privacy guarantee:** Raw user prompts, passwords, API keys, Agent Browser frames/inputs, and private tokens are **never** written to `audit_events` or SIEM payloads.

---

## 3. OIDC SSO & SCIM 2.0 Provisioning

### Configuring OIDC Single Sign-On
1. Open **Settings → Instance** (or **Settings → Workspace → Single sign-on**).
2. Enter your Identity Provider's **Issuer URL**, **Client ID**, and **Client Secret** (Okta, Microsoft Entra ID, Google Workspace, Authentik, Keycloak, etc.).
3. Register the exact redirect URI in your IdP:
   ```text
   https://morehelm.example.com/api/auth/oidc/callback
   ```
4. Ensure `TRUST_PROXY=1` and `PUBLIC_URL=https://...` are set on the server so session cookies are issued securely behind your reverse proxy.

### Configuring SCIM 2.0 Automated Provisioning & Instant Offboarding
1. Open **Settings → Workspace → SCIM 2.0**.
2. Copy the **SCIM 2.0 Base URL** (`https://morehelm.example.com/api/scim/v2`).
3. Enter a descriptive token label (e.g., `Okta Production` or `Entra ID`), confirm it is you — your password, plus a two-factor code when you have one, or a sign-in from the last 10 minutes for an SSO account — and click **Create bearer token**. A signed-in session on its own is not enough to mint a credential that can provision and deprovision people.

![Settings SCIM 2.0 provisioning panel with Base URL and bearer token creation](images/12-settings-scim.png)

4. Copy the one-time bearer token (`ovk_scim_...`) into your IdP's SCIM provisioning configuration (HTTP Header / OAuth Bearer Token) and click **Dismiss**.
5. **Instant session revocation:** When an employee is deactivated (`active: false`) or removed (`DELETE`) in Okta/Entra/Google, MoreHelm immediately revokes all of their active browser sessions and desktop tokens.

### What Offboarding Does, and What SCIM Can't Do

Removing someone in **Settings → People** and deprovisioning them over SCIM run the same cleanup, scoped to that workspace so their other workspaces aren't touched:

- **Live work stops.** Runs in flight are cancelled, runs still starting up never start, active Agent Browser sessions are closed, and private chats are wiped from memory.
- **Devices are severed.** Machines they registered are disconnected and their stored Open Terminal and local-provider credentials are deleted, so rejoining later means setting the machine up again rather than reconnecting it in one click. Copies of credentials that were already delivered into a machine's own config can't be recalled while it's severed; MoreHelm keeps the delivery record so they can be removed if the machine is ever set up again.
- **Authority they handed out expires with them.** Unused invite links they created stop working, and SCIM tokens they created are revoked — the token's plaintext was shown to its creator once, so a departed admin may still hold a copy. If that admin set up your IdP integration, provisioning pauses until a remaining owner or admin creates a replacement token and updates the IdP. The audit log records how many invites, tokens, devices and runs each removal affected.

Demotion pauses provisioning too, not just removal. A token works only while the person who created it stays an owner or admin of that workspace, so demoting the admin who set up your IdP stops SCIM until a remaining owner or admin creates a replacement token and updates the IdP (restoring their seat restores the token, since demotion does not revoke it). That pause is deliberate: the creator saw the token once, and a token nobody current stands behind could deprovision people or put its creator back into an admin-mapped group.

SCIM also cannot move a login and recovery email it does not own. Renaming an SSO account your IdP provisioned works, and it signs that person out everywhere. Once someone has a hub password or a hub authenticator, though, their email is theirs to change in the hub — the IdP gets a 409 it can show in its provisioning log rather than a silent divergence. Without that line, anyone holding a token could point a member's email at themselves, start an account recovery, and collect the link.

Workspace owners and instance admins are the exception SCIM can't touch. An IdP that tries to deactivate, delete, demote or reactivate one gets a refusal it can surface in its own provisioning log, because a leaked SCIM token shouldn't be able to remove the people who administer the hub. Transfer or remove that seat in Settings first, then let SCIM finish the job.

---

## 4. Two-Factor Authentication (TOTP) & Active Sessions

Every password-authenticated user can protect their account with standard **RFC 6238 TOTP 2FA** (1Password, Google Authenticator, Authy, Apple Passwords) plus single-use recovery codes.

1. Click your **Account** profile row at the bottom-left of the sidebar (or open **Settings → Account**), then select the **Security & sessions** sub-tab.
2. Under **Two-factor authentication (TOTP)**, enter your **Current password** and click **Set up two-factor authentication**.

![Settings Account Security and sessions panel showing Change Password, TOTP 2FA setup key/URI, and active sessions](images/13-account-totp-security.png)

3. Add the Base32 secret key (or `otpauth://totp/...` URI) to your authenticator app, enter the generated 6-digit code, and click **Verify & enable 2FA**.
4. Save the one-time **Recovery codes** in your password manager (they are shown once and stored hashed on the server).
5. Below TOTP, review **Sessions** to see all active logins and click **Revoke** to sign out any browser immediately.

---

**Previous:** [← 03 — Subscriptions, Apps, Org MCPs, Skills & Plugin Bundles](03-mcps-skills-and-plugins.md) · **Next:** [05 — AI Environment & Security Advisor + Troubleshooting →](05-ai-environment-advisor-and-troubleshooting.md)
