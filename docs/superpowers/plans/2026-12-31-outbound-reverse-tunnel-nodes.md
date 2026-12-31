# Outbound Reverse-Tunnel Nodes (#147) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable paired Windows, macOS, and Linux computers to connect outbound to the MoreHelm hub over an authenticated multiplexed WebSocket (`wss://<hub>/api/nodes/tunnel`) with zero inbound ports, zero Windows Firewall rules, zero client Tailscale, full Cloudflare Access Service Token compatibility (including agent → hub callbacks), and in-place Direct → Tunnel migration.

**Architecture:** The hub adds a chunked JSON-framed multiplexed tunnel protocol (`node-tunnel-protocol.ts`), a stateful connection manager (`node-tunnel-manager.ts`), and a header-authenticated WebSocket route (`routes/node-tunnel.ts`), wired underneath the two existing choke points in `apps/server/src/device/open-terminal.ts` (`request` and `openPinnedWebSocket`) plus a callback-origin helper in `routes/chat.ts`. On the workstation, a zero-dependency Node 24 ESM connector (`scripts/install/node-tunnel.mjs`) connects outbound, forwards HTTP/WS streams strictly to `127.0.0.1:<port>` using the local `open-terminal.key`, and optionally runs an allowlisted `127.0.0.1` forwarder that attaches `CF-Access-Client-Id` / `CF-Access-Client-Secret` for agent callbacks.

**Tech Stack:** TypeScript (Fastify + `@fastify/websocket` + `ws` + Vitest), Node 24 built-in `WebSocket`/`fetch`/`node:http` (zero external deps in `node-tunnel.mjs`), PowerShell 5.1 / Bash / launchd / systemd, React + `apps/web/src/ui/` primitives.

**Spec:** [`docs/superpowers/specs/2026-12-31-outbound-reverse-tunnel-nodes-design.md`](../specs/2026-12-31-outbound-reverse-tunnel-nodes-design.md)

## Global Constraints

- **Node 24+ / Zero extra dependencies:** `scripts/install/node-tunnel.mjs` uses only Node 24 built-ins (`WebSocket`, `fetch`, `node:http`, `node:fs`, `node:path`, `node:url`, `node:crypto`). No new npm or Cargo dependencies.
- **Module size budget:** Every new file under `apps/server/src/`, `apps/web/src/`, and `packages/shared/src/` MUST stay `<= 600` lines (`tests/file-size-budget.test.ts`). Legacy monoliths must not exceed their ratchet ceilings.
- **CI architectural contract guards:**
  - `apps/server/test/lifecycle-hooks.test.ts`: Register `createNodeTunnelManager` in `KNOWN_APP_STATEFUL_FACTORIES` and wire teardown in `onClose`, both `beforeRestore` passes, and `memberOffboarding`.
  - `apps/server/test/route-manifest.test.ts` + `apps/server/test/registers/route-manifest.ts` + `apps/server/src/routes/legal.ts`: Register `/api/nodes/tunnel`, `/api/devices/:id/enable-tunnel`, and `/api/devices/:id/rotate-tunnel-token`.
  - `apps/server/test/rate-limit-coverage.test.ts`: Rate-limit `/api/nodes/tunnel`, `enable-tunnel`, and `rotate-tunnel-token`.
- **Public repo hygiene & identity:** Never include personal names, emails, hostnames, Tailscale IPs, or local home paths anywhere (use `alice`, `example.com`, `100.64.0.1`). Commit only as `hzumbru1 <25257968+hzumbru1@users.noreply.github.com>` with zero AI attribution.
- **Secret hygiene:** Never pass `tunnelToken` or `CF_ACCESS_*` in URL query strings, CLI `argv`, Scheduled Task XML, or `audit_events`. Store only `sha256(tunnelToken)` (`tunnelSecretHash`) on the hub; `open-terminal.key` never leaves the workstation.
- **Windows PowerShell 5.1:** `scripts/install/install.ps1` and `scripts/install/windows-task.ps1` MUST remain strictly ASCII-only.
- **Delivery:** 3 focused PRs (PR 1: Tasks 1–5; PR 2: Tasks 6–7; PR 3: Tasks 8–9). Ask before merging or releasing.

## Review Focus

1. **Stale-socket reconnect race:** An older socket's `close` event fires after a fresh reconnect has already registered for the same `deviceId` — generation check must ensure the newer live tunnel is NOT evicted (pinned in Task 2).
2. **Oversized payloads (`> 2 MiB` raw) without `1009` tunnel teardown:** Chunked HTTP request bodies (`<= 256 KiB`), chunked HTTP responses with mid-stream `maxResponseBytes` cancellation (`http_cancel`), and fragmented `ws_data` (`fin: false/true`, 16 MiB stream cap) keep one oversized payload from dropping the whole tunnel (pinned in Tasks 1, 2, and 6).
3. **SSRF / path traversal / callback-proxy escape:** Node connector rejects any `http_req_head` / `ws_open` path not starting with `/` or containing `//`, `..`, `\r`, `\n`, `\0`, disables redirects (`redirect: 'manual'`), and loopback CF Access callback forwarder rejects any path outside the 7 allowlisted `/api/...` prefixes with `403` (pinned in Tasks 1 and 6).
4. **Manual `tunnel://` URL spoofing on device CRUD:** `POST /api/devices` and `PATCH /api/devices/:id` reject client-supplied `tunnel://` URLs with `400` and disallow mutating `baseUrl`/`token` on tunneled rows directly (pinned in Task 4).
5. **Reversible pause (`4004`) vs. permanent revocation (`4003`):** Disconnecting a device or requiring new legal terms closes with `4004` so `node-tunnel.mjs` backs off slowly and reconnects automatically when re-enabled; deleting/rotating/offboarding closes with `4003` so the node exits `0` cleanly and stays stopped on Windows, Linux, and macOS (`KeepAlive: { SuccessfulExit: false }`) (pinned in Tasks 3, 6, and 8).

---

## PR 1 — Hub Tunnel Core (`feat/outbound-tunnel-hub-core`)

### Task 1: Multiplexed Tunnel Protocol & Validators

**Files:**
- Create: `apps/server/src/device/node-tunnel-protocol.ts` (~200 lines)
- Test: `apps/server/test/node-tunnel-protocol.test.ts`

**Interfaces:**
- Produces:
  - Constants: `NODE_TUNNEL_PROTOCOL_VERSION = 1`, `NODE_TUNNEL_MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024`, `NODE_TUNNEL_CHUNK_RAW_BYTES = 256 * 1024`, `NODE_TUNNEL_MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024`, `NODE_TUNNEL_MAX_INFLIGHT_HTTP = 64`, `NODE_TUNNEL_MAX_OPEN_WS = 32`, `NODE_TUNNEL_CLOSE_REPLACED = 4001`, `NODE_TUNNEL_CLOSE_REVOKED = 4003`, `NODE_TUNNEL_CLOSE_PAUSED = 4004`, `NODE_TUNNEL_CALLBACK_PATH_PREFIXES`.
  - Discriminated unions: `HubToNodeFrame`, `NodeToHubFrame`.
  - Validators & helpers:
    - `parseNodeToHubFrame(raw: string): NodeToHubFrame | null`
    - `parseHubToNodeFrame(raw: string): HubToNodeFrame | null`
    - `isSafeRelativeTunnelPath(path: string): boolean`
    - `isAllowedCallbackProxyPath(pathname: string): boolean`
    - `chunkBuffer(buf: Buffer, chunkSize?: number): Buffer[]`
    - `hashTunnelSecret(token: string): string`
    - `verifyTunnelSecret(token: string, expectedHashHex: string): boolean`
    - `generateTunnelSecret(): { token: string; hash: string }`

- [ ] **Step 1: Write failing tests in `apps/server/test/node-tunnel-protocol.test.ts`**
  Cover:
  - Valid/invalid frame parsing for every `NodeToHubFrame` (`hello` with/without valid `callbackProxyPort` in `1024..65535`, `ping`/`pong`, `http_res_head`, `http_res_chunk`, `http_res_end`, `http_res_err`, `ws_opened`, `ws_open_err`, `ws_data` with `fin`, `ws_close`) and `HubToNodeFrame` (`http_req_head`, `http_req_chunk`, `http_req_end`, `http_cancel`, `ws_open`, `ws_data`, `ws_close`, `ping`/`pong`).
  - `isSafeRelativeTunnelPath`: accepts `/agents`, `/files/read?path=%2Ftmp%2Fa`; rejects `http://evil.com`, `//evil.com/x`, `/../etc/passwd`, `/a\r\nb`, `/a\0b`, empty string.
  - `isAllowedCallbackProxyPath`: accepts all 7 allowlisted prefixes (`/api/computer-use/mcp`, `/api/agent-browser/mcp`, `/api/web-search/mcp`, `/api/cad/mcp`, `/api/browser-bridge/mcp`, `/api/connectors/mcp`, `/api/shared-models/proxy/my-slug/v1/chat/completions`); rejects `/api/admin/remote-access`, `/api/auth/login`, `/api/devices`, `/api/connectors/mcp/../admin`.
  - `chunkBuffer` splits a 600 KiB buffer into 3 chunks (`<= 256 KiB` each) and reassembles identically.
  - `generateTunnelSecret` + `verifyTunnelSecret` returns `true` on match and `false` on wrong token or malformed hex (constant-time `timingSafeEqual`).

- [ ] **Step 2: Run test to verify it fails**
  Run: `cd apps/server && npx vitest run --configLoader native test/node-tunnel-protocol.test.ts`
  Expected: FAIL (`Cannot find module '../src/device/node-tunnel-protocol.js'`).

- [ ] **Step 3: Implement `apps/server/src/device/node-tunnel-protocol.ts`**
  Keep strictly `<= 220` lines, pure functions + `node:crypto` only.

- [ ] **Step 4: Run test to verify it passes**
  Run: `cd apps/server && npx vitest run --configLoader native test/node-tunnel-protocol.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/server/src/device/node-tunnel-protocol.ts apps/server/test/node-tunnel-protocol.test.ts && git commit -m "feat(tunnel): add multiplexed node tunnel protocol and validators"`

---

### Task 2: Stateful `NodeTunnelManager` (Multiplexed HTTP + Virtual WebSocket + Heartbeat)

**Files:**
- Create: `apps/server/src/device/node-tunnel-manager.ts` (~460 lines)
- Test: `apps/server/test/node-tunnel-manager.test.ts`

**Interfaces:**
- Consumes: `apps/server/src/device/node-tunnel-protocol.ts`, `OpenTerminalRequestError` from `apps/server/src/device/open-terminal.ts`.
- Produces:
  - `export interface NodeTunnelConnectionMeta { orgId: string; ownerUserId: string; platform?: string; hostname?: string; callbackProxyPort?: number }`
  - `export interface NodeTunnelManager`:
    - `registerConnection(deviceId: string, orgId: string, ownerUserId: string, socket: WebSocket): { generation: number }`
    - `isConnected(deviceId: string): boolean`
    - `getCallbackProxyPort(deviceId: string): number | null`
    - `getConnectionSummary(deviceId: string): { connected: boolean; connectedAt: string; platform: string | null; hostname: string | null; hasCallbackProxy: boolean } | null`
    - `fetch(deviceId: string, pathname: string, options: TunnelFetchOptions): Promise<Response>`
    - `openWebSocket(deviceId: string, path: string, options: { what: string; timeoutMs: number; headers?: Record<string, string> }): Promise<WebSocket>`
    - `disconnectDevice(deviceId: string, closeCode?: number, reason?: string): boolean`
    - `disconnectUser(orgId: string, userId: string, closeCode?: number, reason?: string): number`
    - `disposeAll(closeCode?: number, reason?: string): void`
  - `export function createNodeTunnelManager(options?: { heartbeatIntervalMs?: number; heartbeatTimeoutMs?: number }): NodeTunnelManager`

- [ ] **Step 1: Write failing tests in `apps/server/test/node-tunnel-manager.test.ts`**
  Cover (using a real local `ws.WebSocketServer` loopback pair so frame semantics are tested for real):
  - `fetch()` sends `http_req_head` (+ chunked `http_req_chunk` + `http_req_end` for a 600 KiB POST body), streams `http_res_head` + `http_res_chunk` + `http_res_end` into a standard `Response`.
  - `fetch()` enforces `maxResponseBytes`: sends `http_cancel` and rejects with `OpenTerminalRequestError('too_large')` on 2xx overflow (and returns empty `Response(null, { status })` on non-2xx error-page overflow matching `open-terminal.ts`).
  - `fetch()` when device offline rejects with `OpenTerminalRequestError('upstream', ..., unreachable: true)`.
  - `fetch()` respects `AbortSignal` and `timeoutMs` (sends `http_cancel` and rejects unreachable).
  - `openWebSocket()` completes `ws_open`/`ws_opened`, fragments outgoing >256 KiB messages with `fin: false/true`, reassembles incoming fragmented `ws_data` (both UTF-8 text and binary `Buffer`), enforces 16 MiB message cap by closing only that virtual stream, and propagates `ws_close`.
  - **Review Focus #1 (stale reconnect race):** Register socket A (`gen 1`), then register socket B (`gen 2`) for the same `deviceId`; assert socket A receives close `4001`, and when socket A's `close` event finishes after socket B is active, `isConnected(deviceId)` remains `true` and requests route to socket B.
  - `hello` with `callbackProxyPort: 54321` makes `getCallbackProxyPort(deviceId)` return `54321`; invalid port (e.g. `80`) is ignored (`null`).
  - `disconnectDevice`, `disconnectUser`, and `disposeAll` reject in-flight HTTP/WS promises immediately and close underlying sockets with the requested code (`4003`/`4004`/`1001`).

- [ ] **Step 2: Run test to verify it fails**
  Run: `cd apps/server && npx vitest run --configLoader native test/node-tunnel-manager.test.ts`
  Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `apps/server/src/device/node-tunnel-manager.ts`**
  Keep strictly `<= 520` lines. Implement virtual `TunnelWebSocket` extending `EventEmitter` with `send`, `close`, `terminate`, `readyState`, `bufferedAmount`, per-stream backpressure cap (64 frames / 4 MiB), and generation-checked cleanup.

- [ ] **Step 4: Run test to verify it passes**
  Run: `cd apps/server && npx vitest run --configLoader native test/node-tunnel-manager.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/server/src/device/node-tunnel-manager.ts apps/server/test/node-tunnel-manager.test.ts && git commit -m "feat(tunnel): implement NodeTunnelManager with chunked HTTP and WS multiplexing"`

---

### Task 3: Hub WebSocket Route (`GET /api/nodes/tunnel`) & Lifecycle Wiring in `app.ts`

**Files:**
- Create: `apps/server/src/routes/node-tunnel.ts` (~220 lines)
- Modify: `apps/server/src/audit.ts` (add `deviceTunnelConnect`, `deviceTunnelEnable`, `deviceTunnelRotate`)
- Modify: `apps/server/src/routes/legal.ts` (add `'/api/nodes/tunnel'` to `LEGAL_GATE_ALLOWLIST`)
- Modify: `apps/server/src/app.ts` (instantiate `createNodeTunnelManager()`, pass to `registerNodeTunnelRoutes`, `registerDeviceRoutes`, `registerChatRoutes`, and wire `onClose`, both `beforeRestore` passes, and `memberOffboarding`)
- Modify: `apps/server/src/rate-limit.ts` (add `'node.tunnel'`, `'device.tunnel.migrate'`, `'device.tunnel.rotate'` buckets)
- Test: `apps/server/test/node-tunnel-route.test.ts`

**Interfaces:**
- Consumes: `NodeTunnelManager` (Task 2), `verifyTunnelSecret`, `NODE_TUNNEL_CLOSE_PAUSED`, `NODE_TUNNEL_CLOSE_REVOKED` (Task 1), `inspectOpenTerminalConfig`.
- Produces: `export const NODE_TUNNEL_PATH = '/api/nodes/tunnel'`, `export function registerNodeTunnelRoutes(app: FastifyInstance, db: Db, deps: NodeTunnelRouteDeps): void`.

- [ ] **Step 1: Write failing tests in `apps/server/test/node-tunnel-route.test.ts`**
  Cover (booting real Fastify server on `127.0.0.1:0` with `createTestDb()`):
  - Rejects missing headers, unknown device, wrong token, or direct (non-tunnel) device before registering a tunnel (`401`/`403` or immediate close `4003`).
  - Rejects token passed only in URL query string (`?token=...`) — headers only.
  - Accepts valid `X-MoreHelm-Device-Id` + `Authorization: Bearer <token>`, registers tunnel in `nodeTunnels`, accepts `hello` frame, and answers `ping` with `pong`.
  - **Review Focus #5:** Disconnected device (`disconnected_at != null`) or owner who hasn't accepted current terms closes with `4004` (temporarily paused); deleted device or offboarded member closes with `4003` (permanently revoked).
  - Rejects with `503` while `isRestoring()` is `true`.
  - Enforces rate limit (`node.tunnel`) returning `429` after bucket exhaustion.

- [ ] **Step 2: Run test to verify it fails**
  Run: `cd apps/server && npx vitest run --configLoader native test/node-tunnel-route.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `apps/server/src/routes/node-tunnel.ts` and wire `audit.ts`, `legal.ts`, `rate-limit.ts`, and `app.ts`**
  Keep `routes/node-tunnel.ts` `<= 250` lines. Remember to wire `nodeTunnels.disposeAll()` in `onClose` and BOTH drain passes of `beforeRestore`, plus `nodeTunnels.disconnectUser(orgId, userId, NODE_TUNNEL_CLOSE_REVOKED, 'member offboarded')` in `memberOffboarding`!

- [ ] **Step 4: Run test to verify it passes**
  Run: `cd apps/server && npx vitest run --configLoader native test/node-tunnel-route.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/server/src/routes/node-tunnel.ts apps/server/src/audit.ts apps/server/src/routes/legal.ts apps/server/src/rate-limit.ts apps/server/src/app.ts apps/server/test/node-tunnel-route.test.ts && git commit -m "feat(tunnel): register /api/nodes/tunnel WebSocket route and lifecycle hooks"`

---

### Task 4: Adapter Integration (`open-terminal.ts`), Pairing/Migration/Rotation (`devices.ts`), Callback Rewrite (`chat.ts`), and Browser Pane Guard (`browser.ts`)

**Files:**
- Modify: `apps/server/src/device/open-terminal.ts` (tunnel config parsing/serialization, `bindDefaultNodeTunnelManager`, branch in `request()` and `openPinnedWebSocket()`)
- Modify: `apps/server/src/routes/devices.ts` (support `transport: 'tunnel'` in `POST /api/pair/claim`, add `POST /api/devices/:id/enable-tunnel` & `POST /api/devices/:id/rotate-tunnel-token`, reject manual `tunnel://` in `POST /api/devices` & `PATCH /api/devices/:id`, expose `transport` + live `tunnelConnected` in device DTOs, disconnect tunnel on device disconnect/delete)
- Modify: `apps/server/src/routes/chat.ts` (15-line `resolveAgentCallbackOrigin` helper using `nodeTunnels.getCallbackProxyPort(deviceId)` across all 7 remote callback URL sites)
- Modify: `apps/server/src/routes/browser.ts` (return `400` directing tunneled devices to the built-in Hub Agent Browser)
- Modify: `packages/shared/src/index.ts` (add optional `transport?: 'direct' | 'tunnel'` and `tunnelConnected?: boolean` to `Device`)
- Test: `apps/server/test/node-tunnel-devices.test.ts`

**Interfaces:**
- Consumes: `NodeTunnelManager` (Task 2), `generateTunnelSecret`, `NODE_TUNNEL_CLOSE_PAUSED`, `NODE_TUNNEL_CLOSE_REVOKED` (Task 1).
- Produces:
  - `POST /api/pair/claim` with `{ code, name, transport: 'tunnel' }` → `{ ok: true, deviceId, tunnelToken }`.
  - `POST /api/devices/:id/enable-tunnel` → `{ ok: true, deviceId, tunnelToken }`.
  - `POST /api/devices/:id/rotate-tunnel-token` → `{ ok: true, tunnelToken }`.

- [ ] **Step 1: Write failing tests in `apps/server/test/node-tunnel-devices.test.ts`**
  Cover:
  - `POST /api/pair/claim` with `transport: 'tunnel'` returns `{ ok: true, deviceId, tunnelToken }`, stores only `tunnelSecretHash` (never plaintext `tunnelToken` or `tokenCiphertext`), and returns `transport: 'tunnel'` on `GET /api/devices`.
  - **Review Focus #4:** `POST /api/devices` with `baseUrl: 'tunnel://fake-device-id'` returns `400`; `PATCH /api/devices/:id` with `baseUrl: 'tunnel://other'` returns `400`; `PATCH /api/devices/:id` changing `baseUrl` on an existing tunneled device returns `400` (renaming `name` still works!).
  - Owner calling `POST /api/devices/:id/enable-tunnel` converts an existing Direct device in place preserving `deviceId` (non-owner / org admin gets `404`), disconnects old warm ACP sessions, and returns a working `tunnelToken`.
  - Owner calling `POST /api/devices/:id/rotate-tunnel-token` drops the active tunnel with `4003` and invalidates the old token while accepting the new one.
  - Disconnecting (`POST /api/devices/:id/disconnect`) drops active tunnel with `4004`; deleting (`DELETE /api/devices/:id`) drops active tunnel with `4003`.
  - `GET /api/devices/:id/health?fresh=1` on a connected tunneled device routes `GET /agents` over the tunnel cleanly and returns `200`; when disconnected returns offline gracefully.
  - `POST /api/devices/:id/browser/sessions` on a tunneled device returns `400` naming the built-in Agent Browser.
  - `resolveAgentCallbackOrigin` returns `http://127.0.0.1:<port>` when `nodeTunnels.getCallbackProxyPort(deviceId)` is set, and falls back to `PUBLIC_URL` otherwise.

- [ ] **Step 2: Run test to verify it fails**
  Run: `cd apps/server && npx vitest run --configLoader native test/node-tunnel-devices.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement edits across `packages/shared/src/index.ts`, `open-terminal.ts`, `devices.ts`, `chat.ts`, and `browser.ts`**
  Keep edits tightly scoped to respect legacy ratchet ceilings in `tests/file-size-budget.test.ts` (note: check `routes/devices.ts` & `routes/chat.ts` ceilings; extract any new tunnel device route handlers into `routes/node-tunnel.ts` so `routes/devices.ts` doesn't grow past its ceiling!).

- [ ] **Step 4: Run tests to verify they pass**
  Run: `cd apps/server && npx vitest run --configLoader native test/node-tunnel-devices.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add packages/shared/src/index.ts apps/server/src/device/open-terminal.ts apps/server/src/routes/node-tunnel.ts apps/server/src/routes/devices.ts apps/server/src/routes/chat.ts apps/server/src/routes/browser.ts apps/server/test/node-tunnel-devices.test.ts && git commit -m "feat(tunnel): integrate outbound tunnel into device adapter, pairing, migration, and callbacks"`

---

### Task 5: Register CI Contract Guards & Full PR 1 Verification

**Files:**
- Modify: `apps/server/test/lifecycle-hooks.test.ts` (add `'createNodeTunnelManager'` to `KNOWN_APP_STATEFUL_FACTORIES` and assert teardown in `onClose`, both `beforeRestore` passes, and `memberOffboarding`)
- Modify: `apps/server/test/registers/route-manifest.ts` (declare `GET /api/nodes/tunnel` [socket], `POST /api/devices/:id/enable-tunnel`, `POST /api/devices/:id/rotate-tunnel-token`)

- [ ] **Step 1: Update contract guard manifests**
- [ ] **Step 2: Run full PR 1 verification suite**
  Run:
  - `npm run typecheck`
  - `node --test tests/file-size-budget.test.ts tests/public-hygiene.test.ts`
  - `cd apps/server && npx vitest run --configLoader native test/lifecycle-hooks.test.ts test/safe-spawn-guard.test.ts test/rate-limit-coverage.test.ts test/route-manifest.test.ts test/sql-owner-predicates.test.ts test/node-tunnel-*.test.ts`
  Expected: 100% PASS.
- [ ] **Step 3: Commit & open PR 1 (`Refs #147`), wait for all GitHub checks**

---

## PR 2 — Zero-Dependency Node 24 Connector (`feat/outbound-tunnel-node-client`)

### Task 6: Implement `scripts/install/node-tunnel.mjs`

**Files:**
- Create: `scripts/install/node-tunnel.mjs` (~440 lines, pure ESM, zero npm deps)
- Test: `tests/node-tunnel-client.test.ts`

**Interfaces:**
- Consumes: Protocol v1 frames (`Task 1`), `/api/nodes/tunnel` endpoint (`Task 3`).
- Produces:
  - Exported pure helpers for unit testing (`parseTunnelEnvFile`, `isSafeLocalPath`, `isAllowedCallbackPath`, `resolveTunnelWsUrl`, `rewriteTerminalAuthFrame`, `startCallbackProxy`, `createNodeTunnelClient`) plus CLI entrypoint when executed directly (`import.meta.url`).
  - Env/file inputs (never CLI argv for secrets): `MOREHELM_HUB_URL`, `MOREHELM_DEVICE_ID`, `MOREHELM_TUNNEL_KEY_FILE`, `MOREHELM_OPEN_TERMINAL_PORT` (default `18080`), `MOREHELM_OPEN_TERMINAL_KEY_FILE`, `MOREHELM_TUNNEL_ENV_FILE`, optional `CF_ACCESS_CLIENT_ID` & `CF_ACCESS_CLIENT_SECRET`, optional `MOREHELM_ALLOW_INSECURE_TUNNEL_WS=1`.

- [ ] **Step 1: Write failing unit tests in `tests/node-tunnel-client.test.ts`**
  Cover:
  - `resolveTunnelWsUrl` rejects plain `http://` for public hosts unless `MOREHELM_ALLOW_INSECURE_TUNNEL_WS=1`, allows `https://` → `wss://` and loopback/Tailscale `http://` → `ws://`.
  - `isSafeLocalPath` rejects `http://`, `//`, `..`, `\r`, `\n`, `\0`.
  - `isAllowedCallbackPath` allows only the 6 MCP callback endpoints plus `/api/shared-models/<slug>/v1/(models|chat/completions|responses)` and rejects everything else (including traversal `/api/connectors/mcp/../admin` and `/api/shared-models/<slug>/discover`).
  - `rewriteTerminalAuthFrame`: for `/api/terminals/`, `/desktop/stream`, and `/agents/sessions/` first text frame with `{"type":"auth","token":""}`, substitutes local `open-terminal.key` while preserving extra fields such as `cursor`; leaves non-empty tokens and other paths untouched.
  - `parseTunnelEnvFile`: parses `KEY=VALUE` and quoted values without executing code; extracts `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test tests/node-tunnel-client.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `scripts/install/node-tunnel.mjs`**
  Features:
  - Built-in Node 24 `WebSocket` (passing `Authorization: Bearer <tunnelToken>`, `X-MoreHelm-Device-Id`, and optional `CF-Access-Client-Id` / `CF-Access-Client-Secret` via WebSocket handshake headers — verify Node 24 undici `WebSocket` `headers` option works cleanly in Step 4!).
  - Chunked HTTP request body reassembly (`http_req_head` / `http_req_chunk` / `http_req_end`), local `fetch('http://127.0.0.1:<port><path>', { redirect: 'manual', headers: { Authorization: 'Bearer <localKey>' } })`, chunked `<= 256 KiB` response streaming, `http_cancel` abort handling.
  - Multiplexed local WebSocket bridge to `ws://127.0.0.1:<port><path>` with fragmented `ws_data` (`fin: false/true`), PTY auth injection, and 4 MiB backpressure cap.
  - Allowlisted `127.0.0.1:0` HTTP callback forwarder (started when both `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are configured), advertising `callbackProxyPort` in `hello`, streaming SSE/JSON bodies to `MOREHELM_HUB_URL` with `CF-Access-*` headers and `redirect: 'manual'`.
  - Jittered exponential backoff (`1s -> 2s -> 5s -> 10s -> 30s`), slow 30s–60s backoff on close `4004`, clean `process.exit(0)` on close `4003`, persistent 5x HTTP `401` upgrade rejection (offline delete/rotation, distinct from `403`/`5xx`), or `SIGTERM`/`SIGINT`, and 45s dead-socket watchdog.

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test tests/node-tunnel-client.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add scripts/install/node-tunnel.mjs tests/node-tunnel-client.test.ts && git commit -m "feat(tunnel): add zero-dependency Node 24 outbound tunnel client"`

---

### Task 7: Live End-to-End Integration Test (Hub ↔ `node-tunnel.mjs` ↔ Mock Local Open Terminal)

**Files:**
- Create: `apps/server/test/node-tunnel-e2e.test.ts`

- [ ] **Step 1: Write end-to-end integration test in `apps/server/test/node-tunnel-e2e.test.ts`**
  Boots: (a) mock local Open Terminal HTTP + WS server on `127.0.0.1:0` verifying local `open-terminal.key` is received and never sent by Hub, (b) mock Cloudflare Access reverse proxy checking `CF-Access-Client-Id` / `CF-Access-Client-Secret` on BOTH `/api/nodes/tunnel` and `/api/computer-use/mcp`, (c) real Fastify MoreHelm Hub on `127.0.0.1:0`, and (d) real `createNodeTunnelClient` from `scripts/install/node-tunnel.mjs`.
  Asserts:
  - Pairing claim (`transport: 'tunnel'`) → live tunnel connects → `GET /api/devices/:id/health?fresh=1` succeeds.
  - Chunked 600 KiB POST upload & chunked 1.2 MiB binary file download round-trip cleanly.
  - Oversized response triggers `http_cancel` and returns `413` / `too_large` without closing tunnel.
  - Interactive PTY WS (`/api/terminals/t1`) receives injected local `open-terminal.key` auth frame and relays binary input/output.
  - Fragmented 2.5 MiB binary Live Desktop WS frame (`> 2 MiB` WS frame limit!) arrives intact without `1009` tunnel disconnect.
  - Agent callback hitting `http://127.0.0.1:<callbackProxyPort>/api/computer-use/mcp` reaches Hub with `CF-Access-*` headers attached, while `/api/admin/remote-access` is rejected `403` by the local forwarder.
  - Disconnect (`4004`) drops tunnel, then Reconnect brings node back online automatically; Rotate token (`4003`) permanently stops the client cleanly.

- [ ] **Step 2: Run full PR 2 verification suite**
  Run:
  - `node --test tests/node-tunnel-client.test.ts tests/public-hygiene.test.ts tests/file-size-budget.test.ts`
  - `cd apps/server && npx vitest run --configLoader native test/node-tunnel-*.test.ts`
  Expected: 100% PASS.

- [ ] **Step 3: Commit & open PR 2 (`Refs #147`), wait for all GitHub checks**

---

## PR 3 — Installers, Service Supervision & Devices UI (`feat/outbound-tunnel-installers-ui`)

### Task 8: Installers, OS Service Co-Supervision & macOS `launchd` Update

**Files:**
- Modify: `scripts/install/install.ps1` (`-Transport auto|tunnel|direct`, `-DeviceId`, `-TunnelToken`, optional `CF_ACCESS_CLIENT_ID`/`CF_ACCESS_CLIENT_SECRET`, skip Windows Firewall rule/UAC in `tunnel` mode, write ACL-protected `tunnel.key` + `etc\tunnel.env`, bind `open-terminal` to `127.0.0.1`)
- Modify: `scripts/install/windows-task.ps1` (co-supervise `node-tunnel.mjs` child process alongside `open-terminal` when `tunnel.key` + `etc\tunnel.env` exist, stopping both cleanly on `terminal.stop`/`terminal.user-stopped` and restarting `node-tunnel.mjs` cleanly if it exits non-zero while honoring exit `0` on `4003` revocation)
- Modify: `scripts/install/install.sh` (`--transport auto|tunnel|direct`, `--device-id`, `--tunnel-token`, optional `CF_ACCESS_*`, write `0600` `tunnel.key` + `etc/tunnel.env`, co-supervise `node-tunnel.mjs` alongside `open-terminal` in the `open-terminal` runner script for `launchd`/`systemd`)
- Modify: `scripts/install/launchd.plist.template` (change `<key>KeepAlive</key><true/>` to `<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>` so exit `0` on `4003` stays stopped)
- Modify: `apps/server/src/routes/install.ts` (serve `/install/node-tunnel.mjs` alongside existing install assets and check `docker-runtime-assets.test.ts` / `install-assets` manifests!)
- Test: `tests/windows-installer.test.ts` + `tests/install-agents.test.ts` (or new `tests/outbound-tunnel-installers.test.ts`)

- [ ] **Step 1: Write failing installer & template tests**
  Assert ASCII-only `.ps1`, `-Transport` / `--transport` / `-DeviceId` / `-TunnelToken` / `CF_ACCESS_*` handling, `127.0.0.1` bind & zero firewall rule in `tunnel` mode, `node-tunnel.mjs` co-supervision, `SuccessfulExit` false in `launchd.plist.template`, and `/install/node-tunnel.mjs` asset serving.
- [ ] **Step 2: Run tests to verify failure**
- [ ] **Step 3: Implement installer, service supervision, and install-route asset edits**
- [ ] **Step 4: Run all root + installer + docker-runtime-assets tests**
  Run: `node --test tests/*.test.ts` and `cd apps/server && npx vitest run --configLoader native test/install*.test.ts test/docker-runtime-assets.test.ts`
  Expected: 100% PASS.
- [ ] **Step 5: Commit**

---

### Task 9: Devices UI (`Tunnel` Badge, Pairing Wizard, Switch to Tunnel, Token Rotation) & Roadmap Cleanup

**Files:**
- Create: `apps/web/src/components/DeviceTunnelModal.tsx` (`<= 260` lines — **Switch to Tunnel** & **Rotate tunnel key** modal using `apps/web/src/ui/` `Dialog`, `Banner`, `Field`, `Button`, showing one-time copyable command + optional Cloudflare Access Service Token env instructions)
- Modify: `apps/web/src/components/DevicesPanel.tsx` (or `Settings.tsx` device cards — keep well below ratchet ceiling by putting all tunnel modal logic in `DeviceTunnelModal.tsx`! Render `<Tag>` for `Tunnel` / `Direct`, **Switch to Tunnel** action on Direct devices, **Rotate tunnel key** on Tunnel devices, and transport selector in the Pair wizard)
- Modify: `apps/web/src/api.ts` (typed helpers `enableDeviceTunnel(deviceId)` and `rotateDeviceTunnelToken(deviceId)`)
- Modify: `docs/ROADMAP.md` (remove `#147` from Up Next once closing PR 3)
- Test: `apps/web/test/` or `scripts/e2e-interactive-flows.mjs` + `npm run test:ui:layout` + `npm run test:smoke:ui`

- [ ] **Step 1: Add typed API helpers & create `DeviceTunnelModal.tsx` composing `apps/web/src/ui/` primitives**
- [ ] **Step 2: Wire `Tunnel` / `Direct` `<Tag>`, Switch to Tunnel, Rotate Key, and Pair Wizard transport option into the Devices UI**
- [ ] **Step 3: Build & verify all UI guards, contrast, layout, and screenshots**
  Run:
  - `npm run typecheck`
  - `npm run build -w apps/web`
  - `node --test tests/*.test.ts`
  - `npm run test:ui:layout -- --screenshots /tmp/ui-shots-tunnel` (inspect desktop `1440x900`, narrow `1024x768`, tablet `820x1180`, mobile `390x844` & `375x667` across `dark`/`oled`/`light`)
  - `npm run test:smoke:ui`
  - `npm run test:e2e:flows`
  Expected: 100% PASS, zero WCAG/clipping/overlap issues.
- [ ] **Step 4: Commit & open PR 3 (`Closes #147`), wait for all GitHub checks**
