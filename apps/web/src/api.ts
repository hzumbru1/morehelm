import type { OwnerAgentId, PlanUsage } from '@morehelm/shared'
/**
 * Typed client for the MoreHelm HTTP API.
 *
 * Calls use a relative base (`''`) so Vite's dev proxy forwards `/api` to the
 * Fastify server on :8787; session auth is the `wb_session` cookie, so every
 * request is sent with `credentials: 'same-origin'`.
 */
import type {
  ActivityFeed,
  ActivepiecesOrgConfig,
  ActivepiecesProbeResponse,
  ActivepiecesStatusResponse,
  ActivepiecesUserConnection,
  McpImportPreviewResult,
  ToolSearchResult,
  WebSearchResponse,
  WebSearchSettingsView,
  AppNotification,
  BranchPromptResult,
  BranchSelectResult,
  BrowserBridgeStatus,
  BrowserExtensionMintResult,
  BrowserExtensionToken,
  ChatAttachment,
  ChatMessage,
  Conversation,
  ConversationApprovalMode,
  ConversationContext,
  ContextBlockEntry,
  ContextSnapshot,
  ContextSnapshotDiff,
  ConversationCheckpoint,
  Device,
  DeviceAccessLevel,
  DeviceActivityEntry,
  DeviceAgentHealth,
  DeviceCredentialDelivery,
  DeviceGrant,
  DeviceGrantRequest,
  DeviceLocalProvider,
  DeviceLocalProviders,
  DeviceMcpStatus,
  DeviceKind,
  DefaultModelSettings,
  DeviceProviders,
  DeviceSandboxPolicy,
  DeviceSharingDisclosure,
  DeviceSharingOverview,
  GitCommitResult,
  GitDiffResult,
  GitPrResult,
  GitStatus,
  HarnessId,
  HubOpenTerminalStatus,
  LegalAcceptanceStatus,
  LegalDocuments,
  LocalProviderKind,
  LocalProviderProbe,
  Model3dEdit,
  Model3dSourceEngine,
  ModelServerScanResult,
  OrgGroup,
  OrgSharedModel,
  SharedModelVisibility,
  McpDeviceSyncSummary,
  McpDeviceScope,
  McpExtensionEnableResult,
  McpCheckResult,
  McpServer,
  McpServerType,
  OrgPermitDevice,
  McpSyncResult,
  McpUserConfigField,
  OAuthConnectorProvider,
  MemoryCategory,
  MemoryListResponse,
  MemorySettings,
  NotificationList,
  NotificationPreferences,
  OrgDiagnosticsReport,
  OrgGovernancePolicy,
  SiemDeliveryStats,
  OrgImportPreview,
  OrgImportResult,
  OrgPlugin,
  OrgSkill,
  Project,
  ProjectCommand,
  ProjectSearchResponse,
  ProjectSharing,
  ProjectSharingInput,
  PromptEffort,
  PromptResponseStyle,
  PromptResult,
  SavedPrompt,
  ProviderCredential,
  PushPublicKey,
  QueuedPrompt,
  ResearchDepth,
  ResearchRun,
  ResponseStyle,
  ReplyChange,
  RewindResult,
  UndoResult,
  ArtifactComment,
  ArtifactCommentAnchorKind,
  ArtifactCommentStatus,
  RichArtifact,
  RichArtifactKind,
  RichArtifactSummary,
  RichArtifactVersionContent,
  Role,
  ApiTokenScope,
  ApiTokenSummary,
  ScheduledTask,
  ScheduledTaskRun,
  ScimGroupSummary,
  ScimTokenSummary,
  SkillSyncResult,
  TotpSetupResponse,
  TotpStatus,
  TranscribeResult,
  UserMcpCredentialSummary,
  TranscribeStatus,
  UserInstructions,
  UserMemory,
  UserOrgSkillSettings,
  SearchResponse,
  SessionUser,
  StreamEvent,
  Usage,
  UserSession,
  VoiceCapabilities,
  QuestionAnswers,
} from '@morehelm/shared'

/** Error thrown for non-2xx responses (and network failures, with status 0). */
export class ApiError extends Error {
  readonly status: number
  /** The parsed error body, for errors that carry more than a message. */
  readonly data?: unknown

  constructor(status: number, message: string, data?: unknown) {
    super(message)
    this.data = data
    this.name = 'ApiError'
    this.status = status
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err.trim()) return err.trim()
  if (isRecord(err) && typeof err.message === 'string' && err.message.trim()) {
    return err.message.trim()
  }
  return 'unexpected error'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Accept either a bare array or `{ [key]: T[] }` response envelopes. */
function unwrapList<T>(data: unknown, key: string): T[] {
  if (Array.isArray(data)) return data as T[]
  if (isRecord(data) && Array.isArray(data[key])) return data[key] as T[]
  return []
}

/** Accept either `{ [key]: T }` envelopes or the bare object. */
function unwrapItem<T>(data: unknown, key: string): T {
  if (isRecord(data) && isRecord(data[key])) return data[key] as T
  return data as T
}

/* --------------------------------------------------------------- csrf ----- */

/**
 * CSRF token for state-changing browser requests (see docs/tls-and-csrf.md).
 *
 * The hub issues a double-submit token from `GET /api/auth/csrf` and sets it
 * as the readable `morehelm_csrf` cookie; unsafe requests send it back as
 * the `x-csrf-token` header. The token is cached in memory (never in
 * localStorage) and re-fetched once after a CSRF rejection, since the first
 * attempt was rejected before any handler ran and is therefore safe to
 * repeat. WebSocket handshakes cannot carry headers, so the socket URL
 * helpers append the cached token as `?csrfToken=` instead (callers await
 * `ensureCsrfToken()` before opening a socket).
 */
const CSRF_HEADER = 'x-csrf-token'
const CSRF_ERROR = 'csrf token missing or invalid'
let cachedCsrfToken: string | null = null
let csrfTokenRequest: Promise<string> | null = null

/** Cached token without a network round-trip (for WebSocket URLs). */
export function getCachedCsrfToken(): string | null {
  return cachedCsrfToken
}

/** Fetch (and cache) the hub's CSRF token; concurrent callers share one fetch. */
export async function ensureCsrfToken(): Promise<string> {
  if (cachedCsrfToken) return cachedCsrfToken
  if (!csrfTokenRequest) {
    csrfTokenRequest = (async () => {
      try {
        const response = await fetch('/api/auth/csrf', { credentials: 'same-origin' })
        if (!response.ok) {
          throw new ApiError(response.status, `csrf token request failed (${response.status})`)
        }
        const data: unknown = await response.json().catch(() => null)
        const token = isRecord(data) && typeof data.csrfToken === 'string' ? data.csrfToken : ''
        if (!token) throw new ApiError(0, 'hub did not return a csrf token')
        cachedCsrfToken = token
        return token
      } finally {
        csrfTokenRequest = null
      }
    })()
  }
  return csrfTokenRequest
}

function isUnsafeMethod(method: string | undefined): boolean {
  const normalized = (method ?? 'GET').toUpperCase()
  return normalized !== 'GET' && normalized !== 'HEAD' && normalized !== 'OPTIONS'
}

/** True when a request body can be sent twice (string/empty only — never a stream). */
function isRetryableBody(body: BodyInit | null | undefined): boolean {
  return body === undefined || body === null || typeof body === 'string'
}

/** True when a cloned response is the hub's CSRF rejection (also clears the stale cache). */
async function isCsrfRejection(response: Response): Promise<boolean> {
  try {
    const data: unknown = JSON.parse(await response.text())
    if (isRecord(data) && data.error === CSRF_ERROR) {
      cachedCsrfToken = null
      return true
    }
  } catch {
    /* not JSON — not a CSRF rejection */
  }
  return false
}

/**
 * `fetch` with CSRF handling for unsafe methods: attach the token header,
 * and retry once with a fresh token after a CSRF rejection. A missing token
 * (older hub, unreachable endpoint) does not block the request — the hub's
 * same-origin guard still applies, and a hub that requires the token answers
 * 403 with a clear error. Network failures throw and are translated by the
 * callers (`request`/`rawFetch`) into `ApiError(0, …)` as before.
 */
async function doFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  if (init.body !== undefined && init.body !== null && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }

  if (isUnsafeMethod(init.method)) {
    try {
      headers.set(CSRF_HEADER, await ensureCsrfToken())
    } catch {
      /* no token available — send the request anyway (see above) */
    }
  }

  let response = await fetch(`${path}`, { credentials: 'same-origin', ...init, headers })
  if (
    response.status === 403 &&
    isUnsafeMethod(init.method) &&
    (await isCsrfRejection(response.clone()))
  ) {
    if (!isRetryableBody(init.body)) return response
    try {
      headers.set(CSRF_HEADER, await ensureCsrfToken())
    } catch {
      return response
    }
    response = await fetch(`${path}`, { credentials: 'same-origin', ...init, headers })
  }
  return response
}

export const SESSION_UNAUTHORIZED_EVENT = 'morehelm:session-unauthorized'

/**
 * True when an HTTP 401 indicates a revoked/expired session cookie rather than
 * a login attempt or an inline admin re-authentication password/2FA typo.
 */
export function shouldEmitSessionUnauthorized(
  path: string,
  status: number,
  message: string,
): boolean {
  if (status !== 401) return false
  if (message.trim().toLowerCase() !== 'unauthorized') return false
  return !path.startsWith('/api/auth/')
}

export function onSessionUnauthorized(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const handler = () => listener()
  window.addEventListener(SESSION_UNAUTHORIZED_EVENT, handler)
  return () => window.removeEventListener(SESSION_UNAUTHORIZED_EVENT, handler)
}

function notifyIfSessionUnauthorized(path: string, status: number, message: string): void {
  if (!shouldEmitSessionUnauthorized(path, status, message)) return
  cachedCsrfToken = null
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SESSION_UNAUTHORIZED_EVENT))
  }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await doFetch(path, init)
  } catch {
    throw new ApiError(0, 'network error — is the server running on :8787?')
  }

  if (response.status === 204) return undefined as T

  const text = await response.text()
  let data: unknown
  if (text.length > 0) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }

  if (!response.ok) {
    const fallback = `request failed (${response.status})`
    const message =
      isRecord(data) && typeof data.error === 'string' && data.error.length > 0 ? data.error : fallback
    notifyIfSessionUnauthorized(path, response.status, message)
    throw new ApiError(response.status, message, data)
  }

  return data as T
}

function post<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

/* ---------------------------------------------------------------- auth ---- */

/** Client-side mirrors of the server's shared password policy. */
export const MIN_PASSWORD_LENGTH = 12
export const MAX_PASSWORD_LENGTH = 256

/** Public registration state for the login screen; contains no user details. */
export interface AuthStatus {
  registrationEnabled: boolean
  setupRequired: boolean
}

export function getAuthStatus(): Promise<AuthStatus> {
  return request<AuthStatus>('/api/auth/status')
}

export function getSession(): Promise<SessionUser> {
  return request<SessionUser>('/api/auth/me')
}

export function login(email: string, password: string, totpCode?: string): Promise<SessionUser> {
  const body: Record<string, unknown> = { email, password }
  if (totpCode && totpCode.trim()) body.totpCode = totpCode.trim()
  return post<SessionUser>('/api/auth/login', body)
}

export function register(
  email: string,
  password: string,
  name: string,
  setupToken?: string,
): Promise<SessionUser> {
  const body: Record<string, unknown> = { email, password, name }
  // Preserve the original request shape for existing callers and servers when
  // no bootstrap token is needed. Tokens are compared exactly, never trimmed.
  if (setupToken !== undefined) body.setupToken = setupToken
  return post<SessionUser>('/api/auth/register', body)
}

export function logout(): Promise<{ ok: boolean }> {
  return post<{ ok: boolean }>('/api/auth/logout')
}

/**
 * Change the signed-in account's password. The server revokes every old session
 * and sets a fresh HttpOnly cookie before returning the current SessionUser.
 */
export function changePassword(
  currentPassword: string,
  newPassword: string,
  totpCode?: string,
): Promise<SessionUser> {
  const body: Record<string, string> = { currentPassword, newPassword }
  if (totpCode && totpCode.trim()) body.totpCode = totpCode.trim()
  return post<SessionUser>('/api/account/password', body)
}

/** `GET /api/account/sessions` — the signed-in user's live sessions. */
export function listAccountSessions(): Promise<{ sessions: UserSession[] }> {
  return request<{ sessions: UserSession[] }>('/api/account/sessions')
}

/**
 * `DELETE /api/account/sessions/:id` — revoke one session; its token
 * stops working immediately. Revoking the current session signs this
 * browser out (the response reports `current: true`).
 */
export function revokeAccountSession(id: string): Promise<{ ok: boolean; current: boolean }> {
  return request<{ ok: boolean; current: boolean }>(
    `/api/account/sessions/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  )
}

/** `POST /api/account/sessions/revoke-others` — revoke every session except the current one. */
export function revokeOtherAccountSessions(): Promise<{ ok: boolean; revoked: number }> {
  return post<{ ok: boolean; revoked: number }>('/api/account/sessions/revoke-others', {})
}

/* ----------------------------------------------------------------- sso ---- */

/** Same-origin path that starts the OIDC redirect flow (a full-page navigation). */
export const SSO_START_PATH = '/api/auth/oidc/start'

/** Result of `GET /api/auth/oidc/status` (public — used on the login screen). */
export interface OidcStatus {
  /** True when the server has a working OIDC provider configured. */
  enabled: boolean
  /** Same-origin path that begins the redirect flow; `null` when disabled. */
  loginUrl: string | null
}

/**
 * `GET /api/auth/oidc/status`.
 *
 * A missing/old server or an unexpected body must never break the password
 * form: callers treat any failure as "SSO disabled". Only transport/HTTP errors
 * propagate, so the login screen can catch and hide the button.
 */
export function getOidcStatus(): Promise<OidcStatus> {
  return request<unknown>('/api/auth/oidc/status').then(normalizeOidcStatus)
}

/** Tolerate the documented `{enabled, loginUrl}` reply plus nested/legacy shapes. */
function normalizeOidcStatus(data: unknown): OidcStatus {
  if (typeof data === 'boolean') {
    return { enabled: data, loginUrl: data ? SSO_START_PATH : null }
  }
  const record = isRecord(data) ? data : {}
  const inner = isRecord(record.oidc) ? record.oidc : isRecord(record.sso) ? record.sso : record
  const enabled = inner.enabled === true || inner.available === true || inner.configured === true
  const reportedLoginUrl = firstString(inner, ['loginUrl', 'login_url', 'startUrl', 'start_url'])
  return {
    enabled,
    loginUrl: enabled ? (reportedLoginUrl ?? SSO_START_PATH) : null,
  }
}

/* ------------------------------------------------------------- devices ---- */

/**
 * True when `device` belongs to `currentUserId` (not a shared grant, admin
 * summary, or requestable-only summary row). Legacy rows without `ownerUserId`
 * are treated as owned when they do not carry a delegated `accessLevel`.
 */
export function isOwnedDevice(device: Device, currentUserId?: string | null): boolean {
  return (
    !device.accessLevel &&
    (!device.ownerUserId || (Boolean(currentUserId) && device.ownerUserId === currentUserId))
  )
}

/**
 * True when `currentUserId` can run work on `device`: connected and either
 * owned by them or actively shared with `'full'` access. Excludes disconnected
 * devices, `'read'` (Look) grants, admin summaries, and requestable-only rows.
 */
export function isRunnableDevice(device: Device, currentUserId?: string | null): boolean {
  return !device.disconnectedAt && (isOwnedDevice(device, currentUserId) || device.accessLevel === 'full')
}

export function listDevices(): Promise<Device[]> {
  return request<Device[]>('/api/devices')
}

/** Fields accepted by `POST /api/devices` (flat — no nested config/token). */
export interface CreateDeviceInput {
  name: string
  kind: DeviceKind
  /** Required for `open-terminal` devices (http/https URL). */
  baseUrl?: string
  /** Required for `open-terminal` devices; never returned by the API. */
  token?: string
  /** Execution sandbox policy for this device (`none`, `workspace`, `read-only`). */
  sandbox?: DeviceSandboxPolicy
}

export function createDevice(input: CreateDeviceInput): Promise<Device> {
  const body: Record<string, unknown> = { name: input.name, kind: input.kind }
  const baseUrl = input.baseUrl?.trim()
  const token = input.token?.trim()
  if (baseUrl) body.baseUrl = baseUrl
  if (token) body.token = token
  if (input.sandbox !== undefined) body.sandbox = input.sandbox
  return post<Device>('/api/devices', body)
}

/* ------------------------------------------------------------- pairing ---- */

/** A minted node-pairing code; the plaintext code is shown once, in the wizard. */
export interface PairingCodeMint {
  pairingId: string
  code: string
  expiresAt: string
}

/** Wizard poll result for a minted pairing code. */
export interface PairingStatus {
  status: 'waiting' | 'claimed' | 'expired'
  deviceId?: string
  deviceName?: string
}

/** Mint a single-use pairing code (owner/admin; see docs/add-computers.md). */
export function mintPairingCode(): Promise<PairingCodeMint> {
  return post<PairingCodeMint>('/api/devices/pairing-codes', {})
}

/** Poll a minted code until the node claims it (or it expires). */
export function getPairingStatus(pairingId: string): Promise<PairingStatus> {
  return request<PairingStatus>(`/api/devices/pairing-codes/${encodeURIComponent(pairingId)}`)
}

/**
 * Fields accepted by `PATCH /api/devices/:id` (owner/admin only).
 *
 * Only include keys that actually change: an omitted key keeps the stored
 * value. In particular an omitted `token` keeps the current device token — a
 * blank token is *not* "keep", the server rejects it, so callers omit the key.
 */
export interface UpdateDeviceInput {
  name?: string
  /** `open-terminal` only; must be an absolute http(s) URL when present. */
  baseUrl?: string
  /** `open-terminal` only; replaces the stored token when present. */
  token?: string
  /** Execution sandbox policy update (`none`, `workspace`, `read-only`). */
  sandbox?: DeviceSandboxPolicy
}

/** `PATCH /api/devices/:id` — rename a device and/or update its connection settings. */
export function updateDevice(deviceId: string, input: UpdateDeviceInput): Promise<Device> {
  const body: Record<string, unknown> = {}
  const name = input.name?.trim()
  if (name) body.name = name
  const baseUrl = input.baseUrl?.trim()
  if (baseUrl) body.baseUrl = baseUrl
  const token = input.token?.trim()
  if (token) body.token = token
  if (input.sandbox !== undefined) body.sandbox = input.sandbox
  return request<Device>(`/api/devices/${encodeURIComponent(deviceId)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

/** `DELETE /api/devices/:id` — remove a device (its owner only). */
export function deleteDevice(deviceId: string): Promise<void> {
  return request<void>(`/api/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' })
}

/**
 * `POST /api/devices/:id/disconnect` — sever a device: the hub refuses
 * all traffic to it until its owner reconnects it. The device's owner
 * or an org owner/admin may disconnect; that is the only power an
 * admin holds over another member's device.
 */
export function disconnectDevice(deviceId: string): Promise<Device> {
  return post<Device>(`/api/devices/${encodeURIComponent(deviceId)}/disconnect`, {})
}

/** `POST /api/devices/:id/reconnect` — clear the severed state (device owner only). */
export function reconnectDevice(deviceId: string): Promise<Device> {
  return post<Device>(`/api/devices/${encodeURIComponent(deviceId)}/reconnect`, {})
}

export interface EnableDeviceTunnelResult {
  ok: true
  deviceId: string
  tunnelToken: string
}

export interface RotateDeviceTunnelTokenResult {
  ok: true
  tunnelToken: string
}

/** `POST /api/devices/:id/enable-tunnel` — migrate a Direct open-terminal device to Outbound Tunnel in place. */
export function enableDeviceTunnel(deviceId: string): Promise<EnableDeviceTunnelResult> {
  return post<EnableDeviceTunnelResult>(`/api/devices/${encodeURIComponent(deviceId)}/enable-tunnel`, {})
}

/** `POST /api/devices/:id/rotate-tunnel-token` — issue a fresh one-time tunnel token and revoke the old one. */
export function rotateDeviceTunnelToken(deviceId: string): Promise<RotateDeviceTunnelTokenResult> {
  return post<RotateDeviceTunnelTokenResult>(
    `/api/devices/${encodeURIComponent(deviceId)}/rotate-tunnel-token`,
    {},
  )
}

/** `GET /api/devices/hub-terminal` — instance-admin status of the hub's own Open Terminal. */
export function getHubOpenTerminalStatus(): Promise<HubOpenTerminalStatus> {
  return request<HubOpenTerminalStatus>('/api/devices/hub-terminal')
}

/** `POST /api/devices/hub-terminal/connect` — 1-click connect for the hub's own Open Terminal. */
export function connectHubOpenTerminal(): Promise<Device> {
  return post<Device>('/api/devices/hub-terminal/connect', {})
}

/* ----------------------------------------------------- device sharing ---- */

export interface CreateDeviceGrantInput {
  granteeUserId: string
  level: DeviceAccessLevel
  reason: string
  expiresAt: string
  password?: string
  totpCode?: string
}

export interface UpdateDeviceGrantInput {
  level?: DeviceAccessLevel
  reason?: string
  expiresAt?: string
  password?: string
  totpCode?: string
}

export interface CreateDeviceGrantRequestInput {
  requestedLevel: DeviceAccessLevel
  reason: string
  requestedDurationHours: number
}

export interface ResolveDeviceGrantRequestInput {
  decision: 'approve' | 'deny'
  expiresAt?: string
  password?: string
  totpCode?: string
}

/** `GET /api/devices/sharing` — owner's sharing overview across owned devices. */
export function getDeviceSharingOverview(): Promise<DeviceSharingOverview> {
  return request<DeviceSharingOverview>('/api/devices/sharing')
}

/** `GET /api/devices/:id/grants` — grants (active & historical) and requests for a device. */
export function listDeviceGrants(
  deviceId: string,
): Promise<{
  deviceId: string
  requestable: boolean
  grants: DeviceGrant[]
  requests: DeviceGrantRequest[]
}> {
  return request<{
    deviceId: string
    requestable: boolean
    grants: DeviceGrant[]
    requests: DeviceGrantRequest[]
  }>(`/api/devices/${encodeURIComponent(deviceId)}/grants`)
}

/** `POST /api/devices/:id/grants` — grant a member access to a device (fresh re-auth required for `full`). */
export function createDeviceGrant(
  deviceId: string,
  input: CreateDeviceGrantInput,
): Promise<DeviceGrant> {
  const body: Record<string, unknown> = {
    granteeUserId: input.granteeUserId,
    level: input.level,
    reason: input.reason,
    expiresAt: input.expiresAt,
  }
  if (input.password) body.password = input.password
  if (input.totpCode?.trim()) body.totpCode = input.totpCode.trim()
  return post<DeviceGrant>(`/api/devices/${encodeURIComponent(deviceId)}/grants`, body)
}

/** `PATCH /api/devices/:id/grants/:grantId` — update or downgrade a grant. */
export function updateDeviceGrant(
  deviceId: string,
  grantId: string,
  input: UpdateDeviceGrantInput,
): Promise<DeviceGrant> {
  const body: Record<string, unknown> = {}
  if (input.level !== undefined) body.level = input.level
  if (input.reason !== undefined) body.reason = input.reason
  if (input.expiresAt !== undefined) body.expiresAt = input.expiresAt
  if (input.password) body.password = input.password
  if (input.totpCode?.trim()) body.totpCode = input.totpCode.trim()
  return request<DeviceGrant>(
    `/api/devices/${encodeURIComponent(deviceId)}/grants/${encodeURIComponent(grantId)}`,
    { method: 'PATCH', body: JSON.stringify(body) },
  )
}

/** `DELETE /api/devices/:id/grants/:grantId` — revoke an active grant. */
export function revokeDeviceGrant(deviceId: string, grantId: string): Promise<{ ok: true }> {
  return request<{ ok: true }>(
    `/api/devices/${encodeURIComponent(deviceId)}/grants/${encodeURIComponent(grantId)}`,
    { method: 'DELETE' },
  )
}

/** `PATCH /api/devices/:id/requestable` — allow or disallow members from requesting access. */
export function setDeviceRequestable(
  deviceId: string,
  requestable: boolean,
): Promise<{ requestable: boolean }> {
  return request<{ requestable: boolean }>(
    `/api/devices/${encodeURIComponent(deviceId)}/requestable`,
    { method: 'PATCH', body: JSON.stringify({ requestable }) },
  )
}

/** `POST /api/devices/:id/grant-requests` — request access to a requestable device. */
export function createDeviceGrantRequest(
  deviceId: string,
  input: CreateDeviceGrantRequestInput,
): Promise<DeviceGrantRequest> {
  return post<DeviceGrantRequest>(
    `/api/devices/${encodeURIComponent(deviceId)}/grant-requests`,
    input,
  )
}

/** `POST /api/devices/:id/grant-requests/:requestId/resolve` — approve or deny a pending request. */
export function resolveDeviceGrantRequest(
  deviceId: string,
  requestId: string,
  input: ResolveDeviceGrantRequestInput,
): Promise<{ request: DeviceGrantRequest | null; grant: DeviceGrant | null }> {
  const body: Record<string, unknown> = { decision: input.decision }
  if (input.expiresAt !== undefined) body.expiresAt = input.expiresAt
  if (input.password) body.password = input.password
  if (input.totpCode?.trim()) body.totpCode = input.totpCode.trim()
  return post<{ request: DeviceGrantRequest | null; grant: DeviceGrant | null }>(
    `/api/devices/${encodeURIComponent(deviceId)}/grant-requests/${encodeURIComponent(requestId)}/resolve`,
    body,
  )
}

/** `GET /api/devices/:id/activity` — per-device audit entries (safe metadata only). */
export function getDeviceActivity(
  deviceId: string,
): Promise<{ entries: DeviceActivityEntry[] }> {
  return request<{ entries: DeviceActivityEntry[] }>(
    `/api/devices/${encodeURIComponent(deviceId)}/activity`,
  )
}

/** `GET /api/devices/:id/sharing-disclosure` — metadata-only disclosure of MCPs/credentials on this device. */
export function getDeviceSharingDisclosure(deviceId: string): Promise<DeviceSharingDisclosure> {
  return request<DeviceSharingDisclosure>(
    `/api/devices/${encodeURIComponent(deviceId)}/sharing-disclosure`,
  )
}

/* --------------------------------------------------------- providers ---- */

/** `GET /api/devices/:deviceId/providers` — providers/models on one device. */
export function getDeviceProviders(
  deviceId: string,
  signal?: AbortSignal,
  harness?: HarnessId,
): Promise<DeviceProviders> {
  const query = harness && harness !== 'opencode' ? `?harness=${harness}` : ''
  return request<DeviceProviders>(`/api/devices/${encodeURIComponent(deviceId)}/providers${query}`, {
    signal,
  })
}

/** Claude, Codex, and Gemini, when this computer has them and the person owns it. */
export function getDeviceAgents(
  deviceId: string,
  signal?: AbortSignal,
): Promise<{ agents: { harness: OwnerAgentId; available: boolean }[] }> {
  return request(`/api/devices/${encodeURIComponent(deviceId)}/agents`, { signal })
}

/** What Claude or Codex last reported of the plan on this computer; only its owner is told. */
export function getPlanUsage(deviceId: string, harness: HarnessId): Promise<{ usage: PlanUsage | null }> {
  return request(`/api/devices/${encodeURIComponent(deviceId)}/plan-usage?harness=${harness}`)
}

/** `GET /api/default-model` — the workspace's default model, the caller's own and what can be chosen. */
export function getDefaultModels(): Promise<DefaultModelSettings> {
  return request<DefaultModelSettings>('/api/default-model')
}

/** Set or clear (null) a default model; `org` is for owners and admins. */
export function setDefaultModel(scope: 'org' | 'user', model: string | null): Promise<DefaultModelSettings> {
  return request<DefaultModelSettings>(scope === 'org' ? '/api/org/default-model' : '/api/default-model', {
    method: 'PUT',
    body: JSON.stringify({ model }),
  })
}

/** `GET /api/devices/:deviceId/health` — agent health for one device. */
export function getDeviceHealth(
  deviceId: string,
  signal?: AbortSignal,
): Promise<DeviceAgentHealth> {
  return request<DeviceAgentHealth>(`/api/devices/${encodeURIComponent(deviceId)}/health`, {
    signal,
  })
}

/** `GET /api/providers/credentials` — stored provider credentials (no secrets). */
export function listProviderCredentials(): Promise<ProviderCredential[]> {
  return request<unknown>('/api/providers/credentials').then((data) =>
    unwrapList<ProviderCredential>(data, 'credentials'),
  )
}

/**
 * `PUT /api/providers/credentials/:provider` — store a provider API key
 * (owner/admin only). The secret is sealed server-side and never returned;
 * `envVar` defaults to the provider's usual variable (e.g. ANTHROPIC_API_KEY).
 */
export function setProviderCredential(
  provider: string,
  secret: string,
  envVar?: string,
): Promise<ProviderCredential> {
  const body: Record<string, unknown> = { secret }
  if (envVar) body.envVar = envVar
  return request<ProviderCredential>(
    `/api/providers/credentials/${encodeURIComponent(provider)}`,
    { method: 'PUT', body: JSON.stringify(body) },
  )
}

/** `DELETE /api/providers/credentials/:provider` — clear a stored key. */
export function deleteProviderCredential(provider: string): Promise<void> {
  return request<void>(`/api/providers/credentials/${encodeURIComponent(provider)}`, {
    method: 'DELETE',
  })
}

/**
 * `POST /api/devices/:deviceId/providers/credentials/:provider/deliver` —
 * deliver the org's stored key for one provider to a remote device's
 * OpenCode config (owner/admin only). The key itself is never returned.
 */
export function deliverProviderCredentialToDevice(
  deviceId: string,
  provider: string,
  force = false,
): Promise<DeviceCredentialDelivery> {
  return request<DeviceCredentialDelivery>(
    `/api/devices/${encodeURIComponent(deviceId)}/providers/credentials/${encodeURIComponent(provider)}/deliver${force ? '?force=true' : ''}`,
    { method: 'POST' },
  )
}

/**
 * `DELETE /api/devices/:deviceId/providers/credentials/:provider/deliver` —
 * remove a previously delivered key from a remote device (owner/admin only).
 */
export function removeDeliveredProviderCredential(
  deviceId: string,
  provider: string,
  force = false,
): Promise<{ ok: boolean; deviceId: string; provider: string; removed: boolean }> {
  return request<{ ok: boolean; deviceId: string; provider: string; removed: boolean }>(
    `/api/devices/${encodeURIComponent(deviceId)}/providers/credentials/${encodeURIComponent(provider)}/deliver${force ? '?force=true' : ''}`,
    { method: 'DELETE' },
  )
}

/* -------------------------------------------------- local providers ---- */

/** `GET /api/devices/:deviceId/local-providers` — configured local endpoints. */
export function listDeviceLocalProviders(deviceId: string): Promise<DeviceLocalProvider[]> {
  return request<DeviceLocalProviders>(
    `/api/devices/${encodeURIComponent(deviceId)}/local-providers`,
  ).then((data) => data.providers)
}

/**
 * `PUT /api/devices/:deviceId/local-providers/:provider` — configure one
 * local endpoint (owner/admin only). `models` is the custom endpoint's
 * model list; omit it for Ollama / LM Studio / vLLM (discovered live).
 * `apiKey` is the endpoint's optional API key, write-only: pass a string
 * to set/replace it, `null` to clear it, or omit it to keep the stored
 * key untouched.
 */
export function setDeviceLocalProvider(
  deviceId: string,
  provider: string,
  kind: LocalProviderKind,
  baseUrl: string,
  models?: string[],
  apiKey?: string | null,
): Promise<DeviceLocalProvider> {
  const body: Record<string, unknown> = { kind, baseUrl }
  if (models !== undefined) body.models = models
  if (apiKey !== undefined) body.apiKey = apiKey
  return request<DeviceLocalProvider>(
    `/api/devices/${encodeURIComponent(deviceId)}/local-providers/${encodeURIComponent(provider)}`,
    { method: 'PUT', body: JSON.stringify(body) },
  )
}

/** `DELETE /api/devices/:deviceId/local-providers/:provider` — remove one. */
export function deleteDeviceLocalProvider(
  deviceId: string,
  provider: string,
): Promise<void> {
  return request<void>(
    `/api/devices/${encodeURIComponent(deviceId)}/local-providers/${encodeURIComponent(provider)}`,
    { method: 'DELETE' },
  )
}

/**
 * `POST /api/devices/:deviceId/local-providers/:provider/deliver` — deliver
 * one endpoint into a remote device's OpenCode config (owner/admin only).
 */
export function deliverLocalProviderToDevice(
  deviceId: string,
  provider: string,
  force = false,
): Promise<{ deviceId: string; provider: string; deliveredAt: string }> {
  return request<{ deviceId: string; provider: string; deliveredAt: string }>(
    `/api/devices/${encodeURIComponent(deviceId)}/local-providers/${encodeURIComponent(provider)}/deliver${force ? '?force=true' : ''}`,
    { method: 'POST' },
  )
}

/**
 * `DELETE /api/devices/:deviceId/local-providers/:provider/deliver` —
 * remove a previously delivered endpoint from a remote device.
 */
export function removeDeliveredLocalProvider(
  deviceId: string,
  provider: string,
  force = false,
): Promise<{ ok: boolean; deviceId: string; provider: string; removed: boolean }> {
  return request<{ ok: boolean; deviceId: string; provider: string; removed: boolean }>(
    `/api/devices/${encodeURIComponent(deviceId)}/local-providers/${encodeURIComponent(provider)}/deliver${force ? '?force=true' : ''}`,
    { method: 'DELETE' },
  )
}

/**
 * `POST /api/devices/:deviceId/local-providers/:provider/discover` — probe
 * one endpoint now (local devices only) and return the models it offers.
 */
export function discoverDeviceLocalProvider(
  deviceId: string,
  provider: string,
): Promise<LocalProviderProbe> {
  return request<LocalProviderProbe>(
    `/api/devices/${encodeURIComponent(deviceId)}/local-providers/${encodeURIComponent(provider)}/discover`,
    { method: 'POST' },
  )
}

/**
 * `POST /api/devices/:deviceId/local-providers/scan` — button-triggered,
 * consented fixed-port model-server scan (hub loopback, paired device hosts,
 * and online Tailscale peers; owner-only, audit-logged, saves nothing).
 */
export function scanDeviceLocalProviders(deviceId: string): Promise<ModelServerScanResult> {
  return request<ModelServerScanResult>(
    `/api/devices/${encodeURIComponent(deviceId)}/local-providers/scan`,
    { method: 'POST', body: JSON.stringify({}) },
  )
}

/* ------------------------------------------------------------------ mcp ---- */

/** `GET /api/mcp/servers` — the org's MCP server definitions (no secrets). */
export function listMcpServers(): Promise<McpServer[]> {
  return request<unknown>('/api/mcp/servers').then((data) =>
    unwrapList<McpServer>(data, 'servers'),
  )
}

/**
 * `PUT /api/mcp/servers/:name` — create a definition or partially update one
 * (owner/admin only). Fields present replace, absent fields keep their stored
 * value; `environment`/`headers` may be `null` to clear. Secrets are sealed
 * server-side and never returned.
 */
export function listMcpPermitDevices(): Promise<OrgPermitDevice[]> {
  return request<OrgPermitDevice[]>('/api/mcp/permit-devices')
}

export function saveMcpServer(
  name: string,
  input: {
    type?: McpServerType
    command?: string[] | null
    url?: string | null
    environment?: Record<string, string> | null
    headers?: Record<string, string> | null
    enabled?: boolean
    displayName?: string | null
    description?: string | null
    userConfig?: McpUserConfigField[] | null
    deviceScope?: McpDeviceScope
    allowedDeviceIds?: string[]
  },
): Promise<McpServer> {
  return request<McpServer>(`/api/mcp/servers/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function updateMcpServerDevicePermits(
  name: string,
  input: { deviceScope: McpDeviceScope; deviceIds?: string[] },
): Promise<McpServer> {
  return request<McpServer>(`/api/mcp/servers/${encodeURIComponent(name)}/device-permits`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function uploadMcpServerBundle(
  name: string,
  input: { archiveBase64: string; filename: string },
): Promise<McpServer> {
  return request<McpServer>(`/api/mcp/servers/${encodeURIComponent(name)}/bundle`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function deleteMcpServerBundle(name: string): Promise<McpServer> {
  return request<McpServer>(`/api/mcp/servers/${encodeURIComponent(name)}/bundle`, {
    method: 'DELETE',
  })
}

/** `DELETE /api/mcp/servers/:name` — delete a definition (owner/admin only). */
export function deleteMcpServer(name: string): Promise<void> {
  return request<void>(`/api/mcp/servers/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  })
}

/** `GET /api/devices/:deviceId/mcp` — per-device MCP delivery status. */
export function getDeviceMcpStatus(
  deviceId: string,
): Promise<{ deviceId: string; servers: DeviceMcpStatus[] }> {
  return request<{ deviceId: string; servers: DeviceMcpStatus[] }>(
    `/api/devices/${encodeURIComponent(deviceId)}/mcp`,
  )
}

/* --------------------------------------------------------------- files ---- */

export type DeviceFileType = 'file' | 'directory'

export interface DeviceFileEntry {
  name: string
  path: string
  type: DeviceFileType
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
  /** Sent back on save, so a file that changed meanwhile isn't overwritten. */
  version?: string
}

/** `GET /api/devices/:id/files?path=` — list a directory on a remote device. */
export function listDeviceFiles(deviceId: string, path?: string): Promise<DeviceFileListing> {
  const query = path ? `?path=${encodeURIComponent(path)}` : ''
  return request<unknown>(`/api/devices/${encodeURIComponent(deviceId)}/files${query}`).then((data) =>
    normalizeListing(data, path),
  )
}

/** `GET /api/devices/:id/files/content?path=` — read a text file on a remote device. */
export function readDeviceFile(deviceId: string, path: string): Promise<DeviceFileContent> {
  return request<unknown>(
    `/api/devices/${encodeURIComponent(deviceId)}/files/content?path=${encodeURIComponent(path)}`,
  ).then((data) => normalizeContent(data, path))
}

/**
 * Race a promise against a deadline. The underlying work is not cancelled;
 * the race only stops waiting for it, so a caller stuck on a never-settling
 * request (a suspended page, a wedged connection) can surface an error and
 * offer a retry instead of spinning forever.
 */
export function settleWithin<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/** `GET /api/devices/:id/git?path=` — git status of a workspace on a remote device. */
export function getDeviceGitStatus(deviceId: string, path?: string): Promise<GitStatus> {
  const query = path ? `?path=${encodeURIComponent(path)}` : ''
  return request<unknown>(`/api/devices/${encodeURIComponent(deviceId)}/git${query}`).then((data) =>
    normalizeGitStatus(data),
  )
}

/** Normalize the git-status contract, defensively on shapes/fields. */
function normalizeGitStatus(data: unknown): GitStatus {
  const record = isRecord(data) ? data : {}
  const rawFiles: unknown[] = Array.isArray(record.files) ? record.files : []
  return {
    isRepo: record.isRepo === true,
    branch: typeof record.branch === 'string' ? record.branch : '',
    upstream: typeof record.upstream === 'string' ? record.upstream : '',
    ahead: typeof record.ahead === 'number' && record.ahead > 0 ? Math.trunc(record.ahead) : 0,
    behind: typeof record.behind === 'number' && record.behind > 0 ? Math.trunc(record.behind) : 0,
    files: rawFiles
      .filter((entry): entry is Record<string, unknown> => isRecord(entry))
      .filter((entry) => typeof entry.path === 'string')
      .map((entry) => ({
        path: entry.path as string,
        status: typeof entry.status === 'string' ? entry.status : 'modified',
        staged: entry.staged === true,
        unstaged: entry.unstaged === true,
        additions:
          typeof entry.additions === 'number' && entry.additions > 0 ? Math.trunc(entry.additions) : 0,
        deletions:
          typeof entry.deletions === 'number' && entry.deletions > 0 ? Math.trunc(entry.deletions) : 0,
      })),
    ...(typeof record.root === 'string' && record.root ? { root: record.root } : {}),
    ...(typeof record.unavailable === 'string' && record.unavailable
      ? { unavailable: record.unavailable }
      : {}),
  }
}

/** Normalize the listing contract `{ path, entries: [...] }` (defensive on shapes/fields). */
function normalizeListing(data: unknown, requestedPath?: string): DeviceFileListing {
  const record = isRecord(data) ? data : {}
  const rawEntries: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray(record.entries)
      ? record.entries
      : Array.isArray(record.files)
        ? record.files
        : []

  const path = typeof record.path === 'string' ? record.path : (requestedPath ?? '/')
  const entries: DeviceFileEntry[] = []
  for (const raw of rawEntries) {
    const entry = normalizeEntry(raw, path)
    if (entry) entries.push(entry)
  }
  return { path, entries }
}

function normalizeEntry(raw: unknown, basePath: string): DeviceFileEntry | null {
  if (typeof raw === 'string') {
    const path = joinPath(basePath, raw)
    return { name: raw, path, type: 'file' }
  }
  if (!isRecord(raw)) return null

  const rawName = typeof raw.name === 'string' ? raw.name : undefined
  const rawPath = typeof raw.path === 'string' ? raw.path : undefined
  if (!rawName && !rawPath) return null

  const path = rawPath ?? joinPath(basePath, rawName ?? '')
  const name = rawName ?? path.split('/').filter(Boolean).pop() ?? path
  const rawType = typeof raw.type === 'string' ? raw.type.toLowerCase() : ''
  const isDirectory =
    rawType === 'directory' ||
    rawType === 'dir' ||
    raw.isDirectory === true ||
    raw.directory === true
  const type: DeviceFileType = isDirectory ? 'directory' : 'file'
  const entry: DeviceFileEntry = { name, path, type }
  if (typeof raw.size === 'number' && Number.isFinite(raw.size)) entry.size = raw.size
  return entry
}

/** Normalize the content contract `{ path, content, truncated? }` (defensive on shapes). */
function normalizeContent(data: unknown, requestedPath: string): DeviceFileContent {
  if (typeof data === 'string') return { path: requestedPath, content: data }
  const record = isRecord(data) ? data : {}
  const path = typeof record.path === 'string' ? record.path : requestedPath
  let content = ''
  if (typeof record.content === 'string') content = record.content
  else if (typeof record.text === 'string') content = record.text
  else if (typeof record.data === 'string') content = record.data
  const result: DeviceFileContent = { path, content }
  if (record.truncated === true) result.truncated = true
  if (typeof record.version === 'string') result.version = record.version
  return result
}

function joinPath(basePath: string, name: string): string {
  const base = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath
  return `${base}/${name}`.replace(/\/{2,}/g, '/')
}

/* -------------------------------------------------------------- browser ---- */

/**
 * A remote browser session.
 *
 * `viewUrl` is the Open Terminal capability *prefix* for the tab
 * (`<device baseUrl>/browser/view/<id>/<token>/`), not an HTML page: pages are
 * served beneath it at `<viewUrl>frame/<scheme>/<host><path>`. The iframe
 * therefore loads the device directly — it must be reachable from this browser
 * (e.g. same tailnet). The per-tab token only ever exists inside that prefix;
 * the API never returns it as a separate field.
 */
export interface BrowserSession {
  sessionId: string
  viewUrl: string
  /** Target page URL, when the device reports it (display only). */
  url?: string
  title?: string
  mode?: string
}

/** `POST /api/devices/:id/browser/sessions` — open a browser tab on a device. */
export function createBrowserSession(deviceId: string, url?: string): Promise<BrowserSession> {
  const trimmed = url?.trim() ?? ''
  const body = trimmed.length > 0 ? { url: trimmed } : {}
  return post<unknown>(
    `/api/devices/${encodeURIComponent(deviceId)}/browser/sessions`,
    body,
  ).then(normalizeBrowserSession)
}

/** `DELETE /api/devices/:id/browser/sessions/:sessionId` — close a browser tab. */
export function closeBrowserSession(deviceId: string, sessionId: string): Promise<void> {
  return request<void>(
    `/api/devices/${encodeURIComponent(deviceId)}/browser/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE', keepalive: true },
  )
}

/**
 * Why a device browser view cannot be embedded in this page, or `null` when
 * it can. A page served over HTTPS may not embed an HTTP frame: the browser
 * blocks it as mixed content (and the view's own live channel with it), so
 * the frame can only ever render blank. Loopback and tailnet HTTP hub pages
 * are unaffected, as are HTTPS devices.
 */
export function browserViewBlockReason(pageProtocol: string, frameUrl: string): string | null {
  if (pageProtocol !== 'https:') return null
  if (!/^http:\/\//i.test(frameUrl)) return null
  return (
    'This browser view cannot be embedded here: MoreHelm is served over HTTPS, but the ' +
    'device serves its browser view over HTTP, and the browser blocks that as mixed content ' +
    '(the frame and its live channel stay blank). Serve MoreHelm over HTTP ' +
    '(localhost/Tailscale), expose the device over HTTPS, or use \u201cOpen in tab\u201d to view ' +
    'the page directly.'
  )
}

/** Normalize the browser-session reply (defensive across id/viewUrl spellings). */
function normalizeBrowserSession(data: unknown): BrowserSession {
  const record = isRecord(data) ? data : {}
  const inner = isRecord(record.session)
    ? record.session
    : isRecord(record.browser)
      ? record.browser
      : record
  const sessionId =
    firstString(inner, ['sessionId', 'session_id', 'id']) ?? firstString(record, ['sessionId', 'session_id'])
  const viewUrl =
    firstString(inner, ['viewUrl', 'view_url', 'viewURL', 'view', 'frameUrl', 'frame_url', 'iframeUrl', 'url']) ??
    firstString(record, ['viewUrl', 'view_url', 'url'])
  if (!sessionId) throw new ApiError(502, 'the browser session response is missing a session id')
  if (!viewUrl) throw new ApiError(502, 'the browser session response is missing a view URL')

  const session: BrowserSession = { sessionId, viewUrl }
  const url = firstString(inner, ['url', 'targetUrl', 'target_url', 'pageUrl', 'page_url'])
  if (url) session.url = url
  const title = firstString(inner, ['title'])
  if (title) session.title = title
  const mode = firstString(inner, ['mode'])
  if (mode) session.mode = mode
  return session
}

/**
 * Pane-facing copy for a desktop request failure. The “did not answer”
 * hint is appended only when the failure actually was a reachability failure
 * (the hub words those “open-terminal is unreachable: …”); a 502
 * carrying an upstream explanation (e.g. a macOS permission gate) stands on
 * its own instead of being contradicted by the hint.
 */
export function desktopErrorMessage(err: unknown): string {
  const message = errorMessage(err)
  if (err instanceof ApiError) {
    if (err.status === 400) {
      return `${message} — the desktop needs a configured open-terminal device (base URL and token); check the device and the requested action.`
    }
    if (err.status === 404) return `${message} — the device or desktop was not found.`
    if (err.status === 502) {
      if (/unreachable/i.test(message)) {
        return `${message} — the Open Terminal device did not answer; check its base URL and token.`
      }
      return message
    }
    if (err.status === 503) {
      return `${message} — the device could not start its desktop. On Linux Open Terminal needs a VNC stack (Xtigervnc/xdotool/scrot); on macOS host mode it needs Screen Recording + Accessibility permissions.`
    }
  }
  return message
}

/* -------------------------------------------------------------- desktop ---- */

/** Desktop geometry/status as reported by the device (`GET …/desktop`). */
export interface DesktopStatus {
  width?: number
  height?: number
  available?: boolean
  transport?: string
  platform?: string
  mode?: string
  /** Human-readable reason when the device cannot provide a desktop. */
  reason?: string
}

/** A screenshot the pane can render directly (`blob:` object URL or `data:` URL). */
export interface DesktopImage {
  url: string
  /** True for `blob:` URLs created here; the component must revoke them. */
  revocable: boolean
}

export type DesktopActionType =
  | 'click'
  | 'double_click'
  | 'move'
  | 'drag'
  | 'scroll'
  | 'type'
  | 'key'

/** One device action; `x`/`y` are pixels in the screenshot's natural image. */
export interface DesktopAction {
  action: DesktopActionType
  x?: number
  y?: number
  toX?: number
  toY?: number
  button?: 'left' | 'middle' | 'right'
  direction?: 'up' | 'down' | 'left' | 'right'
  amount?: number
  text?: string
  key?: string
}

/** `GET /api/devices/:id/desktop/status` — desktop status/dimensions. */
export function getDesktopStatus(deviceId: string): Promise<DesktopStatus> {
  return request<unknown>(`/api/devices/${encodeURIComponent(deviceId)}/desktop/status`).then(
    normalizeDesktopStatus,
  )
}

/** `GET /api/devices/:id/desktop/screenshot` — a PNG of the device desktop. */
export async function getDesktopScreenshot(deviceId: string): Promise<DesktopImage> {
  const response = await rawFetch(`/api/devices/${encodeURIComponent(deviceId)}/desktop/screenshot`)
  if (!response.ok) throw await errorFromResponse(response)
  const image = await readImage(response)
  if (!image) throw new ApiError(502, 'the desktop screenshot response was not an image')
  return image
}

/**
 * `POST /api/devices/:id/desktop/actions` — execute click/type/key actions.
 *
 * Returns the updated screenshot when the server includes one; `null` means the
 * reply was JSON/empty and the pane should refresh via `getDesktopScreenshot`.
 */
export async function postDesktopActions(
  deviceId: string,
  actions: DesktopAction[],
): Promise<DesktopImage | null> {
  const response = await rawFetch(`/api/devices/${encodeURIComponent(deviceId)}/desktop/actions`, {
    method: 'POST',
    body: JSON.stringify({ actions }),
  })
  if (!response.ok) throw await errorFromResponse(response)
  return readImage(response)
}

function normalizeDesktopStatus(data: unknown): DesktopStatus {
  const record = isRecord(data) ? data : {}
  const inner = isRecord(record.status)
    ? record.status
    : isRecord(record.desktop)
      ? record.desktop
      : isRecord(record.screen)
        ? record.screen
        : record
  const screen = isRecord(record.screen)
    ? record.screen
    : isRecord(inner.screen)
      ? inner.screen
      : null

  const status: DesktopStatus = {}
  const width = positiveNumber(inner.width) ?? positiveNumber(record.width) ?? positiveNumber(screen?.width)
  const height =
    positiveNumber(inner.height) ?? positiveNumber(record.height) ?? positiveNumber(screen?.height)
  if (width !== undefined) status.width = width
  if (height !== undefined) status.height = height
  if (typeof inner.available === 'boolean') status.available = inner.available
  else if (typeof record.available === 'boolean') status.available = record.available
  const transport = firstString(inner, ['transport'])
  if (transport) status.transport = transport
  const platform = firstString(inner, ['platform'])
  if (platform) status.platform = platform
  const mode = firstString(inner, ['mode'])
  if (mode) status.mode = mode
  const reason = firstString(inner, ['reason', 'detail', 'error'])
  if (reason) status.reason = reason
  return status
}

/** Raw fetch helper for endpoints that return an image (or JSON fallback). */
async function rawFetch(path: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await doFetch(path, init)
  } catch {
    throw new ApiError(0, 'network error — is the server running on :8787?')
  }
}

async function errorFromResponse(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '')
  let data: unknown
  if (text.length > 0) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }
  const fallback = `request failed (${response.status})`
  const message =
    isRecord(data) && typeof data.error === 'string' && data.error.length > 0 ? data.error : fallback
  return new ApiError(response.status, message)
}

/** Read an image response, or a JSON reply that carries a screenshot URL. */
async function readImage(response: Response): Promise<DesktopImage | null> {
  if (response.status === 204) return null
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.startsWith('image/')) {
    const blob = await response.blob()
    return { url: URL.createObjectURL(blob), revocable: true }
  }
  const text = await response.text()
  if (text.trim().length === 0) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  return imageFromJson(data)
}

function imageFromJson(data: unknown): DesktopImage | null {
  if (!isRecord(data)) return null
  const candidates: Record<string, unknown>[] = [data]
  if (isRecord(data.screenshot)) candidates.push(data.screenshot)
  if (isRecord(data.image)) candidates.push(data.image)

  for (const candidate of candidates) {
    for (const key of [
      'screenshot',
      'screenshotUrl',
      'screenshot_url',
      'dataUrl',
      'data_url',
      'image',
      'viewUrl',
      'url',
      'src',
    ]) {
      const value = candidate[key]
      if (typeof value !== 'string' || value.length === 0) continue
      if (value.startsWith('data:image/')) return { url: value, revocable: false }
      if (value.startsWith('blob:') || value.startsWith('/') || /^https?:\/\//i.test(value)) {
        return { url: value, revocable: false }
      }
    }
  }
  return null
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** Positive integer (a port), accepting the numeric string some proxies send. */
function positiveInteger(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : undefined
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10)
    return parsed > 0 ? parsed : undefined
  }
  return undefined
}

/* -------------------------------------------------------- desktop live ---- */

/**
 * Same-origin WebSocket URL of a device's live desktop stream
 * (`GET /api/devices/:id/desktop/stream`, upgraded by the server).
 *
 * The handshake is authenticated by the same-origin `wb_session` cookie the
 * browser sends automatically; the MoreHelm server then authenticates to the
 * Open Terminal device itself, so no device token ever reaches the browser.
 * The server rejects the upgrade with 401/404/400 for an anonymous user, an
 * unknown/foreign device or a local/unconfigured device, which the viewer sees
 * as an immediate close. The cached CSRF token travels as `?csrfToken=` (the
 * hub requires it on browser handshakes); callers await `ensureCsrfToken()`
 * before opening the socket so the query is populated.
 */
export function desktopStreamSocketUrl(deviceId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const token = getCachedCsrfToken()
  const query = token ? `?csrfToken=${encodeURIComponent(token)}` : ''
  return `${protocol}//${window.location.host}/api/devices/${encodeURIComponent(deviceId)}/desktop/stream${query}`
}

/**
 * Client→server JSON frames on the live desktop stream.
 *
 * These mirror Open Terminal's desktop input model (and are forwarded by the
 * MoreHelm proxy): `mouse` coordinates are pixels in the streamed frame,
 * `buttons` is a bitmask (1 left, 2 right, 4 middle), `key` uses DOM
 * `KeyboardEvent.code` names, and `paste` delivers text to the device.
 */
export type DesktopStreamInputFrame =
  | {
      type: 'mouse'
      x: number
      y: number
      buttons: number
      deltaX: number
      deltaY: number
      scrollX: number
      scrollY: number
    }
  | { type: 'key'; code: string; down: boolean; shift: boolean }
  | { type: 'paste'; text: string; shift?: boolean }
  | { type: 'release' }
  | { type: 'frameAck'; window: number; h264: boolean }

/** Header size (bytes) of a JPEG region packet: six big-endian `uint16`. */
export const DESKTOP_STREAM_JPEG_HEADER_BYTES = 12
/** Header size (bytes) of an H.264 video packet: seven big-endian `uint16`. */
export const DESKTOP_STREAM_VIDEO_HEADER_BYTES = 14

/**
 * Acknowledgement to send after every rendered packet.
 *
 * `h264: false` is what keeps the device encoding JPEG regions: Open Terminal
 * only switches to a video packet when the viewer's last acknowledgement said
 * it decodes H.264. `window: 1` allows one unacknowledged frame at a time.
 */
export function desktopStreamFrameAck(window = 1): DesktopStreamInputFrame {
  return { type: 'frameAck', window, h264: false }
}

/** One binary packet received on the live desktop stream. */
export type DesktopStreamPacket =
  | {
      kind: 'jpeg'
      /** Full streamed screen size (the canvas size). */
      screenWidth: number
      screenHeight: number
      /** Region origin inside that screen. */
      left: number
      top: number
      /** Region size in screen pixels. */
      width: number
      height: number
      /** The packet's JPEG bytes (one changed screen region). */
      jpeg: Blob
    }
  | {
      /**
       * An H.264 video packet (seven header fields). The viewer never asks for
       * these — every acknowledgement carries `h264: false` — so they are
       * reported only so the UI can ignore/count them.
       */
      kind: 'video'
      screenWidth: number
      screenHeight: number
    }

/**
 * Parse one binary desktop-stream packet.
 *
 * JPEG region packet: `!6H` `[screenW, screenH, left, top, regionW, regionH]`
 * followed by the JPEG bytes (Open Terminal `frames.py`). A video packet starts
 * `!7H` with a zero-sized region (the last field is the decoder-config length),
 * so a zero region width/height identifies it. Returns `null` for anything that
 * is not a well-formed in-bounds packet.
 */
export function parseDesktopStreamPacket(data: ArrayBuffer): DesktopStreamPacket | null {
  if (!(data instanceof ArrayBuffer) || data.byteLength < DESKTOP_STREAM_JPEG_HEADER_BYTES) {
    return null
  }
  const view = new DataView(data)
  const screenWidth = view.getUint16(0)
  const screenHeight = view.getUint16(2)
  const left = view.getUint16(4)
  const top = view.getUint16(6)
  const width = view.getUint16(8)
  const height = view.getUint16(10)
  if (screenWidth === 0 || screenHeight === 0) return null

  if (width === 0 || height === 0) {
    if (data.byteLength < DESKTOP_STREAM_VIDEO_HEADER_BYTES) return null
    return { kind: 'video', screenWidth, screenHeight }
  }
  if (data.byteLength <= DESKTOP_STREAM_JPEG_HEADER_BYTES) return null
  if (left + width > screenWidth || top + height > screenHeight) return null

  return {
    kind: 'jpeg',
    screenWidth,
    screenHeight,
    left,
    top,
    width,
    height,
    jpeg: new Blob([data.slice(DESKTOP_STREAM_JPEG_HEADER_BYTES)], { type: 'image/jpeg' }),
  }
}

/* ------------------------------------------------------- conversations ---- */

export function listConversations(archived = false): Promise<Conversation[]> {
  const path = archived ? '/api/conversations?archived=true' : '/api/conversations'
  return request<unknown>(path).then((data) => unwrapList<Conversation>(data, 'conversations'))
}

export function getConversation(id: string): Promise<Conversation> {
  return request<Conversation>(`/api/conversations/${encodeURIComponent(id)}`)
}

export interface CreateConversationInput {
  deviceId: string
  harness: HarnessId
  title?: string
  /** ACP model value (`<provider>/<model>`); absent means the device default. */
  model?: string
  /** Working directory on the device (absolute path); absent means the default workspace folder. */
  cwd?: string
  /** Plan mode (research only, no file edits or terminal commands). */
  planMode?: boolean
  /** Computer use (open-terminal devices only). */
  computerUse?: boolean
  /** Chrome browser bridge ("My Chrome") opt-in. */
  browserBridge?: boolean
  /** Explicit org MCP server subset for this conversation (#13). */
  enabledMcpServers?: string[] | null
  /** Connected apps switched on for this conversation. */
  enabledConnectors?: string[]
  /** Project to create the conversation in; absent means ungrouped. */
  projectId?: string
  /** Tool approval mode for this conversation (`ask`, `auto_sandbox`, `auto_all`). */
  approvalMode?: ConversationApprovalMode
}

export function createConversation(input: CreateConversationInput): Promise<Conversation> {
  return post<unknown>('/api/conversations', input).then((data) =>
    unwrapItem<Conversation>(data, 'conversation'),
  )
}

/** The line that runs a saved command; `approved` is the exact text the person accepted. */
export function prepareProjectCommand(
  conversationId: string,
  commandId: string,
  approved?: string,
): Promise<{ input: string }> {
  return post(
    `/api/conversations/${encodeURIComponent(conversationId)}/commands/${encodeURIComponent(commandId)}`,
    approved === undefined ? {} : { approved },
  )
}

/** Move a chat into its own git worktree and branch. */
export function createWorktree(conversationId: string): Promise<Conversation> {
  return post<Conversation>(`/api/conversations/${encodeURIComponent(conversationId)}/worktree`)
}

/** Remove a chat's worktree; refused when work would be lost. */
export function removeWorktree(
  conversationId: string,
  discardIgnored: boolean,
): Promise<{ conversation: Conversation; keptBranch?: string }> {
  const query = discardIgnored ? '?discardIgnored=1' : ''
  return request(`/api/conversations/${encodeURIComponent(conversationId)}/worktree${query}`, {
    method: 'DELETE',
  })
}

export interface UpdateConversationInput {
  /** Change the agent mid-chat; the new one is handed the earlier messages. */
  harness?: HarnessId
  title?: string
  model?: string | null
  cwd?: string | null
  planMode?: boolean
  computerUse?: boolean
  browserBridge?: boolean
  enabledMcpServers?: string[] | null
  /** Per-conversation opted-in hub connectors (e.g. `activepieces`, `oauth:<slug>`). */
  enabledConnectors?: string[] | null
  /**
   * The one server this write deliberately toggled. The hub binds a
   * fresh consent only for that server, so a tab that loaded before
   * an admin repointed another server can't re-consent to the new
   * target by sending its stale full list back.
   */
  mcpConsentChange?: { name: string; enabled: boolean }
  projectId?: string | null
  /** Tool approval mode for this conversation (`ask`, `auto_sandbox`, `auto_all`). */
  approvalMode?: ConversationApprovalMode
}

/**
 * `PATCH /api/conversations/:id` — change the model (`null` = device
 * default), the working directory (`null` = the default workspace
 * folder), plan mode, approval mode, and/or the project (`null` = remove
 * from its project). Only the keys present are changed.
 */
export function updateConversation(
  id: string,
  input: UpdateConversationInput,
): Promise<Conversation> {
  return request<Conversation>(`/api/conversations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

/**
 * `PATCH /api/conversations/:id/pin` — star/pin or unstar/unpin a conversation
 * (creator only).
 */
export function pinConversation(id: string, pinned: boolean): Promise<Conversation> {
  return request<Conversation>(`/api/conversations/${encodeURIComponent(id)}/pin`, {
    method: 'PATCH',
    body: JSON.stringify({ pinned }),
  })
}

/**
 * `POST /api/conversations/:id/archive` — archive a conversation: it
 * keeps everything but leaves the default list and refuses new prompts
 * until restored. Creator only (per-user visibility round).
 */
export function archiveConversation(id: string): Promise<Conversation> {
  return request<Conversation>(`/api/conversations/${encodeURIComponent(id)}/archive`, {
    method: 'POST',
  })
}

/** `POST /api/conversations/:id/restore` — bring an archived conversation back. */
export function restoreConversation(id: string): Promise<Conversation> {
  return request<Conversation>(`/api/conversations/${encodeURIComponent(id)}/restore`, {
    method: 'POST',
  })
}

/**
 * `POST /api/conversations/:id/share` — share a conversation with one
 * org member (creator only). Sharing is view-only: the sharee can read
 * but never prompt; continuing means forking (below).
 */
export function shareConversation(
  id: string,
  userId: string,
): Promise<{ ok: boolean; sharedWithUserIds: string[] }> {
  return post<{ ok: boolean; sharedWithUserIds: string[] }>(
    `/api/conversations/${encodeURIComponent(id)}/share`,
    { userId },
  )
}

/** `DELETE /api/conversations/:id/share/:userId` — remove one share (creator only). */
export function unshareConversation(
  id: string,
  userId: string,
): Promise<{ ok: boolean; sharedWithUserIds: string[] }> {
  return request<{ ok: boolean; sharedWithUserIds: string[] }>(
    `/api/conversations/${encodeURIComponent(id)}/share/${encodeURIComponent(userId)}`,
    { method: 'DELETE' },
  )
}

/**
 * `POST /api/conversations/:id/fork` — copy a conversation the caller
 * can see onto a device the caller owns, seeded with its messages.
 * This is how a sharee continues a shared conversation.
 */
export function forkConversation(id: string, deviceId: string): Promise<Conversation> {
  return post<Conversation>(`/api/conversations/${encodeURIComponent(id)}/fork`, { deviceId })
}

/**
 * `PUT /api/conversations/:id/messages/:messageId/hidden` — toggle whether
 * a message is hidden from the model context on future turns (creator only).
 */
export function setMessageHidden(
  conversationId: string,
  messageId: string,
  hidden: boolean,
): Promise<{ ok: boolean; messageId: string; hiddenFromContext: boolean }> {
  return request<{ ok: boolean; messageId: string; hiddenFromContext: boolean }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/hidden`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hidden }),
    },
  )
}

export interface SavedAssistant {
  id: string
  ownerUserId: string
  isOrgShared: boolean
  name: string
  description: string | null
  instructions: string
  humanNotes: string | null
  starterPrompts: string[]
  tags: string[]
  preferredModel: string | null
  skills: string[]
  lastUsedAt: string | null
  createdAt: string
  updatedAt: string
}

/** `GET /api/assistants` — list saved assistants visible to the caller. */
export function listAssistants(): Promise<{ assistants: SavedAssistant[] }> {
  return request<{ assistants: SavedAssistant[] }>('/api/assistants')
}

export interface CreateAssistantInput {
  name: string
  instructions?: string
  description?: string | null
  starterPrompts?: string[]
  tags?: string[]
  preferredModel?: string | null
  isOrgShared?: boolean
}

/** `POST /api/assistants` — create a saved assistant owned by the caller. */
export function createAssistant(
  input: CreateAssistantInput,
): Promise<{ assistant: SavedAssistant }> {
  return post<{ assistant: SavedAssistant }>('/api/assistants', input)
}

/**
 * `DELETE /api/conversations/:id` — permanently delete a conversation
 * (creator or org owner/admin only). Messages, checkpoints, run
 * records and queued prompts go with it; stored artifacts survive,
 * unlinked.
 */
export function deleteConversation(id: string): Promise<{ ok: boolean; id: string }> {
  return request<{ ok: boolean; id: string }>(`/api/conversations/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

/** `GET /api/conversations/:id/export` — markdown download URL. */
export function conversationExportUrl(id: string): string {
  return `/api/conversations/${encodeURIComponent(id)}/export`
}

/* ------------------------------------------- ephemeral conversations ---- */

export function createEphemeralConversation(input: {
  deviceId: string
  harness: HarnessId
  title?: string
  model?: string
  cwd?: string
  planMode?: boolean
}): Promise<Conversation> {
  return post<Conversation>('/api/ephemeral/conversations', input)
}

export function listEphemeralMessages(conversationId: string): Promise<ChatMessage[]> {
  return request<ChatMessage[]>(
    `/api/ephemeral/conversations/${encodeURIComponent(conversationId)}/messages`,
  )
}

export function sendEphemeralPrompt(
  conversationId: string,
  text: string,
): Promise<{ ok: boolean; conversationId: string }> {
  return post<{ ok: boolean; conversationId: string }>(
    `/api/ephemeral/conversations/${encodeURIComponent(conversationId)}/prompt`,
    { text, ...browserTimeZone() },
  )
}

export function respondEphemeralPermission(
  conversationId: string,
  requestId: string,
  optionId: string,
): Promise<{ ok: boolean }> {
  return post<{ ok: boolean }>(
    `/api/ephemeral/conversations/${encodeURIComponent(conversationId)}/permissions/${encodeURIComponent(requestId)}`,
    { optionId },
  )
}

export function cancelEphemeralRun(conversationId: string): Promise<{ ok: boolean }> {
  return post<{ ok: boolean }>(
    `/api/ephemeral/conversations/${encodeURIComponent(conversationId)}/cancel`,
  )
}

export function closeEphemeralConversation(conversationId: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(
    `/api/ephemeral/conversations/${encodeURIComponent(conversationId)}`,
    { method: 'DELETE' },
  )
}

/* ------------------------------------------- desktop screenshot handoff -- */

/**
 * `GET /api/account/pending-screenshot/:id` — consume a single-use PNG staged
 * by the desktop shell's Screenshot-to-chat capture.
 */
export async function consumePendingScreenshot(id: string): Promise<File> {
  const response = await fetch(
    `/api/account/pending-screenshot/${encodeURIComponent(id)}`,
    { credentials: 'same-origin' },
  )
  if (!response.ok) {
    throw new ApiError(response.status, `screenshot handoff failed (${response.status})`)
  }
  const blob = await response.blob()
  const filename = response.headers.get('x-screenshot-filename') || 'desktop-screenshot.png'
  return new File([blob], filename, { type: 'image/png' })
}

/* ---------------------------------------------------------- projects ---- */

/** `GET /api/projects` — the org's projects, with conversation/file counts. */
export function listProjects(): Promise<Project[]> {
  return request<unknown>('/api/projects').then((data) => unwrapList<Project>(data, 'projects'))
}

/** `POST /api/projects` — create a project. */
export function createProject(input: {
  name: string
  description?: string
  instructions?: string
}): Promise<Project> {
  return post<unknown>('/api/projects', input).then((data) =>
    unwrapItem<Project>(data, 'project'),
  )
}

/** `GET /api/projects/:id` — one project, with conversation/file counts. */
export function getProject(id: string): Promise<Project> {
  return request<Project>(`/api/projects/${encodeURIComponent(id)}`)
}

/**
 * `PATCH /api/projects/:id` — change the name, description and/or custom
 * instructions (`null` clears a description/instructions value). Only the
 * keys present are changed.
 */
export function updateProject(
  id: string,
  input: {
    name?: string
    description?: string | null
    instructions?: string | null
    commands?: Array<Partial<ProjectCommand>>
  },
): Promise<Project> {
  return request<Project>(`/api/projects/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

/** `DELETE /api/projects/:id` — unassigns its conversations, deletes its files. */
export function deleteProject(id: string): Promise<void> {
  return request<void>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** `GET /api/projects/:id/sharing` — who has access; only for whoever manages the project. */
export function getProjectSharing(id: string): Promise<ProjectSharing> {
  return request<ProjectSharing>(`/api/projects/${encodeURIComponent(id)}/sharing`)
}

/** `PUT /api/projects/:id/sharing` — replace the whole list of who has access. */
export function updateProjectSharing(id: string, input: ProjectSharingInput): Promise<ProjectSharing> {
  return request<ProjectSharing>(`/api/projects/${encodeURIComponent(id)}/sharing`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

/** `GET /api/projects/:id/conversations` — the project's conversations. */
export function listProjectConversations(id: string): Promise<Conversation[]> {
  return request<unknown>(`/api/projects/${encodeURIComponent(id)}/conversations`).then((data) =>
    unwrapList<Conversation>(data, 'conversations'),
  )
}

/**
 * `POST /api/projects/:id/attachments` — upload one file to a project
 * (JSON base64). Returns the stored attachment's metadata (never the bytes).
 */
export async function uploadProjectAttachment(
  projectId: string,
  file: File,
): Promise<ChatAttachment> {
  const dataBase64 = await readFileAsBase64(file)
  const mimeType = inferAttachmentMimeType(file)
  const data = await post<unknown>(
    `/api/projects/${encodeURIComponent(projectId)}/attachments`,
    { filename: file.name, mimeType, dataBase64 },
  )
  return unwrapItem<ChatAttachment>(data, 'attachment')
}

/** `POST /api/projects/:id/search` — ranked RAG search across all indexed project files. */
export function searchProjectKnowledge(
  projectId: string,
  query: string,
  limit = 10,
): Promise<ProjectSearchResponse> {
  return post<ProjectSearchResponse>(
    `/api/projects/${encodeURIComponent(projectId)}/search`,
    { query, limit },
  )
}

/** `GET /api/projects/:id/attachments` — metadata for the project. */
export function listProjectAttachments(projectId: string): Promise<ChatAttachment[]> {
  return request<unknown>(`/api/projects/${encodeURIComponent(projectId)}/attachments`).then(
    (data) => unwrapList<ChatAttachment>(data, 'attachments'),
  )
}

/** `GET /api/projects/:id/attachments/:attachmentId` — metadata + bytes. */
export async function getProjectAttachment(
  projectId: string,
  attachmentId: string,
): Promise<AttachmentDownload> {
  const data = await request<unknown>(
    `/api/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`,
  )
  return unwrapItem<AttachmentDownload>(data, 'attachment')
}

/** `DELETE /api/projects/:id/attachments/:attachmentId`. */
export function deleteProjectAttachment(projectId: string, attachmentId: string): Promise<void> {
  return request<void>(
    `/api/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { method: 'DELETE' },
  )
}

/* ------------------------------------------------------ rich artifacts -- */

/** Filters for `GET /api/artifacts` (the library list). */
export interface RichArtifactListFilters {
  kind?: RichArtifactKind
  q?: string
  conversationId?: string
  projectId?: string
}

/** `GET /api/artifacts` — the org's stored rich artifacts, newest first. */
export function listRichArtifacts(filters: RichArtifactListFilters = {}): Promise<RichArtifactSummary[]> {
  const params = new URLSearchParams()
  if (filters.kind) params.set('kind', filters.kind)
  if (filters.q) params.set('q', filters.q)
  if (filters.conversationId) params.set('conversationId', filters.conversationId)
  if (filters.projectId) params.set('projectId', filters.projectId)
  const query = params.toString()
  return request<RichArtifactSummary[]>(`/api/artifacts${query ? `?${query}` : ''}`)
}

/** `GET /api/artifacts/:id` — one artifact with current content + version list. */
export function getRichArtifact(id: string): Promise<RichArtifact> {
  return request<RichArtifact>(`/api/artifacts/${encodeURIComponent(id)}`)
}

/** `GET /api/artifacts/:id/versions/:version` — one historical version's content. */
export function getRichArtifactVersion(id: string, version: number): Promise<RichArtifactVersionContent> {
  return request<RichArtifactVersionContent>(
    `/api/artifacts/${encodeURIComponent(id)}/versions/${version}`,
  )
}

/** `POST /api/artifacts` — create a stored rich artifact (version 1). */
export function createRichArtifact(input: {
  kind: RichArtifactKind
  title?: string
  content: string
  conversationId?: string
  projectId?: string
}): Promise<RichArtifact> {
  return post<RichArtifact>('/api/artifacts', input)
}

/** `POST /api/artifacts/:id/versions` — append an edit as a new version. */
export function addRichArtifactVersion(
  id: string,
  content: string,
  baseVersion?: number,
): Promise<RichArtifact> {
  return post<RichArtifact>(`/api/artifacts/${encodeURIComponent(id)}/versions`, {
    content,
    ...(baseVersion !== undefined ? { baseVersion } : {}),
  })
}

/** `PATCH /api/artifacts/:id` — rename and/or toggle workspace co-editing (`orgEditable`, creator-only). */
export function updateRichArtifact(
  id: string,
  input: { title?: string; orgEditable?: boolean },
): Promise<RichArtifactSummary> {
  return request<RichArtifactSummary>(`/api/artifacts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

/** `PATCH /api/artifacts/:id` — rename. */
export function renameRichArtifact(id: string, title: string): Promise<RichArtifactSummary> {
  return updateRichArtifact(id, { title })
}

/** `GET /api/artifacts/:id/comments` — anchored inline comments on a visible artifact. */
export function listArtifactComments(id: string): Promise<ArtifactComment[]> {
  return request<ArtifactComment[]>(`/api/artifacts/${encodeURIComponent(id)}/comments`)
}

/** `POST /api/artifacts/:id/comments` — add an anchored comment or reply. */
export function createArtifactComment(
  id: string,
  input: {
    anchorKind?: ArtifactCommentAnchorKind
    anchorRef?: string
    anchorQuote?: string
    body: string
    parentId?: string
  },
): Promise<ArtifactComment> {
  return post<ArtifactComment>(`/api/artifacts/${encodeURIComponent(id)}/comments`, input)
}

/** `PATCH /api/artifacts/:id/comments/:commentId` — resolve/reopen, edit text, or dismiss AI proposal. */
export function updateArtifactComment(
  id: string,
  commentId: string,
  input: { status?: ArtifactCommentStatus; body?: string; dismissAiProposal?: boolean },
): Promise<ArtifactComment> {
  return request<ArtifactComment>(
    `/api/artifacts/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  )
}

/** `DELETE /api/artifacts/:id/comments/:commentId` — delete a comment (author or artifact creator). */
export function deleteArtifactComment(id: string, commentId: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(
    `/api/artifacts/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}`,
    { method: 'DELETE' },
  )
}

export interface AskAiArtifactCommentResult {
  comment: ArtifactComment
  currentContent: string
  proposedContent: string
}

/** `POST /api/artifacts/:id/comments/:commentId/ask-ai` — generate a targeted AI patch proposal. */
export function askAiOnArtifactComment(
  id: string,
  commentId: string,
  input: { deviceId?: string; model?: string; instruction?: string; harness?: 'opencode' | 'mock' } = {},
): Promise<AskAiArtifactCommentResult> {
  return post<AskAiArtifactCommentResult>(
    `/api/artifacts/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}/ask-ai`,
    input,
  )
}

/** `POST /api/artifacts/:id/comments/:commentId/apply` — apply the stored AI proposal as a new version. */
export function applyAiArtifactCommentPatch(
  id: string,
  commentId: string,
): Promise<{ artifact: RichArtifact; comment?: ArtifactComment }> {
  return post<{ artifact: RichArtifact; comment?: ArtifactComment }>(
    `/api/artifacts/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}/apply`,
    {},
  )
}

/** Same-origin WebSocket URL for real-time artifact co-editing (`GET /api/artifacts/:id/collab`). */
export function artifactCollabSocketUrl(artifactId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const token = getCachedCsrfToken()
  const query = token ? `?csrfToken=${encodeURIComponent(token)}` : ''
  return `${protocol}//${window.location.host}/api/artifacts/${encodeURIComponent(artifactId)}/collab${query}`
}

/** `DELETE /api/artifacts/:id`. */
export function deleteRichArtifact(id: string): Promise<void> {
  return request<void>(`/api/artifacts/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** Same-origin authenticated URL for a binary 3D model blob (`GET /api/artifacts/:id/blobs/:blobId`). */
export function artifactBlobUrl(artifactId: string, blobId: string, version?: number): string {
  const base = `/api/artifacts/${encodeURIComponent(artifactId)}/blobs/${encodeURIComponent(blobId)}`
  return version !== undefined ? `${base}?version=${encodeURIComponent(String(version))}` : base
}

/** Same-origin authenticated URL for a binary 3D model blob accessed via an org share link (`GET /api/artifacts/shared/:token/blobs/:blobId`). */
export function sharedArtifactBlobUrl(
  shareToken: string,
  blobId: string,
  version?: number,
): string {
  const base = `/api/artifacts/shared/${encodeURIComponent(shareToken)}/blobs/${encodeURIComponent(blobId)}`
  return version !== undefined ? `${base}?version=${encodeURIComponent(String(version))}` : base
}

/** `POST /api/artifacts/:id/rebuild` — rebuild a parametric `model3d` artifact with updated slider values. */
export function rebuildModel3dArtifact(
  artifactId: string,
  parameters: Record<string, number>,
  baseVersion?: number,
  edits?: Model3dEdit[],
): Promise<RichArtifact> {
  return post<RichArtifact>(`/api/artifacts/${encodeURIComponent(artifactId)}/rebuild`, {
    parameters,
    ...(edits ? { edits } : {}),
    ...(baseVersion !== undefined ? { baseVersion } : {}),
  })
}

/** `POST /api/artifacts/import-3d` — import a `.glb`, `.step`, `.stp`, `.stl`, or `.3mf` CAD file as a `model3d` artifact. */
export async function importModel3dArtifact(
  file: File,
  opts?: {
    title?: string
    engine?: Model3dSourceEngine
    projectId?: string
    conversationId?: string
  },
): Promise<RichArtifact> {
  const dataBase64 = await readFileAsBase64(file)
  const body: Record<string, unknown> = {
    filename: file.name,
    dataBase64,
  }
  if (opts?.title?.trim()) body.title = opts.title.trim()
  if (opts?.engine) body.engine = opts.engine
  if (opts?.projectId) body.projectId = opts.projectId
  if (opts?.conversationId) body.conversationId = opts.conversationId
  return post<RichArtifact>('/api/artifacts/import-3d', body)
}

export type RichArtifactExportFormat =
  | 'source'
  | 'pdf'
  | 'docx'
  | 'csv'
  | 'xlsx'
  | 'html'
  | 'glb'
  | 'step'
  | 'stl'
  | '3mf'
  | 'py'

/** A fetched artifact export: the bytes plus the server-suggested filename. */
export interface RichArtifactExport {
  blob: Blob
  filename: string
}

/**
 * `GET /api/artifacts/:id/export` — download one version of an artifact
 * in the requested format. Fetched (like the audit export) so failures
 * surface as typed errors instead of navigating the tab away.
 */
export async function exportRichArtifact(
  id: string,
  format: RichArtifactExportFormat,
  version?: number,
): Promise<RichArtifactExport> {
  const params = new URLSearchParams({ format })
  if (version !== undefined) params.set('version', String(version))
  let response: Response
  try {
    response = await fetch(`/api/artifacts/${encodeURIComponent(id)}/export?${params.toString()}`, {
      credentials: 'same-origin',
    })
  } catch {
    throw new ApiError(0, 'network error — is the server running on :8787?')
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const contentDisposition = (response.headers.get('content-disposition') ?? '').toLowerCase()
  const isAttachment = /\battachment\b/.test(contentDisposition)
  if (!response.ok || (contentType.includes('application/json') && !isAttachment)) {
    throw await errorFromResponse(response)
  }
  const blob = await response.blob()
  return { blob, filename: exportFilename(response.headers.get('content-disposition')) }
}

/** Turn a fetched export into a real browser download. */
export function downloadRichArtifactExport(file: RichArtifactExport): void {
  const url = URL.createObjectURL(file.blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = file.filename
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/* ----------------------------------------------------- prompt library -- */

/** `GET /api/prompts` — the caller's own saved prompts (user scope). */
export function listUserPrompts(): Promise<SavedPrompt[]> {
  return request<unknown>('/api/prompts').then((data) => unwrapList<SavedPrompt>(data, 'prompts'))
}

/** `POST /api/prompts` — create a user-scope saved prompt. */
export function createUserPrompt(input: {
  name: string
  body: string
  description?: string
}): Promise<SavedPrompt> {
  return post<SavedPrompt>('/api/prompts', input)
}

/** `PATCH /api/prompts/:id` — edit one of the caller's own prompts. */
export function updateUserPrompt(
  id: string,
  input: { name?: string; body?: string; description?: string | null },
): Promise<SavedPrompt> {
  return request<SavedPrompt>(`/api/prompts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

/** `DELETE /api/prompts/:id`. */
export function deleteUserPrompt(id: string): Promise<void> {
  return request<void>(`/api/prompts/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** `GET /api/projects/:id/prompts` — a project's saved prompts. */
export function listProjectPrompts(projectId: string): Promise<SavedPrompt[]> {
  return request<unknown>(`/api/projects/${encodeURIComponent(projectId)}/prompts`).then((data) =>
    unwrapList<SavedPrompt>(data, 'prompts'),
  )
}

/** `POST /api/projects/:id/prompts` — create a project-scope saved prompt. */
export function createProjectPrompt(
  projectId: string,
  input: { name: string; body: string; description?: string },
): Promise<SavedPrompt> {
  return post<SavedPrompt>(`/api/projects/${encodeURIComponent(projectId)}/prompts`, input)
}

/** `PATCH /api/projects/:id/prompts/:promptId`. */
export function updateProjectPrompt(
  projectId: string,
  promptId: string,
  input: { name?: string; body?: string; description?: string | null },
): Promise<SavedPrompt> {
  return request<SavedPrompt>(
    `/api/projects/${encodeURIComponent(projectId)}/prompts/${encodeURIComponent(promptId)}`,
    { method: 'PATCH', body: JSON.stringify(input) },
  )
}

/** `DELETE /api/projects/:id/prompts/:promptId`. */
export function deleteProjectPrompt(projectId: string, promptId: string): Promise<void> {
  return request<void>(
    `/api/projects/${encodeURIComponent(projectId)}/prompts/${encodeURIComponent(promptId)}`,
    { method: 'DELETE' },
  )
}

/**
 * `GET /api/conversations/:id/available-prompts` — the one list the chat
 * composer needs: the caller's user prompts plus the prompts of the
 * conversation's project (when it has one).
 */
export function listAvailablePrompts(conversationId: string): Promise<SavedPrompt[]> {
  return request<unknown>(
    `/api/conversations/${encodeURIComponent(conversationId)}/available-prompts`,
  ).then((data) => unwrapList<SavedPrompt>(data, 'prompts'))
}

/**
 * `GET /api/search?q=&limit=` — full-text search across conversations,
 * messages and projects in every workspace the user belongs to (see
 * docs/chat-search.md). Short/empty queries return no hits, not an error.
 */
export function searchChats(query: string, limit?: number): Promise<SearchResponse> {
  const params = new URLSearchParams({ q: query })
  if (limit !== undefined) params.set('limit', String(limit))
  return request<SearchResponse>(`/api/search?${params.toString()}`)
}

export function listMessages(conversationId: string): Promise<ChatMessage[]> {
  return request<unknown>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`).then(
    (data) => unwrapList<ChatMessage>(data, 'messages'),
  )
}

/** What the last recorded run in a conversation reported about its context. */
export function getConversationContext(conversationId: string): Promise<ConversationContext> {
  return request<ConversationContext>(
    `/api/conversations/${encodeURIComponent(conversationId)}/context`,
  )
}

export interface ContextInspectorResponse {
  latest: ContextSnapshot | null
  previous: ContextSnapshot | null
  diff: ContextSnapshotDiff | null
  steeringNote: string | null
  steeringNoteBudgetTokens: number | null
}

export function getContextInspector(conversationId: string): Promise<ContextInspectorResponse> {
  return request<ContextInspectorResponse>(
    `/api/conversations/${encodeURIComponent(conversationId)}/context/inspector`,
  )
}

export function previewContextBlocks(
  conversationId: string,
  payload: { text?: string; steeringNote?: string | null; promptBudgetTokens?: number | null },
): Promise<{
  blocks: ContextBlockEntry[]
  dropped: ContextBlockEntry[]
  totalEstimatedTokens: number
  promptBudgetTokens: number | null
}> {
  return post(`/api/conversations/${encodeURIComponent(conversationId)}/context/preview`, {
    ...payload,
    ...browserTimeZone(),
  })
}

export function saveSteeringNote(
  conversationId: string,
  payload: { steeringNote: string | null; budgetTokens?: number | null },
): Promise<{
  conversationId: string
  steeringNote: string | null
  steeringNoteBudgetTokens: number | null
}> {
  return request(`/api/conversations/${encodeURIComponent(conversationId)}/steering-note`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

/* ---------------------------------------------------------- activepieces ---- */

export function getActivepiecesStatus(): Promise<ActivepiecesStatusResponse> {
  return request<ActivepiecesStatusResponse>('/api/activepieces')
}

export function saveActivepiecesOrgConfig(payload: {
  enabled: boolean
  baseUrl?: string | null
}): Promise<ActivepiecesOrgConfig> {
  return request<ActivepiecesOrgConfig>('/api/activepieces/config', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export function saveActivepiecesConnection(payload: {
  mcpUrl: string
  token?: string | null
}): Promise<ActivepiecesUserConnection> {
  return request<ActivepiecesUserConnection>('/api/activepieces/connection', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export function deleteActivepiecesConnection(): Promise<{ ok: true }> {
  return request<{ ok: true }>('/api/activepieces/connection', {
    method: 'DELETE',
  })
}

export function probeActivepiecesConnection(): Promise<ActivepiecesProbeResponse> {
  return post<ActivepiecesProbeResponse>('/api/activepieces/connection/probe', {})
}

/* ------------------------------------------- tool search, import, web ---- */

export function searchConversationTools(
  conversationId: string,
  payload: { query: string; readOnly?: boolean; servedWindowTokens?: number | null },
): Promise<ToolSearchResult> {
  return post<ToolSearchResult>(
    `/api/conversations/${encodeURIComponent(conversationId)}/tools/search`,
    payload,
  )
}

export function previewMcpImport(
  payload:
    | { format: 'mcpServers' | 'mcpb'; content: string }
    | { format: 'mcpb-archive'; archiveBase64: string },
): Promise<McpImportPreviewResult> {
  return post<McpImportPreviewResult>('/api/mcp/import/preview', payload)
}

export function importOrgSkillBundle(payload: {
  skills: Array<{
    slug: string
    name: string
    description?: string
    content: string
    enabled?: boolean
  }>
  sourceRepo?: string
}): Promise<{ imported: string[]; count: number }> {
  return post<{ imported: string[]; count: number }>('/api/org/skills/import-bundle', payload)
}

export function getWebSearchSettings(): Promise<WebSearchSettingsView> {
  return request<WebSearchSettingsView>('/api/web-search/settings')
}

export function saveWebSearchSettings(payload: {
  provider: WebSearchSettingsView['provider']
  baseUrl?: string | null
  apiKey?: string | null
}): Promise<WebSearchSettingsView> {
  return request<WebSearchSettingsView>('/api/web-search/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export function runWebSearch(query: string, limit = 6): Promise<WebSearchResponse> {
  return post<WebSearchResponse>('/api/web-search', { query, limit })
}

/** Tells the hub which time zone the agent should be told the time in. */
function browserTimeZone(): { timeZone: string } {
  return { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
}

export interface SendPromptOptions {
  effort?: PromptEffort
  responseStyle?: PromptResponseStyle
  /** Hold the message behind a reply that is still running instead of being refused. */
  whileBusy?: 'queue'
  /** Pick up an interrupted reply: the hub passes the transcript to the new agent session. */
  continueInterrupted?: boolean
}

export function sendPrompt(
  conversationId: string,
  text: string,
  attachmentIds?: string[],
  options?: SendPromptOptions,
): Promise<PromptResult> {
  return post<PromptResult>(`/api/conversations/${encodeURIComponent(conversationId)}/prompt`, {
    text,
    ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
    ...(options?.effort ? { effort: options.effort } : {}),
    ...(options?.responseStyle ? { responseStyle: options.responseStyle } : {}),
    ...(options?.whileBusy ? { whileBusy: options.whileBusy } : {}),
    // Not queued when the device is down: a queued prompt would lose the history.
    ...(options?.continueInterrupted ? { continueInterrupted: true, queueIfOffline: false } : {}),
    ...browserTimeZone(),
  })
}

/* ----------------------------------------------------- offline queue ---- */

/**
 * `GET /api/conversations/:id/queued-prompts` — the conversation's
 * queued prompts (still waiting, plus visible expired/failed records),
 * oldest first. Server-side state: it survives a page reload.
 */
export function listQueuedPrompts(conversationId: string): Promise<QueuedPrompt[]> {
  return request<unknown>(
    `/api/conversations/${encodeURIComponent(conversationId)}/queued-prompts`,
  ).then((data) => unwrapList<QueuedPrompt>(data, 'queuedPrompts'))
}

/** Send a queued prompt next, stopping the live reply if there is one. */
export function sendQueuedPrompt(
  conversationId: string,
  queueId: string,
): Promise<{ ok: boolean; queuedPrompts: QueuedPrompt[] }> {
  return post(
    `/api/conversations/${encodeURIComponent(conversationId)}/queued-prompts/${encodeURIComponent(queueId)}/send`,
    {},
  )
}

/**
 * `DELETE /api/conversations/:id/queued-prompts/:queueId` — cancel one
 * queued prompt (its owner, or an org owner/admin). Returns the removed
 * item with status `cancelled`.
 */
export function cancelQueuedPrompt(
  conversationId: string,
  queueId: string,
): Promise<{ ok: boolean; queuedPrompt: QueuedPrompt }> {
  return request<{ ok: boolean; queuedPrompt: QueuedPrompt }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/queued-prompts/${encodeURIComponent(queueId)}`,
    { method: 'DELETE' },
  )
}

/* ------------------------------------------------------- attachments ---- */

/** Accepted attachment types, mirrored from the server allowlist. */
export const ATTACHMENT_ACCEPT =
  '.png,.jpg,.jpeg,.gif,.webp,.txt,.md,.csv,.tsv,.json,.pdf,.docx,.xlsx,.pptx'

const ATTACHMENT_EXT_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** Infer an allowlisted MIME type when the OS/browser reports an empty or generic type. */
function inferAttachmentMimeType(file: File): string {
  const declared = (file.type || '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (declared && declared !== 'application/octet-stream') return declared
  const ext = file.name.toLowerCase().split('.').pop() ?? ''
  return ATTACHMENT_EXT_MIME[ext] ?? declared
}

/**
 * `POST /api/conversations/:id/attachments` — upload one file (JSON base64).
 * Returns the stored attachment's metadata (never the bytes).
 */
export async function uploadAttachment(
  conversationId: string,
  file: File,
): Promise<ChatAttachment> {
  const dataBase64 = await readFileAsBase64(file)
  const mimeType = inferAttachmentMimeType(file)
  const data = await post<unknown>(
    `/api/conversations/${encodeURIComponent(conversationId)}/attachments`,
    { filename: file.name, mimeType, dataBase64 },
  )
  return unwrapItem<ChatAttachment>(data, 'attachment')
}

/** `GET /api/conversations/:id/attachments` — metadata for the conversation. */
export function listAttachments(conversationId: string): Promise<ChatAttachment[]> {
  return request<unknown>(`/api/conversations/${encodeURIComponent(conversationId)}/attachments`).then(
    (data) => unwrapList<ChatAttachment>(data, 'attachments'),
  )
}

/** One attachment with its bytes (base64), for display/download. */
export interface AttachmentDownload extends ChatAttachment {
  dataBase64: string
}

/** `GET /api/conversations/:id/attachments/:attachmentId` — metadata + bytes. */
export async function getAttachment(
  conversationId: string,
  attachmentId: string,
): Promise<AttachmentDownload> {
  const data = await request<unknown>(
    `/api/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`,
  )
  const attachment = unwrapItem<AttachmentDownload>(data, 'attachment')
  return attachment
}

/** `DELETE /api/conversations/:id/attachments/:attachmentId`. */
export function deleteAttachment(conversationId: string, attachmentId: string): Promise<void> {
  return request<void>(
    `/api/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { method: 'DELETE' },
  )
}

/** Read a File as base64 (without the `data:…;base64,` prefix). */
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('could not read the file'))
    reader.readAsDataURL(file)
  })
}

/** `answers` null skips the question. */
export function answerQuestion(
  conversationId: string,
  requestId: string,
  answers: QuestionAnswers | null,
): Promise<unknown> {
  return post<unknown>(
    `/api/conversations/${encodeURIComponent(conversationId)}/questions/${encodeURIComponent(requestId)}`,
    answers ? { answers } : { skip: true },
  )
}

export function respondPermission(
  conversationId: string,
  requestId: string,
  optionId: string,
  options?: { allowForChat?: boolean },
): Promise<unknown> {
  return post<unknown>(
    `/api/conversations/${encodeURIComponent(conversationId)}/permissions/${encodeURIComponent(requestId)}`,
    options?.allowForChat ? { optionId, allowForChat: true } : { optionId },
  )
}

export function cancelRun(conversationId: string): Promise<unknown> {
  return post<unknown>(`/api/conversations/${encodeURIComponent(conversationId)}/cancel`)
}

/* ------------------------------------------------------ checkpoints ---- */

/** What one reply changed, with contents (creator only). */
export function listReplyChanges(conversationId: string, checkpointId: string): Promise<ReplyChange[]> {
  return request<ReplyChange[]>(
    `/api/conversations/${encodeURIComponent(conversationId)}/checkpoints/${encodeURIComponent(checkpointId)}/changes`,
  )
}

/** Restore one reply's files; `overwrite` names files changed since that may be replaced. */
export function undoReply(
  conversationId: string,
  checkpointId: string,
  overwrite: string[],
): Promise<UndoResult> {
  return post<UndoResult>(
    `/api/conversations/${encodeURIComponent(conversationId)}/checkpoints/${encodeURIComponent(checkpointId)}/undo`,
    { overwrite },
  )
}

/** `GET /api/conversations/:id/checkpoints` — the conversation's run checkpoints, oldest first. */
export function listCheckpoints(conversationId: string): Promise<ConversationCheckpoint[]> {
  return request<unknown>(`/api/conversations/${encodeURIComponent(conversationId)}/checkpoints`).then(
    (data) => unwrapList<ConversationCheckpoint>(data, 'checkpoints'),
  )
}

/**
 * `POST /api/conversations/:id/checkpoints/:checkpointId/rewind` — undo
 * that checkpoint's run and every later run (see docs/checkpoints.md).
 * The result names every file restored, deleted, or not restored.
 */
export function rewindCheckpoint(
  conversationId: string,
  checkpointId: string,
): Promise<RewindResult> {
  return post<RewindResult>(
    `/api/conversations/${encodeURIComponent(conversationId)}/checkpoints/${encodeURIComponent(checkpointId)}/rewind`,
  )
}

/**
 * Subscribe to a conversation's SSE event stream.
 *
 * Returns an unsubscribe function that aborts the request. `done`/`error`
 * events are delivered to `onEvent`; the caller decides when to unsubscribe.
 *
 * If the stream ENDS without a terminal (`done`/`error`) event — the
 * connection was cut mid-run — `onError` fires once, so the caller can
 * settle the run instead of waiting forever for a terminal event that
 * will never arrive.
 */
export function subscribeEvents(
  conversationId: string,
  onEvent: (event: StreamEvent) => void,
  onError?: (err: Error) => void,
): () => void {
  return subscribeSseUrl(
    `/api/conversations/${encodeURIComponent(conversationId)}/events`,
    onEvent,
    onError,
  )
}

/**
 * Follow the run that is already going on in a conversation, from its start.
 * `onOpen(false)` means nothing is running, and then no events follow.
 */
export function subscribeActiveRun(
  conversationId: string,
  onEvent: (event: StreamEvent) => void,
  onError: (err: Error) => void,
  onOpen: (active: boolean) => void,
): () => void {
  return subscribeSseUrl(
    `/api/conversations/${encodeURIComponent(conversationId)}/events?active=1`,
    onEvent,
    onError,
    onOpen,
  )
}

export function subscribeEphemeralEvents(
  conversationId: string,
  onEvent: (event: StreamEvent) => void,
  onError?: (err: Error) => void,
): () => void {
  return subscribeSseUrl(
    `/api/ephemeral/conversations/${encodeURIComponent(conversationId)}/events`,
    onEvent,
    onError,
  )
}

function subscribeSseUrl(
  url: string,
  onEvent: (event: StreamEvent) => void,
  onError?: (err: Error) => void,
  onOpen?: (active: boolean) => void,
): () => void {
  const controller = new AbortController()

  void (async () => {
    try {
      const response = await fetch(url, {
        credentials: 'same-origin',
        headers: { accept: 'text/event-stream' },
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new ApiError(response.status, `event stream failed (${response.status})`)
      }
      if (controller.signal.aborted) return
      onOpen?.(response.status !== 204)
      if (response.status === 204) return
      if (!response.body) throw new Error('event stream has no body')

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let sawTerminalEvent = false

      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')

        let boundary = buffer.indexOf('\n\n')
        while (boundary >= 0) {
          const chunk = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          const data = chunk
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n')
          if (data.length > 0) {
            try {
              const event = JSON.parse(data) as StreamEvent
              if (event.type === 'done' || event.type === 'error') sawTerminalEvent = true
              onEvent(event)
            } catch {
              /* ignore malformed frame */
            }
          }
          boundary = buffer.indexOf('\n\n')
        }
      }

      // The stream ended without a terminal event (hub restart, proxy
      // timeout, dropped connection): settle the run through the error
      // path rather than leaving it "running" forever (C11). Output
      // streamed so far stays on screen. An unsubscribe (abort) is not
      // an error and stays silent.
      if (!sawTerminalEvent && !controller.signal.aborted) {
        onError?.(new Error('the event stream ended before the run finished'))
      }
    } catch (err) {
      if (controller.signal.aborted) return
      onError?.(err instanceof Error ? err : new Error('event stream failed'))
    }
  })()

  return () => controller.abort()
}

/* ------------------------------------------------------------------ ws ---- */

/** WebSocket URL for a device's terminal (same origin, Vite proxies `/api` with ws). */
export function terminalSocketUrl(deviceId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const token = getCachedCsrfToken()
  const query = token ? `?csrfToken=${encodeURIComponent(token)}` : ''
  return `${protocol}//${window.location.host}/api/terminals/${encodeURIComponent(deviceId)}${query}`
}

/* --------------------------------------------------------------- usage ---- */

export type UsageSummary = Partial<Usage> & Record<string, unknown>

export function getUsage(conversationId?: string | null): Promise<UsageSummary> {
  const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''
  return request<UsageSummary>(`/api/usage${query}`)
}

/* --------------------------------------------------------- usage summary ---- */

/** One totals row of `GET /api/usage/summary` (see docs/usage.md). */
export interface UsageTotals {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Usage records counted — one row per harness `usage` event, not per run. */
  eventCount: number
}

/** A totals row plus its dimension key/label (`unknown` = unattributed). */
export interface UsageBreakdownRow extends UsageTotals {
  key: string
  label: string
}

export interface UsageDayRow {
  day: string
  inputTokens: number
  outputTokens: number
  totalTokens: number
  eventCount: number
}

export interface UsageSummaryReport {
  from: string
  to: string
  /** `org` when the caller is an owner/admin, `self` otherwise. */
  scope: 'org' | 'self'
  totals: UsageTotals
  byModel: UsageBreakdownRow[]
  byDevice: UsageBreakdownRow[]
  /** Per-user breakdown; `null` unless the caller has org admin scope. */
  byUser: UsageBreakdownRow[] | null
  byDay: UsageDayRow[]
}

/** `GET /api/usage/summary?days=` — aggregated usage over the last N days. */
export function getUsageSummary(days: 7 | 30 | 90): Promise<UsageSummaryReport> {
  return request<UsageSummaryReport>(`/api/usage/summary?days=${days}`)
}

/* --------------------------------------------------------------- quota ---- */

/**
 * Org token quota (`GET /api/usage/quota`).
 *
 * `monthlyTokenLimit` and `remainingTokens` are `null` when the workspace has
 * no cap; `periodStart` is the ISO start of the current accounting period.
 */
export interface UsageQuota {
  monthlyTokenLimit: number | null
  usedTokens: number
  remainingTokens: number | null
  periodStart: string
}

/** `GET /api/usage/quota` — current usage + monthly limit for this org. */
export function getUsageQuota(): Promise<UsageQuota> {
  return request<unknown>('/api/usage/quota').then(normalizeQuota)
}

/** `PUT /api/usage/quota` — owners/admins set or clear (`null`) the monthly
 * token limit. Returns the updated quota in the same shape as the GET.
 */
export function updateUsageQuota(monthlyTokenLimit: number | null): Promise<UsageQuota> {
  return request<unknown>('/api/usage/quota', {
    method: 'PUT',
    body: JSON.stringify({ monthlyTokenLimit }),
  }).then(normalizeQuota)
}

export interface MemberQuotaEntry {
  userId: string
  name: string
  email: string
  role: Role
  customMonthlyTokenLimit: number | null
  effectiveMonthlyTokenLimit: number | null
  usedTokens: number
  updatedAt: string | null
}

export interface MemberQuotasResponse {
  orgDefaultPerUserLimit: number | null
  periodStart: string
  members: MemberQuotaEntry[]
}

/** `GET /api/usage/member-quotas` — owners/admins list per-member monthly token caps. */
export function getMemberQuotas(): Promise<MemberQuotasResponse> {
  return request<MemberQuotasResponse>('/api/usage/member-quotas')
}

/** `PUT /api/usage/member-quotas/:userId` — owners/admins set or clear one member's monthly cap. */
export function updateMemberQuota(
  userId: string,
  monthlyTokenLimit: number | null,
): Promise<MemberQuotaEntry> {
  return request<MemberQuotaEntry>(
    `/api/usage/member-quotas/${encodeURIComponent(userId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ monthlyTokenLimit }),
    },
  )
}

/**
 * Normalize the quota contract `{monthlyTokenLimit, usedTokens, remainingTokens,
 * periodStart}` (also tolerating a `{quota:{…}}` envelope and string numbers).
 */
function normalizeQuota(data: unknown): UsageQuota {
  const record = isRecord(data) ? data : {}
  const inner = isRecord(record.quota) ? record.quota : record

  const monthlyTokenLimit = quotaNumber(inner.monthlyTokenLimit)
  const usedTokens = quotaNumber(inner.usedTokens) ?? 0
  const reportedRemaining = quotaNumber(inner.remainingTokens)
  const remainingTokens =
    reportedRemaining ??
    (monthlyTokenLimit === null ? null : monthlyTokenLimit - usedTokens)
  const periodStart =
    firstString(inner, ['periodStart', 'period_start']) ?? firstString(record, ['periodStart']) ?? ''

  return { monthlyTokenLimit, usedTokens, remainingTokens, periodStart }
}

/** A finite non-negative integer count, or `null` for absent/invalid values. */
function quotaNumber(value: unknown): number | null {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : Number.NaN
  if (!Number.isFinite(parsed) || parsed < 0) return null
  return Math.trunc(parsed)
}

/* --------------------------------------------------------------- audit ---- */

/** One normalized event from `GET /api/audit`. */
export interface AuditEntry {
  id: string
  /** ISO timestamp string (or the raw server value when it is not date-parseable). */
  timestamp: string
  actor: string
  action: string
  target: string
  /** Event details as sent by the server (object, array, string or null). */
  metadata: unknown
}

/** Default page size for the audit panel (`?limit=100`). */
export const AUDIT_DEFAULT_LIMIT = 100

/** `GET /api/audit?limit=` — owner/admin-only org audit log (newest first). */
export function getAuditLog(limit: number = AUDIT_DEFAULT_LIMIT): Promise<AuditEntry[]> {
  return request<unknown>(`/api/audit?limit=${encodeURIComponent(String(limit))}`).then(
    normalizeAuditEntries,
  )
}

/**
 * Normalize the audit response to a list of display entries.
 *
 * Accepts the documented `{events:[…]}` envelope, a bare array, and the common
 * field spellings, so the UI keeps working if the server names the columns
 * slightly differently. Rows that are not objects are skipped.
 */
function normalizeAuditEntries(data: unknown): AuditEntry[] {
  const rawList = Array.isArray(data)
    ? data
    : isRecord(data)
      ? firstArray(data, ['entries', 'audit', 'logs', 'items', 'events'])
      : []
  const entries: AuditEntry[] = []
  rawList.forEach((raw, index) => {
    const entry = normalizeAuditEntry(raw, index)
    if (entry) entries.push(entry)
  })
  return entries
}

function firstArray(record: Record<string, unknown>, keys: string[]): unknown[] {
  for (const key of keys) {
    const value = record[key]
    if (Array.isArray(value)) return value
  }
  return []
}

function normalizeAuditEntry(raw: unknown, index: number): AuditEntry | null {
  if (!isRecord(raw)) return null

  const id = firstString(raw, ['id', 'eventId', 'event_id']) ?? `audit-${index}`
  const timestamp =
    firstString(raw, ['timestamp', 'createdAt', 'created_at', 'at', 'time', 'ts']) ?? ''
  const action = firstString(raw, ['action', 'event', 'type', 'name']) ?? ''
  const metadata =
    raw.metadata !== undefined
      ? raw.metadata
      : raw.meta !== undefined
        ? raw.meta
        : raw.details !== undefined
          ? raw.details
          : raw.data !== undefined
            ? raw.data
            : null

  return {
    id,
    timestamp,
    actor: normalizeAuditActor(raw),
    action,
    target: normalizeAuditTarget(raw),
    metadata,
  }
}

function normalizeAuditActor(record: Record<string, unknown>): string {
  const value =
    record.actor ??
    record.user ??
    record.actorEmail ??
    record.actor_email ??
    record.userEmail ??
    record.user_email
  if (typeof value === 'string') {
    // The documented contract sends `actorEmail`; pair it with `actorName`.
    const name = firstString(record, ['actorName', 'actor_name', 'userName', 'user_name'])
    const email = firstString(record, ['actorEmail', 'actor_email', 'userEmail', 'user_email'])
    if (name && email && name !== email) return `${name} <${email}>`
    return value
  }
  if (isRecord(value)) {
    const email = firstString(value, ['email'])
    const name = firstString(value, ['name', 'username'])
    if (name && email && name !== email) return `${name} <${email}>`
    return email ?? name ?? firstString(value, ['id']) ?? ''
  }
  return (
    firstString(record, ['actorEmail', 'actor_email', 'userEmail', 'user_email']) ||
    firstString(record, ['actorName', 'actor_name']) ||
    firstString(record, ['actorId', 'actor_id', 'actorUserId', 'actor_user_id', 'userId', 'user_id']) ||
    ''
  )
}

function normalizeAuditTarget(record: Record<string, unknown>): string {
  const value = record.target
  if (typeof value === 'string') return value
  if (isRecord(value)) {
    return joinTarget(
      firstString(value, ['type', 'kind', 'resource']),
      firstString(value, ['id', 'name', 'targetId']),
    )
  }
  return joinTarget(
    firstString(record, ['targetType', 'target_type', 'resourceType', 'resource_type']),
    firstString(record, ['targetId', 'target_id', 'resourceId', 'resource_id']),
  )
}

function joinTarget(kind?: string, id?: string): string {
  if (kind && id) return `${kind}:${id}`
  return kind ?? id ?? ''
}

/* -------------------------------------------------------- audit export ---- */

/**
 * Same-origin path of the CSV audit export (`GET /api/audit/export.csv`,
 * owner/admin only). Kept as a constant so the panel and any caller share it.
 */
export const AUDIT_EXPORT_PATH = '/api/audit/export.csv'

/** Fallback filename when the server sends no usable `Content-Disposition`. */
export const AUDIT_EXPORT_DEFAULT_FILENAME = 'audit-log.csv'

/** A fetched CSV export: the bytes plus the filename the server suggested. */
export interface AuditCsvExport {
  blob: Blob
  filename: string
}

/**
 * `GET /api/audit/export.csv` — download the org audit log as CSV.
 *
 * Fetched (instead of a plain `<a download>`) so failures become typed
 * `ApiError`s the panel can render: a 403/401 or a server without the export
 * route would otherwise navigate the tab away or silently do nothing. The
 * `wb_session` cookie travels with the same-origin request; the caller turns the
 * returned blob into a real download.
 */
export async function exportAuditCsv(): Promise<AuditCsvExport> {
  let response: Response
  try {
    response = await fetch(AUDIT_EXPORT_PATH, {
      credentials: 'same-origin',
      headers: { accept: 'text/csv, application/json' },
    })
  } catch {
    throw new ApiError(0, 'network error — is the server running on :8787?')
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  // A JSON body is an error envelope (`{error}`), even if the status is 200.
  if (!response.ok || contentType.includes('application/json')) {
    throw await errorFromResponse(response)
  }

  const blob = await response.blob()
  return { blob, filename: exportFilename(response.headers.get('content-disposition')) }
}

/**
 * Filename from `Content-Disposition` (RFC 6266 `filename*` first, then plain
 * `filename`), sanitized so it can never carry a path or control characters.
 */
function exportFilename(header: string | null): string {
  if (!header) return AUDIT_EXPORT_DEFAULT_FILENAME

  const encoded = /filename\*\s*=\s*(?:utf-8'')?([^;]+)/i.exec(header)?.[1]
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header)?.[1]
  const candidate = (encoded ? decodeFilename(encoded) : (plain ?? '')).trim()
  if (!candidate) return AUDIT_EXPORT_DEFAULT_FILENAME

  const safe = candidate
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_')
    .slice(0, 120)
    .trim()
  return safe.length > 0 ? safe : AUDIT_EXPORT_DEFAULT_FILENAME
}

function decodeFilename(value: string): string {
  const trimmed = value.trim().replace(/^"|"$/g, '')
  try {
    return decodeURIComponent(trimmed)
  } catch {
    return trimmed
  }
}

/* ---------------------------------------------------------- workspaces ---- */

/**
 * Kind of app a workspace entry links to.
 *
 * `openchamber` is a full OpenChamber instance (its own sessions); a managed one
 * is signed in by the single-sign-on hand-off, while an external add-by-URL one
 * keeps its own login page. `open-terminal` is an Open Terminal host (the same
 * product family the device panes talk to). `remote-desktop` is a desktop link
 * managed from the panel: it optionally points at one of the org's devices
 * (`deviceId`) and opens that device's live desktop pane, or links to a
 * remote-desktop URL when no device is set.
 */
export type WorkspaceKind = 'openchamber' | 'open-terminal' | 'remote-desktop'

/** Visibility of a workspace: the whole workspace (org), or only its owner. */
export type WorkspaceScope = 'org' | 'user'

/**
 * Lifecycle status of a workspace that MoreHelm provisioned.
 *
 * The server derives it (a parallel `docker inspect` on list rows; the direct
 * result on start/stop/restart) and external add-by-URL rows are always
 * `unknown`. The UI only renders it for `provisioned` rows.
 */
export type WorkspaceStatus = 'running' | 'stopped' | 'error' | 'unknown'

/**
 * One workspace link from `GET /api/workspaces` (normalized for the UI).
 *
 * The server sends `{ id, orgId, ownerUserId, name, kind, url, createdBy,
 * createdAt }`; `scope` is derived here because `ownerUserId === null` is the
 * only org-wide form (everything else is private to that member).
 *
 * A row MoreHelm provisioned also carries `containerName` (the Docker
 * container it manages), the ports to reach it, and `provisioned: true`. Those
 * are the only rows the panel offers provisioning lifecycle actions on; an
 * external add-by-URL link keeps the plain link/edit/delete behavior.
 */
export interface Workspace {
  id: string
  name: string
  kind: WorkspaceKind
  /** Absolute http(s) URL; the UI never renders a non-http(s) value as a link. */
  url: string
  /**
   * Visibility: `org` for entries with no owner (every member sees them),
   * `user` for entries owned by one member (only they — and owners/admins —
   * see them).
   */
  scope: WorkspaceScope
  /** User who owns a `user`-scoped workspace; null for org-wide entries. */
  ownerUserId: string | null
  /** Owner display label when the server sends one; `''` otherwise. */
  ownerName: string
  /** User who created the entry, when the server reports one. */
  createdBy: string | null
  createdAt: string
  /**
   * Device a `remote-desktop` link (or a provisioned `open-terminal` row)
   * points at, for opening the device's live desktop pane. `null` for
   * OpenChamber links and for remote-desktop links without a device.
   */
  deviceId: string | null
  /**
   * True when MoreHelm provisioned and manages this workspace (an
   * OpenChamber instance it created), false for an external add-by-URL link.
   * Derived from the presence of `containerName` when the list omits the flag.
   *
   * A provisioned row is opened through {@link workspaceOpenPath} (single
   * sign-on) rather than at {@link Workspace.url}: the server signs in with the
   * password it keeps encrypted and redirects to the instance.
   */
  provisioned: boolean
  /** Docker container MoreHelm manages for a provisioned workspace. */
  containerName: string | null
  /** HTTP port the provisioned OpenChamber listens on, when reported. */
  httpPort: number | null
  /** HTTPS/Tailscale port the provisioned OpenChamber is served on, when reported. */
  httpsPort: number | null
  /**
   * Container lifecycle: `running`/`stopped`/`error` from the server's
   * inspection of a provisioned workspace, `unknown` for external links (which
   * are never inspected) and when Docker could not be queried.
   */
  status: WorkspaceStatus
}

/** Body accepted by `POST /api/workspaces` (owner/admin only). */
export interface CreateWorkspaceInput {
  name: string
  kind: WorkspaceKind
  url: string
  scope: WorkspaceScope
  /**
   * Device a `remote-desktop` link points at (one of the org's devices).
   * Only `remote-desktop` rows take one; other kinds ignore it.
   */
  deviceId?: string | null
}

/**
 * Body accepted by `PUT /api/workspaces/:id`.
 *
 * The server only lets an edit change the display fields; `kind` and `scope`
 * are fixed at creation (delete and re-add to change them).
 */
export interface UpdateWorkspaceInput {
  name?: string
  url?: string
}

/**
 * Body accepted by `POST /api/workspaces/provision` (owner/admin only).
 *
 * Provisioning always creates an OpenChamber instance managed by MoreHelm —
 * the kind is not selectable here.
 */
export interface ProvisionWorkspaceInput {
  name: string
  /** `org` shares it with every member; `user` makes it personal to the caller. */
  scope: WorkspaceScope
}

/**
 * Reply of `POST /api/workspaces/provision`.
 *
 * `password` is the provisioned OpenChamber's UI password. This reply is the
 * only time the API returns it: the server keeps it encrypted at rest (never in
 * the audit log and never in a later `GET /api/workspaces`) solely so the
 * single-sign-on hand-off can sign a member in, and the UI has no way to show
 * it again. The panel must surface it immediately with a copy button and a
 * "shown once, cannot be recovered from the UI" warning.
 */
export interface ProvisionedWorkspace {
  /** The created row, or `null` when the reply carried no usable workspace. */
  workspace: Workspace | null
  /** One-time UI password, returned only by this reply (`''` for an unexpected reply). */
  password: string
}

/** Body accepted by `POST /api/workspaces/:id/deprovision` (owner/admin only). */
export interface DeprovisionWorkspaceInput {
  /** Also delete the OpenChamber data volumes (the account's data). */
  purge?: boolean
}

/** Reply of `POST /api/workspaces/:id/deprovision`. */
export interface DeprovisionedWorkspace {
  ok: boolean
  /** True only when the data volumes were deleted (`purge: true`). */
  purged: boolean
}

/** Lifecycle actions `POST /api/workspaces/:id/<action>` accepts. */
export type WorkspaceLifecycleAction = 'start' | 'stop' | 'restart'

/** Display label for a workspace kind. */
export const WORKSPACE_KIND_LABELS: Record<WorkspaceKind, string> = {
  openchamber: 'OpenChamber',
  'open-terminal': 'Open Terminal',
  'remote-desktop': 'Remote desktop',
}

/** Selectable kinds, in the order the forms show them. */
export const WORKSPACE_KINDS: readonly WorkspaceKind[] = [
  'openchamber',
  'open-terminal',
  'remote-desktop',
]

/** Selectable scopes, in the order the forms show them. */
export const WORKSPACE_SCOPES: readonly WorkspaceScope[] = ['org', 'user']

/** `GET /api/workspaces` — org-scoped entries visible to the signed-in member. */
export function listWorkspaces(): Promise<Workspace[]> {
  return request<unknown>('/api/workspaces').then(normalizeWorkspaceList)
}

/**
 * `POST /api/workspaces` — add a workspace link (owners/admins only).
 *
 * Returns the created row when the server echoes one; `null` means the reply was
 * empty/204 or not a usable workspace shape, and the caller should reload the
 * list instead of trusting a local guess.
 */
export async function createWorkspace(input: CreateWorkspaceInput): Promise<Workspace | null> {
  const body: Record<string, unknown> = {
    name: input.name.trim(),
    kind: input.kind,
    url: input.url.trim(),
    scope: input.scope,
  }
  if (input.deviceId) body.deviceId = input.deviceId
  const data = await post<unknown>('/api/workspaces', body)
  return normalizeWorkspaceBody(data)
}

/**
 * `PUT /api/workspaces/:id` — edit the name/URL of a permitted workspace.
 *
 * Permitted means owners/admins, plus the owner of a `user`-scoped row (the
 * server enforces it). `kind` and `scope` are fixed at creation. Returns the
 * updated row, or `null` when the reply carries none (callers reload).
 */
export async function updateWorkspace(
  workspaceId: string,
  input: UpdateWorkspaceInput,
): Promise<Workspace | null> {
  const body: Record<string, unknown> = {}
  if (input.name !== undefined) body.name = input.name.trim()
  if (input.url !== undefined) body.url = input.url.trim()

  const data = await request<unknown>(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
  return normalizeWorkspaceBody(data)
}

/** `DELETE /api/workspaces/:id` — remove a workspace link (same rule as PUT). */
export function deleteWorkspace(workspaceId: string): Promise<void> {
  return request<void>(`/api/workspaces/${encodeURIComponent(workspaceId)}`, { method: 'DELETE' })
}

/* --------------------------------------------------- workspace lifecycle ---- */

/** Same-origin path that provisions an OpenChamber instance (owner/admin only). */
export const WORKSPACE_PROVISION_PATH = '/api/workspaces/provision'

/**
 * Query parameter a failed `GET /api/workspaces/:id/open` reports.
 *
 * The hand-off route answers a browser navigation (an `Accept: text/html`
 * request) with a `302` to the app root carrying `?open_error=<code>` instead of
 * a JSON body, mirroring the OIDC `?sso_error=<code>` contract. The app reads the
 * code on load, opens the Linked apps page and explains it.
 */
export const WORKSPACE_OPEN_ERROR_PARAM = 'open_error'

/**
 * Same-origin path that opens a MoreHelm-managed workspace with single
 * sign-on.
 *
 * `GET /api/workspaces/:id/open` is a full-page navigation (not a `fetch`),
 * and it only performs the hand-off for a request carrying a one-time
 * hand-off token (see {@link mintWorkspaceOpenToken}): the server signs in
 * to the workspace's OpenChamber with the password it keeps encrypted at
 * rest, sets that instance's own session cookie and redirects the browser
 * to the instance. Managed cards must go through the token flow instead of
 * linking here directly — a tokenless navigation is refused — and external
 * add-by-URL links keep their direct URL and open in a new tab. A failure
 * redirects to {@link WORKSPACE_OPEN_ERROR_PARAM}.
 */
export function workspaceOpenPath(workspaceId: string, handOffToken: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/open?hand-off=${encodeURIComponent(handOffToken)}`
}

/** Reply of `POST /api/workspaces/:id/open-token`. */
export interface WorkspaceOpenToken {
  /** The one-time hand-off token (60 s, bound to this session + workspace). */
  token: string
  /** Ready-to-navigate open URL carrying the token. */
  openUrl: string
  /** ISO timestamp at which the token stops working. */
  expiresAt: string
}

/**
 * `POST /api/workspaces/:id/open-token` — mint the one-time hand-off token
 * for a managed workspace, then navigate to the returned `openUrl`.
 *
 * This POST is what makes the hand-off CSRF-safe: it is a normal unsafe
 * request (the CSRF token is attached by the shared fetch layer), so a
 * cross-site page cannot mint a token for a victim's browser, and the
 * tokenless `GET …/open` navigation it used to force is refused.
 */
export async function mintWorkspaceOpenToken(workspaceId: string): Promise<WorkspaceOpenToken> {
  const data = await post<unknown>(`/api/workspaces/${encodeURIComponent(workspaceId)}/open-token`)
  const record = isRecord(data) ? data : {}
  return {
    token: typeof record.token === 'string' ? record.token : '',
    openUrl: typeof record.openUrl === 'string' ? record.openUrl : '',
    expiresAt: typeof record.expiresAt === 'string' ? record.expiresAt : '',
  }
}

/**
 * `POST /api/workspaces/provision` — create a MoreHelm-managed OpenChamber.
 *
 * The reply carries the new workspace row *and* its UI password. The password is
 * surfaced to the operator immediately (with a copy button) because this reply is
 * the only time it is returned; the server keeps it encrypted at rest only to
 * enable single sign-on ({@link workspaceOpenPath}) and there is no route that
 * can reveal it again. A `502`/`503` means Docker or Tailscale failed and the
 * server already cleaned up, so there is no partial row to reconcile — reload
 * the list to confirm.
 */
export async function provisionWorkspace(
  input: ProvisionWorkspaceInput,
): Promise<ProvisionedWorkspace> {
  const data = await post<unknown>(WORKSPACE_PROVISION_PATH, {
    name: input.name.trim(),
    scope: input.scope,
  })
  const record = isRecord(data) ? data : {}
  return {
    workspace: normalizeWorkspaceBody(data),
    password: firstString(record, ['password']) ?? '',
  }
}

/**
 * `POST /api/workspaces/provision-open-terminal` — create an
 * MoreHelm-managed Open Terminal device host.
 *
 * The reply carries the new workspace row, the registered `open-terminal`
 * device row, and the generated API key. The key is surfaced to the operator
 * immediately (with a copy button) because this reply is the only time it is
 * returned; the server keeps it sealed in the device row (`config_json`) only
 * so the hub can authenticate to the container, and there is no route that
 * can reveal it again. A `502`/`503` means Docker or Tailscale failed and the
 * server already cleaned up — reload the list to confirm.
 */
export interface ProvisionedOpenTerminalWorkspace {
  /** The created workspace row, or `null` when the reply carried none. */
  workspace: Workspace | null
  /** The registered device row, or `null` when the reply carried none. */
  device: Device | null
  /** One-time API key, returned only by this reply (`''` otherwise). */
  token: string
}

/** Same-origin path that provisions the org's single shared OpenChamber
 * (owner/admin only). A second call while the org already has one is a
 * `409`; the reply is the same `{ workspace, password }` shape as
 * {@link provisionWorkspace}.
 */
export const WORKSPACE_PROVISION_SHARED_PATH = '/api/workspaces/provision-shared'

export async function provisionSharedWorkspace(name: string): Promise<ProvisionedWorkspace> {
  const data = await post<unknown>(WORKSPACE_PROVISION_SHARED_PATH, { name: name.trim() })
  const record = isRecord(data) ? data : {}
  return {
    workspace: normalizeWorkspaceBody(data),
    password: typeof record.password === 'string' ? record.password : '',
  }
}

/** Same-origin path that provisions an Open Terminal device host (owner/admin only). */
export const WORKSPACE_PROVISION_OPEN_TERMINAL_PATH = '/api/workspaces/provision-open-terminal'

export async function provisionOpenTerminalWorkspace(
  input: ProvisionWorkspaceInput,
): Promise<ProvisionedOpenTerminalWorkspace> {
  const data = await post<unknown>(WORKSPACE_PROVISION_OPEN_TERMINAL_PATH, {
    name: input.name.trim(),
    scope: input.scope,
  })
  const record = isRecord(data) ? data : {}
  return {
    workspace: normalizeWorkspaceBody(data),
    device: isRecord(record.device) ? (record.device as unknown as Device) : null,
    token: firstString(record, ['token']) ?? '',
  }
}

/** `POST /api/workspaces/:id/start` — start a provisioned OpenChamber. */
export function startWorkspace(workspaceId: string): Promise<Workspace | null> {
  return runWorkspaceLifecycleAction(workspaceId, 'start')
}

/** `POST /api/workspaces/:id/stop` — stop a provisioned OpenChamber. */
export function stopWorkspace(workspaceId: string): Promise<Workspace | null> {
  return runWorkspaceLifecycleAction(workspaceId, 'stop')
}

/** `POST /api/workspaces/:id/restart` — restart a provisioned OpenChamber. */
export function restartWorkspace(workspaceId: string): Promise<Workspace | null> {
  return runWorkspaceLifecycleAction(workspaceId, 'restart')
}

/**
 * Run one lifecycle action. The server returns `{ workspace }` with unchanged
 * metadata (it stores no live container status), so the panel applies the reply
 * optimistically and does not invent a status the server did not send.
 */
async function runWorkspaceLifecycleAction(
  workspaceId: string,
  action: WorkspaceLifecycleAction,
): Promise<Workspace | null> {
  const data = await post<unknown>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/${action}`,
  )
  return normalizeWorkspaceBody(data)
}

/**
 * `POST /api/workspaces/:id/deprovision` — remove a provisioned workspace.
 *
 * Owner/admin only, and only for a provisioned row (external links use
 * `DELETE`). `purge: true` also deletes the OpenChamber data volumes. Returns
 * the ack so the panel can say whether data was purged; on failure the row is
 * retained by the server.
 */
export async function deprovisionWorkspace(
  workspaceId: string,
  input: DeprovisionWorkspaceInput = {},
): Promise<DeprovisionedWorkspace> {
  const body: Record<string, unknown> = {}
  if (input.purge === true) body.purge = true
  const data = await post<unknown>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/deprovision`,
    body,
  )
  const record = isRecord(data) ? data : {}
  return { ok: record.ok === true, purged: record.purged === true }
}

/** Normalize a mutation reply to a workspace, or `null` when there is none. */
function normalizeWorkspaceBody(data: unknown): Workspace | null {
  if (!isRecord(data)) return null
  const inner = isRecord(data.workspace)
    ? data.workspace
    : isRecord(data.entry)
      ? data.entry
      : isRecord(data.item)
        ? data.item
        : data
  // A bare `{ ok: true }` ack is not a workspace; let the caller reload.
  if (!isRecord(inner) || typeof inner.id !== 'string') return null
  return normalizeWorkspace(inner, 0)
}

/**
 * Normalize `GET /api/workspaces` (documented `{ workspaces: [...] }` envelope,
 * a bare array, or an `items`/`results` alias).
 */
function normalizeWorkspaceList(data: unknown): Workspace[] {
  const rawList = Array.isArray(data)
    ? data
    : isRecord(data)
      ? firstArray(data, ['workspaces', 'items', 'results', 'entries'])
      : []
  const workspaces: Workspace[] = []
  rawList.forEach((raw, index) => {
    const workspace = normalizeWorkspace(raw, index)
    if (workspace) workspaces.push(workspace)
  })
  return workspaces
}

/**
 * Normalize one workspace row (defensive across the field spellings a server
 * may reasonably use). Returns `null` for values that cannot be an entry.
 */
function normalizeWorkspace(raw: unknown, index: number): Workspace | null {
  if (!isRecord(raw)) return null
  const inner = isRecord(raw.workspace) ? raw.workspace : raw

  const id =
    firstString(inner, ['id', 'workspaceId', 'workspace_id']) ?? firstString(raw, ['id'])
  if (!id) return null

  const url = firstString(inner, [
    'url',
    'href',
    'link',
    'baseUrl',
    'base_url',
    'targetUrl',
    'target_url',
  ]) ?? firstString(raw, ['url'])

  const ownerUserId =
    firstString(inner, [
      'ownerUserId',
      'owner_user_id',
      'ownerId',
      'owner_id',
      'userId',
      'user_id',
    ]) ?? firstString(raw, ['ownerUserId'])
  const scope = normalizeWorkspaceScope(
    firstString(inner, ['scope', 'visibility', 'shared']) ?? '',
    ownerUserId,
  )
  const kindValue = firstString(inner, ['kind', 'type']) ?? ''
  const ownerName = workspaceOwnerLabel(inner)
  const kind = normalizeWorkspaceKind(kindValue, url ?? '')
  // Provisioned rows carry the managed container and its ports. The server's
  // dedicated list route may not include them yet, so a missing `provisioned`
  // flag falls back to "does it name a container?" (false for an external link).
  const containerName = firstString(inner, ['containerName', 'container_name']) ?? null
  const provisioned = readWorkspaceProvisioned(inner, containerName)
  const httpPort = positiveInteger(inner.httpPort ?? inner.http_port ?? inner.port) ?? null
  const httpsPort = positiveInteger(inner.httpsPort ?? inner.https_port) ?? null
  const status = provisioned
    ? normalizeWorkspaceStatus(
        firstString(inner, ['status', 'containerStatus', 'container_status', 'state']) ?? '',
      )
    : 'unknown'

  return {
    id,
    name: firstString(inner, ['name', 'title', 'label']) ?? `Workspace ${index + 1}`,
    kind,
    url: url ?? '',
    scope,
    ownerUserId: ownerUserId ?? null,
    ownerName,
    createdBy:
      firstString(inner, ['createdBy', 'created_by', 'creatorId', 'creator_id']) ?? null,
    createdAt: firstString(inner, ['createdAt', 'created_at', 'created']) ?? '',
    deviceId: firstString(inner, ['deviceId', 'device_id']) ?? null,
    provisioned,
    containerName,
    httpPort,
    httpsPort,
    status,
  }
}

/**
 * Whether a row is a MoreHelm-provisioned workspace.
 *
 * An explicit boolean (or `"true"`/`"false"`) wins; otherwise the presence of a
 * container name is the contract's definition (`provisioned` is derived from
 * `containerName != null` server-side). External add-by-URL rows are `false`.
 */
function readWorkspaceProvisioned(
  record: Record<string, unknown>,
  containerName: string | null,
): boolean {
  for (const key of [
    'provisioned',
    'managed',
    'overseerProvisioned',
    'overseer_provisioned',
    'managedByMoreHelm',
    'managed_by_morehelm',
  ]) {
    const value = record[key]
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase()
      if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
      if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
    }
  }
  return containerName !== null
}

/** Normalize a kind spelling (`openChamber`, `open_terminal`, …) to the union. */
function normalizeWorkspaceKind(value: string, url: string): WorkspaceKind {
  const normalized = value.trim().toLowerCase().replace(/[_\s]+/g, '-')
  if (normalized === 'openchamber' || normalized === 'open-chamber' || normalized === 'chamber') {
    return 'openchamber'
  }
  if (
    normalized === 'open-terminal' ||
    normalized === 'openterminal' ||
    normalized === 'terminal'
  ) {
    return 'open-terminal'
  }
  if (
    normalized === 'remote-desktop' ||
    normalized === 'remotedesktop' ||
    normalized === 'desktop'
  ) {
    return 'remote-desktop'
  }
  // No usable kind: infer from the URL, and otherwise assume Open Terminal (the
  // same product family as the device panes).
  return url.toLowerCase().includes('openchamber') ? 'openchamber' : 'open-terminal'
}

/**
 * Normalize a lifecycle status spelling to the four values the server uses.
 *
 * The contract sends `running`/`stopped`/`error`/`unknown`; the aliases below
 * only guard against a driver or proxy spelling (`exited`, `up`, …). External
 * links never reach this with a meaningful value (they are forced to
 * `unknown`), so a bad mapping can never invent a lifecycle action.
 */
function normalizeWorkspaceStatus(value: string): WorkspaceStatus {
  const normalized = value.trim().toLowerCase()
  if (
    normalized === 'running' ||
    normalized === 'up' ||
    normalized === 'started' ||
    normalized === 'healthy' ||
    normalized === 'active'
  ) {
    return 'running'
  }
  if (
    normalized === 'stopped' ||
    normalized === 'exited' ||
    normalized === 'created' ||
    normalized === 'paused' ||
    normalized === 'restarting' ||
    normalized === 'down' ||
    normalized === 'inactive'
  ) {
    return 'stopped'
  }
  if (
    normalized === 'error' ||
    normalized === 'dead' ||
    normalized === 'removing' ||
    normalized === 'failed' ||
    normalized === 'unhealthy' ||
    normalized === 'missing'
  ) {
    return 'error'
  }
  return 'unknown'
}

/** Normalize a scope spelling; a row with an owner defaults to `user`. */
function normalizeWorkspaceScope(value: string, ownerUserId?: string): WorkspaceScope {  const normalized = value.trim().toLowerCase()
  if (normalized === 'org' || normalized === 'organization' || normalized === 'shared' || normalized === 'workspace') {
    return 'org'
  }
  if (normalized === 'user' || normalized === 'personal' || normalized === 'private' || normalized === 'own') {
    return 'user'
  }
  return ownerUserId ? 'user' : 'org'
}

/** Owner display label from the row's owner name/email fields, when present. */
function workspaceOwnerLabel(record: Record<string, unknown>): string {
  const owner = record.owner
  if (isRecord(owner)) {
    const name = firstString(owner, ['name', 'displayName', 'display_name'])
    const email = firstString(owner, ['email'])
    if (name && email && name !== email) return `${name} <${email}>`
    return name ?? email ?? firstString(owner, ['id']) ?? ''
  }
  if (typeof owner === 'string') return owner.trim()
  const name = firstString(record, ['ownerName', 'owner_name', 'createdByName', 'created_by_name'])
  const email = firstString(record, [
    'ownerEmail',
    'owner_email',
    'createdByEmail',
    'created_by_email',
  ])
  if (name && email && name !== email) return `${name} <${email}>`
  return name ?? email ?? ''
}

/* --------------------------------------------------------------- members ---- */

/**
 * One member of the signed-in org, from `GET /api/members`.
 *
 * `userId` is the user id and the `:userId` path parameter of
 * `PATCH`/`DELETE /api/members/:userId` (the server never sends a separate
 * membership id). `createdAt` is the account creation time as an ISO string
 * (`memberships` has no timestamp column, so the server joins `users`).
 */
export interface Member {
  userId: string
  email: string
  name: string
  role: Role
  createdAt: string
  totpEnabled?: boolean
}

/** Roles the add-member form may assign (`POST /api/members` rejects `owner`). */
export const MEMBER_INVITE_ROLES: readonly Role[] = ['admin', 'member']

/** Roles the per-member role picker may assign (`PATCH /api/members/:userId`). */
export const MEMBER_ROLES: readonly Role[] = ['owner', 'admin', 'member']

/** Human label for a role, as shown in the role pickers. */
export const MEMBER_ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
}

/** Body accepted by `POST /api/members` (owner/admin only). */
export interface CreateMemberInput {
  email: string
  name: string
  /** Temporary password handed to the member out of band. */
  password: string
  /** `admin` or `member` (see {@link MEMBER_INVITE_ROLES}). */
  role: Role
}

/** `GET /api/members` — every member of the org (readable by all members; mutations are owners/admins only). */
export function listMembers(): Promise<Member[]> {
  return request<unknown>('/api/members').then(normalizeMemberList)
}

/**
 * `POST /api/members` — create a user account plus an org membership.
 *
 * Returns the created member when the server echoes one; `null` means the reply
 * was empty or not a usable member shape, and the caller should reload the list.
 */
export async function createMember(input: CreateMemberInput): Promise<Member | null> {
  const data = await post<unknown>('/api/members', {
    email: input.email.trim(),
    name: input.name.trim(),
    password: input.password,
    role: input.role,
  })
  return normalizeMemberBody(data)
}

/**
 * `PATCH /api/members/:userId` — change an existing member's role.
 *
 * The server rejects demoting the last owner with a `409`; the error message is
 * surfaced verbatim by the panel. Returns the updated member, or `null` when the
 * reply carries none (callers reload).
 */
export async function updateMemberRole(userId: string, role: Role): Promise<Member | null> {
  const data = await request<unknown>(`/api/members/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ role }),
  })
  return normalizeMemberBody(data)
}

/**
 * `DELETE /api/members/:userId` — remove a member from this org.
 *
 * The server refuses removing yourself (`400`) and removing the last owner
 * (`409`); only the membership goes away, the user account survives.
 */
export function removeMember(userId: string): Promise<void> {
  return request<void>(`/api/members/${encodeURIComponent(userId)}`, { method: 'DELETE' })
}

/**
 * An admin-issued account recovery (#35). The admin never sets or learns the
 * member's password: `delivery: 'email'` means the link went only to the
 * member's address, and a copyable `recoveryUrl` comes back only when no
 * mailer is configured *and* a surviving factor (`proof`) still gates it.
 */
export interface MemberRecovery {
  delivery: 'email' | 'link'
  emailSent: boolean
  proof: 'totp' | 'password' | 'none'
  requiresNewPassword: boolean
  requiresTotpEnrollment: boolean
  expiresAt: string
  recoveryUrl?: string
}

export interface MemberRecoveryResult {
  ok: boolean
  totpEnabled: boolean
  recovery: MemberRecovery
}

/**
 * Fresh re-authentication for an action a session cookie alone must not
 * authorize (a SCIM token, the email provider). The server checks whatever
 * the account has; an SSO-only account sends no password and instead needs
 * a recent sign-in.
 */
export interface FreshReauth {
  password?: string
  totpCode?: string
}

function freshReauthBody(reauth: FreshReauth): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  if (reauth.password) body.password = reauth.password
  if (reauth.totpCode?.trim()) body.totpCode = reauth.totpCode.trim()
  return body
}

/**
 * Complete a bearer link the server returned relative.
 *
 * The hub only makes recovery and invite links absolute from its configured
 * `PUBLIC_URL`, never from the request's `Host` header — that header is
 * caller-controlled, so trusting it would let whoever triggered a reset
 * aim a genuine token at a page they control. Without a configured origin
 * the link stays relative and this app, which does know its own origin,
 * finishes it here.
 */
export function absoluteHubLink(url: string): string {
  return url.startsWith('/') ? `${window.location.origin}${url}` : url
}

/** The admin's own re-authentication, required before any member reset. */
export interface AdminReauth {
  adminPassword: string
  adminTotpCode?: string
}

function reauthBody(reauth: AdminReauth): Record<string, unknown> {
  const body: Record<string, unknown> = { adminPassword: reauth.adminPassword }
  if (reauth.adminTotpCode?.trim()) body.adminTotpCode = reauth.adminTotpCode.trim()
  return body
}

function withAbsoluteRecoveryLink(result: MemberRecoveryResult): MemberRecoveryResult {
  return result.recovery.recoveryUrl
    ? {
        ...result,
        recovery: { ...result.recovery, recoveryUrl: absoluteHubLink(result.recovery.recoveryUrl) },
      }
    : result
}

/**
 * Start a member's password recovery (owner/admin only). Their sessions are
 * revoked and the account stays on hold until they finish; `clearTotp` also
 * forces authenticator re-enrollment, which makes the link email-only.
 */
export function resetMemberPassword(
  userId: string,
  reauth: AdminReauth,
  clearTotp = false,
): Promise<MemberRecoveryResult> {
  return post<MemberRecoveryResult>(`/api/members/${encodeURIComponent(userId)}/password`, {
    ...reauthBody(reauth),
    ...(clearTotp ? { clearTotp: true } : {}),
  }).then(withAbsoluteRecoveryLink)
}

/** Start a member's two-factor recovery; the old factor stays on until they re-enroll. */
export function resetMemberTotp(
  userId: string,
  reauth: AdminReauth,
): Promise<MemberRecoveryResult> {
  return post<MemberRecoveryResult>(
    `/api/members/${encodeURIComponent(userId)}/totp/reset`,
    reauthBody(reauth),
  ).then(withAbsoluteRecoveryLink)
}

/* ------------------------------------------------- account recovery ---- */

export interface RecoveryInspection {
  email: string
  requiresNewPassword: boolean
  requiresTotpEnrollment: boolean
  proof: 'totp' | 'password' | 'none'
  expiresAt: string
}

export function inspectRecovery(token: string): Promise<RecoveryInspection> {
  return post<RecoveryInspection>('/api/auth/recovery/inspect', { token })
}

export function startRecoveryTotpSetup(
  token: string,
  currentPassword: string,
): Promise<{ secretBase32: string; otpauthUri: string }> {
  return post('/api/auth/recovery/totp-setup', { token, currentPassword })
}

export interface CompleteRecoveryInput {
  newPassword?: string
  currentPassword?: string
  proofTotpCode?: string
  enrollmentCode?: string
}

/** `session` is null for SSO-only accounts, which sign in through their provider. */
export function completeRecovery(
  token: string,
  input: CompleteRecoveryInput,
): Promise<{ ok: boolean; session: SessionUser | null; recoveryCodes: string[] | null }> {
  return post('/api/auth/recovery/complete', { token, ...input })
}

/**
 * Read the recovery token from the URL fragment (`/#recovery=…`). The
 * fragment never reaches the server, so the token can't land in a log.
 */
export function readRecoveryTokenFromUrl(): string | null {
  const hash = window.location.hash.replace(/^#/, '')
  const token = new URLSearchParams(hash).get('recovery')?.trim()
  return token ? token : null
}

export function clearRecoveryTokenFromUrl(): void {
  const url = new URL(window.location.href)
  if (!url.hash.includes('recovery=')) return
  url.hash = ''
  window.history.replaceState(null, '', url.toString())
}

/* ------------------------------------------------------------ invitations ---- */

/**
 * One email invitation, from `GET /api/members/invites`.
 *
 * The token itself is never returned: the create reply carries the invite link
 * once, and the list only shows the invite's state. `status` is derived by the
 * server (`pending` / `expired` / `used`).
 */
export interface OrgInvite {
  id: string
  orgId: string
  email: string
  name: string
  role: Role
  expiresAt: string
  createdBy: string
  createdAt: string
  status: 'pending' | 'expired' | 'used'
  usedAt: string | null
}

/** Body accepted by `POST /api/members/invites` (owner/admin only). */
export interface CreateOrgInviteInput {
  email: string
  name: string
  /** `admin` or `member` (see {@link MEMBER_INVITE_ROLES}). */
  role: Role
}

/**
 * Reply of `POST /api/members/invites`.
 *
 * `inviteUrl` is the one-time link (`/#invite=<token>`): the panel must show it
 * with a copy button immediately, because no later call returns it. When an
 * email provider is configured `emailSent` is true (the invite was emailed);
 * otherwise `emailSent`/`mailerConfigured` are false and the admin shares the
 * link out of band (see `src/mailer.ts`).
 */
export interface CreatedOrgInvite {
  invite: OrgInvite | null
  inviteUrl: string
  emailSent: boolean
  mailerConfigured: boolean
  /**
   * Whether the hub has a configured `PUBLIC_URL`. Emailed links are built
   * only from that origin, so a mailer without one still can't send this.
   */
  publicUrlConfigured: boolean
}

/** `GET /api/members/invites` — every invite of the org (owners/admins only). */
export function listOrgInvites(): Promise<OrgInvite[]> {
  return request<unknown>('/api/members/invites').then(normalizeOrgInviteList)
}

/** `POST /api/members/invites` — create a single-use, 7-day invite. */
export async function createOrgInvite(input: CreateOrgInviteInput): Promise<CreatedOrgInvite> {
  const data = await post<unknown>('/api/members/invites', {
    email: input.email.trim(),
    name: input.name.trim(),
    role: input.role,
  })
  const record = isRecord(data) ? data : {}
  return {
    invite: isRecord(record.invite) ? normalizeOrgInvite(record.invite) : null,
    inviteUrl: absoluteHubLink(firstString(record, ['inviteUrl', 'invite_url']) ?? ''),
    emailSent: record.emailSent === true,
    mailerConfigured: record.mailerConfigured === true,
    publicUrlConfigured: record.publicUrlConfigured === true,
  }
}

/** `DELETE /api/members/invites/:id` — revoke an invite (owners/admins only). */
export function revokeOrgInvite(inviteId: string): Promise<void> {
  return request<void>(`/api/members/invites/${encodeURIComponent(inviteId)}`, {
    method: 'DELETE',
  })
}

/**
 * `POST /api/auth/invites/accept` — redeem an invite link with a new password.
 *
 * Public (no session): the token in `/#invite=<token>` authorizes the call.
 * Creates the account + membership, signs the user in and returns the session.
 */
export function acceptOrgInvite(token: string, password: string): Promise<SessionUser> {
  return post<SessionUser>('/api/auth/invites/accept', { token, password })
}

/**
 * Read the invite token from the address bar, or `null` when absent.
 *
 * New links carry it in the fragment (`/#invite=…`), which the browser
 * never sends to the hub, so it can't land in a hub or proxy log (#41).
 * The query form is still read because links issued before the move
 * stay valid for their seven days, and stranding an invitee to prove a
 * point about logging would be its own kind of bug — the hub's logger
 * redacts that parameter now, and the caller clears the address bar
 * either way.
 */
export function readInviteTokenFromUrl(): string | null {
  const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  const fromFragment = fragment.get('invite')?.trim()
  if (fromFragment) return fromFragment
  const legacy = new URLSearchParams(window.location.search).get('invite')?.trim()
  return legacy ? legacy : null
}

/** Remove the invite token from the address bar so a reload does not repeat the form. */
export function clearInviteTokenFromUrl(): void {
  const url = new URL(window.location.href)
  const fragment = new URLSearchParams(url.hash.replace(/^#/, ''))
  let changed = false
  if (fragment.has('invite')) {
    fragment.delete('invite')
    const rest = fragment.toString()
    url.hash = rest ? `#${rest}` : ''
    changed = true
  }
  if (url.searchParams.has('invite')) {
    url.searchParams.delete('invite')
    changed = true
  }
  if (changed) window.history.replaceState(null, '', url.toString())
}

function normalizeOrgInviteList(data: unknown): OrgInvite[] {
  const rawList = Array.isArray(data)
    ? data
    : isRecord(data)
      ? firstArray(data, ['invites', 'items', 'results', 'entries'])
      : []
  const invites: OrgInvite[] = []
  for (const raw of rawList) {
    const invite = normalizeOrgInvite(raw)
    if (invite) invites.push(invite)
  }
  return invites
}

function normalizeOrgInvite(raw: unknown): OrgInvite | null {
  if (!isRecord(raw)) return null
  const id = firstString(raw, ['id', 'inviteId', 'invite_id'])
  if (!id) return null
  const statusRaw = (firstString(raw, ['status']) ?? 'pending').trim().toLowerCase()
  const status: OrgInvite['status'] =
    statusRaw === 'used' ? 'used' : statusRaw === 'expired' ? 'expired' : 'pending'
  return {
    id,
    orgId: firstString(raw, ['orgId', 'org_id']) ?? '',
    email: firstString(raw, ['email']) ?? '',
    name: firstString(raw, ['name']) ?? '',
    role: normalizeMemberRole(firstString(raw, ['role']) ?? ''),
    expiresAt: firstString(raw, ['expiresAt', 'expires_at']) ?? '',
    createdBy: firstString(raw, ['createdBy', 'created_by']) ?? '',
    createdAt: firstString(raw, ['createdAt', 'created_at']) ?? '',
    status,
    usedAt: firstString(raw, ['usedAt', 'used_at']) ?? null,
  }
}

/* --------------------------------------------------------- instance admins ---- */

/** One instance admin, from `GET /api/admin/admins`. */
export interface InstanceAdmin {
  userId: string
  email: string
  name: string
  createdAt: string
}

/** `GET /api/admin/admins` — every instance admin (instance admin only). */
export function listInstanceAdmins(): Promise<InstanceAdmin[]> {
  return request<unknown>('/api/admin/admins').then((data) => {
    const rawList = Array.isArray(data)
      ? data
      : isRecord(data)
        ? firstArray(data, ['admins', 'items', 'results', 'entries'])
        : []
    const admins: InstanceAdmin[] = []
    for (const raw of rawList) {
      if (!isRecord(raw)) continue
      const userId = firstString(raw, ['userId', 'user_id', 'id'])
      if (!userId) continue
      admins.push({
        userId,
        email: firstString(raw, ['email']) ?? '',
        name: firstString(raw, ['name']) ?? '',
        createdAt: firstString(raw, ['createdAt', 'created_at']) ?? '',
      })
    }
    return admins
  })
}

/**
 * `POST /api/admin/admins` — grant the instance-admin seat to an existing user
 * (by id or by email). Returns the refreshed admin list.
 */
export async function grantInstanceAdmin(input: {
  userId?: string
  email?: string
}): Promise<InstanceAdmin[]> {
  const body: Record<string, unknown> = {}
  if (input.userId) body.userId = input.userId
  if (input.email) body.email = input.email.trim()
  const data = await post<unknown>('/api/admin/admins', body)
  return isRecord(data) ? listInstanceAdminsFromReply(data) : []
}

/**
 * `DELETE /api/admin/admins/:userId` — revoke the seat. The server refuses
 * revoking the last instance admin (`409`). Returns the refreshed list.
 */
export async function revokeInstanceAdmin(userId: string): Promise<InstanceAdmin[]> {
  const data = await request<unknown>(`/api/admin/admins/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
  })
  return isRecord(data) ? listInstanceAdminsFromReply(data) : []
}

/**
 * `POST /api/admin/admins/transfer` — atomically grant the seat to another
 * user and revoke it from the caller. Returns the refreshed admin list.
 */
export async function transferInstanceAdmin(input: {
  userId?: string
  email?: string
}): Promise<InstanceAdmin[]> {
  const body: Record<string, unknown> = {}
  if (input.userId) body.userId = input.userId
  if (input.email) body.email = input.email.trim()
  const data = await post<unknown>('/api/admin/admins/transfer', body)
  return isRecord(data) ? listInstanceAdminsFromReply(data) : []
}

function listInstanceAdminsFromReply(data: Record<string, unknown>): InstanceAdmin[] {
  const rawList = firstArray(data, ['admins', 'items', 'results', 'entries'])
  const admins: InstanceAdmin[] = []
  for (const raw of rawList) {
    if (!isRecord(raw)) continue
    const userId = firstString(raw, ['userId', 'user_id', 'id'])
    if (!userId) continue
    admins.push({
      userId,
      email: firstString(raw, ['email']) ?? '',
      name: firstString(raw, ['name']) ?? '',
      createdAt: firstString(raw, ['createdAt', 'created_at']) ?? '',
    })
  }
  return admins
}

/* ------------------------------------------------------------- org OIDC ---- */

/** One group→role mapping entry (see `src/org-oidc.ts`). */
export interface GroupRoleMapping {
  group: string
  role: Role
}

/**
 * An org's OIDC defaults, from `GET /api/org/oidc`.
 *
 * `issuer` is the org's preferred IdP issuer (a guard, not a second IdP);
 * `defaultRole` is the role SSO-provisioned members get when no group mapping
 * matches; `groupRoleMapping` maps IdP `groups` claim values to org roles at
 * provisioning time. `null` means "fall back to the deployment settings".
 */
export interface OrgOidcSettings {
  orgId: string
  issuer: string | null
  defaultRole: Role | null
  groupRoleMapping: GroupRoleMapping[]
  updatedAt: string | null
}

/** Partial per-org OIDC update for `PUT /api/org/oidc`. */
export interface OrgOidcSettingsPatch {
  issuer?: string | null
  defaultRole?: Role | null
  groupRoleMapping?: GroupRoleMapping[] | null
}

/** `GET /api/org/oidc` — the org's OIDC defaults (owners/admins only). */
export async function getOrgOidcSettings(): Promise<OrgOidcSettings> {
  const data = await request<unknown>('/api/org/oidc')
  const record = isRecord(data) && isRecord(data.settings) ? data.settings : {}
  return normalizeOrgOidcSettings(record)
}

/** `PUT /api/org/oidc` — save the org's OIDC defaults (owners/admins only). */
export async function updateOrgOidcSettings(
  patch: OrgOidcSettingsPatch,
): Promise<OrgOidcSettings> {
  const data = await request<unknown>('/api/org/oidc', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
  const record = isRecord(data) && isRecord(data.settings) ? data.settings : {}
  return normalizeOrgOidcSettings(record)
}

function normalizeOrgOidcSettings(record: Record<string, unknown>): OrgOidcSettings {
  const rawMapping = Array.isArray(record.groupRoleMapping) ? record.groupRoleMapping : []
  const groupRoleMapping: GroupRoleMapping[] = []
  for (const entry of rawMapping) {
    if (!isRecord(entry)) continue
    const group = firstString(entry, ['group'])
    const role = normalizeMemberRole(firstString(entry, ['role']) ?? '')
    if (group) groupRoleMapping.push({ group, role })
  }
  const defaultRoleRaw = firstString(record, ['defaultRole', 'default_role'])
  return {
    orgId: firstString(record, ['orgId', 'org_id']) ?? '',
    issuer: firstString(record, ['issuer']) ?? null,
    defaultRole: defaultRoleRaw ? normalizeMemberRole(defaultRoleRaw) : null,
    groupRoleMapping,
    updatedAt: firstString(record, ['updatedAt', 'updated_at']) ?? null,
  }
}

/** An org's device-registration policy, from `GET /api/org/device-registration`. */
export interface DeviceRegistrationSettings {
  orgId: string
  /** Roles allowed to add devices (create + pairing-code mint). Always includes `owner`. */
  roles: Role[]
  /** Last write time (ISO-8601), or null when the org never saved one. */
  updatedAt: string | null
}

/** GET /api/org/device-registration (org owners/admins only). */
export async function getDeviceRegistrationSettings(): Promise<DeviceRegistrationSettings> {
  const payload = await request('/api/org/device-registration')
  const record = isRecord(payload) ? payload : {}
  return normalizeDeviceRegistrationSettings(record.settings)
}

/** PUT /api/org/device-registration with the full role list (owners/admins only). */
export async function updateDeviceRegistrationSettings(
  roles: Role[],
): Promise<DeviceRegistrationSettings> {
  const payload = await request('/api/org/device-registration', {
    method: 'PUT',
    body: JSON.stringify({ roles }),
  })
  const record = isRecord(payload) ? payload : {}
  return normalizeDeviceRegistrationSettings(record.settings)
}

function normalizeDeviceRegistrationSettings(value: unknown): DeviceRegistrationSettings {
  const record = isRecord(value) ? value : {}
  const raw = Array.isArray(record.roles) ? record.roles : []
  const roles = (['owner', 'admin', 'member'] as Role[]).filter((role) => raw.includes(role))
  if (roles.length === 0) roles.push('owner', 'admin', 'member')
  if (!roles.includes('owner')) roles.unshift('owner')
  return {
    orgId: firstString(record, ['orgId', 'org_id']) ?? '',
    roles,
    updatedAt: firstString(record, ['updatedAt', 'updated_at']) ?? null,
  }
}

/** Normalize the documented `{ members: [...] }` envelope (plus common aliases). */
function normalizeMemberList(data: unknown): Member[] {
  const rawList = Array.isArray(data)
    ? data
    : isRecord(data)
      ? firstArray(data, ['members', 'items', 'results', 'entries'])
      : []
  const members: Member[] = []
  for (const raw of rawList) {
    const member = normalizeMember(raw)
    if (member) members.push(member)
  }
  return members
}

/** Normalize a POST/PATCH reply: the bare member, or a `{ member }` envelope. */
function normalizeMemberBody(data: unknown): Member | null {
  if (!isRecord(data)) return null
  const inner = isRecord(data.member)
    ? data.member
    : isRecord(data.user)
      ? data.user
      : isRecord(data.item)
        ? data.item
        : data
  // A bare `{ ok: true }` ack is not a member; let the caller reload.
  if (!isRecord(inner)) return null
  return normalizeMember(inner)
}

/** One member row, tolerating the legacy `id`/`user_id` field spellings. */
function normalizeMember(raw: unknown): Member | null {
  if (!isRecord(raw)) return null
  const userId =
    firstString(raw, ['userId', 'user_id', 'id']) ??
    (isRecord(raw.user) ? firstString(raw.user, ['id', 'userId', 'user_id']) : undefined)
  if (!userId) return null
  return {
    userId,
    email: firstString(raw, ['email']) ?? '',
    name: firstString(raw, ['name', 'displayName', 'display_name']) ?? '',
    role: normalizeMemberRole(firstString(raw, ['role']) ?? ''),
    createdAt:
      firstString(raw, ['createdAt', 'created_at', 'joinedAt', 'joined_at']) ?? '',
    ...(typeof raw.totpEnabled === 'boolean' ? { totpEnabled: raw.totpEnabled } : {}),
  }
}

/** Normalize a role spelling; anything unexpected falls back to `member`. */
function normalizeMemberRole(value: string): Role {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'owner' || normalized === 'admin') return normalized
  return 'member'
}

/* -------------------------------------------------- instance settings ---- */

/**
 * Same-origin path of the deployment-wide settings API (`GET`/`PUT`).
 *
 * Only the **instance admin** (the first account that registered on this
 * deployment, not an org role) may use it: everyone else gets a `403`, which
 * the Settings panel uses to hide its Instance tab.
 */
export const ADMIN_SETTINGS_PATH = '/api/admin/settings'

/** Default scopes requested from the identity provider (mirrors the server). */
export const DEFAULT_OIDC_SCOPES = 'openid email profile'

/** Upper bound the server accepts for `auditRetentionDays` (10 years). */
export const MAX_AUDIT_RETENTION_DAYS = 3650

/** OIDC single sign-on settings as returned by `GET /api/admin/settings`. */
export interface OidcSettings {
  issuer: string
  clientId: string
  /**
   * True when an effective client secret exists — sealed in the database or
   * supplied by `OIDC_CLIENT_SECRET`. The secret itself is never returned.
   */
  clientSecretSet: boolean
  redirectUri: string
  scopes: string
  /** Org slug an unknown SSO email joins; `null` = provision a personal org. */
  defaultOrgSlug: string | null
  /** Provision a user/org for an unknown verified email instead of rejecting it. */
  autoProvision: boolean
  /** Role granted to an SSO user who joins an existing org. */
  role: Role
}

/** Deployment-wide settings for this server (`GET/PUT /api/admin/settings`). */
export interface InstanceSettings {
  oidc: OidcSettings
  /**
   * Server-derived: true when an issuer *and* a client id are set, i.e. the
   * login page offers "Sign in with SSO".
   */
  ssoEnabled: boolean
  /** Effective email provider (saved UI config, env, or none). */
  email: EmailSettings
  /** Days of audit history to keep; `0` keeps everything. */
  auditRetentionDays: number
  /** Container image used by one-click OpenChamber provisioning. */
  openchamberImage: string
  /** Container image used by one-click Open Terminal provisioning. */
  openTerminalImage: string
  /** ISO timestamp of the last successful settings write; empty when unknown. */
  updatedAt: string
}

/** How the email provider secures the SMTP connection (mirrors the server). */
export type EmailTlsMode = 'none' | 'starttls' | 'implicit'

/** Preset ids for the email provider (mirrors the server). */
export type EmailPresetId = 'custom' | 'gmail' | 'outlook' | 'sendgrid' | 'mailgun'

/** Where the effective email provider came from. */
export type EmailConfigSource = 'settings' | 'env' | 'none'

/** One preset the Email section offers: the host/port/TLS it fills in. */
export interface EmailPreset {
  id: EmailPresetId
  label: string
  host: string
  port: number
  tls: EmailTlsMode
  /** What the admin needs to know to get credentials for this service. */
  hint: string
}

/** Presets that fill in the SMTP host/port/TLS for common services. */
export const EMAIL_PRESETS: readonly EmailPreset[] = [
  {
    id: 'custom',
    label: 'Custom SMTP',
    host: '',
    port: 587,
    tls: 'starttls',
    hint: 'Any SMTP server: enter its host, port, credentials and TLS mode.',
  },
  {
    id: 'gmail',
    label: 'Gmail',
    host: 'smtp.gmail.com',
    port: 587,
    tls: 'starttls',
    hint: 'Use an App Password (Google account → Security → 2-Step Verification → App passwords), not your account password.',
  },
  {
    id: 'outlook',
    label: 'Outlook / Microsoft 365',
    host: 'smtp.office365.com',
    port: 587,
    tls: 'starttls',
    hint: 'Your Microsoft 365 mailbox credentials; an app password may be required.',
  },
  {
    id: 'sendgrid',
    label: 'SendGrid (SMTP)',
    host: 'smtp.sendgrid.net',
    port: 587,
    tls: 'starttls',
    hint: 'The username is literally “apikey” and the password is a SendGrid API key.',
  },
  {
    id: 'mailgun',
    label: 'Mailgun (SMTP)',
    host: 'smtp.mailgun.org',
    port: 587,
    tls: 'starttls',
    hint: 'Use the SMTP credentials from your Mailgun domain settings.',
  },
]

/** TLS modes the Email section offers, with a plain-language explanation. */
export const EMAIL_TLS_MODES: readonly { id: EmailTlsMode; label: string; hint: string }[] = [
  {
    id: 'starttls',
    label: 'STARTTLS',
    hint: 'Upgrades to TLS when the server offers it (port 587).',
  },
  {
    id: 'implicit',
    label: 'Implicit TLS',
    hint: 'TLS from the first byte (port 465).',
  },
  {
    id: 'none',
    label: 'No TLS',
    hint: 'Plain SMTP. Only for a loopback or capture server.',
  },
]

/** Email provider settings as returned by `GET /api/admin/settings`. */
export interface EmailSettings {
  /** Preset the effective host/port/TLS match, or `custom`. */
  preset: EmailPresetId
  host: string
  port: number
  username: string
  /** True when a password is effective (stored sealed or from `SMTP_URL`). */
  passwordSet: boolean
  tls: EmailTlsMode
  from: string
  /** Where the effective provider came from. */
  source: EmailConfigSource
  /** True when a provider is configured and invites are actually emailed. */
  configured: boolean
}

/**
 * Partial email-provider update for `PUT /api/admin/settings`.
 *
 * Omitted fields are unchanged. `password` is **write-only**: a non-empty
 * value replaces the stored password, while omitting it keeps the existing
 * one — the form simply leaves it out when its "Leave blank to keep" input
 * is empty. `null` on a field clears that stored field.
 */
export interface EmailSettingsPatch {
  preset?: EmailPresetId | null
  host?: string | null
  port?: number | null
  username?: string | null
  password?: string | null
  tls?: EmailTlsMode | null
  from?: string | null
}

/**
 * Partial OIDC update for `PUT /api/admin/settings`.
 *
 * Omitted fields are unchanged. An empty string (or `null`) on a text field
 * removes the saved override so the environment/default applies again.
 * `clientSecret` is **write-only**: a non-empty value replaces the stored
 * secret, while omitting the field keeps the existing one — the form simply
 * leaves it out when its "Leave blank to keep" input is empty.
 */
export interface OidcSettingsPatch {
  issuer?: string | null
  clientId?: string | null
  clientSecret?: string | null
  redirectUri?: string | null
  scopes?: string | null
  defaultOrgSlug?: string | null
  autoProvision?: boolean | null
  role?: Role | null
}

/** Partial instance-settings update accepted by `PUT /api/admin/settings`. */
export interface InstanceSettingsPatch {
  oidc?: OidcSettingsPatch
  /**
   * Partial email-provider update, or `null` to clear the whole stored
   * provider (the env fallback applies again).
   */
  email?: EmailSettingsPatch | null
  auditRetentionDays?: number | null
  openchamberImage?: string | null
  openTerminalImage?: string | null
}

/**
 * True when the login page offers SSO: an issuer *and* a client id are set.
 *
 * This is the same derivation the server uses for `GET /api/auth/oidc/status`
 * (see `resolveOidcConfig` / `loadOidcConfig`), which is what actually decides
 * whether "Sign in with SSO" appears.
 */
export function isSsoEnabled(settings: InstanceSettings): boolean {
  return settings.ssoEnabled
}

/**
 * `GET /api/admin/settings` — instance-admin only.
 *
 * Resolves with the effective, merged settings (database values over the
 * `OIDC_*` / `AUDIT_RETENTION_DAYS` environment, then defaults). A signed-in
 * non-admin receives `ApiError` with status 403 — treat that as "no Instance
 * tab", not as a failure.
 */
export function getInstanceSettings(): Promise<InstanceSettings> {
  return request<unknown>(ADMIN_SETTINGS_PATH).then(normalizeInstanceSettings)
}

/**
 * `PUT /api/admin/settings` — partial update, resolved with the merged settings.
 *
 * Only the supplied fields change, so the panel sends a diff of the form.
 * A supplied `oidc.clientSecret` (or `email.password`) without a valid
 * `INSTANCE_SECRET_KEY` on the server fails with `503` and nothing is
 * written; the message is actionable and surfaced verbatim by the panel.
 */
export function updateInstanceSettings(
  patch: InstanceSettingsPatch,
  reauth: FreshReauth = {},
): Promise<InstanceSettings> {
  return request<unknown>(ADMIN_SETTINGS_PATH, {
    method: 'PUT',
    // Re-authentication rides beside the patch; the server requires it
    // only when the patch touches the email provider, and never saves it.
    body: JSON.stringify({ ...patch, ...freshReauthBody(reauth) }),
  }).then(normalizeInstanceSettings)
}

/**
 * Same-origin path of the send-a-test-email endpoint
 * (`POST /api/admin/settings/email/test`).
 *
 * Only the **instance admin** may use it: anonymous is `401`, any other
 * signed-in account `403` — the same seat that owns `GET /api/admin/settings`.
 */
/** Same-origin path of the hub backup download (`POST /api/admin/backup`). */
export const ADMIN_BACKUP_PATH = '/api/admin/backup'
/** Same-origin path of the hub restore upload (`POST /api/admin/backup/restore`). */
export const ADMIN_RESTORE_PATH = '/api/admin/backup/restore'

/**
 * Fresh re-authentication for backup download/restore (#68). Password
 * accounts send their current password (and a two-factor code when
 * enabled); SSO-only accounts send neither and the hub instead
 * requires a session from the last ten minutes.
 */
export interface BackupReauth {
  password?: string
  totpCode?: string
}

function backupReauthBody(reauth: BackupReauth): Record<string, string> {
  const body: Record<string, string> = {}
  if (reauth.password) body.password = reauth.password
  if (reauth.totpCode?.trim()) body.totpCode = reauth.totpCode.trim()
  return body
}

/**
 * `POST /api/admin/backup` — instance-admin only, with fresh
 * re-authentication. Resolves with the backup archive as a Blob so the
 * caller can save it as a file. The archive holds every durable
 * application table; sealed secrets stay sealed and transient
 * credential tables are absent (see docs/backup-restore.md).
 */
export async function downloadBackup(reauth: BackupReauth = {}): Promise<Blob> {
  let response: Response
  try {
    response = await doFetch(ADMIN_BACKUP_PATH, {
      method: 'POST',
      body: JSON.stringify(backupReauthBody(reauth)),
    })
  } catch {
    throw new ApiError(0, 'network error — is the server running on :8787?')
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    let message = `request failed (${response.status})`
    try {
      const data: unknown = JSON.parse(text)
      if (isRecord(data) && typeof data.error === 'string' && data.error) message = data.error
    } catch { /* keep fallback */ }
    throw new ApiError(response.status, message)
  }
  return response.blob()
}

/**
 * `POST /api/admin/backup/restore` — instance-admin only, with fresh
 * re-authentication. Sends the parsed archive with the typed `RESTORE`
 * confirmation. On success every session
 * (including the caller's) is invalidated, so the UI must send the user back
 * to sign in.
 */
export async function restoreBackup(archive: unknown, reauth: BackupReauth = {}): Promise<{ restored: { tables: number; rows: number } }> {
  const data = await request<unknown>(ADMIN_RESTORE_PATH, {
    method: 'POST',
    body: JSON.stringify({ confirmation: 'RESTORE', archive, ...backupReauthBody(reauth) }),
  })
  const record = isRecord(data) ? data : {}
  const restored = isRecord(record.restored) ? record.restored : {}
  return {
    restored: {
      tables: typeof restored.tables === 'number' ? restored.tables : 0,
      rows: typeof restored.rows === 'number' ? restored.rows : 0,
    },
  }
}

export const ADMIN_EMAIL_TEST_PATH = '/api/admin/settings/email/test'

/** Reply of `POST /api/admin/settings/email/test` on success. */
export interface TestEmailResult {
  ok: boolean
  /** Where the provider that sent it came from (`settings` or `env`). */
  source: EmailConfigSource
}

/**
 * `POST /api/admin/settings/email/test` — send a test email to `to` through
 * the effective provider.
 *
 * Resolves `{ ok: true, source }` on success. A `409` means no provider is
 * configured yet (save one first); a `502` carries the plain send failure
 * (host/port and the server's reply).
 */
export async function sendTestEmail(to: string): Promise<TestEmailResult> {
  const data = await request<unknown>(ADMIN_EMAIL_TEST_PATH, {
    method: 'POST',
    body: JSON.stringify({ to }),
  })
  const record = isRecord(data) ? data : {}
  return {
    ok: record.ok === true,
    source: normalizeEmailSource(firstString(record, ['source'])),
  }
}

/**
 * Normalize the documented `{ settings: InstanceSettingsView }` envelope.
 *
 * Defensive about shapes: a missing/extra object or field falls back to the
 * server's defaults instead of breaking the form (the API never sends the
 * client secret, so nothing secret can be read here).
 */
function normalizeInstanceSettings(data: unknown): InstanceSettings {
  const unwrapped = unwrapItem<unknown>(data, 'settings')
  const record = isRecord(unwrapped) ? unwrapped : {}
  const oidc = isRecord(record.oidc) ? record.oidc : {}
  const issuer = firstString(oidc, ['issuer']) ?? ''
  const clientId = firstString(oidc, ['clientId', 'client_id']) ?? ''

  return {
    oidc: {
      issuer,
      clientId,
      clientSecretSet: oidc.clientSecretSet === true,
      redirectUri: firstString(oidc, ['redirectUri', 'redirect_uri']) ?? '',
      scopes: firstString(oidc, ['scopes']) ?? DEFAULT_OIDC_SCOPES,
      defaultOrgSlug: firstString(oidc, ['defaultOrgSlug', 'default_org_slug']) ?? null,
      // The server defaults auto-provisioning to on; only a literal false turns it off.
      autoProvision: oidc.autoProvision !== false,
      role: normalizeMemberRole(firstString(oidc, ['role']) ?? 'member'),
    },
    // Trust the server's derived flag; fall back to the same derivation when an
    // older server omits it (issuer + client id = SSO on the login page).
    ssoEnabled:
      typeof record.ssoEnabled === 'boolean'
        ? record.ssoEnabled
        : issuer.trim().length > 0 && clientId.trim().length > 0,
    email: normalizeEmailSettings(record.email),
    auditRetentionDays: nonNegativeInteger(record.auditRetentionDays, 0),
    openchamberImage:
      firstString(record, ['openchamberImage', 'openchamber_image']) ?? '',
    openTerminalImage:
      firstString(record, ['openTerminalImage', 'open_terminal_image']) ?? '',
    updatedAt: firstString(record, ['updatedAt', 'updated_at']) ?? '',
  }
}

/**
 * Normalize the `email` object of the settings view.
 *
 * Defensive about shapes: a missing/extra object or field falls back to
 * "no provider" instead of breaking the form (the API never sends the
 * password, so nothing secret can be read here).
 */
function normalizeEmailSettings(value: unknown): EmailSettings {
  const email = isRecord(value) ? value : {}
  const port =
    typeof email.port === 'number' && Number.isInteger(email.port) && email.port >= 1 && email.port <= 65535
      ? email.port
      : 587
  return {
    preset: normalizeEmailPreset(firstString(email, ['preset'])),
    host: firstString(email, ['host']) ?? '',
    port,
    username: firstString(email, ['username']) ?? '',
    passwordSet: email.passwordSet === true,
    tls: normalizeEmailTls(firstString(email, ['tls'])),
    from: firstString(email, ['from']) ?? '',
    source: normalizeEmailSource(firstString(email, ['source'])),
    configured: email.configured === true,
  }
}

/** A known email preset id, or `custom` for anything else (older servers send none). */
function normalizeEmailPreset(value: string | null | undefined): EmailPresetId {
  return value === 'gmail' ||
    value === 'outlook' ||
    value === 'sendgrid' ||
    value === 'mailgun'
    ? value
    : 'custom'
}

/** A known email TLS mode, or `starttls` for anything else. */
function normalizeEmailTls(value: string | null | undefined): EmailTlsMode {
  return value === 'none' || value === 'implicit' ? value : 'starttls'
}

/** A known email config source, or `none` for anything else. */
function normalizeEmailSource(value: string | null | undefined): EmailConfigSource {
  return value === 'settings' || value === 'env' ? value : 'none'
}

/** A non-negative integer, or `fallback` for anything else. */
function nonNegativeInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback
}

/* ---------------------------------------------------- admin system info ---- */

/**
 * Same-origin path of the instance-admin runtime information
 * (`GET /api/admin/system`).
 *
 * Only the **instance admin** may read it: anonymous is `401`, any other
 * signed-in account `403` — the same seat that owns `GET /api/admin/settings`.
 */
export const ADMIN_SYSTEM_PATH = '/api/admin/system'

/**
 * Same-origin path that pulls the effective OpenChamber image on the server
 * host (`POST /api/admin/system/pull`, instance admin only).
 */
export const ADMIN_SYSTEM_PULL_PATH = '/api/admin/system/pull'

/** Where the effective OpenChamber image reference comes from. */
export type OpenChamberImageSource = 'settings' | 'env' | 'default'

/** Database driver backing this deployment (one of the two Postgres dialects). */
export type SystemDatabase = 'postgres' | 'pglite'

/** Component an upgrade check can report on. */
export type UpgradeComponentId = 'morehelm' | 'openchamber' | 'opencode' | 'open-terminal'

/** One component's installed vs latest version, as the runtime panel shows it. */
export interface UpgradeComponentStatus {
  component: UpgradeComponentId
  label: string
  installed: string | null
  latest: string | null
  upToDate: boolean | null
  releaseUrl: string | null
  error?: string
  note?: string
}

/** Result of one upgrade check (checks only — nothing is installed). */
export interface UpgradeCheckResult {
  /** When the check ran, or `null` when none has run yet. */
  checkedAt: string | null
  components: UpgradeComponentStatus[]
}

/**
 * Effective runtime facts about this server (`GET /api/admin/system`).
 *
 * The payload is flat JSON (no `{ system }` wrapper) and holds no secrets: only
 * the effective image reference (never credentials), booleans for host tool
 * availability and the app/Node/database versions.
 */
export interface AdminSystemInfo {
  /** MoreHelm version from `package.json`, e.g. `0.1.4`. */
  version: string
  /** Running Node.js version, e.g. `v24.4.0`. */
  nodeVersion: string
  /** Image one-click OpenChamber provisioning would use right now. */
  openChamberImage: string
  /** Where {@link AdminSystemInfo.openChamberImage} came from. */
  openChamberImageSource: OpenChamberImageSource
  /** Whether the `docker` CLI/daemon is usable on this server host. */
  dockerAvailable: boolean
  /** Whether the `tailscale` CLI is available on this server host. */
  tailscaleAvailable: boolean
  /** `postgres` for a `postgres://` DATABASE_URL, `pglite` for the embedded one. */
  database: SystemDatabase
  /** Last completed upgrade check, or `null` when none has run yet. */
  upgradeCheck: UpgradeCheckResult | null
  /**
   * D-9b plain-HTTP warning for this deployment, or `null` when the hub is
   * not exposed over plain HTTP (TLS on, behind a trusted proxy, or bound
   * to loopback/a tailnet address only).
   */
  plainHttpWarning: string | null
  /** Whether this hub runs in a container (`control plane only`) or natively. */
  deploymentMode?: 'container' | 'native'
  /** Plain explanation when running as a containerised control plane. */
  containerNotice?: string | null
}

/** Result of `POST /api/admin/system/pull`: the image that was pulled. */
export interface SystemImagePullResult {
  ok: boolean
  /** Image reference the server pulled (the resolved effective image by default). */
  image: string
}

/**
 * `GET /api/admin/system` — effective runtime information, instance admin only.
 *
 * A signed-in non-admin receives `ApiError` with status 403 (the Settings panel
 * already hides the Instance tab for them); a server without the route answers
 * `404`, which the panel treats as "runtime info unavailable" and renders
 * softly instead of breaking the settings form.
 */
export function getAdminSystemInfo(): Promise<AdminSystemInfo> {
  return request<unknown>(ADMIN_SYSTEM_PATH).then(normalizeAdminSystemInfo)
}

/**
 * `POST /api/admin/system/pull` — pull the OpenChamber image on the server host.
 *
 * `image` defaults, on the server, to the same effective image shown by
 * `GET /api/admin/system`; the panel passes it explicitly so the admin pulls
 * exactly what the confirmation names. The call only downloads the image: it
 * never starts, stops or recreates a workspace container. Failures are
 * `ApiError`s: `400` invalid image, `503` docker unavailable, `502` pull failed.
 */
export function pullOpenChamberImage(image?: string): Promise<SystemImagePullResult> {
  const requested = image?.trim() ?? ''
  return request<unknown>(ADMIN_SYSTEM_PULL_PATH, {
    method: 'POST',
    body: JSON.stringify(requested.length > 0 ? { image: requested } : {}),
  }).then(normalizeSystemImagePull)
}

/**
 * Normalize the flat `AdminSystemInfo` reply (also tolerating a `{ system }`
 * envelope and snake_case keys, so an older/newer server cannot crash the tab).
 */
function normalizeAdminSystemInfo(data: unknown): AdminSystemInfo {
  const unwrapped = unwrapItem<unknown>(data, 'system')
  const record = isRecord(unwrapped) ? unwrapped : {}
  const dockerAvailable = record.dockerAvailable ?? record.docker_available
  const tailscaleAvailable = record.tailscaleAvailable ?? record.tailscale_available

  return {
    version: firstString(record, ['version', 'appVersion', 'app_version']) ?? '',
    nodeVersion: firstString(record, ['nodeVersion', 'node_version']) ?? '',
    openChamberImage:
      firstString(record, ['openChamberImage', 'openchamberImage', 'openchamber_image']) ?? '',
    openChamberImageSource: normalizeImageSource(
      record.openChamberImageSource ?? record.openchamberImageSource ?? record.imageSource,
    ),
    dockerAvailable: dockerAvailable === true,
    tailscaleAvailable: tailscaleAvailable === true,
    database: normalizeSystemDatabase(record.database),
    upgradeCheck: normalizeUpgradeCheck(record.upgradeCheck),
    plainHttpWarning:
      firstString(record, ['plainHttpWarning', 'plain_http_warning']) ?? null,
  }
}

/** Normalize an upgrade-check result; `null` when the server sent none. */
function normalizeUpgradeCheck(data: unknown): UpgradeCheckResult | null {
  if (!isRecord(data)) return null
  const rawComponents = Array.isArray(data.components) ? data.components : []
  const components: UpgradeComponentStatus[] = []
  for (const entry of rawComponents) {
    if (!isRecord(entry)) continue
    const component = firstString(entry, ['component'])
    if (
      component !== 'morehelm' &&
      component !== 'openchamber' &&
      component !== 'opencode' &&
      component !== 'open-terminal'
    ) {
      continue
    }
    components.push({
      component,
      label: firstString(entry, ['label']) ?? component,
      installed: firstString(entry, ['installed']) ?? null,
      latest: firstString(entry, ['latest']) ?? null,
      upToDate: typeof entry.upToDate === 'boolean' ? entry.upToDate : null,
      releaseUrl: firstString(entry, ['releaseUrl', 'release_url']) ?? null,
      error: firstString(entry, ['error']) ?? undefined,
      note: firstString(entry, ['note']) ?? undefined,
    })
  }
  return {
    checkedAt: firstString(data, ['checkedAt', 'checked_at']) ?? null,
    components,
  }
}

/** Path of the upgrade-check endpoints (`GET` last result, `POST` run one). */
export const ADMIN_SYSTEM_UPGRADE_CHECK_PATH = '/api/admin/system/upgrade-check'

/**
 * `POST /api/admin/system/upgrade-check` — run a fresh upgrade check.
 * Checks only: no image is pulled and nothing is installed or restarted.
 */
export function checkForUpgrades(): Promise<UpgradeCheckResult> {
  return request<unknown>(ADMIN_SYSTEM_UPGRADE_CHECK_PATH, { method: 'POST' }).then((data) => {
    const normalized = normalizeUpgradeCheck(data)
    return normalized ?? { checkedAt: null, components: [] }
  })
}

/** Path of the hub-restart endpoint (`POST /api/admin/system/restart`). */
export const ADMIN_SYSTEM_RESTART_PATH = '/api/admin/system/restart'

/**
 * `POST /api/admin/system/restart` — ask the hub to restart (instance admin
 * only). The hub answers `{ ok: true }` and then shuts down gracefully; its
 * supervisor (launchd/Docker) relaunches it on the current code. A
 * deployment without a wired restart handler answers `503`, surfaced as an
 * `ApiError`.
 */
export function restartHub(): Promise<{ ok: boolean }> {
  return request<unknown>(ADMIN_SYSTEM_RESTART_PATH, { method: 'POST' }).then((data) => ({
    ok: isRecord(data) && data.ok === true,
  }))
}

/**
 * `GET /api/health` — true when the hub answers. The restart flow polls it
 * to notice the hub going down and coming back before reloading the page.
 * A raw fetch (not {@link request}) so a down hub is a `false`, never a
 * throw, and no CSRF/session handling gets in the way.
 */
export async function hubIsHealthy(): Promise<boolean> {
  try {
    const response = await fetch('/api/health', { cache: 'no-store' })
    return response.ok
  } catch {
    return false
  }
}

/** Normalize the `{ ok, image }` pull reply; a missing image falls back to ''. */
function normalizeSystemImagePull(data: unknown): SystemImagePullResult {
  const record = isRecord(data) ? data : {}
  return {
    ok: record.ok !== false,
    image: firstString(record, ['image', 'openChamberImage', 'openchamberImage']) ?? '',
  }
}

/* ------------------------------------------ admin system update ---- */

/**
 * Same-origin path that pulls a new OpenChamber image and **recreates** every
 * managed workspace on it (`POST /api/admin/system/update`, instance admin
 * only).
 *
 * Unlike {@link ADMIN_SYSTEM_PULL_PATH} this restarts managed containers, so a
 * member using one sees a short downtime while it is recreated; the response
 * reports which workspaces were updated and which failed.
 */
export const ADMIN_SYSTEM_UPDATE_PATH = '/api/admin/system/update'

/** One managed workspace named in an update reply. Never carries a secret. */
export interface SystemUpdateWorkspace {
  /** Workspace row id, when the server sends one. */
  id: string
  /** Human workspace name, or the id when no name was sent. */
  name: string
}

/** A managed workspace that could not be recreated on the new image. */
export interface SystemUpdateFailure extends SystemUpdateWorkspace {
  /** Server-provided reason (short, actionable, never a credential). */
  error: string
}

/**
 * Result of `POST /api/admin/system/update`: the image the host now runs plus
 * the two per-workspace outcome lists.
 */
export interface SystemUpdateResult {
  ok: boolean
  /** Image reference pulled and used for the recreated workspaces. */
  image: string
  /** Managed workspaces successfully recreated on the new image. */
  updated: SystemUpdateWorkspace[]
  /** Managed workspaces that could not be recreated (they keep their old one). */
  failed: SystemUpdateFailure[]
}

/**
 * `POST /api/admin/system/update` — pull the OpenChamber image and recreate
 * every managed workspace on it.
 *
 * This is the **destructive** sibling of {@link pullOpenChamberImage}: each
 * managed container is stopped and recreated (data volumes are kept), so its
 * members see a brief downtime. `image` defaults, on the server, to the same
 * effective image `GET /api/admin/system` reports; the panel passes it
 * explicitly so the admin updates exactly what the confirmation names.
 *
 * A partial failure is still a `2xx` and lands in {@link
 * SystemUpdateResult.failed}; only a failed pull / missing docker is an
 * `ApiError` (`400` invalid image, `502` pull failed, `503` docker unavailable).
 */
export function updateOpenChamberImage(image?: string): Promise<SystemUpdateResult> {
  const requested = image?.trim() ?? ''
  return request<unknown>(ADMIN_SYSTEM_UPDATE_PATH, {
    method: 'POST',
    body: JSON.stringify(requested.length > 0 ? { image: requested } : {}),
  }).then(normalizeSystemUpdate)
}

/**
 * Normalize the update reply, tolerating a `{ update }` envelope, snake_case
 * keys and plain-string list items so an older/newer server cannot crash the
 * runtime panel. Only `id`, `name` and `error` are read out of each item:
 * anything else a row happens to carry (a sealed credential, a session token)
 * is deliberately never copied into UI state.
 */
function normalizeSystemUpdate(data: unknown): SystemUpdateResult {
  const unwrapped = unwrapItem<unknown>(data, 'update')
  const record = isRecord(unwrapped) ? unwrapped : {}
  const updatedRaw = Array.isArray(record.updated)
    ? record.updated
    : Array.isArray(record.recreated)
      ? record.recreated
      : []
  const failedRaw = Array.isArray(record.failed)
    ? record.failed
    : Array.isArray(record.errors)
      ? record.errors
      : []

  const updated: SystemUpdateWorkspace[] = []
  for (const item of updatedRaw) {
    const workspace = normalizeSystemUpdateWorkspace(item)
    if (workspace) updated.push(workspace)
  }

  const failed: SystemUpdateFailure[] = []
  for (const item of failedRaw) {
    const workspace = normalizeSystemUpdateWorkspace(item)
    if (!workspace) continue
    const reason = isRecord(item)
      ? firstString(item, ['error', 'reason', 'message', 'detail'])
      : undefined
    failed.push({ ...workspace, error: (reason ?? '').trim() || 'recreate failed' })
  }

  return {
    ok: record.ok !== false,
    image: firstString(record, ['image', 'openChamberImage', 'openchamberImage']) ?? '',
    updated,
    failed,
  }
}

/** One `updated`/`failed` entry, or `null` for an unusable value (no secrets). */
function normalizeSystemUpdateWorkspace(value: unknown): SystemUpdateWorkspace | null {
  if (typeof value === 'string') {
    const name = value.trim()
    return name.length > 0 ? { id: '', name } : null
  }
  if (!isRecord(value)) return null
  const id = firstString(value, ['id', 'workspaceId', 'workspace_id']) ?? ''
  const name = firstString(value, ['name', 'workspaceName', 'workspace_name']) ?? ''
  if (id.length === 0 && name.length === 0) return null
  return { id, name: name || id }
}

/** One of the three known image sources; an unknown/missing value is `default`. */
function normalizeImageSource(value: unknown): OpenChamberImageSource {
  return value === 'settings' || value === 'env' || value === 'default' ? value : 'default'
}

/** `postgres` or `pglite`; anything unexpected falls back to the embedded one. */
function normalizeSystemDatabase(value: unknown): SystemDatabase {
  return typeof value === 'string' && value.toLowerCase() === 'postgres' ? 'postgres' : 'pglite'
}

/* ------------------------------------------- activity + notifications ---- */

/** `GET /api/activity` — Mission Control: live runs + the last 24 h of finished runs. */
export function getActivity(): Promise<ActivityFeed> {
  return request<ActivityFeed>('/api/activity')
}

/** `GET /api/notifications` — the newest notifications plus the unread total. */
export function listNotifications(limit?: number): Promise<NotificationList> {
  const query = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : ''
  return request<NotificationList>(`/api/notifications${query}`)
}

/** `POST /api/notifications/:id/read` — mark one notification read. */
export function markNotificationRead(id: string): Promise<{ ok: boolean; id: string }> {
  return post<{ ok: boolean; id: string }>(`/api/notifications/${encodeURIComponent(id)}/read`)
}

/** `POST /api/notifications/read-all` — mark every notification read. */
export function markAllNotificationsRead(): Promise<{ ok: boolean; updated: number }> {
  return post<{ ok: boolean; updated: number }>('/api/notifications/read-all')
}

/**
 * `POST /api/notifications/:id/act` — answer an approval-needed notification.
 * The server answers through the live run's own permission path (the same
 * `respondPermission` the chat pane uses); a stale approval answers 409.
 */
export function actOnNotification(
  id: string,
  decision: 'approve' | 'deny',
): Promise<{ ok: boolean; id: string; decision: 'approve' | 'deny' }> {
  return post(`/api/notifications/${encodeURIComponent(id)}/act`, { decision })
}

/** `GET /api/notifications/preferences` — the user's event/push toggles. */
export function getNotificationPreferences(): Promise<NotificationPreferences> {
  return request<NotificationPreferences>('/api/notifications/preferences')
}

/** `PUT /api/notifications/preferences` — merge a partial preference update. */
export function updateNotificationPreferences(
  patch: Partial<NotificationPreferences>,
): Promise<NotificationPreferences> {
  return request<NotificationPreferences>('/api/notifications/preferences', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

/** `GET /api/notifications/push/public-key` — whether this hub can do Web Push. */
export function getPushPublicKey(): Promise<PushPublicKey> {
  return request<PushPublicKey>('/api/notifications/push/public-key')
}

/** `POST /api/notifications/push/subscriptions` — store this browser's subscription. */
export function savePushSubscription(
  subscription: PushSubscriptionJSON,
): Promise<{ ok: boolean; endpoint: string }> {
  return post('/api/notifications/push/subscriptions', { subscription })
}

/** `DELETE /api/notifications/push/subscriptions` — drop this browser's subscription. */
export function deletePushSubscription(endpoint: string): Promise<{ ok: boolean; endpoint: string }> {
  return request('/api/notifications/push/subscriptions', {
    method: 'DELETE',
    body: JSON.stringify({ endpoint }),
  })
}

/** This browser's push state, for the Account panel's subscribe UI. */
export type PushBrowserState = 'unsupported' | 'subscribed' | 'unsubscribed'

/** Whether this browser supports push, and whether it currently has a subscription. */
export async function getPushBrowserState(): Promise<PushBrowserState> {
  if (!pushSupported()) return 'unsupported'
  const registration = await navigator.serviceWorker.getRegistration()
  const subscription = await registration?.pushManager.getSubscription()
  return subscription ? 'subscribed' : 'unsubscribed'
}

export type PushSubscribeResult =
  | { status: 'subscribed' }
  | { status: 'unsupported' }
  | { status: 'disabled' }
  | { status: 'denied' }
  | { status: 'error'; message: string }

/**
 * Opt this browser into Web Push: ask permission, subscribe with the hub's
 * VAPID public key, and store the subscription server-side. `disabled` means
 * the hub has no VAPID keypair (push unavailable); `denied` means the browser
 * refused the permission prompt.
 */
export async function subscribeToPush(): Promise<PushSubscribeResult> {
  if (!pushSupported()) return { status: 'unsupported' }
  try {
    const key = await getPushPublicKey()
    if (!key.enabled || !key.publicKey) return { status: 'disabled' }
    const permission = await Notification.requestPermission()
    if (permission !== 'granted') return { status: 'denied' }
    const registration = await navigator.serviceWorker.ready
    const existing = await registration.pushManager.getSubscription()
    const subscription =
      existing ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key.publicKey),
      }))
    await savePushSubscription(subscription.toJSON())
    return { status: 'subscribed' }
  } catch (err: unknown) {
    return { status: 'error', message: errorMessage(err) }
  }
}

/** Opt this browser out: unsubscribe locally and drop the server-side row. */
export async function unsubscribeFromPush(): Promise<void> {
  if (!pushSupported()) return
  const registration = await navigator.serviceWorker.getRegistration()
  const subscription = await registration?.pushManager.getSubscription()
  if (!subscription) return
  const endpoint = subscription.endpoint
  await subscription.unsubscribe().catch(() => false)
  await deletePushSubscription(endpoint).catch(() => undefined)
}

function pushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  )
}

/** Decode a base64url VAPID public key into the `applicationServerKey` form. */
function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const normalized = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = window.atob(normalized)
  const output = new Uint8Array(new ArrayBuffer(raw.length))
  for (let index = 0; index < raw.length; index += 1) output[index] = raw.charCodeAt(index)
  return output
}

/** Re-exported so components can type notification rows without a second import path. */
export type { AppNotification }

/* ---------------------------------------------------- scheduled tasks ---- */

/** Body for creating a scheduled task (`POST /api/scheduled-tasks`). */
export interface CreateScheduledTaskInput {
  runOnce?: boolean
  name: string
  prompt: string
  deviceId: string
  harness?: HarnessId
  /** ACP model value (`<provider>/<model>`); absent/null = the device default. */
  model?: string | null
  /** Working directory on the device; absent/null = the device user's home. */
  cwd?: string | null
  planMode?: boolean
  projectId?: string | null
  /** Bind to this existing conversation instead of a fresh one per fire. */
  conversationId?: string | null
  /** Five-field cron expression, evaluated in `timezone`. */
  cron: string
  /** IANA timezone the cron expression is evaluated in. */
  timezone: string
  enabled?: boolean
}

/** Body for updating a scheduled task (`PATCH /api/scheduled-tasks/:id`); absent fields keep their value, explicit null clears a nullable target. */
export type UpdateScheduledTaskInput = Partial<CreateScheduledTaskInput>

/** `GET /api/scheduled-tasks` — the caller's own scheduled tasks. */
export function listScheduledTasks(): Promise<ScheduledTask[]> {
  return request<ScheduledTask[]>('/api/scheduled-tasks')
}

/** `POST /api/scheduled-tasks` — create a scheduled task. */
export function createScheduledTask(input: CreateScheduledTaskInput): Promise<ScheduledTask> {
  return post<ScheduledTask>('/api/scheduled-tasks', input)
}

/** `PATCH /api/scheduled-tasks/:id` — update a scheduled task. */
export function updateScheduledTask(
  id: string,
  input: UpdateScheduledTaskInput,
): Promise<ScheduledTask> {
  return request<ScheduledTask>(`/api/scheduled-tasks/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

/** `DELETE /api/scheduled-tasks/:id` — delete a scheduled task and its history. */
export function deleteScheduledTask(id: string): Promise<{ ok: boolean; id: string }> {
  return request<{ ok: boolean; id: string }>(`/api/scheduled-tasks/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

/** Create or replace a task's webhook; the secret is returned this once. */
export function createTaskWebhook(id: string): Promise<{ path: string; secret: string }> {
  return post<{ path: string; secret: string }>(`/api/scheduled-tasks/${encodeURIComponent(id)}/webhook`)
}

export function deleteTaskWebhook(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/scheduled-tasks/${encodeURIComponent(id)}/webhook`, { method: 'DELETE' })
}

export function listApiTokens(): Promise<ApiTokenSummary[]> {
  return request<ApiTokenSummary[]>('/api/account/api-tokens')
}

export function createApiToken(input: {
  name: string
  scopes: ApiTokenScope[]
  expiresInDays: number
  password: string
  totpCode: string
}): Promise<{ token: ApiTokenSummary; secret: string }> {
  return post<{ token: ApiTokenSummary; secret: string }>('/api/account/api-tokens', input)
}

export function revokeApiToken(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/account/api-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** `POST /api/scheduled-tasks/:id/run-now` — fire a task immediately; returns the recorded run. */
export function runScheduledTaskNow(id: string): Promise<ScheduledTaskRun> {
  return post<ScheduledTaskRun>(`/api/scheduled-tasks/${encodeURIComponent(id)}/run-now`)
}

/** `GET /api/scheduled-tasks/:id/runs` — a task's fire history, newest first. */
export function listScheduledTaskRuns(id: string, limit?: number): Promise<ScheduledTaskRun[]> {
  const query = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : ''
  return request<ScheduledTaskRun[]>(`/api/scheduled-tasks/${encodeURIComponent(id)}/runs${query}`)
}

/* ----------------------------------------------------- cross-chat memory -- */

/** `GET /api/memories` — the caller's cross-chat memory settings and entries. */
export function getMemories(): Promise<MemoryListResponse> {
  return request<MemoryListResponse>('/api/memories')
}

/** `POST /api/memories` — save a remembered fact or preference. */
export function createMemory(input: {
  content: string
  category?: MemoryCategory
  enabled?: boolean
}): Promise<UserMemory> {
  return post<UserMemory>('/api/memories', input)
}

/** `PATCH /api/memories/:id` — edit or mute/unmute a memory entry. */
export function updateMemory(
  id: string,
  input: { content?: string; category?: MemoryCategory; enabled?: boolean },
): Promise<UserMemory> {
  return request<UserMemory>(`/api/memories/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

/** `DELETE /api/memories/:id` — permanently delete one memory entry. */
export function deleteMemory(id: string): Promise<{ ok: boolean; id: string }> {
  return request<{ ok: boolean; id: string }>(`/api/memories/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

/** `DELETE /api/memories` — clear all of the caller's memories in this org. */
export function clearMemories(): Promise<{ ok: boolean; deleted: number }> {
  return request<{ ok: boolean; deleted: number }>('/api/memories', { method: 'DELETE' })
}

/** `PUT /api/memories/settings` — toggle cross-chat memory injection or auto-learning. */
export function updateMemorySettings(patch: Partial<MemorySettings>): Promise<MemorySettings> {
  return request<MemorySettings>('/api/memories/settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

/* --------------------------------------------------- composer dictation -- */

/** `GET /api/transcribe/status` — whether local server-side transcription is configured. */
export function getTranscribeStatus(): Promise<TranscribeStatus> {
  return request<TranscribeStatus>('/api/transcribe/status')
}

/** `POST /api/transcribe` — transcribe recorded audio via the hub's local speech backend. */
export function transcribeAudio(input: {
  audioBase64: string
  mimeType: string
  language?: string
}): Promise<TranscribeResult> {
  return post<TranscribeResult>('/api/transcribe', input)
}

/** `GET /api/voice/capabilities` — whether hub server-side TTS synthesis is configured. */
export function getVoiceCapabilities(): Promise<VoiceCapabilities> {
  return request<VoiceCapabilities>('/api/voice/capabilities')
}

/**
 * `POST /api/voice/speak` — synthesize speech audio via the hub's configured
 * OpenAI-compatible TTS backend. Returns the raw `audio/*` Blob.
 */
export async function synthesizeSpeech(
  text: string,
  opts?: { voice?: string; signal?: AbortSignal },
): Promise<Blob> {
  let response: Response
  try {
    response = await doFetch('/api/voice/speak', {
      method: 'POST',
      body: JSON.stringify({
        text,
        ...(opts?.voice ? { voice: opts.voice } : {}),
      }),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    })
  } catch (err) {
    if (opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw err
    }
    throw new ApiError(0, 'network error — is the server running on :8787?')
  }
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '')
    let message = `request failed (${response.status})`
    try {
      const data: unknown = JSON.parse(bodyText)
      if (isRecord(data) && typeof data.error === 'string' && data.error) message = data.error
    } catch {
      /* keep fallback */
    }
    throw new ApiError(response.status, message)
  }
  return response.blob()
}

/* ----------------------------------------------------- diff / PR pane -- */

/** `GET /api/devices/:id/git/diff` — unified diff for a file or working tree. */
export function getDeviceGitDiff(
  deviceId: string,
  opts: { path?: string; file?: string; staged?: boolean; untracked?: boolean } = {},
): Promise<GitDiffResult> {
  const params = new URLSearchParams()
  if (opts.path) params.set('path', opts.path)
  if (opts.file) params.set('file', opts.file)
  if (opts.staged) params.set('staged', 'true')
  if (opts.untracked) params.set('untracked', 'true')
  const qs = params.toString()
  return request<GitDiffResult>(
    `/api/devices/${encodeURIComponent(deviceId)}/git/diff${qs ? `?${qs}` : ''}`,
  )
}

/** `POST /api/devices/:id/git/commit` — stage and commit changes in the session repo. */
export function commitDeviceGit(
  deviceId: string,
  input: { path?: string; message: string; files?: string[]; stageAll?: boolean },
): Promise<GitCommitResult> {
  return post<GitCommitResult>(`/api/devices/${encodeURIComponent(deviceId)}/git/commit`, input)
}

/** `POST /api/devices/:id/git/pr` — optionally push and open a pull request. */
export function createDeviceGitPr(
  deviceId: string,
  input: {
    path?: string
    title: string
    body?: string
    base?: string
    draft?: boolean
    push?: boolean
  },
): Promise<GitPrResult> {
  return post<GitPrResult>(`/api/devices/${encodeURIComponent(deviceId)}/git/pr`, input)
}

/* --------------------------------------------------------- research mode -- */

/** `GET /api/research` — list caller's research runs (newest first). */
export function listResearchRuns(): Promise<ResearchRun[]> {
  return request<ResearchRun[]>('/api/research')
}

/** `POST /api/research` — launch a long-running multi-source research run. */
export function startResearchRun(input: {
  topic: string
  deviceId: string
  depth?: ResearchDepth
  sources?: string[]
  projectId?: string
  model?: string
}): Promise<ResearchRun> {
  return post<ResearchRun>('/api/research', { ...input, ...browserTimeZone() })
}

/** `POST /api/research/:id/cancel` — cancel an active research run. */
export function cancelResearchRun(id: string): Promise<{ ok: boolean; id: string }> {
  return post<{ ok: boolean; id: string }>(`/api/research/${encodeURIComponent(id)}/cancel`)
}

/** `DELETE /api/research/:id` — remove a finished research run entry. */
export function deleteResearchRun(id: string): Promise<{ ok: boolean; id: string }> {
  return request<{ ok: boolean; id: string }>(`/api/research/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

/* ---------------------------------- custom instructions & response styles -- */

/** `GET /api/account/instructions` — the caller's custom instructions and response style. */
export function getUserInstructions(): Promise<UserInstructions> {
  return request<UserInstructions>('/api/account/instructions')
}

/** `PUT /api/account/instructions` — update the caller's custom instructions and/or style preset. */
export function updateUserInstructions(patch: {
  instructions?: string
  responseStyle?: ResponseStyle
}): Promise<UserInstructions> {
  return request<UserInstructions>('/api/account/instructions', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

/* ------------------------------------------- org-internal artifact links -- */

export interface PublishedArtifactLink {
  artifactId: string
  orgShareToken: string
  orgSharedAt: string
  orgShareExpiresAt?: string
  url: string
}

/** `POST /api/artifacts/:id/publish` — opt-in org-internal share link (creator only). */
export function publishRichArtifact(
  id: string,
  options?: { expiresInDays?: number; rotate?: boolean },
): Promise<PublishedArtifactLink> {
  return post<PublishedArtifactLink>(`/api/artifacts/${encodeURIComponent(id)}/publish`, options ?? {})
}

/** `DELETE /api/artifacts/:id/publish` — revoke org-internal share link (creator only). */
export function unpublishRichArtifact(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/artifacts/${encodeURIComponent(id)}/publish`, {
    method: 'DELETE',
  })
}

/** `GET /api/artifacts/shared/:token` — open an org-published artifact (signed-in org members only). */
export function getSharedRichArtifact(token: string): Promise<RichArtifact> {
  return request<RichArtifact>(`/api/artifacts/shared/${encodeURIComponent(token)}`)
}

/** `GET /api/artifacts/shared/:token/versions/:version` — fetch a version via org share token (#29). */
export function getSharedRichArtifactVersion(
  token: string,
  version: number,
): Promise<RichArtifactVersionContent> {
  return request<RichArtifactVersionContent>(
    `/api/artifacts/shared/${encodeURIComponent(token)}/versions/${version}`,
  )
}

/** `GET /api/artifacts/shared/:token/export` — export an artifact via org share token (#29). */
export async function exportSharedRichArtifact(
  token: string,
  format: RichArtifactExportFormat,
  version?: number,
): Promise<RichArtifactExport> {
  const params = new URLSearchParams({ format })
  if (version !== undefined) params.set('version', String(version))
  let response: Response
  try {
    response = await fetch(
      `/api/artifacts/shared/${encodeURIComponent(token)}/export?${params.toString()}`,
      { credentials: 'same-origin' },
    )
  } catch {
    throw new ApiError(0, 'network error — is the server running on :8787?')
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const contentDisposition = (response.headers.get('content-disposition') ?? '').toLowerCase()
  const isAttachment = /\battachment\b/.test(contentDisposition)
  if (!response.ok || (contentType.includes('application/json') && !isAttachment)) {
    throw await errorFromResponse(response)
  }
  const blob = await response.blob()
  return { blob, filename: exportFilename(response.headers.get('content-disposition')) }
}

/* --------------------------------- org MCP self-sync & user credentials -- */

export function listUserMcpCredentials(): Promise<UserMcpCredentialSummary[]> {
  return request<UserMcpCredentialSummary[]>('/api/account/mcp-credentials')
}

export function saveUserMcpCredential(
  serverName: string,
  input: { environment?: Record<string, string> | null; headers?: Record<string, string> | null },
): Promise<UserMcpCredentialSummary & { deviceSync?: McpDeviceSyncSummary }> {
  return request<UserMcpCredentialSummary & { deviceSync?: McpDeviceSyncSummary }>(
    `/api/account/mcp-credentials/${encodeURIComponent(serverName)}`,
    { method: 'PUT', body: JSON.stringify(input) },
  )
}

export function deleteUserMcpCredential(
  serverName: string,
): Promise<{ ok: boolean; deviceSync?: McpDeviceSyncSummary }> {
  return request<{ ok: boolean; deviceSync?: McpDeviceSyncSummary }>(
    `/api/account/mcp-credentials/${encodeURIComponent(serverName)}`,
    { method: 'DELETE' },
  )
}

export function syncDeviceMcpServers(
  deviceId: string,
  options?: { force?: boolean },
): Promise<McpSyncResult> {
  const qs = options?.force ? '?force=true' : ''
  return post<McpSyncResult>(`/api/devices/${encodeURIComponent(deviceId)}/mcp/sync${qs}`)
}

/**
 * `POST /api/devices/:deviceId/mcp/servers/:name/enable` — 1-click member
 * enable for an approved workspace MCP extension on an owned open-terminal
 * device (optionally saves personal credentials, binds consent, and syncs).
 */
/** Connect once from that computer and list the server's tools; switches nothing on. */
export function checkDeviceMcpServer(deviceId: string, name: string): Promise<McpCheckResult> {
  return post<McpCheckResult>(
    `/api/devices/${encodeURIComponent(deviceId)}/mcp/servers/${encodeURIComponent(name)}/check`,
    {},
  )
}

export function enableDeviceMcpServer(
  deviceId: string,
  name: string,
  input: {
    environment?: Record<string, string>
    headers?: Record<string, string>
    values?: Record<string, string>
    force?: boolean
  } = {},
): Promise<McpExtensionEnableResult> {
  return post<McpExtensionEnableResult>(
    `/api/devices/${encodeURIComponent(deviceId)}/mcp/servers/${encodeURIComponent(name)}/enable`,
    input,
  )
}

/**
 * `PUT /api/devices/:deviceId/mcp/selection` — one checkbox for one
 * device (#45). Deltas only, so a stale tab can't re-consent a server
 * an admin repointed after the tab loaded. Answers the fresh status.
 */
export function updateDeviceMcpSelection(
  deviceId: string,
  name: string,
  selected: boolean,
): Promise<{ deviceId: string; servers: DeviceMcpStatus[] }> {
  return request<{ deviceId: string; servers: DeviceMcpStatus[] }>(
    `/api/devices/${encodeURIComponent(deviceId)}/mcp/selection`,
    { method: 'PUT', body: JSON.stringify({ name, selected }) },
  )
}

/* --------------------------------------- org skills & plugin bundles (#14) */

export function listOrgSkills(): Promise<OrgSkill[]> {
  return request<OrgSkill[]>('/api/org/skills')
}

/** `GET /api/account/org-skills-settings` — caller's org skills opt-out preferences (#11). */
export function getUserOrgSkillSettings(): Promise<UserOrgSkillSettings> {
  return request<UserOrgSkillSettings>('/api/account/org-skills-settings')
}

/** `PUT /api/account/org-skills-settings` — update caller's org skills opt-out preferences (#11). */
export function updateUserOrgSkillSettings(
  patch: Partial<UserOrgSkillSettings>,
): Promise<UserOrgSkillSettings> {
  return request<UserOrgSkillSettings>('/api/account/org-skills-settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

export function saveOrgSkill(
  slug: string,
  input: { name?: string; description?: string; content?: string; enabled?: boolean; sourceRepo?: string | null },
): Promise<OrgSkill> {
  return request<OrgSkill>(`/api/org/skills/${encodeURIComponent(slug)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

/** A GitHub link, or the text of a skill written in a chat. */
export type OrgImportRequest = { url: string } | { skill: string }

/** Read what a link or skill holds. Nothing is saved. */
export function previewOrgImport(input: OrgImportRequest): Promise<OrgImportPreview> {
  return post<OrgImportPreview>('/api/org/import/preview', input)
}

/** Save what the preview showed. `replace` repeats the names the person agreed to replace. */
export function addOrgImport(input: OrgImportRequest & { replace: string[] }): Promise<OrgImportResult> {
  return post<OrgImportResult>('/api/org/import', input)
}

export function deleteOrgSkill(slug: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/org/skills/${encodeURIComponent(slug)}`, {
    method: 'DELETE',
  })
}

export function syncDeviceOrgSkills(
  deviceId: string,
  options?: { force?: boolean },
): Promise<SkillSyncResult> {
  const qs = options?.force ? '?force=true' : ''
  return post<SkillSyncResult>(`/api/devices/${encodeURIComponent(deviceId)}/skills/sync${qs}`)
}

export function listOrgPlugins(): Promise<OrgPlugin[]> {
  return request<OrgPlugin[]>('/api/org/plugins')
}

export function saveOrgPlugin(
  slug: string,
  input: {
    name?: string
    description?: string
    version?: string
    mcpServers?: string[]
    skillSlugs?: string[]
    rulesMarkdown?: string
    enabled?: boolean
  },
): Promise<OrgPlugin> {
  return request<OrgPlugin>(`/api/org/plugins/${encodeURIComponent(slug)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function deleteOrgPlugin(slug: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/org/plugins/${encodeURIComponent(slug)}`, {
    method: 'DELETE',
  })
}

/* ------------------------------------------- composer ergonomics (#15) -- */

export function truncateConversationMessages(
  conversationId: string,
  messageId: string,
): Promise<{
  ok: boolean
  removedCount: number
  restoredText: string
  restoredAttachments?: ChatAttachment[]
}> {
  return post<{
    ok: boolean
    removedCount: number
    restoredText: string
    restoredAttachments?: ChatAttachment[]
  }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/truncate`,
  )
}

/**
 * Regenerate from one user turn on the server (#57). One request, and
 * the server deletes nothing until it knows the replacement run can
 * start, so a refusal here leaves the conversation as it was.
 */
export function regenerateConversationMessage(
  conversationId: string,
  messageId: string,
): Promise<{
  ok: boolean
  conversationId: string
  messageId: string
  removedCount: number
  restoredText: string
  restoredAttachments?: ChatAttachment[]
}> {
  return post(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/regenerate`,
    browserTimeZone(),
  )
}

/**
 * Non-destructively edit a user message into a sibling branch and start a run
 * on the new branch while preserving the original turn and its descendants.
 */
export function branchConversationMessage(
  conversationId: string,
  messageId: string,
  text: string,
  attachmentIds?: string[],
): Promise<BranchPromptResult> {
  const body: Record<string, unknown> = { text, ...browserTimeZone() }
  if (attachmentIds && attachmentIds.length > 0) body.attachmentIds = attachmentIds
  return post<BranchPromptResult>(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/branch`,
    body,
  )
}

/**
 * Switch a conversation's active branch to the selected sibling message's
 * latest leaf and return the updated active branch messages.
 */
export function selectConversationBranch(
  conversationId: string,
  messageId: string,
): Promise<BranchSelectResult> {
  return post<BranchSelectResult>(
    `/api/conversations/${encodeURIComponent(conversationId)}/branches/select`,
    { messageId },
  )
}

export interface DeviceDirsResponse {
  path: string
  parent: string | null
  directories: Array<{ name: string; path: string }>
}

export function listDeviceDirs(deviceId: string, path?: string): Promise<DeviceDirsResponse> {
  const qs = path ? `?path=${encodeURIComponent(path)}` : ''
  return request<DeviceDirsResponse>(`/api/devices/${encodeURIComponent(deviceId)}/dirs${qs}`)
}

/* ------------------------------------------- org governance pack (#16) -- */

export type OrgGovernancePatch = Partial<
  Omit<OrgGovernancePolicy, 'hasSiemWebhookSecret' | 'updatedAt'>
> & {
  siemWebhookSecret?: string | null
  requireSandboxedDevices?: boolean
  allowAutoApproveUnsandboxed?: boolean
}

export type UpdateOrgGovernanceInput = OrgGovernancePatch

export function getOrgGovernance(): Promise<OrgGovernancePolicy> {
  return request<OrgGovernancePolicy>('/api/org/governance')
}

/**
 * The saved policy, plus what requiring SSO just did to live sessions
 * (#36). `currentSessionRevoked` means this browser signed in with a
 * password and was signed out with everybody else, so the panel has to
 * send the admin to the SSO sign-in rather than leave them in an app
 * whose every call now fails.
 */
export type OrgGovernanceSaveResult = OrgGovernancePolicy & {
  ssoSessionsRevoked?: number
  currentSessionRevoked?: boolean
}

export function updateOrgGovernance(patch: OrgGovernancePatch): Promise<OrgGovernanceSaveResult> {
  return request<OrgGovernanceSaveResult>('/api/org/governance', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

export function getSiemDelivery(): Promise<SiemDeliveryStats> {
  return request<SiemDeliveryStats>('/api/org/governance/siem-delivery')
}

export interface SsoBlockedMember {
  userId: string
  email: string
  name: string
  role: string
  reason: 'unlinked_password' | 'other_issuer'
}

/** What requiring SSO would do right now (#36), from `GET /api/org/governance/sso-readiness`. */
export interface SsoReadiness {
  configured: boolean
  requireSsoLogin: boolean
  blockedMembers: SsoBlockedMember[]
  pendingPasswordInvites: number
  sessionsToRevoke: number
}

export function getSsoReadiness(): Promise<SsoReadiness> {
  return request<SsoReadiness>('/api/org/governance/sso-readiness')
}

/** Whether this account already has an identity at the configured provider (#36). */
export interface SsoLinkStatus {
  configured: boolean
  linked: boolean
  issuer: string | null
}

export function getSsoLinkStatus(): Promise<SsoLinkStatus> {
  return request<SsoLinkStatus>('/api/account/sso-link')
}

/**
 * Start linking the provider account to this one. Fresh
 * re-authentication rides along, because linking adds a sign-in
 * credential; the reply is the provider URL the browser should visit.
 */
export function startSsoLink(input: { password?: string; totpCode?: string }): Promise<{ url: string }> {
  return post<{ url: string }>('/api/auth/oidc/link/start', input)
}

/** Run retention now: inactive chats are archived and compressed, never deleted. */
export function archiveOrgRetention(): Promise<{ ok: boolean; archivedConversations: number }> {
  return post<{ ok: boolean; archivedConversations: number }>('/api/org/governance/archive-retention')
}

/* --------------------------------- licensing, terms & legal gate (#17) -- */

export function getLegalDocuments(): Promise<LegalDocuments> {
  return request<LegalDocuments>('/api/legal/documents')
}

export function getLegalAcceptance(): Promise<LegalAcceptanceStatus> {
  return request<LegalAcceptanceStatus>('/api/account/legal-acceptance')
}

export function acceptLegalTerms(termsVersion: string): Promise<LegalAcceptanceStatus> {
  return post<LegalAcceptanceStatus>('/api/account/legal-acceptance', {
    termsVersion,
    accepted: true,
  })
}

/* ------------------------------------------- SCIM 2.0 provisioning (#18) - */

export interface ScimTokensResponse {
  endpointUrl: string
  tokens: ScimTokenSummary[]
}

export function listScimTokens(): Promise<ScimTokensResponse> {
  return request<ScimTokensResponse>('/api/org/scim/tokens')
}

export function createScimToken(
  name: string,
  reauth: FreshReauth,
): Promise<{ token: ScimTokenSummary; bearerToken: string }> {
  return post<{ token: ScimTokenSummary; bearerToken: string }>('/api/org/scim/tokens', {
    name,
    ...freshReauthBody(reauth),
  })
}

export function revokeScimToken(id: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/org/scim/tokens/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

export function listScimGroups(): Promise<ScimGroupSummary[]> {
  return request<{ groups: ScimGroupSummary[] }>('/api/org/scim/groups').then((res) => res.groups)
}

export function updateScimGroupRole(
  id: string,
  mappedRole: 'admin' | 'member' | null,
): Promise<ScimGroupSummary> {
  return request<{ group: ScimGroupSummary }>(`/api/org/scim/groups/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ mappedRole }),
  }).then((res) => res.group)
}

/* ------------------------------------------- TOTP two-factor auth (#19) -- */

export type AccountTotpStatus = TotpStatus & { ssoOnly?: boolean }

export function getTotpStatus(): Promise<AccountTotpStatus> {
  return request<AccountTotpStatus>('/api/account/totp')
}

export function startTotpSetup(password: string): Promise<TotpSetupResponse> {
  return post<TotpSetupResponse>('/api/account/totp/setup', { password })
}

export function enableTotp(
  code: string,
): Promise<{ enabled: boolean; enabledAt: string; recoveryCodes: string[] }> {
  return post<{ enabled: boolean; enabledAt: string; recoveryCodes: string[] }>(
    '/api/account/totp/enable',
    { code },
  )
}

export function disableTotp(password: string, code: string): Promise<AccountTotpStatus> {
  return post<AccountTotpStatus>('/api/account/totp/disable', { password, code })
}

/* --------------------------------- environment & security diagnostics ---- */

export interface OAuthConnectorAppSummary {
  id: string
  slug: string
  name: string
  provider: OAuthConnectorProvider
  authorizationUrl: string
  tokenUrl: string
  clientId: string
  hasClientSecret: boolean
  scopes: string[]
  mcpUrl: string | null
  enabled: boolean
  connection: {
    connected: boolean
    expiresAt?: string | null
    scope?: string | null
    accountLabel?: string | null
    connectedAt?: string | null
  }
}

export interface OAuthConnectorsListResponse {
  callbackUrl: string
  apps: OAuthConnectorAppSummary[]
}

/** `GET /api/oauth-connectors` — org OAuth connector apps and caller connection status. */
export function listOAuthConnectors(): Promise<OAuthConnectorsListResponse> {
  return request<OAuthConnectorsListResponse>('/api/oauth-connectors')
}

export function getOrgDiagnostics(): Promise<OrgDiagnosticsReport> {
  return request<OrgDiagnosticsReport>('/api/org/diagnostics')
}

/* ------------------------------------------- org-shared models & groups -- */

export function listSharedModels(): Promise<{ models: OrgSharedModel[]; canManage: boolean }> {
  return request<{ models: OrgSharedModel[]; canManage: boolean }>('/api/shared-models')
}

export interface SaveSharedModelInput {
  name: string
  kind: LocalProviderKind
  baseUrl: string
  models: string[]
  apiKey?: string | null
  visibility: SharedModelVisibility
  allowedGroupIds?: string[]
  enabled?: boolean
}

export function saveSharedModel(
  slug: string,
  input: SaveSharedModelInput,
): Promise<{ model: OrgSharedModel }> {
  return request<{ model: OrgSharedModel }>(`/api/shared-models/${encodeURIComponent(slug)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function deleteSharedModel(slug: string): Promise<{ ok: boolean; slug: string }> {
  return request<{ ok: boolean; slug: string }>(`/api/shared-models/${encodeURIComponent(slug)}`, {
    method: 'DELETE',
  })
}

export function discoverSharedModel(
  slug: string,
  save = true,
): Promise<{ slug: string; models: string[]; error?: string }> {
  return post<{ slug: string; models: string[]; error?: string }>(
    `/api/shared-models/${encodeURIComponent(slug)}/discover`,
    { save },
  )
}

export function listOrgGroups(): Promise<{ groups: OrgGroup[] }> {
  return request<{ groups: OrgGroup[] }>('/api/org/groups')
}

export function createOrgGroup(input: {
  displayName: string
  memberUserIds?: string[]
}): Promise<{ group: OrgGroup }> {
  return post<{ group: OrgGroup }>('/api/org/groups', input)
}

export function setOrgGroupMembers(
  groupId: string,
  memberUserIds: string[],
): Promise<{ group: OrgGroup }> {
  return request<{ group: OrgGroup }>(`/api/org/groups/${encodeURIComponent(groupId)}/members`, {
    method: 'PUT',
    body: JSON.stringify({ memberUserIds }),
  })
}

export function deleteOrgGroup(groupId: string): Promise<{ ok: boolean; id: string }> {
  return request<{ ok: boolean; id: string }>(`/api/org/groups/${encodeURIComponent(groupId)}`, {
    method: 'DELETE',
  })
}

/* ------------------------------------------------------ browser bridge ---- */

/** `GET /api/browser-bridge/tokens` — list the signed-in user's Chrome extension tokens. */
export function listBrowserBridgeTokens(): Promise<BrowserExtensionToken[]> {
  return request<{ tokens: BrowserExtensionToken[] }>('/api/browser-bridge/tokens').then(
    (data) => data.tokens ?? [],
  )
}

/** `POST /api/browser-bridge/tokens` — mint a one-time shown `ovk_ext_...` pairing token. */
export function createBrowserBridgeToken(label?: string): Promise<BrowserExtensionMintResult> {
  return post<BrowserExtensionMintResult>('/api/browser-bridge/tokens', {
    ...(label?.trim() ? { label: label.trim() } : {}),
  })
}

/** `DELETE /api/browser-bridge/tokens/:id` — immediately revoke one extension pairing token. */
export function revokeBrowserBridgeToken(id: string): Promise<{ ok: boolean; id: string }> {
  return request<{ ok: boolean; id: string }>(
    `/api/browser-bridge/tokens/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  )
}

/** `GET /api/browser-bridge/status` — live extension online status and approved tabs. */
export function getBrowserBridgeStatus(): Promise<BrowserBridgeStatus> {
  return request<BrowserBridgeStatus>('/api/browser-bridge/status')
}
