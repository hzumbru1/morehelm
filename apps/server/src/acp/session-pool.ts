/**
 * Warm ACP session pool.
 *
 * Reuses live, already-initialized ACP sessions across follow-up turns of the
 * same conversation so interactive chats avoid paying process spawn +
 * `initialize` + `session/new` + `session/set_config_option` latency on every
 * prompt.
 *
 * Security & isolation invariants:
 * - Keys are strictly `(orgId, userId, conversationId, deviceId, configFingerprint)`,
 *   where `configFingerprint` is a SHA-256 hash of
 *   `(model, cwd, planMode, computerUse, mcpSignature, sharedModelSlug)` (plus
 *   an optional local env signature so provider credential rotations invalidate
 *   warm children immediately). A session is never shared across orgs, users,
 *   conversations, devices, or differing configurations.
 * - Single-flight locking: a checked-out (`busy`) session is never handed to a
 *   concurrent caller.
 * - Bounded LRU capacity (`DEFAULT_ACP_POOL_MAX_SESSIONS = 20`) and idle TTL
 *   (`DEFAULT_ACP_POOL_IDLE_TTL_MS = 10 min`, timer `unref`d so it never keeps
 *   the process alive).
 * - Epoch-based race guard: disposal calls bump invalidation epochs
 *   synchronously so a turn finishing concurrently with a config change,
 *   branch switch, device disconnect, offboarding, recovery hold, or backup
 *   restore can never park a stale session back into the pool.
 */
import { createHash } from 'node:crypto'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { ConversationApprovalMode, DeviceSandboxMode, PromptEffort } from '@morehelm/shared'
import { SessionGrantLeaseStore, type SessionGrantLeaseScope } from './session-grant-lease.js'

/** Default maximum number of warm ACP sessions retained in memory. */
export const DEFAULT_ACP_POOL_MAX_SESSIONS = 20
/** Default idle TTL before an unused warm ACP session is evicted and disposed (10 minutes). */
export const DEFAULT_ACP_POOL_IDLE_TTL_MS = 10 * 60_000
/** Default background idle sweep cadence (1 minute; timer is unref'd). */
export const DEFAULT_ACP_POOL_SWEEP_INTERVAL_MS = 60_000

/** Minimal session contract managed by {@link AcpSessionPool}. */
export interface PoolableAcpSession {
  readonly sessionId: string | null
  readonly pid: number | null
  isAlive(): boolean
  onDead(listener: () => void): () => void
  dispose(options?: { skipSessionClose?: boolean }): Promise<void>
}

/** Inputs hashed into {@link AcpSessionPoolKey.configFingerprint}. */
export interface AcpConfigFingerprintInput {
  harness?: string
  model: string | null | undefined
  cwd: string | null | undefined
  planMode: boolean
  computerUse: boolean
  browserBridge?: boolean
  mcpSignature: string
  sharedModelSlug: string | null | undefined
  /** Project whose context this run gets. Losing access must drop the warm session that already read it. */
  projectId?: string | null
  /** Conversation tool approval mode (`ask` | `auto_sandbox` | `auto_all`). */
  approvalMode?: ConversationApprovalMode
  /** Effective device sandbox mode (`none` | `read-only` | `workspace`). */
  deviceSandboxMode?: DeviceSandboxMode
  /** Org governance flag permitting `auto_all` on unsandboxed (`none`) devices. */
  allowAutoApproveUnsandboxed?: boolean
  /**
   * Optional secret-free SHA-256 hash of local child environment overrides
   * (e.g. sealed org provider keys or local provider endpoints) so credential
   * changes immediately invalidate cached local processes.
   */
  envSignature?: string
  /** Optional per-turn thinking / reasoning effort (`low` | `medium` | `high`). */
  effort?: PromptEffort | null
}

/** Strict isolation key for a warm ACP session. */
export interface AcpSessionPoolKey {
  orgId: string
  userId: string
  conversationId: string
  deviceId: string
  configFingerprint: string
}

/** Snapshot of invalidation epochs taken at checkout time. */
export interface AcpCheckoutEpochs {
  global: number
  org: number
  user: number
  device: number
  conversation: number
}

/** Outcome of {@link AcpSessionPool.checkout}. */
export interface AcpSessionCheckout<TSession extends PoolableAcpSession = PoolableAcpSession> {
  /** Warm session checked out exclusively for this turn, or null for cold spawn. */
  session: TSession | null
  /** True when a matching pooled session exists but is currently busy on another turn. */
  busy: boolean
  /** Epoch snapshot used by {@link AcpSessionPool.release} to reject stale returns. */
  readonly epochs: AcpCheckoutEpochs
}

export interface AcpSessionPoolOptions {
  /** Maximum warm sessions held in the pool (default 20). */
  maxSessions?: number
  /** Idle TTL in milliseconds (default 10 minutes). */
  idleTtlMs?: number
  /** Periodic sweep interval in milliseconds (default 1 minute; 0 disables timer). */
  sweepIntervalMs?: number
  /** Clock function (injectable for deterministic tests). */
  now?: () => number
}

export interface AcpSessionPoolStats {
  size: number
  idle: number
  busy: number
  hits: number
  misses: number
  evictions: number
  disposals: number
  fallbacks: number
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Compute the deterministic SHA-256 fingerprint of an ACP session's effective
 * runtime configuration. Any change to model, cwd, plan mode, computer use,
 * MCP signature, shared model slug, or local env signature produces a new hash.
 */
export function computeAcpConfigFingerprint(input: AcpConfigFingerprintInput): string {
  const canonical = JSON.stringify({
    harness: input.harness ?? null,
    model: input.model ?? null,
    cwd: input.cwd ?? null,
    planMode: Boolean(input.planMode),
    computerUse: Boolean(input.computerUse),
    browserBridge: Boolean(input.browserBridge),
    mcpSignature: input.mcpSignature ?? '',
    sharedModelSlug: input.sharedModelSlug ?? null,
    approvalMode: input.approvalMode ?? 'ask',
    deviceSandboxMode: input.deviceSandboxMode ?? 'none',
    allowAutoApproveUnsandboxed: input.allowAutoApproveUnsandboxed ?? true,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.envSignature ? { envSignature: input.envSignature } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
  })
  return sha256Hex(canonical)
}

/**
 * Compute a secret-free SHA-256 signature over the effective MCP server list
 * attached to a session. Header/env values are hashed before folding so raw
 * credentials never appear in keys while rotations still invalidate cache.
 */
export function computeMcpSignature(servers: readonly McpServer[] | undefined): string {
  if (!servers || servers.length === 0) return ''
  const normalized = servers
    .map((server) => {
      const rec = server as unknown as Record<string, unknown>
      const type = typeof rec.type === 'string' ? rec.type : 'stdio'
      const name = typeof rec.name === 'string' ? rec.name : ''
      const url = typeof rec.url === 'string' ? rec.url : null
      const command = typeof rec.command === 'string' ? rec.command : null
      const args = Array.isArray(rec.args) ? rec.args.map(String) : []
      const headers = Array.isArray(rec.headers)
        ? rec.headers
            .map((h) => {
              const entry = h as { name?: unknown; value?: unknown }
              return [String(entry.name ?? ''), sha256Hex(String(entry.value ?? ''))] as const
            })
            .sort(([a], [b]) => a.localeCompare(b))
        : []
      const env = Array.isArray(rec.env)
        ? rec.env
            .map((e) => {
              const entry = e as { name?: unknown; value?: unknown }
              return [String(entry.name ?? ''), sha256Hex(String(entry.value ?? ''))] as const
            })
            .sort(([a], [b]) => a.localeCompare(b))
        : []
      return { type, name, url, command, args, headers, env }
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type))
  return sha256Hex(JSON.stringify(normalized))
}

/**
 * Compute a secret-free SHA-256 signature over local child `extraEnv` values so
 * provider API key or local-provider config changes invalidate pooled children.
 */
export function computeEnvSignature(extraEnv: Record<string, string> | undefined): string {
  if (!extraEnv) return ''
  const pairs = Object.entries(extraEnv)
    .filter(([, value]) => typeof value === 'string' && value.length > 0)
    .map(([key, value]) => [key, sha256Hex(value)] as const)
    .sort(([a], [b]) => a.localeCompare(b))
  if (pairs.length === 0) return ''
  return sha256Hex(JSON.stringify(pairs))
}

function compositePoolKey(key: AcpSessionPoolKey): string {
  return `${key.orgId}\0${key.userId}\0${key.conversationId}\0${key.deviceId}\0${key.configFingerprint}`
}

function conversationScopeKey(orgId: string, conversationId: string): string {
  return `${orgId}\0${conversationId}`
}

function deviceScopeKey(orgId: string, deviceId: string): string {
  return `${orgId}\0${deviceId}`
}

function userScopeKey(orgId: string, userId: string): string {
  return `${orgId}\0${userId}`
}

interface PoolEntry<TSession extends PoolableAcpSession> {
  readonly compositeKey: string
  readonly key: AcpSessionPoolKey
  readonly session: TSession
  busy: boolean
  disposeOnRelease: boolean
  lastUsedAt: number
  unsubDead: (() => void) | null
}

/** Maximum entries kept in each per-scope invalidation epoch map before pruning old scopes. */
const MAX_EPOCH_MAP_ENTRIES = 2_048

export class AcpSessionPool<TSession extends PoolableAcpSession = PoolableAcpSession> {
  private readonly maxSessions: number
  private readonly idleTtlMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, PoolEntry<TSession>>()
  private readonly bySession = new WeakMap<TSession, PoolEntry<TSession>>()
  private readonly sweepTimer: ReturnType<typeof setInterval> | null

  private closed = false
  private globalEpoch = 0
  private readonly orgEpochs = new Map<string, number>()
  private readonly userEpochs = new Map<string, number>()
  private readonly deviceEpochs = new Map<string, number>()
  private readonly conversationEpochs = new Map<string, number>()
  private readonly grantLeases = new SessionGrantLeaseStore()

  private hits = 0
  private misses = 0
  private evictions = 0
  private disposals = 0
  private fallbacks = 0

  constructor(options: AcpSessionPoolOptions = {}) {
    this.maxSessions = Math.max(0, Math.floor(options.maxSessions ?? DEFAULT_ACP_POOL_MAX_SESSIONS))
    this.idleTtlMs = Math.max(0, Math.floor(options.idleTtlMs ?? DEFAULT_ACP_POOL_IDLE_TTL_MS))
    this.now = options.now ?? Date.now

    const sweepMs = options.sweepIntervalMs ?? DEFAULT_ACP_POOL_SWEEP_INTERVAL_MS
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.sweepExpired().catch(() => undefined)
      }, sweepMs)
      this.sweepTimer.unref?.()
    } else {
      this.sweepTimer = null
    }
  }

  /**
   * Attempt to check out an idle warm session matching `key`.
   *
   * - Enforces single-flight locking: if a matching session is currently `busy`,
   *   returns `{ session: null, busy: true }` and never shares it.
   * - Evicts any stale idle session for the same `(orgId, conversationId)` that
   *   carries a different key (config/model/cwd/planMode/MCP/device changed).
   * - Evicts dead or TTL-expired sessions transparently before returning `null`.
   */
  checkout(key: AcpSessionPoolKey): AcpSessionCheckout<TSession> {
    this.pruneExpiredSync()
    const epochs = this.captureEpochs(key)
    if (this.closed || this.maxSessions === 0) {
      this.misses += 1
      return { session: null, busy: false, epochs }
    }

    const cKey = compositePoolKey(key)

    // Any existing session for the same conversation under a different key
    // (config/device/user changed) is stale and must be disposed immediately.
    for (const [existingKey, existing] of [...this.entries.entries()]) {
      if (
        existingKey !== cKey &&
        existing.key.orgId === key.orgId &&
        existing.key.conversationId === key.conversationId
      ) {
        this.detachEntry(existing)
        if (existing.busy) {
          existing.disposeOnRelease = true
        } else {
          this.disposals += 1
          void existing.session.dispose().catch(() => undefined)
        }
      }
    }

    const entry = this.entries.get(cKey)
    if (!entry) {
      this.misses += 1
      return { session: null, busy: false, epochs }
    }
    if (entry.busy) {
      this.misses += 1
      return { session: null, busy: true, epochs }
    }

    const ageMs = this.now() - entry.lastUsedAt
    if (!entry.session.isAlive() || (this.idleTtlMs > 0 && ageMs >= this.idleTtlMs)) {
      this.detachEntry(entry)
      this.disposals += 1
      void entry.session.dispose().catch(() => undefined)
      this.misses += 1
      return { session: null, busy: false, epochs }
    }

    entry.busy = true
    entry.lastUsedAt = this.now()
    // Refresh LRU position (move to MRU tail).
    this.entries.delete(cKey)
    this.entries.set(cKey, entry)
    this.hits += 1
    return { session: entry.session, busy: false, epochs }
  }

  /**
   * Return a clean, alive session back to the pool as warm & idle.
   *
   * Returns `true` if retained in the pool, or `false` if disposed instead
   * (e.g., pool closed, session dead, concurrent invalidation bumped an epoch,
   * or capacity full with all slots busy).
   */
  async release(
    key: AcpSessionPoolKey,
    session: TSession,
    checkout?: AcpSessionCheckout<TSession>,
  ): Promise<boolean> {
    const existingEntry = this.bySession.get(session)
    const epochsStillValid = checkout ? this.epochsCurrent(key, checkout.epochs) : !this.closed

    if (
      this.closed ||
      this.maxSessions === 0 ||
      !session.isAlive() ||
      !epochsStillValid ||
      existingEntry?.disposeOnRelease
    ) {
      await this.discard(session)
      return false
    }

    const cKey = compositePoolKey(key)

    if (existingEntry) {
      if (this.entries.get(existingEntry.compositeKey) !== existingEntry) {
        await this.discard(session)
        return false
      }
      existingEntry.busy = false
      existingEntry.lastUsedAt = this.now()
      this.entries.delete(existingEntry.compositeKey)
      this.entries.set(existingEntry.compositeKey, existingEntry)
      return true
    }

    // Newly cold-spawned session joining the pool.
    // Dispose any stale idle session for the same conversation or exact key first.
    const toDispose: TSession[] = []
    for (const [otherKey, other] of [...this.entries.entries()]) {
      const sameKey = otherKey === cKey
      const sameConversation =
        other.key.orgId === key.orgId && other.key.conversationId === key.conversationId
      if (!sameKey && !sameConversation) continue
      if (other.busy) {
        if (sameKey) {
          // Another turn is still actively using a session for this exact key;
          // do not overwrite it — dispose the extra cold session instead.
          this.disposals += 1
          await session.dispose().catch(() => undefined)
          return false
        }
        other.disposeOnRelease = true
        this.detachEntry(other)
      } else {
        this.detachEntry(other)
        this.disposals += 1
        toDispose.push(other.session)
      }
    }

    // Enforce bounded LRU capacity by evicting the oldest idle session(s).
    this.pruneExpiredSync()
    while (this.entries.size >= this.maxSessions) {
      const victim = this.findOldestIdleEntry()
      if (!victim) {
        // Every slot is currently busy; stay strictly within maxSessions.
        this.disposals += 1
        await Promise.allSettled([
          session.dispose(),
          ...toDispose.map((s) => s.dispose()),
        ])
        return false
      }
      this.detachEntry(victim)
      this.evictions += 1
      this.disposals += 1
      toDispose.push(victim.session)
    }

    const entry: PoolEntry<TSession> = {
      compositeKey: cKey,
      key: { ...key },
      session,
      busy: false,
      disposeOnRelease: false,
      lastUsedAt: this.now(),
      unsubDead: null,
    }
    entry.unsubDead = session.onDead(() => {
      if (this.entries.get(cKey) === entry && !entry.busy) {
        this.detachEntry(entry)
        this.disposals += 1
        void entry.session.dispose().catch(() => undefined)
      }
    })
    this.entries.set(cKey, entry)
    this.bySession.set(session, entry)

    if (toDispose.length > 0) {
      await Promise.allSettled(toDispose.map((s) => s.dispose()))
    }
    return true
  }

  /** Immediately remove and dispose a session (error, cancel, or fallback). */
  async discard(session: TSession, options?: { skipSessionClose?: boolean }): Promise<void> {
    const entry = this.bySession.get(session)
    if (entry) {
      entry.busy = false
      entry.disposeOnRelease = true
      this.detachEntry(entry)
    }
    this.disposals += 1
    await session.dispose(options).catch(() => undefined)
  }

  /** Record a transparent cold-spawn fallback triggered after a warm session failed. */
  noteFallback(): void {
    this.fallbacks += 1
  }

  /**
   * Capture an invalidation-epoch snapshot without checking out an idle
   * session (used after a cold fallback or pre-prepared cold session).
   */
  snapshotEpochs(key: AcpSessionPoolKey): AcpSessionCheckout<TSession> {
    return { session: null, busy: false, epochs: this.captureEpochs(key) }
  }

  /** Sweep idle sessions that have died or exceeded the idle TTL. */
  async sweepExpired(): Promise<number> {
    const expired = this.collectExpiredIdleEntries()
    if (expired.length === 0) return 0
    await Promise.allSettled(expired.map((s) => s.dispose()))
    return expired.length
  }

  /** Dispose all pooled sessions for one conversation in an org. */
  async disposeForConversation(orgId: string, conversationId: string): Promise<number> {
    this.bumpEpoch(this.conversationEpochs, conversationScopeKey(orgId, conversationId))
    return this.disposeMatching(
      (entry) => entry.key.orgId === orgId && entry.key.conversationId === conversationId,
    )
  }

  /** Dispose all pooled sessions targeting one device in an org. */
  async disposeForDevice(orgId: string, deviceId: string): Promise<number> {
    this.bumpEpoch(this.deviceEpochs, deviceScopeKey(orgId, deviceId))
    return this.disposeMatching(
      (entry) => entry.key.orgId === orgId && entry.key.deviceId === deviceId,
    )
  }

  /** Dispose all pooled sessions owned by one user in an org (offboarding / recovery hold). */
  async disposeForUser(orgId: string, userId: string): Promise<number> {
    this.bumpEpoch(this.userEpochs, userScopeKey(orgId, userId))
    return this.disposeMatching(
      (entry) => entry.key.orgId === orgId && entry.key.userId === userId,
    )
  }

  /** Dispose all pooled sessions owned by one user on a specific device (grant revoke/expiry). */
  async disposeForUserOnDevice(
    orgId: string,
    userId: string,
    deviceId: string,
  ): Promise<number> {
    this.bumpEpoch(this.userEpochs, userScopeKey(orgId, userId))
    this.bumpEpoch(this.deviceEpochs, deviceScopeKey(orgId, deviceId))
    return this.disposeMatching(
      (entry) =>
        entry.key.orgId === orgId &&
        entry.key.userId === userId &&
        entry.key.deviceId === deviceId,
    )
  }

  /** Dispose all pooled sessions belonging to an org (org MCP/governance mutation). */
  async disposeForOrg(orgId: string): Promise<number> {
    this.bumpEpoch(this.orgEpochs, orgId)
    return this.disposeMatching((entry) => entry.key.orgId === orgId)
  }

  /** Dispose every pooled session across all orgs (backup restore / shutdown). */
  async disposeAll(): Promise<number> {
    this.globalEpoch += 1
    this.grantLeases.clear()
    return this.disposeMatching(() => true)
  }

  /**
   * Return a stable 256-bit Bearer token bound to `(org, user, conversation, device, slot)`
   * while all pool invalidation epochs remain unchanged, so hub-internal MCP and shared-model
   * grants keep warm ACP sessions alive without staying armed between runs.
   */
  leaseSessionGrantToken(scope: SessionGrantLeaseScope): string {
    const epochs = this.captureEpochs({
      orgId: scope.orgId,
      userId: scope.userId,
      conversationId: scope.conversationId,
      deviceId: scope.deviceId,
      configFingerprint: '',
    })
    return this.grantLeases.lease(scope, epochs, this.now(), this.idleTtlMs)
  }

  /** Stop the background idle sweep timer and dispose all pooled sessions. */
  async close(): Promise<number> {
    this.closed = true
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    return this.disposeAll()
  }

  /** True when an alive idle session is parked for the exact key. */
  hasIdleSession(key: AcpSessionPoolKey): boolean {
    const entry = this.entries.get(compositePoolKey(key))
    if (!entry || entry.busy || !entry.session.isAlive()) return false
    if (this.idleTtlMs > 0 && this.now() - entry.lastUsedAt >= this.idleTtlMs) return false
    return true
  }

  /** Snapshot of pool counters for tests and diagnostics. */
  stats(): AcpSessionPoolStats {
    let busy = 0
    let idle = 0
    for (const entry of this.entries.values()) {
      if (entry.busy) busy += 1
      else idle += 1
    }
    return {
      size: this.entries.size,
      idle,
      busy,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      disposals: this.disposals,
      fallbacks: this.fallbacks,
    }
  }

  // -- internals ------------------------------------------------------------

  private captureEpochs(key: AcpSessionPoolKey): AcpCheckoutEpochs {
    return {
      global: this.globalEpoch,
      org: this.orgEpochs.get(key.orgId) ?? 0,
      user: this.userEpochs.get(userScopeKey(key.orgId, key.userId)) ?? 0,
      device: this.deviceEpochs.get(deviceScopeKey(key.orgId, key.deviceId)) ?? 0,
      conversation:
        this.conversationEpochs.get(conversationScopeKey(key.orgId, key.conversationId)) ?? 0,
    }
  }

  private epochsCurrent(key: AcpSessionPoolKey, captured: AcpCheckoutEpochs): boolean {
    return (
      this.globalEpoch === captured.global &&
      (this.orgEpochs.get(key.orgId) ?? 0) === captured.org &&
      (this.userEpochs.get(userScopeKey(key.orgId, key.userId)) ?? 0) === captured.user &&
      (this.deviceEpochs.get(deviceScopeKey(key.orgId, key.deviceId)) ?? 0) === captured.device &&
      (this.conversationEpochs.get(conversationScopeKey(key.orgId, key.conversationId)) ?? 0) ===
        captured.conversation
    )
  }

  private bumpEpoch(map: Map<string, number>, scopeKey: string): void {
    const next = (map.get(scopeKey) ?? 0) + 1
    map.delete(scopeKey)
    map.set(scopeKey, next)
    while (map.size > MAX_EPOCH_MAP_ENTRIES) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  private detachEntry(entry: PoolEntry<TSession>): void {
    if (this.entries.get(entry.compositeKey) === entry) {
      this.entries.delete(entry.compositeKey)
    }
    if (entry.unsubDead) {
      entry.unsubDead()
      entry.unsubDead = null
    }
    this.bySession.delete(entry.session)
  }

  private findOldestIdleEntry(): PoolEntry<TSession> | null {
    for (const entry of this.entries.values()) {
      if (!entry.busy) return entry
    }
    return null
  }

  private collectExpiredIdleEntries(): TSession[] {
    const now = this.now()
    const expired: TSession[] = []
    for (const entry of [...this.entries.values()]) {
      if (entry.busy) continue
      const ttlExpired = this.idleTtlMs > 0 && now - entry.lastUsedAt >= this.idleTtlMs
      if (!entry.session.isAlive() || ttlExpired) {
        this.detachEntry(entry)
        this.disposals += 1
        expired.push(entry.session)
      }
    }
    return expired
  }

  private pruneExpiredSync(): void {
    const expired = this.collectExpiredIdleEntries()
    for (const session of expired) {
      void session.dispose().catch(() => undefined)
    }
  }

  private async disposeMatching(
    predicate: (entry: PoolEntry<TSession>) => boolean,
  ): Promise<number> {
    const toDispose: TSession[] = []
    let count = 0
    for (const entry of [...this.entries.values()]) {
      if (!predicate(entry)) continue
      count += 1
      entry.disposeOnRelease = true
      this.detachEntry(entry)
      if (!entry.busy) {
        this.disposals += 1
        toDispose.push(entry.session)
      }
    }
    if (toDispose.length > 0) {
      await Promise.allSettled(toDispose.map((s) => s.dispose()))
    }
    return count
  }
}

/** Create one warm ACP session pool per hub instance. */
export function createAcpSessionPool<TSession extends PoolableAcpSession = PoolableAcpSession>(
  options: AcpSessionPoolOptions = {},
): AcpSessionPool<TSession> {
  return new AcpSessionPool<TSession>(options)
}
