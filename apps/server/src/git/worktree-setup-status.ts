/**
 * In-memory worktree setup command status tracker (Wave 5A).
 *
 * Tracks the live lifecycle (`idle` | `running` | `succeeded` | `failed`) and
 * exit code of a conversation's worktree setup command so the Changes/Workspace
 * UI and queued-prompt holds can observe setup progress without requiring a
 * database schema migration.
 */

export type WorktreeSetupStatus = 'idle' | 'running' | 'succeeded' | 'failed'

export interface WorktreeSetupSnapshot {
  conversationId: string
  status: WorktreeSetupStatus
  command: string | null
  worktreePath: string | null
  exitCode: number | null
  error: string | null
  outputTail: string | null
  startedAt: string | null
  finishedAt: string | null
  updatedAt: string | null
}

interface StoredSetupRecord extends WorktreeSetupSnapshot {
  orgId: string
  userId: string
}

export interface WorktreeSetupStoreOptions {
  /** Maximum tracked conversations before oldest completed entries are evicted. */
  maxEntries?: number
  /** Maximum characters retained in `outputTail`. */
  maxOutputChars?: number
}

const DEFAULT_MAX_ENTRIES = 500
const DEFAULT_MAX_OUTPUT_CHARS = 4096

function clipTail(raw: string | null | undefined, maxChars: number): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  if (raw.length <= maxChars) return raw
  return raw.slice(raw.length - maxChars)
}

function clipText(raw: string | null | undefined, maxChars: number): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars)
}

export class WorktreeSetupStore {
  private readonly records = new Map<string, StoredSetupRecord>()
  private readonly maxEntries: number
  private readonly maxOutputChars: number

  constructor(opts: WorktreeSetupStoreOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES)
    this.maxOutputChars = Math.max(16, opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS)
  }

  size(): number {
    return this.records.size
  }

  get(orgId: string, conversationId: string): WorktreeSetupSnapshot {
    const row = this.records.get(conversationId)
    if (!row || row.orgId !== orgId) {
      return {
        conversationId,
        status: 'idle',
        command: null,
        worktreePath: null,
        exitCode: null,
        error: null,
        outputTail: null,
        startedAt: null,
        finishedAt: null,
        updatedAt: null,
      }
    }
    return this.toSnapshot(row)
  }

  /** True while the worktree setup command for `conversationId` is actively running. */
  isRunning(orgId: string, conversationId: string): boolean {
    const row = this.records.get(conversationId)
    return Boolean(row && row.orgId === orgId && row.status === 'running')
  }

  markRunning(input: {
    orgId: string
    userId: string
    conversationId: string
    worktreePath?: string | null
    command?: string | null
  }): WorktreeSetupSnapshot {
    const now = new Date().toISOString()
    const record: StoredSetupRecord = {
      orgId: input.orgId,
      userId: input.userId,
      conversationId: input.conversationId,
      status: 'running',
      command: clipText(input.command, 512),
      worktreePath: clipText(input.worktreePath, 1024),
      exitCode: null,
      error: null,
      outputTail: null,
      startedAt: now,
      finishedAt: null,
      updatedAt: now,
    }
    this.setRecord(input.conversationId, record)
    return this.toSnapshot(record)
  }

  markCompleted(input: {
    orgId: string
    userId: string
    conversationId: string
    exitCode: number
    worktreePath?: string | null
    command?: string | null
    outputTail?: string | null
    error?: string | null
  }): WorktreeSetupSnapshot {
    const now = new Date().toISOString()
    const existing = this.records.get(input.conversationId)
    const sameOrg = existing && existing.orgId === input.orgId ? existing : null
    const exitCode = Number.isFinite(input.exitCode) ? Math.trunc(input.exitCode) : 1
    const status: WorktreeSetupStatus = exitCode === 0 ? 'succeeded' : 'failed'

    const record: StoredSetupRecord = {
      orgId: input.orgId,
      userId: input.userId,
      conversationId: input.conversationId,
      status,
      command: clipText(input.command, 512) ?? sameOrg?.command ?? null,
      worktreePath: clipText(input.worktreePath, 1024) ?? sameOrg?.worktreePath ?? null,
      exitCode,
      error: status === 'failed' ? clipText(input.error, 512) ?? `setup exited with code ${exitCode}` : null,
      outputTail: clipTail(input.outputTail, this.maxOutputChars),
      startedAt: sameOrg?.startedAt ?? now,
      finishedAt: now,
      updatedAt: now,
    }
    this.setRecord(input.conversationId, record)
    return this.toSnapshot(record)
  }

  clear(orgId: string, conversationId: string): void {
    const existing = this.records.get(conversationId)
    if (existing && existing.orgId === orgId) {
      this.records.delete(conversationId)
    }
  }

  private setRecord(conversationId: string, record: StoredSetupRecord): void {
    // Re-insert so Map iteration order tracks most-recently-updated last.
    this.records.delete(conversationId)
    this.records.set(conversationId, record)
    this.evictIfNeeded()
  }

  private evictIfNeeded(): void {
    if (this.records.size <= this.maxEntries) return
    // First evict oldest non-running entries.
    for (const [key, value] of this.records) {
      if (this.records.size <= this.maxEntries) return
      if (value.status !== 'running') {
        this.records.delete(key)
      }
    }
    // If still above cap (all running), evict oldest entries.
    for (const key of this.records.keys()) {
      if (this.records.size <= this.maxEntries) return
      this.records.delete(key)
    }
  }

  private toSnapshot(row: StoredSetupRecord): WorktreeSetupSnapshot {
    return {
      conversationId: row.conversationId,
      status: row.status,
      command: row.command,
      worktreePath: row.worktreePath,
      exitCode: row.exitCode,
      error: row.error,
      outputTail: row.outputTail,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      updatedAt: row.updatedAt,
    }
  }
}

export function createWorktreeSetupStore(opts?: WorktreeSetupStoreOptions): WorktreeSetupStore {
  return new WorktreeSetupStore(opts)
}
