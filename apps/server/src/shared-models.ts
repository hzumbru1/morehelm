/**
 * Org-shared models: hub-proxied workspace model endpoints visible to all org
 * members or restricted to specific workspace/SCIM groups.
 *
 * Security invariants:
 * - Upstream API keys (`api_key_ciphertext`) are AEAD-sealed under
 *   `INSTANCE_SECRET_KEY` with AAD bound to `(orgId, slug)` and decrypted
 *   strictly in hub memory when proxying or discovering models — NEVER
 *   returned to clients or delivered to devices.
 * - Agent runs (local or remote Open Terminal) receive ONLY a short-lived,
 *   run-scoped random hub grant token (`Authorization: Bearer <grant>`),
 *   stored SHA-256-hashed in memory and revoked immediately on run completion,
 *   cancel, endpoint edit/delete, group removal, member offboarding, or
 *   backup restore.
 * - Every proxy request re-verifies live org membership, recovery hold,
 *   terms acceptance, endpoint enabled status, and live group membership.
 */
import { createHash, randomBytes } from 'node:crypto'
import { acceptLeasedGrantToken } from './acp/session-grant-lease.js'
import type {
  DeviceProvider,
  LocalProviderKind,
  OrgSharedModel,
  SharedModelSourceDevice,
  SharedModelVisibility,
} from '@morehelm/shared'
import type { Db } from './db.js'
import {
  LOCAL_PROVIDER_CONFIG_PROBE_TIMEOUT_MS,
  isLocalProviderKind,
  localProviderDisplayName,
  parseLocalProviderModels,
  probeLocalEndpoint,
  withTimeout,
  type LocalProviderConfigEntry,
} from './local-providers.js'
import {
  InstanceSecretKeyMissingError,
  decryptInstanceSecret,
  encryptInstanceSecret,
  resolveInstanceSecretKey,
} from './settings.js'
import { BadRequestError } from './tenancy.js'

export const SHARED_MODEL_PROVIDER_PREFIX = 'shared-'
export const SHARED_MODEL_PROXY_BASE_PATH = '/api/shared-models'
/** Lowercase alnum + dashes (no underscores) so `shared-<slug>` passes `isProviderId`. */
export const SHARED_MODEL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/
export const MAX_SHARED_MODEL_NAME_LENGTH = 80
export const MAX_SHARED_MODELS_PER_ORG = 50
export const MAX_SHARED_MODEL_ALLOWED_GROUPS = 50
export const DEFAULT_SHARED_MODEL_GRANT_TTL_MS = 2 * 60 * 60_000

const SHARED_MODEL_KEY_MISSING_MESSAGE =
  'INSTANCE_SECRET_KEY is not configured (32 bytes as hex or base64), so the shared model API key cannot be stored; set it and retry'

export interface OrgSharedModelRow {
  id: string
  org_id: string
  slug: string
  name: string
  kind: string
  base_url: string
  models_json: string
  api_key_ciphertext: string | null
  visibility: string
  allowed_group_ids_json: string
  enabled: number
  source_device_id: string | null
  source_port: number | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface ParsedSharedModelRef {
  slug: string
  providerId: string
  modelId: string
}

export function isSharedModelSlug(value: string): boolean {
  return SHARED_MODEL_SLUG_RE.test(value)
}

export function isSharedModelVisibility(value: unknown): value is SharedModelVisibility {
  return value === 'all' || value === 'groups'
}

export function sharedModelProviderId(slug: string): string {
  return `${SHARED_MODEL_PROVIDER_PREFIX}${slug}`
}

/**
 * Parse a `<provider>/<model>` reference pointing at an org-shared model
 * (`shared-<slug>/<modelId>`), or null for non-shared models.
 */
export function parseSharedModelRef(
  modelRef: string | null | undefined,
): ParsedSharedModelRef | null {
  if (typeof modelRef !== 'string') return null
  const trimmed = modelRef.trim()
  if (!trimmed.startsWith(SHARED_MODEL_PROVIDER_PREFIX)) return null
  const slash = trimmed.indexOf('/')
  if (slash <= SHARED_MODEL_PROVIDER_PREFIX.length || slash === trimmed.length - 1) return null
  const providerId = trimmed.slice(0, slash)
  const slug = providerId.slice(SHARED_MODEL_PROVIDER_PREFIX.length)
  const modelId = trimmed.slice(slash + 1)
  if (!isSharedModelSlug(slug) || modelId.length === 0 || /[\s\x00-\x1f\x7f]/.test(modelId)) {
    return null
  }
  return { slug, providerId, modelId }
}

function sharedModelKeyAad(orgId: string, slug: string): string {
  return `shared-model-api-key:${orgId}:${slug}`
}

export function sealSharedModelApiKey(orgId: string, slug: string, secret: string): string {
  const key = resolveInstanceSecretKey()
  if (!key) throw new InstanceSecretKeyMissingError(SHARED_MODEL_KEY_MISSING_MESSAGE)
  return encryptInstanceSecret(secret, key, sharedModelKeyAad(orgId, slug))
}

export function openSharedModelApiKey(
  orgId: string,
  slug: string,
  ciphertext: string | null,
): string | null {
  if (!ciphertext) return null
  const key = resolveInstanceSecretKey()
  if (!key) return null
  try {
    const plaintext = decryptInstanceSecret(ciphertext, key, sharedModelKeyAad(orgId, slug))
    return plaintext.length > 0 ? plaintext : null
  } catch {
    return null
  }
}

export function parseStoredSharedModels(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return parseLocalProviderModels(parsed) ?? []
  } catch {
    return []
  }
}

export function parseStoredAllowedGroupIds(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const clean = item.trim()
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      out.push(clean)
      if (out.length >= MAX_SHARED_MODEL_ALLOWED_GROUPS) break
    }
    return out
  } catch {
    return []
  }
}

export function rowToOrgSharedModel(
  row: OrgSharedModelRow,
  options: { includeAdminFields: boolean; sourceDevice?: SharedModelSourceDevice | null },
): OrgSharedModel {
  const kind: LocalProviderKind = isLocalProviderKind(row.kind) ? row.kind : 'custom'
  const visibility: SharedModelVisibility = row.visibility === 'groups' ? 'groups' : 'all'
  const hideBaseUrl =
    !options.includeAdminFields ||
    row.base_url.startsWith('tunnel://') ||
    options.sourceDevice?.transport === 'tunnel'
  return {
    id: row.id,
    orgId: row.org_id,
    slug: row.slug,
    name: row.name,
    kind,
    baseUrl: hideBaseUrl ? '' : row.base_url,
    models: parseStoredSharedModels(row.models_json),
    hasApiKey: row.api_key_ciphertext !== null,
    visibility,
    allowedGroupIds: options.includeAdminFields
      ? parseStoredAllowedGroupIds(row.allowed_group_ids_json)
      : [],
    enabled: Number(row.enabled) === 1,
    ...(options.sourceDevice !== undefined ? { sourceDevice: options.sourceDevice } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function loadOrgSharedModels(db: Db, orgId: string): Promise<OrgSharedModelRow[]> {
  return db.all<OrgSharedModelRow>(
    `SELECT id, org_id, slug, name, kind, base_url, models_json, api_key_ciphertext,
            visibility, allowed_group_ids_json, enabled, source_device_id, source_port,
            created_by, created_at, updated_at
       FROM org_shared_models
      WHERE org_id = $1
      ORDER BY name ASC, slug ASC`,
    [orgId],
  )
}

export async function loadOrgSharedModelBySlug(
  db: Db,
  orgId: string,
  slug: string,
): Promise<OrgSharedModelRow | undefined> {
  return db.get<OrgSharedModelRow>(
    `SELECT id, org_id, slug, name, kind, base_url, models_json, api_key_ciphertext,
            visibility, allowed_group_ids_json, enabled, source_device_id, source_port,
            created_by, created_at, updated_at
       FROM org_shared_models
      WHERE org_id = $1 AND slug = $2`,
    [orgId, slug],
  )
}

export async function listUserGroupIds(
  db: Db,
  orgId: string,
  userId: string,
): Promise<Set<string>> {
  const rows = await db.all<{ group_id: string }>(
    `SELECT group_id FROM scim_group_members WHERE org_id = $1 AND user_id = $2`,
    [orgId, userId],
  )
  return new Set(rows.map((r) => r.group_id))
}

/** Fail-closed visibility check for a shared model endpoint. */
export function isUserAuthorizedForSharedModel(
  row: Pick<OrgSharedModelRow, 'enabled' | 'visibility' | 'allowed_group_ids_json'>,
  userGroupIds: ReadonlySet<string>,
): boolean {
  if (Number(row.enabled) !== 1) return false
  if (row.visibility === 'all') return true
  if (row.visibility === 'groups') {
    const allowed = parseStoredAllowedGroupIds(row.allowed_group_ids_json)
    return allowed.some((groupId) => userGroupIds.has(groupId))
  }
  return false
}

/**
 * List workspace-shared model providers that `userId` is authorized to use,
 * formatted as `DeviceProvider[]` so they merge seamlessly into every device's
 * model picker (`GET /api/devices/:deviceId/providers`).
 */
export async function listAuthorizedSharedModelProviders(
  db: Db,
  orgId: string,
  userId: string,
): Promise<DeviceProvider[]> {
  const [rows, groupIds] = await Promise.all([
    loadOrgSharedModels(db, orgId),
    listUserGroupIds(db, orgId, userId),
  ])
  const providers: DeviceProvider[] = []
  for (const row of rows) {
    if (!isUserAuthorizedForSharedModel(row, groupIds)) continue
    const providerId = sharedModelProviderId(row.slug)
    const modelIds = parseStoredSharedModels(row.models_json)
    const kind: LocalProviderKind = isLocalProviderKind(row.kind) ? row.kind : 'custom'
    const label = row.name.trim() || localProviderDisplayName(kind, row.slug)
    providers.push({
      id: providerId,
      name: `${label} (Shared)`,
      available: modelIds.length > 0,
      ...(modelIds.length === 0
        ? {
            error:
              'No models listed on this shared endpoint yet — an admin can click Discover models in Settings → Providers & models.',
          }
        : {}),
      models: modelIds.map((modelId) => ({
        id: `${providerId}/${modelId}`,
        name: modelId,
        provider: providerId,
      })),
    })
  }
  return providers
}

/** The context size a shared model is loaded at right now; undefined when its server does not say. */
export async function sharedModelContextSize(
  row: OrgSharedModelRow,
  modelId: string,
): Promise<number | undefined> {
  if (!isLocalProviderKind(row.kind)) return undefined
  if (row.base_url.startsWith('tunnel://')) return undefined
  try {
    const { servedContextLengths } = await withTimeout(
      probeLocalEndpoint(row.kind, row.slug, row.base_url, {
        apiKey: openSharedModelApiKey(row.org_id, row.slug, row.api_key_ciphertext) ?? undefined,
        timeoutMs: LOCAL_PROVIDER_CONFIG_PROBE_TIMEOUT_MS,
      }),
      LOCAL_PROVIDER_CONFIG_PROBE_TIMEOUT_MS,
      new Error('the shared model server did not answer in time'),
    )
    return servedContextLengths.get(`${row.slug}/${modelId}`)
  } catch {
    return undefined
  }
}

/**
 * Build the OpenCode `providers.<shared-slug>` entry pointing at the hub's
 * OpenAI-compatible proxy with a run-scoped grant token (never the upstream key).
 */
export function buildSharedModelOpencodeProviderEntry(
  row: OrgSharedModelRow,
  proxyBaseUrl: string,
  grantToken: string,
  requestedModelId?: string,
  /** Context size of `requestedModelId`, when its server stated one. */
  contextSize?: number,
): LocalProviderConfigEntry {
  const stored = parseStoredSharedModels(row.models_json)
  const modelIds =
    stored.length > 0
      ? stored
      : requestedModelId && requestedModelId.trim().length > 0
        ? [requestedModelId.trim()]
        : []
  const modelsMap: Record<string, Record<string, unknown>> = {}
  for (const id of modelIds) {
    modelsMap[id] =
      id === requestedModelId && contextSize !== undefined ? { limit: { context: contextSize } } : {}
  }
  return {
    name: `${row.name.trim() || row.slug} (Shared)`,
    package: '@opencode/ai/providers/openai-compatible',
    settings: {
      baseURL: proxyBaseUrl.replace(/\/+$/, ''),
      apiKey: grantToken,
    },
    models: modelsMap,
  }
}

/** Strip `enable_tools` and prototype-polluting keys before forwarding a request body upstream. */
export function stripEnableToolsFromBody(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => stripEnableToolsFromBody(item, depth + 1))
  }
  const entries: [string, unknown][] = []
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (
      key === 'enable_tools' ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype'
    ) {
      continue
    }
    entries.push([key, stripEnableToolsFromBody(val, depth + 1)])
  }
  return Object.fromEntries(entries)
}

export function parseAllowedGroupIdsInput(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new BadRequestError('allowedGroupIds must be an array of group ids')
  }
  if (raw.length > MAX_SHARED_MODEL_ALLOWED_GROUPS) {
    throw new BadRequestError(
      `allowedGroupIds cannot exceed ${MAX_SHARED_MODEL_ALLOWED_GROUPS} groups`,
    )
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new BadRequestError('allowedGroupIds must contain non-empty group id strings')
    }
    const clean = item.trim()
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

/* ------------------------------------------------------------------------- */
/* Run-scoped hub proxy grant registry                                       */
/* ------------------------------------------------------------------------- */

export interface SharedModelProxyGrantInput {
  orgId: string
  userId: string
  conversationId: string
  runId: string
  slug: string
  modelId: string
  ip?: string | null
  ttlMs?: number
  token?: string
}

export interface SharedModelProxyGrant {
  orgId: string
  userId: string
  conversationId: string
  runId: string
  slug: string
  modelId: string
  ip: string | null
  expiresAt: number
}

export interface IssuedSharedModelProxyGrant {
  token: string
  revoke(): void
}

export interface SharedModelProxyRegistry {
  issueGrant(input: SharedModelProxyGrantInput): IssuedSharedModelProxyGrant
  resolveGrant(token: string): SharedModelProxyGrant | null
  revokeGrant(token: string): boolean
  revokeForUser(orgId: string, userId: string): number
  revokeForEndpoint(orgId: string, slug: string): number
  revokeForOrg(orgId: string): number
  revokeAll(): void
}

function hashGrantToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

const liveRegistries = new Set<WeakRef<SharedModelProxyRegistry>>()

function forEachLiveRegistry(fn: (registry: SharedModelProxyRegistry) => number): number {
  let total = 0
  for (const ref of liveRegistries) {
    const reg = ref.deref()
    if (!reg) {
      liveRegistries.delete(ref)
      continue
    }
    total += fn(reg)
  }
  return total
}

export function revokeSharedModelGrantsForUser(orgId: string, userId: string): number {
  return forEachLiveRegistry((reg) => reg.revokeForUser(orgId, userId))
}

export function revokeSharedModelGrantsForEndpoint(orgId: string, slug: string): number {
  return forEachLiveRegistry((reg) => reg.revokeForEndpoint(orgId, slug))
}

export function revokeSharedModelGrantsForOrg(orgId: string): number {
  return forEachLiveRegistry((reg) => reg.revokeForOrg(orgId))
}

export function revokeAllSharedModelGrants(): void {
  forEachLiveRegistry((reg) => {
    reg.revokeAll()
    return 1
  })
}

export function createSharedModelProxyRegistry(
  options: { now?: () => number } = {},
): SharedModelProxyRegistry {
  const grants = new Map<string, SharedModelProxyGrant>()
  const now = options.now ?? Date.now

  function pruneExpired(at: number): void {
    for (const [key, grant] of grants) {
      if (grant.expiresAt <= at) grants.delete(key)
    }
  }

  function dropMatching(predicate: (grant: SharedModelProxyGrant) => boolean): number {
    let removed = 0
    for (const [key, grant] of [...grants]) {
      if (predicate(grant)) {
        grants.delete(key)
        removed += 1
      }
    }
    return removed
  }

  const registry: SharedModelProxyRegistry = {
    issueGrant(input) {
      const issuedAt = now()
      pruneExpired(issuedAt)
      const token = acceptLeasedGrantToken(input.token) ?? randomBytes(32).toString('base64url')
      const key = hashGrantToken(token)
      const ttl = input.ttlMs ?? DEFAULT_SHARED_MODEL_GRANT_TTL_MS
      grants.set(key, {
        orgId: input.orgId,
        userId: input.userId,
        conversationId: input.conversationId,
        runId: input.runId,
        slug: input.slug,
        modelId: input.modelId,
        ip: input.ip ?? null,
        expiresAt: issuedAt + ttl,
      })
      let revoked = false
      return {
        token,
        revoke() {
          if (revoked) return
          revoked = true
          grants.delete(key)
        },
      }
    },

    resolveGrant(token) {
      if (!token) return null
      const key = hashGrantToken(token)
      const grant = grants.get(key)
      if (!grant) return null
      if (grant.expiresAt <= now()) {
        grants.delete(key)
        return null
      }
      return grant
    },

    revokeGrant(token) {
      if (!token) return false
      return grants.delete(hashGrantToken(token))
    },

    revokeForUser(orgId, userId) {
      return dropMatching((g) => g.orgId === orgId && g.userId === userId)
    },

    revokeForEndpoint(orgId, slug) {
      return dropMatching((g) => g.orgId === orgId && g.slug === slug)
    },

    revokeForOrg(orgId) {
      return dropMatching((g) => g.orgId === orgId)
    },

    revokeAll() {
      grants.clear()
    },
  }

  liveRegistries.add(new WeakRef(registry))
  return registry
}

/* ------------------------------------------------------------------------- */
/* Upstream failure circuit breaker & Unsloth ejected-model preflight logic  */
/* ------------------------------------------------------------------------- */

export const SHARED_MODEL_FAILURE_WINDOW_MS = 60_000
export const MAX_TRACKED_SHARED_MODEL_FAILURES = 512

export interface SharedModelFailureTracker {
  recordFailure(runId: string, orgId: string, slug: string): number
  recordSuccess(runId: string, orgId: string, slug: string): void
  clearEndpoint(orgId: string, slug: string): void
  clearOrg(orgId: string): void
}

/**
 * Bounded per-(runId, orgId, slug) consecutive upstream failure counter with
 * TTL pruning so repeated transport/502/503 failures trip into a non-retryable
 * 400 instead of triggering a long AI SDK retry storm.
 */
export function createSharedModelFailureTracker(options: {
  windowMs?: number
  maxEntries?: number
  now?: () => number
} = {}): SharedModelFailureTracker {
  const windowMs = options.windowMs ?? SHARED_MODEL_FAILURE_WINDOW_MS
  const maxEntries = options.maxEntries ?? MAX_TRACKED_SHARED_MODEL_FAILURES
  const now = options.now ?? Date.now
  const entries = new Map<
    string,
    { orgId: string; slug: string; count: number; updatedAt: number }
  >()

  const makeKey = (runId: string, orgId: string, slug: string) =>
    `${runId}\u0000${orgId}\u0000${slug}`

  function prune(at: number): void {
    for (const [key, entry] of entries) {
      if (at - entry.updatedAt > windowMs) entries.delete(key)
    }
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value
      if (oldestKey === undefined) break
      entries.delete(oldestKey)
    }
  }

  return {
    recordFailure(runId, orgId, slug) {
      const at = now()
      const key = makeKey(runId, orgId, slug)
      const prev = entries.get(key)
      const count = prev && at - prev.updatedAt <= windowMs ? prev.count + 1 : 1
      entries.delete(key)
      entries.set(key, { orgId, slug, count, updatedAt: at })
      if (entries.size > maxEntries) prune(at)
      return count
    },

    recordSuccess(runId, orgId, slug) {
      entries.delete(makeKey(runId, orgId, slug))
    },

    clearEndpoint(orgId, slug) {
      for (const [key, entry] of [...entries]) {
        if (entry.orgId === orgId && entry.slug === slug) entries.delete(key)
      }
    },

    clearOrg(orgId) {
      for (const [key, entry] of [...entries]) {
        if (entry.orgId === orgId) entries.delete(key)
      }
    },
  }
}

function sanitizeDisplayLabel(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim()
  return cleaned.length > 0 ? cleaned.slice(0, 120) : fallback
}

export function sharedModelUnavailableErrorBody(serverName: string): {
  error: { message: string; type: 'invalid_request_error'; code: 'model_unavailable' }
} {
  const safeName = sanitizeDisplayLabel(serverName, 'Shared model')
  return {
    error: {
      message: `Shared model server "${safeName}" is unreachable or stopped. Start it or load a model, then try again.`,
      type: 'invalid_request_error',
      code: 'model_unavailable',
    },
  }
}

export function unslothModelNotLoadedErrorBody(
  requestedModel?: string,
  otherModelsLoaded = false,
): {
  error: { message: string; type: 'invalid_request_error'; code: 'model_not_loaded' }
} {
  const safeModel = requestedModel ? sanitizeDisplayLabel(requestedModel, '') : ''
  const message =
    otherModelsLoaded && safeModel
      ? `Model "${safeModel}" is not currently loaded in Unsloth Studio — load it there before sending prompts.`
      : 'No model is currently loaded in Unsloth Studio — load a model there before sending prompts.'
  return {
    error: {
      message,
      type: 'invalid_request_error',
      code: 'model_not_loaded',
    },
  }
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function unslothModelEntryMatches(
  entry: Record<string, unknown>,
  requestedModel: string,
): boolean {
  const rawId = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : ''
  const want = requestedModel.trim().toLowerCase()
  if (!rawId || !want) return false
  if (rawId === want) return true

  const wantColon = want.lastIndexOf(':')
  if (wantColon > 0) {
    const wantBase = want.slice(0, wantColon)
    const wantQuant = want.slice(wantColon + 1)
    if (rawId === wantBase) {
      const entryQuant =
        typeof entry.quant === 'string' ? entry.quant.trim().toLowerCase() : ''
      if (!entryQuant || entryQuant === wantQuant) return true
    }
  }

  const idColon = rawId.lastIndexOf(':')
  if (idColon > 0 && rawId.slice(0, idColon) === want) {
    return true
  }
  return false
}

export function evaluateUnslothLoadedModelsResponse(
  data: unknown,
  requestedModel?: string,
): 'loaded' | 'empty' | 'not_in_loaded' {
  if (!Array.isArray(data)) return 'not_in_loaded'
  const records = data
    .map((item) => asPlainRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
  if (records.length === 0) return 'empty'
  if (!requestedModel) return 'loaded'
  return records.some((entry) => unslothModelEntryMatches(entry, requestedModel))
    ? 'loaded'
    : 'not_in_loaded'
}

function readModelLoadedState(entry: Record<string, unknown>): 'loaded' | 'unloaded' | 'unspecified' {
  if (typeof entry.loaded === 'boolean') {
    return entry.loaded ? 'loaded' : 'unloaded'
  }
  const status = asPlainRecord(entry.status)
  if (status) {
    if (status.value === 'loaded') return 'loaded'
    if (status.value === 'unloaded') return 'unloaded'
  }
  return 'unspecified'
}

export function evaluateUnslothCatalogResponse(
  data: unknown,
  requestedModel: string | undefined,
  loadedModelsConfirmedEmpty: boolean,
): 'loaded' | 'not_loaded' | 'unknown' {
  if (!Array.isArray(data)) return 'unknown'
  const records = data
    .map((item) => asPlainRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
  if (records.length === 0) return 'not_loaded'

  if (requestedModel) {
    const matches = records.filter((entry) => unslothModelEntryMatches(entry, requestedModel))
    if (matches.length > 0) {
      if (matches.some((m) => readModelLoadedState(m) === 'loaded')) return 'loaded'
      // Connected cloud models forwarded through Unsloth Studio omit residency flags.
      if (matches.some((m) => readModelLoadedState(m) === 'unspecified')) return 'loaded'
      return 'not_loaded'
    }
    if (loadedModelsConfirmedEmpty) return 'not_loaded'
    if (records.every((entry) => readModelLoadedState(entry) === 'unloaded')) return 'not_loaded'
    return 'unknown'
  }

  if (loadedModelsConfirmedEmpty) return 'not_loaded'
  if (records.every((entry) => readModelLoadedState(entry) === 'unloaded')) return 'not_loaded'
  return 'loaded'
}

const IMMEDIATE_UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'ENOTFOUND',
  'MOREHELM_CONNECT_TIMEOUT',
])

const RETRYABLE_TRANSPORT_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'EAFNOSUPPORT',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])

function readNestedErrorCode(err: unknown): string | null {
  let cur: unknown = err
  for (let depth = 0; depth < 3 && cur && typeof cur === 'object'; depth += 1) {
    const code = (cur as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
    cur = (cur as { cause?: unknown }).cause
  }
  return null
}

export function classifySharedModelUpstreamError(
  err: unknown,
): 'immediate_unreachable' | 'retryable_transport' | 'other' {
  const code = readNestedErrorCode(err)
  if (code) {
    if (IMMEDIATE_UNREACHABLE_CODES.has(code)) return 'immediate_unreachable'
    if (RETRYABLE_TRANSPORT_CODES.has(code)) return 'retryable_transport'
  }
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'retryable_transport'
    const lower = err.message.toLowerCase()
    if (lower.includes('econnrefused')) return 'immediate_unreachable'
    if (lower.includes('timed out') || lower.includes('fetch failed')) return 'retryable_transport'
  }
  return 'other'
}
