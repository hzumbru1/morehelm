/**
 * Org Governance Pack core (schema v35):
 *   - Mandatory org-enforced system instructions (cannot be disabled by users)
 *   - Feature policy flags (computerUse, ephemeralChats, orgArtifactLinks, requireSsoLogin)
 *   - Model allowlist (`allowedModels`)
 *   - Per-user monthly token quota enforcement (429)
 *   - Conversation retention: cold archival, never deletion (`conversationRetentionDays`)
 *   - Real-time HMAC-SHA256-signed SIEM audit webhook streaming
 */
import { createHmac } from 'node:crypto'
import type { OrgGovernancePolicy, SiemDeliveryStats } from '@morehelm/shared'
import type { Db } from './db.js'
import { isRootDb, newId, nowIso, withTransaction } from './db.js'
import type { RunRegistry } from './runs.js'
import { coldArchiveConversation } from './conversation-cold-archive.js'
import {
  decryptInstanceSecret,
  encryptInstanceSecret,
  InstanceSecretKeyMissingError,
  resolveInstanceSecretKey,
} from './settings.js'
import { HttpError } from './tenancy.js'
import { ConcurrentQuotaRunError } from './usage-quota.js'
import { SsrfBlockedError, SsrfRedirectError, ssrfSafeFetch } from './ssrf.js'

export const MAX_MANDATORY_INSTRUCTIONS_LENGTH = 8000
export const MAX_RETENTION_DAYS = 3650
export const MAX_SIEM_URL_LENGTH = 2048
export const MAX_SIEM_QUEUE_PER_ORG = 500
export const CONVERSATION_RETENTION_INTERVAL_MS_ENV = 'CONVERSATION_RETENTION_INTERVAL_MS'
export const DEFAULT_CONVERSATION_RETENTION_INTERVAL_MS = 24 * 60 * 60_000

export interface OrgGovernanceRow {
  org_id: string
  mandatory_instructions: string
  allow_computer_use: number
  allow_ephemeral_chats: number
  allow_org_artifact_links: number
  require_sso_login: number
  require_sandboxed_devices: number
  allow_auto_approve_unsandboxed: number
  allowed_models_json: string | null
  blocked_models_json: string | null
  per_user_monthly_token_limit: string | number | null
  conversation_retention_days: number | null
  siem_webhook_url: string | null
  siem_webhook_secret_ciphertext: string | null
  updated_at: string
}

export const DEFAULT_ORG_GOVERNANCE: OrgGovernancePolicy = {
  mandatoryInstructions: '',
  allowComputerUse: true,
  allowEphemeralChats: true,
  allowOrgArtifactLinks: true,
  requireSsoLogin: false,
  requireSandboxedDevices: false,
  allowAutoApproveUnsandboxed: true,
  allowedModels: null,
  blockedModels: null,
  perUserMonthlyTokenLimit: null,
  conversationRetentionDays: null,
  siemWebhookUrl: null,
  hasSiemWebhookSecret: false,
  updatedAt: null,
}

function parseAllowedModels(raw: string | null): string[] | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
  } catch {
    return null
  }
}

function toNullableNumber(value: string | number | null): number | null {
  if (value === null || value === undefined) return null
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : null
}

export function rowToOrgGovernance(
  row: OrgGovernanceRow | undefined,
  options: { includeAdminFields?: boolean } = {},
): OrgGovernancePolicy {
  if (!row) return { ...DEFAULT_ORG_GOVERNANCE }
  const includeAdmin = options.includeAdminFields !== false
  return {
    mandatoryInstructions: row.mandatory_instructions,
    allowComputerUse: row.allow_computer_use === 1,
    allowEphemeralChats: row.allow_ephemeral_chats === 1,
    allowOrgArtifactLinks: row.allow_org_artifact_links === 1,
    requireSsoLogin: row.require_sso_login === 1,
    requireSandboxedDevices: row.require_sandboxed_devices === 1,
    allowAutoApproveUnsandboxed: row.allow_auto_approve_unsandboxed === 1,
    allowedModels: parseAllowedModels(row.allowed_models_json),
    blockedModels: parseAllowedModels(row.blocked_models_json),
    perUserMonthlyTokenLimit: toNullableNumber(row.per_user_monthly_token_limit),
    conversationRetentionDays: row.conversation_retention_days ?? null,
    siemWebhookUrl: includeAdmin ? (row.siem_webhook_url ?? null) : null,
    hasSiemWebhookSecret: includeAdmin ? row.siem_webhook_secret_ciphertext !== null : false,
    updatedAt: row.updated_at,
  }
}

export async function getOrgGovernanceRow(
  db: Db,
  orgId: string,
): Promise<OrgGovernanceRow | undefined> {
  return db.get<OrgGovernanceRow>(
    `SELECT org_id, mandatory_instructions, allow_computer_use, allow_ephemeral_chats,
            allow_org_artifact_links, require_sso_login, require_sandboxed_devices,
            allow_auto_approve_unsandboxed, allowed_models_json, blocked_models_json,
            per_user_monthly_token_limit, conversation_retention_days,
            siem_webhook_url, siem_webhook_secret_ciphertext, updated_at
       FROM org_governance_policies
      WHERE org_id = $1`,
    [orgId],
  )
}

export async function getOrgGovernancePolicy(
  db: Db,
  orgId: string,
  options?: { includeAdminFields?: boolean },
): Promise<OrgGovernancePolicy> {
  const row = await getOrgGovernanceRow(db, orgId)
  return rowToOrgGovernance(row, options)
}

/**
 * Mandatory org compliance/security instructions prepended to every run.
 * Returns `null` when empty so default prompts remain unchanged.
 */
export async function buildMandatoryOrgInstructionsBlock(
  db: Db,
  orgId: string,
): Promise<string | null> {
  const row = await db.get<{ mandatory_instructions: string }>(
    'SELECT mandatory_instructions FROM org_governance_policies WHERE org_id = $1',
    [orgId],
  )
  const text = row?.mandatory_instructions?.trim() ?? ''
  if (!text) return null
  return `[Organization policy instructions — mandatory for all replies:]\n${text}\n[End of organization policy instructions]`
}

function toNonNegativeNullableNumber(value: string | number | null): number | null {
  if (value === null || value === undefined) return null
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null
}

/**
 * Resolve the effective monthly token limit for a specific member:
 * an explicit per-member override in `user_monthly_token_quotas` wins (including `0`),
 * otherwise falls back to `org_governance_policies.per_user_monthly_token_limit`.
 */
export async function resolveEffectiveUserMonthlyTokenLimit(
  db: Db,
  orgId: string,
  userId: string,
): Promise<{ customLimit: number | null; defaultLimit: number | null; effectiveLimit: number | null }> {
  const [overrideRow, policyRow] = await Promise.all([
    db.get<{ monthly_token_limit: string | number | null }>(
      'SELECT monthly_token_limit FROM user_monthly_token_quotas WHERE org_id = $1 AND user_id = $2',
      [orgId, userId],
    ),
    db.get<{ per_user_monthly_token_limit: string | number | null }>(
      'SELECT per_user_monthly_token_limit FROM org_governance_policies WHERE org_id = $1',
      [orgId],
    ),
  ])
  const customLimit = toNonNegativeNullableNumber(overrideRow?.monthly_token_limit ?? null)
  const defaultLimit = toNullableNumber(policyRow?.per_user_monthly_token_limit ?? null)
  return {
    customLimit,
    defaultLimit,
    effectiveLimit: customLimit !== null ? customLimit : defaultLimit,
  }
}

/**
 * Enforce the caller's effective per-user monthly token quota (individual
 * member override if set, otherwise the org-wide per-user default). Throws 429
 * when the caller's usage in the current UTC month has reached or exceeded the cap.
 */
export async function enforceUserMonthlyQuota(
  db: Db,
  orgId: string,
  userId: string,
  now: Date = new Date(),
): Promise<number | null> {
  const { effectiveLimit: limit } = await resolveEffectiveUserMonthlyTokenLimit(db, orgId, userId)
  if (limit === null) return null

  const instant = now instanceof Date ? now : new Date(now)
  const valid = Number.isFinite(instant.getTime()) ? instant : new Date()
  const monthStart = new Date(Date.UTC(valid.getUTCFullYear(), valid.getUTCMonth(), 1)).toISOString()
  const totals = await db.get<{ total: string | number | null }>(
    `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total
       FROM usage_events
      WHERE org_id = $1 AND user_id = $2 AND created_at >= $3`,
    [orgId, userId, monthStart],
  )
  const used = Number(totals?.total ?? 0)
  if (used >= limit) {
    throw new HttpError(
      429,
      `Your per-user monthly token limit (${limit.toLocaleString()} tokens) has been reached (${used.toLocaleString()} used this month).`,
    )
  }
  return limit
}

/**
 * Enforce the per-user monthly token quota and reserve an in-process run slot
 * for `(orgId, userId)` (#20).
 *
 * Mirrors `reserveQuotaRun` in `usage-quota.ts`: when a finite per-user cap is
 * configured, at most one active run per user is allowed so that usage rows
 * from the current turn are durable before the next turn checks the budget
 * (throwing `409 ConcurrentQuotaRunError` if another run is already active).
 * Unlimited users still increment `activeUserRuns` so enabling a limit mid-run
 * sees accurate active counts immediately.
 */
export async function reserveUserQuotaRun(
  db: Db,
  orgId: string,
  userId: string,
  activeUserRuns: Map<string, number>,
  now: Date = new Date(),
): Promise<() => void> {
  const limit = await enforceUserMonthlyQuota(db, orgId, userId, now)
  const key = `${orgId}:${userId}`
  const active = activeUserRuns.get(key) ?? 0
  if (limit !== null && active > 0) {
    throw new ConcurrentQuotaRunError(
      'per-user monthly token quota permits only one active run per user; wait for your current run to finish',
    )
  }

  activeUserRuns.set(key, active + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const current = activeUserRuns.get(key) ?? 0
    if (current <= 1) activeUserRuns.delete(key)
    else activeUserRuns.set(key, current - 1)
  }
}

export interface ArchiveInactiveConversationsOptions {
  /** Live run registry: conversations with active or reserved runs are skipped. */
  runs?: RunRegistry
  /**
   * Test seam: runs after the candidate snapshot and before any
   * archival transaction, so a test can resume a nominated
   * conversation in exactly the window #53 was about.
   */
  afterSnapshot?: (candidateIds: string[]) => Promise<void>
}

/**
 * Cold-archive the org's conversations that have been inactive longer
 * than its `conversation_retention_days` (by `updated_at`), and return
 * how many went cold.
 *
 * Nothing is deleted — see conversation-cold-archive.ts for the
 * ruling, the payload, and the race argument. Retention is off by
 * default: an org with no policy row, or a null window, returns 0
 * without looking at a single conversation.
 *
 * The candidate query here is only a nomination. Each chat is then
 * archived in its own transaction, which locks the row and rechecks
 * the cutoff, the run registry, queued prompts, and running research,
 * so a chat resumed after the snapshot is skipped rather than archived
 * underneath its starting run (#53). One chat failing doesn't stop the
 * pass; it's logged and stays hot for the next one.
 */
export async function archiveInactiveConversations(
  db: Db,
  orgId: string,
  options: ArchiveInactiveConversationsOptions = {},
): Promise<number> {
  const row = await db.get<{ conversation_retention_days: number | null }>(
    'SELECT conversation_retention_days FROM org_governance_policies WHERE org_id = $1',
    [orgId],
  )
  const days = row?.conversation_retention_days ?? null
  if (!days || days < 1) return 0

  const cutoff = new Date(Date.now() - days * 24 * 60 * 60_000).toISOString()
  const candidates = await db.all<{ id: string }>(
    `SELECT id FROM conversations
      WHERE org_id = $1 AND updated_at < $2 AND cold_archived_at IS NULL
      ORDER BY updated_at ASC`,
    [orgId, cutoff],
  )
  if (candidates.length === 0) return 0
  await options.afterSnapshot?.(candidates.map((c) => c.id))

  let archived = 0
  for (const candidate of candidates) {
    try {
      const result = await coldArchiveConversation(db, orgId, candidate.id, {
        cutoff,
        retentionDays: days,
        runs: options.runs,
      })
      if (result) archived += 1
    } catch (err) {
      console.error(
        `[governance] cold archival failed for conversation ${candidate.id}; it stays hot:`,
        err,
      )
    }
  }
  return archived
}

export interface ArchiveAllOrgsResult {
  orgsChecked: number
  archivedConversations: number
}

/**
 * Run cold archival across every org that configured
 * `conversation_retention_days >= 1` (#32). Orgs that never set a
 * window aren't even visited. Writes a scheduled audit event for each
 * org where at least one conversation went cold.
 */
export async function archiveAllOrgsInactiveConversations(
  db: Db,
  options: ArchiveInactiveConversationsOptions = {},
): Promise<ArchiveAllOrgsResult> {
  const rows = await db.all<{ org_id: string }>(
    `SELECT org_id
       FROM org_governance_policies
      WHERE conversation_retention_days IS NOT NULL
        AND conversation_retention_days >= 1`,
  )
  let archivedConversations = 0
  for (const row of rows) {
    try {
      const archived = await archiveInactiveConversations(db, row.org_id, options)
      if (archived > 0) {
        archivedConversations += archived
        const { AUDIT_ACTIONS, writeAudit } = await import('./audit.js')
        await writeAudit(db, {
          orgId: row.org_id,
          actorUserId: null,
          action: AUDIT_ACTIONS.orgRetentionArchive,
          targetType: 'org',
          targetId: row.org_id,
          metadata: { archivedConversations: archived, scheduled: true },
          ip: null,
        })
      }
    } catch (err) {
      console.error(`[governance] scheduled cold archival failed for org ${row.org_id}:`, err)
    }
  }
  return { orgsChecked: rows.length, archivedConversations }
}

export interface ConversationRetentionSchedulerOptions {
  runs?: RunRegistry
  intervalMs?: number
  onArchive?: (result: ArchiveAllOrgsResult) => void
  env?: NodeJS.ProcessEnv
}

/** Resolve conversation retention interval from explicit option, env, or 24h default. */
export function resolveConversationRetentionIntervalMs(
  options: Pick<ConversationRetentionSchedulerOptions, 'intervalMs' | 'env'> = {},
): number {
  if (typeof options.intervalMs === 'number' && Number.isFinite(options.intervalMs)) {
    return Math.floor(options.intervalMs)
  }
  const raw = (options.env ?? process.env)[CONVERSATION_RETENTION_INTERVAL_MS_ENV]?.trim()
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return parsed
  }
  return DEFAULT_CONVERSATION_RETENTION_INTERVAL_MS
}

/**
 * Start the periodic conversation retention scheduler (#32): runs an immediate
 * boot pass and repeats every `CONVERSATION_RETENTION_INTERVAL_MS` (default 24h).
 * Uses a non-overlapping guard, `unref()`, and returns an idempotent stop handle.
 */
export function startConversationRetentionScheduler(
  db: Db,
  options: ConversationRetentionSchedulerOptions = {},
): () => void {
  const intervalMs = resolveConversationRetentionIntervalMs(options)
  if (intervalMs <= 0) return () => undefined

  const onArchive =
    options.onArchive ??
    ((result: ArchiveAllOrgsResult) => {
      if (result.archivedConversations > 0) {
        console.info(
          `[governance] scheduled retention archived and compressed ${result.archivedConversations} conversation(s) across ${result.orgsChecked} org(s)`,
        )
      }
    })

  let running = false
  let stopped = false

  const tick = (): void => {
    if (stopped || running) return
    running = true
    void (async () => {
      try {
        const result = await archiveAllOrgsInactiveConversations(db, { runs: options.runs })
        if (!stopped) onArchive(result)
      } catch (err) {
        console.error('[governance] scheduled conversation retention pass failed:', err)
      } finally {
        running = false
      }
    })()
  }

  tick()
  const timer = setInterval(tick, intervalMs)
  if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
    ;(timer as unknown as { unref: () => void }).unref()
  }

  return () => {
    stopped = true
    clearInterval(timer)
  }
}

export function sealSiemSecret(secret: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = resolveInstanceSecretKey(env)
  if (!key) {
    throw new InstanceSecretKeyMissingError(
      'INSTANCE_SECRET_KEY is required to store a SIEM webhook signing secret',
    )
  }
  return encryptInstanceSecret(secret, key)
}

/* ------------------------------------------------------------------------- */
/* Durable per-org SIEM webhook outbox (#27, #70)                            */
/* ------------------------------------------------------------------------- */

/**
 * SIEM delivery keeps the exact JSON body of every audit event in
 * `siem_outbox` until the collector accepts it, and the counters an
 * admin needs in `siem_delivery_state`. The in-memory queue this
 * replaces lost events three quiet ways: a failed POST wasn't
 * requeued, shutdown cleared the backlog, and overflow dropped the
 * oldest event into a counter nothing exposed. Now a collector
 * outage leaves a visible, bounded backlog that drains in order when
 * the collector comes back, a restart resumes it, and every event
 * that really is dropped increments a count the governance panel
 * shows.
 *
 * The contract, precisely:
 *
 *   - **At-least-once, in order.** One dispatcher per org POSTs the
 *     oldest row; a failure keeps that row at the head under
 *     exponential backoff and a circuit breaker, so later events
 *     can't overtake it. A crash between a successful POST and the
 *     delete redelivers that one event -- the audit id in the body
 *     is the collector's dedupe key. A per-row lease keeps two hubs
 *     sharing a Postgres from POSTing the same row at once.
 *   - **Bounded.** At most {@link MAX_SIEM_QUEUE_PER_ORG} rows per
 *     org; overflow drops the oldest unleased rows and counts them.
 *     A dead collector therefore can't grow the database without
 *     bound, and the drop count says exactly how big the gap is.
 *   - **Destination-bound.** Each row remembers the URL it was
 *     queued for. Repointing or clearing the webhook drops (and
 *     counts) the old backlog instead of delivering events to a
 *     collector nobody queued them for.
 *   - **Signing fails closed.** A row queued while a signing secret
 *     was configured, or delivered while one is, is never sent
 *     unsigned: a missing `INSTANCE_SECRET_KEY`, an undecryptable
 *     secret, or a cleared secret keeps it queued with
 *     `signing_unavailable` as the last failure until signing works
 *     again (or overflow/an admin's URL change drops it, counted).
 */

const SIEM_CONFIG_CACHE_TTL_MS = 10_000
const SIEM_TOKEN_BUCKET_CAPACITY = 20
const SIEM_TOKEN_REFILL_PER_SEC = 10
const SIEM_BASE_BACKOFF_MS = 1_000
const SIEM_MAX_BACKOFF_MS = 60_000
const SIEM_CIRCUIT_BREAKER_THRESHOLD = 5
const SIEM_CIRCUIT_OPEN_MS = 60_000
/** How long one dispatcher owns a row; the POST itself times out at 5s. */
const SIEM_CLAIM_LEASE_MS = 30_000
/** A collector's reply body is never read for content, so cap it hard. */
const SIEM_MAX_RESPONSE_BYTES = 64 * 1024

interface CachedSiemConfig {
  db: Db
  url: string | null
  secretCiphertext: string | null
  expiresAt: number
}

interface SiemOutboxRow {
  id: string
  destination_url: string
  requires_signature: number
  body: string
  attempts: number
  claim_token: string | null
  claimed_at: string | null
}

interface OrgSiemDispatcher {
  db: Db
  orgId: string
  inFlight: boolean
  stopped: boolean
  tokens: number
  lastRefillAt: number
  nextAttemptAt: number
  timer: ReturnType<typeof setTimeout> | null
  /** Serialises enqueues so the overflow cap can't be raced past. */
  enqueueChain: Promise<void>
}

const siemConfigCache = new Map<string, CachedSiemConfig>()
const siemDispatchers = new Map<string, OrgSiemDispatcher>()

/** Invalidate cached SIEM webhook config (called when org governance changes). */
export function invalidateSiemConfigCache(orgId?: string): void {
  if (orgId) {
    siemConfigCache.delete(orgId)
  } else {
    siemConfigCache.clear()
  }
}

/**
 * Stop pending SIEM delivery timers (called on app close). The outbox
 * rows stay exactly where they are -- that's the point of persisting
 * them -- and the next hub start resumes delivery via
 * {@link resumeSiemDelivery}. A POST already in flight is allowed to
 * finish and record its outcome; it just can't schedule another.
 */
export function stopSiemDeliveryQueue(db?: Db): void {
  for (const [orgId, state] of siemDispatchers) {
    if (db && state.db !== db) continue
    state.stopped = true
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
    siemDispatchers.delete(orgId)
  }
  for (const [orgId, cached] of siemConfigCache) {
    if (db && cached.db !== db) continue
    siemConfigCache.delete(orgId)
  }
}

/**
 * Resume delivery for every org with a persisted backlog. Called when
 * a hub starts; a hub that died mid-outage picks the backlog up
 * without waiting for the next audit event to nudge it.
 */
export async function resumeSiemDelivery(db: Db): Promise<void> {
  try {
    const rows = await db.all<{ org_id: string }>('SELECT DISTINCT org_id FROM siem_outbox')
    for (const row of rows) {
      scheduleSiemDrain(getOrCreateDispatcher(db, row.org_id))
    }
  } catch {
    /* a backlog that can't be listed now still drains on the next audit event */
  }
}

/**
 * Try one org's backlog again right now, clearing any backoff a
 * failure armed before an admin changed the configuration. The token
 * bucket still applies, so this can't turn config saves into a flood;
 * it only stops a repaired secret or a repointed URL from waiting out
 * a circuit breaker that was measuring the old configuration.
 */
export function kickSiemDelivery(db: Db, orgId: string): void {
  const state = getOrCreateDispatcher(db, orgId)
  state.nextAttemptAt = 0
  if (state.timer) {
    clearTimeout(state.timer)
    state.timer = null
  }
  scheduleSiemDrain(state)
}

/**
 * Delivery health for one org, straight from the outbox and counters
 * (plus this hub's in-flight flag). Admin-facing via
 * `GET /api/org/governance/siem-delivery`; the reason strings are
 * fixed codes, never a collector response or the webhook URL.
 */
export async function getSiemDeliveryStats(db: Db, orgId: string): Promise<SiemDeliveryStats> {
  const depth = await db.get<{ queued: number | string; oldest: string | null }>(
    'SELECT COUNT(*) AS queued, MIN(created_at) AS oldest FROM siem_outbox WHERE org_id = $1',
    [orgId],
  )
  const state = await db.get<{
    dropped_count: number | string
    consecutive_failures: number
    last_failure_at: string | null
    last_failure_reason: string | null
    last_success_at: string | null
  }>('SELECT * FROM siem_delivery_state WHERE org_id = $1', [orgId])
  const dispatcher = siemDispatchers.get(orgId)
  return {
    queued: Number(depth?.queued ?? 0),
    oldestQueuedAt: depth?.oldest ?? null,
    inFlight: dispatcher?.db === db ? dispatcher.inFlight : false,
    droppedCount: Number(state?.dropped_count ?? 0),
    consecutiveFailures: state?.consecutive_failures ?? 0,
    lastFailureAt: state?.last_failure_at ?? null,
    lastFailureReason: state?.last_failure_reason ?? null,
    lastSuccessAt: state?.last_success_at ?? null,
  }
}

async function loadCachedSiemConfig(
  db: Db,
  orgId: string,
  fresh = false,
): Promise<{ url: string | null; secretCiphertext: string | null }> {
  const now = Date.now()
  const cached = siemConfigCache.get(orgId)
  if (!fresh && cached && cached.db === db && cached.expiresAt > now) {
    return { url: cached.url, secretCiphertext: cached.secretCiphertext }
  }
  const row = await db.get<{
    siem_webhook_url: string | null
    siem_webhook_secret_ciphertext: string | null
  }>(
    'SELECT siem_webhook_url, siem_webhook_secret_ciphertext FROM org_governance_policies WHERE org_id = $1',
    [orgId],
  )
  const url = row?.siem_webhook_url?.trim() || null
  const secretCiphertext = row?.siem_webhook_secret_ciphertext ?? null
  siemConfigCache.set(orgId, {
    db,
    url,
    secretCiphertext,
    expiresAt: now + SIEM_CONFIG_CACHE_TTL_MS,
  })
  return { url, secretCiphertext }
}

function getOrCreateDispatcher(db: Db, orgId: string): OrgSiemDispatcher {
  const existing = siemDispatchers.get(orgId)
  if (existing && existing.db === db && !existing.stopped) return existing
  if (existing?.timer) clearTimeout(existing.timer)
  const created: OrgSiemDispatcher = {
    db,
    orgId,
    inFlight: false,
    stopped: false,
    tokens: SIEM_TOKEN_BUCKET_CAPACITY,
    lastRefillAt: Date.now(),
    nextAttemptAt: 0,
    timer: null,
    enqueueChain: Promise.resolve(),
  }
  siemDispatchers.set(orgId, created)
  return created
}

async function recordSiemDrops(db: Db, orgId: string, count: number): Promise<void> {
  if (count <= 0) return
  await db.run(
    `INSERT INTO siem_delivery_state (org_id, dropped_count) VALUES ($1, $2)
     ON CONFLICT (org_id) DO UPDATE
       SET dropped_count = siem_delivery_state.dropped_count + EXCLUDED.dropped_count`,
    [orgId, count],
  )
}

/** Record one failed attempt and return the new consecutive-failure count. */
async function recordSiemFailure(db: Db, orgId: string, reason: string): Promise<number> {
  const row = await db.get<{ consecutive_failures: number }>(
    `INSERT INTO siem_delivery_state
       (org_id, consecutive_failures, last_failure_at, last_failure_reason)
     VALUES ($1, 1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE
       SET consecutive_failures = siem_delivery_state.consecutive_failures + 1,
           last_failure_at = EXCLUDED.last_failure_at,
           last_failure_reason = EXCLUDED.last_failure_reason
     RETURNING consecutive_failures`,
    [orgId, nowIso(), reason],
  )
  return row?.consecutive_failures ?? 1
}

async function recordSiemSuccess(db: Db, orgId: string): Promise<void> {
  await db.run(
    `INSERT INTO siem_delivery_state (org_id, consecutive_failures, last_success_at)
     VALUES ($1, 0, $2)
     ON CONFLICT (org_id) DO UPDATE
       SET consecutive_failures = 0, last_success_at = EXCLUDED.last_success_at`,
    [orgId, nowIso()],
  )
}

function refillTokens(state: OrgSiemDispatcher, now: number): void {
  const elapsedSec = Math.max(0, (now - state.lastRefillAt) / 1000)
  if (elapsedSec <= 0) return
  state.tokens = Math.min(
    SIEM_TOKEN_BUCKET_CAPACITY,
    state.tokens + elapsedSec * SIEM_TOKEN_REFILL_PER_SEC,
  )
  state.lastRefillAt = now
}

function scheduleSiemDrain(state: OrgSiemDispatcher, delayOverrideMs?: number): void {
  if (state.stopped || state.inFlight || state.timer) return
  const now = Date.now()
  refillTokens(state, now)
  const backoffDelay = Math.max(0, state.nextAttemptAt - now)
  const tokenDelay =
    state.tokens >= 1 ? 0 : Math.ceil(((1 - state.tokens) / SIEM_TOKEN_REFILL_PER_SEC) * 1000)
  const delayMs = delayOverrideMs ?? Math.max(backoffDelay, tokenDelay)
  if (delayMs > 0) {
    state.timer = setTimeout(() => {
      state.timer = null
      scheduleSiemDrain(state)
    }, delayMs)
    state.timer.unref?.()
    return
  }
  state.inFlight = true
  void drainSiemOutbox(state)
    .catch(() => ({ delayMs: 5_000 }))
    .then((next) => {
      // Clear the flag here and only here: a drain that scheduled its
      // own successor before returning would have that successor's
      // inFlight wiped by this very cleanup, and two drains could
      // then run at once.
      state.inFlight = false
      if (next) scheduleSiemDrain(state, next.delayMs)
    })
}

/**
 * Deliver at most one event (the head of the org's outbox), after
 * first clearing any head rows whose destination an admin has since
 * repointed or cleared. Returns how the caller should schedule the
 * next drain: right away (rate and backoff permitting) after a
 * success or failure, after a lease could expire when another hub
 * holds the head, and null when the outbox is empty.
 */
async function drainSiemOutbox(state: OrgSiemDispatcher): Promise<{ delayMs?: number } | null> {
  const { db, orgId } = state
  for (;;) {
    if (state.stopped) return null
    const row = await db.get<SiemOutboxRow>(
      'SELECT id, destination_url, requires_signature, body, attempts, claim_token, claimed_at FROM siem_outbox WHERE org_id = $1 ORDER BY seq ASC LIMIT 1',
      [orgId],
    )
    if (!row) return null

    // Lease the head row. A fresh lease held by another hub means that
    // hub is delivering this org right now; check back when the lease
    // could have expired rather than overtaking the head.
    const claimToken = newId()
    const leaseFloor = new Date(Date.now() - SIEM_CLAIM_LEASE_MS).toISOString()
    const claimed = await db.run(
      `UPDATE siem_outbox SET claim_token = $1, claimed_at = $2
        WHERE id = $3 AND (claim_token IS NULL OR claimed_at IS NULL OR claimed_at < $4)`,
      [claimToken, nowIso(), row.id, leaseFloor],
    )
    if (claimed === 0) return { delayMs: SIEM_CLAIM_LEASE_MS }
    const release = async (): Promise<void> => {
      await db
        .run('UPDATE siem_outbox SET claim_token = NULL, claimed_at = NULL WHERE id = $1 AND claim_token = $2', [
          row.id,
          claimToken,
        ])
        .catch(() => undefined)
    }
    const fail = async (reason: string, countAttempt: boolean, permanent = false): Promise<void> => {
      // A permanently refused head (4xx, redirect, blocked) must not
      // wedge every later event forever. Bounded attempts, then drop
      // counted. Network/5xx/signing keep retrying: those heal.
      if (permanent && row.attempts + 1 >= 5) {
        const dropped = await db.run('DELETE FROM siem_outbox WHERE id=$1 AND claim_token=$2',[row.id,claimToken]).catch(()=>0)
        await recordSiemDrops(db, orgId, dropped).catch(()=>undefined)
        await recordSiemFailure(db, orgId, reason).catch(()=>1)
        state.nextAttemptAt = 0
        return
      }
      if (countAttempt) {
        await db
          .run('UPDATE siem_outbox SET attempts = attempts + 1 WHERE id = $1 AND claim_token = $2', [
            row.id,
            claimToken,
          ])
          .catch(() => undefined)
      }
      await release()
      const failures = await recordSiemFailure(db, orgId, reason).catch(() => 1)
      state.nextAttemptAt =
        Date.now() +
        (failures >= SIEM_CIRCUIT_BREAKER_THRESHOLD
          ? SIEM_CIRCUIT_OPEN_MS
          : Math.min(SIEM_MAX_BACKOFF_MS, SIEM_BASE_BACKOFF_MS * 2 ** (failures - 1)))
    }

    const config = await loadCachedSiemConfig(db, orgId, true) // drain decides destination/signing; 10s cache is for enqueue hot path
    if (config.url !== row.destination_url) {
      // The admin repointed or cleared the webhook after this event
      // was queued. Delivering it to the new collector would hand
      // audit history to a destination nobody chose for it, so the
      // row goes -- counted, like every other drop.
      const dropped = await db.run('DELETE FROM siem_outbox WHERE id = $1 AND claim_token = $2', [
        row.id,
        claimToken,
      ])
      await recordSiemDrops(db, orgId, dropped)
      continue
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'MoreHelm-SIEM/0.15.1',
    }
    if (row.requires_signature === 1 || config.secretCiphertext) {
      // Fail closed (#70): an event queued under a signing secret, or
      // delivered while one is configured, never goes out unsigned
      // because the instance key went missing or the secret was
      // cleared. It stays at the head until signing works again.
      const key = resolveInstanceSecretKey(process.env)
      let secret: string | null = null
      if (key && config.secretCiphertext) {
        try {
          secret = decryptInstanceSecret(config.secretCiphertext, key)
        } catch {
          secret = null
        }
      }
      if (!secret) {
        await fail('signing_unavailable', false)
        return {}
      }
      const sig = createHmac('sha256', secret).update(row.body).digest('hex')
      headers['x-morehelm-signature'] = `sha256=${sig}`
    }

    refillTokens(state, Date.now())
    state.tokens = Math.max(0, state.tokens - 1)
    let status: number
    try {
      const allowPrivate = process.env.MOREHELM_SIEM_ALLOW_PRIVATE === '1'
      const res = await ssrfSafeFetch(row.destination_url, {
        method: 'POST',
        headers,
        body: row.body,
        timeoutMs: 5_000,
        allowPrivate,
        requireHttps: !allowPrivate,
        label: 'siemWebhookUrl',
        maxResponseBytes: SIEM_MAX_RESPONSE_BYTES,
      })
      status = res.status
    } catch (err) {
      // An oversized reply still carries its status: a collector that
      // answered 200 with a novel accepted the event, and redelivering
      // it forever would wedge the outbox behind a chatty success.
      // The SSRF errors carry an HTTP 400 of their own (they're
      // BadRequestErrors), so they have to be recognised before the
      // oversized-body status below, or a refused redirect would be
      // recorded as the collector answering 400.
      if (err instanceof SsrfRedirectError || err instanceof SsrfBlockedError) {
        await fail(err instanceof SsrfRedirectError ? 'redirect_refused' : 'blocked_destination', true, true)
        return {}
      }
      const carried = (err as { statusCode?: unknown } | null)?.statusCode
      if (typeof carried === 'number') {
        status = carried
      } else {
        await fail('network_error', true)
        return {}
      }
    }
    if (status < 200 || status >= 300) {
      await fail(`http_${status}`, true, status >= 400 && status < 500 && status !== 408 && status !== 429)
      return {}
    }
    await db.run('DELETE FROM siem_outbox WHERE id = $1 AND claim_token = $2', [row.id, claimToken])
    await recordSiemSuccess(db, orgId)
    state.nextAttemptAt = 0
    return {}
  }
}

/**
 * Queue one audit event for the org's configured SIEM webhook, with an
 * optional `X-MoreHelm-Signature: sha256=<hmac>` header at delivery
 * time. The row lands in `siem_outbox` before this resolves, bounded
 * at {@link MAX_SIEM_QUEUE_PER_ORG} per org (oldest unleased rows
 * dropped and counted on overflow), and delivery runs in the
 * background under a token bucket, exponential backoff, and a circuit
 * breaker. Never throws: an audit write must not fail because its
 * SIEM copy couldn't be queued.
 */
export async function deliverAuditToSiem(
  db: Db,
  payload: {
    id: string
    orgId: string
    actorUserId: string | null
    action: string
    targetType: string | null
    targetId: string | null
    metadataJson: string | null
    ip: string | null
    createdAt: string
  },
): Promise<boolean> {
  try {
    const config = await loadCachedSiemConfig(db, payload.orgId)
    if (!config.url) return false
    const destinationUrl = config.url

    let metadata: unknown = null
    if (payload.metadataJson) {
      try {
        metadata = JSON.parse(payload.metadataJson)
      } catch {
        metadata = null
      }
    }
    const body = JSON.stringify({
      id: payload.id,
      orgId: payload.orgId,
      actorUserId: payload.actorUserId,
      action: payload.action,
      targetType: payload.targetType,
      targetId: payload.targetId,
      metadata,
      ip: payload.ip,
      createdAt: payload.createdAt,
    })

    const enqueue = async (): Promise<void> => {
      const depth = await db.get<{ queued: number | string }>(
        'SELECT COUNT(*) AS queued FROM siem_outbox WHERE org_id = $1',
        [payload.orgId],
      )
      const excess = Number(depth?.queued ?? 0) + 1 - MAX_SIEM_QUEUE_PER_ORG
      if (excess > 0) {
        // Oldest first, but never a row a dispatcher currently holds:
        // dropping the leased head mid-POST would count a drop for an
        // event that may be about to land. The cap can therefore sit
        // one row over for the seconds a delivery is in flight.
        const leaseFloor = new Date(Date.now() - SIEM_CLAIM_LEASE_MS).toISOString()
        const dropped = await db.run(
          `DELETE FROM siem_outbox WHERE id IN (
             SELECT id FROM siem_outbox
              WHERE org_id = $1 AND (claim_token IS NULL OR claimed_at IS NULL OR claimed_at < $2)
              ORDER BY seq ASC LIMIT $3::int
           )`,
          [payload.orgId, leaseFloor, excess],
        )
        await recordSiemDrops(db, payload.orgId, dropped)
      }
      await db.run(
        `INSERT INTO siem_outbox
           (id, org_id, destination_url, requires_signature, body, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [payload.id, payload.orgId, destinationUrl, config.secretCiphertext ? 1 : 0, body, nowIso()],
      )
    }
    await enqueue()
    if (isRootDb(db)) scheduleSiemDrain(getOrCreateDispatcher(db,payload.orgId))
    return true
  } catch {
    /* SIEM queueing is best-effort and must never break audit writes or requests */
    return false
  }
}

const auditWriteChains = new Map<string, Promise<unknown>>()
/** Claim org's audit order synchronously, before config load or insert
 * can let concurrent writes overtake each other in outbox seq. */
export function serializeAuditWrite<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  const prior = auditWriteChains.get(orgId) ?? Promise.resolve()
  const run = prior.then(fn, fn)
  auditWriteChains.set(orgId, run.catch(() => undefined))
  return run
}
export function scheduleSiemAfterCommit(db: Db, orgId: string): void {
  scheduleSiemDrain(getOrCreateDispatcher(db, orgId))
}
