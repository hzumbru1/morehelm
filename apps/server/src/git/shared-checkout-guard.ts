/**
 * Shared-checkout active-run guard and per-checkout git operation mutex.
 *
 * Prevents destructive branch switches, checkouts, and pulls from mutating a
 * working tree while another live agent chat run is actively reading/writing
 * files inside that exact checkout, while still allowing parallel work in
 * separate git worktrees (including worktrees nested inside the main repo).
 *
 * Also serializes concurrent mutating git operations targeting the same
 * `(deviceId, canonicalCheckoutRoot)` through a lightweight in-process FIFO
 * mutex so overlapping commits, pushes, pulls, or branch switches cannot race
 * on `.git/index.lock`.
 */
import { trimEndChars } from '@morehelm/shared'
import { posix, resolve, win32 } from 'node:path'
import type { DeviceGit } from '../device/git-exec.js'
import { resolveLocalGitCheckoutRoot } from '../device/git-local.js'
import type { ActiveRun, RunRegistry } from '../runs.js'
import { ConflictError } from '../tenancy.js'

export interface CheckoutResolutionInput {
  kind: 'local' | 'open-terminal'
  path: string
  /** Optional read-only git runner for resolving the worktree/repo toplevel. */
  git?: DeviceGit
}

export interface AssertCheckoutIdleInput {
  runs?: RunRegistry | null
  orgId: string
  actorUserId: string
  deviceId: string
  kind: 'local' | 'open-terminal'
  path?: string | null
  /** Optional read-only git runner scoped to `path`. */
  git?: DeviceGit
  /**
   * Optional factory producing a read-only git runner for an active run's own
   * `cwd` (used for remote Open Terminal devices so nested worktrees resolve
   * cleanly without false positives).
   */
  gitForPath?: (runPath: string) => DeviceGit
  /** Conversation id of the caller's own chat, if exempting self. */
  excludeConversationId?: string | null
  /** Human-readable verb phrase for conflict errors (e.g. 'switch branches'). */
  operation: string
}

export interface CheckoutIdleResult {
  canonicalRoot: string | null
}

function isWindowsPath(rawPath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\')
}

function trimTrailingPathSeparators(value: string, minLength: number): string {
  let end = value.length
  while (end > minLength) {
    const ch = value[end - 1]
    if (ch === '/' || ch === '\\') end -= 1
    else break
  }
  return end === value.length ? value : value.slice(0, end)
}

/** Normalize a remote or local path string without touching the filesystem. */
export function normalizeCheckoutPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (isWindowsPath(trimmed)) {
    const norm = win32.normalize(trimmed)
    return trimTrailingPathSeparators(norm, 3)
  }
  const norm = posix.normalize(trimmed.replace(/\\/g, '/'))
  return norm.length > 1 ? trimEndChars(norm, '/') || '/' : norm
}

/** Canonical comparison key (case-folded on Windows drive paths). */
export function checkoutComparisonKey(canonicalRoot: string): string {
  const normalized = normalizeCheckoutPath(canonicalRoot)
  if (!normalized) return ''
  return isWindowsPath(normalized) ? normalized.toLowerCase() : normalized
}

/**
 * Resolve a directory path to the canonical root of its git checkout/worktree.
 *
 * Uses `git rev-parse --show-toplevel` (NEVER `--git-common-dir`):
 * - Subdirectories inside a repo collapse to the repo's checkout root.
 * - Symlinks pointing to a repo or subdirectory collapse via `realpath`
 *   inside `resolveLocalGitCheckoutRoot` (which also enforces
 *   `MOREHELM_WORKSPACE_ROOT`).
 * - Separate `git worktree` checkouts (whether sibling or nested inside
 *   `.worktrees/`) each return their OWN toplevel and therefore NEVER collide
 *   with the main checkout or with each other.
 */
export async function resolveCanonicalCheckoutRoot(
  input: CheckoutResolutionInput,
): Promise<string> {
  const raw = input.path.trim()
  if (!raw) return ''

  if (input.kind === 'local') {
    if (input.git) {
      try {
        const top = await input.git(['rev-parse', '--show-toplevel'])
        if (top.exitCode === 0 && top.stdout.trim()) {
          const line = top.stdout.trim().split(/\r?\n/)[0]?.trim()
          if (line) return normalizeCheckoutPath(line)
        }
      } catch {
        // Fall through to workspace-bounded local resolution.
      }
    }
    try {
      return await resolveLocalGitCheckoutRoot(raw)
    } catch {
      return normalizeCheckoutPath(resolve(raw))
    }
  }

  // Remote Open Terminal device: ask git on the device for `--show-toplevel`
  // when a runner is supplied so subdirectories collapse cleanly to their root.
  const normalized = normalizeCheckoutPath(raw)
  if (input.git) {
    try {
      const top = await input.git(['rev-parse', '--show-toplevel'])
      if (top.exitCode === 0 && top.stdout.trim()) {
        const line = top.stdout.trim().split(/\r?\n/)[0]?.trim()
        if (line) return normalizeCheckoutPath(line)
      }
    } catch {
      // Best-effort; fall back to normalized remote path.
    }
  }
  return normalized
}

function sanitizeChatLabel(title: string): string {
  const cleaned = title.replace(/[\r\n\t]+/g, ' ').trim()
  if (!cleaned) return 'Untitled chat'
  return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned
}

function findConflictMessage(
  run: ActiveRun,
  actorUserId: string,
  operation: string,
): string {
  if (run.userId === actorUserId) {
    const label = sanitizeChatLabel(run.conversationTitle)
    return (
      `Cannot ${operation} while chat "${label}" is actively running in this checkout. ` +
      'Wait for the active run to finish or create a separate git worktree for parallel work.'
    )
  }
  return (
    `Cannot ${operation} while another active chat is running in this checkout. ` +
    'Wait for the active run to finish or create a separate git worktree for parallel work.'
  )
}

/**
 * Verify that no other active run on the same device is currently using the
 * same git checkout. Throws `ConflictError` (HTTP 409) when a conflict exists.
 */
export async function assertCheckoutIdle(
  input: AssertCheckoutIdleInput,
): Promise<CheckoutIdleResult> {
  const rawPath = input.path?.trim() ?? ''
  if (!rawPath) {
    return { canonicalRoot: null }
  }

  const canonicalRoot = await resolveCanonicalCheckoutRoot({
    kind: input.kind,
    path: rawPath,
    git: input.git,
  })
  const targetKey = checkoutComparisonKey(canonicalRoot)
  if (!targetKey || !input.runs) {
    return { canonicalRoot: canonicalRoot || null }
  }

  const candidates = input.runs
    .listActive()
    .filter(
      (run) =>
        run.orgId === input.orgId &&
        run.deviceId === input.deviceId &&
        !run.isFinished() &&
        (!input.excludeConversationId || run.conversationId !== input.excludeConversationId) &&
        typeof run.cwd === 'string' &&
        run.cwd.trim().length > 0,
    )

  for (const run of candidates) {
    const runCwd = run.cwd!.trim()
    const runRoot = await resolveCanonicalCheckoutRoot({
      kind: input.kind,
      path: runCwd,
      git: input.kind === 'open-terminal' && input.gitForPath ? input.gitForPath(runCwd) : undefined,
    })
    if (checkoutComparisonKey(runRoot) === targetKey) {
      throw new ConflictError(findConflictMessage(run, input.actorUserId, input.operation))
    }
  }

  return { canonicalRoot }
}

/**
 * Lightweight in-process keyed FIFO mutex for mutating git operations.
 *
 * Operations targeting the same `(deviceId, canonicalRoot)` run strictly one
 * at a time in arrival order; operations targeting distinct checkouts (e.g.
 * separate worktrees or different devices) run concurrently without blocking
 * each other.
 */
export class GitCheckoutLock {
  private readonly tails = new Map<string, Promise<void>>()

  /** Number of checkout keys currently holding or awaiting a lock. */
  activeLockCount(): number {
    return this.tails.size
  }

  async run<T>(
    deviceId: string,
    canonicalRoot: string | null | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const keyPart = canonicalRoot ? checkoutComparisonKey(canonicalRoot) : '__default__'
    const lockKey = `${deviceId}\0${keyPart}`
    const prev = this.tails.get(lockKey) ?? Promise.resolve()

    let release!: () => void
    const current = new Promise<void>((res) => {
      release = res
    })
    const tail = prev.then(() => current)
    this.tails.set(lockKey, tail)

    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.tails.get(lockKey) === tail) {
        this.tails.delete(lockKey)
      }
    }
  }
}

export function createGitCheckoutLock(): GitCheckoutLock {
  return new GitCheckoutLock()
}

const defaultGitCheckoutLock = createGitCheckoutLock()

/** Run `fn` serialized on the shared process-wide per-checkout lock. */
export function withGitCheckoutLock<T>(
  deviceId: string,
  canonicalRoot: string | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return defaultGitCheckoutLock.run(deviceId, canonicalRoot, fn)
}
