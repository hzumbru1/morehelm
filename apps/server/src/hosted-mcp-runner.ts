/**
 * Hub-hosted MCP stdio process manager (`hosting_mode = 'hub'`).
 *
 * Allows workspace admins to host allowlisted stdio MCP servers directly on
 * the MoreHelm hub so users on ANY device (including phones, tablets, and
 * remote PCs without local runtimes) can use MCP plugins seamlessly through
 * `POST /api/connectors/mcp`.
 *
 * Security invariants:
 * - Only `'local'` MCP servers with `hosting_mode === 'hub'` and `enabled === true`
 *   may be spawned.
 * - `sandbox_mode === 'process'`: executable basename must be allowlisted
 *   (`npx`, `uvx`, `node`, `python3`, `python`, `deno`, `bun`) or an extracted
 *   `.mcpb` bundle executable strictly inside the hub's bundle cache dir.
 *   Always spawns with `shell: false` and a minimal scrubbed base environment
 *   (hub secrets like `INSTANCE_SECRET_KEY` and `DATABASE_URL` are never inherited).
 * - `sandbox_mode === 'docker'`: executes inside a hardened container
 *   (`docker run --rm -i --network=none --cap-drop=ALL --security-opt=no-new-privileges
 *   --pids-limit=128 --memory=512m`) passing env keys via `-e KEY` with secret
 *   values ONLY in child `env`, never in `argv`.
 * - Per-user process & secret isolation: pool keys include `(orgId, userId,
 *   serverName, configHash)` so two users never share a child process or
 *   decrypted personal credentials.
 * - Bounded concurrency (16 global / 4 per user), 15m idle reaper, 20s request
 *   timeout, 4 MiB JSON-RPC line cap, and secret-scrubbed stderr ring buffer.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type {
  HostedMcpProcessState,
  HostedMcpServerStatus,
  McpHostingMode,
  McpSandboxMode,
} from '@morehelm/shared'
import type { Db } from './db.js'
import { nowIso } from './db.js'
import {
  isForbiddenUserMcpEnvKey,
  maybeUpgradeOrgMcpServerAad,
  maybeUpgradeUserMcpCredentialAad,
  mcpServerTargetHash,
  mergeUserMcpCredentials,
  openMcpServerDefinition,
  parseStoredMcpUserConfigMetadata,
  toMcpBundleBuffer,
  type McpServerBundleRow,
  type McpServerConsent,
  type McpServerDefinition,
  type McpServerRow,
  type UserMcpCredentialRow,
} from './mcp.js'
import {
  extractMcpbEntriesFromZip,
  resolveMcpbDirnamePlaceholders,
} from './mcpb-archive.js'
import { BadRequestError } from './tenancy.js'

const MCP_PROTOCOL_VERSION = '2025-03-26'
export const HOSTED_MCP_MAX_LINE_BYTES = 4 * 1024 * 1024
export const HOSTED_MCP_DEFAULT_TIMEOUT_MS = 20_000
export const HOSTED_MCP_DEFAULT_IDLE_TTL_MS = 15 * 60_000
export const HOSTED_MCP_DEFAULT_MAX_GLOBAL = 16
export const HOSTED_MCP_DEFAULT_MAX_PER_USER = 4
const MAX_STDERR_LINES = 20
const MAX_STDERR_LINE_CHARS = 500
const DOCKER_PROBE_TTL_MS = 30_000
const DOCKER_PROBE_TIMEOUT_MS = 3_000

export const ALLOWED_HUB_MCP_COMMANDS: ReadonlySet<string> = new Set([
  'npx',
  'uvx',
  'node',
  'python3',
  'python',
  'deno',
  'bun',
])

const BASE_SAFE_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_ENV',
  'UV_CACHE_DIR',
  'NPM_CONFIG_CACHE',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'SYSTEMROOT',
  'COMSPEC',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
]

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
]

export interface HostedMcpToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface HostedMcpInvokeTarget {
  orgId: string
  userId: string
  serverName: string
  command: string[]
  environment: Record<string, string>
  sandboxMode: McpSandboxMode
  bundleSha256?: string | null
  bundleArchive?: Buffer | null
}

export type HostedMcpSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams

export interface HostedMcpManagerOptions {
  maxGlobalProcesses?: number
  maxUserProcesses?: number
  idleTtlMs?: number
  idleSweepIntervalMs?: number
  requestTimeoutMs?: number
  maxLineBytes?: number
  bundleCacheDir?: string
  spawnFn?: HostedMcpSpawnFn
  probeDocker?: () => Promise<boolean>
  dockerImageOverride?: string
}

function commandBasenameNormalized(cmd: string): string {
  const normalized = cmd.replace(/\\/g, '/').trim()
  const parts = normalized.split('/')
  const last = (parts[parts.length - 1] ?? '').toLowerCase()
  return last.endsWith('.exe') ? last.slice(0, -4) : last
}

function isInsideDir(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = resolve(baseDir)
  const resolvedTarget = resolve(candidatePath)
  const rel = relative(resolvedBase, resolvedTarget)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Validate a hub-hosted local MCP server's executable and arguments against the
 * strict allowlist (or an extracted `.mcpb` bundle executable inside `bundleCacheDir`).
 */
export function validateHubHostedMcpCommand(
  command: readonly string[],
  options: { bundleCacheDir?: string; bundleSha256?: string | null } = {},
): { ok: true; basename: string } | { ok: false; error: string } {
  if (!Array.isArray(command) || command.length === 0) {
    return { ok: false, error: 'hub-hosted MCP command must be a non-empty array' }
  }
  const executable = command[0]?.trim() ?? ''
  if (!executable) {
    return { ok: false, error: 'hub-hosted MCP command executable is required' }
  }
  for (const part of command) {
    if (typeof part !== 'string' || part.includes('\0') || /[\r\n]/.test(part)) {
      return { ok: false, error: 'hub-hosted MCP command contains invalid control characters' }
    }
  }
  const base = commandBasenameNormalized(executable)
  if (ALLOWED_HUB_MCP_COMMANDS.has(base)) {
    return { ok: true, basename: base }
  }
  if (
    options.bundleSha256 &&
    options.bundleCacheDir &&
    isInsideDir(options.bundleCacheDir, executable)
  ) {
    return { ok: true, basename: base || 'bundle' }
  }
  // Also allow `${__dirname}/...` placeholder at config-save time when a bundle is attached.
  if (
    options.bundleSha256 &&
    (executable.startsWith('${__dirname}/') || executable.startsWith('${__dirname}\\'))
  ) {
    return { ok: true, basename: base || 'bundle' }
  }
  return {
    ok: false,
    error: `command "${executable}" is not allowed for hub-hosted MCP servers; allowed runtimes: ${[...ALLOWED_HUB_MCP_COMMANDS].join(', ')}`,
  }
}

/** Scrub decrypted env secrets and common bearer/JWT/API token patterns from logs/errors. */
export function scrubHostedMcpOutput(text: string, secretValues: readonly string[] = []): string {
  let out = text
  for (const secret of secretValues) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    if (out.includes(secret)) {
      out = out.split(secret).join('[redacted]')
    }
  }
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, '[redacted]')
  }
  return out
}

const SAFE_HOSTED_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const EXTRA_FORBIDDEN_HOSTED_MCP_ENV_KEYS: ReadonlySet<string> = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'DENO_DIR',
  'BUN_INSTALL',
  'PIP_INDEX_URL',
  'PIP_EXTRA_INDEX_URL',
])

const EXTRA_FORBIDDEN_HOSTED_MCP_ENV_PREFIXES = [
  'DOCKER_',
  'NPM_CONFIG_',
  'UV_',
] as const

/**
 * Returns true if an environment variable key is forbidden in hub-hosted MCP
 * server configs (process loader/interpreter/shell hijack vars, base OS paths,
 * proxy/TLS overrides, Docker CLI hijacks, or invalid identifiers).
 */
export function isForbiddenHostedMcpEnvKey(key: string): boolean {
  if (!SAFE_HOSTED_ENV_KEY_RE.test(key)) return true
  if (isForbiddenUserMcpEnvKey(key)) return true
  const upper = key.toUpperCase()
  if (EXTRA_FORBIDDEN_HOSTED_MCP_ENV_KEYS.has(upper)) return true
  return EXTRA_FORBIDDEN_HOSTED_MCP_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
}

/** Strip forbidden, invalid, or NUL-containing keys before spawning or passing `-e KEY`. */
export function sanitizeHostedMcpEnv(extraEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(extraEnv)) {
    if (!key || typeof val !== 'string' || val.includes('\0')) continue
    if (isForbiddenHostedMcpEnvKey(key)) continue
    out[key] = val
  }
  return out
}

function buildMinimalChildEnv(extraEnv: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of BASE_SAFE_ENV_KEYS) {
    const val = process.env[key]
    if (val !== undefined) env[key] = val
  }
  const sanitized = sanitizeHostedMcpEnv(extraEnv)
  for (const [key, val] of Object.entries(sanitized)) {
    env[key] = val
  }
  return env
}

function defaultDockerImageForRuntime(basename: string, override?: string): string {
  if (override?.trim()) return override.trim()
  if (process.env.MOREHELM_HOSTED_MCP_DOCKER_IMAGE?.trim()) {
    return process.env.MOREHELM_HOSTED_MCP_DOCKER_IMAGE.trim()
  }
  switch (basename) {
    case 'python':
    case 'python3':
    case 'uvx':
      return 'python:3.12-slim'
    case 'deno':
      return 'denoland/deno:alpine'
    case 'bun':
      return 'oven/bun:alpine'
    default:
      return 'node:22-slim'
  }
}

function defaultProbeDocker(): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    execFile(
      'docker',
      ['info', '--format', '{{.ServerVersion}}'],
      { timeout: DOCKER_PROBE_TIMEOUT_MS },
      (err) => {
        resolvePromise(!err)
      },
    )
  })
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface ServerStatusRecord {
  state: HostedMcpProcessState
  toolCount: number
  lastError?: string
  updatedAt: string
}

class HostedMcpWorkerProcess {
  readonly poolKey: string
  readonly orgId: string
  readonly userId: string
  readonly serverName: string
  readonly secretValues: string[]
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, PendingRpc>()
  private readonly stderrLines: string[] = []
  private readonly requestTimeoutMs: number
  private readonly maxLineBytes: number
  private nextId = 1
  private stdoutBuf: Buffer = Buffer.alloc(0)
  private closed = false
  private closedReason: string | null = null
  private initPromise: Promise<void> | null = null
  cachedTools: HostedMcpToolInfo[] | null = null
  lastUsedAt: number = Date.now()
  private readonly onExitCallback: () => void

  constructor(input: {
    poolKey: string
    orgId: string
    userId: string
    serverName: string
    child: ChildProcessWithoutNullStreams
    secretValues: string[]
    requestTimeoutMs: number
    maxLineBytes: number
    onExit: () => void
  }) {
    this.poolKey = input.poolKey
    this.orgId = input.orgId
    this.userId = input.userId
    this.serverName = input.serverName
    this.child = input.child
    this.secretValues = input.secretValues
    this.requestTimeoutMs = input.requestTimeoutMs
    this.maxLineBytes = input.maxLineBytes
    this.onExitCallback = input.onExit

    this.child.stdout.on('data', (chunk: Buffer) => this.handleStdoutChunk(chunk))
    this.child.stderr.on('data', (chunk: Buffer) => this.handleStderrChunk(chunk))
    this.child.stdin.on('error', () => {
      /* handled via exit/close */
    })
    this.child.on('error', (err) => {
      this.failAll(`hosted MCP process failed to start: ${this.scrub(err.message)}`)
    })
    this.child.on('exit', (code, signal) => {
      const stderrTail = this.stderrTail()
      const detail = stderrTail ? ` (${stderrTail})` : ''
      const reason = `hosted MCP process exited (code=${String(code)}, signal=${String(signal)})${detail}`
      this.failAll(reason)
    })
  }

  get isClosed(): boolean {
    return this.closed
  }

  get hasInFlightRequests(): boolean {
    return this.pending.size > 0
  }

  private scrub(value: string): string {
    return scrubHostedMcpOutput(value, this.secretValues)
  }

  stderrTail(): string {
    if (this.stderrLines.length === 0) return ''
    return this.stderrLines.slice(-3).join(' | ').slice(0, 400)
  }

  private handleStderrChunk(chunk: Buffer): void {
    const text = chunk.toString('utf8')
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      const scrubbed = this.scrub(trimmed).slice(0, MAX_STDERR_LINE_CHARS)
      this.stderrLines.push(scrubbed)
      if (this.stderrLines.length > MAX_STDERR_LINES) {
        this.stderrLines.shift()
      }
    }
  }

  private handleStdoutChunk(chunk: Buffer): void {
    if (this.closed) return
    if (this.stdoutBuf.length + chunk.length > this.maxLineBytes) {
      // Check if there is a newline inside the combined buffer before aborting.
      const combined = Buffer.concat([this.stdoutBuf, chunk])
      const nlIdx = combined.indexOf(0x0a)
      if (nlIdx === -1 || nlIdx > this.maxLineBytes) {
        this.stdoutBuf = Buffer.alloc(0)
        this.killWithReason(`hosted MCP stdout line exceeded ${this.maxLineBytes} byte limit`)
        return
      }
      this.stdoutBuf = combined
    } else {
      this.stdoutBuf = this.stdoutBuf.length === 0 ? chunk : Buffer.concat([this.stdoutBuf, chunk])
    }

    while (true) {
      const nlIdx = this.stdoutBuf.indexOf(0x0a)
      if (nlIdx === -1) {
        if (this.stdoutBuf.length > this.maxLineBytes) {
          this.stdoutBuf = Buffer.alloc(0)
          this.killWithReason(`hosted MCP stdout line exceeded ${this.maxLineBytes} byte limit`)
        }
        break
      }
      if (nlIdx > this.maxLineBytes) {
        this.stdoutBuf = Buffer.alloc(0)
        this.killWithReason(`hosted MCP stdout line exceeded ${this.maxLineBytes} byte limit`)
        return
      }
      const lineBytes = this.stdoutBuf.subarray(0, nlIdx)
      this.stdoutBuf = this.stdoutBuf.subarray(nlIdx + 1)
      const line = lineBytes.toString('utf8').trim()
      if (!line) continue
      this.handleJsonLine(line)
    }
  }

  private handleJsonLine(line: string): void {
    let parsed: { id?: unknown; result?: unknown; error?: { code?: number; message?: string } }
    try {
      parsed = JSON.parse(line) as typeof parsed
    } catch {
      return
    }
    if (typeof parsed.id !== 'number') return
    const pending = this.pending.get(parsed.id)
    if (!pending) return
    this.pending.delete(parsed.id)
    clearTimeout(pending.timer)
    this.lastUsedAt = Date.now()
    if (parsed.error) {
      const msg = this.scrub(parsed.error.message || 'MCP server returned an error')
      pending.reject(new Error(msg))
      return
    }
    pending.resolve(parsed.result ?? {})
  }

  private killWithReason(reason: string): void {
    this.failAll(reason)
    this.terminate()
  }

  private failAll(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.closedReason = this.scrub(reason)
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error(this.closedReason))
      this.pending.delete(id)
    }
    this.onExitCallback()
  }

  async ensureInitialized(): Promise<void> {
    if (this.initPromise) return this.initPromise
    this.initPromise = (async () => {
      await this.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'morehelm-hub', version: '0.14.0' },
      })
      this.notify('notifications/initialized', {})
    })()
    try {
      await this.initPromise
    } catch (err) {
      this.initPromise = null
      throw err
    }
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return
    this.lastUsedAt = Date.now()
    const payload = JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })
    try {
      this.child.stdin.write(`${payload}\n`)
    } catch {
      /* ignore write error on closing pipe */
    }
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error(this.closedReason || 'hosted MCP process is closed'))
    }
    this.lastUsedAt = Date.now()
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(new Error(`hosted MCP request "${method}" timed out after ${this.requestTimeoutMs}ms`))
      }, this.requestTimeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      try {
        this.child.stdin.write(`${payload}\n`, (err) => {
          if (err && this.pending.has(id)) {
            this.pending.delete(id)
            clearTimeout(timer)
            rejectPromise(new Error(`failed writing to hosted MCP process: ${this.scrub(err.message)}`))
          }
        })
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        rejectPromise(
          new Error(
            `failed writing to hosted MCP process: ${this.scrub(err instanceof Error ? err.message : 'write failed')}`,
          ),
        )
      }
    })
  }

  terminate(): void {
    if (!this.closed) {
      this.failAll('hosted MCP process terminated')
    }
    if (this.child.killed) return
    try {
      this.child.kill('SIGTERM')
    } catch {
      /* already dead */
    }
    const forceTimer = setTimeout(() => {
      if (!this.child.killed) {
        try {
          this.child.kill('SIGKILL')
        } catch {
          /* already dead */
        }
      }
    }, 1_500)
    forceTimer.unref?.()
  }
}

export class HostedMcpManager {
  private readonly workers = new Map<string, HostedMcpWorkerProcess>()
  private readonly serverStatuses = new Map<string, ServerStatusRecord>()
  private readonly maxGlobalProcesses: number
  private readonly maxUserProcesses: number
  private readonly idleTtlMs: number
  private readonly requestTimeoutMs: number
  private readonly maxLineBytes: number
  private readonly bundleCacheDir: string | null
  private ownedTempBundleDir: string | null = null
  private readonly extractedBundleDirs = new Map<string, string>()
  private readonly spawnFn: HostedMcpSpawnFn
  private readonly probeDockerFn: () => Promise<boolean>
  private readonly dockerImageOverride?: string
  private reaperTimer: ReturnType<typeof setInterval> | null = null
  private dockerCache: { available: boolean; checkedAt: number } | null = null

  constructor(options: HostedMcpManagerOptions = {}) {
    this.maxGlobalProcesses = options.maxGlobalProcesses ?? HOSTED_MCP_DEFAULT_MAX_GLOBAL
    this.maxUserProcesses = options.maxUserProcesses ?? HOSTED_MCP_DEFAULT_MAX_PER_USER
    this.idleTtlMs = options.idleTtlMs ?? HOSTED_MCP_DEFAULT_IDLE_TTL_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? HOSTED_MCP_DEFAULT_TIMEOUT_MS
    this.maxLineBytes = options.maxLineBytes ?? HOSTED_MCP_MAX_LINE_BYTES
    this.bundleCacheDir = options.bundleCacheDir ?? null
    this.spawnFn =
      options.spawnFn ??
      ((cmd, args, opts) => spawn(cmd, args, { ...opts, shell: false }))
    this.probeDockerFn = options.probeDocker ?? defaultProbeDocker
    this.dockerImageOverride = options.dockerImageOverride

    const sweepMs = options.idleSweepIntervalMs ?? Math.min(60_000, Math.max(5_000, Math.floor(this.idleTtlMs / 3)))
    if (sweepMs > 0) {
      this.reaperTimer = setInterval(() => this.reapIdle(), sweepMs)
      this.reaperTimer.unref?.()
    }
  }

  activeProcessCount(): number {
    return this.workers.size
  }

  private statusKey(orgId: string, serverName: string): string {
    return `${orgId}\u0000${serverName}`
  }

  private recordStatus(
    orgId: string,
    serverName: string,
    patch: { state: HostedMcpProcessState; toolCount?: number; lastError?: string },
  ): void {
    const key = this.statusKey(orgId, serverName)
    const prev = this.serverStatuses.get(key)
    this.serverStatuses.set(key, {
      state: patch.state,
      toolCount: patch.toolCount ?? prev?.toolCount ?? 0,
      ...(patch.lastError ? { lastError: patch.lastError } : {}),
      updatedAt: nowIso(),
    })
  }

  async isDockerAvailable(forceRefresh = false): Promise<boolean> {
    const now = Date.now()
    if (!forceRefresh && this.dockerCache && now - this.dockerCache.checkedAt < DOCKER_PROBE_TTL_MS) {
      return this.dockerCache.available
    }
    const available = await this.probeDockerFn().catch(() => false)
    this.dockerCache = { available, checkedAt: now }
    return available
  }

  private getOrCreateBundleRootDir(): string {
    if (this.bundleCacheDir) {
      mkdirSync(this.bundleCacheDir, { recursive: true, mode: 0o700 })
      return this.bundleCacheDir
    }
    if (!this.ownedTempBundleDir) {
      // Unique mode-0700 temp directory per manager instance (never a predictable path in tmpdir).
      this.ownedTempBundleDir = mkdtempSync(join(tmpdir(), 'morehelm-hosted-mcpb-'))
    }
    return this.ownedTempBundleDir
  }

  private ensureBundleExtracted(
    orgId: string,
    bundleSha256: string,
    archive: Buffer,
  ): string {
    const orgHash = createHash('sha256').update(orgId).digest('hex').slice(0, 16)
    const cacheKey = `${orgHash}:${bundleSha256}`
    const cachedDir = this.extractedBundleDirs.get(cacheKey)
    if (cachedDir) return cachedDir

    const extracted = extractMcpbEntriesFromZip(archive)
    const rootDir = this.getOrCreateBundleRootDir()
    const targetDir = mkdtempSync(join(rootDir, `${orgHash}-${bundleSha256.slice(0, 12)}-`))
    try {
      for (const entry of extracted.entries) {
        const dest = resolve(targetDir, entry.relativePath)
        if (!isInsideDir(targetDir, dest)) {
          throw new BadRequestError('bundle archive contains an unsafe entry path')
        }
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
        writeFileSync(dest, entry.content, { mode: 0o700, flag: 'wx' })
      }
      this.extractedBundleDirs.set(cacheKey, targetDir)
      return targetDir
    } catch (err) {
      rmSync(targetDir, { recursive: true, force: true })
      throw err
    }
  }

  private computeConfigHash(
    target: HostedMcpInvokeTarget,
    resolvedCommand: readonly string[],
    safeEnvironment: Record<string, string>,
  ): string {
    const sortedEnv = Object.entries(safeEnvironment).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )
    return createHash('sha256')
      .update(
        JSON.stringify([
          resolvedCommand,
          target.sandboxMode,
          sortedEnv,
          target.bundleSha256 ?? null,
        ]),
        'utf8',
      )
      .digest('hex')
      .slice(0, 24)
  }

  private enforceCapacity(orgId: string, userId: string): void {
    const userWorkers = [...this.workers.values()]
      .filter((w) => w.orgId === orgId && w.userId === userId)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    if (userWorkers.length >= this.maxUserProcesses) {
      const victim = userWorkers.find((w) => !w.hasInFlightRequests)
      if (!victim) {
        throw new BadRequestError(
          `too many concurrent hub-hosted MCP processes for your account (limit ${this.maxUserProcesses})`,
        )
      }
      this.workers.delete(victim.poolKey)
      victim.terminate()
    }

    if (this.workers.size >= this.maxGlobalProcesses) {
      const allWorkers = [...this.workers.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)
      const victim = allWorkers.find((w) => !w.hasInFlightRequests)
      if (!victim) {
        throw new BadRequestError(
          `hub-hosted MCP runner is at capacity (limit ${this.maxGlobalProcesses} concurrent processes)`,
        )
      }
      this.workers.delete(victim.poolKey)
      victim.terminate()
    }
  }

  private async getOrSpawnWorker(target: HostedMcpInvokeTarget): Promise<HostedMcpWorkerProcess> {
    let resolvedCommand = [...target.command]
    let bundleDir: string | undefined
    if (target.bundleSha256 && target.bundleArchive) {
      bundleDir = this.ensureBundleExtracted(target.orgId, target.bundleSha256, target.bundleArchive)
      const substituted = resolveMcpbDirnamePlaceholders(
        { type: 'local', command: resolvedCommand },
        bundleDir,
      )
      if (substituted.type === 'local') {
        resolvedCommand = substituted.command
      }
    }

    const validation = validateHubHostedMcpCommand(resolvedCommand, {
      bundleCacheDir: bundleDir ?? this.bundleCacheDir ?? undefined,
      bundleSha256: target.bundleSha256,
    })
    if (!validation.ok) {
      throw new BadRequestError(validation.error)
    }

    const safeEnvironment = sanitizeHostedMcpEnv(target.environment)
    const configHash = this.computeConfigHash(target, resolvedCommand, safeEnvironment)
    const poolKey = `${target.orgId}:${target.userId}:${target.serverName}:${configHash}`
    const existing = this.workers.get(poolKey)
    if (existing && !existing.isClosed) {
      existing.lastUsedAt = Date.now()
      return existing
    }

    this.enforceCapacity(target.orgId, target.userId)

    let spawnCmd = resolvedCommand[0]!
    let spawnArgs = resolvedCommand.slice(1)
    const childEnv = buildMinimalChildEnv(safeEnvironment)

    if (target.sandboxMode === 'docker') {
      const dockerReady = await this.isDockerAvailable()
      if (!dockerReady) {
        const msg =
          `Docker sandbox requested for hub-hosted MCP server "${target.serverName}", ` +
          'but Docker is not installed or the Docker daemon is not running. ' +
          'Start Docker or switch sandboxMode to "process".'
        this.recordStatus(target.orgId, target.serverName, { state: 'error', lastError: msg })
        throw new BadRequestError(msg)
      }
      const dockerArgs: string[] = [
        'run',
        '--rm',
        '-i',
        '--network=none',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit=128',
        '--memory=512m',
      ]
      if (bundleDir) {
        dockerArgs.push('-v', `${bundleDir}:${bundleDir}:ro`)
      }
      // Pass ONLY sanitized env var names in argv (`-e KEY`); secret values live strictly in `childEnv`.
      for (const key of Object.keys(safeEnvironment)) {
        if (!SAFE_HOSTED_ENV_KEY_RE.test(key) || isForbiddenHostedMcpEnvKey(key)) continue
        dockerArgs.push('-e', key)
      }
      dockerArgs.push(
        defaultDockerImageForRuntime(validation.basename, this.dockerImageOverride),
        ...resolvedCommand,
      )
      spawnCmd = 'docker'
      spawnArgs = dockerArgs
    }

    const secretValues = Object.values(safeEnvironment).filter((v) => v.length >= 4)
    const child = this.spawnFn(spawnCmd, spawnArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
      ...(bundleDir && target.sandboxMode === 'process' ? { cwd: bundleDir } : {}),
    })

    const worker = new HostedMcpWorkerProcess({
      poolKey,
      orgId: target.orgId,
      userId: target.userId,
      serverName: target.serverName,
      child,
      secretValues,
      requestTimeoutMs: this.requestTimeoutMs,
      maxLineBytes: this.maxLineBytes,
      onExit: () => {
        if (this.workers.get(poolKey) === worker) {
          this.workers.delete(poolKey)
        }
        const stillHasRunning = [...this.workers.values()].some(
          (w) => w.orgId === target.orgId && w.serverName === target.serverName && !w.isClosed,
        )
        if (!stillHasRunning) {
          const prev = this.serverStatuses.get(this.statusKey(target.orgId, target.serverName))
          if (prev?.state === 'running') {
            this.recordStatus(target.orgId, target.serverName, {
              state: 'stopped',
              toolCount: prev.toolCount,
            })
          }
        }
      },
    })

    this.workers.set(poolKey, worker)
    try {
      await worker.ensureInitialized()
    } catch (err) {
      this.workers.delete(poolKey)
      worker.terminate()
      const msg = scrubHostedMcpOutput(
        err instanceof Error ? err.message : 'failed to initialize hub-hosted MCP server',
        secretValues,
      )
      this.recordStatus(target.orgId, target.serverName, { state: 'error', lastError: msg })
      throw new Error(msg)
    }

    this.recordStatus(target.orgId, target.serverName, { state: 'running' })
    return worker
  }

  async listTools(target: HostedMcpInvokeTarget, options: { forceRefresh?: boolean } = {}): Promise<HostedMcpToolInfo[]> {
    const worker = await this.getOrSpawnWorker(target)
    if (!options.forceRefresh && worker.cachedTools) {
      return worker.cachedTools
    }
    try {
      const raw = (await worker.request('tools/list', {})) as { tools?: unknown }
      const list = Array.isArray(raw?.tools) ? raw.tools : []
      const tools: HostedMcpToolInfo[] = []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        if (typeof rec.name !== 'string' || !rec.name.trim()) continue
        tools.push({
          name: rec.name.trim(),
          ...(typeof rec.description === 'string' && rec.description.trim()
            ? { description: rec.description.trim() }
            : {}),
          ...(rec.inputSchema && typeof rec.inputSchema === 'object' && !Array.isArray(rec.inputSchema)
            ? { inputSchema: rec.inputSchema as Record<string, unknown> }
            : {}),
        })
        if (tools.length >= 200) break
      }
      worker.cachedTools = tools
      this.recordStatus(target.orgId, target.serverName, {
        state: 'running',
        toolCount: tools.length,
      })
      return tools
    } catch (err) {
      const msg = scrubHostedMcpOutput(
        err instanceof Error ? err.message : 'tools/list failed',
        worker.secretValues,
      )
      this.recordStatus(target.orgId, target.serverName, { state: 'error', lastError: msg })
      throw new Error(msg)
    }
  }

  async callTool(
    target: HostedMcpInvokeTarget & { toolName: string; args: Record<string, unknown> },
  ): Promise<unknown> {
    const worker = await this.getOrSpawnWorker(target)
    try {
      const res = await worker.request('tools/call', {
        name: target.toolName,
        arguments: target.args,
      })
      this.recordStatus(target.orgId, target.serverName, { state: 'running' })
      return res
    } catch (err) {
      const msg = scrubHostedMcpOutput(
        err instanceof Error ? err.message : 'tools/call failed',
        worker.secretValues,
      )
      this.recordStatus(target.orgId, target.serverName, { state: 'error', lastError: msg })
      throw new Error(msg)
    }
  }

  async testHostedServer(target: HostedMcpInvokeTarget): Promise<{
    ok: boolean
    tools: Array<{ name: string; description?: string }>
    durationMs: number
    error?: string
  }> {
    const started = performance.now()
    try {
      const tools = await this.listTools(target, { forceRefresh: true })
      return {
        ok: true,
        tools: tools.map((t) => ({
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
        })),
        durationMs: Math.max(0, Math.round(performance.now() - started)),
      }
    } catch (err) {
      const secretValues = Object.values(target.environment).filter((v) => v.length >= 4)
      const message = scrubHostedMcpOutput(
        err instanceof Error ? err.message : 'hub-hosted MCP test failed',
        secretValues,
      )
      return {
        ok: false,
        tools: [],
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        error: message,
      }
    }
  }

  getOrgServerStatuses(
    orgId: string,
    hostedRows: readonly { name: string; hostingMode: McpHostingMode; sandboxMode: McpSandboxMode }[],
  ): HostedMcpServerStatus[] {
    return hostedRows.map((row) => {
      const activeWorkers = [...this.workers.values()].filter(
        (w) => w.orgId === orgId && w.serverName === row.name && !w.isClosed,
      )
      const rec = this.serverStatuses.get(this.statusKey(orgId, row.name))
      const running = activeWorkers.length > 0
      const toolCount =
        activeWorkers.find((w) => w.cachedTools)?.cachedTools?.length ?? rec?.toolCount ?? 0
      const state: HostedMcpProcessState = running ? 'running' : (rec?.state === 'error' ? 'error' : 'stopped')
      return {
        name: row.name,
        hostingMode: row.hostingMode,
        sandboxMode: row.sandboxMode,
        state,
        toolCount,
        ...(state === 'error' && rec?.lastError ? { lastError: rec.lastError } : {}),
        ...(rec?.updatedAt ? { updatedAt: rec.updatedAt } : {}),
      }
    })
  }

  evictServer(orgId: string, serverName: string): number {
    let count = 0
    for (const [key, worker] of [...this.workers]) {
      if (worker.orgId === orgId && worker.serverName === serverName) {
        this.workers.delete(key)
        worker.terminate()
        count += 1
      }
    }
    this.serverStatuses.delete(this.statusKey(orgId, serverName))
    return count
  }

  evictUser(orgId: string, userId: string, serverName?: string): number {
    let count = 0
    for (const [key, worker] of [...this.workers]) {
      if (
        worker.orgId === orgId &&
        worker.userId === userId &&
        (!serverName || worker.serverName === serverName)
      ) {
        this.workers.delete(key)
        worker.terminate()
        count += 1
      }
    }
    return count
  }

  private reapIdle(): void {
    const cutoff = Date.now() - this.idleTtlMs
    for (const [key, worker] of [...this.workers]) {
      if (!worker.hasInFlightRequests && worker.lastUsedAt <= cutoff) {
        this.workers.delete(key)
        worker.terminate()
      }
    }
  }

  async disposeAll(): Promise<void> {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer)
      this.reaperTimer = null
    }
    for (const [key, worker] of [...this.workers]) {
      this.workers.delete(key)
      worker.terminate()
    }
    this.serverStatuses.clear()
    this.extractedBundleDirs.clear()
    if (this.ownedTempBundleDir) {
      const dirToRemove = this.ownedTempBundleDir
      this.ownedTempBundleDir = null
      try {
        rmSync(dirToRemove, { recursive: true, force: true })
      } catch {
        /* ignore cleanup errors on shutdown */
      }
    }
  }
}

const sharedManagers = new WeakMap<Db, HostedMcpManager>()
const closeHookedApps = new WeakSet<FastifyInstance>()

/** Shared per-Db `HostedMcpManager` (isolated per test/app with zero edits to `app.ts`). */
export function getSharedHostedMcpManager(db: Db): HostedMcpManager {
  let mgr = sharedManagers.get(db)
  if (!mgr) {
    mgr = new HostedMcpManager()
    sharedManagers.set(db, mgr)
  }
  return mgr
}

/** Idempotently register `app.addHook('onClose', ...)` to dispose hosted MCP workers cleanly. */
export function registerHostedMcpCloseHook(app: FastifyInstance, db: Db): HostedMcpManager {
  const mgr = getSharedHostedMcpManager(db)
  if (!closeHookedApps.has(app)) {
    closeHookedApps.add(app)
    app.addHook('onClose', async () => {
      await mgr.disposeAll()
    })
  }
  return mgr
}

export interface ResolvedHubHostedMcpServer {
  definition: McpServerDefinition
  sandboxMode: McpSandboxMode
  bundleSha256: string | null
  bundleArchive: Buffer | null
}

/**
 * Resolve all enabled `hosting_mode === 'hub'` MCP servers for `(orgId, userId)`
 * that are ready to invoke:
 * - Respects disabled state, suspended/stale conversation consents, command
 *   allowlist, and required `userConfig` readiness (merging that user's
 *   personal sealed `user_mcp_credentials` in memory only).
 */
export async function resolveReadyHubHostedMcpServers(
  db: Db,
  input: {
    orgId: string
    userId: string
    consents?: readonly McpServerConsent[] | null
    allowedNames?: readonly string[]
    includeBundles?: boolean
    env?: NodeJS.ProcessEnv
  },
): Promise<ResolvedHubHostedMcpServer[]> {
  const env = input.env ?? process.env
  const [serverRows, credRows] = await Promise.all([
    db.all<McpServerRow>(
      `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.user_config_json, s.device_scope, s.hosting_mode, s.sandbox_mode, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
         FROM mcp_servers s
         LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
        WHERE s.org_id = $1 AND s.type = 'local' AND s.hosting_mode = 'hub' AND s.enabled = 1
        ORDER BY s.name ASC`,
      [input.orgId],
    ),
    db.all<UserMcpCredentialRow>(
      `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
         FROM user_mcp_credentials
        WHERE org_id = $1 AND user_id = $2`,
      [input.orgId, input.userId],
    ),
  ])

  if (serverRows.length === 0) return []
  const allowedNameSet = input.allowedNames ? new Set(input.allowedNames) : null
  const consentByName = new Map((input.consents ?? []).map((c) => [c.name, c]))
  const credsByName = new Map(credRows.map((r) => [r.server_name, r]))

  const ready: ResolvedHubHostedMcpServer[] = []
  for (const row of serverRows) {
    if (allowedNameSet && !allowedNameSet.has(row.name)) continue
    const base = openMcpServerDefinition(row, env)
    if (!base || base.type !== 'local' || !base.command || base.hostingMode !== 'hub') continue

    // If a conversation carries a consent record for this server, honor tombstones and hash pins.
    const consent = consentByName.get(row.name)
    if (consent) {
      if (consent.suspended) continue
      if (mcpServerTargetHash(base, env) !== consent.targetSha256) continue
    }

    await maybeUpgradeOrgMcpServerAad(db, row, base, env)
    const credRow = credsByName.get(row.name)
    const merged = mergeUserMcpCredentials(base, credRow, env)
    if (!merged) continue
    if (credRow) {
      await maybeUpgradeUserMcpCredentialAad(db, credRow, env)
    }

    // Check required userConfig readiness so servers missing personal tokens skip cleanly.
    const meta = parseStoredMcpUserConfigMetadata(row.user_config_json, 'local')
    const missingRequired = (meta.userConfig ?? []).some((field) => {
      if (!field.required) return false
      const targetKey = field.targetKey ?? field.key
      const val = merged.environment[targetKey]
      return typeof val !== 'string' || val.trim().length === 0
    })
    if (missingRequired) continue

    const safeEnv = sanitizeHostedMcpEnv(merged.environment)

    const cmdCheck = validateHubHostedMcpCommand(merged.command ?? [], {
      bundleSha256: base.bundleSha256 ?? null,
    })
    if (!cmdCheck.ok) continue

    let bundleArchive: Buffer | null = null
    if (input.includeBundles && base.bundleSha256) {
      const bRow = await db.get<McpServerBundleRow>(
        `SELECT org_id, server_name, sha256, size_bytes, filename, archive_data, created_at, updated_at
           FROM mcp_server_bundles
          WHERE org_id = $1 AND server_name = $2`,
        [input.orgId, row.name],
      )
      if (bRow) bundleArchive = toMcpBundleBuffer(bRow.archive_data)
    }

    ready.push({
      definition: { ...merged, environment: safeEnv },
      sandboxMode: base.sandboxMode ?? 'process',
      bundleSha256: base.bundleSha256 ?? null,
      bundleArchive,
    })
  }

  return ready
}
