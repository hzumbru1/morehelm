# MoreHelm in Chrome (Manifest V3 Extension)

Zero-dependency Chrome extension that connects tabs you explicitly approve to your self-hosted MoreHelm hub.

## Installation (Unpacked)

1. Open `chrome://extensions` in Chrome (or a Chromium-based browser).
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select the `apps/browser-extension` directory from your MoreHelm checkout.
4. Pin **MoreHelm in Chrome** to your toolbar.

## Pairing with Your Hub

1. In MoreHelm, open **Account → Chrome Extension (My Browser)** and click **Generate pairing token**.
2. Copy the one-time `ovk_ext_...` token (stored only as a SHA-256 hash on the hub).
3. Click the **MoreHelm** extension icon in Chrome, paste your **Hub URL** (HTTPS, or `http://localhost` / `http://127.0.0.1` for local development) and pairing token, then click **Connect**.

## Per-Tab Consent & Security Model

- **Explicit per-tab approval:** MoreHelm cannot see or touch any tab unless you open the extension popup on that tab and click **Allow MoreHelm on this tab**.
- **Automatic origin lock:** Navigating an approved tab to a different origin automatically revokes approval for that tab.
- **Zero password access:** Both the hub and the extension content bridge refuse `<input type="password">` and password-autocomplete fields.
- **Plan mode & live chat approval:** Read tools (`chrome_list_approved_tabs`, `chrome_read_tab`, `chrome_screenshot_tab`) work on approved tabs; write actions (`chrome_click`, `chrome_fill`, `chrome_scroll`) are blocked in Plan mode and require explicit **Allow once** approval in the live chat stream.
- **Instant revocation:** Click **Revoke** in the popup or revoke your pairing token in **Account → Chrome Extension** to sever access immediately.
