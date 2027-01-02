/**
 * Per-user persistent Hub Workspaces runtime (#185).
 *
 * Separates persistent per-user state (`<baseDir>/<orgId>/<userId>`) from
 * ephemeral compute (an on-demand, auto-sleeping container that consumes 0 MB
 * RAM and 0% CPU when idle).
 *
 * Designed behind `HubWorkspaceProvider` so self-hosted hubs use hardened local
 * Docker containers by default while enterprise deployments can later plug in
 * Firecracker, Kata, Kubernetes, or Fly Machines without changing callers.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chown, mkdir, rm } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

export type HubWorkspaceNetworkMode = 'none' | 'bridge'

export interface HubWorkspaceConfig {
  /** Root directory holding `<orgId>/<userId>` persistent workspace folders. */
  baseDir: string
  /** Container image used for user workspaces (e.g. `ubuntu:24.04` or a custom image). */
  image: string
  /** Idle duration before a running workspace container is auto-stopped (default 15 min). */
  idleTimeoutMs?: number
  /** Per-container memory limit in MiB (default 2048). */
  memoryMb?: number
  /** Per-container CPU quota (default 2). */
  cpus?: number
  /** Per-container PID limit (default 256). */
  pidsLimit?: number
  /** Container network mode (default `'none'`). */
  networkMode?: HubWorkspaceNetworkMode
  /** Non-root `uid:gid`; defaults to the hub's own (so it can write the folder), or 1000:1000 under root. */
  containerUser?: string
  /** Background idle sweep interval in ms (default one minute; 0 disables it). */
  sweepIntervalMs?: number
  /** Maximum concurrent running workspace containers across the hub (default 16). */
  maxConcurrent?: number
  /** Optional clock override for deterministic tests. */
  now?: () => number
  /** Optional command runner override for deterministic tests. */
  runner?: HubWorkspaceCommandRunner
}

export interface HubWorkspaceExecOptions {
  timeoutMs?: number
  maxOutputBytes?: number
  workdir?: string
}

export interface HubWorkspaceExecResult {
  exitCode: number
  stdout: string
  stderr: string
  truncated: boolean
}

export interface HubWorkspaceInfo {
  orgId: string
  userId: string
  containerName: string
  workspaceDir: string
  startedAt: number
  lastUsedAt: number
}

export interface HubWorkspaceProvider {
  ensureRunning(orgId: string, userId: string): Promise<HubWorkspaceInfo>
  exec(
    orgId: string,
    userId: string,
    argv: readonly string[],
    opts?: HubWorkspaceExecOptions,
  ): Promise<HubWorkspaceExecResult>
  sleepIdle(nowMs?: number): Promise<number>
  stopUser(orgId: string, userId: string): Promise<void>
  deleteUserWorkspace(orgId: string, userId: string): Promise<void>
  /** Stop every container, leaving the manager usable (a restore). */
  stopAll(): Promise<void>
  /** Stop everything for good (shutdown). */
  disposeAll(): Promise<void>
  listActive(): HubWorkspaceInfo[]
}

export interface HubWorkspaceCommandRunner {
  run(
    file: string,
    args: readonly string[],
    opts?: { timeoutMs?: number; maxBuffer?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string; killed?: boolean }>
}

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const SAFE_IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/
const SAFE_USER_RE = /^[0-9]+:[0-9]+$/
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000
const DEFAULT_MEMORY_MB = 2048
const DEFAULT_CPUS = 2
const DEFAULT_PIDS_LIMIT = 256
const DEFAULT_MAX_CONCURRENT = 16
const DEFAULT_EXEC_TIMEOUT_MS = 60_000
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024

export function assertSafeWorkspaceSegment(label: string, value: string): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value)) {
    throw new Error(`Invalid workspace ${label}: must match ${SAFE_ID_RE.source}`)
  }
  return value
}

/**
 * Resolve `<baseDir>/<orgId>/<userId>` with strict segment and containment
 * verification so cross-tenant or host path traversal is structurally blocked.
 */
export function resolveUserWorkspaceDir(baseDir: string, orgId: string, userId: string): string {
  const safeOrg = assertSafeWorkspaceSegment('orgId', orgId)
  const safeUser = assertSafeWorkspaceSegment('userId', userId)
  const root = resolve(baseDir)
  const target = resolve(root, safeOrg, safeUser)
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  if (!target.startsWith(prefix)) {
    throw new Error('Resolved workspace path escapes baseDir')
  }
  return target
}

/** Deterministic, collision-resistant Docker container name for `(orgId, userId)`. */
export function hubWorkspaceContainerName(orgId: string, userId: string): string {
  const safeOrg = assertSafeWorkspaceSegment('orgId', orgId)
  const safeUser = assertSafeWorkspaceSegment('userId', userId)
  const hash = createHash('sha256')
    .update(`${safeOrg}\0${safeUser}`)
    .digest('hex')
    .slice(0, 16)
  return `morehelm-ws-${hash}`
}

export interface DockerRunArgsOptions {
  orgId: string
  userId: string
  containerName: string
  workspaceDir: string
  image: string
  memoryMb: number
  cpus: number
  pidsLimit: number
  networkMode: HubWorkspaceNetworkMode
  containerUser: string
}

/** Build hardened `docker run` arguments for an isolated per-user workspace. */
export function buildDockerRunArgs(opts: DockerRunArgsOptions): string[] {
  if (!SAFE_IMAGE_RE.test(opts.image) || opts.image.includes('..')) {
    throw new Error('Invalid workspace container image name')
  }
  if (!SAFE_USER_RE.test(opts.containerUser)) {
    throw new Error('Invalid containerUser: expected numeric uid:gid')
  }
  if (!Number.isFinite(opts.memoryMb) || opts.memoryMb < 128 || opts.memoryMb > 65_536) {
    throw new Error('memoryMb must be between 128 and 65536')
  }
  if (!Number.isFinite(opts.cpus) || opts.cpus <= 0 || opts.cpus > 64) {
    throw new Error('cpus must be between 0 and 64')
  }
  if (!Number.isInteger(opts.pidsLimit) || opts.pidsLimit < 32 || opts.pidsLimit > 4096) {
    throw new Error('pidsLimit must be an integer between 32 and 4096')
  }
  const safeOrg = assertSafeWorkspaceSegment('orgId', opts.orgId)
  const safeUser = assertSafeWorkspaceSegment('userId', opts.userId)
  return [
    'run',
    '--rm',
    '--detach',
    '--init',
    '--name',
    opts.containerName,
    '--label',
    'morehelm.workspace=1',
    '--label',
    `morehelm.org=${safeOrg}`,
    '--label',
    `morehelm.user=${safeUser}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--pids-limit',
    String(opts.pidsLimit),
    '--memory',
    `${Math.floor(opts.memoryMb)}m`,
    '--cpus',
    String(opts.cpus),
    '--network',
    opts.networkMode,
    '--user',
    opts.containerUser,
    '--workdir',
    '/workspace',
    '--mount',
    `type=bind,source=${opts.workspaceDir},target=/workspace`,
    opts.image,
    'sleep',
    'infinity',
  ]
}

export function createDockerCommandRunner(): HubWorkspaceCommandRunner {
  return {
    run(file, args, opts) {
      return new Promise((resolvePromise) => {
        execFile(
          file,
          [...args],
          {
            shell: false,
            timeout: opts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
            maxBuffer: opts?.maxBuffer ?? DEFAULT_MAX_OUTPUT_BYTES,
            encoding: 'utf8',
          },
          (error, stdout, stderr) => {
            if (!error) {
              resolvePromise({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
              return
            }
            const code =
              typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
                ? ((error as unknown as { code: number }).code)
                : 1
            resolvePromise({
              exitCode: code,
              // Timed out or over the output limit: the client was cut off.
              killed:
                Boolean(error.killed) ||
                (error as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
              stdout: stdout ?? '',
              stderr: stderr || error.message,
            })
          },
        )
      })
    },
  }
}

function workspaceKey(orgId: string, userId: string): string {
  return `${orgId}\0${userId}`
}

export function createHubWorkspaceManager(config: HubWorkspaceConfig): HubWorkspaceProvider {
  const baseDir = resolve(config.baseDir)
  const idleTimeoutMs = config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const memoryMb = config.memoryMb ?? DEFAULT_MEMORY_MB
  const cpus = config.cpus ?? DEFAULT_CPUS
  const pidsLimit = config.pidsLimit ?? DEFAULT_PIDS_LIMIT
  const networkMode: HubWorkspaceNetworkMode = config.networkMode ?? 'none'
  const hubUid = process.getuid?.() ?? 0
  const containerUser = config.containerUser ?? (hubUid > 0 ? `${hubUid}:${process.getgid!()}` : '1000:1000')
  const maxConcurrent = config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT
  const now = config.now ?? (() => Date.now())
  const runner = config.runner ?? createDockerCommandRunner()

  const active = new Map<string, HubWorkspaceInfo>()
  const starting = new Map<string, Promise<HubWorkspaceInfo>>()
  /** Commands in flight per workspace; a busy one is never idle. */
  const busy = new Map<string, number>()
  let disposed = false

  const sweepMs = config.sweepIntervalMs ?? 60_000
  const sweepTimer =
    sweepMs > 0
      ? setInterval(() => {
          void sleepIdle()
        }, sweepMs)
      : null
  sweepTimer?.unref?.()

  async function ensureRunning(orgId: string, userId: string): Promise<HubWorkspaceInfo> {
    if (disposed) {
      throw new Error('HubWorkspaceManager has been disposed')
    }
    const safeOrg = assertSafeWorkspaceSegment('orgId', orgId)
    const safeUser = assertSafeWorkspaceSegment('userId', userId)
    const key = workspaceKey(safeOrg, safeUser)

    const existing = active.get(key)
    if (existing) {
      existing.lastUsedAt = now()
      return { ...existing }
    }

    const inflight = starting.get(key)
    if (inflight) {
      return inflight
    }

    if (active.size + starting.size >= maxConcurrent) {
      // Try reclaiming idle workspaces before rejecting for capacity.
      await sleepIdle()
      // Another call for this user may have started it while we were reclaiming.
      if (active.has(key) || starting.has(key)) return ensureRunning(safeOrg, safeUser)
      if (active.size + starting.size >= maxConcurrent) {
        throw new Error(`Hub workspace capacity reached (max ${maxConcurrent} concurrent)`)
      }
    }

    const promise = (async () => {
      const workspaceDir = resolveUserWorkspaceDir(baseDir, safeOrg, safeUser)
      await mkdir(workspaceDir, { recursive: true, mode: 0o700 })
      // A root hub must hand the folder to the container's user to make it writable.
      if (hubUid === 0 && process.platform === 'linux') {
        const [uid, gid] = containerUser.split(':').map(Number)
        await chown(workspaceDir, uid!, gid!)
      }
      const containerName = hubWorkspaceContainerName(safeOrg, safeUser)

      // Clean up any stale container with the same name from a prior crash.
      await runner.run('docker', ['rm', '-f', containerName], { timeoutMs: 10_000 })

      const runArgs = buildDockerRunArgs({
        orgId: safeOrg,
        userId: safeUser,
        containerName,
        workspaceDir,
        image: config.image,
        memoryMb,
        cpus,
        pidsLimit,
        networkMode,
        containerUser,
      })
      const started = await runner.run('docker', runArgs, { timeoutMs: 30_000 })
      if (started.exitCode !== 0) {
        throw new Error(`Failed to start workspace container: ${started.stderr.trim() || 'unknown error'}`)
      }
      const ts = now()
      const info: HubWorkspaceInfo = {
        orgId: safeOrg,
        userId: safeUser,
        containerName,
        workspaceDir,
        startedAt: ts,
        lastUsedAt: ts,
      }
      if (disposed) {
        await runner.run('docker', ['rm', '-f', containerName], { timeoutMs: 10_000 })
        throw new Error('HubWorkspaceManager was disposed while starting workspace')
      }
      active.set(key, info)
      return { ...info }
    })().finally(() => {
      starting.delete(key)
    })

    starting.set(key, promise)
    return promise
  }

  async function exec(
    orgId: string,
    userId: string,
    argv: readonly string[],
    opts?: HubWorkspaceExecOptions,
  ): Promise<HubWorkspaceExecResult> {
    if (!Array.isArray(argv) || argv.length === 0) {
      throw new Error('exec argv must be a non-empty array')
    }
    const maxBytes = opts?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
    if (opts?.workdir && (!opts.workdir.startsWith('/') || opts.workdir.includes('\0'))) {
      throw new Error('workdir must be an absolute container path')
    }
    const key = workspaceKey(orgId, userId)
    const runOnce = async () => {
      const info = await ensureRunning(orgId, userId)
      const dockerArgs = ['exec']
      if (opts?.workdir) dockerArgs.push('--workdir', opts.workdir)
      dockerArgs.push(info.containerName, ...argv)
      return runner.run('docker', dockerArgs, {
        timeoutMs: opts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
        maxBuffer: maxBytes + 4096,
      })
    }

    busy.set(key, (busy.get(key) ?? 0) + 1)
    let res: Awaited<ReturnType<typeof runOnce>>
    try {
      res = await runOnce()
      // The container died underneath us, so the command never ran: start a new one.
      if (res.exitCode !== 0 && /^Error response from daemon: .*(No such container|is not running)/.test(res.stderr)) {
        active.delete(key)
        res = await runOnce()
      }
      // Killing `docker exec` leaves the command running inside, so stop the container.
      if (res.killed) await stopUser(orgId, userId)
    } finally {
      const left = (busy.get(key) ?? 1) - 1
      if (left > 0) busy.set(key, left)
      else busy.delete(key)
      const entry = active.get(key)
      if (entry) entry.lastUsedAt = now()
    }

    let stdout = res.stdout
    let stderr = res.stderr
    let truncated = res.killed === true
    if (Buffer.byteLength(stdout, 'utf8') > maxBytes) {
      stdout = Buffer.from(stdout, 'utf8').subarray(0, maxBytes).toString('utf8')
      truncated = true
    }
    if (Buffer.byteLength(stderr, 'utf8') > maxBytes) {
      stderr = Buffer.from(stderr, 'utf8').subarray(0, maxBytes).toString('utf8')
      truncated = true
    }
    return { exitCode: res.exitCode, stdout, stderr, truncated }
  }

  async function stopUser(orgId: string, userId: string): Promise<void> {
    const safeOrg = assertSafeWorkspaceSegment('orgId', orgId)
    const safeUser = assertSafeWorkspaceSegment('userId', userId)
    const key = workspaceKey(safeOrg, safeUser)
    // Wait out a start in progress, or it would come up after we removed it.
    await starting.get(key)?.catch(() => undefined)
    const entry = active.get(key)
    active.delete(key)
    const name = entry?.containerName ?? hubWorkspaceContainerName(safeOrg, safeUser)
    await runner.run('docker', ['rm', '-f', name], { timeoutMs: 10_000 })
  }

  async function sleepIdle(nowMs?: number): Promise<number> {
    const current = nowMs ?? now()
    let stopped = 0
    for (const [key, entry] of [...active.entries()]) {
      if (!busy.has(key) && current - entry.lastUsedAt >= idleTimeoutMs) {
        active.delete(key)
        await runner.run('docker', ['rm', '-f', entry.containerName], { timeoutMs: 10_000 })
        stopped += 1
      }
    }
    return stopped
  }

  async function deleteUserWorkspace(orgId: string, userId: string): Promise<void> {
    const safeOrg = assertSafeWorkspaceSegment('orgId', orgId)
    const safeUser = assertSafeWorkspaceSegment('userId', userId)
    await stopUser(safeOrg, safeUser)
    const workspaceDir = resolveUserWorkspaceDir(baseDir, safeOrg, safeUser)
    await rm(workspaceDir, { recursive: true, force: true })
  }

  async function stopAll(): Promise<void> {
    await Promise.allSettled([...starting.values()])
    const entries = [...active.values()]
    active.clear()
    await Promise.all(
      entries.map((entry) =>
        runner.run('docker', ['rm', '-f', entry.containerName], { timeoutMs: 10_000 }).catch(() => undefined),
      ),
    )
  }

  async function disposeAll(): Promise<void> {
    disposed = true
    if (sweepTimer) clearInterval(sweepTimer)
    await stopAll()
  }

  function listActive(): HubWorkspaceInfo[] {
    return [...active.values()].map((e) => ({ ...e }))
  }

  return {
    ensureRunning,
    exec,
    sleepIdle,
    stopUser,
    deleteUserWorkspace,
    stopAll,
    disposeAll,
    listActive,
  }
}
