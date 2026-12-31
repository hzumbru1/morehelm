# Design: Outbound Reverse-Tunnel Nodes (#147)

## 1. Intent & Why

Today, a paired MoreHelm workstation runs `open-terminal` listening on a Tailscale IPv4 address (port `18080`) and relies on the hub connecting *inbound* to it. That setup requires installing and keeping Tailscale signed in on every paired computer, configuring inbound Windows Firewall rules (admin UAC prompt), and surviving logon/wake bind-IP races.

With **Outbound Reverse-Tunnel Nodes**, a paired Windows, macOS, or Linux computer keeps `open-terminal` bound strictly to **`127.0.0.1:18080`** and runs a lightweight outbound connector that dials `wss://<hub-url>/api/nodes/tunnel` *out* to the hub. Because the connection is outbound TLS/WebSocket, it works over **Cloudflare Tunnel**, **Tailscale**, **Tailscale Funnel**, **home LAN**, or **any HTTPS reverse proxy**, with zero inbound ports and zero client firewall rules — while keeping existing direct/Tailscale `open-terminal` devices working side by side.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Zero inbound network requirements on paired PCs:** `open-terminal` binds strictly to `127.0.0.1:<port>`. No Windows Firewall rule, no inbound TCP port, no client VPN required.
- **Transport-agnostic:** Works over any hub URL (Cloudflare Named Tunnel, Cloudflare Quick Tunnel, Tailscale, Tailscale Funnel, LAN, reverse proxy).
- **Full Open Terminal parity through existing hub seams:** Health probes, files, git, execute, ACP agents (OpenCode/Claude/Codex/Gemini), interactive PTY terminals, Computer Use screenshots/actions, and Live Desktop streaming work seamlessly through the tunnel.
- **Cloudflare Access compatibility (zero public bypasses — 1A):** Supports optional Cloudflare Access service-token headers (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) stored in an ACL-protected local file (`~/.morehelm/etc/tunnel.env`). `node-tunnel.mjs` attaches those headers on `wss://<hub>/api/nodes/tunnel` AND runs a loopback-only callback forwarder (`http://127.0.0.1:<ephemeral-port>`) that injects the same service-token headers when agents on the workstation call back to the hub (Computer Use, Agent Browser, Web Search, CAD, Browser Bridge, Connectors, Shared Workspace Models). Installers (`install.ps1` / `install.sh`) also accept optional `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` env vars for asset fetches and `/api/pair/claim`. Zero Cloudflare Access path bypasses are needed anywhere on the hub.
- **In-place migration for existing Direct/Tailscale devices (2A):** Owners can switch an existing Direct/Tailscale device to Tunnel in place (`POST /api/devices/:id/enable-tunnel`) while keeping the same `deviceId`, preserving all existing conversations, projects, scheduled tasks, delivered MCP servers, and sharing grants.
- **Defense-in-depth security & immediate revocation:** Per-device 256-bit tunnel token stored only as SHA-256 hash on the hub; `open-terminal.key` stays strictly local to the workstation; disconnect, delete, token rotation, member offboarding (manual + SCIM), and backup restore tear down active tunnels immediately.
- **Backward compatibility:** Existing direct/Tailscale `open-terminal` devices continue to work unchanged, and `POST /api/devices` / `PATCH /api/devices/:id` reject arbitrary client-supplied `tunnel://` URLs.

### Non-Goals
- Replacing `open-terminal` itself or moving desktop screen capture to Rust (tracked separately in #149).
- Generic TCP/SSH port forwarding — the node connector only forwards relative paths to local `127.0.0.1:<port>`.
- Proxying arbitrary nested HTML/WebSocket pages for the legacy Open Terminal Browser Pane (`routes/browser.ts` `viewUrl`). *Builder call:* for tunneled devices, `POST /api/devices/:id/browser/sessions` returns a clear `400` directing users to the hub's built-in Agent Browser rather than building a second nested HTTP/WS reverse proxy inside the tunnel.

### Anti-Goals
- Exposing `tunnelToken` or Cloudflare Access secrets in URL query strings, CLI `argv`, Scheduled Task XML, process lists, logs, or API responses after initial pairing/rotation.
- Allowing a compromised node to reach any host other than its own `127.0.0.1:<port>`, or impersonate another device/org.
- Unbounded memory usage when a node or browser consumer stalls (must enforce per-tunnel concurrent request caps, response byte caps, and stream backpressure high-water marks).

## 3. Approaches Considered

### Approach A (Selected): Zero-Dependency Node 24 Connector Co-Supervised by Existing OS Services
- `open-terminal` binds only to `127.0.0.1:18080`.
- A standalone ESM script (`scripts/install/node-tunnel.mjs`, using Node 24's built-in `WebSocket` and `fetch`, zero npm dependencies) is co-supervised alongside `open-terminal` inside the existing per-user OS service (`windows-task.ps1`, `launchd`, `systemd --user`). Because PR #153 already added Desktop startup auto-start for installed OS services and the existing tray Start/Stop manages that service, Desktop users get auto-start and tray control automatically with **zero Desktop Rust rebuild required** for #147 (FirstRunWizard native tunnel onboarding stays optional / deferred to #149).
- **Pros:** Works on Windows, macOS, Linux, and headless servers without needing the Desktop GUI open; uses the Node 24 binary the installer already provisions for OpenCode; ships fast without rebuilding/signing all 3 desktop installers for protocol fixes; #149 (Native Rust Desktop Node) can later speak the exact same `/api/nodes/tunnel` protocol.
- **Trade-off:** Relies on Node 24 being present on the node (already standard for OpenCode nodes).

### Approach B (Rejected for v1): Rust Tunnel Client Inside MoreHelm Desktop Only
- Embeds `tokio-tungstenite` directly in `apps/desktop/src-tauri`.
- **Why rejected for v1:** Only stays online while the MoreHelm Desktop GUI app is open, excludes headless/CLI nodes, and couples every protocol fix to full signed Tauri desktop releases. Remains a clean future upgrade path under #149.

## 4. Architecture & Protocol Design

### 4.1 Device Storage & Config (`devices.config_json` — No Schema Migration Required)
`devices.config_json` remains the single source of truth for `open-terminal` device config:
- **Direct device (unchanged):** `{ "baseUrl": "http://100.64.0.1:18080", "tokenCiphertext": "<aes-256-gcm>" }`
- **Tunneled device:**
  ```json
  {
    "transport": "tunnel",
    "baseUrl": "tunnel://<deviceId>",
    "tunnelSecretHash": "<lowercase 64-char sha256 hex>"
  }
  ```
- `normaliseOpenTerminalBaseUrl()` intentionally stays strictly `http(s)://`-only so `POST /api/devices` and `PATCH /api/devices/:id` reject client-supplied `tunnel://` URLs with `400`; `tunnel://<deviceId>` URIs are created exclusively by `/api/pair/claim` (`transport: 'tunnel'`) and `/api/devices/:id/enable-tunnel`, and validated via `TUNNEL_BASE_URL_RE` (`^tunnel://[A-Za-z0-9_-]{8,64}$`).
- `OpenTerminalConfig` gains optional `transport?: 'direct' | 'tunnel'` and `deviceId?: string`.
- `inspectOpenTerminalConfig()` sets `hasToken: true` when `tunnelSecretHash` is present (`token` remains `''` because the node injects its own local `open-terminal.key` on `127.0.0.1` — the workstation's Open Terminal key never leaves the PC).
- `validateOpenTerminalBaseUrl()` is never called for `tunnel://` configs because no outbound hub DNS or socket dial occurs. Direct `http(s)://` URLs retain full SSRF validation and DNS pinning unchanged.

### 4.2 Hub Endpoint (`GET /api/nodes/tunnel` — `apps/server/src/routes/node-tunnel.ts`)
- Registered as a Fastify WebSocket route and added to `apps/server/test/route-manifest.test.ts`.
- **Rate limit:** `enforceRateLimit(request, reply, 'node.tunnel')` per IP before DB lookup (`rate-limit-coverage.test.ts`).
- **Backup-restore gate:** Rejects with `503` while `isRestoringBackup()` is true.
- **Authentication (headers only — never query parameters):**
  - `X-MoreHelm-Device-Id: <deviceId>`
  - `Authorization: Bearer <tunnelToken>`
  - Looks up `devices` row by `id`; requires `kind === 'open-terminal'`, `status !== 'disconnected'`, `transport === 'tunnel'`, and constant-time SHA-256 digest match (`crypto.timingSafeEqual`).
  - Re-verifies owner membership in `memberships` (and `hasAcceptedCurrentTerms` when `enforceLegalAcceptance` is enabled) so offboarded or unaccepted users' nodes cannot reconnect.
- **Connection lifecycle & state machine:**
  - `createNodeTunnelManager()` (`apps/server/src/device/node-tunnel-manager.ts`, registered in `KNOWN_APP_STATEFUL_FACTORIES` in `apps/server/test/lifecycle-hooks.test.ts`) tracks each device with a monotonically increasing `generation` token.
  - A reconnect for the same `deviceId` atomically replaces the old connection and closes the prior socket (`4001 replaced`); stale `close` events check `entry.generation === connGeneration` before deleting the map entry.
  - **Lifecycle hooks wired in `apps/server/src/app.ts` & `routes/devices.ts`:**
    - Server `onClose` → `nodeTunnels.disposeAll('server shutdown')`
    - Backup `beforeRestore` (both drain passes) → `nodeTunnels.disposeAll('backup restore')`
    - `memberOffboarding` (manual removal + SCIM) → `nodeTunnels.disconnectUser(orgId, userId, 'member offboarded')`
    - Device disconnect, delete, or tunnel token rotation → `nodeTunnels.disconnectDevice(deviceId, reason)`
- **Heartbeat:** Hub sends protocol `ping` every 25s (and native WS ping); closes unresponsive sockets after 60s without `pong`/traffic.

### 4.3 Multiplexed Tunnel Protocol (`apps/server/src/device/node-tunnel-protocol.ts`)
JSON text frames over the single authenticated WebSocket (protocol version `1`), capped at `maxPayload = 2 MiB` per WebSocket frame. Both directions chunk payloads to `<= 256 KiB` raw (`~341 KiB` base64) so `.mcpb` uploads, 4K Live Desktop JPEG frames, and large ACP tool outputs never trigger WebSocket `1009 (Message Too Big)` tunnel teardown:

- **Control:**
  - Node → Hub (first frame): `{ "type": "hello", "version": 1, "platform": "win32", "hostname": "...", "callbackProxyPort"?: 54321 }` (`callbackProxyPort` is advertised only when `CF_ACCESS_CLIENT_ID` + `CF_ACCESS_CLIENT_SECRET` are configured and the node's loopback callback forwarder is listening on `127.0.0.1:<port>`).
  - Bidirectional: `{ "type": "ping", "ts": 123 }` / `{ "type": "pong", "ts": 123 }`
- **HTTP Requests (max 64 concurrent in-flight per tunnel, chunked both ways):**
  - Hub → Node:
    - `{ "type": "http_req_head", "id": "<uuid>", "method": "GET|POST|PUT|DELETE", "path": "/...", "headers": { ... }, "hasBody": boolean }`
    - `{ "type": "http_req_chunk", "id": "<uuid>", "dataBase64": "..." }` (0..N chunks, `<= 256 KiB` decoded each)
    - `{ "type": "http_req_end", "id": "<uuid>" }` (only when `hasBody: true`)
    - `{ "type": "http_cancel", "id": "<uuid>" }` (on abort or response-size limit exceeded)
  - Node → Hub:
    - `{ "type": "http_res_head", "id": "<uuid>", "status": 200, "headers": { "content-type": "..." } }`
    - `{ "type": "http_res_chunk", "id": "<uuid>", "dataBase64": "..." }` (0..N chunks, `<= 256 KiB` decoded each)
    - `{ "type": "http_res_end", "id": "<uuid>" }`
    - `{ "type": "http_res_err", "id": "<uuid>", "code": "ECONNREFUSED" | "TIMEOUT" | "BAD_PATH" | "UPSTREAM", "message": "..." }`
  - Hub enforces `maxResponseBytes` on `http_res_head` / cumulative chunks (sending `http_cancel` and mapping to `OpenTerminalRequestError('too_large', ...)` matching `ssrfSafeFetch` semantics) and enforces request timeouts / `AbortSignal`.
  - Node strictly rejects any `path` that does not start with `/`, contains `\r`, `\n`, `\0`, `//`, or resolves outside `http://127.0.0.1:<port>`, and never follows redirects (`redirect: 'manual'`).
- **WebSocket Streams (max 32 concurrent per tunnel — ACP agents, PTY terminal, Live Desktop):**
  - Hub → Node: `{ "type": "ws_open", "id": "<uuid>", "path": "/...", "headers"?: { ... } }`
  - Node → Hub: `{ "type": "ws_opened", "id": "<uuid>" }` or `{ "type": "ws_open_err", "id": "<uuid>", "status"?: 401, "message": "..." }`
  - Bidirectional: `{ "type": "ws_data", "id": "<uuid>", "binary": boolean, "data": "<utf8 or base64>", "fin": boolean }` — messages exceeding `256 KiB` raw are split into sequential fragments (`fin: false` until the final fragment with `fin: true`), reassembled per stream with a hard 16 MiB message cap so one oversized stream message closes only that stream rather than the whole tunnel.
  - Bidirectional: `{ "type": "ws_close", "id": "<uuid>", "code": 1000, "reason": "" }`
  - **Open Terminal first-frame WS auth handling:** All three Open Terminal WebSockets (`/api/terminals/:id`, `/desktop/stream`, and `/agents/sessions/:sid/connect`) require the first client text frame to be `{"type":"auth","token":"<open-terminal-key>"}` (with optional fields such as `cursor` on agent sessions). When `ws_open.path` matches `/api/terminals/`, `/desktop/stream`, or `/agents/sessions/` and the hub sends a JSON text frame with `type === 'auth'` and `token === ''`, the node connector substitutes its local `open-terminal.key` (preserving all other fields such as `cursor`) before sending to `127.0.0.1:<port>`, keeping `open-terminal.key` strictly local to the workstation.
  - **Backpressure:** Each multiplexed WS stream caps buffered outbound frames (64 frames / 4 MiB) and terminates stalled streams cleanly rather than growing hub or node memory.

### 4.4 Transparent Hub Adapter & Agent Callback Integration (`apps/server/src/device/open-terminal.ts` & `apps/server/src/routes/chat.ts`)
Only the two existing device transport choke points branch on `config.transport === 'tunnel'`:
- `request(config, pathname, options)` → calls `nodeTunnels.fetch(config.deviceId, pathname, options)` (throws `OpenTerminalRequestError(..., unreachable: true)` when the tunnel is offline, so existing health probes, `?fresh=1`, offline badges, and 1-click error recovery work unchanged).
- `openPinnedWebSocket(config, wsUrl, options)` → calls `nodeTunnels.openWebSocket(config.deviceId, pathAndQuery, options)`, returning a virtual `WebSocket`-compatible handle (`EventEmitter` with `send`, `close`, `terminate`, `readyState`, `bufferedAmount`).
- **Cloudflare Access callback base URL rewrite (`routes/chat.ts`):** When starting a remote agent run on a tunneled device whose live `hello` advertised a `callbackProxyPort` (valid loopback port `1024..65535`), `routes/chat.ts` (including `attachSharedModelForRun` for chat, ephemeral, commit-message, and artifact-collab runs) uses `http://127.0.0.1:<callbackProxyPort>` as the callback origin for run-scoped hub endpoints (`/api/computer-use/mcp`, `/api/agent-browser/mcp`, `/api/web-search/mcp`, `/api/cad/mcp`, `/api/browser-bridge/mcp`, `/api/connectors/mcp`, `/api/shared-models/<slug>/v1/(models|chat/completions|responses)`). The local forwarder in `node-tunnel.mjs` strictly allows ONLY those paths (rejecting any other path with `403`, never following redirects, bound strictly to `127.0.0.1`) and forwards them over HTTPS to the configured `MOREHELM_HUB_URL` with `CF-Access-Client-Id` and `CF-Access-Client-Secret` attached. When no Cloudflare Access service token is configured, `callbackProxyPort` is omitted and agents call `PUBLIC_URL` directly as before.

### 4.5 Pairing, In-Place Migration, Token Rotation & Node Client (`scripts/install/node-tunnel.mjs`)
- **Pairing (`POST /api/pair/claim`):**
  - Accepts optional `transport: 'tunnel' | 'direct'` (default `'direct'` so existing installers stay 100% compatible).
  - For `transport: 'tunnel'`: requires no `baseUrl` or Open Terminal key from the client; generates a 32-byte random `tunnelToken`, saves `baseUrl: "tunnel://" + deviceId` + `tunnelSecretHash`, and returns `{ ok: true, deviceId, tunnelToken }`.
- **In-place migration (`POST /api/devices/:id/enable-tunnel`):**
  - Owner-only, session + CSRF + rate-limited (`device.tunnel.migrate`).
  - Converts an existing `open-terminal` Direct device row in place to `transport: 'tunnel'`, `baseUrl: "tunnel://" + deviceId`, with a freshly generated 256-bit `tunnelToken` (stored only as `tunnelSecretHash`), clears legacy direct `tokenCiphertext`, disconnects any existing tunnel/warm ACP pool entries for that device, writes `device.tunnel.enable` audit event, and returns `{ ok: true, deviceId, tunnelToken }` once so the user (or installer re-run) can drop the token onto the PC without losing conversations, projects, scheduled tasks, MCP deliveries, or sharing grants.
  - `POST /api/devices` and `PATCH /api/devices/:id` explicitly reject any client-supplied `tunnel://` URL (`400`) and disallow editing `baseUrl`/`token` on tunneled devices directly (owners use `rotate-tunnel-token` or `enable-tunnel`).
- **Token rotation (`POST /api/devices/:id/rotate-tunnel-token`):**
  - Owner-only, rate-limited, requires active session + CSRF, replaces `tunnelSecretHash`, disconnects any live tunnel immediately, audits `device.tunnel.rotate`, and returns `{ ok: true, tunnelToken }` once.
- **Node client (`scripts/install/node-tunnel.mjs`, pure ESM, zero deps, Node 24+):**
  - Reads `MOREHELM_HUB_URL`, `MOREHELM_DEVICE_ID`, `MOREHELM_TUNNEL_KEY_FILE`, `MOREHELM_OPEN_TERMINAL_PORT` (default `18080`), `MOREHELM_OPEN_TERMINAL_KEY_FILE`, and optional `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` (loaded from ACL-protected `~/.morehelm/etc/tunnel.env`).
  - When `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set, starts a local `127.0.0.1:0` HTTP forwarder (allowlisted strictly to `/api/computer-use/mcp`, `/api/agent-browser/mcp`, `/api/web-search/mcp`, `/api/cad/mcp`, `/api/browser-bridge/mcp`, `/api/connectors/mcp`, and `/api/shared-models/<slug>/v1/(models|chat/completions|responses)`), advertises its ephemeral port in `hello.callbackProxyPort`, and forwards with `CF-Access-*` headers to `MOREHELM_HUB_URL` (`redirect: 'manual'`, streaming request/response bodies including SSE for shared models).
  - Refuses plain `ws://` to non-loopback non-tailnet hosts unless explicitly allowed (`MOREHELM_ALLOW_INSECURE_TUNNEL_WS=1` for local dev tests only).
  - Reconnects with jittered exponential backoff (`1s -> 2s -> 5s -> 10s -> 30s`); uses distinct close codes / HTTP status handling for reversible blocks vs. permanent revocation:
    - **`4004` (temporarily paused — device disconnected in UI or owner must accept updated terms):** backs off slowly (30s–60s) so clicking **Reconnect** or accepting terms in the web UI brings the workstation back online remotely without touching the PC.
    - **`4003` (permanently revoked — device deleted, token rotated, or owner offboarded while connected):** exits cleanly with code `0` without hammering the hub.
    - **Persistent HTTP `401` on WS upgrade (device deleted or token rotated while the workstation was offline/asleep):** backs off slowly and exits cleanly with code `0` after 5 consecutive `401` rejections (distinct from `403` / `5xx` Cloudflare Access or proxy errors, which keep retrying on slow backoff).
    - On macOS, update `scripts/install/launchd.plist.template` (and its install asset manifest) from `<key>KeepAlive</key><true/>` to `<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>` so exit `0` on `4003` actually stays stopped instead of respawning forever.
  - Started and supervised alongside `open-terminal` by `windows-task.ps1` (Windows) and `install.sh` (`launchd` on macOS, `systemd --user` on Linux) whenever `~/.morehelm/tunnel.key` + `~/.morehelm/etc/tunnel.env` exist.
- **Installers (`install.ps1`, `install.sh`) & Devices UI:**
  - Add `-Transport auto|tunnel|direct` / `--transport auto|tunnel|direct` (`auto` selects `tunnel` when pairing against an `https://` non-Tailscale hub URL or when Tailscale is absent, and `direct` otherwise), plus optional `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` support for `/install.*` fetches and `/api/pair/claim`, and `-DeviceId` + `-TunnelToken` flags for one-command in-place migration of an existing PC.
  - In `tunnel` mode: `open-terminal` binds strictly to `127.0.0.1:18080`, no Windows Firewall rule or UAC prompt is requested, and the pairing wizard offers a **Tunnel (no VPN/firewall)** default when the hub has a public HTTPS URL alongside a **Direct (Tailscale/LAN)** option.
  - Devices list renders a `<Tag>` (`Tunnel` vs `Direct`) and live tunnel connectivity status, plus **Switch to Tunnel** (on Direct devices) and **Rotate tunnel key** (on Tunnel devices) actions for device owners.

## 5. Module Size & Rollout Plan (3 Focused PRs)

Every new file stays well under the 600-line module budget (`tests/file-size-budget.test.ts`):
1. **PR 1 — Hub Tunnel Core:** `node-tunnel-protocol.ts` (~200 lines), `node-tunnel-manager.ts` (~460 lines), `routes/node-tunnel.ts` (~240 lines), minimal hooks in `open-terminal.ts` / `routes/devices.ts` (`pair/claim`, `enable-tunnel`, `rotate-tunnel-token`, reject manual `tunnel://`) / `routes/chat.ts` (callback proxy origin rewrite) / `routes/browser.ts` / `app.ts`, full Vitest unit & integration suite, and CI contract guard updates (`lifecycle-hooks`, `route-manifest`, `rate-limit-coverage`).
2. **PR 2 — Zero-Dep Node 24 Connector:** `scripts/install/node-tunnel.mjs` (~440 lines, including chunked HTTP/WS framing and the allowlisted `127.0.0.1` Cloudflare Access callback forwarder) + real end-to-end integration test driving a live Hub + live `node-tunnel.mjs` + mock local Open Terminal (HTTP, chunked request/response uploads & downloads, response-size cap cancellation, ACP WS, PTY WS auth injection, 4K fragmented Live Desktop WS, Cloudflare Access service-token headers & callback forwarder allowlist, `4004` pause/reconnect vs `4003` revocation).
3. **PR 3 — Installers, Service Supervision & Devices UI:** `install.ps1`, `windows-task.ps1`, `install.sh`, `launchd.plist.template` (`SuccessfulExit: false`), `Devices` UI (`Tunnel` tag, pairing wizard transport selector, **Switch to Tunnel** modal with 1-line migration command, **Rotate tunnel key**, Cloudflare Access Service Token setup guide), interactive UI layout/E2E verification, and `docs/ROADMAP.md` update.

## 6. Decisions Left to the Builder
- Exact internal log wording, timer jitter formula (`±20%`), and rate-limit bucket numbers (recommended: `30/min` per IP for `node.tunnel`, `5/5min` per user for `rotate-tunnel-token`).
- Exact helper extraction structure inside `scripts/install/windows-task.ps1` and `install.sh` to keep ASCII/bash cleanliness intact.
- Exact UI copy inside the pairing wizard and Devices card following `docs/DESIGN.md` primitives (`<Tag>`, `<Banner>`, `<Field>`).
