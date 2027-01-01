/**
 * OAuth 2.0 Device Authorization Grant (RFC 8628) for GitHub connectors.
 *
 * Lets members sign into GitHub with an 8-character one-time code and zero
 * personal access tokens or redirect callback URLs (works identically over
 * localhost, LAN, Tailscale, Cloudflare Tunnel, and mobile browsers).
 * Requires only a public GitHub OAuth App `client_id` with Device Flow enabled.
 */
import { randomBytes } from 'node:crypto'
import { nowIso, withTransaction, type Db } from './db.js'
import {
  computeOAuthAppIdentityHash,
  getOAuthRefreshEpoch,
  parseOAuthScopes,
  sanitizeOAuthTokenType,
  sealOAuthUserToken,
  type OAuthConnectorAppRow,
} from './oauth-connectors.js'
import { SsrfBlockedError, ssrfSafeFetch, validateOutboundUrl, type DnsLookupFn } from './ssrf.js'
import { BadRequestError, ConflictError, HttpError, NotFoundError } from './tenancy.js'

export const GITHUB_DEVICE_CLIENT_ID_ENV = 'MOREHELM_GITHUB_DEVICE_CLIENT_ID'
export const GITHUB_DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
const MAX_PENDING_DEVICE_FLOWS = 500

interface PendingDeviceFlow {
  orgId: string
  userId: string
  appId: string
  appIdentityHash: string
  startEpoch: number
  deviceCode: string
  clientId: string
  tokenUrl: string
  intervalSec: number
  expiresAt: number
  nextPollAt: number
}

const pendingDeviceFlows = new Map<string, PendingDeviceFlow>()

export function resetPendingOAuthDeviceFlows(): void {
  pendingDeviceFlows.clear()
}

function pruneExpiredDeviceFlows(now: number): void {
  const currentEpoch = getOAuthRefreshEpoch()
  for (const [key, entry] of pendingDeviceFlows.entries()) {
    if (entry.expiresAt <= now || entry.startEpoch !== currentEpoch) {
      pendingDeviceFlows.delete(key)
    }
  }
  while (pendingDeviceFlows.size >= MAX_PENDING_DEVICE_FLOWS) {
    const oldest = pendingDeviceFlows.keys().next().value
    if (!oldest) break
    pendingDeviceFlows.delete(oldest)
  }
}

export interface StartedDeviceFlow {
  flowId: string
  userCode: string
  verificationUri: string
  expiresIn: number
  interval: number
}

export type PolledDeviceFlow =
  | { status: 'pending'; interval: number }
  | { status: 'connected'; appId: string; expiresAt: string | null; scope: string | null }
  | { status: 'denied' }
  | { status: 'expired' }

function resolveGitHubDeviceCodeUrl(tokenUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(tokenUrl)
  } catch {
    throw new BadRequestError('GitHub connector tokenUrl is invalid')
  }
  return new URL('/login/device/code', parsed.origin).toString()
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500
}

async function postDeviceForm(
  url: string,
  form: URLSearchParams,
  label: string,
  fetchFn?: typeof fetch,
  lookup?: DnsLookupFn,
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  const allowPrivate = process.env.MOREHELM_ALLOW_PRIVATE_OAUTH === '1'
  await validateOutboundUrl(url, {
    allowPrivate,
    resolveDns: true,
    failOnDnsError: true,
    label,
    ...(lookup ? { lookup } : {}),
  })
  const headers = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  }
  const response = fetchFn
    ? await fetchFn(url, { method: 'POST', headers, body: form.toString(), redirect: 'manual' })
    : await ssrfSafeFetch(url, {
        method: 'POST',
        headers,
        body: form.toString(),
        allowPrivate,
        label,
      })
  if (response.status >= 300 && response.status < 400) {
    throw new HttpError(502, `${label} attempted a redirect, which is refused`)
  }
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    if (isTransientStatus(response.status)) return { status: response.status, ok: false, body: {} }
    throw new HttpError(502, `${label} returned HTTP ${response.status} (non-JSON)`)
  }
  const body =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  return { status: response.status, ok: response.ok, body }
}

/** Initiate GitHub OAuth Device Flow; keeps `device_code` strictly server-side. */
export async function startGitHubDeviceFlow(input: {
  app: OAuthConnectorAppRow
  userId: string
  fetchFn?: typeof fetch
  lookup?: DnsLookupFn
}): Promise<StartedDeviceFlow> {
  if (input.app.provider !== 'github') {
    throw new BadRequestError('device code sign-in is only supported for GitHub connectors')
  }
  if (Number(input.app.enabled) !== 1) {
    throw new NotFoundError('OAuth connector app not found or disabled')
  }
  const deviceCodeUrl = resolveGitHubDeviceCodeUrl(input.app.token_url)
  const scopes = parseOAuthScopes(input.app.scopes_json)
  const form = new URLSearchParams({ client_id: input.app.client_id })
  if (scopes.length > 0) form.set('scope', scopes.join(' '))

  const { status, ok, body } = await postDeviceForm(
    deviceCodeUrl,
    form,
    'GitHub device authorization endpoint',
    input.fetchFn,
    input.lookup,
  )
  if (!ok || typeof body.device_code !== 'string' || typeof body.user_code !== 'string') {
    const errCode =
      typeof body.error === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.error)
        ? body.error
        : `HTTP ${status}`
    throw new HttpError(
      502,
      `GitHub device sign-in could not start (${errCode}). Verify Device Flow is enabled on your GitHub OAuth App.`,
    )
  }
  const rawVerificationUri =
    typeof body.verification_uri === 'string' ? body.verification_uri.trim() : ''
  let parsedUri: URL
  try {
    parsedUri = new URL(rawVerificationUri)
  } catch {
    throw new HttpError(502, 'GitHub returned an invalid verification URL')
  }
  const allowPrivate = process.env.MOREHELM_ALLOW_PRIVATE_OAUTH === '1'
  if (parsedUri.protocol !== 'https:' && !(allowPrivate && parsedUri.protocol === 'http:')) {
    throw new HttpError(502, 'GitHub returned a non-HTTPS verification URL')
  }

  const expiresIn =
    typeof body.expires_in === 'number' && Number.isFinite(body.expires_in)
      ? Math.max(60, Math.min(1800, Math.floor(body.expires_in)))
      : 900
  const interval =
    typeof body.interval === 'number' && Number.isFinite(body.interval)
      ? Math.max(5, Math.min(60, Math.ceil(body.interval)))
      : 5

  const now = Date.now()
  pruneExpiredDeviceFlows(now)
  const flowId = randomBytes(24).toString('base64url')
  pendingDeviceFlows.set(flowId, {
    orgId: input.app.org_id,
    userId: input.userId,
    appId: input.app.id,
    appIdentityHash: computeOAuthAppIdentityHash(input.app),
    startEpoch: getOAuthRefreshEpoch(),
    deviceCode: body.device_code,
    clientId: input.app.client_id,
    tokenUrl: input.app.token_url,
    intervalSec: interval,
    expiresAt: now + expiresIn * 1000,
    nextPollAt: now + interval * 1000,
  })
  return {
    flowId,
    userCode: body.user_code,
    verificationUri: parsedUri.toString(),
    expiresIn,
    interval,
  }
}

/** Poll GitHub's token endpoint for a pending Device Flow and seal tokens once approved. */
export async function pollGitHubDeviceFlow(
  db: Db,
  input: {
    orgId: string
    userId: string
    appId: string
    flowId: string
    fetchFn?: typeof fetch
    lookup?: DnsLookupFn
    nowMs?: number
  },
): Promise<PolledDeviceFlow> {
  const now = input.nowMs ?? Date.now()
  const entry = pendingDeviceFlows.get(input.flowId)
  if (
    !entry ||
    entry.orgId !== input.orgId ||
    entry.userId !== input.userId ||
    entry.appId !== input.appId
  ) {
    throw new NotFoundError('device sign-in session not found; start again')
  }
  if (entry.startEpoch !== getOAuthRefreshEpoch()) {
    pendingDeviceFlows.delete(input.flowId)
    throw new ConflictError('OAuth authorization was invalidated; please sign in again')
  }
  if (now >= entry.expiresAt) {
    pendingDeviceFlows.delete(input.flowId)
    return { status: 'expired' }
  }
  if (now < entry.nextPollAt) {
    return { status: 'pending', interval: entry.intervalSec }
  }
  // Claimed before anything is awaited, so an overlapping poll cannot spend the code twice.
  entry.nextPollAt = now + entry.intervalSec * 1000

  const appRow = await db.get<OAuthConnectorAppRow>(
    `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
       FROM oauth_connector_apps
      WHERE id = $1 AND org_id = $2`,
    [input.appId, input.orgId],
  )
  if (
    !appRow ||
    Number(appRow.enabled) !== 1 ||
    computeOAuthAppIdentityHash(appRow) !== entry.appIdentityHash
  ) {
    pendingDeviceFlows.delete(input.flowId)
    throw new ConflictError(
      'OAuth connector app changed or was disabled while sign-in was in progress; please reconnect',
    )
  }

  const form = new URLSearchParams({
    client_id: entry.clientId,
    device_code: entry.deviceCode,
    grant_type: GITHUB_DEVICE_GRANT_TYPE,
  })
  const answer = await postDeviceForm(
    entry.tokenUrl,
    form,
    'GitHub OAuth token endpoint',
    input.fetchFn,
    input.lookup,
  ).catch((err: unknown) => {
    const refused = err instanceof HttpError && !(err instanceof SsrfBlockedError && err.code === 'dns_failure')
    if (refused) throw err
    return null
  })
  // An outage says nothing about the code the person may be typing in right now:
  // keep it and ask again (RFC 8628, section 3.5).
  if (!answer || isTransientStatus(answer.status)) {
    return { status: 'pending', interval: entry.intervalSec }
  }
  const { status, ok, body } = answer

  const errCode = typeof body.error === 'string' ? body.error : ''
  if (errCode === 'authorization_pending') {
    return { status: 'pending', interval: entry.intervalSec }
  }
  if (errCode === 'slow_down') {
    entry.intervalSec = Math.min(60, entry.intervalSec + 5)
    entry.nextPollAt = now + entry.intervalSec * 1000
    return { status: 'pending', interval: entry.intervalSec }
  }
  if (errCode === 'expired_token') {
    pendingDeviceFlows.delete(input.flowId)
    return { status: 'expired' }
  }
  if (errCode === 'access_denied') {
    pendingDeviceFlows.delete(input.flowId)
    return { status: 'denied' }
  }
  if (!ok || typeof body.access_token !== 'string' || !body.access_token) {
    pendingDeviceFlows.delete(input.flowId)
    const safeErr = /^[A-Za-z0-9_-]{1,64}$/.test(errCode) ? errCode : `HTTP ${status}`
    throw new HttpError(502, `GitHub device token exchange failed (${safeErr})`)
  }

  const accessToken = body.access_token
  const refreshToken =
    typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null
  const tokenType = sanitizeOAuthTokenType(body.token_type)
  const scope = typeof body.scope === 'string' && body.scope ? body.scope : null
  const expiresIn =
    typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0
      ? body.expires_in
      : null
  const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null
  const savedAt = nowIso()

  const accessCipher = sealOAuthUserToken(
    accessToken,
    appRow.org_id,
    appRow.id,
    input.userId,
    'access_token',
  )
  const refreshCipher = refreshToken
    ? sealOAuthUserToken(refreshToken, appRow.org_id, appRow.id, input.userId, 'refresh_token')
    : null

  await withTransaction(db, async (tx) => {
    const locked = await tx.get<
      Pick<
        OAuthConnectorAppRow,
        'id' | 'org_id' | 'provider' | 'authorization_url' | 'token_url' | 'client_id' | 'scopes_json' | 'mcp_url' | 'enabled'
      >
    >(
      `SELECT id, org_id, provider, authorization_url, token_url, client_id, scopes_json, mcp_url, enabled
         FROM oauth_connector_apps
        WHERE id = $1 AND org_id = $2
          FOR UPDATE`,
      [appRow.id, appRow.org_id],
    )
    if (getOAuthRefreshEpoch() !== entry.startEpoch) {
      throw new ConflictError('OAuth authorization was invalidated; please reconnect')
    }
    if (
      !locked ||
      Number(locked.enabled) !== 1 ||
      computeOAuthAppIdentityHash(locked) !== entry.appIdentityHash
    ) {
      throw new ConflictError(
        'OAuth connector app changed or was disabled while sign-in was in progress; please reconnect',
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
        appRow.org_id,
        appRow.id,
        input.userId,
        accessCipher,
        refreshCipher,
        tokenType,
        scope,
        expiresAt,
        savedAt,
      ],
    )
  })

  pendingDeviceFlows.delete(input.flowId)
  return { status: 'connected', appId: appRow.id, expiresAt, scope }
}
