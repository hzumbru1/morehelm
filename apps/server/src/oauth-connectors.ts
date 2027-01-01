/**
 * Built-in org-managed, per-user OAuth 2.1 + PKCE connector store (schema v50).
 *
 * Admins register an OAuth app once per org (Entra ID / Microsoft 365 or any
 * standard OAuth 2.1 + PKCE provider). Each member connects under their own
 * user scope via browser OAuth; tokens are AEAD-sealed per `(org_id, app_id, user_id)`
 * under `INSTANCE_SECRET_KEY`, never returned by any API route, refreshed on
 * demand, and deleted immediately on disconnect or offboarding.
 */
import { trimEndChars } from '@morehelm/shared'
import { createHash, randomBytes } from 'node:crypto'
import type { OAuthConnectorProvider } from '@morehelm/shared'
import type { Db } from './db.js'
import { nowIso, withTransaction } from './db.js'
import {
  decryptInstanceSecret,
  encryptInstanceSecret,
  resolveInstanceSecretKey,
} from './settings.js'
import { ssrfSafeFetch, validateOutboundUrl, type DnsLookupFn } from './ssrf.js'
import { BadRequestError, ConflictError, HttpError } from './tenancy.js'

export const OAUTH_CONNECTOR_CALLBACK_PATH = '/api/oauth-connectors/callback'
const OAUTH_STATE_TTL_MS = 10 * 60_000
const TOKEN_REFRESH_SKEW_MS = 60_000
const TOKEN_REFRESH_NO_EXPIRY_MAX_AGE_MS = 50 * 60_000

const inFlightRefreshes = new Map<
  string,
  Promise<{ accessToken: string; tokenType: string; expiresAt: string | null }>
>()

/**
 * Monotonic epoch bumped by {@link invalidateInFlightOAuthRefreshes} (e.g. on
 * backup restore) so any in-flight token refresh or code exchange started
 * beforehand refuses to write to the database after the restore completes.
 */
let oauthRefreshEpoch = 0

/** Read the current monotonic OAuth refresh/restore epoch. */
export function getOAuthRefreshEpoch(): number {
  return oauthRefreshEpoch
}

/** Cancel/invalidate all in-flight OAuth token refreshes and exchanges. */
export function invalidateInFlightOAuthRefreshes(): void {
  oauthRefreshEpoch += 1
  inFlightRefreshes.clear()
}

export type { OAuthConnectorProvider }

export interface OAuthConnectorAppRow {
  id: string
  org_id: string
  slug: string
  name: string
  provider: OAuthConnectorProvider
  authorization_url: string
  token_url: string
  client_id: string
  client_secret_ciphertext: string | null
  scopes_json: string
  mcp_url: string | null
  enabled: number
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface OAuthUserConnectionRow {
  org_id: string
  app_id: string
  user_id: string
  access_token_ciphertext: string
  refresh_token_ciphertext: string | null
  token_type: string
  scope: string | null
  expires_at: string | null
  account_label: string | null
  connected_at: string
  updated_at: string
}

interface PendingOAuthState {
  stateHash: string
  orgId: string
  appId: string
  userId: string
  codeVerifier: string
  redirectUri: string
  expiresAtMs: number
  appIdentityHash: string
}

const pendingStates = new Map<string, PendingOAuthState>()

function hashState(state: string): string {
  return createHash('sha256').update(state).digest('hex')
}

export type OAuthUserTokenKind = 'access_token' | 'refresh_token'

export function oauthAppSecretAad(orgId: string, appId: string): string {
  return `oauth-app:${orgId}:${appId}`
}

export function oauthUserTokenAad(
  orgId: string,
  appId: string,
  userId: string,
  kind: OAuthUserTokenKind,
): string {
  return `oauth-conn:${JSON.stringify([orgId, appId, userId, kind])}`
}

function legacyOAuthUserTokenAad(orgId: string, appId: string, userId: string): string {
  return `oauth-conn:${orgId}:${appId}:${userId}`
}

/**
 * Compute a deterministic SHA-256 identity hash over the security-sensitive
 * endpoints and parameters of an OAuth connector app. Pending PKCE states and
 * in-flight exchanges/refreshes pin to this hash so an admin mutation cannot
 * redirect tokens or authorization codes mid-flow.
 */
export function computeOAuthAppIdentityHash(
  app: Pick<
    OAuthConnectorAppRow,
    'provider' | 'authorization_url' | 'token_url' | 'client_id' | 'mcp_url' | 'scopes_json'
  >,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        app.provider,
        app.authorization_url,
        app.token_url,
        app.client_id,
        app.mcp_url ?? null,
        app.scopes_json,
      ]),
    )
    .digest('hex')
}

function requireSecretKey(): Buffer {
  const key = resolveInstanceSecretKey()
  if (!key) {
    throw new HttpError(503, 'INSTANCE_SECRET_KEY is required to seal OAuth credentials')
  }
  return key
}

export function sealOAuthAppSecret(secret: string, orgId: string, appId: string): string {
  return encryptInstanceSecret(secret, requireSecretKey(), oauthAppSecretAad(orgId, appId))
}

export function openOAuthAppSecret(ciphertext: string, orgId: string, appId: string): string {
  return decryptInstanceSecret(ciphertext, requireSecretKey(), oauthAppSecretAad(orgId, appId))
}

export function sealOAuthUserToken(
  token: string,
  orgId: string,
  appId: string,
  userId: string,
  kind?: OAuthUserTokenKind,
): string {
  const aad = kind
    ? oauthUserTokenAad(orgId, appId, userId, kind)
    : legacyOAuthUserTokenAad(orgId, appId, userId)
  return encryptInstanceSecret(token, requireSecretKey(), aad)
}

export function openOAuthUserToken(
  ciphertext: string,
  orgId: string,
  appId: string,
  userId: string,
  kind?: OAuthUserTokenKind,
  key: Buffer = requireSecretKey(),
): string {
  if (kind) {
    try {
      return decryptInstanceSecret(ciphertext, key, oauthUserTokenAad(orgId, appId, userId, kind))
    } catch {
      // Legacy v50 v2 fallback (strictly v2: decryptInstanceSecret rejects v1 when aad !== undefined).
      return decryptInstanceSecret(ciphertext, key, legacyOAuthUserTokenAad(orgId, appId, userId))
    }
  }
  return decryptInstanceSecret(ciphertext, key, legacyOAuthUserTokenAad(orgId, appId, userId))
}

export type OAuthTokenEndpointAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic'

export interface OAuthAppStoredConfig {
  scopes: string[]
  resourceUrl: string | null
  tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod | null
}

function isValidTokenEndpointAuthMethod(value: unknown): value is OAuthTokenEndpointAuthMethod {
  return value === 'none' || value === 'client_secret_post' || value === 'client_secret_basic'
}

/**
 * Parse `oauth_connector_apps.scopes_json`, supporting both the legacy JSON
 * array (`["read","write"]`) and the optional metadata object envelope used to
 * persist RFC 9728 `resourceUrl` and `tokenEndpointAuthMethod` cleanly without
 * requiring a schema migration.
 */
export function parseOAuthAppStoredConfig(raw: string): OAuthAppStoredConfig {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      return {
        scopes: parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0),
        resourceUrl: null,
        tokenEndpointAuthMethod: null,
      }
    }
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      const scopes = Array.isArray(rec.scopes)
        ? rec.scopes.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : []
      const resourceUrl =
        typeof rec.resourceUrl === 'string' && rec.resourceUrl.trim().length > 0
          ? rec.resourceUrl.trim()
          : null
      const tokenEndpointAuthMethod = isValidTokenEndpointAuthMethod(rec.tokenEndpointAuthMethod)
        ? rec.tokenEndpointAuthMethod
        : null
      return { scopes, resourceUrl, tokenEndpointAuthMethod }
    }
    return { scopes: [], resourceUrl: null, tokenEndpointAuthMethod: null }
  } catch {
    return { scopes: [], resourceUrl: null, tokenEndpointAuthMethod: null }
  }
}

export function serializeOAuthAppStoredConfig(input: {
  scopes: string[]
  resourceUrl?: string | null
  tokenEndpointAuthMethod?: OAuthTokenEndpointAuthMethod | null
  mcpUrl?: string | null
}): string {
  const scopes = input.scopes
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((s) => s.trim())
  const trimmedResource =
    typeof input.resourceUrl === 'string' && input.resourceUrl.trim().length > 0
      ? input.resourceUrl.trim()
      : null
  const resourceUrl =
    trimmedResource && trimmedResource !== (input.mcpUrl ?? null) ? trimmedResource : null
  const tokenEndpointAuthMethod =
    input.tokenEndpointAuthMethod === 'client_secret_basic' ? 'client_secret_basic' : null

  if (!resourceUrl && !tokenEndpointAuthMethod) {
    return JSON.stringify(scopes)
  }
  return JSON.stringify({
    scopes,
    ...(resourceUrl ? { resourceUrl } : {}),
    ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
  })
}

export function parseOAuthScopes(raw: string): string[] {
  return parseOAuthAppStoredConfig(raw).scopes
}

export function resolveOAuthResourceUrl(
  app: Pick<OAuthConnectorAppRow, 'mcp_url' | 'scopes_json'>,
): string | null {
  return parseOAuthAppStoredConfig(app.scopes_json).resourceUrl ?? app.mcp_url ?? null
}

/** RFC 6749 §2.3.1 `application/x-www-form-urlencoded` encoding for HTTP Basic client credentials. */
export function encodeOAuthBasicCredential(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2)
}

const TOKEN_TYPE_RE = /^[A-Za-z0-9._-]{1,32}$/

export function sanitizeOAuthTokenType(raw: unknown): string {
  if (typeof raw !== 'string') return 'Bearer'
  const trimmed = raw.trim()
  return TOKEN_TYPE_RE.test(trimmed) ? trimmed : 'Bearer'
}

export function validateOAuthEndpointUrl(raw: string, label: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new BadRequestError(`${label} must be a valid absolute URL`)
  }
  const allowHttp = process.env.MOREHELM_ALLOW_PRIVATE_OAUTH === '1'
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new BadRequestError(`${label} must use https://`)
  }
  if (parsed.username || parsed.password) {
    throw new BadRequestError(`${label} must not contain embedded credentials`)
  }
  if (parsed.search || parsed.hash) {
    throw new BadRequestError(`${label} must not contain query parameters or fragments`)
  }
  const url = parsed.toString()
  const trimmed = trimEndChars(url, '/')
  return trimmed === url || parsed.pathname === '/' ? trimmed : `${trimmed}/`
}

/** Validate an optional OAuth app MCP URL against SSRF rules (#110). */
export async function validateOAuthMcpUrl(raw: string): Promise<string> {
  const cleaned = validateOAuthEndpointUrl(raw, 'mcpUrl')
  await validateOutboundUrl(cleaned, {
    allowPrivate: process.env.MOREHELM_ALLOW_PRIVATE_OAUTH === '1',
    resolveDns: true,
    failOnDnsError: true,
    label: 'mcpUrl',
  })
  return cleaned
}

/** Create a single-use PKCE S256 authorization request bound to `(orgId, appId, userId)`. */
export function beginOAuthConnect(input: {
  app: OAuthConnectorAppRow
  userId: string
  redirectUri: string
}): { authorizeUrl: string; state: string } {
  // Prune expired pending states opportunistically.
  const nowMs = Date.now()
  for (const [k, v] of pendingStates) {
    if (v.expiresAtMs <= nowMs) pendingStates.delete(k)
  }

  const state = randomBytes(32).toString('base64url')
  const stateHash = hashState(state)
  const codeVerifier = randomBytes(48).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')

  pendingStates.set(stateHash, {
    stateHash,
    orgId: input.app.org_id,
    appId: input.app.id,
    userId: input.userId,
    codeVerifier,
    redirectUri: input.redirectUri,
    expiresAtMs: nowMs + OAUTH_STATE_TTL_MS,
    appIdentityHash: computeOAuthAppIdentityHash(input.app),
  })

  const url = new URL(input.app.authorization_url)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.app.client_id)
  url.searchParams.set('redirect_uri', input.redirectUri)
  const scopes = parseOAuthScopes(input.app.scopes_json)
  if (scopes.length > 0) {
    url.searchParams.set('scope', scopes.join(' '))
  }
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  const resourceUrl = resolveOAuthResourceUrl(input.app)
  if (resourceUrl) {
    // RFC 8707 resource indicator pins tokens strictly to the target Remote MCP resource.
    url.searchParams.set('resource', resourceUrl)
  }
  if (input.app.provider === 'microsoft') {
    url.searchParams.set('response_mode', 'query')
  } else if (input.app.provider === 'google') {
    url.searchParams.set('access_type', 'offline')
    url.searchParams.set('prompt', 'consent')
  } else if (input.app.provider === 'notion' && !input.app.mcp_url) {
    url.searchParams.set('owner', 'user')
  }

  return { authorizeUrl: url.toString(), state }
}

/** Consume a single-use OAuth state and verify it belongs to the signed-in caller. */
export function consumeOAuthState(
  state: string,
  expectedOrgId: string,
  expectedUserId: string,
): PendingOAuthState {
  const key = hashState(state)
  const entry = pendingStates.get(key)
  pendingStates.delete(key)
  if (!entry || entry.expiresAtMs <= Date.now()) {
    throw new BadRequestError('invalid or expired OAuth state')
  }
  if (entry.orgId !== expectedOrgId || entry.userId !== expectedUserId) {
    throw new BadRequestError('OAuth state does not match the signed-in user')
  }
  return entry
}

/** Durable DB-backed single-use PKCE S256 authorization request (schema v51/v52). */
export async function beginOAuthConnectDb(
  db: Db,
  input: { app: OAuthConnectorAppRow; userId: string; redirectUri: string },
): Promise<{ authorizeUrl: string; state: string }> {
  const nowIsoStr = new Date().toISOString()
  await db.run(`DELETE FROM oauth_pending_states WHERE expires_at <= $1`, [nowIsoStr])

  const state = randomBytes(32).toString('base64url')
  const stateHash = hashState(state)
  const codeVerifier = randomBytes(48).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString()
  const appIdentityHash = computeOAuthAppIdentityHash(input.app)

  await db.run(
    `INSERT INTO oauth_pending_states
       (state_hash, org_id, app_id, user_id, code_verifier, redirect_uri, expires_at, app_identity_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      stateHash,
      input.app.org_id,
      input.app.id,
      input.userId,
      codeVerifier,
      input.redirectUri,
      expiresAt,
      appIdentityHash,
    ],
  )

  const url = new URL(input.app.authorization_url)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.app.client_id)
  url.searchParams.set('redirect_uri', input.redirectUri)
  const scopes = parseOAuthScopes(input.app.scopes_json)
  if (scopes.length > 0) url.searchParams.set('scope', scopes.join(' '))
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  const resourceUrl = resolveOAuthResourceUrl(input.app)
  if (resourceUrl) {
    // RFC 8707 resource indicator pins tokens strictly to the target Remote MCP resource.
    url.searchParams.set('resource', resourceUrl)
  }
  if (input.app.provider === 'microsoft') {
    url.searchParams.set('response_mode', 'query')
  } else if (input.app.provider === 'google') {
    url.searchParams.set('access_type', 'offline')
    url.searchParams.set('prompt', 'consent')
  } else if (input.app.provider === 'notion' && !input.app.mcp_url) {
    url.searchParams.set('owner', 'user')
  }
  return { authorizeUrl: url.toString(), state }
}

/** Atomically consume a DB-backed single-use OAuth state and verify caller and app identity. */
export async function consumeOAuthStateDb(
  db: Db,
  state: string,
  expectedOrgId: string,
  expectedUserId: string,
): Promise<PendingOAuthState> {
  const key = hashState(state)
  const row = await db.get<{
    state_hash: string
    org_id: string
    app_id: string
    user_id: string
    code_verifier: string
    redirect_uri: string
    expires_at: string
    app_identity_hash: string | null
  }>(
    `DELETE FROM oauth_pending_states
      WHERE state_hash = $1
      RETURNING state_hash, org_id, app_id, user_id, code_verifier, redirect_uri, expires_at, app_identity_hash`,
    [key],
  )
  const expiresAtMs = row ? Date.parse(row.expires_at) : NaN
  if (!row || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new BadRequestError('invalid or expired OAuth state')
  }
  if (row.org_id !== expectedOrgId || row.user_id !== expectedUserId) {
    throw new BadRequestError('OAuth state does not match the signed-in user')
  }
  if (!row.app_identity_hash || row.app_identity_hash.trim().length === 0) {
    throw new BadRequestError('OAuth state is missing app identity binding; please restart connect')
  }
  const appRow = await db.get<OAuthConnectorAppRow>(
    `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
       FROM oauth_connector_apps
      WHERE id = $1 AND org_id = $2`,
    [row.app_id, row.org_id],
  )
  if (
    !appRow ||
    Number(appRow.enabled) !== 1 ||
    computeOAuthAppIdentityHash(appRow) !== row.app_identity_hash
  ) {
    throw new ConflictError(
      'OAuth connector app changed or was disabled while authorization was in progress; please reconnect',
    )
  }
  return {
    stateHash: row.state_hash,
    orgId: row.org_id,
    appId: row.app_id,
    userId: row.user_id,
    codeVerifier: row.code_verifier,
    redirectUri: row.redirect_uri,
    expiresAtMs,
    appIdentityHash: row.app_identity_hash,
  }
}

interface TokenResponsePayload {
  ok?: unknown
  access_token?: unknown
  refresh_token?: unknown
  token_type?: unknown
  scope?: unknown
  expires_in?: unknown
  authed_user?: {
    access_token?: unknown
    refresh_token?: unknown
    token_type?: unknown
    scope?: unknown
    expires_in?: unknown
  }
  error?: unknown
  error_description?: unknown
}

async function postTokenForm(
  app: OAuthConnectorAppRow,
  form: URLSearchParams,
  fetchFn: typeof fetch = fetch,
  lookup?: DnsLookupFn,
): Promise<TokenResponsePayload> {
  await validateOutboundUrl(app.token_url, {
    allowPrivate: process.env.MOREHELM_ALLOW_PRIVATE_OAUTH === '1',
    resolveDns: true,
    failOnDnsError: true,
    label: 'tokenUrl',
    ...(lookup ? { lookup } : {}),
  })
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  }
  const storedConfig = parseOAuthAppStoredConfig(app.scopes_json)
  let requestBody = form.toString()
  if (app.client_secret_ciphertext) {
    let secret: string
    try {
      secret = openOAuthAppSecret(app.client_secret_ciphertext, app.org_id, app.id)
    } catch {
      throw new ConflictError('stored OAuth client secret could not be decrypted; re-save the app')
    }
    if (app.provider === 'notion' && !app.mcp_url) {
      headers.authorization = `Basic ${Buffer.from(`${app.client_id}:${secret}`, 'utf8').toString('base64')}`
      headers['content-type'] = 'application/json'
      const jsonPayload: Record<string, string> = {}
      for (const [k, v] of form.entries()) {
        if (k === 'client_id' || k === 'client_secret') continue
        jsonPayload[k] = v
      }
      requestBody = JSON.stringify(jsonPayload)
    } else if (storedConfig.tokenEndpointAuthMethod === 'client_secret_basic') {
      const encodedId = encodeOAuthBasicCredential(app.client_id)
      const encodedSecret = encodeOAuthBasicCredential(secret)
      headers.authorization = `Basic ${Buffer.from(`${encodedId}:${encodedSecret}`, 'utf8').toString('base64')}`
      form.delete('client_id')
      form.delete('client_secret')
      requestBody = form.toString()
    } else {
      form.set('client_secret', secret)
      requestBody = form.toString()
    }
  }
  const response = fetchFn !== fetch
    ? await fetchFn(app.token_url, {
        method: 'POST',
        headers,
        body: requestBody,
        redirect: 'manual',
      })
    : await ssrfSafeFetch(app.token_url, {
        method: 'POST',
        headers,
        body: requestBody,
        allowPrivate: process.env.MOREHELM_ALLOW_PRIVATE_OAUTH === '1',
        label: 'tokenUrl',
      })
  if (response.status >= 300 && response.status < 400) {
    throw new HttpError(502, 'OAuth token endpoint attempted a redirect, which is refused')
  }
  let body: TokenResponsePayload
  try {
    body = (await response.json()) as TokenResponsePayload
  } catch {
    throw new HttpError(502, `OAuth token endpoint returned HTTP ${response.status} (non-JSON)`)
  }
  if (app.provider === 'slack' && body.ok === false) {
    const errCode = typeof body.error === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.error)
      ? body.error
      : 'slack_oauth_error'
    throw new HttpError(502, `OAuth token exchange failed (${errCode})`)
  }
  if (
    app.provider === 'slack' &&
    (typeof body.access_token !== 'string' || !body.access_token) &&
    body.authed_user &&
    typeof body.authed_user.access_token === 'string' &&
    body.authed_user.access_token
  ) {
    body = {
      ...body,
      access_token: body.authed_user.access_token,
      refresh_token: body.authed_user.refresh_token ?? body.refresh_token,
      token_type: body.authed_user.token_type ?? 'Bearer',
      scope: body.authed_user.scope ?? body.scope,
      expires_in: body.authed_user.expires_in ?? body.expires_in,
    }
  }
  if (app.provider === 'slack' && typeof body.token_type === 'string') {
    const normalizedType = body.token_type.trim().toLowerCase()
    if (normalizedType === 'bot' || normalizedType === 'user') {
      body = { ...body, token_type: 'Bearer' }
    }
  }
  if (!response.ok || typeof body.access_token !== 'string' || !body.access_token) {
    const errCode = typeof body.error === 'string' ? body.error : `HTTP ${response.status}`
    throw new HttpError(502, `OAuth token exchange failed (${errCode})`)
  }
  return body
}

/** Exchange an authorization code with PKCE verifier and persist sealed per-user tokens. */
export async function exchangeOAuthCode(
  db: Db,
  input: {
    app: OAuthConnectorAppRow
    userId: string
    code: string
    codeVerifier: string
    redirectUri: string
    expectedAppIdentityHash?: string
    fetchFn?: typeof fetch
    lookup?: DnsLookupFn
  },
): Promise<{ expiresAt: string | null; scope: string | null }> {
  const expectedIdentityHash =
    input.expectedAppIdentityHash ?? computeOAuthAppIdentityHash(input.app)
  if (
    Number(input.app.enabled) !== 1 ||
    computeOAuthAppIdentityHash(input.app) !== expectedIdentityHash
  ) {
    throw new ConflictError(
      'OAuth connector app changed or was disabled while authorization was in progress; please reconnect',
    )
  }
  const startEpoch = oauthRefreshEpoch
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: input.app.client_id,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  })
  const resourceUrl = resolveOAuthResourceUrl(input.app)
  if (resourceUrl) {
    form.set('resource', resourceUrl)
  }
  const token = await postTokenForm(input.app, form, input.fetchFn, input.lookup)
  if (oauthRefreshEpoch !== startEpoch) {
    throw new ConflictError('OAuth authorization was invalidated; please reconnect')
  }
  const accessToken = token.access_token as string
  const refreshToken = typeof token.refresh_token === 'string' && token.refresh_token ? token.refresh_token : null
  const tokenType = sanitizeOAuthTokenType(token.token_type)
  const scope = typeof token.scope === 'string' && token.scope ? token.scope : null
  const expiresIn = typeof token.expires_in === 'number' && Number.isFinite(token.expires_in) && token.expires_in > 0
    ? token.expires_in
    : null
  const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null
  const now = nowIso()

  const accessCipher = sealOAuthUserToken(
    accessToken,
    input.app.org_id,
    input.app.id,
    input.userId,
    'access_token',
  )
  const refreshCipher = refreshToken
    ? sealOAuthUserToken(
        refreshToken,
        input.app.org_id,
        input.app.id,
        input.userId,
        'refresh_token',
      )
    : null

  await withTransaction(db, async (tx) => {
    const currentApp = await tx.get<
      Pick<
        OAuthConnectorAppRow,
        'id' | 'org_id' | 'provider' | 'authorization_url' | 'token_url' | 'client_id' | 'scopes_json' | 'mcp_url' | 'enabled'
      >
    >(
      `SELECT id, org_id, provider, authorization_url, token_url, client_id, scopes_json, mcp_url, enabled
         FROM oauth_connector_apps
        WHERE id = $1 AND org_id = $2
          FOR UPDATE`,
      [input.app.id, input.app.org_id],
    )
    if (oauthRefreshEpoch !== startEpoch) {
      throw new ConflictError('OAuth authorization was invalidated; please reconnect')
    }
    if (
      !currentApp ||
      Number(currentApp.enabled) !== 1 ||
      computeOAuthAppIdentityHash(currentApp) !== expectedIdentityHash
    ) {
      throw new ConflictError(
        'OAuth connector app changed or was disabled while authorization was in progress; please reconnect',
      )
    }
    await tx.run(
      `INSERT INTO oauth_user_connections
         (org_id, app_id, user_id, access_token_ciphertext, refresh_token_ciphertext,
          token_type, scope, expires_at, account_label, connected_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, $9, $9)
       ON CONFLICT (org_id, app_id, user_id) DO UPDATE
         SET access_token_ciphertext = EXCLUDED.access_token_ciphertext,
             refresh_token_ciphertext = COALESCE(EXCLUDED.refresh_token_ciphertext, oauth_user_connections.refresh_token_ciphertext),
             token_type = EXCLUDED.token_type,
             scope = EXCLUDED.scope,
             expires_at = EXCLUDED.expires_at,
             updated_at = EXCLUDED.updated_at`,
      [
        input.app.org_id,
        input.app.id,
        input.userId,
        accessCipher,
        refreshCipher,
        tokenType,
        scope,
        expiresAt,
        now,
      ],
    )
  })
  return { expiresAt, scope }
}

/**
 * Return a valid decrypted access token for `(orgId, appId, userId)`, refreshing
 * via the sealed refresh token if within 60s of expiry (or when `expires_at` is
 * null and the token is over 50 minutes old). Concurrent refresh calls for the
 * same `(orgId, appId, userId)` share one in-flight token-endpoint request.
 * Fails closed if the app is disabled/removed or the connection is missing or undecryptable.
 */
export async function getFreshOAuthAccessToken(
  db: Db,
  input: {
    orgId: string
    appId: string
    userId: string
    fetchFn?: typeof fetch
    lookup?: DnsLookupFn
  },
): Promise<{ accessToken: string; tokenType: string; expiresAt: string | null }> {
  const refreshKey = `${input.orgId}:${input.appId}:${input.userId}`
  const existingInFlight = inFlightRefreshes.get(refreshKey)
  if (existingInFlight) {
    return existingInFlight
  }

  const conn = await db.get<OAuthUserConnectionRow>(
    `SELECT org_id, app_id, user_id, access_token_ciphertext, refresh_token_ciphertext,
            token_type, scope, expires_at, account_label, connected_at, updated_at
       FROM oauth_user_connections
      WHERE org_id = $1 AND app_id = $2 AND user_id = $3`,
    [input.orgId, input.appId, input.userId],
  )
  if (!conn) {
    throw new ConflictError('user has not connected this OAuth connector')
  }
  const enabledApp = await db.get<OAuthConnectorAppRow>(
    `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
       FROM oauth_connector_apps
      WHERE id = $1 AND org_id = $2 AND enabled = 1`,
    [input.appId, input.orgId],
  )
  if (!enabledApp) {
    throw new ConflictError('OAuth connector app is disabled or removed')
  }
  const nowMs = Date.now()
  const expiresMs = conn.expires_at ? Date.parse(conn.expires_at) : NaN
  const updatedMs = Date.parse(conn.updated_at)
  const staleWithoutExpiry =
    conn.expires_at === null &&
    Boolean(conn.refresh_token_ciphertext) &&
    Number.isFinite(updatedMs) &&
    nowMs - updatedMs > TOKEN_REFRESH_NO_EXPIRY_MAX_AGE_MS
  const needsRefresh =
    (Number.isFinite(expiresMs) && expiresMs - nowMs <= TOKEN_REFRESH_SKEW_MS) ||
    staleWithoutExpiry
  if (!needsRefresh) {
    try {
      const accessToken = openOAuthUserToken(
        conn.access_token_ciphertext,
        input.orgId,
        input.appId,
        input.userId,
        'access_token',
      )
      return { accessToken, tokenType: conn.token_type, expiresAt: conn.expires_at }
    } catch {
      throw new ConflictError('stored OAuth token could not be decrypted; please reconnect')
    }
  }

  const concurrentRefresh = inFlightRefreshes.get(refreshKey)
  if (concurrentRefresh) {
    return concurrentRefresh
  }

  if (!conn.refresh_token_ciphertext) {
    throw new ConflictError('OAuth token expired and no refresh token is stored; please reconnect')
  }

  let refreshPromise: Promise<{
    accessToken: string
    tokenType: string
    expiresAt: string | null
  }>
  refreshPromise = (async () => {
    const startEpoch = oauthRefreshEpoch
    const app = enabledApp
    const appIdentityHash = computeOAuthAppIdentityHash(app)
    let refreshToken: string
    let refreshNeedsAadUpgrade = false
    try {
      const key = requireSecretKey()
      try {
        refreshToken = decryptInstanceSecret(
          conn.refresh_token_ciphertext!,
          key,
          oauthUserTokenAad(input.orgId, input.appId, input.userId, 'refresh_token'),
        )
      } catch {
        // Legacy v50 v2 fallback; lazily upgrade to per-kind JSON-array AAD below.
        refreshToken = decryptInstanceSecret(
          conn.refresh_token_ciphertext!,
          key,
          legacyOAuthUserTokenAad(input.orgId, input.appId, input.userId),
        )
        refreshNeedsAadUpgrade = true
      }
    } catch {
      throw new ConflictError('stored OAuth refresh token could not be decrypted; please reconnect')
    }
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: app.client_id,
      refresh_token: refreshToken,
    })
    const resourceUrl = resolveOAuthResourceUrl(app)
    if (resourceUrl) {
      form.set('resource', resourceUrl)
    }
    const token = await postTokenForm(app, form, input.fetchFn, input.lookup)
    if (oauthRefreshEpoch !== startEpoch) {
      throw new ConflictError('OAuth token refresh was invalidated; please retry')
    }
    const accessToken = token.access_token as string
    const newRefresh =
      typeof token.refresh_token === 'string' && token.refresh_token ? token.refresh_token : null
    const tokenType = sanitizeOAuthTokenType(token.token_type ?? conn.token_type)
    const scope = typeof token.scope === 'string' && token.scope ? token.scope : conn.scope
    const expiresIn =
      typeof token.expires_in === 'number' && Number.isFinite(token.expires_in) && token.expires_in > 0
        ? token.expires_in
        : null
    const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null
    const now = nowIso()

    const accessCipher = sealOAuthUserToken(
      accessToken,
      input.orgId,
      input.appId,
      input.userId,
      'access_token',
    )
    const refreshCipher = newRefresh
      ? sealOAuthUserToken(newRefresh, input.orgId, input.appId, input.userId, 'refresh_token')
      : refreshNeedsAadUpgrade
        ? sealOAuthUserToken(refreshToken, input.orgId, input.appId, input.userId, 'refresh_token')
        : null

    await withTransaction(db, async (tx) => {
      const currentApp = await tx.get<
        Pick<
          OAuthConnectorAppRow,
          'id' | 'org_id' | 'provider' | 'authorization_url' | 'token_url' | 'client_id' | 'scopes_json' | 'mcp_url' | 'enabled'
        >
      >(
        `SELECT id, org_id, provider, authorization_url, token_url, client_id, scopes_json, mcp_url, enabled
           FROM oauth_connector_apps
          WHERE id = $1 AND org_id = $2
            FOR UPDATE`,
        [input.appId, input.orgId],
      )
      if (oauthRefreshEpoch !== startEpoch) {
        throw new ConflictError('OAuth token refresh was invalidated; please retry')
      }
      if (
        !currentApp ||
        Number(currentApp.enabled) !== 1 ||
        computeOAuthAppIdentityHash(currentApp) !== appIdentityHash
      ) {
        throw new ConflictError(
          'OAuth connector app changed or was disabled during token refresh; please reconnect',
        )
      }
      const updated = await tx.run(
        `UPDATE oauth_user_connections
            SET access_token_ciphertext = $1,
                refresh_token_ciphertext = COALESCE($2, refresh_token_ciphertext),
                token_type = $3,
                scope = $4,
                expires_at = $5,
                updated_at = $6
          WHERE org_id = $7 AND app_id = $8 AND user_id = $9`,
        [
          accessCipher,
          refreshCipher,
          tokenType,
          scope,
          expiresAt,
          now,
          input.orgId,
          input.appId,
          input.userId,
        ],
      )
      if (updated === 0) {
        throw new ConflictError('OAuth connection was removed during token refresh')
      }
    })
    return { accessToken, tokenType, expiresAt }
  })().finally(() => {
    if (inFlightRefreshes.get(refreshKey) === refreshPromise) {
      inFlightRefreshes.delete(refreshKey)
    }
  })

  inFlightRefreshes.set(refreshKey, refreshPromise)
  return refreshPromise
}

/** Clear pending states (test helper). */
export function resetPendingOAuthStates(): void {
  pendingStates.clear()
}
