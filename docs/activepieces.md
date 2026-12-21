# Activepieces (Self-Hosted Connector Hub)

Overseeker includes a **foundation integration** for **Activepieces** (MIT license, $0 self-hosted) as an optional connector hub exposing 700+ apps — including **Microsoft Outlook, Teams, SharePoint, OneDrive, Excel 365, and Word Documents** — via MCP.

> **Current scope (foundation):** Overseeker currently stores your per-user Activepieces MCP endpoint URL and sealed Bearer token, runs JSON-RPC `tools/list` probes, and saves a read/write-classified snapshot of discovered tools. It does **not** yet execute Activepieces tools inside chat/agent turns or enforce runtime per-tool confirmation prompts.

## Start Activepieces alongside Overseeker

1. Add generated secrets to your `.env` (never commit `.env`):
   ```sh
   AP_ENCRYPTION_KEY=$(openssl rand -hex 16)
   AP_JWT_SECRET=$(openssl rand -hex 32)
   ```
2. Start the optional Compose profile (bound to `127.0.0.1:8080` by default):
   ```sh
   docker compose --profile activepieces up -d
   ```
3. Complete Activepieces' own initial setup at `http://127.0.0.1:8080`. Activepieces maintains a **separate platform admin and user accounts** from Overseeker — there is no automatic SSO or SCIM sync between the two.
4. In Overseeker, open **Settings → Providers & models → Activepieces (Self-Hosted Connector Hub)**:
   - **Workspace admins:** Enable Activepieces and set your workspace's Activepieces base URL (e.g., `http://127.0.0.1:8080`).
   - **Each user:** Paste your own Activepieces MCP endpoint URL and optional Bearer token (write-only, sealed under `INSTANCE_SECRET_KEY`), then click **Test & discover tools**.

## Microsoft 365 & edition caveats

- **Entra ID app registration required:** Activepieces includes pieces for Outlook, Teams, SharePoint, OneDrive, Excel 365, and local `.docx` Word Documents. Microsoft still requires your own **Entra ID (Azure) app registration** (`client_id` + `client_secret`) and redirect URI setup for OAuth on Outlook, Teams, SharePoint, OneDrive, and Excel 365.
- **Edition differences:** The self-hosted Compose profile uses the open-source Community edition (MIT). Some pieces, multi-workspace features, SSO/SCIM, or enterprise governance controls may require a paid/Enterprise Activepieces edition.

## Security model & offboarding

- **Per-user ownership (inside Overseeker):** Admins configure only the workspace base URL. Every user's MCP endpoint URL and sealed Bearer token are strictly owner-only (`user_activepieces_connections`).
- **Offboarding caveat:** Removing a member from Overseeker deletes their saved `user_activepieces_connections` row (endpoint URL, token, and cached tool snapshot) inside Overseeker. It does **not** delete their Activepieces user account, revoke OAuth grants stored inside Activepieces, or disable/delete their Activepieces flows — offboard them in Activepieces separately.
- **Zero credential leakage:** Tokens are AEAD-sealed with `INSTANCE_SECRET_KEY` (bound to org/user AAD), never returned by any API endpoint, never written to audit events, and probes refuse redirects so tokens cannot be forwarded to an unentered origin.
- **Fail-closed read/write labels (heuristic):** Every discovered tool is classified as **Read only** or **Write / action** based on its name and description; anything ambiguous or mutating is labelled **Write / action**. Treat these labels as discovery metadata until runtime tool enforcement is wired in.
