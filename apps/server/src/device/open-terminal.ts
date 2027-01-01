/**
 * Open Terminal device adapter.
 *
 * An `open-terminal` device is a separate machine running the Open Terminal
 * server (`open-terminal run --api-key …`). MoreHelm stores its `baseUrl` and
 * AES-256-GCM-sealed bearer token server-side (devices.config_json), decrypting
 * only in memory for upstream calls made from here:
 *
 *   - REST: `GET /files/list?directory=…`, `GET /files/read?path=…` and
 *     `POST /files/write` (Bearer token) for the device files proxy; the write
 *     half exists only for remote credential delivery (see
 *     `src/device/credentials.ts`) and is never exposed as a general file
 *     editor.
 *   - Commands: `POST /execute` runs the MCP server check (`src/mcp-check.ts`)
 *     and one fixed `curl`, which asks a model
 *     server on the device which context size it has loaded.
 *   - Agents: `GET /agents?provider=…` lists the device's agents with the
 *     models each one offers (discovered by Open Terminal over ACP, see
 *     `listOpenTerminalAgents`); `POST /agents/{provider}/sessions` spawns
 *     an agent process and `WS /agents/sessions/{sid}/connect` relays its
 *     stdio (see `src/acp/remote.ts`).
 *   - Terminals: `POST /api/terminals` creates a PTY session, then a WebSocket
 *     to `/api/terminals/:id` attaches to it. The first client frame must be
 *     `{"type":"auth","token":…}`; keystrokes are sent as **binary** frames,
 *     PTY output arrives as **binary** frames, and resize is a JSON text frame
 *     `{"type":"resize","cols":…,"rows":…}`. `DELETE /api/terminals/:id`
 *     stops the shell.
 *   - Browser panes: `POST /browser/sessions {url?}` opens a browser tab and
 *     returns `{id, token, url, title, mode, …}`; the tab's view prefix is
 *     `<baseUrl>/browser/view/<id>/<token>/` (the token is a capability for
 *     that one tab) with proxied pages under `<prefix>frame/<scheme>/<host>…`
 *     and `DELETE /browser/sessions/<id>` closes it. Sessions are scoped to the
 *     Open Terminal `x-session-id` request header (its "chat" scope), so every
 *     call for one device+user must send the same value.
 *   - Desktop: `GET /desktop` reports the screen geometry/transport,
 *     `GET /desktop/screenshot` returns a PNG, and
 *     `POST /desktop/action {actions:[…]}` performs input and returns the
 *     resulting PNG.
 *
 * Protocol reference: open-terminal 0.18.x `open_terminal/main.py` (terminal
 * REST + WS routes), `open_terminal/browser/router.py` (browser sessions and
 * the `/browser/view/<id>/<token>` capability routes),
 * `open_terminal/desktop/router.py` (`/desktop` routes) and
 * `open_terminal/dependencies.py` (Bearer auth).
 *
 * Spec: docs/mvp-spec.md "Terminal". Only used for `open-terminal` devices;
 * `local` devices keep using the node-pty backend in ./local.ts.
 *
 * Every connection from here -- the one REST helper and all three
 * WebSockets -- validates the device's address under the `device`
 * policy in `../ssrf.js` and pins the socket to an address from that
 * one DNS answer. A device URL is member-chosen, so without this the
 * hub was an SSRF engine with a bearer token attached: MCP servers,
 * local providers and webhooks were all checked, and the one target a
 * member can point anywhere they like wasn't. The policy still allows
 * everywhere a real device lives (loopback, LAN, tailnet, public),
 * which also means it can't tell a device from some other service on
 * a private address; that's a posture question, not an address one.
 */
import { trimEndChars } from '@morehelm/shared'
import { extractTunnelDeviceId } from './node-tunnel-protocol.js'
import { fetchViaNodeTunnel, openWebSocketViaNodeTunnel } from './node-tunnel-manager.js'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { joinDevicePath } from '../default-workspace.js'
import type {
  GitCommitResult,
  GitDiffResult,
  GitFileStatus,
  GitPrResult,
  GitStatus,
} from '@morehelm/shared'
import {
  decryptInstanceSecret,
  encryptInstanceSecret,
  InstanceSecretKeyMissingError,
  resolveInstanceSecretKey,
} from '../settings.js'
import {
  SsrfBlockedError,
  SsrfRedirectError,
  SsrfResponseTooLargeError,
  createPinnedSocket,
  isOutboundConnectFailure,
  outboundConnectAttemptMs,
  outboundConnectTimeoutError,
  ssrfSafeFetch,
  validateOutboundUrl,
  type DnsLookupFn,
  type ValidatedOutboundUrl,
} from '../ssrf.js'

/** Exact error text required by docs/mvp-spec.md "Terminal" for a device
 * without a usable adapter configuration (an unconfigured remote device). */
export const OPEN_TERMINAL_NOT_IMPLEMENTED = 'open-terminal adapter not implemented'

/** Live terminal connection returned by an adapter (local or remote). */
export interface TerminalHandle {
  /** Forward keyboard/paste input to the terminal. */
  write(data: string): void
  /** Resize the terminal viewport. */
  resize(cols: number, rows: number): void
  /** Terminate the terminal process. */
  kill(): void
  /** Subscribe to output chunks. */
  onData(listener: (data: string) => void): void
  /** Subscribe to process exit (exit code). */
  onExit(listener: (code: number) => void): void
}

/** Where a device lives; used to scope the Open Terminal shell session. */
export interface TerminalTarget {
  deviceId: string
  orgId: string
  /** MoreHelm user id (diagnostics only; not forwarded as an Open Terminal user). */
  userId?: string
}

/** Server-side connection settings for one `open-terminal` device. */
export interface OpenTerminalConfig {
  /** Origin of the Open Terminal server, e.g. `http://127.0.0.1:18080`. */
  baseUrl: string
  /**
   * DNS resolver, injected in tests. There's deliberately no transport
   * override beside it: a seam that swapped the fetch or the socket
   * would be a seam that skipped the address check and the pinning,
   * which is the whole point of both. Never stored.
   */
  dnsLookup?: DnsLookupFn
  /** Bearer API key (`''` when the server runs without an API key). */
  token: string
  transport?: 'direct' | 'tunnel'
  deviceId?: string
}

export type OpenTerminalErrorKind = 'not_found' | 'bad_request' | 'too_large' | 'upstream'

/** Failure talking to an Open Terminal server, mapped to an HTTP status by routes. */
export class OpenTerminalRequestError extends Error {
  readonly kind: OpenTerminalErrorKind
  /** HTTP status returned by the Open Terminal server, when there was one. */
  readonly upstreamStatus?: number
  /** True when the failure happened before any HTTP response arrived (DNS/TCP/timeout/abort). */
  readonly unreachable: boolean
  /** Underlying Node/socket error code when available (e.g. `ECONNRESET`, `ETIMEDOUT`, `UND_ERR_SOCKET`). */
  readonly causeCode?: string

  constructor(
    kind: OpenTerminalErrorKind,
    message: string,
    upstreamStatus?: number,
    unreachable = false,
    causeCode?: string,
  ) {
    super(message)
    this.name = 'OpenTerminalRequestError'
    this.kind = kind
    this.upstreamStatus = upstreamStatus
    this.unreachable = unreachable
    this.causeCode = causeCode
  }
}

/**
 * True when an error from the Open Terminal client means the device could not
 * be reached over the network (connect timeout, DNS failure, TCP refusal/reset,
 * or aborted probe) rather than an HTTP status returned by a live server.
 */
export function isOpenTerminalUnreachableError(err: unknown): boolean {
  return err instanceof OpenTerminalRequestError && err.unreachable
}

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'EPIPE',
])

const NON_TRANSIENT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
])

const TRANSIENT_MESSAGE_RE =
  /\b(?:ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT)\b|fetch failed|socket hang up|other side closed/i

const NON_TRANSIENT_MESSAGE_RE =
  /\b(?:ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)\b|rejected the device token|\(HTTP \d+\)/i

/**
 * True when an unreachable Open Terminal error looks like a single transient
 * transport blip (`ECONNRESET`, `ETIMEDOUT`, `UND_ERR_SOCKET`, `fetch failed`,
 * `socket hang up`) worth one fast retry for a previously online device —
 * never for `ECONNREFUSED`, DNS failures, or HTTP auth/status errors.
 */
export function isTransientOpenTerminalError(err: unknown): boolean {
  if (!(err instanceof OpenTerminalRequestError) || !err.unreachable) return false
  if (err.causeCode) {
    if (NON_TRANSIENT_ERROR_CODES.has(err.causeCode)) return false
    if (TRANSIENT_ERROR_CODES.has(err.causeCode)) return true
  }
  if (NON_TRANSIENT_MESSAGE_RE.test(err.message)) return false
  return TRANSIENT_MESSAGE_RE.test(err.message)
}

/** A directory listing as exposed by the device files proxy. */
export interface DeviceFileEntry {
  name: string
  path: string
  type: 'file' | 'directory'
  size?: number
}

export interface DeviceFileListing {
  path: string
  entries: DeviceFileEntry[]
}

export interface DeviceFileContent {
  path: string
  content: string
  truncated?: boolean
}

/** Default timeout for one Open Terminal REST call. */
export const OPEN_TERMINAL_TIMEOUT_MS = 10_000
/** File contents above this size are refused with 413 instead of proxied. */
export const MAX_FILE_CONTENT_BYTES = 1024 * 1024
/** Default maximum byte size for raw binary device file downloads (25 MiB). */
export const MAX_BINARY_FILE_CONTENT_BYTES = 25 * 1024 * 1024
/** Relaxed timeout for downloading binary CAD/asset files over LAN or Tailscale. */
const BINARY_FILE_READ_TIMEOUT_MS = 30_000

/** Terminal frame sent first on every Open Terminal terminal WebSocket. */
interface OpenTerminalAuthFrame {
  type: 'auth'
  token: string
}

/** Normalize a stored/request `baseUrl`; null unless it is an HTTP(S) origin. */
export function normaliseOpenTerminalBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = trimEndChars(value.trim(), '/')
  if (!trimmed) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!url.hostname) return null
  // Credentials do not belong in a stored target URL. Reject the whole URL,
  // rather than stripping components, so a typo can never change its target or
  // leak userinfo/query/fragment data through a later upstream error.
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return null
  return trimmed
}

/**
 * Check a device base URL against the device address policy.
 *
 * Save-time callers pass `failOnDnsError: false`, because pairing a
 * machine that's about to come up is a real flow and a name that
 * doesn't resolve yet shouldn't make registration impossible. That
 * tolerance covers only the absence of an answer: a literal metadata
 * address, a metadata hostname, and a name whose every address is
 * blocked are all refused on the spot. A name that answers with usable
 * addresses alongside link-local ones -- which is what a `.local` name
 * ordinarily does -- saves fine, because the transports below pin to
 * the usable half and can't dial the rest. Connect-time callers leave
 * the default, so an unresolvable name fails closed instead of being
 * handed to a transport that would resolve it again on its own.
 *
 * Throws `SsrfBlockedError` (a 400) with a message naming the range,
 * never the token.
 */
export async function validateOpenTerminalBaseUrl(
  baseUrl: string,
  options: { lookup?: DnsLookupFn; failOnDnsError?: boolean } = {},
): Promise<ValidatedOutboundUrl> {
  return validateOutboundUrl(baseUrl, {
    policy: 'device',
    label: 'device baseUrl',
    lookup: options.lookup,
    failOnDnsError: options.failOnDnsError,
  })
}

/** 503 message for a device-token write without a usable instance key. */
export const DEVICE_TOKEN_KEY_MISSING_MESSAGE =
  'INSTANCE_SECRET_KEY is not configured (32 bytes as hex or base64), so the Open Terminal device token cannot be stored; set it and retry'

/** Non-secret metadata and the decrypted token, when available, from storage. */
export interface OpenTerminalStoredConfig {
  baseUrl: string | null
  /** Plaintext exists only in memory; empty when absent or undecryptable. */
  token: string
  /** Whether a legacy plaintext token or sealed token is stored. */
  hasToken: boolean
  /** True when a sealed token could not be opened with the current key. */
  tokenUnavailable: boolean
  transport?: 'direct' | 'tunnel'
  deviceId?: string
}

/**
 * Inspect `devices.config_json` without ever exposing its ciphertext.
 *
 * Legacy `{baseUrl, token}` rows remain readable for backward compatibility.
 * New rows use `{baseUrl, tokenCiphertext}` where the value is the versioned
 * AES-256-GCM envelope from settings.ts. A missing/rotated key or tampered
 * ciphertext is non-throwing and marked unavailable so callers can fail closed.
 */
export function inspectOpenTerminalConfig(
  raw: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): OpenTerminalStoredConfig {
  const empty = { baseUrl: null, token: '', hasToken: false, tokenUnavailable: false }
  if (typeof raw !== 'string' || raw.length === 0) return empty
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return empty
  }
  if (!isRecord(parsed)) return empty
  if (parsed.transport === 'tunnel' && typeof parsed.baseUrl === 'string') {
    const deviceId = extractTunnelDeviceId(parsed.baseUrl)
    if (deviceId && typeof parsed.tunnelSecretHash === 'string' && parsed.tunnelSecretHash.length === 64) {
      return { baseUrl: parsed.baseUrl, token: '', hasToken: true, tokenUnavailable: false, transport: 'tunnel', deviceId }
    }
    return empty
  }
  const baseUrl = normaliseOpenTerminalBaseUrl(parsed.baseUrl)

  // Ciphertext takes precedence if both fields exist, preventing a hand-edited
  // plaintext fallback from bypassing authentication of the sealed value.
  if (Object.prototype.hasOwnProperty.call(parsed, 'tokenCiphertext')) {
    const ciphertext = typeof parsed.tokenCiphertext === 'string' ? parsed.tokenCiphertext : ''
    if (!ciphertext) return { baseUrl, token: '', hasToken: false, tokenUnavailable: false }
    const key = resolveInstanceSecretKey(env)
    if (!key) return { baseUrl, token: '', hasToken: true, tokenUnavailable: true }
    try {
      return {
        baseUrl,
        token: decryptInstanceSecret(ciphertext, key),
        hasToken: true,
        tokenUnavailable: false,
      }
    } catch {
      return { baseUrl, token: '', hasToken: true, tokenUnavailable: true }
    }
  }

  const token = typeof parsed.token === 'string' ? parsed.token : ''
  return { baseUrl, token, hasToken: Boolean(token), tokenUnavailable: false }
}

/**
 * Parse connection settings for an upstream request.
 * Returns null for an unconfigured device or an undecryptable stored token;
 * the latter deliberately prevents an unauthenticated target probe.
 */
export function parseOpenTerminalConfig(
  raw: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): OpenTerminalConfig | null {
  const stored = inspectOpenTerminalConfig(raw, env)
  if (!stored.baseUrl || stored.tokenUnavailable) return null
  return { baseUrl: stored.baseUrl, token: stored.token, ...(stored.transport ? { transport: stored.transport, deviceId: stored.deviceId } : {}) }
}

/**
 * Serialize connection settings, sealing every non-empty token with a fresh
 * AES-256-GCM envelope. Throws a 503 before the caller writes when the required
 * instance key is missing/invalid. Empty-token configs contain no token field.
 */
export function serializeOpenTerminalConfig(
  config: OpenTerminalConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!config.token) return JSON.stringify({ baseUrl: config.baseUrl })
  const key = resolveInstanceSecretKey(env)
  if (!key) throw new InstanceSecretKeyMissingError(DEVICE_TOKEN_KEY_MISSING_MESSAGE)
  return JSON.stringify({
    baseUrl: config.baseUrl,
    tokenCiphertext: encryptInstanceSecret(config.token, key),
  })
}

/* ------------------------------------------------------------------------- */
/* REST client                                                               */
/* ------------------------------------------------------------------------- */

/** `GET /files/list` — directory listing with MoreHelm-shaped entries. */
export async function listOpenTerminalFiles(
  config: OpenTerminalConfig,
  path?: string,
): Promise<DeviceFileListing> {
  const directory = typeof path === 'string' && path.length > 0 ? path : '.'
  const response = await request(config, '/files/list', { query: { directory } })
  await ensureOk(response, 'file listing', config.token)
  const body = await readJson(response)

  // Open Terminal answers `{ dir, writable, entries }`; tolerate a bare array
  // or an alternate directory field so simple stand-ins work too.
  const rawEntries: unknown[] = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.entries)
      ? body.entries
      : []
  let resolved = directory
  if (isRecord(body)) {
    for (const candidate of [body.dir, body.path, body.directory]) {
      if (typeof candidate === 'string' && candidate.length > 0) {
        resolved = candidate
        break
      }
    }
  }
  const entries: DeviceFileEntry[] = []
  for (const raw of rawEntries) {
    const entry = toFileEntry(raw, resolved)
    if (entry) entries.push(entry)
  }
  return { path: resolved, entries }
}

/** `GET /files/read` — text file contents for the device files proxy. */
export async function readOpenTerminalFile(
  config: OpenTerminalConfig,
  path: string,
): Promise<DeviceFileContent> {
  if (typeof path !== 'string' || path.length === 0) {
    throw new OpenTerminalRequestError('bad_request', 'path is required')
  }
  if (path.includes('\0')) {
    throw new OpenTerminalRequestError('bad_request', 'path contains an invalid character')
  }

  const response = await request(config, '/files/read', {
    query: { path },
    maxResponseBytes: fileReadResponseCap,
  })
  await ensureOk(response, 'file read', config.token)

  // No content-length pre-check here: it rejected JSON replies whose
  // escaping pushed a within-cap file over the cap on the wire, and
  // it proved nothing about a chunked body anyway. The transport cap
  // follows the content type instead (fileReadResponseCap), so an
  // endless text stream is still cut off at the text cap rather than
  // drained to the JSON one, and readBoundedBytes below re-checks the
  // same limits on what arrived (#75).
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) {
    // Open Terminal serves images (and other binary types) as raw bytes; a
    // text/* body is still file contents and is accepted as-is.
    if (!contentType.startsWith('text/') && contentType.length > 0) {
      await discardBody(response)
      throw new OpenTerminalRequestError('bad_request', 'file is not a UTF-8 text file')
    }
    const bytes = await readBoundedBytes(response, MAX_FILE_CONTENT_BYTES, 'file read').catch(
      (err: unknown) => {
        if (err instanceof OpenTerminalRequestError && err.kind === 'too_large') {
          throw new OpenTerminalRequestError(
            'too_large',
            `file is larger than ${MAX_FILE_CONTENT_BYTES} bytes`,
          )
        }
        throw err
      },
    )
    return { path, content: bytes.toString('utf8') }
  }

  // JSON escaping inflates control characters sixfold, so a file at
  // the content cap can legitimately arrive several times larger on
  // the wire; the content itself is checked against the real cap
  // right below.
  const body = await readJson(response, MAX_OPEN_TERMINAL_FILE_JSON_BYTES)
  if (!isRecord(body) || typeof body.content !== 'string') {
    throw new OpenTerminalRequestError('upstream', 'open-terminal returned invalid file contents')
  }
  if (Buffer.byteLength(body.content, 'utf8') > MAX_FILE_CONTENT_BYTES) {
    throw new OpenTerminalRequestError('too_large', `file is larger than ${MAX_FILE_CONTENT_BYTES} bytes`)
  }
  const resolvedPath = typeof body.path === 'string' && body.path.length > 0 ? body.path : path
  const result: DeviceFileContent = { path: resolvedPath, content: body.content }
  if (body.truncated === true) result.truncated = true
  return result
}

/**
 * `GET /files/view?path=...&preview=false` (with HTTP 404 fallback to
 * `GET /files/read?path=...` for legacy/mock servers) — raw binary file
 * download from an Open Terminal device.
 *
 * Open Terminal 0.18.9 rejects binary `.glb`/`.3mf`/`.stl` and Latin-1 `.step`
 * files with HTTP 415 on `/files/read` (`BINARY_FILE_MIME_PREFIXES` defaults to
 * `["image"]`), while `/files/view?preview=false` serves arbitrary raw file
 * bytes via `FileResponse`. Still handles JSON responses (base64 envelopes or
 * plain-text `{ content }`) from the `/files/read` fallback. Always routes
 * through `ssrfSafeFetch` (`policy: 'device'`) and strictly enforces `maxBytes`
 * on both the wire and decoded payload.
 */
export async function readOpenTerminalBinaryFile(
  config: OpenTerminalConfig,
  filePath: string,
  maxBytes: number = MAX_BINARY_FILE_CONTENT_BYTES,
): Promise<Buffer> {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new OpenTerminalRequestError('bad_request', 'path is required')
  }
  if (filePath.includes('\0')) {
    throw new OpenTerminalRequestError('bad_request', 'path contains an invalid character')
  }
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new OpenTerminalRequestError('bad_request', 'maxBytes must be a positive number')
  }
  const limit = Math.floor(maxBytes)
  if (limit <= 0) {
    throw new OpenTerminalRequestError('bad_request', 'maxBytes must be a positive number')
  }

  // Base64 inflates binary by ~4/3 and JSON escaping can slightly inflate ASCII
  // CAD text (.step/.stl); keep a tight wire cap for JSON envelopes while
  // capping raw binary responses at `limit` bytes directly.
  const jsonWireCap = Math.ceil(limit * 1.5) + 4_096
  const maxResponseBytes = (contentType: string) =>
    contentType.toLowerCase().includes('application/json') ? jsonWireCap : limit

  let response = await request(config, '/files/view', {
    query: { path: filePath, preview: 'false' },
    timeoutMs: BINARY_FILE_READ_TIMEOUT_MS,
    maxResponseBytes,
  })
  if (response.status === 404) {
    await discardBody(response)
    response = await request(config, '/files/read', {
      query: { path: filePath },
      timeoutMs: BINARY_FILE_READ_TIMEOUT_MS,
      maxResponseBytes,
    })
  }
  await ensureOk(response, 'binary file read', config.token)

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('application/json')) {
    return readBoundedBytes(response, limit, 'binary file read').catch((err: unknown) => {
      if (err instanceof OpenTerminalRequestError && err.kind === 'too_large') {
        throw new OpenTerminalRequestError('too_large', `file is larger than ${limit} bytes`)
      }
      throw err
    })
  }

  const body = await readJson(response, jsonWireCap)
  if (!isRecord(body)) {
    throw new OpenTerminalRequestError('upstream', 'open-terminal returned invalid file contents')
  }

  const encoding = typeof body.encoding === 'string' ? body.encoding.trim().toLowerCase() : ''
  const rawBase64 =
    typeof body.data_base64 === 'string'
      ? body.data_base64
      : typeof body.base64 === 'string'
        ? body.base64
        : encoding === 'base64' && typeof body.content === 'string'
          ? body.content
          : encoding === 'base64' && typeof body.data === 'string'
            ? body.data
            : null

  let decoded: Buffer
  if (rawBase64 !== null) {
    const cleaned = rawBase64.replace(/\s+/g, '')
    if (cleaned.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
      throw new OpenTerminalRequestError('upstream', 'open-terminal returned invalid base64 file contents')
    }
    decoded = Buffer.from(cleaned, 'base64')
  } else if (typeof body.content === 'string') {
    decoded = Buffer.from(body.content, 'utf8')
  } else {
    throw new OpenTerminalRequestError('upstream', 'open-terminal returned invalid file contents')
  }

  if (decoded.byteLength > limit) {
    throw new OpenTerminalRequestError('too_large', `file is larger than ${limit} bytes`)
  }
  return decoded
}

/**
 * `POST /files/write` — write text content to a file on the device.
 *
 * Open Terminal creates parent directories automatically and overwrites an
 * existing file (`open_terminal/main.py:write_file`). This is the write half
 * of the device files API; the hub uses it only for remote credential
 * delivery (see `src/device/credentials.ts`), never as a general file editor.
 *
 * The response body is deliberately discarded, never parsed or returned:
 * overwriting an existing file answers with a patch of the previous content
 * against the new content, and that patch can carry fragments of whatever
 * was in the file before — including the device user's own credentials.
 * Callers get only the path that was written.
 */
export async function writeOpenTerminalFile(
  config: OpenTerminalConfig,
  path: string,
  content: string,
): Promise<{ path: string }> {
  if (typeof path !== 'string' || path.length === 0) {
    throw new OpenTerminalRequestError('bad_request', 'path is required')
  }
  if (path.includes('\0')) {
    throw new OpenTerminalRequestError('bad_request', 'path contains an invalid character')
  }
  const response = await request(config, '/files/write', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path, content }),
    discardResponseBody: true,
  })
  await ensureOk(response, 'file write', config.token)
  // Cancel the body without reading or parsing it (see the doc comment).
  await discardBody(response)
  return { path }
}

/** How long a model server on the device gets to answer {@link fetchJsonOnDevice}. */
const DEVICE_FETCH_SECONDS = 3

/**
 * GET a JSON document from a server only the device can reach, such as a
 * model server on its loopback address, by running `curl` there
 * (`POST /execute`). The address and key travel as environment variables,
 * so neither is part of the command, the process list or the device's log.
 *
 * shortcut: needs a POSIX shell and curl, so a Windows device answers with
 * an error; add a PowerShell form when one has to be read.
 */
export async function fetchJsonOnDevice(
  config: OpenTerminalConfig,
  url: string,
  apiKey?: string,
  options?: { isWindows?: boolean; timeoutSeconds?: number },
): Promise<unknown> {
  const secs = Math.max(1, Math.min(10, Math.trunc(options?.timeoutSeconds ?? DEVICE_FETCH_SECONDS)))
  const curl = options?.isWindows ? `curl.exe -gfs -m ${secs} "%MOREHELM_URL%"` : `curl -gfs -m ${secs} "$MOREHELM_URL"`
  const command = !apiKey
    ? curl
    : options?.isWindows
      ? `curl.exe -gfs -m ${secs} -H "Authorization: Bearer %MOREHELM_KEY%" "%MOREHELM_URL%"`
      : `printf 'Authorization: Bearer %s' "$MOREHELM_KEY" | ${curl} -H @-`
  const response = await request(config, `/execute?wait=${secs + 1}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command, env: { MOREHELM_URL: url, ...(apiKey ? { MOREHELM_KEY: apiKey } : {}) } }),
  })
  await ensureOk(response, 'model server check', config.token)
  const result = await readJson(response)
  if (!isRecord(result) || result.exit_code !== 0 || !Array.isArray(result.output)) {
    throw new OpenTerminalRequestError('upstream', 'the model server on the device did not answer')
  }
  const text = result.output.map((entry) => (isRecord(entry) && typeof entry.data === 'string' ? entry.data : '')).join('')
  try {
    return JSON.parse(text)
  } catch {
    throw new OpenTerminalRequestError('upstream', 'the model server on the device did not answer with JSON')
  }
}

/** A command on the device, as `/execute` reports it. `output` is what is new since `offset`. */
export interface OpenTerminalCommandState {
  id: string
  running: boolean
  output: string
  nextOffset: number
  /** Null while the command runs. */
  exitCode: number | null
}

async function commandState(response: Response, config: OpenTerminalConfig): Promise<OpenTerminalCommandState> {
  await ensureOk(response, 'command', config.token)
  const result = await readJson(response)
  if (!isRecord(result) || typeof result.id !== 'string') {
    throw new OpenTerminalRequestError('upstream', 'the device did not run the command')
  }
  const entries = Array.isArray(result.output) ? result.output : []
  return {
    id: result.id,
    running: result.status === 'running',
    output: entries.map((e) => (isRecord(e) && typeof e.data === 'string' ? e.data : '')).join(''),
    nextOffset: typeof result.next_offset === 'number' ? result.next_offset : 0,
    exitCode: typeof result.exit_code === 'number' ? result.exit_code : null,
  }
}

const commandPath = (id: string) => `/execute/${encodeURIComponent(id)}`

/** `POST /execute`: start a command, waiting up to `waitSeconds` for it to finish. */
export async function runOpenTerminalCommand(
  config: OpenTerminalConfig,
  command: string,
  env: Record<string, string>,
  waitSeconds: number,
): Promise<OpenTerminalCommandState> {
  const response = await request(config, `/execute?wait=${waitSeconds}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command, env }),
    timeoutMs: (waitSeconds + 10) * 1000,
  })
  return commandState(response, config)
}

export async function readOpenTerminalCommand(
  config: OpenTerminalConfig,
  id: string,
  offset: number,
  waitSeconds: number,
): Promise<OpenTerminalCommandState> {
  const response = await request(config, `${commandPath(id)}/status`, {
    query: { offset: String(offset), wait: String(waitSeconds) },
    timeoutMs: (waitSeconds + 10) * 1000,
  })
  return commandState(response, config)
}

export async function sendOpenTerminalInput(config: OpenTerminalConfig, id: string, input: string): Promise<void> {
  const response = await request(config, `${commandPath(id)}/input`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input }),
  })
  await ensureOk(response, 'command input', config.token)
  await discardBody(response)
}

export async function killOpenTerminalCommand(config: OpenTerminalConfig, id: string): Promise<void> {
  const response = await request(config, commandPath(id), {
    method: 'DELETE',
    query: { force: 'true' },
    discardResponseBody: true,
  })
  await discardBody(response)
}

/**
 * `POST /files/upload?directory=…` — upload raw binary bytes for one file to
 * the device as `multipart/form-data`. Used exclusively by `.mcpb` bundle
 * delivery for non-UTF-8/binary archive entries (`src/device/mcp.ts`).
 */
export async function uploadOpenTerminalFile(
  config: OpenTerminalConfig,
  filePath: string,
  content: Buffer,
): Promise<{ path: string }> {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new OpenTerminalRequestError('bad_request', 'path is required')
  }
  if (filePath.includes('\0') || /[\r\n]/.test(filePath)) {
    throw new OpenTerminalRequestError('bad_request', 'path contains an invalid character')
  }
  const normalized = filePath.replace(/\\/g, '/')
  const lastSlash = normalized.lastIndexOf('/')
  const directory = lastSlash > 0 ? normalized.slice(0, lastSlash) : lastSlash === 0 ? '/' : '.'
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
  if (!fileName || fileName === '.' || fileName === '..') {
    throw new OpenTerminalRequestError('bad_request', 'invalid target file name')
  }
  const safeFileName = fileName.replace(/["\\\r\n]/g, '_')
  const boundary = `----MoreHelmMcpb${randomUUID().replace(/-/g, '')}`
  const headerPart = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeFileName}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
    'utf8',
  )
  const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  const body = Buffer.concat([headerPart, content, footerPart])

  const response = await request(config, '/files/upload', {
    method: 'POST',
    query: { directory },
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
    timeoutMs: BINARY_FILE_READ_TIMEOUT_MS,
    discardResponseBody: true,
  })
  await ensureOk(response, 'file upload', config.token)
  await discardBody(response)
  return { path: filePath }
}

/**
 * `DELETE /files/delete?path=…` — delete a file (or empty directory) on
 * the device. Used only by checkpoint rewind, to remove files an undone
 * run created (see `src/checkpoints.ts`); like the write half, it is not
 * exposed as a general file editor.
 *
 * Resolves `true` when an entry was deleted and `false` when the path
 * was already gone (Open Terminal answers 404), so a rewind that removes
 * a created file is idempotent. Other failures throw.
 */
export async function deleteOpenTerminalFile(
  config: OpenTerminalConfig,
  path: string,
): Promise<boolean> {
  if (typeof path !== 'string' || path.length === 0) {
    throw new OpenTerminalRequestError('bad_request', 'path is required')
  }
  if (path.includes('\0')) {
    throw new OpenTerminalRequestError('bad_request', 'path contains an invalid character')
  }
  const response = await request(config, '/files/delete', {
    method: 'DELETE',
    query: { path },
    discardResponseBody: true,
  })
  if (response.status === 404) {
    await discardBody(response)
    return false
  }
  await ensureOk(response, 'file delete', config.token)
  await discardBody(response)
  return true
}

/**
 * `GET /git/status?root=…` — git status of a workspace on the device.
 *
 * Open Terminal answers `{ is_repo, branch, upstream, ahead, behind,
 * files: [{ path, status, staged, unstaged, additions, deletions }],
 * root }` (see `open_terminal/utils/git.py:status`, driven by
 * `git status --porcelain=v2 --branch`); a directory that is not in a repo
 * answers `is_repo: false` instead of an error, so callers show a graceful
 * "not a git repository" state. Read-only: this never runs a mutating git
 * command, and no commit/push surface is added here.
 */
export async function getOpenTerminalGitStatus(
  config: OpenTerminalConfig,
  root?: string,
): Promise<GitStatus> {
  const response = await request(config, '/git/status', {
    query: root ? { root } : {},
  })
  await ensureOk(response, 'git status', config.token)
  const body = await readJson(response)
  if (!isRecord(body)) {
    throw new OpenTerminalRequestError('upstream', 'open-terminal returned invalid git status')
  }
  const files: GitFileStatus[] = []
  const rawFiles = Array.isArray(body.files) ? body.files : []
  for (const raw of rawFiles) {
    if (!isRecord(raw) || typeof raw.path !== 'string') continue
    files.push({
      path: raw.path,
      status: typeof raw.status === 'string' && raw.status ? raw.status : 'modified',
      staged: raw.staged === true,
      unstaged: raw.unstaged === true,
      additions: intOrZero(raw.additions),
      deletions: intOrZero(raw.deletions),
    })
  }
  const status: GitStatus = {
    isRepo: body.is_repo === true,
    branch: typeof body.branch === 'string' ? body.branch : '',
    upstream: typeof body.upstream === 'string' ? body.upstream : '',
    ahead: intOrZero(body.ahead),
    behind: intOrZero(body.behind),
    files,
  }
  if (typeof body.root === 'string' && body.root) status.root = body.root
  return status
}

/** Fetch unified diff for a file (or the whole working tree) on an Open Terminal device. */
export async function getOpenTerminalGitDiff(
  config: OpenTerminalConfig,
  opts: { root?: string; file?: string; staged?: boolean; untracked?: boolean },
): Promise<GitDiffResult> {
  const query: Record<string, string> = { file: opts.file ?? '' }
  if (opts.root) query.root = opts.root
  if (opts.staged) query.staged = 'true'
  if (opts.untracked) query.untracked = 'true'
  const response = await request(config, '/git/diff', { query })
  await ensureOk(response, 'git diff', config.token)
  const body = await readJson(response)
  const diff =
    isRecord(body) && typeof body.diff === 'string'
      ? body.diff
      : typeof body === 'string'
        ? body
        : ''
  const binary = isRecord(body) && body.binary === true
  return {
    path: opts.file ?? '',
    staged: opts.staged === true,
    diff,
    ...(binary ? { binary: true } : {}),
  }
}

/** Stage and commit changes on an Open Terminal device. */
export async function commitOpenTerminalGit(
  config: OpenTerminalConfig,
  opts: { root?: string; message: string; files?: string[]; stageAll?: boolean },
): Promise<GitCommitResult> {
  const root = opts.root || '.'
  if (opts.stageAll || (opts.files && opts.files.length > 0)) {
    const stageRes = await request(config, '/git/stage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root, files: opts.stageAll ? [] : (opts.files ?? []) }),
      discardResponseBody: true,
    })
    await ensureOk(stageRes, 'git stage', config.token)
    await discardBody(stageRes)
  }
  const commitRes = await request(config, '/git/commit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ root, message: opts.message }),
  })
  await ensureOk(commitRes, 'git commit', config.token)
  const body = await readJson(commitRes)
  return {
    ok: true,
    commit: isRecord(body) && typeof body.commit === 'string' ? body.commit : undefined,
    output: isRecord(body) && typeof body.output === 'string' ? body.output : undefined,
  }
}

/** Optionally push the branch and open a pull request on an Open Terminal device. */
export async function createOpenTerminalGitPr(
  config: OpenTerminalConfig,
  opts: {
    root?: string
    title: string
    body?: string
    base?: string
    draft?: boolean
    push?: boolean
  },
): Promise<GitPrResult> {
  const root = opts.root || '.'
  if (opts.push !== false) {
    const pushRes = await request(config, '/git/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root, set_upstream: true }),
      discardResponseBody: true,
    })
    await ensureOk(pushRes, 'git push', config.token)
    await discardBody(pushRes)
  }
  const prRes = await request(config, '/git/pr/create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      root,
      title: opts.title,
      body: opts.body ?? '',
      base: opts.base ?? '',
      draft: opts.draft === true,
    }),
  })
  await ensureOk(prRes, 'git pr create', config.token)
  const body = await readJson(prRes)
  return {
    ok: true,
    url: isRecord(body) && typeof body.url === 'string' ? body.url : undefined,
    number:
      isRecord(body) && typeof body.number === 'number' && Number.isFinite(body.number)
        ? body.number
        : undefined,
    output: isRecord(body) && typeof body.output === 'string' ? body.output : undefined,
  }
}

function intOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

/** True when the path exists and is a directory (used to render 400 for dirs). */
export async function isOpenTerminalDirectory(
  config: OpenTerminalConfig,
  path: string,
): Promise<boolean> {
  if (typeof path !== 'string' || path.length === 0) return false
  try {
    await listOpenTerminalFiles(config, path)
    return true
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------------- */
/* Browser pane client                                                       */
/* ------------------------------------------------------------------------- */

/** Longest browser tab URL accepted (Open Terminal's CreateSession limit). */
export const MAX_BROWSER_URL_LENGTH = 16_384

/** A browser tab created on an Open Terminal device (`POST /browser/sessions`). */
export interface OpenTerminalBrowserSession {
  /** Open Terminal session id, used in the view URL and to close the tab. */
  id: string
  /** Per-tab capability token; only ever exposed inside the view URL. */
  token: string
  /** Current page URL (empty for a blank tab). */
  url: string
  /** Current page title (empty until a page loads). */
  title: string
  /** Open Terminal rendering mode (`proxy` or `chrome`). */
  mode: string
}

export interface OpenTerminalBrowserCreateOptions {
  /** Page to open; omitted/empty leaves a blank tab. */
  url?: string
  /**
   * Scope id sent as Open Terminal's `x-session-id` header. Tabs are only
   * visible to (and closable by) requests carrying the same value, so callers
   * must use it consistently for create and close.
   */
  sessionKey: string
}

export interface OpenTerminalBrowserCloseOptions {
  /** Session id returned by `createOpenTerminalBrowserSession`. */
  sessionId: string
  /** Same scope id used when the session was created. */
  sessionKey: string
}

/**
 * Open a browser tab on an Open Terminal device.
 *
 * The returned `token` is a per-tab capability: keep it server-side and embed
 * it in the view URL only (see `openTerminalBrowserViewUrl`).
 */
export async function createOpenTerminalBrowserSession(
  config: OpenTerminalConfig,
  options: OpenTerminalBrowserCreateOptions,
): Promise<OpenTerminalBrowserSession> {
  const url = options.url ?? ''
  const response = await request(config, '/browser/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': options.sessionKey },
    body: JSON.stringify({ url }),
  })
  await ensureOk(response, 'browser session create', config.token)
  const body = await readJson(response)
  if (
    !isRecord(body) ||
    typeof body.id !== 'string' ||
    body.id.length === 0 ||
    typeof body.token !== 'string' ||
    body.token.length === 0
  ) {
    throw new OpenTerminalRequestError(
      'upstream',
      'open-terminal did not return a browser session id/token',
    )
  }
  return {
    id: body.id,
    token: body.token,
    url: typeof body.url === 'string' ? body.url : url,
    title: typeof body.title === 'string' ? body.title : '',
    mode: typeof body.mode === 'string' ? body.mode : '',
  }
}

/**
 * Close a browser tab.
 *
 * Resolves `false` when Open Terminal no longer knows the session (HTTP 404),
 * which makes the caller's DELETE idempotent; other failures throw.
 */
export async function closeOpenTerminalBrowserSession(
  config: OpenTerminalConfig,
  options: OpenTerminalBrowserCloseOptions,
): Promise<boolean> {
  const response = await request(
    config,
    `/browser/sessions/${encodeURIComponent(options.sessionId)}`,
    { method: 'DELETE', headers: { 'x-session-id': options.sessionKey }, discardResponseBody: true },
  )
  if (response.status === 404) {
    await discardBody(response)
    return false
  }
  await ensureOk(response, 'browser session close', config.token)
  await discardBody(response)
  return true
}

/**
 * Capability URL an iframe loads to show the tab:
 * `<baseUrl>/browser/view/<id>/<token>/`. The trailing slash is part of the
 * view prefix (relative asset URLs resolve beneath it), and `baseUrl` is
 * trimmed first so the result never contains a double slash.
 */
export function openTerminalBrowserViewUrl(
  baseUrl: string,
  session: Pick<OpenTerminalBrowserSession, 'id' | 'token'>,
): string {
  const origin = `${baseUrl.replace(/\/+$/, '')}/`
  return new URL(
    `/browser/view/${encodeURIComponent(session.id)}/${encodeURIComponent(session.token)}/`,
    origin,
  ).toString()
}

/* ------------------------------------------------------------------------- */
/* Desktop pane client                                                       */
/* ------------------------------------------------------------------------- */

/** Desktop geometry/transport as reported by `GET /desktop` (passed through). */
export type OpenTerminalDesktopStatus = Record<string, unknown>

/**
 * Desktop calls can start a whole virtual desktop on first use (X server +
 * window manager + session), which regularly takes longer than the REST
 * default, so they get their own relaxed timeout.
 */
export const DESKTOP_TIMEOUT_MS = 60_000

/** `GET /desktop` — desktop geometry, transport and platform. */
export async function getOpenTerminalDesktopStatus(
  config: OpenTerminalConfig,
): Promise<OpenTerminalDesktopStatus> {
  const response = await request(config, '/desktop', { timeoutMs: DESKTOP_TIMEOUT_MS })
  await ensureOk(response, 'desktop status', config.token)
  const body = await readJson(response)
  if (!isRecord(body)) {
    throw new OpenTerminalRequestError('upstream', 'open-terminal returned an invalid desktop status')
  }
  return body
}

/** `GET /desktop/screenshot` — current desktop frame as PNG bytes. */
export async function captureOpenTerminalDesktopScreenshot(
  config: OpenTerminalConfig,
): Promise<Buffer> {
  const response = await request(config, '/desktop/screenshot', {
    timeoutMs: DESKTOP_TIMEOUT_MS,
    maxResponseBytes: imageResponseCap,
  })
  await ensureOk(response, 'desktop screenshot', config.token)
  return readImage(response, 'desktop screenshot')
}

/**
 * `POST /desktop/action` — run desktop actions and return the resulting PNG.
 * The body is forwarded as-is (validated as `{actions: […]}` only), so the
 * caller and Open Terminal stay the authority on action semantics.
 */
export async function runOpenTerminalDesktopActions(
  config: OpenTerminalConfig,
  body: unknown,
): Promise<Buffer> {
  if (!isRecord(body) || !Array.isArray(body.actions) || body.actions.length === 0) {
    throw new OpenTerminalRequestError(
      'bad_request',
      'body must be an object with a non-empty actions array',
    )
  }
  const response = await request(config, '/desktop/action', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: DESKTOP_TIMEOUT_MS,
    maxResponseBytes: imageResponseCap,
  })
  await ensureOk(response, 'desktop action', config.token)
  return readImage(response, 'desktop action')
}

/* ------------------------------------------------------------------------- */
/* Desktop live stream client                                                */
/* ------------------------------------------------------------------------- */

/**
 * Timeout for opening a device's live desktop-stream WebSocket. The device
 * accepts the socket before it starts a desktop, so opening should be quick; a
 * black-holed address must not leave the viewer waiting forever.
 */
export const DESKTOP_STREAM_OPEN_TIMEOUT_MS = 15_000

/**
 * WebSocket URL of an Open Terminal device's live desktop stream
 * (`/desktop/stream`, see `open_terminal/desktop/native.py` + `frames.py`).
 * The API key is never part of the URL; the first frame is
 * `{"type":"auth","token":…}` (see `connectOpenTerminalDesktopStream`).
 */
export function openTerminalDesktopStreamUrl(baseUrl: string): string {
  const url = new URL('/desktop/stream', `${baseUrl.replace(/\/+$/, '')}/`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

export interface OpenTerminalDesktopStreamOptions {
  /** Override the open timeout (defaults to `DESKTOP_STREAM_OPEN_TIMEOUT_MS`). */
  timeoutMs?: number
}

/**
 * Open a device's live desktop stream and authenticate it.
 *
 * Resolves with the open upstream socket once the auth frame has been sent. The
 * caller then owns the socket: binary region packets (six big-endian uint16
 * `[screenW, screenH, left, top, regionW, regionH]` followed by JPEG bytes, or
 * seven uint16 for H.264 video packets) arrive as binary frames, and JSON text
 * frames are protocol replies. Rejects with an `OpenTerminalRequestError` when
 * the device is unreachable, closes the socket before it opens, or does not
 * open it within the timeout. The message never contains the device token.
 */
export async function connectOpenTerminalDesktopStream(
  config: OpenTerminalConfig,
  options: OpenTerminalDesktopStreamOptions = {},
): Promise<WebSocket> {
  const socket = await openPinnedWebSocket(config, openTerminalDesktopStreamUrl(config.baseUrl), {
    what: 'desktop stream',
    timeoutMs: options.timeoutMs ?? DESKTOP_STREAM_OPEN_TIMEOUT_MS,
  })
  return sendAuthFrame(socket, config, 'desktop stream', {
    type: 'auth',
    token: config.token,
  } satisfies OpenTerminalAuthFrame)
}
/* ------------------------------------------------------------------------- */
/* Terminal client                                                           */
/* ------------------------------------------------------------------------- */

export interface OpenTerminalTerminalOptions {
  config: OpenTerminalConfig
  /** Stable terminal-session id; defaults to a fresh random one. */
  sessionId?: string
  cols?: number
  rows?: number
  /** Override the socket open timeout (defaults to `TERMINAL_OPEN_TIMEOUT_MS`). */
  timeoutMs?: number
}

/**
 * Timeout for opening a terminal WebSocket. There wasn't one before the
 * socket was pinned, so a black-holed address hung the pane forever;
 * fifteen seconds matches the other two device sockets.
 */
export const TERMINAL_OPEN_TIMEOUT_MS = 15_000

const WS_OPEN = 1
const DEFAULT_TERMINAL_COLS = 80
const DEFAULT_TERMINAL_ROWS = 24

/**
 * Create a remote shell and attach a WebSocket to it.
 *
 * Resolves once the socket is authenticated and ready for input; rejects with
 * an `OpenTerminalRequestError` when the server is unreachable or refuses the
 * session (the caller turns that into a `TerminalServerFrame` error). Output
 * arriving afterwards is delivered through `onData`, and socket close means
 * the remote shell ended (`onExit`).
 */
export async function openOpenTerminalTerminal(
  options: OpenTerminalTerminalOptions,
): Promise<TerminalHandle> {
  const { config } = options
  const sessionId = options.sessionId ?? `morehelm-${randomUUID()}`
  const headers = authHeaders(config, { 'x-session-id': sessionId })

  const createResponse = await request(config, '/api/terminals', { method: 'POST', headers })
  await ensureOk(createResponse, 'terminal create', config.token)
  const created = await readJson(createResponse)
  const terminalId = isRecord(created) && typeof created.id === 'string' ? created.id : ''
  if (!terminalId) {
    throw new OpenTerminalRequestError('upstream', 'open-terminal did not return a terminal id')
  }

  const stopRemoteSession = (): void => {
    void (async () => {
      try {
        const response = await request(config, `/api/terminals/${encodeURIComponent(terminalId)}`, {
          method: 'DELETE',
          headers,
          discardResponseBody: true,
        })
        await discardBody(response)
      } catch {
        // Best-effort cleanup: the device may already be gone.
      }
    })()
  }

  // The socket is validated and pinned afresh rather than trusting the
  // answer the create call just used, so a name that rebinds between
  // the two is refused here instead of dialled.
  let socket: WebSocket
  try {
    socket = await openPinnedWebSocket(config, terminalWebSocketUrl(config.baseUrl, terminalId), {
      what: 'terminal socket',
      timeoutMs: options.timeoutMs ?? TERMINAL_OPEN_TIMEOUT_MS,
      headers,
    })
  } catch (err) {
    stopRemoteSession()
    throw err
  }

  let closed = false
  let exitCode: number | null = null
  const dataListeners = new Set<(data: string) => void>()
  const exitListeners = new Set<(code: number) => void>()

  const emitExit = (code: number): void => {
    if (exitCode !== null) return
    exitCode = code
    for (const listener of exitListeners) listener(code)
  }

  const sendText = (frame: Record<string, unknown>): void => {
    if (closed || socket.readyState !== WS_OPEN) return
    try {
      socket.send(JSON.stringify(frame))
    } catch {
      // Socket went away between the readyState check and the send.
    }
  }

  // Handlers go on before the auth frame, not after: the device sends
  // no PTY output until it's authenticated, so nothing can arrive in
  // between and be dropped. The handle below isn't returned until the
  // socket is open either, which is why there's no pending-input queue
  // any more -- nothing can write to a handle it doesn't have yet.
  socket.on('message', (data, isBinary) => {
    if (isBinary) {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : bufferFromRaw(data).toString('utf8')
      if (text.length === 0) return
      for (const listener of dataListeners) listener(text)
      return
    }
    // Text frames are protocol replies (auth errors, resize acks, flow control).
    // None of them carry PTY output, so they are ignored here.
  })

  socket.on('close', () => {
    closed = true
    emitExit(0)
  })

  socket.on('error', () => {
    // An error after authentication means the remote shell is gone.
    closed = true
    emitExit(0)
  })

  sendText({ type: 'auth', token: config.token } satisfies OpenTerminalAuthFrame)

  return {
    write(data) {
      if (closed || typeof data !== 'string' || data.length === 0) return
      writeInput(socket, data)
    },
    resize(cols, rows) {
      if (closed || !Number.isFinite(cols) || !Number.isFinite(rows)) return
      const width = Math.floor(cols)
      const height = Math.floor(rows)
      if (width < 1 || height < 1) return
      sendText({ type: 'resize', cols: width, rows: height })
    },
    kill() {
      if (closed) return
      closed = true
      try {
        socket.close()
      } catch {
        // Already closing.
      }
      stopRemoteSession()
      emitExit(0)
    },
    onData(listener) {
      dataListeners.add(listener)
    },
    onExit(listener) {
      const code = exitCode
      if (code !== null) queueMicrotask(() => listener(code))
      else exitListeners.add(listener)
    },
  }
}

/* ------------------------------------------------------------------------- */
/* Agent discovery client                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Fail-fast timeout for lightweight reachability, health, and agent-discovery
 * probes against paired Open Terminal devices. Bounded strictly below 5s so an
 * offline or firewall-blackholed computer cannot stall browser connection pools
 * while leaving long-running chat, exec, terminal, and desktop operations intact.
 */
export const DEVICE_PROBE_TIMEOUT_MS = 4_500

/** Default timeout for a device's agent discovery probe. */
export const AGENT_DISCOVERY_TIMEOUT_MS = DEVICE_PROBE_TIMEOUT_MS

/** One model an agent on the device offers, as `GET /agents` reports it. */
export interface OpenTerminalAgentModel {
  /** ACP model value (`<provider>/<model>`). */
  id: string
  /** Display name. */
  name: string
}

/** One agent on the device, with the models Open Terminal discovered for it. */
export interface OpenTerminalAgent {
  /** Agent provider id (`opencode`, `claude_code`, …). */
  id: string
  /** Display name. */
  name: string
  /** Whether the agent was discovered successfully. */
  available: boolean
  /** Human reason when `available` is false. */
  error?: string
  models: OpenTerminalAgentModel[]
}

/**
 * `GET /agents` — the device's agents with their models.
 *
 * Open Terminal discovers each agent by spawning its CLI, running ACP
 * `initialize` + `session/new`, and reading the `model` session config
 * option (`open_terminal/agents/acp.py`), cached for 30 s per scope. The
 * result is per (user, home, cwd); the hub scopes it with the org id as
 * `x-user-id`, like the agent-session calls.
 *
 * A device without the agents endpoint (an older Open Terminal) answers 404,
 * which surfaces as `not_found` so the caller can explain that discovery is
 * unavailable instead of treating the device as down.
 */
export async function listOpenTerminalAgents(
  config: OpenTerminalConfig,
  options: { provider?: string; owner?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<OpenTerminalAgent[]> {
  const query: Record<string, string> = {}
  if (options.provider) query.provider = options.provider
  const headers: Record<string, string> = {}
  if (options.owner) headers['x-user-id'] = options.owner
  const response = await request(config, '/agents', {
    query,
    headers,
    timeoutMs: options.timeoutMs ?? AGENT_DISCOVERY_TIMEOUT_MS,
    signal: options.signal,
  })
  await ensureOk(response, 'agent discovery', config.token)
  const body = await readJson(response)
  const rawAgents: unknown[] = isRecord(body) && Array.isArray(body.agents) ? body.agents : []
  const agents: OpenTerminalAgent[] = []
  for (const raw of rawAgents) {
    const agent = toAgentEntry(raw)
    if (agent) agents.push(agent)
  }
  return agents
}

function toAgentEntry(raw: unknown): OpenTerminalAgent | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) return null
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name : id
  const models: OpenTerminalAgentModel[] = []
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      if (!isRecord(entry)) continue
      const modelId = typeof entry.id === 'string' ? entry.id.trim() : ''
      if (!modelId) continue
      const modelName =
        typeof entry.name === 'string' && entry.name.trim() ? entry.name : modelId
      models.push({ id: modelId, name: modelName })
    }
  }
  const agent: OpenTerminalAgent = {
    id,
    name,
    available: raw.available !== false,
    models,
  }
  if (typeof raw.error === 'string' && raw.error.trim()) agent.error = raw.error.trim()
  return agent
}

/* ------------------------------------------------------------------------- */
/* Agent sessions client                                                     */
/* ------------------------------------------------------------------------- */

/**
 * Timeout for opening a device's agent-session WebSocket. Agent processes
 * start fast, but a black-holed address must not leave a run waiting forever.
 */
export const AGENT_SESSION_OPEN_TIMEOUT_MS = 15_000

/** An agent session created on an Open Terminal device (`POST /agents/{provider}/sessions`). */
export interface OpenTerminalAgentSession {
  /** Open Terminal session id, used to connect and to delete the session. */
  id: string
  /** Provider id the device spawned (echoed from the create payload). */
  agent: string
  /** Working directory the device resolved for the agent process. */
  cwd: string
  /** Whether the agent process is running. */
  running: boolean
}

export interface OpenTerminalAgentSessionOptions {
  /** Agent provider id, e.g. `opencode` (see `open_terminal/agents/sessions.py`). */
  provider: string
  /**
   * Idempotency key, unique per run. The device returns the existing session
   * for a repeat of the same (owner, chat, request_id), so callers must use a
   * fresh value for every turn.
   */
  requestId: string
  /** Working directory on the device; omitted to use the device user's home. */
  cwd?: string
  /** Model id to start with; omitted to use the agent's default. */
  model?: string
  /** Extra system instructions for the agent. */
  instructions?: string
  /**
   * Scope id sent as Open Terminal's `x-user-id` header. Agent sessions are
   * owned per (owner, chat), so callers must pass the MoreHelm org id here
   * and the conversation id as `chat` to keep orgs and conversations apart.
   */
  owner: string
  /** Scope id sent as Open Terminal's `x-session-id` header. */
  chat: string
}

/**
 * Spawn an agent process on an Open Terminal device.
 *
 * The agent's stdio is a pipe (not a PTY): JSON-RPC lines flow over the
 * session WebSocket (see `connectOpenTerminalAgentSession`). The device
 * rejects a second concurrent turn in the same conversation with 409 and
 * answers 409 when the provider binary is not installed.
 */
export async function createOpenTerminalAgentSession(
  config: OpenTerminalConfig,
  options: OpenTerminalAgentSessionOptions,
): Promise<OpenTerminalAgentSession> {
  const body: Record<string, unknown> = { request_id: options.requestId }
  if (options.cwd) body.cwd = options.cwd
  if (options.model) body.model = options.model
  if (options.instructions) body.instructions = options.instructions
  const response = await request(config, `/agents/${encodeURIComponent(options.provider)}/sessions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-user-id': options.owner,
      'x-session-id': options.chat,
    },
    body: JSON.stringify(body),
  })
  await ensureOk(response, 'agent session create', config.token)
  const payload = await readJson(response)
  if (!isRecord(payload) || typeof payload.id !== 'string' || payload.id.length === 0) {
    throw new OpenTerminalRequestError(
      'upstream',
      'open-terminal did not return an agent session id',
    )
  }
  return {
    id: payload.id,
    agent: typeof payload.agent === 'string' ? payload.agent : options.provider,
    cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
    running: payload.running === true,
  }
}

/**
 * Stop an agent session and its process.
 *
 * Resolves `false` when Open Terminal no longer knows the session (HTTP 404),
 * which makes the caller's shutdown idempotent; other failures throw.
 */
export async function deleteOpenTerminalAgentSession(
  config: OpenTerminalConfig,
  sessionId: string,
  owner: string,
  chat: string,
): Promise<boolean> {
  const response = await request(config, `/agents/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    headers: { 'x-user-id': owner, 'x-session-id': chat },
    discardResponseBody: true,
  })
  if (response.status === 404) {
    await discardBody(response)
    return false
  }
  await ensureOk(response, 'agent session delete', config.token)
  await discardBody(response)
  return true
}

/**
 * WebSocket URL of an Open Terminal agent session
 * (`/agents/sessions/{sid}/connect`, see `open_terminal/agents/router.py`).
 * The API key is never part of the URL; the first frame is
 * `{"type":"auth","token":…}` (see `connectOpenTerminalAgentSession`).
 */
export function openTerminalAgentSessionUrl(baseUrl: string, sessionId: string): string {
  const url = new URL(
    `/agents/sessions/${encodeURIComponent(sessionId)}/connect`,
    `${baseUrl.replace(/\/+$/, '')}/`,
  )
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

export interface OpenTerminalAgentSessionConnectOptions {
  /** Override the open timeout (defaults to `AGENT_SESSION_OPEN_TIMEOUT_MS`). */
  timeoutMs?: number
  /**
   * `x-user-id` scope header (the MoreHelm org id). Agent sessions are
   * owned per (owner, chat), so the connect must carry the same scope the
   * session was created with or the device answers 404.
   */
  owner: string
  /** `x-session-id` scope header (the MoreHelm conversation id). */
  chat: string
  /**
   * Last output sequence the caller has consumed. The device replays every
   * buffered output frame after this cursor on connect (`open_terminal/
   * agents/router.py`), so a re-attach after a dropped socket does not lose
   * output; omit (or 0) for a fresh attach. The cursor must be a sequence
   * already acknowledged, i.e. never ahead of what was received.
   */
  cursor?: number
}

/**
 * Open a device's agent session and authenticate it.
 *
 * Resolves with the open upstream socket once the auth frame has been sent.
 * The caller then owns the socket: the hub sends JSON text frames
 * `{"type":"input","sequence":N,"data":"<jsonl line>"}` (strictly increasing
 * sequences; each line must be one valid JSON value) and
 * `{"type":"ack","sequence":N}` for output already consumed, and receives
 * `{"type":"output","sequence":N,"data":"<jsonl line>"}` plus a final
 * `{"type":"exit","code":…,"error":…}`. Pass `cursor` to re-attach after a
 * dropped socket: the device replays buffered output after that sequence
 * (see `src/acp/remote.ts`). Rejects with an
 * `OpenTerminalRequestError` when the device is unreachable, closes the
 * socket before it opens, or does not open it within the timeout. The message
 * never contains the device token.
 */
export async function connectOpenTerminalAgentSession(
  config: OpenTerminalConfig,
  sessionId: string,
  options: OpenTerminalAgentSessionConnectOptions,
): Promise<WebSocket> {
  const socket = await openPinnedWebSocket(
    config,
    openTerminalAgentSessionUrl(config.baseUrl, sessionId),
    {
      what: 'agent session',
      timeoutMs: options.timeoutMs ?? AGENT_SESSION_OPEN_TIMEOUT_MS,
      headers: { 'x-user-id': options.owner, 'x-session-id': options.chat },
    },
  )
  // The auth frame carries the replay cursor when re-attaching: the device
  // replays buffered output after it, so a dropped socket loses nothing.
  const auth: Record<string, unknown> = { type: 'auth', token: config.token }
  if (typeof options.cursor === 'number' && Number.isFinite(options.cursor) && options.cursor > 0) {
    auth.cursor = Math.trunc(options.cursor)
  }
  return sendAuthFrame(socket, config, 'agent session', auth)
}
/* ------------------------------------------------------------------------- */
/* Internals                                                                 */
/* ------------------------------------------------------------------------- */

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE'
  headers?: Record<string, string>
  query?: Record<string, string>
  /** Raw request body (already serialized); callers set content-type. */
  body?: string | Buffer
  timeoutMs?: number
  /** Optional caller abort signal forwarded to the underlying pinned request. */
  signal?: AbortSignal
  /**
   * Wire cap for a successful answer to this call, matched to what its
   * reader accepts -- as a function of the content type when the reader
   * branches on it, since nobody knows which shape is coming until the
   * headers land. The pinned fetch buffers, so this cap is both the
   * memory bound and the early-cancellation point a streaming reader
   * used to provide: anything looser than the reader's own limit
   * quietly drains the difference from an endless stream. `'discard'`
   * marks a shape the reader refuses unread, so the socket closes at
   * the headers and the reader still gets to say why. Error statuses
   * never reach this cap; `request` gives them the error reader's.
   */
  maxResponseBytes?: number | ((contentType: string) => number | 'discard')
  /**
   * The caller throws a successful body away unread (a file write
   * answers with a patch of what was there before, which is nobody's
   * business), so the socket closes at the headers and the size of
   * what the device wanted to send can't fail the write.
   */
  discardResponseBody?: boolean
}

/**
 * What a file read may put on the wire, mirroring the branches in
 * `readOpenTerminalFile` exactly: escaped JSON gets the generous cap,
 * plain text (or no content type at all) gets the content cap itself,
 * and a binary type is refused unread.
 */
function fileReadResponseCap(contentType: string): number | 'discard' {
  if (contentType.includes('application/json')) return MAX_OPEN_TERMINAL_FILE_JSON_BYTES
  if (contentType.length > 0 && !contentType.startsWith('text/')) return 'discard'
  return MAX_FILE_CONTENT_BYTES
}

/**
 * The same for desktop images, mirroring `readImage`: an image (or an
 * unlabelled body) may reach the image cap, while anything else is
 * refused unread instead of being drained to 20 MiB first.
 */
function imageResponseCap(contentType: string): number | 'discard' {
  if (contentType.length > 0 && !contentType.toLowerCase().startsWith('image/')) return 'discard'
  return MAX_OPEN_TERMINAL_IMAGE_BYTES
}

function authHeaders(config: OpenTerminalConfig, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra }
  if (config.token) headers.authorization = `Bearer ${config.token}`
  return headers
}

/**
 * Longest device request URL the pinned fetch will consider. The base
 * URL itself is capped far tighter at save time; this only has to
 * leave room for a deep file path in a query string, which the shared
 * 2,048-character default doesn't.
 */
const MAX_OPEN_TERMINAL_REQUEST_URL_LENGTH = 128 * 1024

async function request(
  config: OpenTerminalConfig,
  pathname: string,
  options: RequestOptions = {},
): Promise<Response> {
  if (options.signal?.aborted) {
    throw new OpenTerminalRequestError(
      'upstream',
      'open-terminal is unreachable: request aborted',
      undefined,
      true,
    )
  }
  if (config.transport === 'tunnel' && config.deviceId) {
    return fetchViaNodeTunnel(config.deviceId, pathname, options.query, {
      ...options,
      method: options.method ?? 'GET',
      timeoutMs: options.timeoutMs ?? OPEN_TERMINAL_TIMEOUT_MS,
      maxResponseBytes: options.maxResponseBytes ?? MAX_OPEN_TERMINAL_JSON_BYTES,
    })
  }
  const url = new URL(pathname, `${config.baseUrl}/`)
  for (const [name, value] of Object.entries(options.query ?? {})) {
    url.searchParams.set(name, value)
  }
  try {
    // One DNS answer, checked under the device policy and then pinned
    // to, with fallback across its addresses only when a connection
    // never happened -- `localhost` commonly answers ::1 first while
    // Open Terminal listens on 127.0.0.1, and a tailnet name answers
    // both families too. Redirects are refused inside the pinned
    // fetch, so the bearer token can't be carried to an origin the
    // device picked.
    return await ssrfSafeFetch(url.toString(), {
      method: options.method ?? 'GET',
      headers: authHeaders(config, options.headers),
      body: options.body,
      policy: 'device',
      label: 'device baseUrl',
      lookup: config.dnsLookup,
      maxLength: MAX_OPEN_TERMINAL_REQUEST_URL_LENGTH,
      timeoutMs: options.timeoutMs ?? OPEN_TERMINAL_TIMEOUT_MS,
      signal: options.signal,
      // Decided at the headers, because that's when the shape is
      // known. An error page only ever feeds the 64 KiB error reader,
      // whatever the success it replaced would have been allowed --
      // a 401 to a screenshot request shouldn't get to stream 20 MiB.
      maxResponseBytes: ({ status, headers }) => {
        if (status < 200 || status >= 300) return MAX_OPEN_TERMINAL_ERROR_BYTES
        if (options.discardResponseBody) return 'discard'
        const raw = headers['content-type']
        const contentType = typeof raw === 'string' ? raw : ''
        return typeof options.maxResponseBytes === 'function'
          ? options.maxResponseBytes(contentType)
          : (options.maxResponseBytes ?? MAX_OPEN_TERMINAL_JSON_BYTES)
      },
    })
  } catch (err) {
    if (err instanceof SsrfResponseTooLargeError) {
      // An oversized error page still carries a status worth mapping
      // (401 stays "your token was rejected", 404 stays deletable),
      // and its body was past the error reader's cap anyway, so it
      // comes back empty for ensureOk to judge. Only a success nobody
      // can use is too_large, and it must never read as "unreachable".
      if (err.statusCode >= 300 && err.statusCode <= 599) {
        return new Response(null, { status: err.statusCode })
      }
      throw new OpenTerminalRequestError(
        'too_large',
        `open-terminal response exceeded ${err.maxResponseBytes} byte limit`,
        err.statusCode,
      )
    }
    throw asDeviceConnectError(err, config)
  }
}

/**
 * Map a transport failure onto the adapter's errors, keeping the three
 * answers a person needs told apart: the address isn't one the hub
 * will dial, the device tried to send the hub somewhere else, or the
 * device simply didn't answer. None of them carries the token, and
 * the configured URL is redacted out of anything the network stack
 * put in its own message.
 */
function asDeviceConnectError(err: unknown, config: OpenTerminalConfig): OpenTerminalRequestError {
  if (err instanceof SsrfRedirectError) {
    return new OpenTerminalRequestError(
      'upstream',
      `open-terminal answered with a redirect (HTTP ${err.status}), which the hub does not follow`,
      err.status,
      false,
    )
  }
  if (err instanceof SsrfBlockedError) {
    if (err.code === 'dns_failure') {
      return new OpenTerminalRequestError(
        'upstream',
        'open-terminal is unreachable: its hostname could not be resolved',
        undefined,
        true,
      )
    }
    // Deliberately `upstream`, not `bad_request`: callers read
    // bad_request as "the file isn't text" and similar, and a refused
    // address shouldn't be mistaken for one of those.
    return new OpenTerminalRequestError('upstream', err.message, undefined, false)
  }
  return new OpenTerminalRequestError(
    'upstream',
    `open-terminal is unreachable: ${errorMessageWithoutUrl(err, config.baseUrl, config.token)}`,
    undefined,
    true,
    extractTransportErrorCode(err),
  )
}

function extractTransportErrorCode(err: unknown): string | undefined {
  let cursor: unknown = err
  for (let depth = 0; depth < 3 && cursor && typeof cursor === 'object'; depth += 1) {
    const rec = cursor as { code?: unknown; cause?: unknown }
    if (typeof rec.code === 'string' && rec.code.length > 0) return rec.code
    cursor = rec.cause
  }
  return undefined
}
/** Throw the mapped error for a non-2xx Open Terminal response. */
async function ensureOk(response: Response, action: string, token = ''): Promise<void> {
  if (response.ok) return
  const status = response.status
  const detail = await readErrorDetail(response)
  const safeDetail = detail && token ? detail.split(token).join('[device credential]') : detail
  const suffix = safeDetail ? `: ${safeDetail}` : ''
  if (status === 404) {
    throw new OpenTerminalRequestError('not_found', `open-terminal ${action} failed${suffix}`, status)
  }
  if (status === 400 || status === 415) {
    throw new OpenTerminalRequestError('bad_request', `open-terminal ${action} failed${suffix}`, status)
  }
  if (status === 413) {
    throw new OpenTerminalRequestError('too_large', `open-terminal ${action} failed${suffix}`, status)
  }
  if (status === 401 || status === 403) {
    // A 401 is an authentication failure: the token wording stands, with the
    // upstream's own detail appended when it sent one. A 403 is different —
    // the token was accepted but the request is gated (e.g. Open Terminal's
    // macOS Screen Recording / Accessibility gate on the desktop endpoints
    // answers 403 with an explanatory detail) — so a 403 with a
    // (credential-redacted) detail surfaces that detail instead of blaming
    // the token; the token wording stays for detail-less rejections.
    throw new OpenTerminalRequestError(
      'upstream',
      status === 403 && safeDetail
        ? `open-terminal request failed (HTTP ${status}): ${safeDetail}`
        : `open-terminal rejected the device token (HTTP ${status})${suffix}`,
      status,
    )
  }
  throw new OpenTerminalRequestError('upstream', `open-terminal ${action} failed (HTTP ${status})`, status)
}

/** Hard streaming byte cap for desktop image responses (20 MiB, NEW-18). */
export const MAX_OPEN_TERMINAL_IMAGE_BYTES = 20 * 1024 * 1024
/** Hard streaming byte cap for Open Terminal JSON responses (2 MiB, NEW-18). */
export const MAX_OPEN_TERMINAL_JSON_BYTES = 2 * 1024 * 1024
const MAX_OPEN_TERMINAL_ERROR_BYTES = 64 * 1024
/** Wire cap for a JSON file read: escaping can inflate a capped file ~6x. */
const MAX_OPEN_TERMINAL_FILE_JSON_BYTES = 8 * 1024 * 1024

/**
 * Stream a Response body with a strict byte cap (`response.body.getReader()`),
 * cancelling the upstream stream immediately if the payload exceeds `maxBytes`
 * (NEW-18). Prevents compromised or buggy devices from exhausting hub memory.
 */
async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw new OpenTerminalRequestError(
        'too_large',
        `open-terminal ${label} exceeded ${maxBytes} byte limit`,
      )
    }
  }

  // A null body is an empty body (204 and friends); there's nothing
  // to read, bounded or otherwise.
  if (!response.body) return Buffer.alloc(0)

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new OpenTerminalRequestError(
          'too_large',
          `open-terminal ${label} exceeded ${maxBytes} byte limit`,
        )
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* already released */
    }
  }
  return Buffer.concat(chunks, total)
}

/**
 * Throw a response body away without reading it (#75). The call sites
 * that don't want the body used to drain it with `arrayBuffer()`,
 * which buffers however much a hostile or buggy device decides to
 * stream -- a file-write reply, of all things, could park gigabytes
 * in hub memory. Cancelling closes the stream where it stands; the
 * connection isn't reused, and that's a fine price.
 */
async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined)
}

async function readJson(response: Response, maxBytes = MAX_OPEN_TERMINAL_JSON_BYTES): Promise<unknown> {
  const bytes = await readBoundedBytes(response, maxBytes, 'JSON response')
  const text = bytes.toString('utf8')
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    throw new OpenTerminalRequestError('upstream', 'open-terminal returned a non-JSON response')
  }
}

/** Read a PNG (or other image) body; a non-image or empty body is a 502 upstream, >20 MiB is 413 too_large. */
async function readImage(response: Response, action: string): Promise<Buffer> {
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.length > 0 && !contentType.toLowerCase().startsWith('image/')) {
    await response.body?.cancel().catch(() => undefined)
    throw new OpenTerminalRequestError(
      'upstream',
      `open-terminal ${action} did not return an image (content-type ${contentType})`,
    )
  }
  const bytes = await readBoundedBytes(response, MAX_OPEN_TERMINAL_IMAGE_BYTES, action)
  if (bytes.length === 0) {
    throw new OpenTerminalRequestError('upstream', `open-terminal ${action} returned an empty image`)
  }
  return bytes
}

async function readErrorDetail(response: Response): Promise<string | null> {
  let text = ''
  try {
    const bytes = await readBoundedBytes(response, MAX_OPEN_TERMINAL_ERROR_BYTES, 'error response')
    text = bytes.toString('utf8')
  } catch {
    return null
  }
  if (!text) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed) && typeof parsed.detail === 'string' && parsed.detail.length <= 200) {
      return parsed.detail
    }
    if (isRecord(parsed) && typeof parsed.error === 'string' && parsed.error.length <= 200) {
      return parsed.error
    }
  } catch {
    // Non-JSON error page: fall through to the trimmed body.
  }
  const trimmed = text.trim()
  return trimmed.length > 0 && trimmed.length <= 200 ? trimmed : null
}

/**
 * Open one device WebSocket on a pinned, validated address.
 *
 * `ws` would otherwise resolve the name itself at connect time, which
 * is exactly the rebinding window the REST helper closed. So the base
 * URL is validated here, once, and each attempt hands `ws` a
 * `createConnection` that dials one address from that answer while the
 * entered name stays in the URL for `Host` and in the socket for TLS
 * SNI and certificate checking (see `createPinnedSocket`).
 *
 * Attempts walk the validated addresses in resolver order and move on
 * only when TCP never connected -- refused, unreachable, a reset or an
 * operating-system timeout during the handshake, or a connect-phase
 * timeout for the black-holed case, which is what a `localhost` that
 * answers ::1 first, or a tailnet name answering both families, needs
 * when Open Terminal listens on IPv4 alone. The phase is what decides,
 * not the code alone, since a reset after connecting means a peer was
 * there. Once a
 * peer has been reached the answer stands, whatever it was: a TLS
 * refusal, a 401 and a redirect are all final, because retrying them
 * elsewhere would be shopping for a different peer. Redirects are
 * never followed, explicitly rather than by `ws` default, so a device
 * can't hand the hub's bearer header to an origin it picked.
 */
async function openPinnedWebSocket(
  config: OpenTerminalConfig,
  wsUrl: string,
  options: { what: string; timeoutMs: number; headers?: Record<string, string> },
): Promise<WebSocket> {
  if (config.transport === 'tunnel' && config.deviceId) return openWebSocketViaNodeTunnel(config.deviceId, wsUrl, options)
  let validated: ValidatedOutboundUrl
  try {
    validated = await validateOpenTerminalBaseUrl(config.baseUrl, { lookup: config.dnsLookup })
  } catch (err) {
    throw asDeviceConnectError(err, config)
  }
  if (validated.addresses.length === 0) {
    throw new OpenTerminalRequestError(
      'upstream',
      'open-terminal is unreachable: its hostname resolved to no usable address',
    )
  }

  const deadline = Date.now() + options.timeoutMs
  let lastError: unknown = null
  for (const [index, pinned] of validated.addresses.entries()) {
    const state = { connected: false }
    try {
      return await attemptPinnedWebSocket(config, validated, pinned, wsUrl, options, {
        state,
        remainingMs: Math.max(1, deadline - Date.now()),
        addressesLeft: validated.addresses.length - index,
      })
    } catch (err) {
      lastError = err
      if (state.connected || !isOutboundConnectFailure(err) || Date.now() >= deadline) break
    }
  }
  if (lastError instanceof OpenTerminalRequestError) {
    throw new OpenTerminalRequestError(
      lastError.kind,
      redactConfiguredUrl(lastError.message, config.baseUrl, config.token),
      lastError.upstreamStatus,
    )
  }
  throw asDeviceConnectError(lastError, config)
}

function attemptPinnedWebSocket(
  config: OpenTerminalConfig,
  validated: ValidatedOutboundUrl,
  pinned: ValidatedOutboundUrl['addresses'][number],
  wsUrl: string,
  options: { what: string; timeoutMs: number; headers?: Record<string, string> },
  attempt: { state: { connected: boolean }; remainingMs: number; addressesLeft: number },
): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    let raw: ReturnType<typeof createPinnedSocket> | null = null
    const socket = new WebSocket(wsUrl, {
      headers: options.headers,
      followRedirects: false,
      createConnection: (() => {
        raw = createPinnedSocket(validated, pinned)
        raw.once('connect', () => {
          attempt.state.connected = true
          if (connectTimer) clearTimeout(connectTimer)
        })
        return raw
      }) as WebSocket.ClientOptions['createConnection'],
    })

    let settled = false
    let connectTimer: ReturnType<typeof setTimeout> | undefined
    const settle = (outcome: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (connectTimer) clearTimeout(connectTimer)
      socket.off('open', onOpen)
      socket.off('error', onError)
      socket.off('close', onClose)
      socket.off('unexpected-response', onUnexpected)
      // `ws` reports a terminate during the handshake by emitting
      // 'error' after the fact, and an EventEmitter with no error
      // listener throws that into the process. This no-op stays on
      // the socket; a caller's own error listener still sees
      // everything, it just isn't load-bearing for staying alive.
      socket.on('error', () => {})
      outcome()
    }
    const fail = (err: unknown): void =>
      settle(() => {
        try {
          socket.terminate()
        } catch {
          // Already gone.
        }
        reject(err)
      })

    const onOpen = (): void => settle(() => resolve(socket))
    // Raw network errors keep their code, because the caller decides
    // from it whether another validated address is worth trying.
    const onError = (err: Error): void => fail(err)
    const onClose = (code: number, reason: Buffer): void =>
      fail(
        new OpenTerminalRequestError(
          'upstream',
          `open-terminal closed the ${options.what} before it opened (${code}${reason.length ? `: ${redactConfiguredUrl(reason.toString('utf8'), config.baseUrl, config.token)}` : ''})`,
        ),
      )
    const onUnexpected = (
      req: { destroy: () => void },
      res: { statusCode?: number; destroy: () => void },
    ): void => {
      const status = res.statusCode ?? 0
      res.destroy()
      req.destroy()
      fail(
        new OpenTerminalRequestError(
          'upstream',
          status >= 300 && status < 400
            ? `open-terminal answered with a redirect (HTTP ${status}), which the hub does not follow`
            : `open-terminal is unreachable: Unexpected server response: ${status}`,
          status || undefined,
        ),
      )
    }

    const timer = setTimeout(
      () =>
        fail(
          new OpenTerminalRequestError(
            'upstream',
            `open-terminal did not open the ${options.what} within ${options.timeoutMs} ms`,
          ),
        ),
      attempt.remainingMs,
    )
    timer.unref?.()
    // A black-holed address shouldn't eat the whole budget while a
    // working one waits behind it, and the last address gets what's
    // left. The budget itself lives beside the REST one in `ssrf.ts`,
    // because the two copies had already drifted: this opener gave the
    // last address the remainder while REST cut it off at 1.5s, and
    // 1.5s wasn't enough for a cold tailnet handshake on either.
    const connectMs = outboundConnectAttemptMs(attempt.remainingMs, attempt.addressesLeft)
    if (connectMs !== null) {
      connectTimer = setTimeout(() => raw?.destroy(outboundConnectTimeoutError()), connectMs)
      connectTimer.unref?.()
    }

    socket.once('open', onOpen)
    socket.once('error', onError)
    socket.once('close', onClose)
    socket.once('unexpected-response', onUnexpected)
  })
}

/** Send the first auth frame, closing a socket that won't take it. */
function sendAuthFrame(
  socket: WebSocket,
  config: OpenTerminalConfig,
  what: string,
  auth: Record<string, unknown>,
): WebSocket {
  try {
    socket.send(JSON.stringify(auth))
  } catch (err) {
    try {
      socket.terminate()
    } catch {
      // Already gone.
    }
    throw new OpenTerminalRequestError(
      'upstream',
      `open-terminal ${what} failed: ${errorMessageWithoutUrl(err, config.baseUrl, config.token)}`,
    )
  }
  return socket
}

function writeInput(socket: WebSocket, data: string): void {
  if (socket.readyState !== WS_OPEN) return
  try {
    // Keystrokes are binary frames on the Open Terminal protocol.
    socket.send(Buffer.from(data, 'utf8'))
  } catch {
    // Socket went away mid-write.
  }
}

function terminalWebSocketUrl(baseUrl: string, terminalId: string): string {
  const url = new URL(`/api/terminals/${encodeURIComponent(terminalId)}`, `${baseUrl}/`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

function toFileEntry(raw: unknown, directory: string): DeviceFileEntry | null {
  if (!isRecord(raw)) return null
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name) return null
  const isDirectory = isDirectoryEntry(raw)
  const entry: DeviceFileEntry = {
    name,
    path: joinRemotePath(directory, name),
    type: isDirectory ? 'directory' : 'file',
  }
  if (!isDirectory && typeof raw.size === 'number' && Number.isFinite(raw.size)) {
    entry.size = Math.round(raw.size)
  }
  return entry
}

/** Join a remote directory path with an entry name using platform-appropriate separators. */
function joinRemotePath(directory: string, name: string): string {
  return joinDevicePath(directory, name)
}

/** Directory detection tolerant of `type`, `kind`, `isDirectory`, `is_dir`. */
function isDirectoryEntry(raw: Record<string, unknown>): boolean {
  const kind = raw.type ?? raw.kind ?? raw.entry_type
  if (typeof kind === 'string') {
    const lowered = kind.toLowerCase()
    if (lowered === 'directory' || lowered === 'dir' || lowered === 'folder') return true
    if (lowered === 'file' || lowered === 'symlink' || lowered === 'link') return false
  }
  return raw.isDirectory === true || raw.is_dir === true || raw.directory === true
}

function bufferFromRaw(raw: unknown): Buffer {
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[])
  if (raw instanceof ArrayBuffer) return Buffer.from(raw)
  return Buffer.from(String(raw))
}

/** Remove configured URLs/credentials from an upstream error message. */
function redactConfiguredUrl(message: string, baseUrl: string, token = ''): string {
  const candidates = new Set<string>([baseUrl, baseUrl.replace(/\/+$/, '')])
  try {
    const url = new URL(baseUrl)
    candidates.add(url.toString())
    candidates.add(url.origin)
    // Derived request URLs may omit the configured query/path while still
    // containing userinfo. Redact each credential component independently.
    candidates.add(url.username)
    candidates.add(url.password)
    for (const value of url.searchParams.values()) candidates.add(value)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    candidates.add(url.toString())
    candidates.add(url.origin)
  } catch {
    // Stored/request URLs are validated before use; still redact the raw value.
  }
  let redacted = message
  for (const candidate of [...candidates].filter(Boolean).sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(candidate).join('[device URL]')
  }
  if (token) redacted = redacted.split(token).join('[device credential]')
  return redacted
}

function errorMessageWithoutUrl(err: unknown, baseUrl: string, token = ''): string {
  return redactConfiguredUrl(errorMessage(err), baseUrl, token)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'request timed out'
    if (err.message) return err.message
  }
  return 'unknown error'
}

export { DEFAULT_TERMINAL_COLS, DEFAULT_TERMINAL_ROWS }
