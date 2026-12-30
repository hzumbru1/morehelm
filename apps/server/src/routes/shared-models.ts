/**
 * Org-shared models, workspace groups, and hub-terminated OpenAI-compatible
 * model proxy routes (schema v54).
 *
 * Management routes (session-authenticated):
 *   GET    /api/shared-models                 — list shared endpoints (admins see all; members see enabled+authorized)
 *   PUT    /api/shared-models/:slug           — create/update shared endpoint (org owners/admins)
 *   DELETE /api/shared-models/:slug           — delete shared endpoint (org owners/admins)
 *   POST   /api/shared-models/:slug/discover  — probe upstream models & optionally store them (org owners/admins)
 *
 * Workspace groups (manual groups stored in `scim_groups` alongside SCIM groups):
 *   GET    /api/org/groups                    — list org groups & members (org owners/admins)
 *   POST   /api/org/groups                    — create manual workspace group (org owners/admins)
 *   PUT    /api/org/groups/:id/members        — set manual group members (org owners/admins)
 *   DELETE /api/org/groups/:id                — delete manual group (org owners/admins)
 *
 * Hub-terminated OpenAI-compatible model proxy (run-scoped bearer grant):
 *   GET    /api/shared-models/:slug/v1/models
 *   POST   /api/shared-models/:slug/v1/chat/completions
 *   POST   /api/shared-models/:slug/v1/responses
 */
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { OrgGroup, OrgSharedModel, Role } from '@morehelm/shared'
import type { Db } from '../db.js'
import { newId, nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { hasPendingRecovery } from '../account-recovery.js'
import {
  hasAcceptedCurrentTerms,
  legalAcceptanceEnforcedByDefault,
} from '../legal-acceptance.js'
import {
  isLocalProviderKind,
  localProviderOpenAiBaseUrl,
  localProviderOrigin,
  normalizeLocalProviderBaseUrl,
  parseLocalProviderModels,
  probeLocalEndpoint,
} from '../local-providers.js'
import { MAX_CREDENTIAL_SECRET_LENGTH } from '../providers.js'
import { FixedWindowRateLimiter, RATE_LIMITED_ERROR } from '../rate-limit.js'
import {
  MAX_SHARED_MODEL_NAME_LENGTH,
  MAX_SHARED_MODELS_PER_ORG,
  SHARED_MODEL_PROXY_BASE_PATH,
  classifySharedModelUpstreamError,
  createSharedModelFailureTracker,
  evaluateUnslothCatalogResponse,
  evaluateUnslothLoadedModelsResponse,
  isSharedModelSlug,
  isSharedModelVisibility,
  isUserAuthorizedForSharedModel,
  listUserGroupIds,
  loadOrgSharedModelBySlug,
  loadOrgSharedModels,
  openSharedModelApiKey,
  parseAllowedGroupIdsInput,
  parseStoredAllowedGroupIds,
  parseStoredSharedModels,
  revokeSharedModelGrantsForEndpoint,
  revokeSharedModelGrantsForOrg,
  revokeSharedModelGrantsForUser,
  rowToOrgSharedModel,
  sealSharedModelApiKey,
  sharedModelProviderId,
  sharedModelUnavailableErrorBody,
  stripEnableToolsFromBody,
  unslothModelNotLoadedErrorBody,
  type OrgSharedModelRow,
  type SharedModelProxyGrant,
  type SharedModelProxyRegistry,
} from '../shared-models.js'
import {
  SsrfBlockedError,
  SsrfRedirectError,
  isOutboundConnectFailure,
  outboundConnectAttemptMs,
  outboundConnectTimeoutError,
  ssrfSafeFetch,
  validateOutboundUrl,
  type DnsLookupFn,
  type ResolvedAddress,
  type ValidatedOutboundUrl,
} from '../ssrf.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'

const MAX_GROUP_NAME_LENGTH = 120
const MAX_GROUP_MEMBERS_PER_REQUEST = 500
const MAX_PROXY_REQUEST_BYTES = 4 * 1024 * 1024
const MAX_PROXY_RESPONSE_BYTES = 32 * 1024 * 1024
const PROXY_STREAM_TIMEOUT_MS = 10 * 60_000
const PROXY_MODELS_TIMEOUT_MS = 15_000
const UNSLOTH_PREFLIGHT_TIMEOUT_MS = 2_000
const UNSLOTH_PREFLIGHT_MAX_BYTES = 1024 * 1024

class SharedModelCircuitTrippedError extends Error {
  constructor() {
    super('shared model upstream circuit tripped')
    this.name = 'SharedModelCircuitTrippedError'
  }
}

class SharedModelUpstreamStatusError extends Error {
  constructor(readonly status: number) {
    super(`shared model upstream answered HTTP ${status}`)
    this.name = 'SharedModelUpstreamStatusError'
  }
}

const ALLOWED_UPSTREAM_RESPONSE_HEADERS = new Set([
  'content-type',
  'x-request-id',
  'openai-version',
  'openai-processing-ms',
])

export interface SharedModelRouteOptions {
  enforceLegalAcceptance?: boolean
  lookup?: DnsLookupFn
  fetchFn?: typeof fetch
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isOrgAdmin(role: Role): boolean {
  return role === 'owner' || role === 'admin'
}

function requireOrgAdmin(role: Role, message: string): void {
  if (!isOrgAdmin(role)) throw new ForbiddenError(message)
}

function paramValue(params: unknown, key: string): string {
  const value = asRecord(params)[key]
  return typeof value === 'string' ? value.trim() : ''
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505'
}

/** Linear-time Bearer token extraction (no backtracking regex). */
function readBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization
  if (typeof header !== 'string') return null
  const trimmed = header.trim()
  if (trimmed.length <= 7 || trimmed.slice(0, 6).toLowerCase() !== 'bearer') return null
  const sep = trimmed.charCodeAt(6)
  if (sep !== 32 && sep !== 9) return null
  const token = trimmed.slice(7).trim()
  if (!token || /\s/.test(token)) return null
  return token
}

function parseSlugParam(request: FastifyRequest): string {
  const slug = paramValue(request.params, 'slug').toLowerCase()
  if (!isSharedModelSlug(slug)) {
    throw new BadRequestError(
      'slug must be 1–48 lowercase letters, digits, or dashes (starting with a letter or digit)',
    )
  }
  return slug
}

function parseApiKeyUpdate(value: unknown):
  | { kind: 'keep' }
  | { kind: 'clear' }
  | { kind: 'set'; value: string } {
  if (value === undefined) return { kind: 'keep' }
  if (value === null) return { kind: 'clear' }
  if (typeof value !== 'string') {
    throw new BadRequestError('apiKey must be a string or null')
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) return { kind: 'clear' }
  if (trimmed.length > MAX_CREDENTIAL_SECRET_LENGTH) {
    throw new BadRequestError(`apiKey exceeds ${MAX_CREDENTIAL_SECRET_LENGTH} characters`)
  }
  return { kind: 'set', value: trimmed }
}

function parseMemberUserIdsInput(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new BadRequestError('memberUserIds must be an array of user ids')
  }
  if (raw.length > MAX_GROUP_MEMBERS_PER_REQUEST) {
    throw new BadRequestError(`a group cannot assign more than ${MAX_GROUP_MEMBERS_PER_REQUEST} members at once`)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new BadRequestError('memberUserIds must contain non-empty user id strings')
    }
    const clean = item.trim()
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

async function assertOrgGroupIdsExist(db: Db, orgId: string, groupIds: string[]): Promise<void> {
  if (groupIds.length === 0) return
  const rows = await db.all<{ id: string }>(
    'SELECT id FROM scim_groups WHERE org_id = $1',
    [orgId],
  )
  const existing = new Set(rows.map((r) => r.id))
  for (const id of groupIds) {
    if (!existing.has(id)) {
      throw new BadRequestError(`unknown workspace group id: ${id}`)
    }
  }
}

async function assertOrgMemberUserIdsExist(
  db: Db,
  orgId: string,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) return
  const rows = await db.all<{ user_id: string }>(
    'SELECT user_id FROM memberships WHERE org_id = $1',
    [orgId],
  )
  const existing = new Set(rows.map((r) => r.user_id))
  for (const id of userIds) {
    if (!existing.has(id)) {
      throw new BadRequestError(`user "${id}" is not a member of this workspace`)
    }
  }
}

async function listOrgGroupsWithMembers(db: Db, orgId: string): Promise<OrgGroup[]> {
  const [groups, memberships] = await Promise.all([
    db.all<{
      id: string
      org_id: string
      display_name: string
      external_id: string | null
      mapped_role: string | null
      created_at: string
      updated_at: string
    }>(
      `SELECT id, org_id, display_name, external_id, mapped_role, created_at, updated_at
         FROM scim_groups
        WHERE org_id = $1
        ORDER BY lower(display_name) ASC, id ASC`,
      [orgId],
    ),
    db.all<{ group_id: string; user_id: string }>(
      `SELECT group_id, user_id
         FROM scim_group_members
        WHERE org_id = $1
        ORDER BY added_at ASC, user_id ASC`,
      [orgId],
    ),
  ])
  const membersByGroup = new Map<string, string[]>()
  for (const row of memberships) {
    const list = membersByGroup.get(row.group_id) ?? []
    list.push(row.user_id)
    membersByGroup.set(row.group_id, list)
  }
  return groups.map((group) => ({
    id: group.id,
    orgId: group.org_id,
    displayName: group.display_name,
    externalId: group.external_id,
    mappedRole:
      group.mapped_role === 'owner' || group.mapped_role === 'admin' || group.mapped_role === 'member'
        ? group.mapped_role
        : null,
    memberUserIds: membersByGroup.get(group.id) ?? [],
    createdAt: group.created_at,
    updatedAt: group.updated_at,
  }))
}

interface LiveProxyAuthResult {
  ok: true
  row: OrgSharedModelRow
  grant: SharedModelProxyGrant
}

type LiveProxyCheck =
  | LiveProxyAuthResult
  | { ok: false; status: number; error: string }

async function authorizeLiveSharedModelProxyRequest(
  db: Db,
  registry: SharedModelProxyRegistry,
  request: FastifyRequest,
  slug: string,
  enforceLegalAcceptance: boolean,
  limiter: FixedWindowRateLimiter,
): Promise<LiveProxyCheck> {
  const ip = typeof request.ip === 'string' && request.ip.trim().length > 0 ? request.ip.trim() : 'unknown'
  const ipDecision = limiter.check(`ip:${ip}|shared-model-proxy`)
  if (!ipDecision.allowed) {
    return { ok: false, status: 429, error: RATE_LIMITED_ERROR }
  }
  const token = readBearerToken(request)
  if (!token) {
    return { ok: false, status: 401, error: 'missing shared model proxy bearer grant' }
  }
  const grant = registry.resolveGrant(token)
  if (!grant || grant.slug !== slug) {
    return { ok: false, status: 401, error: 'invalid or expired shared model proxy grant' }
  }
  const userDecision = limiter.check(`user:${grant.userId}|shared-model-proxy`)
  if (!userDecision.allowed) {
    return { ok: false, status: 429, error: RATE_LIMITED_ERROR }
  }
  const membership = await db.get<{ role: string }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
    [grant.orgId, grant.userId],
  )
  if (!membership) {
    registry.revokeGrant(token)
    return { ok: false, status: 403, error: 'workspace membership is no longer active' }
  }
  if (await hasPendingRecovery(db, grant.userId)) {
    registry.revokeGrant(token)
    return { ok: false, status: 403, error: 'account has a pending recovery hold' }
  }
  if (enforceLegalAcceptance && !(await hasAcceptedCurrentTerms(db, grant.userId))) {
    registry.revokeGrant(token)
    return { ok: false, status: 403, error: 'current terms acceptance is required' }
  }
  const row = await loadOrgSharedModelBySlug(db, grant.orgId, grant.slug)
  if (!row) {
    registry.revokeGrant(token)
    return { ok: false, status: 403, error: 'shared model endpoint is no longer available' }
  }
  const groupIds = await listUserGroupIds(db, grant.orgId, grant.userId)
  if (!isUserAuthorizedForSharedModel(row, groupIds)) {
    registry.revokeGrant(token)
    return { ok: false, status: 403, error: 'account is no longer authorized for this shared model endpoint' }
  }
  return { ok: true, row, grant }
}

/**
 * Stream an outbound HTTP(S) request directly to `reply.raw` with DNS pinning,
 * `agent: false`, 3xx redirect refusal, byte cap, and disconnect propagation.
 */
async function streamPinnedUpstreamResponse(input: {
  validated: ValidatedOutboundUrl
  method: 'GET' | 'POST'
  headers: Record<string, string>
  bodyBuf?: Buffer
  timeoutMs: number
  request: FastifyRequest
  reply: FastifyReply
  onUpstreamStatus?: (status: number) => 'continue' | 'trip_unavailable'
}): Promise<void> {
  const { validated, method, headers, bodyBuf, timeoutMs, request, reply, onUpstreamStatus } = input
  const { url, host } = validated
  const isHttps = url.protocol === 'https:'
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null

  for (const [index, pinned] of validated.addresses.entries()) {
    const remainingMs = deadline - Date.now()
    if (index > 0 && remainingMs <= 0) break
    const progress = { connected: false, sawResponse: false }
    try {
      await streamAttempt(pinned, progress, {
        remainingMs: Math.max(1, remainingMs),
        addressesLeft: validated.addresses.length - index,
      })
      return
    } catch (err) {
      lastError = err
      if (
        progress.connected ||
        progress.sawResponse ||
        !isOutboundConnectFailure(err) ||
        Date.now() >= deadline
      ) {
        throw err
      }
    }
  }
  throw lastError ?? new SsrfBlockedError('upstream shared model endpoint could not connect')

  async function streamAttempt(
    pinned: ResolvedAddress,
    progress: { connected: boolean; sawResponse: boolean },
    attempt: { remainingMs: number; addressesLeft: number },
  ): Promise<void> {
    const pinnedLookup: http.RequestOptions['lookup'] = (_hostname, lookupOpts, callback) => {
      const cb = typeof lookupOpts === 'function' ? lookupOpts : callback
      if (lookupOpts && typeof lookupOpts === 'object' && 'all' in lookupOpts && lookupOpts.all) {
        ;(cb as unknown as (err: null, addrs: ResolvedAddress[]) => void)(null, [pinned])
      } else {
        ;(cb as unknown as (err: null, address: string, family: number) => void)(
          null,
          pinned.address,
          pinned.family,
        )
      }
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let connectTimer: ReturnType<typeof setTimeout> | undefined
      let clientClosed = false
      let upstreamRes: http.IncomingMessage | null = null

      const finish = (err?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(connectTimer)
        reply.raw.off('close', onClientDisconnect)
        request.raw.off('aborted', onClientDisconnect)
        if (err) reject(err)
        else resolve()
      }

      if (reply.raw.destroyed || request.raw.aborted) {
        clientClosed = true
        finish()
        return
      }

      const reqHeaders: Record<string, string> = {
        ...headers,
        host: url.host,
      }
      if (bodyBuf !== undefined) {
        reqHeaders['content-length'] = String(bodyBuf.length)
      }

      const reqOptions: https.RequestOptions = {
        protocol: url.protocol,
        hostname: host,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        lookup: pinnedLookup,
        agent: false,
        ...(isHttps && isIP(host) === 0 ? { servername: host } : {}),
      }

      const requester = isHttps ? https.request : http.request
      const req = requester(reqOptions, (res) => {
        upstreamRes = res
        progress.sawResponse = true
        if (clientClosed || reply.raw.destroyed || request.raw.aborted) {
          res.destroy()
          req.destroy()
          finish()
          return
        }
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400) {
          const location = typeof res.headers.location === 'string' ? res.headers.location : null
          res.destroy()
          req.destroy()
          finish(new SsrfRedirectError(status, location))
          return
        }
        if (status < 200 || status > 599) {
          res.destroy()
          req.destroy()
          finish(new Error(`upstream model server returned invalid HTTP status ${status}`))
          return
        }
        if (onUpstreamStatus?.(status) === 'trip_unavailable') {
          res.destroy()
          req.destroy()
          finish(new SharedModelCircuitTrippedError())
          return
        }
        const outHeaders: Record<string, string> = {
          'cache-control': 'no-store',
        }
        for (const [k, v] of Object.entries(res.headers)) {
          const lower = k.toLowerCase()
          if (!ALLOWED_UPSTREAM_RESPONSE_HEADERS.has(lower)) continue
          if (typeof v === 'string') outHeaders[lower] = v
          else if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'string') {
            outHeaders[lower] = v.join(', ')
          }
        }
        if (!outHeaders['content-type']) {
          outHeaders['content-type'] = 'application/json; charset=utf-8'
        }
        if (outHeaders['content-type'].toLowerCase().includes('text/event-stream')) {
          outHeaders['x-accel-buffering'] = 'no'
        }

        reply.hijack()
        reply.raw.writeHead(status, outHeaders)
        let bytes = 0
        res.on('data', (chunk: Buffer) => {
          if (clientClosed || reply.raw.destroyed) {
            res.destroy()
            req.destroy()
            finish()
            return
          }
          bytes += chunk.length
          if (bytes > MAX_PROXY_RESPONSE_BYTES) {
            res.destroy()
            req.destroy()
            if (!reply.raw.writableEnded) reply.raw.end()
            finish()
            return
          }
          if (!reply.raw.writableEnded) {
            reply.raw.write(chunk)
          }
        })
        res.on('end', () => {
          if (!reply.raw.writableEnded) reply.raw.end()
          finish()
        })
        res.on('error', (err) => {
          if (!reply.raw.writableEnded) reply.raw.end()
          finish(clientClosed ? undefined : err)
        })
      })

      const onClientDisconnect = () => {
        if (reply.raw.writableFinished) return
        clientClosed = true
        upstreamRes?.destroy()
        req.destroy()
        finish()
      }
      reply.raw.on('close', onClientDisconnect)
      request.raw.on('aborted', onClientDisconnect)

      timer = setTimeout(() => {
        req.destroy(new Error(`shared model request timed out after ${timeoutMs}ms`))
      }, attempt.remainingMs)
      timer.unref?.()

      const connectMs = outboundConnectAttemptMs(attempt.remainingMs, attempt.addressesLeft)
      if (connectMs !== null) {
        connectTimer = setTimeout(() => {
          req.destroy(outboundConnectTimeoutError())
        }, connectMs)
        connectTimer.unref?.()
      }

      req.on('socket', (sock) => {
        const connected = () => {
          progress.connected = true
          clearTimeout(connectTimer)
        }
        if (!sock.connecting && !sock.destroyed) connected()
        else {
          sock.once('connect', connected)
          sock.once('secureConnect', connected)
        }
      })

      req.on('error', (err) => {
        if (progress.sawResponse) {
          if (!reply.raw.writableEnded) reply.raw.end()
          finish()
        } else {
          finish(err)
        }
      })

      if (bodyBuf !== undefined) req.write(bodyBuf)
      req.end()
    })
  }
}

export function registerSharedModelRoutes(
  app: FastifyInstance,
  db: Db,
  registry: SharedModelProxyRegistry,
  options: SharedModelRouteOptions = {},
): void {
  const enforceLegalAcceptance =
    options.enforceLegalAcceptance ?? legalAcceptanceEnforcedByDefault()
  const proxyLimiter = new FixedWindowRateLimiter({ max: 240, windowMs: 60_000 })
  const failureTracker = createSharedModelFailureTracker()

  async function fetchUnslothPreflightJson(
    url: string,
    validated: ValidatedOutboundUrl,
    apiKey: string | null,
  ): Promise<{ status: number; body: Record<string, unknown> | null }> {
    if (new URL(url).origin !== validated.url.origin) {
      throw new SsrfBlockedError('shared model preflight left the entered origin')
    }
    const headers: Record<string, string> = { accept: 'application/json' }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const res = options.fetchFn
      ? await options.fetchFn(url, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: AbortSignal.timeout(UNSLOTH_PREFLIGHT_TIMEOUT_MS),
        })
      : await ssrfSafeFetch(url, {
          method: 'GET',
          headers,
          timeoutMs: UNSLOTH_PREFLIGHT_TIMEOUT_MS,
          policy: 'device',
          requireHttps: false,
          label: 'shared model upstream URL',
          lookup: async () => validated.addresses,
          maxResponseBytes: UNSLOTH_PREFLIGHT_MAX_BYTES,
        })
    if (res.status >= 300 && res.status < 400) {
      throw new SsrfRedirectError(res.status, res.headers.get('location'))
    }
    if (res.status !== 200) {
      return { status: res.status, body: null }
    }
    const text = await res.text()
    try {
      const parsed = JSON.parse(text) as unknown
      return {
        status: res.status,
        body:
          parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null,
      }
    } catch {
      return { status: res.status, body: null }
    }
  }

  /**
   * Non-loading preflight for Unsloth Studio endpoints before POSTing a prompt:
   * checks `GET /api/inference/loaded-models` (zero disk scan, instant) and
   * falls back to `GET /v1/models` so background runs never silently respawn an
   * ejected model into VRAM while still allowing loaded local models and
   * forwarded connected cloud models.
   */
  async function checkUnslothModelLoaded(
    row: OrgSharedModelRow,
    validated: ValidatedOutboundUrl,
    apiKey: string | null,
    requestedModel?: string,
  ): Promise<{ ok: true } | { ok: false; otherModelsLoaded: boolean }> {
    const origin = localProviderOrigin(row.base_url)
    let loadedModelsConfirmedEmpty = false
    let otherModelsLoaded = false

    const loadedRes = await fetchUnslothPreflightJson(
      `${origin}/api/inference/loaded-models`,
      validated,
      apiKey,
    )
    if (loadedRes.status === 502 || loadedRes.status === 503) {
      throw new SharedModelUpstreamStatusError(loadedRes.status)
    }
    if (loadedRes.status === 200 && loadedRes.body && Array.isArray(loadedRes.body.data)) {
      const verdict = evaluateUnslothLoadedModelsResponse(loadedRes.body.data, requestedModel)
      if (verdict === 'loaded') return { ok: true }
      if (verdict === 'empty') {
        if (!requestedModel) return { ok: false, otherModelsLoaded: false }
        loadedModelsConfirmedEmpty = true
      } else {
        otherModelsLoaded = true
      }
    }

    const catalogRes = await fetchUnslothPreflightJson(
      `${localProviderOpenAiBaseUrl(row.base_url)}/models`,
      validated,
      apiKey,
    )
    if (catalogRes.status === 502 || catalogRes.status === 503) {
      throw new SharedModelUpstreamStatusError(catalogRes.status)
    }
    if (catalogRes.status === 200 && catalogRes.body && Array.isArray(catalogRes.body.data)) {
      const verdict = evaluateUnslothCatalogResponse(
        catalogRes.body.data,
        requestedModel,
        loadedModelsConfirmedEmpty,
      )
      if (verdict === 'not_loaded') {
        return { ok: false, otherModelsLoaded }
      }
    }
    return { ok: true }
  }

  /* ----------------------------------------------------------------------- */
  /* Shared model catalog & admin management                                 */
  /* ----------------------------------------------------------------------- */

  app.get('/api/shared-models', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const admin = isOrgAdmin(session.role)
      const rows = await loadOrgSharedModels(db, session.org.id)
      let visibleRows = rows
      if (!admin) {
        const groupIds = await listUserGroupIds(db, session.org.id, session.user.id)
        visibleRows = rows.filter((row) => isUserAuthorizedForSharedModel(row, groupIds))
      }
      const models: OrgSharedModel[] = visibleRows.map((row) =>
        rowToOrgSharedModel(row, { includeAdminFields: admin }),
      )
      return reply.send({ models, canManage: admin })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/shared-models/:slug', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgAdmin(session.role, 'only workspace owners and admins can configure shared models')
      const slug = parseSlugParam(request)
      const body = asRecord(request.body)

      const rawName = typeof body.name === 'string' ? body.name.trim() : ''
      if (rawName.length === 0 || rawName.length > MAX_SHARED_MODEL_NAME_LENGTH) {
        throw new BadRequestError(`name must be 1–${MAX_SHARED_MODEL_NAME_LENGTH} characters`)
      }
      if (!isLocalProviderKind(body.kind)) {
        throw new BadRequestError('kind must be one of ollama, lmstudio, vllm, unsloth, or custom')
      }
      const kind = body.kind

      const baseUrl = normalizeLocalProviderBaseUrl(body.baseUrl)
      if (!baseUrl) {
        throw new BadRequestError('baseUrl must be a valid http(s) URL without credentials, query, or fragment')
      }
      try {
        await validateOutboundUrl(baseUrl, {
          policy: 'device',
          requireHttps: false,
          resolveDns: false,
          label: 'shared model baseUrl',
        })
      } catch (err) {
        if (err instanceof SsrfBlockedError) throw new BadRequestError(err.message)
        throw err
      }

      const rawModels = body.models === undefined ? [] : body.models
      const models = parseLocalProviderModels(rawModels)
      if (models === null) {
        throw new BadRequestError('models must be an array of valid model ids')
      }

      const visibility = body.visibility === undefined ? 'all' : body.visibility
      if (!isSharedModelVisibility(visibility)) {
        throw new BadRequestError('visibility must be "all" or "groups"')
      }
      const allowedGroupIds =
        visibility === 'groups' ? parseAllowedGroupIdsInput(body.allowedGroupIds) : []
      if (visibility === 'groups') {
        await assertOrgGroupIdsExist(db, session.org.id, allowedGroupIds)
      }

      const enabled = body.enabled === undefined ? true : Boolean(body.enabled)
      const apiKeyUpdate = parseApiKeyUpdate(body.apiKey)
      const existing = await loadOrgSharedModelBySlug(db, session.org.id, slug)

      if (!existing) {
        const countRow = await db.get<{ cnt: number | string }>(
          'SELECT COUNT(*) AS cnt FROM org_shared_models WHERE org_id = $1',
          [session.org.id],
        )
        if (Number(countRow?.cnt ?? 0) >= MAX_SHARED_MODELS_PER_ORG) {
          throw new BadRequestError(
            `at most ${MAX_SHARED_MODELS_PER_ORG} shared model endpoints can be configured per workspace`,
          )
        }
      }

      const destinationChanged =
        existing !== undefined &&
        ((normalizeLocalProviderBaseUrl(existing.base_url) ?? existing.base_url) !== baseUrl ||
          existing.kind !== kind)

      let apiKeyCiphertext: string | null = existing?.api_key_ciphertext ?? null
      if (apiKeyUpdate.kind === 'clear') {
        apiKeyCiphertext = null
      } else if (apiKeyUpdate.kind === 'set') {
        apiKeyCiphertext = sealSharedModelApiKey(session.org.id, slug, apiKeyUpdate.value)
      } else if (destinationChanged) {
        // Clear stored write-only secret when redirecting to a different baseUrl or provider kind.
        apiKeyCiphertext = null
      }

      const now = nowIso()
      const id = existing?.id ?? newId()
      const createdAt = existing?.created_at ?? now

      if (existing) {
        await db.run(
          `UPDATE org_shared_models
              SET name = $1, kind = $2, base_url = $3, models_json = $4,
                  api_key_ciphertext = $5, visibility = $6, allowed_group_ids_json = $7,
                  enabled = $8, updated_at = $9
            WHERE org_id = $10 AND slug = $11`,
          [
            rawName,
            kind,
            baseUrl,
            JSON.stringify(models),
            apiKeyCiphertext,
            visibility,
            JSON.stringify(allowedGroupIds),
            enabled ? 1 : 0,
            now,
            session.org.id,
            slug,
          ],
        )
      } else {
        await db.run(
          `INSERT INTO org_shared_models (
             id, org_id, slug, name, kind, base_url, models_json, api_key_ciphertext,
             visibility, allowed_group_ids_json, enabled, created_by, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [
            id,
            session.org.id,
            slug,
            rawName,
            kind,
            baseUrl,
            JSON.stringify(models),
            apiKeyCiphertext,
            visibility,
            JSON.stringify(allowedGroupIds),
            enabled ? 1 : 0,
            session.user.id,
            createdAt,
            now,
          ],
        )
      }

      registry.revokeForEndpoint(session.org.id, slug)
      revokeSharedModelGrantsForEndpoint(session.org.id, slug)
      failureTracker.clearEndpoint(session.org.id, slug)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.sharedModelSet,
        targetType: 'shared_model',
        targetId: slug,
        metadata: {
          slug,
          kind,
          visibility,
          allowedGroupCount: allowedGroupIds.length,
          modelCount: models.length,
          hasApiKey: apiKeyCiphertext !== null,
          enabled,
        },
        ip: clientIp(request),
      })

      const saved = await loadOrgSharedModelBySlug(db, session.org.id, slug)
      return reply.send({
        model: rowToOrgSharedModel(saved!, { includeAdminFields: true }),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/shared-models/:slug', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgAdmin(session.role, 'only workspace owners and admins can delete shared models')
      const slug = parseSlugParam(request)
      const deleted = await db.run(
        'DELETE FROM org_shared_models WHERE org_id = $1 AND slug = $2',
        [session.org.id, slug],
      )
      if (deleted === 0) throw new NotFoundError('shared model endpoint not found')

      registry.revokeForEndpoint(session.org.id, slug)
      revokeSharedModelGrantsForEndpoint(session.org.id, slug)
      failureTracker.clearEndpoint(session.org.id, slug)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.sharedModelDelete,
        targetType: 'shared_model',
        targetId: slug,
        metadata: { slug },
        ip: clientIp(request),
      })

      return reply.send({ ok: true, slug })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    '/api/shared-models/:slug/discover',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireOrgAdmin(session.role, 'only workspace owners and admins can probe shared models')
        const slug = parseSlugParam(request)
        const row = await loadOrgSharedModelBySlug(db, session.org.id, slug)
        if (!row) throw new NotFoundError('shared model endpoint not found')
        const body = asRecord(request.body)
        const save = body.save !== false
        const kind = isLocalProviderKind(row.kind) ? row.kind : 'custom'
        const providerId = sharedModelProviderId(row.slug)
        const apiKey = openSharedModelApiKey(session.org.id, row.slug, row.api_key_ciphertext)
        try {
          const probed = await probeLocalEndpoint(kind, providerId, row.base_url, {
            apiKey: apiKey ?? undefined,
            lookup: options.lookup,
          })
          const prefix = `${providerId}/`
          const bareIds = probed.models
            .map((m) => (m.id.startsWith(prefix) ? m.id.slice(prefix.length) : m.id))
            .filter((id) => id.length > 0)
          if (save && bareIds.length > 0) {
            await db.run(
              `UPDATE org_shared_models
                  SET models_json = $1, updated_at = $2
                WHERE org_id = $3 AND slug = $4`,
              [JSON.stringify(bareIds), nowIso(), session.org.id, row.slug],
            )
          }
          return reply.send({
            slug: row.slug,
            models: bareIds,
            ...(probed.capabilities ? { capabilities: probed.capabilities } : {}),
          })
        } catch (err) {
          return reply.send({
            slug: row.slug,
            models: parseStoredSharedModels(row.models_json),
            error: err instanceof Error ? err.message : 'could not probe shared model endpoint',
          })
        }
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Workspace groups management (manual groups alongside SCIM groups)       */
  /* ----------------------------------------------------------------------- */

  app.get('/api/org/groups', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgAdmin(session.role, 'only workspace owners and admins can manage workspace groups')
      const groups = await listOrgGroupsWithMembers(db, session.org.id)
      return reply.send({ groups })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/org/groups', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgAdmin(session.role, 'only workspace owners and admins can create workspace groups')
      const body = asRecord(request.body)
      const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : ''
      if (displayName.length === 0 || displayName.length > MAX_GROUP_NAME_LENGTH) {
        throw new BadRequestError(`displayName must be 1–${MAX_GROUP_NAME_LENGTH} characters`)
      }
      const memberUserIds = parseMemberUserIdsInput(body.memberUserIds)
      await assertOrgMemberUserIdsExist(db, session.org.id, memberUserIds)

      const id = newId()
      const now = nowIso()
      try {
        await withTransaction(db, async (tx) => {
          const dup = await tx.get<{ id: string }>(
            'SELECT id FROM scim_groups WHERE org_id = $1 AND lower(display_name) = lower($2)',
            [session.org.id, displayName],
          )
          if (dup) {
            throw new ConflictError(`a workspace group named "${displayName}" already exists`)
          }
          await tx.run(
            `INSERT INTO scim_groups (id, org_id, display_name, external_id, mapped_role, created_at, updated_at)
             VALUES ($1, $2, $3, NULL, NULL, $4, $5)`,
            [id, session.org.id, displayName, now, now],
          )
          for (const userId of memberUserIds) {
            await tx.run(
              `INSERT INTO scim_group_members (org_id, group_id, user_id, added_at)
               VALUES ($1, $2, $3, $4)`,
              [session.org.id, id, userId, now],
            )
          }
        })
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(`a workspace group named "${displayName}" already exists`)
        }
        throw err
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgGroupCreate,
        targetType: 'group',
        targetId: id,
        metadata: { displayName, memberCount: memberUserIds.length },
        ip: clientIp(request),
      })

      const group: OrgGroup = {
        id,
        orgId: session.org.id,
        displayName,
        externalId: null,
        mappedRole: null,
        memberUserIds,
        createdAt: now,
        updatedAt: now,
      }
      return reply.code(201).send({ group })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/org/groups/:id/members', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgAdmin(session.role, 'only workspace owners and admins can edit group membership')
      const groupId = paramValue(request.params, 'id')
      if (!groupId) throw new BadRequestError('group id is required')
      const body = asRecord(request.body)
      const memberUserIds = parseMemberUserIdsInput(body.memberUserIds)
      await assertOrgMemberUserIdsExist(db, session.org.id, memberUserIds)

      const groupRow = await db.get<{
        id: string
        display_name: string
        external_id: string | null
        mapped_role: string | null
        created_at: string
      }>(
        `SELECT id, display_name, external_id, mapped_role, created_at
           FROM scim_groups
          WHERE id = $1 AND org_id = $2`,
        [groupId, session.org.id],
      )
      if (!groupRow) throw new NotFoundError('workspace group not found')
      if (groupRow.external_id !== null || groupRow.mapped_role !== null) {
        throw new ConflictError(
          'SCIM-synced or role-mapped groups are managed by your identity provider; you can still select them for shared model access',
        )
      }

      const previousRows = await db.all<{ user_id: string }>(
        'SELECT user_id FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
        [session.org.id, groupId],
      )
      const nextSet = new Set(memberUserIds)
      const removedUserIds = previousRows
        .map((r) => r.user_id)
        .filter((uid) => !nextSet.has(uid))

      const now = nowIso()
      await withTransaction(db, async (tx) => {
        await tx.run(
          'DELETE FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
          [session.org.id, groupId],
        )
        for (const userId of memberUserIds) {
          await tx.run(
            `INSERT INTO scim_group_members (org_id, group_id, user_id, added_at)
             VALUES ($1, $2, $3, $4)`,
            [session.org.id, groupId, userId, now],
          )
        }
        await tx.run(
          'UPDATE scim_groups SET updated_at = $1 WHERE id = $2 AND org_id = $3',
          [now, groupId, session.org.id],
        )
      })

      for (const removedUserId of removedUserIds) {
        registry.revokeForUser(session.org.id, removedUserId)
        revokeSharedModelGrantsForUser(session.org.id, removedUserId)
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgGroupUpdate,
        targetType: 'group',
        targetId: groupId,
        metadata: {
          displayName: groupRow.display_name,
          memberCount: memberUserIds.length,
        },
        ip: clientIp(request),
      })

      const group: OrgGroup = {
        id: groupRow.id,
        orgId: session.org.id,
        displayName: groupRow.display_name,
        externalId: null,
        mappedRole: null,
        memberUserIds,
        createdAt: groupRow.created_at,
        updatedAt: now,
      }
      return reply.send({ group })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/org/groups/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireOrgAdmin(session.role, 'only workspace owners and admins can delete workspace groups')
      const groupId = paramValue(request.params, 'id')
      if (!groupId) throw new BadRequestError('group id is required')

      const groupRow = await db.get<{
        id: string
        display_name: string
        external_id: string | null
        mapped_role: string | null
      }>(
        `SELECT id, display_name, external_id, mapped_role
           FROM scim_groups
          WHERE id = $1 AND org_id = $2`,
        [groupId, session.org.id],
      )
      if (!groupRow) throw new NotFoundError('workspace group not found')
      if (groupRow.external_id !== null || groupRow.mapped_role !== null) {
        throw new ConflictError(
          'SCIM-synced or role-mapped groups cannot be deleted manually; manage them in your identity provider',
        )
      }

      const now = nowIso()
      await withTransaction(db, async (tx) => {
        await tx.run(
          'DELETE FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
          [session.org.id, groupId],
        )
        await tx.run(
          'DELETE FROM scim_groups WHERE id = $1 AND org_id = $2',
          [groupId, session.org.id],
        )
        // Scrub the deleted group from any group-scoped shared models in this org.
        const sharedRows = await tx.all<{ id: string; allowed_group_ids_json: string }>(
          'SELECT id, allowed_group_ids_json FROM org_shared_models WHERE org_id = $1',
          [session.org.id],
        )
        for (const sharedRow of sharedRows) {
          const current = parseStoredAllowedGroupIds(sharedRow.allowed_group_ids_json)
          if (!current.includes(groupId)) continue
          const next = current.filter((id) => id !== groupId)
          await tx.run(
            'UPDATE org_shared_models SET allowed_group_ids_json = $1, updated_at = $2 WHERE id = $3 AND org_id = $4',
            [JSON.stringify(next), now, sharedRow.id, session.org.id],
          )
        }
      })

      registry.revokeForOrg(session.org.id)
      revokeSharedModelGrantsForOrg(session.org.id)
      failureTracker.clearOrg(session.org.id)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgGroupDelete,
        targetType: 'group',
        targetId: groupId,
        metadata: { displayName: groupRow.display_name },
        ip: clientIp(request),
      })

      return reply.send({ ok: true, id: groupId })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /* ----------------------------------------------------------------------- */
  /* Hub-terminated OpenAI-compatible model proxy (run-scoped bearer grant)  */
  /* ----------------------------------------------------------------------- */

  async function handleProxyRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    method: 'GET' | 'POST',
    subpath: '/models' | '/chat/completions' | '/responses',
  ) {
    let activeContext: { row: OrgSharedModelRow; grant: SharedModelProxyGrant } | null = null
    try {
      const slug = paramValue(request.params, 'slug').toLowerCase()
      if (!isSharedModelSlug(slug)) {
        return reply.code(404).send({ error: { message: 'shared model endpoint not found' } })
      }
      const auth = await authorizeLiveSharedModelProxyRequest(
        db,
        registry,
        request,
        slug,
        enforceLegalAcceptance,
        proxyLimiter,
      )
      if (!auth.ok) {
        return reply.code(auth.status).header('cache-control', 'no-store').send({
          error: { message: auth.error },
        })
      }

      const { row, grant } = auth
      activeContext = { row, grant }
      const storedModels = parseStoredSharedModels(row.models_json)
      let bodyBuf: Buffer | undefined
      let requestedModel: string | undefined

      if (method === 'POST') {
        const rawBody = request.body
        if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
          return reply.code(400).send({ error: { message: 'JSON object request body is required' } })
        }
        const sanitized = stripEnableToolsFromBody(rawBody) as Record<string, unknown>
        if (typeof sanitized.model === 'string' && sanitized.model.trim().length > 0) {
          requestedModel = sanitized.model.trim()
        }
        if (storedModels.length > 0 && typeof sanitized.model === 'string') {
          if (!storedModels.includes(sanitized.model)) {
            return reply.code(403).header('cache-control', 'no-store').send({
              error: { message: `model "${sanitized.model}" is not enabled on this shared endpoint` },
            })
          }
        }
        bodyBuf = Buffer.from(JSON.stringify(sanitized), 'utf8')
        if (bodyBuf.length > MAX_PROXY_REQUEST_BYTES) {
          return reply.code(413).send({ error: { message: 'request body exceeds size limit' } })
        }
      }

      const upstreamUrl = `${localProviderOpenAiBaseUrl(row.base_url)}${subpath}`
      const validated = await validateOutboundUrl(upstreamUrl, {
        policy: 'device',
        requireHttps: false,
        resolveDns: true,
        failOnDnsError: true,
        label: 'shared model upstream URL',
        ...(options.lookup ? { lookup: options.lookup } : {}),
      })

      const apiKey = openSharedModelApiKey(row.org_id, row.slug, row.api_key_ciphertext)

      if (method === 'POST' && row.kind === 'unsloth') {
        const preflight = await checkUnslothModelLoaded(row, validated, apiKey, requestedModel)
        if (!preflight.ok) {
          return reply
            .code(400)
            .header('cache-control', 'no-store')
            .send(unslothModelNotLoadedErrorBody(requestedModel, preflight.otherModelsLoaded))
        }
      }

      const upstreamHeaders: Record<string, string> = {
        accept:
          typeof request.headers.accept === 'string' && request.headers.accept.length > 0
            ? request.headers.accept
            : 'application/json, text/event-stream',
      }
      if (method === 'POST') {
        upstreamHeaders['content-type'] = 'application/json'
      }
      if (apiKey) {
        upstreamHeaders.authorization = `Bearer ${apiKey}`
      }

      const onUpstreamStatus = (status: number): 'continue' | 'trip_unavailable' => {
        if (status >= 200 && status < 300) {
          failureTracker.recordSuccess(grant.runId, row.org_id, row.slug)
          return 'continue'
        }
        if (status === 502 || status === 503) {
          const failures = failureTracker.recordFailure(grant.runId, row.org_id, row.slug)
          if (failures >= 2) return 'trip_unavailable'
        }
        return 'continue'
      }

      if (options.fetchFn) {
        const controller = new AbortController()
        let clientDisconnected = false
        const onDisconnect = () => {
          if (reply.raw.writableFinished) return
          clientDisconnected = true
          controller.abort()
        }
        if (reply.raw.destroyed || request.raw.aborted) {
          return reply
        }
        reply.raw.on('close', onDisconnect)
        request.raw.on('aborted', onDisconnect)
        try {
          const res = await options.fetchFn(validated.normalizedUrl, {
            method,
            headers: upstreamHeaders,
            ...(bodyBuf ? { body: new Uint8Array(bodyBuf) } : {}),
            redirect: 'manual',
            signal: controller.signal,
          })
          if (clientDisconnected || reply.raw.destroyed) {
            return reply
          }
          if (res.status >= 300 && res.status < 400) {
            return reply.code(502).header('cache-control', 'no-store').send({
              error: { message: 'upstream shared model server attempted a redirect, which is refused' },
            })
          }
          if (onUpstreamStatus(res.status) === 'trip_unavailable') {
            return reply
              .code(400)
              .header('cache-control', 'no-store')
              .send(sharedModelUnavailableErrorBody(row.name || row.slug))
          }
          const contentType = res.headers.get('content-type') ?? 'application/json; charset=utf-8'
          const text = await res.text()
          return reply
            .code(res.status)
            .header('cache-control', 'no-store')
            .header('content-type', contentType)
            .send(text)
        } catch (err) {
          if (clientDisconnected) return reply
          throw err
        } finally {
          reply.raw.off('close', onDisconnect)
          request.raw.off('aborted', onDisconnect)
        }
      }

      await streamPinnedUpstreamResponse({
        validated,
        method,
        headers: upstreamHeaders,
        bodyBuf,
        timeoutMs: method === 'GET' ? PROXY_MODELS_TIMEOUT_MS : PROXY_STREAM_TIMEOUT_MS,
        request,
        reply,
        onUpstreamStatus,
      })
      return reply
    } catch (err) {
      if (reply.raw.headersSent) {
        if (!reply.raw.writableEnded) reply.raw.end()
        return reply
      }
      if (err instanceof SsrfRedirectError) {
        return reply.code(502).header('cache-control', 'no-store').send({
          error: { message: 'upstream shared model server attempted a redirect, which is refused' },
        })
      }
      if (err instanceof SsrfBlockedError) {
        if (err.code === 'dns_failure' && activeContext) {
          failureTracker.recordFailure(
            activeContext.grant.runId,
            activeContext.row.org_id,
            activeContext.row.slug,
          )
          return reply
            .code(400)
            .header('cache-control', 'no-store')
            .send(sharedModelUnavailableErrorBody(activeContext.row.name || activeContext.row.slug))
        }
        return reply.code(403).header('cache-control', 'no-store').send({
          error: { message: err.message },
        })
      }
      if (activeContext) {
        const { row, grant } = activeContext
        if (err instanceof SharedModelCircuitTrippedError) {
          return reply
            .code(400)
            .header('cache-control', 'no-store')
            .send(sharedModelUnavailableErrorBody(row.name || row.slug))
        }
        if (err instanceof SharedModelUpstreamStatusError) {
          const failures = failureTracker.recordFailure(grant.runId, row.org_id, row.slug)
          if (failures >= 2) {
            return reply
              .code(400)
              .header('cache-control', 'no-store')
              .send(sharedModelUnavailableErrorBody(row.name || row.slug))
          }
          return reply.code(err.status).header('cache-control', 'no-store').send({
            error: { message: err.message },
          })
        }
        const kind = classifySharedModelUpstreamError(err)
        if (kind === 'immediate_unreachable') {
          failureTracker.recordFailure(grant.runId, row.org_id, row.slug)
          return reply
            .code(400)
            .header('cache-control', 'no-store')
            .send(sharedModelUnavailableErrorBody(row.name || row.slug))
        }
        if (kind === 'retryable_transport') {
          const failures = failureTracker.recordFailure(grant.runId, row.org_id, row.slug)
          if (failures >= 2) {
            return reply
              .code(400)
              .header('cache-control', 'no-store')
              .send(sharedModelUnavailableErrorBody(row.name || row.slug))
          }
        }
      }
      return reply.code(502).header('cache-control', 'no-store').send({
        error: {
          message: err instanceof Error ? err.message : 'shared model upstream request failed',
        },
      })
    }
  }

  app.get(`${SHARED_MODEL_PROXY_BASE_PATH}/:slug/v1/models`, async (request, reply) =>
    handleProxyRequest(request, reply, 'GET', '/models'),
  )
  app.post(
    `${SHARED_MODEL_PROXY_BASE_PATH}/:slug/v1/chat/completions`,
    { bodyLimit: MAX_PROXY_REQUEST_BYTES },
    async (request, reply) => handleProxyRequest(request, reply, 'POST', '/chat/completions'),
  )
  app.post(
    `${SHARED_MODEL_PROXY_BASE_PATH}/:slug/v1/responses`,
    { bodyLimit: MAX_PROXY_REQUEST_BYTES },
    async (request, reply) => handleProxyRequest(request, reply, 'POST', '/responses'),
  )
}
