/**
 * End-to-end tests for the MoreHelm MVP.
 *
 * Unlike the per-feature suites, these build the *real* application factory
 * (`src/app.ts`: cookie + websocket plugins, every route plugin, the SSE chat
 * stream, error/404 handlers), listen on an ephemeral port and drive it over
 * HTTP, SSE and WebSocket with an in-memory database — the same shape as a
 * browser session, minus the React UI.
 *
 *   A: register → /me → device → conversation → prompt (202) → SSE events →
 *      permission approval → done → persisted messages → usage
 *   B: register → 404 for A's device/conversation/terminal, no cross-tenant
 *      rows in any org-scoped table
 *   C: remote (`open-terminal`) devices → registration never returns the
 *      device token, files are proxied only to the owning org, another user is
 *      refused the files and terminal routes, and the live desktop stream
 *      upgrades only for the owner (auth before the upgrade), relays JPEG
 *      region packets and forces `h264:false` acknowledgements
 *   D: OIDC SSO → start/callback over real HTTP provision a user and a session
 *      (against an in-process fake OpenID Provider), and the login is audited
 *   E: audit log → owners/admins can read it, members cannot, rows are org
 *      scoped, and passwords/tokens/prompt text are never recorded
 *   F: hardening → CSV audit export (role gate, RFC 4180 escaping, org scope,
 *      `audit.export` event), Secure session cookie, auth rate limiting
 *      (429 + Retry-After, recovery after a reset) and audit retention
 *   G: workspace links → CRUD through the real app factory, owner/admin/member
 *      RBAC, creator-scoped visibility, org isolation (foreign ids are 404),
 *      credential-bearing URLs rejected, and the create/update/delete audit
 *      trail without secrets
 *   H: member administration → an admin creates a member who signs in, a member
 *      is refused every admin surface, the last-owner and self-removal guards
 *      hold, removal keeps the account, org isolation holds, and the
 *      `member.*` audit rows carry no secrets
 *   I: instance settings → the first registration claims the instance-admin
 *      seat (a later account is 403), an env-only OIDC deployment still reports
 *      SSO enabled, a UI PUT stores the OIDC config with the client secret
 *      sealed as AES-256-GCM ciphertext (never in the API/DB/audit), makes
 *      `/api/auth/oidc/status` enabled without a restart, refuses a secret with
 *      no `INSTANCE_SECRET_KEY` (503, nothing written), and key rotation
 *      invalidates the stored secret until it is re-entered
 *   J: one-click OpenChamber sign-in → a managed row's sealed UI password is
 *      decrypted, POSTed over loopback to `/auth/session`, and the returned
 *      `oc_ui_session` value is re-issued as the browser cookie for the public
 *      HTTPS port before a 302 to the workspace URL (cookies are host-scoped,
 *      not port-scoped); external add-by-URL links answer 409 / an
 *      `?open_error=` redirect, a refused login is 502, and `workspace.open` is
 *      audited without the password, ciphertext or session token
 *
 * The remote-device section points at an in-process fake Open Terminal
 * upstream (Bearer auth + `/files/*`), so this suite stays hermetic even when
 * no real `open-terminal run` is listening on :18080. The SSO section likewise
 * runs an in-process fake OpenID Provider (discovery + JWKS + code/PKCE token
 * endpoint), so no identity provider is needed either.
 *
 * Spec: docs/mvp-spec.md. Run from `apps/server`:
 *   npx vitest run test/e2e.test.ts
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose'
import WebSocket, { WebSocketServer } from 'ws'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type {
  ChatMessage,
  Conversation,
  Device,
  SessionUser,
  StreamEvent,
  TerminalServerFrame,
  Usage,
} from '@morehelm/shared'
import { MOCK_PERMISSION_OPTIONS, MOCK_USAGE } from '../src/acp/mock.js'
import { buildApp } from '../src/app.js'
import { RICH_ARTIFACT_PROMPT_GUIDANCE } from '../src/routes/chat.js'
import { NEXT_PROMPTS_GUIDANCE } from '../src/routes/conversations.js'
import { MEMORY_AUTO_EXTRACT_GUIDANCE } from '../src/memories.js'
import { AUDIT_ACTIONS, pruneAudit, type AuditEvent } from '../src/audit.js'
import type { Db } from '../src/db.js'
import {
  OpenChamberProvisioner,
  type CommandOutcome,
  type CommandRunner,
} from '../src/openchamber-provisioner.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { AUDIT_EXPORT_CSV_HEADER } from '../src/routes/audit.js'
import {
  ADMIN_SYSTEM_PATH,
  ADMIN_SYSTEM_PULL_PATH,
  type AdminSystemInfo,
} from '../src/routes/system.js'
import type { Workspace } from '../src/routes/workspaces.js'
import {
  INSTANCE_SECRET_KEY_ENV,
  resolveEffectiveAuditRetentionDays,
  type InstanceSettingsView,
} from '../src/settings.js'
import { createTestDb } from './helpers/db.js'
import { RECENCY_LINE, TIME_LINE, hideTime } from './helpers/prompt.js'

interface TestUser {
  id: string
  orgId: string
  /** Normalized email the account was registered with. */
  email: string
  cookie: string
}

type PermissionEvent = Extract<StreamEvent, { type: 'permission.request' }>

interface SseClient {
  events: StreamEvent[]
  /** Resolves when the server ends the stream (or the client aborts); never rejects. */
  done: Promise<void>
  close(): void
}

const ZERO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  contextUsed: 0,
  durationMs: 0,
  ttftMs: 0,
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUser
  return {
    id: body.user.id,
    orgId: body.org.id,
    email: body.user.email,
    cookie: sessionCookie(res),
  }
}

async function addDevice(
  app: FastifyInstance,
  user: TestUser,
  name = 'MacBook',
): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name, kind: 'local' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createConversation(
  app: FastifyInstance,
  user: TestUser,
  deviceId: string,
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness: 'mock', title: 'e2e chat' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

async function listMessages(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<ChatMessage[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/messages`,
    headers: { cookie: user.cookie },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as ChatMessage[]
}

async function getUsage(
  app: FastifyInstance,
  user: TestUser,
  conversationId?: string,
): Promise<Usage> {
  const url = conversationId
    ? `/api/usage?conversationId=${encodeURIComponent(conversationId)}`
    : '/api/usage'
  const res = await app.inject({ method: 'GET', url, headers: { cookie: user.cookie } })
  expect(res.statusCode).toBe(200)
  return res.json() as Usage
}

/** Open `GET /api/conversations/:id/events` and parse `data:` frames as they arrive. */
async function openEvents(
  baseUrl: string,
  user: TestUser,
  conversationId: string,
): Promise<SseClient> {
  const controller = new AbortController()
  const response = await fetch(`${baseUrl}/api/conversations/${conversationId}/events`, {
    headers: { cookie: user.cookie, accept: 'text/event-stream' },
    signal: controller.signal,
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type') ?? '').toContain('text/event-stream')
  const body = response.body
  expect(body).not.toBeNull()
  const reader = body!.getReader()
  const decoder = new TextDecoder()

  const client: SseClient = { events: [], done: Promise.resolve(), close: () => controller.abort() }
  let buffer = ''
  client.done = (async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue
          client.events.push(JSON.parse(line.slice('data:'.length).trim()) as StreamEvent)
        }
      }
    }
  })().catch(() => {
    // Aborting the fetch (close) tears the reader down; that is not a failure.
  })
  return client
}

/** Poll until `getValue` returns something truthy (SSE/PTY delivery is async). */
async function waitFor<T>(getValue: () => T | undefined | null, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = getValue()
    if (value !== undefined && value !== null) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const isPermission = (event: StreamEvent): event is PermissionEvent =>
  event.type === 'permission.request'

/**
 * Drive one complete mock-harness turn over the real SSE stream: prompt →
 * permission request → approval → done. Returns every event the client saw.
 */
async function runMockTurn(
  app: FastifyInstance,
  baseUrl: string,
  user: TestUser,
  conversationId: string,
  text: string,
): Promise<StreamEvent[]> {
  const events = await openEvents(baseUrl, user, conversationId)
  try {
    const prompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/prompt`,
      headers: { cookie: user.cookie },
      payload: { text },
    })
    expect(prompt.statusCode).toBe(202)

    const permission = await waitFor(() => events.events.find(isPermission))
    expect(permission.tool).toBe('read_file')
    expect(permission.options).toEqual(MOCK_PERMISSION_OPTIONS)

    const approval = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/permissions/${permission.id}`,
      headers: { cookie: user.cookie },
      payload: { optionId: 'allow' },
    })
    expect(approval.statusCode).toBe(200)

    await waitFor(() => events.events.some((event) => event.type === 'done') || undefined)
    await events.done
    return events.events.slice()
  } finally {
    events.close()
  }
}

/** OpenTerminal (WS) handshake against a device; used for the happy path. */
async function openTerminal(
  port: number,
  deviceId: string,
  cookie: string,
): Promise<{ ws: WebSocket; frames: TerminalServerFrame[] }> {
  const url = `ws://127.0.0.1:${port}/api/terminals/${encodeURIComponent(deviceId)}`
  const ws = new WebSocket(url, { headers: { cookie } })
  const frames: TerminalServerFrame[] = []
  ws.on('message', (raw) => {
    try {
      frames.push(JSON.parse(raw.toString()) as TerminalServerFrame)
    } catch {
      /* the route only sends TerminalServerFrame */
    }
  })
  ws.on('error', () => {
    /* keep late socket errors handled */
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  return { ws, frames }
}

/**
 * Attempt a WS handshake and return the HTTP-level rejection message, e.g.
 * `Unexpected server response: 404`. Rejects if the socket actually opens.
 */
function terminalHandshakeError(
  port: number,
  deviceId: string,
  cookie?: string,
): Promise<string> {
  const url = `ws://127.0.0.1:${port}/api/terminals/${encodeURIComponent(deviceId)}`
  const ws = new WebSocket(url, cookie ? { headers: { cookie } } : {})
  ws.on('error', () => {
    /* the once-listener below settles the promise */
  })
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('terminal handshake timed out')), 5000)
    ws.once('open', () => {
      clearTimeout(timer)
      ws.close()
      reject(new Error('terminal unexpectedly connected'))
    })
    ws.once('error', (err: Error) => {
      clearTimeout(timer)
      resolve(err.message)
    })
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface DesktopStreamViewer {
  ws: WebSocket
  /** Binary frames the server relayed (JPEG region packets). */
  binaryFrames: Buffer[]
  /** Text frames the server sent (protocol errors only). */
  textFrames: string[]
}

function desktopStreamUrl(port: number, deviceId: string): string {
  return `ws://127.0.0.1:${port}/api/devices/${encodeURIComponent(deviceId)}/desktop/stream`
}

/**
 * A synthetic Open Terminal desktop packet: six big-endian uint16
 * `[screenW, screenH, left, top, regionW, regionH]` followed by JPEG bytes.
 */
function desktopRegionPacket(jpeg: Buffer = Buffer.from([0xff, 0xd8, 0xff, 0xd9])): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(1280, 0)
  header.writeUInt16BE(800, 2)
  header.writeUInt16BE(64, 4)
  header.writeUInt16BE(32, 6)
  header.writeUInt16BE(320, 8)
  header.writeUInt16BE(240, 10)
  return Buffer.concat([header, jpeg])
}

/** Open a live desktop stream as the browser would (session cookie). */
async function openDesktopStream(
  port: number,
  deviceId: string,
  cookie: string,
): Promise<DesktopStreamViewer> {
  const ws = new WebSocket(desktopStreamUrl(port, deviceId), { headers: { cookie } })
  const binaryFrames: Buffer[] = []
  const textFrames: string[] = []
  ws.on('message', (raw, isBinary) => {
    if (isBinary) binaryFrames.push(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw)))
    else textFrames.push(raw.toString())
  })
  ws.on('error', () => {
    /* late socket errors are asserted through the frames/close state */
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  return { ws, binaryFrames, textFrames }
}

/**
 * Attempt a desktop-stream WS handshake and return the HTTP-level rejection
 * message, e.g. `Unexpected server response: 401`.
 */
function desktopStreamHandshakeError(
  port: number,
  deviceId: string,
  cookie?: string,
): Promise<string> {
  const ws = new WebSocket(desktopStreamUrl(port, deviceId), cookie ? { headers: { cookie } } : {})
  ws.on('error', () => {
    /* the once-listener below settles the promise */
  })
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('desktop stream handshake timed out')), 5000)
    ws.once('open', () => {
      clearTimeout(timer)
      ws.close()
      reject(new Error('desktop stream unexpectedly connected'))
    })
    ws.once('error', (err: Error) => {
      clearTimeout(timer)
      resolve(err.message)
    })
  })
}

/** Terminal output with newlines removed, so a wrapped cwd stays contiguous. */
function outputText(frames: TerminalServerFrame[]): string {
  return frames
    .filter((frame): frame is Extract<TerminalServerFrame, { type: 'output' }> =>
      frame.type === 'output')
    .map((frame) => frame.data)
    .join('')
    .replace(/[\r\n]/g, '')
}

async function countRows(db: Db, sql: string, ...params: string[]): Promise<number> {
  const row = await db.get<{ n: number }>(sql, params)
  return Number(row?.n ?? 0)
}

/* ------------------------------------------------------------------------- */
/* Remote-device fixture: minimal in-process Open Terminal upstream          */
/* ------------------------------------------------------------------------- */

/** Bearer token accepted by the fake upstream; used to prove it never leaks. */
const FAKE_REMOTE_TOKEN = 'e2e-fake-open-terminal-token'
/** Directory the fake lists and reads; values come back unchanged. */
const FAKE_REMOTE_DIR = '/srv/remote'
const FAKE_REMOTE_FILE = `${FAKE_REMOTE_DIR}/notes.txt`
const FAKE_REMOTE_CONTENT = 'remote secret notes\n'

interface FakeOpenTerminalUpstream {
  baseUrl: string
  token: string
  /** Upstream requests observed by the fake, for assertions about the proxy. */
  requests: string[]
  /** Path + query of every `/desktop/stream` upgrade the fake accepted. */
  streamUpgrades: string[]
  /** Auth frames the proxy sent on each desktop stream (first frame). */
  streamAuthFrames: unknown[]
  /** JSON input frames relayed to the device after authentication. */
  streamInputFrames: Record<string, unknown>[]
  /** Push one binary region packet to every open desktop stream socket. */
  broadcastStream(packet: Buffer): void
  /** Number of desktop stream sockets still open upstream. */
  openStreamSockets(): number
  close(): Promise<void>
}

/**
 * Minimal stand-in for `open-terminal run`: Bearer auth, the two `/files/*`
 * routes the MoreHelm files proxy calls and a `/desktop/stream` WebSocket
 * that expects `{"type":"auth",token}` first and then records input frames. It
 * is deliberately not a full implementation — the terminal and pane proxies are
 * covered by their own suites.
 */
async function startFakeOpenTerminal(): Promise<FakeOpenTerminalUpstream> {
  const requests: string[] = []
  const streamUpgrades: string[] = []
  const streamAuthFrames: unknown[] = []
  const streamInputFrames: Record<string, unknown>[] = []
  const streamSockets = new Set<WebSocket>()
  const streamServer = new WebSocketServer({ noServer: true })

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    requests.push(`${req.method ?? 'GET'} ${url.pathname}${url.search}`)
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (req.headers.authorization !== `Bearer ${FAKE_REMOTE_TOKEN}`) {
      send(401, { detail: 'Invalid API key' })
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/list') {
      const directory = url.searchParams.get('directory') ?? '.'
      send(200, {
        dir: directory,
        writable: true,
        entries: [
          { name: 'notes.txt', type: 'file', size: FAKE_REMOTE_CONTENT.length },
          { name: 'projects', type: 'directory', size: 0 },
        ],
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/read') {
      send(200, { path: url.searchParams.get('path') ?? '', content: FAKE_REMOTE_CONTENT })
      return
    }
    send(404, { detail: 'not found' })
  })

  // Desktop live stream: the token arrives as the first JSON frame (never in
  // the URL), later JSON frames are device input.
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/desktop/stream') {
      socket.destroy()
      return
    }
    streamUpgrades.push(`${url.pathname}${url.search}`)
    streamServer.handleUpgrade(req, socket, head, (ws) => {
      streamSockets.add(ws)
      let authenticated = false
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return
        let frame: unknown
        try {
          frame = JSON.parse(raw.toString())
        } catch {
          return
        }
        if (!authenticated) {
          if (isRecord(frame) && frame.type === 'auth' && frame.token === FAKE_REMOTE_TOKEN) {
            authenticated = true
            streamAuthFrames.push(frame)
          } else {
            ws.close(4001, 'Invalid API key')
          }
          return
        }
        if (isRecord(frame)) streamInputFrames.push(frame)
      })
      const forget = (): void => {
        streamSockets.delete(ws)
      }
      ws.on('close', forget)
      ws.on('error', forget)
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: FAKE_REMOTE_TOKEN,
    requests,
    streamUpgrades,
    streamAuthFrames,
    streamInputFrames,
    broadcastStream(packet: Buffer) {
      for (const ws of streamSockets) {
        if (ws.readyState === WebSocket.OPEN) ws.send(packet, { binary: true })
      }
    },
    openStreamSockets: () => streamSockets.size,
    close: async () => {
      for (const ws of streamSockets) ws.terminate()
      streamSockets.clear()
      await new Promise<void>((resolve) => streamServer.close(() => resolve()))
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** Register an `open-terminal` device for `user`, optionally configured. */
async function addRemoteDevice(
  app: FastifyInstance,
  user: TestUser,
  upstream: FakeOpenTerminalUpstream | null,
  name = 'remote box',
): Promise<Device> {
  const payload: Record<string, unknown> = { name, kind: 'open-terminal' }
  if (upstream) {
    payload.baseUrl = upstream.baseUrl
    payload.token = upstream.token
  }
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

/* ------------------------------------------------------------------------- */
/* SSO fixture: minimal in-process OpenID Provider                          */
/* ------------------------------------------------------------------------- */

/** Client registration the fake provider expects (never a real credential). */
const OIDC_CLIENT_ID = 'morehelm-e2e'
const OIDC_CLIENT_SECRET = 'e2e-oidc-client-secret'

/** Every env var the OIDC code reads; saved/restored around the SSO test. */
const OIDC_ENV_NAMES = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_REDIRECT_URI',
  'OIDC_SCOPES',
  'OIDC_DEFAULT_ORG_SLUG',
  'OIDC_AUTO_PROVISION',
  'OIDC_ROLE',
  'ALLOW_REGISTRATION',
  'PUBLIC_URL',
  'PORT',
  INSTANCE_SECRET_KEY_ENV,
] as const

interface PendingAuthorization {
  nonce: string
  codeChallenge: string | null
  redirectUri: string
  email: string
  emailVerified: boolean
  name: string
}

/**
 * A tiny OpenID Provider over real HTTP: discovery document, JWKS, a
 * `/authorize` endpoint that answers with a code and a `/token` endpoint that
 * verifies client credentials, redirect_uri and PKCE before signing an RS256
 * ID token. Enough for the real `openid-client` code in `src/oidc.ts` to run
 * its whole discovery → code exchange → ID-token verification path.
 */
class FakeOidcProvider {
  issuer = ''
  /** Identity the (already authenticated) fake user consents with. */
  email = 'sso-e2e@example.com'
  name = 'SSO E2E'
  emailVerified = true
  tokenRequests = 0
  lastCodeVerifier: string | null = null

  private server: Server | null = null
  private keys!: { privateKey: CryptoKey; publicKey: CryptoKey }
  private jwk!: JWK
  private pending = new Map<string, PendingAuthorization>()
  private usedCodes = new Set<string>()

  async start(): Promise<void> {
    this.keys = await generateKeyPair('RS256')
    const jwk = await exportJWK(this.keys.publicKey)
    this.jwk = { ...jwk, kid: 'e2e-key', alg: 'RS256', use: 'sig' }
    this.server = createServer((request, response) => {
      void this.handle(request, response)
    })
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve))
    const address = this.server.address() as AddressInfo
    this.issuer = `http://127.0.0.1:${address.port}`
  }

  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = null
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? '/', this.issuer)
      if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
        return sendJsonResponse(response, this.metadata())
      }
      if (request.method === 'GET' && url.pathname === '/jwks') {
        return sendJsonResponse(response, { keys: [this.jwk] })
      }
      if (request.method === 'GET' && url.pathname === '/authorize') {
        return this.authorize(url, response)
      }
      if (request.method === 'POST' && url.pathname === '/token') {
        return await this.token(request, response)
      }
      response.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
    } catch (err) {
      response.writeHead(500, { 'content-type': 'text/plain' }).end(String(err))
    }
  }

  private metadata(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: `${this.issuer}/token`,
      jwks_uri: `${this.issuer}/jwks`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      scopes_supported: ['openid', 'email', 'profile'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
      code_challenge_methods_supported: ['S256'],
      claims_supported: ['sub', 'email', 'email_verified', 'name'],
    }
  }

  private authorize(url: URL, response: ServerResponse): void {
    const clientId = url.searchParams.get('client_id')
    const redirectUri = url.searchParams.get('redirect_uri')
    const state = url.searchParams.get('state')
    const nonce = url.searchParams.get('nonce')
    const responseType = url.searchParams.get('response_type')
    const scope = url.searchParams.get('scope') ?? ''
    if (
      clientId !== OIDC_CLIENT_ID ||
      !redirectUri ||
      !state ||
      !nonce ||
      responseType !== 'code' ||
      !scope.split(' ').includes('openid')
    ) {
      response.writeHead(400, { 'content-type': 'text/plain' }).end('invalid authorization request')
      return
    }

    const code = randomBytes(16).toString('base64url')
    this.pending.set(code, {
      nonce,
      codeChallenge: url.searchParams.get('code_challenge'),
      redirectUri,
      email: this.email,
      emailVerified: this.emailVerified,
      name: this.name,
    })
    const location = new URL(redirectUri)
    location.searchParams.set('code', code)
    location.searchParams.set('state', state)
    response.writeHead(302, { location: location.toString() }).end()
  }

  private async token(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.tokenRequests += 1
    const body = await readRequestBody(request)
    const params = new URLSearchParams(body)
    const code = params.get('code') ?? ''
    const authorization = this.pending.get(code)

    if (!authorization || this.usedCodes.has(code)) {
      return sendOAuthErrorResponse(response, 400, 'invalid_grant', 'unknown or already used code')
    }
    if (params.get('grant_type') !== 'authorization_code') {
      return sendOAuthErrorResponse(response, 400, 'unsupported_grant_type', 'expected authorization_code')
    }
    if (params.get('client_id') !== OIDC_CLIENT_ID || params.get('client_secret') !== OIDC_CLIENT_SECRET) {
      return sendOAuthErrorResponse(response, 401, 'invalid_client', 'bad client credentials')
    }
    if (params.get('redirect_uri') !== authorization.redirectUri) {
      return sendOAuthErrorResponse(response, 400, 'invalid_grant', 'redirect_uri mismatch')
    }

    const codeVerifier = params.get('code_verifier') ?? ''
    this.lastCodeVerifier = codeVerifier
    const challenge = createHash('sha256').update(codeVerifier).digest('base64url')
    if (!authorization.codeChallenge || challenge !== authorization.codeChallenge) {
      return sendOAuthErrorResponse(response, 400, 'invalid_grant', 'PKCE verification failed')
    }

    this.usedCodes.add(code)
    this.pending.delete(code)

    const idToken = await new SignJWT({
      nonce: authorization.nonce,
      email: authorization.email,
      email_verified: authorization.emailVerified,
      name: authorization.name,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key', typ: 'JWT' })
      .setSubject(`sub-${authorization.email}`)
      .setIssuer(this.issuer)
      .setAudience(OIDC_CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(this.keys.privateKey)

    sendJsonResponse(response, {
      access_token: `access-${code}`,
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: idToken,
    })
  }
}

function sendJsonResponse(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

function sendOAuthErrorResponse(
  response: ServerResponse,
  status: number,
  error: string,
  description: string,
): void {
  sendJsonResponse(response, { error, error_description: description }, status)
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function saveOidcEnv(): Map<string, string | undefined> {
  return new Map(OIDC_ENV_NAMES.map((name) => [name, process.env[name]]))
}

function restoreOidcEnv(saved: Map<string, string | undefined>): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

function clearOidcEnv(): void {
  for (const name of OIDC_ENV_NAMES) delete process.env[name]
}

/** Point the real app at the fake provider (its routes resolve env per request). */
function configureOidc(provider: FakeOidcProvider, redirectUri: string): void {
  clearOidcEnv()
  process.env.OIDC_ISSUER = provider.issuer
  process.env.OIDC_CLIENT_ID = OIDC_CLIENT_ID
  process.env.OIDC_CLIENT_SECRET = OIDC_CLIENT_SECRET
  process.env.OIDC_REDIRECT_URI = redirectUri
}

/** `wb_session=<token>` from a fetch response, or '' when none was set. */
function fetchSessionCookie(response: Response): string {
  const raw = setCookieValues(response.headers).find((value) => value.startsWith('wb_session=')) ?? ''
  return raw.split(';')[0]?.trim() ?? ''
}

/** Browser-binding cookie from OIDC start, reduced to a Cookie header pair. */
function fetchOidcBindingCookie(response: Response): string {
  const raw =
    setCookieValues(response.headers).find((value) => value.startsWith('wb_oidc_browser=')) ?? ''
  return raw.split(';')[0]?.trim() ?? ''
}

interface AuditListBody {
  events: AuditEvent[]
}

/** One row of `GET /api/members` (the shape settings UI reads). */
interface MemberBody {
  userId: string
  email: string
  name: string
  role: 'owner' | 'admin' | 'member'
  createdAt: string
}

/** `GET /api/audit` over real HTTP, keeping the raw body for leak assertions. */
async function fetchAudit(
  url: string,
  cookieHeader: string,
  query = '',
): Promise<{ status: number; body: AuditListBody; raw: string }> {
  const response = await fetch(`${url}/api/audit${query}`, { headers: { cookie: cookieHeader } })
  const raw = await response.text()
  let body: AuditListBody = { events: [] }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as AuditListBody).events)) {
      body = parsed as AuditListBody
    }
  } catch {
    /* a non-JSON body is a server bug; status assertions catch it */
  }
  return { status: response.status, body, raw }
}

/** `GET /api/audit/export.csv` over real HTTP, raw CSV kept for assertions. */
async function fetchAuditCsv(
  url: string,
  cookieHeader?: string,
  query = '',
): Promise<{ status: number; body: string; headers: Headers }> {
  const response = await fetch(`${url}/api/audit/export.csv${query}`, {
    headers: cookieHeader ? { cookie: cookieHeader } : {},
  })
  return { status: response.status, body: await response.text(), headers: response.headers }
}

/** `POST` JSON over real HTTP, keeping the raw body and headers. */
async function postJson(
  url: string,
  path: string,
  body: unknown,
  cookieHeader?: string,
): Promise<{ status: number; body: string; headers: Headers }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (cookieHeader) headers.cookie = cookieHeader
  const response = await fetch(`${url}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.text(), headers: response.headers }
}

/** Save/restore a small set of env vars around a test that changes them. */
function saveEnv(names: readonly string[]): Map<string, string | undefined> {
  return new Map(names.map((name) => [name, process.env[name]]))
}

function restoreEnv(saved: Map<string, string | undefined>): void {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

/* ------------------------------------------------------------------------- */
/* Fake host commands (provisioning + instance system routes)                */
/* ------------------------------------------------------------------------- */

interface HostCall {
  command: string
  args: string[]
  /** `command` + args joined with spaces — handy for terse assertions. */
  line: string
}

/**
 * Fake host used by the real app factory in this suite: every `docker` /
 * `tailscale` command resolves from here instead of the machine. The state is
 * mutable so one test can make docker "disappear" or a pull fail part-way
 * through, exactly like an operator's host can.
 */
interface FakeHost {
  calls: HostCall[]
  runner: CommandRunner
  state: {
    /** True: `docker version` succeeds; false: 127 (CLI/daemon missing). */
    dockerAvailable: boolean
    /** Exit code of `docker pull` (0 = success). */
    pullCode: number
    /** stderr for a failed pull; asserted to never reach the API response. */
    pullStderr: string
  }
  lines(): string[]
  dockerCalls(): HostCall[]
  pullCalls(): HostCall[]
}

function createFakeHost(): FakeHost {
  const calls: HostCall[] = []
  const state: FakeHost['state'] = {
    dockerAvailable: true,
    pullCode: 0,
    pullStderr: '',
  }
  const runner: CommandRunner = async (command, args): Promise<CommandOutcome> => {
    const argv = [...args]
    calls.push({ command, args: argv, line: [command, ...argv].join(' ') })
    if (command === 'docker' && argv[0] === 'version') {
      return state.dockerAvailable
        ? { code: 0, stdout: '27.0.0\n', stderr: '' }
        : { code: 127, stdout: '', stderr: 'docker: command not found' }
    }
    if (command === 'docker' && argv[0] === 'pull') {
      return { code: state.pullCode, stdout: '', stderr: state.pullStderr }
    }
    // `docker ps`, `docker run`, `tailscale serve`, `tailscale version`, … — all OK.
    return { code: 0, stdout: '', stderr: '' }
  }
  return {
    calls,
    runner,
    state,
    lines: () => calls.map((call) => call.line),
    dockerCalls: () => calls.filter((call) => call.command === 'docker'),
    pullCalls: () => calls.filter((call) => call.command === 'docker' && call.args[0] === 'pull'),
  }
}

/* ------------------------------------------------------------------------- */
/* OpenChamber fixture: minimal in-process instance for the one-click hand-off */
/* ------------------------------------------------------------------------- */

/** Value the fake instance puts in its session cookie (asserted not to leak). */
const FAKE_OC_SESSION_TOKEN = 'oc-e2e-session-token'

interface FakeOpenChamber {
  /** Loopback HTTP port the provisioned row points at (a real ephemeral port). */
  port: number
  /** Every `POST /auth/session` the hand-off made: path + password body. */
  loginCalls: { path: string; password: string }[]
  /** Make subsequent logins answer `status` (e.g. 401 = wrong password). */
  failNext(status: number): void
  close(): Promise<void>
}

/**
 * Minimal stand-in for a MoreHelm-provisioned OpenChamber: it only needs
 * `POST /auth/session` with `{password}`, answering a 200 and an
 * `oc_ui_session_<port>` cookie (the name OpenChamber uses when its Host carries
 * a port). It records the exact password so the test can prove the route sent
 * the decrypted, never-stored plaintext over loopback.
 */
async function startFakeOpenChamber(): Promise<FakeOpenChamber> {
  const loginCalls: FakeOpenChamber['loginCalls'] = []
  let status = 200
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method !== 'POST' || url.pathname !== '/auth/session') {
      response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
      return
    }
    let raw = ''
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString()
    })
    request.on('end', () => {
      let password = ''
      try {
        const body = JSON.parse(raw) as { password?: unknown }
        if (typeof body.password === 'string') password = body.password
      } catch {
        /* a malformed body is the caller's bug: recorded as '' below */
      }
      loginCalls.push({ path: url.pathname, password })
      if (status !== 200) {
        response
          .writeHead(status, { 'content-type': 'application/json' })
          .end('{"error":"bad password"}')
        return
      }
      const address = server.address() as AddressInfo
      response.writeHead(200, {
        'content-type': 'application/json',
        // The Host carried the loopback port, so OpenChamber names the cookie
        // with that port — exactly the variant the hand-off must rename.
        'set-cookie': `oc_ui_session_${address.port}=${FAKE_OC_SESSION_TOKEN}; Path=/; HttpOnly; SameSite=Lax`,
      })
      response.end('{"ok":true}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  return {
    port: address.port,
    loginCalls,
    failNext(next: number) {
      status = next
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** Every `Set-Cookie` value of a fetch response (Node 20+ exposes a getter). */
function setCookieValues(headers: Headers): string[] {
  const withGetter = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof withGetter.getSetCookie === 'function') return withGetter.getSetCookie()
  const combined = headers.get('set-cookie')
  return combined ? [combined] : []
}

describe('morehelm e2e (real app on :memory:)', () => {
  let db: Db
  let app: FastifyInstance
  let port: number
  let baseUrl: string
  let savedOidcEnv: Map<string, string | undefined>
  /** Fake host behind the app's provisioner and instance-admin system routes. */
  let host: FakeHost
  let provisioner: OpenChamberProvisioner

  beforeAll(() => {
    savedOidcEnv = saveOidcEnv()
  })

  afterAll(() => {
    restoreOidcEnv(savedOidcEnv)
  })

  beforeEach(async () => {
    // Every test starts with SSO disabled; the SSO test configures it itself
    // and restores the previous environment in its finally block.
    clearOidcEnv()
    // Most e2e scenarios intentionally create several users to exercise org
    // isolation. Focused auth tests cover the default closed-registration rule.
    process.env.ALLOW_REGISTRATION = 'true'
    // Remote-device credentials are sealed at rest; tests that exercise the
    // missing/rotated-key paths override this fixed key locally.
    process.env[INSTANCE_SECRET_KEY_ENV] = '63'.repeat(32)
    // The auth rate limiter is process-wide; clear its windows so the many
    // registrations across this file cannot exhaust the production budget
    // (rate limiting itself is asserted explicitly in the hardening tests).
    resetRateLimits()
    db = await createTestDb()
    // The real app factory with a fake host: provisioning and the
    // instance-admin system routes are hermetic (no docker/tailscale daemon),
    // while every other route behaves exactly as in production.
    host = createFakeHost()
    provisioner = new OpenChamberProvisioner({
      runner: host.runner,
      dockerBin: 'docker',
      tailscaleBin: 'tailscale',
      tailnetDns: 'tail-test.ts.net',
      httpPort: 3100,
      httpsPort: 8544,
      generatePassword: () => 'e2e-password-0123456789012345678901234567890',
    })
    app = await buildApp(db, {
      provisioner,
      system: { runner: host.runner, dockerBin: 'docker', tailscaleBin: 'tailscale' },
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const address = app.server.address()
    if (!address || typeof address === 'string') throw new Error('expected a TCP address')
    port = (address as AddressInfo).port
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('serves health probes and rejects anonymous API access', async () => {
    for (const url of ['/health', '/api/health']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ ok: true, status: 'ok', name: 'morehelm' })
    }

    for (const url of ['/api/auth/me', '/api/devices', '/api/conversations', '/api/usage']) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode).toBe(401)
      expect((res.json() as { error: string }).error).toBeTruthy()
    }

    // The terminal route refuses the upgrade before it opens a PTY.
    expect(await terminalHandshakeError(port, 'no-such-device')).toContain('401')
  })

  it(
    'user A: register → device → conversation → prompt → SSE → approval → usage',
    { timeout: 15000 },
    async () => {
      // 1. Register and confirm the session cookie identifies A.
      const alice = await registerUser(app, 'alice@example.com', 'Alice')
      const me = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: alice.cookie },
      })
      expect(me.statusCode).toBe(200)
      const meBody = me.json() as SessionUser
      expect(meBody.user.id).toBe(alice.id)
      expect(meBody.org.id).toBe(alice.orgId)
      expect(meBody.org.name).toBe("Alice's workspace")
      expect(meBody.role).toBe('owner')

      // 2. Device registry.
      const device = await addDevice(app, alice, 'Alice MacBook')
      expect(device.orgId).toBe(alice.orgId)
      expect(device.capabilities.terminal).toBe(false)
      const devices = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
      })
      expect((devices.json() as Device[]).map((item) => item.id)).toEqual([device.id])

      // 3. Conversation on that device.
      const conversation = await createConversation(app, alice, device.id)
      expect(conversation).toMatchObject({
        orgId: alice.orgId,
        userId: alice.id,
        deviceId: device.id,
        harness: 'mock',
      })
      const conversations = await app.inject({
        method: 'GET',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
      })
      expect((conversations.json() as Conversation[]).map((item) => item.id)).toEqual([
        conversation.id,
      ])
      const single = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: alice.cookie },
      })
      expect(single.statusCode).toBe(200)

      // 4. Prompt + live SSE stream + permission approval + done.
      const events = await runMockTurn(app, baseUrl, alice, conversation.id, 'hello from e2e')
      const types = events.map((event) => event.type)
      expect(types.slice(0, 3)).toEqual(['thinking.delta', 'tool.call', 'permission.request'])
      expect(types.indexOf('tool.result')).toBeGreaterThan(2)
      expect(types.filter((type) => type === 'tool.result')).toHaveLength(1)
      expect(types.filter((type) => type === 'message.delta').length).toBeGreaterThan(1)
      expect(types.filter((type) => type === 'usage')).toHaveLength(1)
      expect(types[types.length - 1]).toBe('done')
      expect(events[1]).toMatchObject({ type: 'tool.call', id: 'tool-1', name: 'read_file' })
      expect(events.find((event) => event.type === 'tool.result')).toMatchObject({
        id: 'tool-1',
        ok: true,
      })
      expect(events.find((event) => event.type === 'usage')).toMatchObject({ usage: MOCK_USAGE })

      // 5. The assistant turn is persisted next to the user turn.
      const messages = await listMessages(app, alice, conversation.id)
      expect(messages.map((message) => message.role)).toEqual(['user', 'assistant'])
      expect(messages[0]).toMatchObject({ role: 'user', content: 'hello from e2e' })
      expect(messages[1].conversationId).toBe(conversation.id)
      expect(hideTime(messages[1].content)).toContain(
        'You said: "' + RICH_ARTIFACT_PROMPT_GUIDANCE + '\n\n' + MEMORY_AUTO_EXTRACT_GUIDANCE + '\n\n' + NEXT_PROMPTS_GUIDANCE + `\n\n${RECENCY_LINE}\n\n${TIME_LINE}` + '\n\nhello from e2e"',
      )
      expect(messages[1].content).toContain('mock harness')

      // 6. Usage: org aggregate and per-conversation aggregate.
      // Context is a level, not a total, so aggregates send contextUsed: 0
      // for shape compatibility (slice 25); the level lives on the meter.
      expect(await getUsage(app, alice)).toEqual({ ...MOCK_USAGE, contextUsed: 0 })
      expect(await getUsage(app, alice, conversation.id)).toEqual({ ...MOCK_USAGE, contextUsed: 0 })

      const usageRow = await db.get<{
        org_id: string
        conversation_id: string
        input_tokens: number
        output_tokens: number
      }>(
        'SELECT org_id, conversation_id, input_tokens, output_tokens FROM usage_events WHERE conversation_id = $1',
        [conversation.id],
      )
      expect(usageRow).toMatchObject({
        org_id: alice.orgId,
        conversation_id: conversation.id,
        input_tokens: MOCK_USAGE.inputTokens,
        output_tokens: MOCK_USAGE.outputTokens,
      })
    },
  )

  it(
    'user B: 404 for A’s device/conversation/terminal and no cross-tenant data',
    { timeout: 20000 },
    async () => {
      // Seed a full turn as A so there is data worth leaking.
      const alice = await registerUser(app, 'alice@example.com', 'Alice')
      const aliceDevice = await addDevice(app, alice, 'alice-mac')
      const aliceConversation = await createConversation(app, alice, aliceDevice.id)
      await runMockTurn(app, baseUrl, alice, aliceConversation.id, 'alice private prompt')

      // B is a different user in a different org.
      const bob = await registerUser(app, 'bob@example.com', 'Bob')
      expect(bob.orgId).not.toBe(alice.orgId)
      const bobMe = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: bob.cookie },
      })
      expect(bobMe.statusCode).toBe(200)
      expect((bobMe.json() as SessionUser).user.id).toBe(bob.id)
      expect((bobMe.json() as SessionUser).org.id).toBe(bob.orgId)

      // Device: never listed for B; cannot be used to create a conversation.
      const bobDevices = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: bob.cookie },
      })
      expect(bobDevices.statusCode).toBe(200)
      expect(bobDevices.json()).toEqual([])
      const crossDevice = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: bob.cookie },
        payload: { deviceId: aliceDevice.id, harness: 'mock' },
      })
      expect(crossDevice.statusCode).toBe(404)

      // Conversation: every route is a 404 (another org's row looks missing).
      const bobConversations = await app.inject({
        method: 'GET',
        url: '/api/conversations',
        headers: { cookie: bob.cookie },
      })
      expect(bobConversations.json()).toEqual([])
      for (const url of [
        `/api/conversations/${aliceConversation.id}`,
        `/api/conversations/${aliceConversation.id}/messages`,
      ]) {
        const res = await app.inject({ method: 'GET', url, headers: { cookie: bob.cookie } })
        expect(res.statusCode).toBe(404)
      }
      const crossPrompt = await app.inject({
        method: 'POST',
        url: `/api/conversations/${aliceConversation.id}/prompt`,
        headers: { cookie: bob.cookie },
        payload: { text: 'steal this' },
      })
      expect(crossPrompt.statusCode).toBe(404)
      const crossPermission = await app.inject({
        method: 'POST',
        url: `/api/conversations/${aliceConversation.id}/permissions/perm-1`,
        headers: { cookie: bob.cookie },
        payload: { optionId: 'allow' },
      })
      expect(crossPermission.statusCode).toBe(404)
      const crossCancel = await app.inject({
        method: 'POST',
        url: `/api/conversations/${aliceConversation.id}/cancel`,
        headers: { cookie: bob.cookie },
      })
      expect(crossCancel.statusCode).toBe(404)
      const crossEvents = await fetch(
        `${baseUrl}/api/conversations/${aliceConversation.id}/events`,
        { headers: { cookie: bob.cookie } },
      )
      expect(crossEvents.status).toBe(404)
      await crossEvents.body?.cancel()

      // Usage: A's conversation is invisible; B's own aggregate is empty.
      const crossUsage = await app.inject({
        method: 'GET',
        url: `/api/usage?conversationId=${aliceConversation.id}`,
        headers: { cookie: bob.cookie },
      })
      expect(crossUsage.statusCode).toBe(404)
      expect(await getUsage(app, bob)).toEqual(ZERO_USAGE)

      // Terminal: upgrade refused for both B and anonymous clients.
      expect(await terminalHandshakeError(port, aliceDevice.id, bob.cookie)).toContain('404')

      // Database: A's rows exist once; B has none; nothing is shared.
      expect(await countRows(db, 'SELECT COUNT(*) AS n FROM users')).toBe(2)
      expect(await countRows(db, 'SELECT COUNT(*) AS n FROM orgs')).toBe(2)
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM devices WHERE org_id = $1', alice.orgId),
      ).toBe(1)
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM devices WHERE org_id = $1', bob.orgId),
      ).toBe(0)
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM conversations WHERE org_id = $1', alice.orgId),
      ).toBe(1)
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM conversations WHERE org_id = $1', bob.orgId),
      ).toBe(0)
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM usage_events WHERE org_id = $1', alice.orgId),
      ).toBe(1)
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM usage_events WHERE org_id = $1', bob.orgId),
      ).toBe(0)
      expect(await countRows(db, 'SELECT COUNT(*) AS n FROM messages')).toBe(2)
      expect(
        await countRows(
          db,
          'SELECT COUNT(*) AS n FROM messages WHERE conversation_id = $1',
          aliceConversation.id,
        ),
      ).toBe(2)
      expect(
        await countRows(
          db,
          'SELECT COUNT(*) AS n FROM messages WHERE conversation_id NOT IN (SELECT id FROM conversations WHERE org_id = $1)',
          alice.orgId,
        ),
      ).toBe(0)

      // B's rejected writes left no trace in A's conversation.
      expect((await listMessages(app, alice, aliceConversation.id)).map((m) => m.role)).toEqual([
        'user',
        'assistant',
      ])
      expect(await getUsage(app, alice)).toEqual({ ...MOCK_USAGE, contextUsed: 0 })

      // Isolation must not over-block: B can still create and read its own data.
      const bobDevice = await addDevice(app, bob, 'bob-pc')
      const bobConversation = await createConversation(app, bob, bobDevice.id)
      expect(bobConversation.orgId).toBe(bob.orgId)
      const bobList = await app.inject({
        method: 'GET',
        url: '/api/conversations',
        headers: { cookie: bob.cookie },
      })
      expect((bobList.json() as Conversation[]).map((item) => item.id)).toEqual([
        bobConversation.id,
      ])

      // A never sees B's device/conversation (and vice versa).
      const aliceDevices = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
      })
      expect((aliceDevices.json() as Device[]).map((item) => item.id)).toEqual([aliceDevice.id])
      const aliceConversations = await app.inject({
        method: 'GET',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
      })
      expect((aliceConversations.json() as Conversation[]).map((item) => item.id)).toEqual([
        aliceConversation.id,
      ])
    },
  )

  it(
    'user A can open a local terminal on their own device',
    { timeout: 20000 },
    async () => {
      const saved = saveEnv(['MOREHELM_ALLOW_LOCAL_TERMINAL', 'MOREHELM_WORKSPACE_ROOT'])
      process.env.MOREHELM_ALLOW_LOCAL_TERMINAL = '1'
      process.env.MOREHELM_WORKSPACE_ROOT = process.cwd()
      try {
        const alice = await registerUser(app, 'alice@example.com', 'Alice')
        const device = await addDevice(app, alice, 'alice-mac')
        const terminal = await openTerminal(port, device.id, alice.cookie)
        try {
          terminal.ws.send(JSON.stringify({ type: 'resize', cols: 200, rows: 50 }))
          terminal.ws.send(JSON.stringify({ type: 'input', data: 'pwd\n' }))
          const cwd = process.cwd()
          await waitFor(() => outputText(terminal.frames).includes(cwd) || undefined, 15000)
          expect(terminal.frames.every((frame) => ['output', 'exit', 'error'].includes(frame.type))).toBe(
            true,
          )
        } finally {
          terminal.ws.close()
        }
      } finally {
        restoreEnv(saved)
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Remote (open-terminal) devices: token redaction + two-user isolation     */
  /* ----------------------------------------------------------------------- */

  it('remote devices: registration exposes baseUrl + hasToken and never the token', async () => {
    const upstream = await startFakeOpenTerminal()
    try {
      const alice = await registerUser(app, 'alice@example.com', 'Alice')
      const local = await addDevice(app, alice, 'alice-mac')
      // Local devices keep the original response shape (no config/token keys).
      expect(local).not.toHaveProperty('config')
      expect(local).not.toHaveProperty('hasToken')

      const created = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
        payload: {
          name: 'studio box',
          kind: 'open-terminal',
          baseUrl: `${upstream.baseUrl}/`,
          token: upstream.token,
        },
      })
      expect(created.statusCode).toBe(200)
      const device = created.json() as Device
      expect(device).toMatchObject({
        name: 'studio box',
        kind: 'open-terminal',
        orgId: alice.orgId,
        status: 'unknown',
        config: { baseUrl: upstream.baseUrl },
        hasToken: true,
        capabilities: {
          terminal: true,
          files: true,
          browser: true,
          desktop: true,
          harnesses: [],
        },
      })
      expect(device).not.toHaveProperty('token')
      expect(created.body).not.toContain(upstream.token)

      // Listing devices redacts the token too.
      const listed = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.body).not.toContain(upstream.token)
      const listedDevice = (listed.json() as Device[]).find((item) => item.id === device.id)
      expect(listedDevice?.config).toEqual({ baseUrl: upstream.baseUrl })
      expect(listedDevice?.hasToken).toBe(true)

      // Only versioned ciphertext is persisted server-side; neither it nor
      // the plaintext token is exposed by the registration/list responses.
      const stored = await db.get<{ config_json: string | null }>(
        'SELECT config_json FROM devices WHERE id = $1',
        [device.id],
      )
      expect(stored?.config_json).not.toContain(upstream.token)
      const storedConfig = JSON.parse(stored?.config_json ?? '{}') as Record<string, unknown>
      expect(storedConfig).toMatchObject({
        baseUrl: upstream.baseUrl,
        tokenCiphertext: expect.stringMatching(/^v1\./),
      })
      expect(storedConfig).not.toHaveProperty('token')
      expect(created.body).not.toContain(String(storedConfig.tokenCiphertext))
      expect(listed.body).not.toContain(String(storedConfig.tokenCiphertext))

      // …and the upstream is only contacted with the authorization header.
      const files = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/files?path=${encodeURIComponent(FAKE_REMOTE_DIR)}`,
        headers: { cookie: alice.cookie },
      })
      expect(files.statusCode).toBe(200)
      expect(upstream.requests.some((request) => request.startsWith('GET /files/list'))).toBe(true)
      expect(files.body).not.toContain(upstream.token)
    } finally {
      await upstream.close()
    }
  })

  it('remote devices: the owner browses files, another user gets 404', async () => {
    const upstream = await startFakeOpenTerminal()
    try {
      const alice = await registerUser(app, 'alice@example.com', 'Alice')
      const bob = await registerUser(app, 'bob@example.com', 'Bob')
      expect(bob.orgId).not.toBe(alice.orgId)

      const device = await addRemoteDevice(app, alice, upstream)
      const filesUrl = `/api/devices/${device.id}/files?path=${encodeURIComponent(FAKE_REMOTE_DIR)}`
      const contentUrl = `/api/devices/${device.id}/files/content?path=${encodeURIComponent(FAKE_REMOTE_FILE)}`

      // Owner: both file routes are proxied to the device.
      const files = await app.inject({
        method: 'GET',
        url: filesUrl,
        headers: { cookie: alice.cookie },
      })
      expect(files.statusCode).toBe(200)
      expect(files.json()).toMatchObject({
        path: FAKE_REMOTE_DIR,
        entries: [
          {
            name: 'notes.txt',
            path: FAKE_REMOTE_FILE,
            type: 'file',
            size: FAKE_REMOTE_CONTENT.length,
          },
          { name: 'projects', path: `${FAKE_REMOTE_DIR}/projects`, type: 'directory' },
        ],
      })
      expect(files.body).not.toContain(upstream.token)

      const content = await app.inject({
        method: 'GET',
        url: contentUrl,
        headers: { cookie: alice.cookie },
      })
      expect(content.statusCode).toBe(200)
      expect(content.json()).toMatchObject({ path: FAKE_REMOTE_FILE, content: FAKE_REMOTE_CONTENT })
      expect(content.body).not.toContain(upstream.token)

      // Another user: device is invisible (empty list) and every file route is
      // a 404, indistinguishable from a missing device — never 401 or data.
      const bobDevices = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: bob.cookie },
      })
      expect(bobDevices.statusCode).toBe(200)
      expect(bobDevices.json()).toEqual([])
      for (const url of [filesUrl, contentUrl]) {
        const foreign = await app.inject({
          method: 'GET',
          url,
          headers: { cookie: bob.cookie },
        })
        expect(foreign.statusCode).toBe(404)
        expect(foreign.body).not.toContain(FAKE_REMOTE_CONTENT)

        const anonymous = await app.inject({ method: 'GET', url })
        expect(anonymous.statusCode).toBe(401)
      }

      // B cannot bind a conversation to A's remote device either.
      const crossConversation = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: bob.cookie },
        payload: { deviceId: device.id, harness: 'mock' },
      })
      expect(crossConversation.statusCode).toBe(404)

      // Files are only proxied for configured open-terminal devices…
      const local = await addDevice(app, alice, 'alice-mac')
      const localFiles = await app.inject({
        method: 'GET',
        url: `/api/devices/${local.id}/files`,
        headers: { cookie: alice.cookie },
      })
      expect(localFiles.statusCode).toBe(400)
      expect((localFiles.json() as { error: string }).error).toMatch(/open-terminal/i)

      const unconfigured = await addRemoteDevice(app, alice, null, 'later box')
      const unconfiguredFiles = await app.inject({
        method: 'GET',
        url: `/api/devices/${unconfigured.id}/files`,
        headers: { cookie: alice.cookie },
      })
      expect(unconfiguredFiles.statusCode).toBe(400)

      // …and B cannot probe an unconfigured remote device either.
      const crossUnconfigured = await app.inject({
        method: 'GET',
        url: `/api/devices/${unconfigured.id}/files`,
        headers: { cookie: bob.cookie },
      })
      expect(crossUnconfigured.statusCode).toBe(404)

      // Database: every device row belongs to A's org; B has none.
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM devices WHERE org_id = $1', alice.orgId),
      ).toBe(3)
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM devices WHERE org_id = $1', bob.orgId),
      ).toBe(0)
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM conversations WHERE org_id = $1', bob.orgId),
      ).toBe(0)
    } finally {
      await upstream.close()
    }
  })

  it(
    'remote devices: the terminal upgrade is refused for another user',
    { timeout: 20000 },
    async () => {
      const upstream = await startFakeOpenTerminal()
      try {
        const alice = await registerUser(app, 'alice@example.com', 'Alice')
        const bob = await registerUser(app, 'bob@example.com', 'Bob')
        const device = await addRemoteDevice(app, alice, upstream)

        // Rejected before the WebSocket upgrade, so no remote shell is created.
        expect(await terminalHandshakeError(port, device.id, bob.cookie)).toContain('404')
        expect(await terminalHandshakeError(port, device.id)).toContain('401')
        expect(await terminalHandshakeError(port, 'no-such-device', alice.cookie)).toContain('404')

        // The owner does get a socket: the fake upstream has no terminal API,
        // so the adapter reports the upstream failure as an error frame.
        const terminal = await openTerminal(port, device.id, alice.cookie)
        try {
          const errorFrame = await waitFor(
            () => terminal.frames.find((frame) => frame.type === 'error'),
            10000,
          )
          expect(errorFrame.type).toBe('error')
          expect((errorFrame as Extract<TerminalServerFrame, { type: 'error' }>).message).toMatch(
            /open-terminal/i,
          )
        } finally {
          terminal.ws.close()
        }
      } finally {
        await upstream.close()
      }
    },
  )

  it(
    'live desktop stream: the owner streams JPEG regions, acks force h264:false and the upstream closes',
    { timeout: 20000 },
    async () => {
      const upstream = await startFakeOpenTerminal()
      try {
        const alice = await registerUser(app, 'alice@example.com', 'Alice')
        const device = await addRemoteDevice(app, alice, upstream)
        const viewer = await openDesktopStream(port, device.id, alice.cookie)
        try {
          // The proxy authenticates to the device with its token, as the first
          // frame and never in the URL (the upgrade path carries no query).
          await waitFor(() => upstream.streamAuthFrames[0], 10000)
          expect(upstream.streamAuthFrames).toEqual([
            { type: 'auth', token: upstream.token },
          ])
          expect(upstream.streamUpgrades).toEqual(['/desktop/stream'])

          // Binary region packets are relayed to the viewer unchanged.
          const packet = desktopRegionPacket()
          upstream.broadcastStream(packet)
          await waitFor(() => viewer.binaryFrames[0], 10000)
          expect(viewer.binaryFrames[0]?.equals(packet)).toBe(true)

          // A viewer acknowledgement asking for H.264 is rewritten to
          // h264:false, keeping the device on JPEG regions.
          viewer.ws.send(JSON.stringify({ type: 'frameAck', window: 2, h264: true }))
          await waitFor(
            () => upstream.streamInputFrames.find((frame) => frame.type === 'frameAck'),
            10000,
          )
          expect(upstream.streamInputFrames).toContainEqual({
            type: 'frameAck',
            window: 2,
            h264: false,
          })
          // Nothing the browser received ever contains the device token.
          expect(viewer.textFrames.join('')).not.toContain(upstream.token)
        } finally {
          viewer.ws.close()
        }

        // Closing the pane tears the upstream stream socket down.
        await waitFor(() => (upstream.openStreamSockets() === 0 ? true : undefined), 10000)
      } finally {
        await upstream.close()
      }
    },
  )

  it('live desktop stream: 401/404/400 before the upgrade and never contacts the device', async () => {
    const upstream = await startFakeOpenTerminal()
    try {
      const alice = await registerUser(app, 'alice@example.com', 'Alice')
      const bob = await registerUser(app, 'bob@example.com', 'Bob')
      const device = await addRemoteDevice(app, alice, upstream)
      const local = await addDevice(app, alice, 'alice-mac')
      const unconfigured = await addRemoteDevice(app, alice, null, 'later box')
      const upgradesBefore = upstream.streamUpgrades.length

      expect(await desktopStreamHandshakeError(port, device.id)).toContain('401')
      expect(await desktopStreamHandshakeError(port, device.id, bob.cookie)).toContain('404')
      expect(
        await desktopStreamHandshakeError(port, 'no-such-device', alice.cookie),
      ).toContain('404')
      expect(await desktopStreamHandshakeError(port, local.id, alice.cookie)).toContain('400')
      expect(await desktopStreamHandshakeError(port, unconfigured.id, alice.cookie)).toContain(
        '400',
      )

      // Rejections happen in preValidation: the device is never contacted.
      expect(upstream.streamUpgrades.length).toBe(upgradesBefore)
      expect(upstream.streamAuthFrames).toEqual([])
    } finally {
      await upstream.close()
    }
  })

  /* ----------------------------------------------------------------------- */
  /* SSO: the real OIDC start → callback → session flow                       */
  /* ----------------------------------------------------------------------- */

  it(
    'SSO: the OIDC callback provisions a user, a session and an audit event',
    { timeout: 30000 },
    async () => {
      const provider = new FakeOidcProvider()
      await provider.start()
      const saved = saveOidcEnv()
      const redirectUri = `${baseUrl}/api/auth/oidc/callback`
      try {
        configureOidc(provider, redirectUri)
        provider.email = 'new-sso@example.com'
        provider.name = 'New SSO'

        // 1. The login page can discover SSO; only a state hash goes in a cookie.
        const status = await fetch(`${baseUrl}/api/auth/oidc/status`)
        expect(status.status).toBe(200)
        expect(await status.json()).toEqual({ enabled: true, loginUrl: '/api/auth/oidc/start' })

        const started = await fetch(`${baseUrl}/api/auth/oidc/start`, { redirect: 'manual' })
        expect(started.status).toBe(302)
        const browserCookie = fetchOidcBindingCookie(started)
        expect(browserCookie).toMatch(/^wb_oidc_browser=[0-9a-f]{64}$/)
        expect(started.headers.get('set-cookie')).toContain('HttpOnly')
        expect(started.headers.get('set-cookie')).toContain('SameSite=Lax')
        const authorizeUrl = new URL(started.headers.get('location') ?? 'http://invalid')
        expect(authorizeUrl.origin).toBe(provider.issuer)
        expect(authorizeUrl.pathname).toBe('/authorize')
        expect(authorizeUrl.searchParams.get('client_id')).toBe(OIDC_CLIENT_ID)
        expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(redirectUri)
        expect(authorizeUrl.searchParams.get('response_type')).toBe('code')
        expect(authorizeUrl.searchParams.get('scope')).toBe('openid email profile')
        expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256')
        expect(authorizeUrl.searchParams.get('code_challenge')).toBeTruthy()
        expect(authorizeUrl.searchParams.get('state')).toBeTruthy()
        expect(authorizeUrl.searchParams.get('nonce')).toBeTruthy()
        expect(started.headers.get('location')).not.toContain(OIDC_CLIENT_SECRET)

        // 2. The provider authenticates the user and redirects to the callback.
        const authorized = await fetch(authorizeUrl, { redirect: 'manual' })
        expect(authorized.status).toBe(302)
        const callbackUrl = new URL(authorized.headers.get('location') ?? 'http://invalid')
        expect(`${callbackUrl.origin}${callbackUrl.pathname}`).toBe(redirectUri)
        expect(callbackUrl.searchParams.get('code')).toBeTruthy()
        expect(callbackUrl.searchParams.get('state')).toBe(authorizeUrl.searchParams.get('state'))

        // 3. The callback exchanges the code and issues a real session cookie.
        const callback = await fetch(callbackUrl, {
          redirect: 'manual',
          headers: { cookie: browserCookie },
        })
        expect(callback.status).toBe(302)
        expect(callback.headers.get('location')).toBe('/')
        const cookie = fetchSessionCookie(callback)
        expect(cookie.startsWith('wb_session=')).toBe(true)
        expect(provider.tokenRequests).toBe(1)
        expect(provider.lastCodeVerifier).toBeTruthy()

        const meResponse = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie } })
        expect(meResponse.status).toBe(200)
        const me = (await meResponse.json()) as SessionUser
        expect(me.user.email).toBe('new-sso@example.com')
        expect(me.user.name).toBe('New SSO')
        expect(me.role).toBe('owner')
        expect(me.org.name).toBe("New SSO's workspace")

        // The session is a normal session for authenticated API access.
        const devicesResponse = await fetch(`${baseUrl}/api/devices`, { headers: { cookie } })
        expect(devicesResponse.status).toBe(200)
        expect(await devicesResponse.json()).toEqual([])

        // 4. Provisioning: one user with an SSO-only password hash, one session,
        //    one owner membership, and no leftover login state.
        const userRow = await db.get<{ id: string; password_hash: string }>(
          'SELECT id, password_hash FROM users WHERE email = $1',
          ['new-sso@example.com'],
        )
        expect(userRow?.id).toBe(me.user.id)
        expect(userRow?.password_hash).toBe('oidc$sso-only')
        expect(await countRows(db, 'SELECT COUNT(*) AS n FROM users')).toBe(1)
        expect(await countRows(db, 'SELECT COUNT(*) AS n FROM sessions')).toBe(1)
        expect(await countRows(db, 'SELECT COUNT(*) AS n FROM oidc_states')).toBe(0)
        expect(
          await countRows(
            db,
            'SELECT COUNT(*) AS n FROM memberships WHERE org_id = $1 AND role = $2',
            me.org.id,
            'owner',
          ),
        ).toBe(1)

        // 5. The login is audited in the new user's org, without secrets.
        const audit = await fetchAudit(baseUrl, cookie)
        expect(audit.status).toBe(200)
        const oidcEvent = audit.body.events.find((event) => event.action === AUDIT_ACTIONS.oidcLogin)
        expect(oidcEvent).toBeDefined()
        expect(oidcEvent?.orgId).toBe(me.org.id)
        expect(oidcEvent?.actorUserId).toBe(me.user.id)
        expect(oidcEvent?.actorEmail).toBe('new-sso@example.com')
        expect(oidcEvent?.metadata).toMatchObject({
          email: 'new-sso@example.com',
          issuer: provider.issuer,
          subject: 'sub-new-sso@example.com',
          provisioned: true,
        })
        expect(audit.raw).not.toContain(OIDC_CLIENT_SECRET)
        // The session token is stored hashed and never written to the audit log.
        expect(audit.raw).not.toContain(cookie.slice('wb_session='.length))

        // 6. SSO-only accounts cannot sign in with a password; the failed
        //    attempt is audited without the submitted password.
        const passwordLogin = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email: 'new-sso@example.com', password: 'wrong-password-e2e' },
        })
        expect(passwordLogin.statusCode).toBe(401)
        const afterFailure = await fetchAudit(baseUrl, cookie)
        const failedEvent = afterFailure.body.events.find(
          (event) => event.action === AUDIT_ACTIONS.loginFailed,
        )
        expect(failedEvent?.metadata).toEqual({ email: 'new-sso@example.com' })
        expect(afterFailure.raw).not.toContain('wrong-password-e2e')

        // 7. Replaying the callback fails closed: the state was single-use.
        const replay = await fetch(callbackUrl, {
          redirect: 'manual',
          headers: { cookie: browserCookie },
        })
        expect(replay.status).toBe(302)
        expect(replay.headers.get('location')).toBe('/?sso_error=sso_invalid_state')
        expect(fetchSessionCookie(replay)).toBe('')
        expect(provider.tokenRequests).toBe(1)

        // 8. A second SSO login reuses the account and org (no duplicate).
        const secondStart = await fetch(`${baseUrl}/api/auth/oidc/start`, { redirect: 'manual' })
        const secondBrowserCookie = fetchOidcBindingCookie(secondStart)
        expect(secondBrowserCookie).toMatch(/^wb_oidc_browser=[0-9a-f]{64}$/)
        const secondAuthorize = new URL(secondStart.headers.get('location') ?? 'http://invalid')
        const secondAuthorized = await fetch(secondAuthorize, { redirect: 'manual' })
        const secondCallbackUrl = new URL(secondAuthorized.headers.get('location') ?? 'http://invalid')
        const secondCallback = await fetch(secondCallbackUrl, {
          redirect: 'manual',
          headers: { cookie: secondBrowserCookie },
        })
        expect(secondCallback.status).toBe(302)
        const secondCookie = fetchSessionCookie(secondCallback)
        const secondMe = (await (
          await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: secondCookie } })
        ).json()) as SessionUser
        expect(secondMe.user.id).toBe(me.user.id)
        expect(secondMe.org.id).toBe(me.org.id)
        expect(await countRows(db, 'SELECT COUNT(*) AS n FROM users')).toBe(1)
        expect(await countRows(db, 'SELECT COUNT(*) AS n FROM sessions')).toBe(2)
        expect(provider.tokenRequests).toBe(2)

        const secondAudit = await fetchAudit(baseUrl, secondCookie)
        const oidcEvents = secondAudit.body.events.filter(
          (event) => event.action === AUDIT_ACTIONS.oidcLogin,
        )
        expect(oidcEvents).toHaveLength(2)
        expect(oidcEvents[0]?.metadata).toMatchObject({ provisioned: false })
        expect(oidcEvents[1]?.metadata).toMatchObject({ provisioned: true })
      } finally {
        await provider.stop()
        restoreOidcEnv(saved)
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Audit log: role gate + org isolation                                     */
  /* ----------------------------------------------------------------------- */

  it(
    'audit log: owners and admins read it, members are forbidden, and it is org scoped',
    { timeout: 25000 },
    async () => {
      const owner = await registerUser(app, 'audit-owner@example.com', 'Audit Owner')
      const device = await addDevice(app, owner, 'audit-box')
      const conversation = await createConversation(app, owner, device.id)
      await runMockTurn(app, baseUrl, owner, conversation.id, 'audit me')

      const outsider = await registerUser(app, 'audit-outsider@example.com', 'Outsider')

      // No invite API in this slice: move the second account into the owner's
      // org as a `member` directly in the database.
      const member = await registerUser(app, 'audit-member@example.com', 'Audit Member')
      await db.run('DELETE FROM memberships WHERE user_id = $1', [member.id])
      await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        owner.orgId,
        member.id,
        'member',
      ])

      // Anonymous callers get 401.
      expect((await fetch(`${baseUrl}/api/audit`)).status).toBe(401)

      // The owner reads the whole org log.
      const ownerAudit = await fetchAudit(baseUrl, owner.cookie)
      expect(ownerAudit.status).toBe(200)
      expect(ownerAudit.body.events.length).toBeGreaterThanOrEqual(4)
      expect(ownerAudit.body.events.every((event) => event.orgId === owner.orgId)).toBe(true)
      expect(ownerAudit.body.events.map((event) => event.action)).toEqual(
        expect.arrayContaining([
          AUDIT_ACTIONS.register,
          AUDIT_ACTIONS.deviceCreate,
          AUDIT_ACTIONS.conversationCreate,
          AUDIT_ACTIONS.chatPrompt,
        ]),
      )
      const deviceEvent = ownerAudit.body.events.find(
        (event) => event.action === AUDIT_ACTIONS.deviceCreate,
      )
      expect(deviceEvent).toMatchObject({
        orgId: owner.orgId,
        actorUserId: owner.id,
        actorEmail: 'audit-owner@example.com',
        targetType: 'device',
        targetId: device.id,
        metadata: { name: 'audit-box', kind: 'local' },
      })

      // A member of the same org is forbidden (role from the org membership).
      const asMember = await fetchAudit(baseUrl, member.cookie)
      expect(asMember.status).toBe(403)
      expect((JSON.parse(asMember.raw) as { error: string }).error).toMatch(/owner|admin/i)

      // Promote to admin: the same org log becomes readable, including the
      // owner's events.
      await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
        'admin',
        owner.orgId,
        member.id,
      ])
      const asAdmin = await fetchAudit(baseUrl, member.cookie)
      expect(asAdmin.status).toBe(200)
      expect(asAdmin.body.events.every((event) => event.orgId === owner.orgId)).toBe(true)
      expect(
        asAdmin.body.events.some(
          (event) =>
            event.action === AUDIT_ACTIONS.deviceCreate && event.actorEmail === owner.email,
        ),
      ).toBe(true)

      // Another org can read its own log only: no owner events, no owner data.
      const outsiderAudit = await fetchAudit(baseUrl, outsider.cookie)
      expect(outsiderAudit.status).toBe(200)
      expect(outsiderAudit.body.events.length).toBeGreaterThan(0)
      expect(outsiderAudit.body.events.every((event) => event.orgId === outsider.orgId)).toBe(true)
      expect(outsiderAudit.body.events.some((event) => event.action === AUDIT_ACTIONS.deviceCreate)).toBe(
        false,
      )
      expect(outsiderAudit.body.events.some((event) => event.actorEmail === owner.email)).toBe(false)
      expect(outsiderAudit.raw).not.toContain('audit-box')
      expect(outsiderAudit.raw).not.toContain(conversation.id)

      // Database-level: no audit row crosses the org boundary.
      expect(
        await countRows(
          db,
          'SELECT COUNT(*) AS n FROM audit_events WHERE org_id = $1 AND actor_user_id = $2',
          outsider.orgId,
          owner.id,
        ),
      ).toBe(0)
      expect(
        await countRows(
          db,
          'SELECT COUNT(*) AS n FROM audit_events WHERE org_id = $1 AND target_id = $2',
          outsider.orgId,
          device.id,
        ),
      ).toBe(0)
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Workspace links: CRUD, RBAC, org isolation and the audit trail           */
  /* ----------------------------------------------------------------------- */

  it(
    'workspace links: CRUD, RBAC, org isolation and audit through the real app',
    { timeout: 25000 },
    async () => {
      const owner = await registerUser(app, 'ws-owner@example.com', 'Workspace Owner')
      const outsider = await registerUser(app, 'ws-outsider@example.com', 'Workspace Outsider')

      const createLink = (user: TestUser, payload: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/workspaces',
          headers: { cookie: user.cookie },
          payload,
        })
      const updateLink = (user: TestUser, id: string, payload: Record<string, unknown>) =>
        app.inject({
          method: 'PUT',
          url: `/api/workspaces/${id}`,
          headers: { cookie: user.cookie },
          payload,
        })
      const deleteLink = (user: TestUser, id: string) =>
        app.inject({
          method: 'DELETE',
          url: `/api/workspaces/${id}`,
          headers: { cookie: user.cookie },
        })
      const listLinks = (user: TestUser) =>
        app.inject({ method: 'GET', url: '/api/workspaces', headers: { cookie: user.cookie } })

      // Anonymous callers never see or change the registry.
      expect((await app.inject({ method: 'GET', url: '/api/workspaces' })).statusCode).toBe(401)
      expect(
        (await app.inject({ method: 'POST', url: '/api/workspaces', payload: { name: 'x' } }))
          .statusCode,
      ).toBe(401)

      // The owner registers one org-shared and one personal link.
      const shared = await createLink(owner, {
        name: 'Team OpenChamber',
        kind: 'openchamber',
        url: 'https://openchamber.example.com/',
        scope: 'org',
      })
      expect(shared.statusCode).toBe(200)
      const sharedLink = shared.json() as Workspace
      expect(sharedLink).toMatchObject({
        orgId: owner.orgId,
        ownerUserId: null,
        name: 'Team OpenChamber',
        kind: 'openchamber',
        url: 'https://openchamber.example.com/',
        createdBy: owner.id,
      })
      // The response is a link only: no credential-looking field anywhere.
      expect(shared.body).not.toMatch(/password|token|secret/i)

      const personal = await createLink(owner, {
        name: 'My Open Terminal',
        kind: 'open-terminal',
        url: 'http://127.0.0.1:18080/',
        scope: 'user',
      })
      expect(personal.statusCode).toBe(200)
      const personalLink = personal.json() as Workspace
      expect(personalLink.ownerUserId).toBe(owner.id)

      // The owner sees both; another org sees nothing of it.
      const ownerList = await listLinks(owner)
      expect(ownerList.statusCode).toBe(200)
      expect((ownerList.json() as { workspaces: Workspace[] }).workspaces).toHaveLength(2)
      const outsiderList = await listLinks(outsider)
      expect(outsiderList.statusCode).toBe(200)
      expect((outsiderList.json() as { workspaces: Workspace[] }).workspaces).toEqual([])

      // Foreign ids are indistinguishable from missing ones and are unchanged.
      expect((await updateLink(outsider, sharedLink.id, { name: 'hijack' })).statusCode).toBe(404)
      expect((await deleteLink(outsider, sharedLink.id)).statusCode).toBe(404)
      expect(
        await countRows(
          db,
          'SELECT COUNT(*) AS n FROM workspaces WHERE id = $1 AND org_id = $2 AND name = $3',
          sharedLink.id,
          outsider.orgId,
          'Team OpenChamber',
        ),
      ).toBe(0)

      // A URL that would store a credential is refused, and nothing leaks in
      // through the name/kind/scope fields either.
      for (const url of [
        'https://user:secret@example.com/',
        'https://example.com/?token=abc',
        'https://example.com/?api_key=abc',
        'javascript:alert(1)',
      ]) {
        const rejected = await createLink(owner, {
          name: 'bad',
          kind: 'openchamber',
          url,
          scope: 'org',
        })
        expect(rejected.statusCode, url).toBe(400)
      }
      expect(
        ((await listLinks(owner)).json() as { workspaces: Workspace[] }).workspaces,
      ).toHaveLength(2)

      // A member of the org sees the shared link (not the owner's personal one)
      // and can neither create nor edit another member's link.
      const member = await registerUser(app, 'ws-member@example.com', 'Workspace Member')
      await db.run('DELETE FROM memberships WHERE user_id = $1', [member.id])
      await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        owner.orgId,
        member.id,
        'member',
      ])
      const memberList = (await listLinks(member)).json() as { workspaces: Workspace[] }
      expect(memberList.workspaces.map((workspace) => workspace.id)).toEqual([sharedLink.id])
      expect(
        (
          await createLink(member, {
            name: 'Member link',
            kind: 'open-terminal',
            url: 'https://member.example.com/',
            scope: 'user',
          })
        ).statusCode,
      ).toBe(403)
      expect((await updateLink(member, sharedLink.id, { name: 'nope' })).statusCode).toBe(403)
      expect((await deleteLink(member, sharedLink.id)).statusCode).toBe(403)

      // ...but may change a personal link seeded as theirs (owner/admin rule is
      // covered by the isolated route suite; here the real app proves the path).
      const seededId = 'e2e-member-personal'
      await db.run(
        `INSERT INTO workspaces
           (id, org_id, owner_user_id, name, kind, url, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          seededId,
          owner.orgId,
          member.id,
          'Member terminal',
          'open-terminal',
          'https://m.example.com/',
          member.id,
          new Date().toISOString(),
        ],
      )
      expect(
        (await updateLink(member, seededId, { name: 'Member terminal v2' })).statusCode,
      ).toBe(200)

      // The owner (owner role in its own org) edits and deletes a link.
      expect(
        (await updateLink(owner, sharedLink.id, { url: 'https://openchamber.example.com/v2' }))
          .statusCode,
      ).toBe(200)
      expect((await deleteLink(owner, personalLink.id)).statusCode).toBe(200)

      // The create/update/delete events are audited with the workspace as target.
      const audit = await fetchAudit(baseUrl, owner.cookie)
      expect(audit.status).toBe(200)
      const workspaceEvents = audit.body.events.filter((event) =>
        event.action.startsWith('workspace.'),
      )
      expect(workspaceEvents.map((event) => event.action)).toEqual(
        expect.arrayContaining([
          AUDIT_ACTIONS.workspaceCreate,
          AUDIT_ACTIONS.workspaceUpdate,
          AUDIT_ACTIONS.workspaceDelete,
        ]),
      )
      for (const event of workspaceEvents) {
        expect(event.orgId).toBe(owner.orgId)
        expect(event.targetType).toBe('workspace')
      }
      expect(workspaceEvents.map((event) => event.actorUserId)).toContain(owner.id)
      expect(audit.raw).not.toMatch(/password|secret|user:secret/i)

      // Another org's audit never shows these events, and no row crosses orgs.
      const outsiderAudit = await fetchAudit(baseUrl, outsider.cookie)
      expect(outsiderAudit.body.events.some((event) => event.action.startsWith('workspace.'))).toBe(
        false,
      )
      expect(
        await countRows(
          db,
          'SELECT COUNT(*) AS n FROM workspaces WHERE org_id = $1',
          outsider.orgId,
        ),
      ).toBe(0)
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Audit log: no secrets in the stored events                               */
  /* ----------------------------------------------------------------------- */

  it(
    'audit log: never records passwords, device tokens, session tokens or prompt text',
    { timeout: 25000 },
    async () => {
      const upstream = await startFakeOpenTerminal()
      const promptText = 'TOP-SECRET-PROMPT-7f3c'
      // Matches the password `registerUser` uses below.
      const registrationPassword = 'password12345'
      const failedLoginPassword = 'wrong-login-password-e2e'
      try {
        const user = await registerUser(app, 'secret-audit@example.com', 'Secret Audit')
        expect(user.cookie.startsWith('wb_session=')).toBe(true)
        const sessionToken = user.cookie.slice('wb_session='.length)

        // A remote device carries a bearer token; a chat prompt carries text.
        const remote = await addRemoteDevice(app, user, upstream)
        const device = await addDevice(app, user, 'secret-local')
        const conversation = await createConversation(app, user, device.id)
        await runMockTurn(app, baseUrl, user, conversation.id, promptText)

        // A failed login adds an `auth.login_failed` row too.
        const failedLogin = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email: 'secret-audit@example.com', password: failedLoginPassword },
        })
        expect(failedLogin.statusCode).toBe(401)

        // The API response never contains any of the secrets.
        const audit = await fetchAudit(baseUrl, user.cookie)
        expect(audit.status).toBe(200)
        expect(audit.body.events.length).toBeGreaterThanOrEqual(6)
        for (const secret of [
          upstream.token,
          sessionToken,
          registrationPassword,
          failedLoginPassword,
          promptText,
        ]) {
          expect(audit.raw).not.toContain(secret)
        }

        // …and neither does any stored event: no secret values, no
        // password/token/secret/cookie keys in the metadata JSON.
        const rows = await db.all<{
          action: string
          target_id: string | null
          metadata_json: string | null
        }>(
          `SELECT action, target_id, metadata_json
             FROM audit_events
            WHERE org_id = $1`,
          [user.orgId],
        )
        expect(rows.length).toBeGreaterThanOrEqual(6)
        for (const row of rows) {
          const json = row.metadata_json ?? ''
          for (const secret of [upstream.token, sessionToken, registrationPassword, failedLoginPassword, promptText]) {
            expect(json).not.toContain(secret)
          }
          if (!row.metadata_json) continue
          const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>
          expect(
            Object.keys(metadata).filter((key) => /pass|secret|token|cookie/i.test(key)),
          ).toEqual([])
        }

        // device.create stores only the name/kind (the token stays server-side
        // in devices.config_json, which is not an audit row).
        const remoteEvent = rows.find(
          (row) => row.action === AUDIT_ACTIONS.deviceCreate && row.target_id === remote.id,
        )
        expect(JSON.parse(remoteEvent?.metadata_json ?? '{}')).toEqual({
          name: remote.name,
          kind: 'open-terminal',
        })
        const storedConfig = await db.get<{ config_json: string | null }>(
          'SELECT config_json FROM devices WHERE id = $1',
          [remote.id],
        )
        expect(storedConfig?.config_json).not.toContain(upstream.token)
        const sealedDeviceConfig = JSON.parse(storedConfig?.config_json ?? '{}') as Record<string, unknown>
        expect(sealedDeviceConfig).toMatchObject({
          baseUrl: remote.config?.baseUrl,
          tokenCiphertext: expect.stringMatching(/^v1\./),
        })
        expect(sealedDeviceConfig).not.toHaveProperty('token')
        for (const row of rows) {
          expect(row.metadata_json).not.toContain(String(sealedDeviceConfig.tokenCiphertext))
        }

        // chat.prompt stores the prompt's shape, not its text.
        const promptEvent = rows.find(
          (row) => row.action === AUDIT_ACTIONS.chatPrompt && row.target_id === conversation.id,
        )
        expect(JSON.parse(promptEvent?.metadata_json ?? '{}')).toEqual({
          conversationId: conversation.id,
          harness: 'mock',
          textLength: promptText.length,
        })

        // The failed-login event names the email only.
        const failedEvent = rows.find((row) => row.action === AUDIT_ACTIONS.loginFailed)
        expect(JSON.parse(failedEvent?.metadata_json ?? '{}')).toEqual({
          email: 'secret-audit@example.com',
        })
      } finally {
        await upstream.close()
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Hardening: CSV audit export                                             */
  /* ----------------------------------------------------------------------- */

  it(
    'audit CSV export: owner/admin download it, member and anonymous are refused, rows are org scoped and the export is audited',
    { timeout: 25000 },
    async () => {
      const owner = await registerUser(app, 'csv-owner@example.com', 'Csv Owner')
      await addDevice(app, owner, 'csv-box')
      // A name that needs RFC 4180 escaping (comma + quotes).
      await db.run('UPDATE users SET name = $1 WHERE id = $2', ['Doe, "John"', owner.id])

      const outsider = await registerUser(app, 'csv-outsider@example.com', 'Csv Outsider')
      const member = await registerUser(app, 'csv-member@example.com', 'Csv Member')
      await db.run('DELETE FROM memberships WHERE user_id = $1', [member.id])
      await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        owner.orgId,
        member.id,
        'member',
      ])

      // Anonymous 401, member 403 — and a refused request is not an export.
      expect((await fetchAuditCsv(baseUrl)).status).toBe(401)
      const asMember = await fetchAuditCsv(baseUrl, member.cookie)
      expect(asMember.status).toBe(403)
      expect(asMember.body).toMatch(/owner|admin/i)
      expect(
        await countRows(
          db,
          'SELECT COUNT(*) AS n FROM audit_events WHERE org_id = $1 AND action = $2',
          owner.orgId,
          AUDIT_ACTIONS.auditExport,
        ),
      ).toBe(0)

      // The owner gets an RFC 4180 CSV attachment: header first, CRLF lines,
      // escaped name, the org's own rows.
      const asOwner = await fetchAuditCsv(baseUrl, owner.cookie)
      expect(asOwner.status).toBe(200)
      expect(asOwner.headers.get('content-type') ?? '').toContain('text/csv')
      expect(asOwner.headers.get('content-disposition')).toBe(
        'attachment; filename="audit-export.csv"',
      )
      expect(asOwner.body.startsWith(`${AUDIT_EXPORT_CSV_HEADER}\r\n`)).toBe(true)
      expect(asOwner.body).toContain('"Doe, ""John"""')
      expect(asOwner.body).toContain('csv-box')
      // The export event is written after the query, so it is not in the file.
      expect(asOwner.body).not.toContain(AUDIT_ACTIONS.auditExport)

      // Promoting the member to admin makes the same org log exportable.
      await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
        'admin',
        owner.orgId,
        member.id,
      ])
      const asAdmin = await fetchAuditCsv(baseUrl, member.cookie)
      expect(asAdmin.status).toBe(200)
      expect(asAdmin.body).toContain('csv-box')
      // …including the owner's earlier export event.
      expect(asAdmin.body).toContain(AUDIT_ACTIONS.auditExport)
      expect(asAdmin.body).toContain('"Doe, ""John"""')

      // Another org exports its own log only: no owner rows, no owner data.
      const asOutsider = await fetchAuditCsv(baseUrl, outsider.cookie)
      expect(asOutsider.status).toBe(200)
      expect(asOutsider.body).not.toContain('csv-box')
      expect(asOutsider.body).not.toContain(owner.email)
      expect(asOutsider.body).toContain(outsider.email)

      // Each org's successful exports are audited in that org only, with
      // {rowCount, from, to}; the member's 403 attempt wrote nothing.
      const ownerExportRows = await db.all<{
        actor_user_id: string
        metadata_json: string
      }>(
        'SELECT actor_user_id, metadata_json FROM audit_events WHERE action = $1 AND org_id = $2',
        [AUDIT_ACTIONS.auditExport, owner.orgId],
      )
      expect(ownerExportRows).toHaveLength(2)
      expect(new Set(ownerExportRows.map((row) => row.actor_user_id))).toEqual(
        new Set([owner.id, member.id]),
      )
      for (const row of ownerExportRows) {
        const metadata = JSON.parse(row.metadata_json) as {
          rowCount: number
          from: unknown
          to: unknown
        }
        expect(metadata.rowCount).toBeGreaterThan(0)
        expect(metadata.from).toBeNull()
        expect(metadata.to).toBeNull()
      }
      // The outsider's own export is recorded in the outsider's org.
      expect(
        await countRows(
          db,
          'SELECT COUNT(*) AS n FROM audit_events WHERE action = $1 AND org_id = $2',
          AUDIT_ACTIONS.auditExport,
          outsider.orgId,
        ),
      ).toBe(1)
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Hardening: Secure session cookie                                        */
  /* ----------------------------------------------------------------------- */

  it(
    'hardening: the session cookie gains Secure under COOKIE_SECURE=1 and stays HTTP-friendly by default',
    { timeout: 20000 },
    async () => {
      const saved = saveEnv(['COOKIE_SECURE', 'PUBLIC_URL'])
      try {
        delete process.env.COOKIE_SECURE
        delete process.env.PUBLIC_URL
        const plain = await postJson(baseUrl, '/api/auth/register', {
          email: 'cookie-plain@example.com',
          password: 'password12345',
          name: 'Plain Cookie',
        })
        expect(plain.status).toBe(200)
        const plainCookie = plain.headers.get('set-cookie') ?? ''
        expect(plainCookie).toContain('wb_session=')
        expect(plainCookie).toMatch(/HttpOnly/i)
        expect(plainCookie).toMatch(/SameSite=Lax/i)
        expect(plainCookie).not.toMatch(/;\s*Secure/i)

        process.env.COOKIE_SECURE = '1'
        const secure = await postJson(baseUrl, '/api/auth/register', {
          email: 'cookie-secure@example.com',
          password: 'password12345',
          name: 'Secure Cookie',
        })
        expect(secure.status).toBe(200)
        const secureCookie = secure.headers.get('set-cookie') ?? ''
        expect(secureCookie).toContain('wb_session=')
        expect(secureCookie).toMatch(/;\s*Secure/i)
        expect(secureCookie).toMatch(/HttpOnly/i)
        expect(secureCookie).toMatch(/SameSite=Lax/i)
      } finally {
        restoreEnv(saved)
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Hardening: auth rate limiting                                           */
  /* ----------------------------------------------------------------------- */

  it(
    'hardening: auth rate limiting answers 429 with Retry-After and recovers after a reset',
    { timeout: 25000 },
    async () => {
      const saved = saveEnv(['AUTH_RATE_LIMIT_MAX', 'AUTH_RATE_LIMIT_WINDOW_MS'])
      process.env.AUTH_RATE_LIMIT_MAX = '2'
      process.env.AUTH_RATE_LIMIT_WINDOW_MS = '60000'
      resetRateLimits()
      try {
        const first = await postJson(baseUrl, '/api/auth/register', {
          email: 'rl-one@example.com',
          password: 'password12345',
          name: 'Rate One',
        })
        const second = await postJson(baseUrl, '/api/auth/register', {
          email: 'rl-two@example.com',
          password: 'password12345',
          name: 'Rate Two',
        })
        expect([first.status, second.status]).toEqual([200, 200])

        const blocked = await postJson(baseUrl, '/api/auth/register', {
          email: 'rl-three@example.com',
          password: 'password12345',
          name: 'Rate Three',
        })
        expect(blocked.status).toBe(429)
        expect(JSON.parse(blocked.body)).toEqual({
          error: 'too many attempts; try again later',
        })
        const retryAfter = Number(blocked.headers.get('retry-after'))
        expect(Number.isInteger(retryAfter)).toBe(true)
        expect(retryAfter).toBeGreaterThanOrEqual(1)
        // The throttled request never reached the handler: no account was made.
        expect(
          await countRows(
            db,
            'SELECT COUNT(*) AS n FROM users WHERE email = $1',
            'rl-three@example.com',
          ),
        ).toBe(0)

        // Login has its own budget: a failed login is 401, not 429.
        const login = await postJson(baseUrl, '/api/auth/login', {
          email: 'rl-one@example.com',
          password: 'wrong-password',
        })
        expect(login.status).toBe(401)

        // A reset (window rollover / test helper) restores the IP's budget.
        resetRateLimits()
        const afterReset = await postJson(baseUrl, '/api/auth/register', {
          email: 'rl-four@example.com',
          password: 'password12345',
          name: 'Rate Four',
        })
        expect(afterReset.status).toBe(200)
      } finally {
        restoreEnv(saved)
        resetRateLimits()
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Hardening: audit retention                                              */
  /* ----------------------------------------------------------------------- */

  it(
    'hardening: audit retention prunes only rows older than the window',
    { timeout: 20000 },
    async () => {
      const owner = await registerUser(app, 'retention@example.com', 'Retention')
      const dayMs = 24 * 60 * 60 * 1000
      await db.run(
        `INSERT INTO audit_events
           (id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at)
         VALUES ($1, $2, NULL, $3, NULL, NULL, NULL, NULL, $4)`,
        [
          'e2e-retention-old',
          owner.orgId,
          'test.prune_old',
          new Date(Date.now() - 90 * dayMs).toISOString(),
        ],
      )
      await db.run(
        `INSERT INTO audit_events
           (id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at)
         VALUES ($1, $2, NULL, $3, NULL, NULL, NULL, NULL, $4)`,
        [
          'e2e-retention-fresh',
          owner.orgId,
          'test.prune_fresh',
          new Date(Date.now() - 2 * dayMs).toISOString(),
        ],
      )

      // A disabled window (0 = keep everything) is a no-op.
      expect(await pruneAudit(db, 0)).toBe(0)
      // 30 days removes exactly the 90-day-old row, across the whole table.
      expect(await pruneAudit(db, 30)).toBe(1)

      const remaining = await db.all<{ id: string }>('SELECT id FROM audit_events')
      const ids = remaining.map((row) => row.id)
      expect(ids).not.toContain('e2e-retention-old')
      expect(ids).toContain('e2e-retention-fresh')

      // Recent registration rows survive and the log stays readable.
      const audit = await fetchAudit(baseUrl, owner.cookie)
      expect(audit.status).toBe(200)
      expect(audit.body.events.some((event) => event.action === AUDIT_ACTIONS.register)).toBe(true)
      expect(audit.body.events.some((event) => event.action === 'test.prune_old')).toBe(false)
      expect(audit.body.events.some((event) => event.action === 'test.prune_fresh')).toBe(true)
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Member administration: admin create, member RBAC, guards, audit         */
  /* ----------------------------------------------------------------------- */

  it(
    'members: an admin creates a member who signs in, members are refused admin APIs, and the owner/self guards hold',
    { timeout: 40000 },
    async () => {
      /** Call an /api/members route over real HTTP with a session cookie. */
      const membersApi = async (
        cookie: string,
        method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
        path = '',
        body?: unknown,
      ): Promise<{ status: number; body: string }> => {
        const response = await fetch(`${baseUrl}/api/members${path}`, {
          method,
          headers:
            body === undefined ? { cookie } : { cookie, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        return { status: response.status, body: await response.text() }
      }

      /** Sign in over real HTTP and return the `wb_session=…` cookie. */
      const loginAs = async (email: string, password: string): Promise<string> => {
        const response = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password }),
        })
        expect(response.status, `${email} login`).toBe(200)
        return fetchSessionCookie(response)
      }

      // Fresh workspace: Alice is the only member and the only owner.
      const alice = await registerUser(app, 'members-owner@example.com', 'Owner Alice')
      const outsider = await registerUser(app, 'members-outsider@example.com', 'Outsider Olga')

      const membershipRole = async (userId: string): Promise<string | null> => {
        const row = await db.get<{ role: string }>(
          'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
          [alice.orgId, userId],
        )
        return row?.role ?? null
      }

      // Anonymous callers are refused on every member route.
      for (const [method, path] of [
        ['GET', ''],
        ['POST', ''],
        ['PATCH', '/someone'],
        ['DELETE', '/someone'],
      ] as const) {
        const hasBody = method === 'POST' || method === 'PATCH'
        const response = await fetch(`${baseUrl}/api/members${path}`, {
          method,
          headers: hasBody ? { 'content-type': 'application/json' } : {},
          body: hasBody ? '{}' : undefined,
        })
        expect(response.status, `${method} /api/members${path}`).toBe(401)
      }

      // The owner creates an admin over HTTP; the reply is a member, never a secret.
      const createdBob = await membersApi(alice.cookie, 'POST', '', {
        email: 'members-admin@example.com',
        name: 'Admin Bob',
        password: 'admin-password-123',
        role: 'admin',
      })
      expect(createdBob.status).toBe(200)
      const bob = JSON.parse(createdBob.body) as MemberBody
      expect(bob).toMatchObject({
        userId: expect.any(String),
        email: 'members-admin@example.com',
        name: 'Admin Bob',
        role: 'admin',
      })
      expect(Date.parse(bob.createdAt)).not.toBeNaN()
      expect(createdBob.body).not.toMatch(/password|scrypt/i)

      // Bob signs in as an admin of Alice's org (the same session contract as /register).
      const bobCookie = await loginAs('members-admin@example.com', 'admin-password-123')
      const bobMe = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: bobCookie },
      })
      expect(bobMe.statusCode).toBe(200)
      expect(bobMe.json()).toMatchObject({
        user: { id: bob.userId },
        org: { id: alice.orgId },
        role: 'admin',
      })

      // The *admin* (not only the owner) creates a plain member.
      const createdCarol = await membersApi(bobCookie, 'POST', '', {
        email: 'members-carol@example.com',
        name: 'Carol Member',
        password: 'carol-password-123',
        role: 'member',
      })
      expect(createdCarol.status).toBe(200)
      const carol = JSON.parse(createdCarol.body) as MemberBody
      expect(carol.role).toBe('member')

      // The new member signs in and lands in Alice's org with the member role.
      const carolCookie = await loginAs('members-carol@example.com', 'carol-password-123')
      const carolMe = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: carolCookie },
      })
      expect(carolMe.statusCode).toBe(200)
      expect(carolMe.json()).toMatchObject({
        user: { id: carol.userId },
        org: { id: alice.orgId },
        role: 'member',
      })

      // A member is refused every admin surface: member mutations, audit
      // (+ CSV), the quota write and workspace registration. (Reading the
      // member roster itself is allowed — conversation sharing needs a
      // member picker for plain members too.)
      expect((await membersApi(carolCookie, 'GET')).status).toBe(200)
      expect(
        (
          await membersApi(carolCookie, 'POST', '', {
            email: 'sneaky@example.com',
            name: 'Sneaky',
            password: 'sneaky-password-123',
            role: 'admin',
          })
        ).status,
      ).toBe(403)
      expect(
        (await membersApi(carolCookie, 'PATCH', `/${bob.userId}`, { role: 'member' })).status,
      ).toBe(403)
      expect((await membersApi(carolCookie, 'DELETE', `/${bob.userId}`)).status).toBe(403)
      expect((await fetch(`${baseUrl}/api/audit`, { headers: { cookie: carolCookie } })).status).toBe(
        403,
      )
      expect(
        (await fetch(`${baseUrl}/api/audit/export.csv`, { headers: { cookie: carolCookie } }))
          .status,
      ).toBe(403)
      expect(
        (
          await fetch(`${baseUrl}/api/usage/quota`, {
            method: 'PUT',
            headers: { cookie: carolCookie, 'content-type': 'application/json' },
            body: JSON.stringify({ monthlyTokenLimit: 10 }),
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await fetch(`${baseUrl}/api/workspaces`, {
            method: 'POST',
            headers: { cookie: carolCookie, 'content-type': 'application/json' },
            body: JSON.stringify({
              name: 'member link',
              kind: 'openchamber',
              url: 'https://example.com/',
            }),
          })
        ).status,
      ).toBe(403)
      // The refused create added nothing.
      expect(
        await countRows(db, 'SELECT COUNT(*) AS n FROM users WHERE email = $1', 'sneaky@example.com'),
      ).toBe(0)

      // Owner-seat & instance-admin guard (NEW-2): a non-owner org admin cannot
      // modify an owner or instance admin seat (403), and the sole owner cannot
      // demote herself (409).
      const adminDemoteOwner = await membersApi(bobCookie, 'PATCH', `/${alice.id}`, {
        role: 'member',
      })
      expect(adminDemoteOwner.status).toBe(403)
      expect(await membershipRole(alice.id)).toBe('owner')

      const demoteOnlyOwner = await membersApi(alice.cookie, 'PATCH', `/${alice.id}`, {
        role: 'member',
      })
      expect(demoteOnlyOwner.status).toBe(409)
      expect((JSON.parse(demoteOnlyOwner.body) as { error?: string }).error).toBe(
        'the organization must keep at least one owner',
      )
      expect(await membershipRole(alice.id)).toBe('owner')

      // A second owner makes Alice's self-demotion legal; the remaining sole owner
      // (Carol) then cannot demote herself (409), and org admin Bob still gets 403.
      expect(
        (await membersApi(alice.cookie, 'PATCH', `/${carol.userId}`, { role: 'owner' })).status,
      ).toBe(200)
      expect((await membershipRole(carol.userId))).toBe('owner')
      expect(
        (await membersApi(bobCookie, 'PATCH', `/${alice.id}`, { role: 'admin' })).status,
      ).toBe(403)
      expect(
        (await membersApi(alice.cookie, 'PATCH', `/${alice.id}`, { role: 'admin' })).status,
      ).toBe(200)
      expect((await membershipRole(alice.id))).toBe('admin')
      expect(
        (await membersApi(carolCookie, 'PATCH', `/${carol.userId}`, { role: 'member' })).status,
      ).toBe(409)
      expect(
        (await membersApi(bobCookie, 'PATCH', `/${carol.userId}`, { role: 'member' })).status,
      ).toBe(403)
      expect((await membersApi(bobCookie, 'DELETE', `/${carol.userId}`)).status).toBe(403)
      expect((await membershipRole(carol.userId))).toBe('owner')

      // Self-removal is always refused, whatever the role.
      const aliceSelf = await membersApi(alice.cookie, 'DELETE', `/${alice.id}`)
      expect(aliceSelf.status).toBe(400)
      expect((JSON.parse(aliceSelf.body) as { error?: string }).error).toBe(
        'you cannot remove yourself from the organization',
      )
      expect((await membersApi(bobCookie, 'DELETE', `/${bob.userId}`)).status).toBe(400)
      expect(await membershipRole(alice.id)).toBe('admin')
      expect(await membershipRole(bob.userId)).toBe('admin')

      // Removing a member deletes only the membership: the account survives
      // (with its scrypt hash) but can no longer sign in anywhere.
      const createdDave = await membersApi(bobCookie, 'POST', '', {
        email: 'members-dave@example.com',
        name: 'Dave Leaver',
        password: 'dave-password-123',
        role: 'member',
      })
      expect(createdDave.status).toBe(200)
      const dave = JSON.parse(createdDave.body) as MemberBody
      await loginAs('members-dave@example.com', 'dave-password-123')
      const removedDave = await membersApi(bobCookie, 'DELETE', `/${dave.userId}`)
      expect(removedDave.status).toBe(200)
      expect(JSON.parse(removedDave.body)).toEqual({ ok: true })
      expect(
        (
          await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              email: 'members-dave@example.com',
              password: 'dave-password-123',
            }),
          })
        ).status,
      ).toBe(401)
      const daveRow = await db.get<{ password_hash: string }>(
        'SELECT password_hash FROM users WHERE email = $1',
        ['members-dave@example.com'],
      )
      expect(daveRow?.password_hash.startsWith('scrypt$')).toBe(true)
      expect(await membershipRole(dave.userId)).toBeNull()

      // Org isolation: each org lists only its own members, foreign ids are 404
      // (indistinguishable from missing) and creation never crosses orgs.
      const outsiderList = await membersApi(outsider.cookie, 'GET')
      expect(outsiderList.status).toBe(200)
      expect(
        (JSON.parse(outsiderList.body) as { members: MemberBody[] }).members.map(
          (member) => member.userId,
        ),
      ).toEqual([outsider.id])
      expect(
        (await membersApi(outsider.cookie, 'PATCH', `/${alice.id}`, { role: 'member' })).status,
      ).toBe(404)
      expect((await membersApi(outsider.cookie, 'DELETE', `/${bob.userId}`)).status).toBe(404)
      // The owner's org still has exactly Alice, Bob and Carol.
      expect(
        (
          JSON.parse((await membersApi(alice.cookie, 'GET')).body) as { members: MemberBody[] }
        ).members
          .map((member) => member.userId)
          .sort(),
      ).toEqual([alice.id, bob.userId, carol.userId].sort())

      const outsiderCreated = await membersApi(outsider.cookie, 'POST', '', {
        email: 'members-extra@example.com',
        name: 'Extra Member',
        password: 'extra-password-123',
        role: 'member',
      })
      expect(outsiderCreated.status).toBe(200)
      const extra = JSON.parse(outsiderCreated.body) as MemberBody
      const extraMemberships = await db.all<{ org_id: string }>(
        'SELECT org_id FROM memberships WHERE user_id = $1',
        [extra.userId],
      )
      expect(extraMemberships.map((row) => row.org_id)).toEqual([outsider.orgId])

      // The member.create/role/remove events are org scoped, point at the
      // member, and never record a password or hash.
      const audit = await fetchAudit(baseUrl, alice.cookie)
      expect(audit.status).toBe(200)
      const memberEvents = audit.body.events.filter((event) =>
        event.action.startsWith('member.'),
      )
      expect(memberEvents.map((event) => event.action).sort()).toEqual(
        [
          AUDIT_ACTIONS.memberCreate,
          AUDIT_ACTIONS.memberCreate,
          AUDIT_ACTIONS.memberCreate,
          AUDIT_ACTIONS.memberRole,
          AUDIT_ACTIONS.memberRole,
          AUDIT_ACTIONS.memberRemove,
        ].sort(),
      )
      for (const event of memberEvents) {
        expect(event.orgId).toBe(alice.orgId)
        expect(event.targetType).toBe('user')
        expect(event.targetId).toBeTruthy()
        expect(JSON.stringify(event.metadata ?? {})).not.toMatch(/password|hash|scrypt|secret/i)
      }
      expect(memberEvents.map((event) => event.actorUserId)).toEqual(
        expect.arrayContaining([alice.id, bob.userId]),
      )
      expect(audit.raw).not.toMatch(
        /admin-password-123|carol-password-123|dave-password-123|sneaky-password-123/i,
      )
      expect(audit.raw).not.toMatch(/scrypt\$/)

      // Another org's log holds only its own member events (the outsider's
      // create), never Alice's.
      const outsiderAudit = await fetchAudit(baseUrl, outsider.cookie)
      expect(outsiderAudit.status).toBe(200)
      const outsiderMemberEvents = outsiderAudit.body.events.filter((event) =>
        event.action.startsWith('member.'),
      )
      expect(outsiderMemberEvents).toHaveLength(1)
      for (const event of outsiderMemberEvents) {
        expect(event.orgId).toBe(outsider.orgId)
        expect(event.targetId).toBe(extra.userId)
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Instance settings: first-user admin, UI-configured SSO, sealed secret    */
  /* ----------------------------------------------------------------------- */

  it(
    'instance settings: the first user administers SSO from the UI, env-only SSO still works, and the secret never leaks',
    { timeout: 40000 },
    async () => {
      /** Plaintext client secret; must never appear in a body, row or audit log. */
      const UI_CLIENT_SECRET = 'ui-secret-never-leaks-abcdef'
      const saved = saveOidcEnv()

      /** GET/PUT `/api/admin/settings` over real HTTP; the raw body is kept for leak assertions. */
      const settingsApi = async (
        cookie: string | null,
        method: 'GET' | 'PUT',
        body?: unknown,
      ): Promise<{ status: number; body: string }> => {
        const headers: Record<string, string> = {}
        if (cookie) headers.cookie = cookie
        if (body !== undefined) headers['content-type'] = 'application/json'
        const response = await fetch(`${baseUrl}/api/admin/settings`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        return { status: response.status, body: await response.text() }
      }

      /** Parse the documented `{ settings }` envelope. */
      const parseSettings = (text: string): InstanceSettingsView =>
        (JSON.parse(text) as { settings: InstanceSettingsView }).settings

      /** What the login page's SSO button reads. */
      const ssoStatus = async (): Promise<{ enabled: boolean }> =>
        (await (await fetch(`${baseUrl}/api/auth/oidc/status`)).json()) as { enabled: boolean }

      const countSettingsRows = (): Promise<number> =>
        countRows(db, 'SELECT COUNT(*) AS n FROM instance_settings')

      try {
        // Anonymous callers cannot read or change deployment settings.
        expect((await settingsApi(null, 'GET')).status).toBe(401)
        expect((await settingsApi(null, 'PUT', { auditRetentionDays: 1 })).status).toBe(401)

        // The very first account that registers on this deployment is the
        // instance admin — a deployment seat, not an org role.
        const admin = await registerUser(app, 'instance-admin@example.com', 'Instance Admin')
        const seat = await db.get<{ user_id: string }>(
          'SELECT user_id FROM instance_admins WHERE user_id = $1',
          [admin.id],
        )
        expect(seat?.user_id).toBe(admin.id)

        const initial = await settingsApi(admin.cookie, 'GET')
        expect(initial.status).toBe(200)
        const initialSettings = parseSettings(initial.body)
        expect(initialSettings.ssoEnabled).toBe(false)
        expect(initialSettings.oidc).toMatchObject({
          issuer: '',
          clientId: '',
          clientSecretSet: false,
          redirectUri: 'http://127.0.0.1:8787/api/auth/oidc/callback',
          scopes: 'openid email profile',
          defaultOrgSlug: null,
          autoProvision: true,
          role: 'member',
        })
        expect(initialSettings.auditRetentionDays).toBe(0)
        expect(initialSettings.updatedAt).toBeNull()

        // Any later account — even the owner of another org — is not the
        // instance admin: 403 on read and write, and nothing is written.
        const outsider = await registerUser(app, 'instance-outsider@example.com', 'Outsider')
        expect((await settingsApi(outsider.cookie, 'GET')).status).toBe(403)
        const forbiddenWrite = await settingsApi(outsider.cookie, 'PUT', {
          oidc: { issuer: 'https://evil.example.com' },
        })
        expect(forbiddenWrite.status).toBe(403)
        expect(await countSettingsRows()).toBe(0)

        // 1. Env-only OIDC still works exactly as before: SSO is on and the
        //    settings view mirrors the environment without storing a row.
        process.env.OIDC_ISSUER = 'https://idp.e2e.example/realms/acme'
        process.env.OIDC_CLIENT_ID = 'morehelm-env'
        process.env.OIDC_CLIENT_SECRET = 'env-only-e2e-secret'
        expect(await ssoStatus()).toMatchObject({ enabled: true })
        const envView = parseSettings((await settingsApi(admin.cookie, 'GET')).body)
        expect(envView.ssoEnabled).toBe(true)
        expect(envView.oidc).toMatchObject({
          issuer: 'https://idp.e2e.example/realms/acme',
          clientId: 'morehelm-env',
          clientSecretSet: true,
        })
        expect(envView.updatedAt).toBeNull()
        expect(await countSettingsRows()).toBe(0)

        // Clearing the environment disables SSO again: reading it never
        // persisted the env values.
        delete process.env.OIDC_ISSUER
        delete process.env.OIDC_CLIENT_ID
        delete process.env.OIDC_CLIENT_SECRET
        delete process.env[INSTANCE_SECRET_KEY_ENV]
        expect(await ssoStatus()).toMatchObject({ enabled: false })

        // 2. A secret cannot be stored without INSTANCE_SECRET_KEY: 503, an
        //    actionable message, and no part of the payload is written.
        const withoutKey = await settingsApi(admin.cookie, 'PUT', {
          oidc: {
            issuer: 'https://idp.ui.example',
            clientId: 'morehelm-ui',
            clientSecret: UI_CLIENT_SECRET,
          },
          password: 'password12345',
        })
        expect(withoutKey.status).toBe(503)
        expect(withoutKey.body).toContain(INSTANCE_SECRET_KEY_ENV)
        expect(withoutKey.body).not.toContain(UI_CLIENT_SECRET)
        expect(await countSettingsRows()).toBe(0)
        expect((await settingsApi(admin.cookie, 'GET')).body).not.toContain(UI_CLIENT_SECRET)

        // 3. With a key, the instance admin configures SSO entirely from the
        //    UI (no OIDC_* environment at all) and the login page enables SSO.
        process.env[INSTANCE_SECRET_KEY_ENV] = randomBytes(32).toString('hex')
        const savedPut = await settingsApi(admin.cookie, 'PUT', {
          oidc: {
            issuer: 'https://idp.ui.example',
            clientId: 'morehelm-ui',
            clientSecret: UI_CLIENT_SECRET,
            redirectUri: `${baseUrl}/api/auth/oidc/callback`,
            scopes: 'openid email profile',
            defaultOrgSlug: 'ui-acme',
            autoProvision: false,
            role: 'admin',
          },
          auditRetentionDays: 30,
          openchamberImage: 'ghcr.io/acme/openchamber:1.2.3',
          password: 'password12345',
        })
        expect(savedPut.status).toBe(200)
        expect(savedPut.body).not.toContain(UI_CLIENT_SECRET)
        const savedView = parseSettings(savedPut.body)
        expect(savedView).toMatchObject({
          ssoEnabled: true,
          auditRetentionDays: 30,
          openchamberImage: 'ghcr.io/acme/openchamber:1.2.3',
        })
        expect(savedView.oidc).toMatchObject({
          issuer: 'https://idp.ui.example',
          clientId: 'morehelm-ui',
          clientSecretSet: true,
          redirectUri: `${baseUrl}/api/auth/oidc/callback`,
          scopes: 'openid email profile',
          defaultOrgSlug: 'ui-acme',
          autoProvision: false,
          role: 'admin',
        })
        expect(Date.parse(savedView.updatedAt as string)).not.toBeNaN()
        // The login page now offers SSO, derived from the stored settings.
        expect(await ssoStatus()).toMatchObject({ enabled: true })
        // A later GET reports the secret as set without ever returning it.
        const fetched = await settingsApi(admin.cookie, 'GET')
        expect(fetched.status).toBe(200)
        expect(fetched.body).not.toContain(UI_CLIENT_SECRET)
        expect(parseSettings(fetched.body).oidc.clientSecretSet).toBe(true)

        // 4. The database stores AES-256-GCM ciphertext, never the plaintext,
        //    and keeps the non-secret OIDC values as ordinary JSON.
        const rows = await db.all<{ key: string; value_json: string }>(
          'SELECT key, value_json FROM instance_settings ORDER BY key ASC',
        )
        expect(JSON.stringify(rows)).not.toContain(UI_CLIENT_SECRET)
        const ciphertext = JSON.parse(
          rows.find((row) => row.key === 'oidc.clientSecret')?.value_json ?? 'null',
        ) as string | null
        expect(ciphertext).not.toBeNull()
        expect(ciphertext?.startsWith('v1.')).toBe(true)
        expect(
          JSON.parse(rows.find((row) => row.key === 'oidc')?.value_json ?? '{}'),
        ).toMatchObject({
          issuer: 'https://idp.ui.example',
          clientId: 'morehelm-ui',
          defaultOrgSlug: 'ui-acme',
        })

        // 5. Exactly one settings.update event is audited: it names the changed
        //    fields but never carries a value, so the secret stays out of it.
        const audit = await fetchAudit(baseUrl, admin.cookie)
        expect(audit.status).toBe(200)
        const settingsEvents = audit.body.events.filter(
          (event) => event.action === AUDIT_ACTIONS.settingsUpdate,
        )
        expect(settingsEvents).toHaveLength(1)
        const [settingsEvent] = settingsEvents
        expect(settingsEvent.orgId).toBe(admin.orgId)
        expect(settingsEvent.actorUserId).toBe(admin.id)
        expect(settingsEvent.targetType).toBe('instance_settings')
        expect(settingsEvent.metadata).toMatchObject({
          changed: expect.arrayContaining([
            'oidc.issuer',
            'oidc.clientId',
            'oidc.clientSecret',
            'oidc.redirectUri',
            'oidc.scopes',
            'oidc.defaultOrgSlug',
            'oidc.autoProvision',
            'oidc.role',
            'auditRetentionDays',
            'openchamberImage',
          ]),
          oidcEnabled: true,
          oidcClientSecretSet: true,
        })
        expect(audit.raw).not.toContain(UI_CLIENT_SECRET)

        // 6. Rotating INSTANCE_SECRET_KEY makes the stored ciphertext
        //    undecryptable: the secret falls back to OIDC_CLIENT_SECRET (unset
        //    here), so clientSecretSet flips to false while SSO stays enabled.
        //    Re-entering the secret re-seals it under the new key.
        process.env[INSTANCE_SECRET_KEY_ENV] = randomBytes(32).toString('hex')
        const rotated = parseSettings((await settingsApi(admin.cookie, 'GET')).body)
        expect(rotated.oidc.clientSecretSet).toBe(false)
        expect(rotated.ssoEnabled).toBe(true)
        const resealed = await settingsApi(admin.cookie, 'PUT', {
          oidc: { clientSecret: UI_CLIENT_SECRET },
          password: 'password12345',
        })
        expect(resealed.status).toBe(200)
        expect(resealed.body).not.toContain(UI_CLIENT_SECRET)
        expect(parseSettings(resealed.body).oidc.clientSecretSet).toBe(true)
      } finally {
        restoreEnv(saved)
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Instance system status + image pull (Settings → Instance runtime)        */
  /* ----------------------------------------------------------------------- */

  it(
    'instance system: status and image pull are instance-admin only, the pull argv is audited, and a missing docker fails safely',
    { timeout: 25000 },
    async () => {
      /** GET an instance-admin path over real HTTP. */
      const adminGet = (path: string, cookie?: string): Promise<Response> =>
        fetch(`${baseUrl}${path}`, { headers: cookie ? { cookie } : {} })
      /** PUT `/api/admin/settings` over real HTTP. */
      const putSettings = (cookie: string, body: unknown): Promise<Response> =>
        fetch(`${baseUrl}/api/admin/settings`, {
          method: 'PUT',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })

      // Anonymous callers are refused before any host probe runs.
      expect((await adminGet(ADMIN_SYSTEM_PATH)).status).toBe(401)
      expect((await postJson(baseUrl, ADMIN_SYSTEM_PULL_PATH, {})).status).toBe(401)
      expect(host.calls).toHaveLength(0)

      const admin = await registerUser(app, 'system-e2e-admin@example.com', 'System E2E Admin')
      const other = await registerUser(app, 'system-e2e-other@example.com', 'System E2E Other')

      // A signed-in account that is not the instance admin — even an org owner —
      // gets a 403 on both routes, still without touching the host.
      const forbiddenGet = await adminGet(ADMIN_SYSTEM_PATH, other.cookie)
      expect(forbiddenGet.status).toBe(403)
      expect(((await forbiddenGet.json()) as { error: string }).error).toContain('instance admin')
      expect((await postJson(baseUrl, ADMIN_SYSTEM_PULL_PATH, {}, other.cookie)).status).toBe(403)
      expect(host.calls).toHaveLength(0)

      // The image saved in Settings → Instance is the effective one, with its
      // source reported (settings > OPENCHAMBER_IMAGE > built-in default).
      expect(
        (
          await putSettings(admin.cookie, {
            openchamberImage: 'ghcr.io/acme/e2e-oc:3.1.4',
            password: 'password12345',
          })
        ).status,
      ).toBe(200)
      const infoResponse = await adminGet(ADMIN_SYSTEM_PATH, admin.cookie)
      expect(infoResponse.status).toBe(200)
      const infoRaw = await infoResponse.text()
      const info = JSON.parse(infoRaw) as AdminSystemInfo
      expect(info).toMatchObject({
        nodeVersion: process.version,
        openChamberImage: 'ghcr.io/acme/e2e-oc:3.1.4',
        openChamberImageSource: 'settings',
        dockerAvailable: true,
        tailscaleAvailable: true,
        database: 'pglite',
      })
      expect(info.version).toMatch(/^\d+\.\d+\.\d+/)
      expect(Object.keys(info).sort()).toEqual([
        'containerNotice',
        'database',
        'deploymentMode',
        'dockerAvailable',
        'nodeVersion',
        'openChamberImage',
        'openChamberImageSource',
        'plainHttpWarning',
        'tailscaleAvailable',
        'upgradeCheck',
        'version',
      ])
      expect(infoRaw).not.toMatch(/password|clientSecret|token/i)

      // Pulling with an empty body pulls the effective image: argv is exactly
      // `docker pull <image>`, never a lifecycle command on a running workspace.
      const pulled = await postJson(baseUrl, ADMIN_SYSTEM_PULL_PATH, {}, admin.cookie)
      expect(pulled.status).toBe(200)
      expect(JSON.parse(pulled.body)).toEqual({ ok: true, image: 'ghcr.io/acme/e2e-oc:3.1.4' })
      expect(host.pullCalls().map((call) => call.args)).toEqual([
        ['pull', 'ghcr.io/acme/e2e-oc:3.1.4'],
      ])
      expect(
        host.lines().some((line) => /^docker (run|create|stop|restart|rm)\b/.test(line)),
      ).toBe(false)

      // Exactly one system.image_pull audit row, with the image reference and
      // no secret-looking field, and no response/audit leak.
      const audit = await fetchAudit(baseUrl, admin.cookie)
      const pullEvents = audit.body.events.filter(
        (event) => event.action === AUDIT_ACTIONS.systemImagePull,
      )
      expect(pullEvents).toHaveLength(1)
      expect(pullEvents[0]).toMatchObject({
        orgId: admin.orgId,
        actorUserId: admin.id,
        targetType: 'instance',
        metadata: { image: 'ghcr.io/acme/e2e-oc:3.1.4' },
      })
      // No secret value in the audit trail: only the image reference and flags.
      expect(audit.raw).not.toMatch(/password|clientSecret":|"token"/i)

      // Docker missing on the host: a 503 before any pull, no audit row, and
      // the status endpoint degrades to `dockerAvailable: false` instead of
      // failing the whole Settings tab.
      host.state.dockerAvailable = false
      const noDocker = await postJson(
        baseUrl,
        ADMIN_SYSTEM_PULL_PATH,
        { image: 'ghcr.io/acme/e2e-oc:3.1.4' },
        admin.cookie,
      )
      expect(noDocker.status).toBe(503)
      expect((JSON.parse(noDocker.body) as { error: string }).error).toContain(
        'docker is not available',
      )
      expect(host.pullCalls()).toHaveLength(1)
      expect(
        (await fetchAudit(baseUrl, admin.cookie)).body.events.filter(
          (event) => event.action === AUDIT_ACTIONS.systemImagePull,
        ),
      ).toHaveLength(1)
      const degraded = JSON.parse(
        await (await adminGet(ADMIN_SYSTEM_PATH, admin.cookie)).text(),
      ) as AdminSystemInfo
      expect(degraded.dockerAvailable).toBe(false)

      // An invalid image reference is a 400 before docker is touched at all.
      host.state.dockerAvailable = true
      const invalid = await postJson(
        baseUrl,
        ADMIN_SYSTEM_PULL_PATH,
        { image: 'not a docker image!' },
        admin.cookie,
      )
      expect(invalid.status).toBe(400)
      expect(host.pullCalls()).toHaveLength(1)
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Stored runtime-settings wiring: retention override + image in argv      */
  /* ----------------------------------------------------------------------- */

  it(
    'instance settings: the stored audit-retention override wins over AUDIT_RETENTION_DAYS at startup',
    { timeout: 25000 },
    async () => {
      const saved = saveEnv(['AUDIT_RETENTION_DAYS'])
      try {
        const admin = await registerUser(app, 'retention-override@example.com', 'Retention Override')

        // The environment says 30 days, but the instance admin saves 1 day; the
        // stored value is what the boot pass applies.
        process.env.AUDIT_RETENTION_DAYS = '30'
        const put = await fetch(`${baseUrl}/api/admin/settings`, {
          method: 'PUT',
          headers: { cookie: admin.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ auditRetentionDays: 1 }),
        })
        expect(put.status).toBe(200)

        const dayMs = 24 * 60 * 60 * 1000
        const insertAudit = (id: string, action: string, ageMs: number) =>
          db.run(
            `INSERT INTO audit_events
               (id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at)
             VALUES ($1, $2, NULL, $3, NULL, NULL, NULL, NULL, $4)`,
            [id, admin.orgId, action, new Date(Date.now() - ageMs).toISOString()],
          )
        await insertAudit('e2e-override-old', 'test.retention_old', 90 * dayMs)
        await insertAudit('e2e-override-fresh', 'test.retention_fresh', 2 * 60 * 60 * 1000)

        // Mirrors the startup pass in src/index.ts: resolve the effective window
        // (stored setting first, then AUDIT_RETENTION_DAYS) and prune once.
        const retentionDays = await resolveEffectiveAuditRetentionDays(db)
        expect(retentionDays).toBe(1)
        expect(await pruneAudit(db, retentionDays)).toBe(1)
        const remaining = await db.all<{ id: string }>(
          "SELECT id FROM audit_events WHERE action LIKE 'test.retention%' ORDER BY id ASC",
        )
        expect(remaining.map((row) => row.id)).toEqual(['e2e-override-fresh'])

        // Clearing the override falls back to the env window: the next startup
        // keeps both rows again (30 days > 2 hours).
        const cleared = await fetch(`${baseUrl}/api/admin/settings`, {
          method: 'PUT',
          headers: { cookie: admin.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ auditRetentionDays: null }),
        })
        expect(cleared.status).toBe(200)
        expect(await resolveEffectiveAuditRetentionDays(db)).toBe(30)
        expect(await pruneAudit(db, 30)).toBe(0)
      } finally {
        restoreEnv(saved)
      }
    },
  )

  it(
    'instance settings: the saved OpenChamber image reaches the provisioning docker argv',
    { timeout: 25000 },
    async () => {
      // Provisioning now seals the generated OpenChamber UI password for the
      // one-click open hand-off, so it needs a valid INSTANCE_SECRET_KEY (503
      // before docker otherwise). Scoped to this test, like the OIDC key cases.
      const saved = saveEnv([INSTANCE_SECRET_KEY_ENV])
      process.env[INSTANCE_SECRET_KEY_ENV] = randomBytes(32).toString('hex')
      try {
        const admin = await registerUser(app, 'provision-image@example.com', 'Provision Image')

        // Save the image through the real Settings → Instance API.
        const put = await fetch(`${baseUrl}/api/admin/settings`, {
          method: 'PUT',
          headers: { cookie: admin.cookie, 'content-type': 'application/json' },
          body: JSON.stringify({
            openchamberImage: 'ghcr.io/acme/prov-oc:9.9.9',
            password: 'password12345',
          }),
        })
        expect(put.status).toBe(200)

        // One-click provisioning through the real app factory: the provisioner is
        // the injected fake, so the recorded argv is the assertion.
        const res = await app.inject({
          method: 'POST',
          url: '/api/workspaces/provision',
          headers: { cookie: admin.cookie },
          payload: { name: 'E2E OpenChamber', scope: 'org' },
        })
        expect(res.statusCode).toBe(200)
        const body = res.json() as { workspace: Workspace; password: string }
        expect(body.workspace).toMatchObject({
          name: 'E2E OpenChamber',
          kind: 'openchamber',
          url: 'https://tail-test.ts.net:8544/',
          provisioned: true,
          status: 'running',
        })
        expect(body.password.length).toBeGreaterThanOrEqual(43)

        // The stored image is the last argv entry of `docker run` (the image).
        const runs = host.dockerCalls().filter((call) => call.args[0] === 'run')
        expect(runs).toHaveLength(1)
        expect(runs[0]?.args.at(-1)).toBe('ghcr.io/acme/prov-oc:9.9.9')

        // The one-time password is returned once; the row keeps only sealed
        // ciphertext, and the audit log never sees it. The provision is audited
        // exactly once.
        const stored = await db.get<{ secret_ciphertext: string | null }>(
          'SELECT secret_ciphertext FROM workspaces WHERE id = $1',
          [body.workspace.id],
        )
        expect(stored?.secret_ciphertext).toBeTruthy()
        expect(stored?.secret_ciphertext).not.toBe(body.password)
        expect(JSON.stringify(await db.all('SELECT * FROM workspaces'))).not.toContain(body.password)
        const audit = await fetchAudit(baseUrl, admin.cookie)
        expect(audit.raw).not.toContain(body.password)
        expect(
          audit.body.events.filter((event) => event.action === AUDIT_ACTIONS.workspaceProvision),
        ).toHaveLength(1)
      } finally {
        restoreEnv(saved)
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* J: one-click OpenChamber sign-in hand-off (through the real app factory) */
  /* ----------------------------------------------------------------------- */

  it(
    'workspace open: signs in over loopback and re-issues the session cookie for the public HTTPS port',
    { timeout: 20000 },
    async () => {
      // Provisioning seals the UI password under INSTANCE_SECRET_KEY and the
      // hand-off decrypts it per request, so the key is scoped to this test.
      const saved = saveEnv([INSTANCE_SECRET_KEY_ENV])
      process.env[INSTANCE_SECRET_KEY_ENV] = randomBytes(32).toString('hex')
      const chamber = await startFakeOpenChamber()
      try {
        const alice = await registerUser(app, 'open-handoff@example.com', 'Open Handoff')

        // Provision through the real route: it creates the row with the generated
        // password sealed (the injected fake host answers docker/tailscale), so the
        // open hand-off below is the only real network peer in this test.
        const provision = await app.inject({
          method: 'POST',
          url: '/api/workspaces/provision',
          headers: { cookie: alice.cookie },
          payload: { name: 'Managed e2e', scope: 'user' },
        })
        expect(provision.statusCode).toBe(200)
        const provisioned = provision.json() as { workspace: Workspace; password: string }
        const workspace = provisioned.workspace
        const ocPassword = provisioned.password
        const workspaceUrl = workspace.url
        expect(workspace).toMatchObject({
          kind: 'openchamber',
          provisioned: true,
          httpsPort: 8544,
        })

        // Point the container's loopback HTTP port at the fake OpenChamber (the
        // provisioner allocated 3100; only the row's port matters to the hand-off,
        // and this keeps the test hermetic).
        await db.run('UPDATE workspaces SET http_port = $1 WHERE id = $2', [
          chamber.port,
          workspace.id,
        ])

        // The panel's Open mints a one-time hand-off token first (the SPA's
        // POST), then navigates to the URL it authorizes: a 302 to the
        // workspace URL, with the instance's session re-issued for the public
        // HTTPS port because browser cookies are host-scoped, not
        // port-scoped. A tokenless navigation — the old direct link, or a
        // cross-site forced one — is refused with the hand-off code and
        // never reaches the login.
        const tokenless = await fetch(`${baseUrl}/api/workspaces/${workspace.id}/open`, {
          headers: { cookie: alice.cookie, accept: 'text/html' },
          redirect: 'manual',
        })
        expect(tokenless.status).toBe(302)
        expect(tokenless.headers.get('location')).toBe('/?open_error=workspace_handoff_invalid')
        expect(chamber.loginCalls).toHaveLength(0)

        const mintResponse = await fetch(
          `${baseUrl}/api/workspaces/${workspace.id}/open-token`,
          { method: 'POST', headers: { cookie: alice.cookie } },
        )
        expect(mintResponse.status).toBe(200)
        const minted = (await mintResponse.json()) as { openUrl: string }
        const openResponse = await fetch(`${baseUrl}${minted.openUrl}`, {
          headers: { cookie: alice.cookie, accept: 'text/html' },
          redirect: 'manual',
        })
        expect(openResponse.status).toBe(302)
        expect(openResponse.headers.get('location')).toBe(workspaceUrl)

        // The loopback login answered with `oc_ui_session_<chamber.port>`; only
        // its value is reused, under the name the browser will actually send to
        // the workspace's public port.
        const ocCookie = setCookieValues(openResponse.headers).find((cookie) =>
          cookie.startsWith('oc_ui_session_8544='),
        )
        expect(ocCookie).toBeDefined()
        expect(ocCookie).toContain('Path=/')
        expect(ocCookie).toContain('HttpOnly')
        expect(ocCookie).toContain('Max-Age=43200')
        expect(ocCookie).toContain(FAKE_OC_SESSION_TOKEN)
        // PUBLIC_URL is HTTP in this suite, so the hand-off cookie is not Secure.
        expect(ocCookie?.toLowerCase()).not.toContain('secure')

        // The server POSTed the password provisioning generated (sealed in the row,
        // decrypted here) to the instance's `/auth/session` over loopback — never
        // through the public URL — and the redirect never carries it or the token.
        expect(chamber.loginCalls).toEqual([{ path: '/auth/session', password: ocPassword }])
        expect(JSON.stringify([...openResponse.headers])).not.toContain(ocPassword)

        // The hand-off is audited with the workspace as target and no secrets.
        const audit = await fetchAudit(baseUrl, alice.cookie)
        const openEvents = audit.body.events.filter(
          (event) => event.action === AUDIT_ACTIONS.workspaceOpen,
        )
        expect(openEvents).toHaveLength(1)
        expect(openEvents[0]).toMatchObject({ targetType: 'workspace', targetId: workspace.id })
        expect(audit.raw).not.toContain(ocPassword)
        expect(audit.raw).not.toContain(FAKE_OC_SESSION_TOKEN)

        // External add-by-URL links keep their own sign-in page: API callers get
        // a 409, browser navigations come back to the panel with a code.
        const external = (
          await app.inject({
            method: 'POST',
            url: '/api/workspaces',
            headers: { cookie: alice.cookie },
            payload: {
              name: 'External',
              kind: 'openchamber',
              url: 'https://external.example.com/',
            },
          })
        ).json() as Workspace
        // External add-by-URL links keep their own sign-in page: with a
        // minted token (minting only checks visibility), API callers get a
        // 409, browser navigations come back to the panel with a code.
        const mintExternalOpenUrl = async (): Promise<string> => {
          const mint = await app.inject({
            method: 'POST',
            url: `/api/workspaces/${external.id}/open-token`,
            headers: { cookie: alice.cookie },
          })
          expect(mint.statusCode).toBe(200)
          return (mint.json() as { openUrl: string }).openUrl
        }
        const externalJson = await app.inject({
          method: 'GET',
          url: await mintExternalOpenUrl(),
          headers: { cookie: alice.cookie, accept: 'application/json' },
        })
        expect(externalJson.statusCode).toBe(409)
        const externalHtml = await app.inject({
          method: 'GET',
          url: await mintExternalOpenUrl(),
          headers: { cookie: alice.cookie, accept: 'text/html' },
        })
        expect(externalHtml.statusCode).toBe(302)
        expect(externalHtml.headers.location).toBe('/?open_error=workspace_not_managed')

        // A stopped/failing instance is a 502 (browser code
        // `workspace_login_failed`); the instance's own error text never reaches
        // the caller.
        chamber.failNext(401)
        const refusedMint = await fetch(
          `${baseUrl}/api/workspaces/${workspace.id}/open-token`,
          { method: 'POST', headers: { cookie: alice.cookie } },
        )
        expect(refusedMint.status).toBe(200)
        const refusedOpenUrl = ((await refusedMint.json()) as { openUrl: string }).openUrl
        const refused = await fetch(`${baseUrl}${refusedOpenUrl}`, {
          headers: { cookie: alice.cookie, accept: 'application/json' },
          redirect: 'manual',
        })
        expect(refused.status).toBe(502)
        const refusedBody = await refused.text()
        expect(refusedBody).not.toContain(ocPassword)
        expect(refusedBody).not.toContain(FAKE_OC_SESSION_TOKEN)
        expect(chamber.loginCalls).toHaveLength(2)
      } finally {
        await chamber.close()
        restoreEnv(saved)
      }
    },
  )
})
