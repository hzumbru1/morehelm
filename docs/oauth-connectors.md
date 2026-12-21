# OAuth 2.1 + PKCE Connectors (Org-Managed, Per-User Store)

Overseeker includes a built-in, org-managed OAuth 2.1 + PKCE (`S256`) connector store (schema v50/v51) so workspace admins can register an OAuth application once — such as Microsoft Entra ID for Microsoft 365 or any standard OAuth 2.1 + PKCE provider — and each workspace member can connect under their own individual account.

> **Current scope (store-only foundation):** Overseeker currently manages OAuth app registrations, browser PKCE sign-in, per-user sealed access/refresh token storage, on-demand refresh, automatic invalidation, and disconnect/offboarding cleanup. **Raw bearer tokens are intentionally NOT handed directly to OpenCode or any device/agent process.** Chat tool execution requires a hub-terminated MCP proxy with per-conversation opt-in, SSRF pinning, and write approval cards, which is not yet wired in.

---

## Purpose & trust model

The OAuth store applies the same ownership boundary used across Overseeker:

- **Admins register apps; members own their connections.** Workspace owners and admins manage app definitions (`oauth_connector_apps`) under **Settings → Providers & models → OAuth Connectors**. Each member signs in individually through their browser (`oauth_user_connections`). Registering an app never lets an admin read a member's mailbox, files, or tokens, nor run requests as that member.
- **Per-user AEAD sealing under `INSTANCE_SECRET_KEY`.**
  - App client secrets (`oauth_connector_apps.client_secret_ciphertext`) are encrypted with AES-256-GCM bound to AAD `oauth-app:<org_id>:<app_id>`.
  - Member access and refresh tokens (`oauth_user_connections.access_token_ciphertext`, `refresh_token_ciphertext`) are encrypted per `(org_id, app_id, user_id)` bound to AAD `oauth-conn:<org_id>:<app_id>:<user_id>`.
  - Ciphertexts are cryptographically bound to their org, app, and user identity, require `INSTANCE_SECRET_KEY` (operations fail closed with `503` if unset), and **no API endpoint ever returns plaintext secrets or tokens**.
- **Automatic invalidation on identity or scope edits.** Updating an app's `authorizationUrl`, `tokenUrl`, `clientId`, `mcpUrl`, or `scopes` atomically deletes every existing `oauth_user_connections` row for that app (requiring members to re-consent explicitly) and clears the stored `clientSecret` unless a new secret is explicitly submitted in the same request. This prevents an admin edit from redirecting or widening existing member tokens.
- **Immediate wipe on disconnect, app deletion, or offboarding.**
  - **Self-disconnect:** A member deletes their own connection via **Disconnect** (`DELETE /api/oauth-connectors/apps/:id/connection`), removing their sealed tokens immediately and logging `oauth_connector.disconnect`.
  - **Admin disconnect-only:** Workspace owners and admins can sever a member's connection via `DELETE /api/oauth-connectors/apps/:id/connections/:userId` (audited as `oauth_connector.disconnect` with `targetUserId`). This endpoint is **disconnect-only** — it deletes the row and never reads, decrypts, or refreshes the member's tokens.
  - **Offboarding & app deletion:** Removing or SCIM-deprovisioning a workspace member deletes all of their `oauth_user_connections` rows inside the offboarding transaction. Deleting an OAuth app cascades to delete all user connections and pending flow states for that app.
  - **Provider-side revocation note:** Disconnecting or offboarding wipes tokens stored in Overseeker; revoke the grant in Microsoft Entra ID (or your IdP) as well if immediate upstream token revocation is required.
- **PKCE `S256`, durable single-use state, SSRF & redirect protection.**
  - Every sign-in uses PKCE `S256` (`code_challenge_method=S256`) and stores a SHA-256-hashed, single-use, 10-minute state record in `oauth_pending_states` (schema v51, durable across hub restarts and multiple replicas).
  - `GET /api/oauth-connectors/callback` requires an active session matching the initiating `(org_id, user_id)` and atomically consumes the state row — including on provider error callbacks, without reflecting raw provider error descriptions.
  - `POST /api/oauth-connectors/apps/:id/connect` is rate-limited per user.
  - Outbound token exchanges, refreshes, and optional `mcpUrl` values enforce HTTPS and SSRF checks (`redirect: 'manual'` refuses HTTP 3xx redirects so secrets/tokens cannot be forwarded to an unconfigured origin; embedded credentials, query strings, and fragments are rejected). Local development against plain HTTP/private hosts requires explicitly setting `OVERSEEKER_ALLOW_PRIVATE_OAUTH=1`.
  - Token refreshes deduplicate concurrent in-flight requests per `(org_id, app_id, user_id)`, refresh within 60 seconds of `expires_at`, and proactively refresh tokens without an `expires_in` claim once they are more than 50 minutes old.

---

## Microsoft Entra ID setup

Overseeker does not ship a shared OAuth client; your organization registers its own app in Microsoft Entra ID so tenant policies and consent stay under your control.

1. **Create an Entra ID app registration** (Azure Portal / Microsoft Entra admin center → **App registrations → New registration**):
   - Choose **Single tenant** for an internal company hub (or **Multitenant** only if the hub serves multiple Microsoft tenants).
   - Add a **Web** Redirect URI set to the exact callback URL shown in Overseeker under **Settings → Providers & models → OAuth Connectors**:
     ```text
     https://<your-hub-origin>/api/oauth-connectors/callback
     ```
     Ensure `PUBLIC_URL` is configured on the hub so the generated redirect URI matches your public HTTPS origin.
2. **Configure Delegated permissions (never Application permissions):**
   - Under **API permissions → Add a permission → Microsoft Graph → Delegated permissions**, select only the least-privilege scopes your workspace needs.
   - Start read-mostly, for example: `offline_access`, `openid`, `profile`, `User.Read`, `Mail.Read` (`offline_access` is required for Entra ID to issue refresh tokens). Add `Calendars.Read`, `Files.Read`, or `Sites.Selected` only when required.
   - **Never** grant Graph **Application** permissions to this app — Application permissions bypass per-user delegated access.
   - If your tenant restricts user consent, have a Microsoft 365 tenant admin grant admin consent for the configured delegated scopes.
3. **Create a client secret (recommended for Web registrations):**
   - Under **Certificates & secrets → Client secrets**, create a secret and copy its value once (optional for public PKCE apps; write-only and sealed under `INSTANCE_SECRET_KEY` in Overseeker).
4. **Register the app in Overseeker:**
   - Open **Settings → Providers & models → OAuth Connectors** as a workspace owner or admin.
   - Enter your Entra **Tenant ID** (or `common` for multitenant) and click **Fill Entra ID URLs** to populate:
     - Authorization URL: `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/authorize`
     - Token URL: `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token`
     - Provider: `Microsoft Entra ID` (Overseeker automatically sends `response_mode=query` and PKCE `S256`).
   - Fill in `Slug` (e.g. `microsoft-365`), `Display name`, `Client ID`, optional `Client Secret`, and space-separated `Scopes`, then click **Save OAuth app**.
5. **Member sign-in:**
   - Each workspace member opens **Settings → Providers & models → OAuth Connectors** and clicks **Connect** to complete Microsoft sign-in and individual consent.

---

## API & audit reference

| Method & path | Who | Behavior & audit action |
| --- | --- | --- |
| `GET /api/oauth-connectors` | Any member | Lists enabled org apps (owners/admins also see disabled apps), the hub `callbackUrl`, and only the caller's own connection status (no secrets/tokens). |
| `POST /api/oauth-connectors/apps` | Owner / admin | Registers an OAuth app and seals optional `clientSecret` (`oauth_connector.app.upsert`). |
| `PUT /api/oauth-connectors/apps/:id` | Owner / admin | Updates an app. Any change to URLs, `clientId`, or `scopes` wipes all user connections for that app and clears unreplaced `clientSecret` (`oauth_connector.app.upsert`). |
| `DELETE /api/oauth-connectors/apps/:id` | Owner / admin | Deletes the app and cascades all user connections and pending states (`oauth_connector.app.delete`). |
| `POST /api/oauth-connectors/apps/:id/connect` | Any member | Rate-limited. Creates a durable single-use PKCE `S256` state in `oauth_pending_states` and returns `{ authorizeUrl, redirectUri }`. |
| `GET /api/oauth-connectors/callback` | Initiating member | Session-bound callback; atomically consumes PKCE state, exchanges authorization code, and seals tokens per `(org_id, app_id, user_id)` (`oauth_connector.connect`). |
| `DELETE /api/oauth-connectors/apps/:id/connection` | Connection owner | Deletes the caller's own sealed tokens (`oauth_connector.disconnect`). |
| `DELETE /api/oauth-connectors/apps/:id/connections/:userId` | Owner / admin | **Disconnect-only.** Deletes the named member's connection row in the org without reading tokens (`oauth_connector.disconnect` with `targetUserId`). |

---

## Backup & restore (AAD verification)

- **Exported tables:** `oauth_connector_apps` and `oauth_user_connections` are exported in hub backups (`POST /api/admin/backup`) with all sealed secrets and tokens still encrypted as-is under `INSTANCE_SECRET_KEY`.
- **Transient table excluded:** `oauth_pending_states` is listed in `TRANSIENT_TABLES` and is never exported in backups. Any browser sign-in flow in progress during a restore simply restarts.
- **Pre-flight AAD verification on restore:** Before `POST /api/admin/backup/restore` modifies any live row, `assertBackupSecretsReadable` decrypt-checks every sealed `client_secret_ciphertext` against `oauth-app:<org_id>:<app_id>` and every sealed `access_token_ciphertext` / `refresh_token_ciphertext` against `oauth-conn:<org_id>:<app_id>:<user_id>` using the restoring hub's `INSTANCE_SECRET_KEY`. If the key is missing, differs from the hub that created the backup, or any row's identity no longer matches its AAD, restore fails closed with `400` and leaves the live database unchanged. See [`backup-restore.md`](backup-restore.md) for general backup requirements.

---

## What is required before chat execution

Raw bearer tokens stored in `oauth_user_connections` are deliberately kept off agent devices and out of OpenCode configs so a model with shell/file tools cannot read or exfiltrate user tokens. Enabling OAuth connectors inside live chat requires:

1. **A hub-terminated MCP proxy** that issues short-lived, run-scoped handles bound to `(user, conversation, connector)` while keeping real OAuth access/refresh tokens exclusively on the hub.
2. **Per-conversation opt-in** so chats with local or remote devices attached never inherit every connected account silently.
3. **Approval cards & read/write tool gating** enforcing read-only defaults, explicit user confirmation on writes, untrusted-content labeling, and secret-free per-call audit events.
