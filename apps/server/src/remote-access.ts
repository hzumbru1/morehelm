/**
 * Managed Zero-Client Remote Access Tunnel Supervisor (Wave 1 PR A).
 *
 * Manages three zero-client-install HTTPS ingress modes on the hub:
 *   - `cloudflare_named`: `cloudflared tunnel --no-autoupdate run` using the
 *     admin's sealed Cloudflare Tunnel token passed STRICTLY via child `env`
 *     (`TUNNEL_TOKEN`), NEVER in `argv`, and paired with a validated custom
 *     `https://` `publicUrl`.
 *   - `cloudflare_quick`: `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>`
 *     parsing the assigned `https://<slug>.trycloudflare.com` origin from stderr.
 *   - `tailscale_funnel`: hub-only `tailscale funnel --bg --https=443 http://127.0.0.1:<port>`
 *     (and `tailscale funnel --https=443 off` on stop, leaving private
 *     `tailscale serve` untouched).
 *
 * Security invariants:
 * - Child processes always launch with `shell: false` and a minimal sanitized
 *   environment (never leaking `INSTANCE_SECRET_KEY`, `DATABASE_URL`, SMTP,
 *   or OIDC secrets into `cloudflared`).
 * - Any JWTs (`eyJ...`), `tskey-*`, `Bearer`, or `TUNNEL_TOKEN=` strings are
 *   scrubbed before being stored in `lastError` or returned via API.
 * - While a tunnel is connected, it publishes its validated `https://` origin
 *   via `setRuntimePublicUrlOverride(...)` and clears it immediately on stop,
 *   crash, or `dispose()`.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import { nowIso, type Db } from './db.js'
import { setRuntimePublicUrlOverride, validateHttpsPublicOrigin } from './public-url.js'
import {
  loadDecryptedCloudflareToken,
  loadRemoteAccessConfig,
  type RemoteAccessMode,
} from './settings.js'
import {
  probeTailscaleHttps,
  resolveHubLocalPort,
  resolveTailscaleBinaryCandidates,
  type TailscaleCommandRunner,
  type TailscaleHttpsStatus,
} from './tailscale-diagnostics.js'
import { BadRequestError, ConflictError, HttpError } from './tenancy.js'

const execFileAsync = promisify(execFile)

const DEFAULT_BACKOFF_BASE_MS = 2_000
const DEFAULT_BACKOFF_MAX_MS = 30_000
const CHILD_KILL_GRACE_MS = 2_000
const COMMAND_TIMEOUT_MS = 10_000
const MAX_LINE_BUFFER_CHARS = 16_384

const TRYCLOUDFLARE_URL_RE = /https:\/\/[a-z0-9-]{1,63}\.trycloudflare\.com\b/i
const STRICT_TRYCLOUDFLARE_RE = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i

const MINIMAL_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'SystemRoot',
  'COMSPEC',
  'WINDIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const

export type RemoteAccessRuntimeState = 'stopped' | 'starting' | 'connected' | 'error'

export interface ManagedTunnelProcess {
  stdout: NodeJS.ReadableStream | null
  stderr: NodeJS.ReadableStream | null
  readonly exitCode: number | null
  readonly killed: boolean
  kill(signal?: NodeJS.Signals): boolean
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  once(event: 'error', listener: (err: Error) => void): this
}

export type TunnelProcessSpawner = (
  command: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv
    stdio: ['ignore', 'pipe', 'pipe']
    shell: false
    windowsHide: true
  },
) => ManagedTunnelProcess

export interface RemoteAccessBinariesView {
  cloudflared: {
    installed: boolean
    hint: string
  }
  tailscale: {
    installed: boolean
    status: TailscaleHttpsStatus
    dnsName: string | null
    httpsOrigin: string | null
    summary: string
  }
}

export interface RemoteAccessStatus {
  mode: RemoteAccessMode
  enabled: boolean
  state: RemoteAccessRuntimeState
  configuredPublicUrl: string | null
  livePublicUrl: string | null
  hasCloudflareToken: boolean
  allowWithoutMfa: boolean
  mfaOrSsoReady: boolean
  binaries: RemoteAccessBinariesView
  lastError: string | null
  startedAt: string | null
  updatedAt: string | null
}

export interface RemoteAccessManagerOptions {
  spawner?: TunnelProcessSpawner
  tailscaleRunner?: TailscaleCommandRunner
  commandRunner?: TailscaleCommandRunner
  existsFn?: (path: string) => boolean
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  backoffBaseMs?: number
  backoffMaxMs?: number
}

const defaultCommandRunner: TailscaleCommandRunner = async (command, args) => {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string }
    const missing = e.code === 'ENOENT' || e.code === 127
    return {
      code: missing ? 127 : typeof e.code === 'number' ? e.code : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
    }
  }
}

const defaultSpawner: TunnelProcessSpawner = (command, args, options) =>
  spawn(command, [...args], {
    env: options.env,
    stdio: options.stdio,
    shell: false,
    windowsHide: true,
  })

function isAbsolutePath(candidate: string): boolean {
  return candidate.startsWith('/') || /^[A-Za-z]:[\\/]/.test(candidate)
}

/** Return ordered platform-specific `cloudflared` binary candidates. */
export function resolveCloudflaredBinaryCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw: string[] = []
  if (platform === 'darwin') {
    raw.push('/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', 'cloudflared')
  } else if (platform === 'win32') {
    const roots = [
      env.ProgramFiles,
      env.ProgramW6432,
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    for (const root of roots) {
      let end = root.length
      while (end > 0 && (root[end - 1] === '/' || root[end - 1] === '\\')) end -= 1
      const cleaned = root.slice(0, end)
      raw.push(`${cleaned}\\cloudflared\\cloudflared.exe`)
      raw.push(`${cleaned}\\Cloudflare\\cloudflared\\cloudflared.exe`)
    }
    raw.push('cloudflared.exe', 'cloudflared')
  } else {
    raw.push('/usr/local/bin/cloudflared', '/usr/bin/cloudflared', 'cloudflared')
  }
  return [...new Set(raw)]
}

function cloudflaredInstallHint(platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return 'Install with: brew install cloudflared'
  }
  if (platform === 'win32') {
    return 'Install with: winget install Cloudflare.cloudflared'
  }
  return 'Install cloudflared from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/'
}

/**
 * Scrub JWT tokens (`eyJ...`), Tailscale auth keys (`tskey-*`), Bearer tokens,
 * and `TUNNEL_TOKEN=` values from status/error text in linear time.
 */
export function scrubRemoteAccessMessage(raw: string): string {
  const cleaned = raw
    .replace(/eyJ[A-Za-z0-9_.=-]{8,}/g, '[redacted-token]')
    .replace(/tskey-[A-Za-z0-9_-]{4,}/gi, '[redacted-key]')
    .replace(/TUNNEL_TOKEN=[^\s"']+/gi, 'TUNNEL_TOKEN=[redacted]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return cleaned.slice(0, 300)
}

function buildMinimalTunnelEnv(
  baseEnv: NodeJS.ProcessEnv,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const key of MINIMAL_ENV_KEYS) {
    const val = baseEnv[key]
    if (typeof val === 'string') out[key] = val
  }
  for (const [k, v] of Object.entries(extra)) {
    out[k] = v
  }
  return out
}

export class RemoteAccessManager {
  private readonly db: Db
  private readonly spawner: TunnelProcessSpawner
  private readonly tailscaleRunner: TailscaleCommandRunner
  private readonly commandRunner: TailscaleCommandRunner
  private readonly existsFn: (path: string) => boolean
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number

  private child: ManagedTunnelProcess | null = null
  private activeMode: RemoteAccessMode = 'none'
  private state: RemoteAccessRuntimeState = 'stopped'
  private livePublicUrl: string | null = null
  private lastError: string | null = null
  private startedAt: string | null = null
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private restartAttempts = 0
  private generation = 0
  private disposed = false

  constructor(db: Db, options: RemoteAccessManagerOptions = {}) {
    this.db = db
    this.spawner = options.spawner ?? defaultSpawner
    this.tailscaleRunner = options.tailscaleRunner ?? defaultCommandRunner
    this.commandRunner = options.commandRunner ?? defaultCommandRunner
    this.existsFn = options.existsFn ?? existsSync
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.backoffBaseMs = Math.max(10, options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS)
    this.backoffMaxMs = Math.max(this.backoffBaseMs, options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS)
  }

  private assertValidPublicOrigin(raw: string): string {
    try {
      return validateHttpsPublicOrigin(raw)
    } catch (err) {
      throw new BadRequestError(
        err instanceof Error ? err.message : 'Public URL must be a valid https:// origin.',
      )
    }
  }

  private async detectCloudflared(): Promise<{
    installed: boolean
    binaryPath: string | null
    hint: string
  }> {
    const hint = cloudflaredInstallHint(this.platform)
    const candidates = resolveCloudflaredBinaryCandidates(this.platform, this.env)
    for (const candidate of candidates) {
      if (isAbsolutePath(candidate)) {
        if (this.existsFn(candidate)) {
          return { installed: true, binaryPath: candidate, hint }
        }
        continue
      }
      const res = await this.commandRunner(candidate, ['--version'])
      if (res.code === 0) {
        return { installed: true, binaryPath: candidate, hint }
      }
    }
    return { installed: false, binaryPath: null, hint }
  }

  private resolveTailscaleBinary(): string | null {
    const candidates = resolveTailscaleBinaryCandidates(this.platform, this.env)
    for (const candidate of candidates) {
      if (isAbsolutePath(candidate)) {
        if (this.existsFn(candidate)) return candidate
      }
    }
    return candidates.find((c) => !isAbsolutePath(c)) ?? 'tailscale'
  }

  async getStatus(mfaOrSsoReady: boolean): Promise<RemoteAccessStatus> {
    const [stored, cloudflared, tailscale] = await Promise.all([
      loadRemoteAccessConfig(this.db, this.env),
      this.detectCloudflared(),
      probeTailscaleHttps({
        platform: this.platform,
        env: this.env,
        existsFn: this.existsFn,
        runner: this.tailscaleRunner,
      }),
    ])
    return {
      mode: stored.config.mode,
      enabled: stored.config.enabled,
      state: this.state,
      configuredPublicUrl: stored.config.publicUrl ?? null,
      livePublicUrl: this.livePublicUrl,
      hasCloudflareToken: stored.hasCloudflareToken,
      allowWithoutMfa: Boolean(stored.config.allowWithoutMfa),
      mfaOrSsoReady,
      binaries: {
        cloudflared: {
          installed: cloudflared.installed,
          hint: cloudflared.hint,
        },
        tailscale: {
          installed: tailscale.status !== 'not_installed',
          status: tailscale.status,
          dnsName: tailscale.dnsName,
          httpsOrigin: tailscale.httpsOrigin,
          summary: tailscale.summary,
        },
      },
      lastError: this.lastError,
      startedAt: this.startedAt,
      updatedAt: stored.updatedAt,
    }
  }

  /** Auto-start the stored tunnel on hub boot when enabled; never throws. */
  async startIfEnabled(): Promise<void> {
    if (this.disposed) return
    try {
      const stored = await loadRemoteAccessConfig(this.db, this.env)
      if (this.disposed || !stored.config.enabled || stored.config.mode === 'none') return
      await this.start()
    } catch (err) {
      if (this.disposed) return
      this.state = 'error'
      this.lastError = scrubRemoteAccessMessage(
        err instanceof Error ? err.message : 'Failed to start remote access tunnel.',
      )
    }
  }

  /** Stop any currently active tunnel, then start using the persisted config. */
  async applyConfigAndStart(): Promise<void> {
    const stopGen = await this.stopInternal()
    if (stopGen !== this.generation || this.disposed) return
    const stored = await loadRemoteAccessConfig(this.db, this.env)
    if (stopGen !== this.generation || this.disposed || !stored.config.enabled || stored.config.mode === 'none') {
      return
    }
    await this.start()
  }

  /** Start the currently configured tunnel mode. */
  async start(): Promise<void> {
    if (this.disposed) {
      throw new ConflictError('Remote access manager is shutting down.')
    }
    const entryGen = this.generation
    const stored = await loadRemoteAccessConfig(this.db, this.env)
    if (entryGen !== this.generation || this.disposed) return
    const { mode, publicUrl } = stored.config
    if (mode === 'none') {
      throw new BadRequestError('Select a remote access mode before starting.')
    }

    // Stop any previous running mode first (e.g. switching modes cleanly).
    const stopGen = await this.stopInternal()
    if (stopGen !== this.generation || this.disposed) return

    this.generation += 1
    const runGen = this.generation
    this.restartAttempts = 0
    this.lastError = null
    this.startedAt = nowIso()

    if (mode === 'tailscale_funnel') {
      await this.startTailscaleFunnel(runGen)
      return
    }

    const cf = await this.detectCloudflared()
    if (runGen !== this.generation || this.disposed) return
    if (!cf.installed || !cf.binaryPath) {
      const message = `cloudflared is not installed on this host. ${cf.hint}`
      this.state = 'error'
      this.lastError = message
      throw new ConflictError(message)
    }

    if (mode === 'cloudflare_named') {
      if (!publicUrl) {
        this.startedAt = null
        throw new BadRequestError(
          'A valid https:// public URL is required for Cloudflare Named Tunnel mode.',
        )
      }
      const validatedPublicUrl = this.assertValidPublicOrigin(publicUrl)
      const token = await loadDecryptedCloudflareToken(this.db, this.env)
      if (runGen !== this.generation || this.disposed) return
      if (!token) {
        this.startedAt = null
        throw new BadRequestError(
          'A Cloudflare tunnel token must be saved before starting Cloudflare Named Tunnel mode.',
        )
      }
      this.activeMode = 'cloudflare_named'
      this.spawnCloudflaredNamed(cf.binaryPath, validatedPublicUrl, token, runGen)
      return
    }

    this.activeMode = 'cloudflare_quick'
    this.spawnCloudflaredQuick(cf.binaryPath, runGen)
  }

  private async startTailscaleFunnel(runGen: number): Promise<void> {
    this.state = 'starting'
    const diag = await probeTailscaleHttps({
      platform: this.platform,
      env: this.env,
      existsFn: this.existsFn,
      runner: this.tailscaleRunner,
    })
    if (runGen !== this.generation || this.disposed) return

    if (diag.status !== 'ready' || !diag.httpsOrigin) {
      const message = scrubRemoteAccessMessage(`${diag.summary} ${diag.remediation}`)
      this.state = 'error'
      this.lastError = message
      throw new ConflictError(message)
    }

    const binary = this.resolveTailscaleBinary()
    if (!binary) {
      const message = 'Tailscale CLI binary was not found on this host.'
      this.state = 'error'
      this.lastError = message
      throw new ConflictError(message)
    }

    const port = resolveHubLocalPort(this.env)
    // Mark activeMode BEFORE awaiting `tailscale funnel --bg` so a concurrent
    // stop() knows Funnel was attempted, and if stop()/dispose() raced while
    // `--bg` was in flight immediately tear Funnel down once it settles.
    this.activeMode = 'tailscale_funnel'
    const outcome = await this.tailscaleRunner(binary, [
      'funnel',
      '--bg',
      '--https=443',
      `http://127.0.0.1:${port}`,
    ])
    if (runGen !== this.generation || this.disposed) {
      await this.tailscaleRunner(binary, ['funnel', '--https=443', 'off']).catch(() => undefined)
      return
    }

    if (outcome.code !== 0) {
      this.activeMode = 'none'
      const detail = scrubRemoteAccessMessage(
        outcome.stderr || outcome.stdout || 'tailscale funnel failed to start.',
      )
      this.state = 'error'
      this.lastError = detail || 'tailscale funnel failed to start.'
      throw new HttpError(502, `Could not enable Tailscale Funnel: ${this.lastError}`)
    }

    const origin = this.assertValidPublicOrigin(diag.httpsOrigin)
    this.state = 'connected'
    this.livePublicUrl = origin
    this.lastError = null
    setRuntimePublicUrlOverride(origin)
  }

  private spawnCloudflaredNamed(
    binaryPath: string,
    publicUrl: string,
    token: string,
    runGen: number,
  ): void {
    if (runGen !== this.generation || this.disposed) return
    this.state = 'starting'
    this.livePublicUrl = null
    setRuntimePublicUrlOverride(null)

    const child = this.spawner(binaryPath, ['tunnel', '--no-autoupdate', 'run'], {
      env: buildMinimalTunnelEnv(this.env, { TUNNEL_TOKEN: token }),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
    this.attachCloudflaredChild(
      child,
      runGen,
      (line) => {
        if (line.toLowerCase().includes('registered tunnel connection')) {
          this.state = 'connected'
          this.livePublicUrl = publicUrl
          this.lastError = null
          this.restartAttempts = 0
          setRuntimePublicUrlOverride(publicUrl)
        }
      },
      () => {
        this.spawnCloudflaredNamed(binaryPath, publicUrl, token, runGen)
      },
    )
  }

  private spawnCloudflaredQuick(binaryPath: string, runGen: number): void {
    if (runGen !== this.generation || this.disposed) return
    this.state = 'starting'
    this.livePublicUrl = null
    setRuntimePublicUrlOverride(null)

    const port = resolveHubLocalPort(this.env)
    const child = this.spawner(
      binaryPath,
      ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
      {
        env: buildMinimalTunnelEnv(this.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      },
    )
    this.attachCloudflaredChild(
      child,
      runGen,
      (line) => {
        const match = TRYCLOUDFLARE_URL_RE.exec(line)
        if (!match) return
        const candidate = match[0]
        if (!STRICT_TRYCLOUDFLARE_RE.test(candidate)) return
        try {
          const validated = validateHttpsPublicOrigin(candidate)
          this.state = 'connected'
          this.livePublicUrl = validated
          this.lastError = null
          this.restartAttempts = 0
          setRuntimePublicUrlOverride(validated)
        } catch {
          /* ignore invalid URL */
        }
      },
      () => {
        this.spawnCloudflaredQuick(binaryPath, runGen)
      },
    )
  }

  private attachCloudflaredChild(
    child: ManagedTunnelProcess,
    runGen: number,
    onLine: (line: string) => void,
    onRestart: () => void,
  ): void {
    this.child = child
    let lastErrorLine: string | null = null

    const bindStream = (stream: NodeJS.ReadableStream | null) => {
      if (!stream) return
      let buf = ''
      stream.on('data', (chunk: Buffer | string) => {
        if (runGen !== this.generation || this.disposed) return
        buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        if (buf.length > MAX_LINE_BUFFER_CHARS) {
          buf = buf.slice(-Math.floor(MAX_LINE_BUFFER_CHARS / 2))
        }
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (line) {
            if (/\b(err|error|failed|fatal)\b/i.test(line)) {
              lastErrorLine = scrubRemoteAccessMessage(line)
            }
            onLine(line)
          }
          nl = buf.indexOf('\n')
        }
      })
    }

    bindStream(child.stdout)
    bindStream(child.stderr)

    const handleFailure = (reason: string) => {
      if (runGen !== this.generation || this.disposed) return
      if (this.child === child) this.child = null
      this.livePublicUrl = null
      setRuntimePublicUrlOverride(null)
      this.state = 'error'
      this.lastError = scrubRemoteAccessMessage(lastErrorLine || reason)

      const delay = Math.min(
        this.backoffMaxMs,
        this.backoffBaseMs * 2 ** Math.min(this.restartAttempts, 8),
      )
      this.restartAttempts += 1
      this.clearRestartTimer()
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        if (runGen !== this.generation || this.disposed) return
        onRestart()
      }, delay)
      this.restartTimer.unref()
    }

    child.once('error', (err) => {
      handleFailure(err.message || 'cloudflared process error')
    })

    child.once('exit', (code, signal) => {
      handleFailure(
        `cloudflared exited unexpectedly (${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`})`,
      )
    })
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private terminateChild(child: ManagedTunnelProcess): void {
    try {
      if (!child.killed && child.exitCode === null) {
        child.kill('SIGTERM')
        const killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill('SIGKILL')
          } catch {
            /* ignore */
          }
        }, CHILD_KILL_GRACE_MS)
        killTimer.unref()
        child.once('exit', () => clearTimeout(killTimer))
      }
    } catch {
      /* ignore */
    }
  }

  /** Stop any active tunnel, turn off Tailscale Funnel if active, and clear live PUBLIC_URL. */
  async stop(): Promise<void> {
    await this.stopInternal()
  }

  private async stopInternal(): Promise<number> {
    this.generation += 1
    const stopGen = this.generation
    this.clearRestartTimer()
    this.restartAttempts = 0

    const prevMode = this.activeMode
    this.activeMode = 'none'
    this.livePublicUrl = null
    this.lastError = null
    this.startedAt = null
    this.state = 'stopped'
    setRuntimePublicUrlOverride(null)

    const runningChild = this.child
    this.child = null
    if (runningChild) {
      this.terminateChild(runningChild)
    }

    if (prevMode === 'tailscale_funnel') {
      const binary = this.resolveTailscaleBinary()
      if (binary) {
        await this.tailscaleRunner(binary, ['funnel', '--https=443', 'off']).catch(() => undefined)
      }
    }
    return stopGen
  }

  /**
   * Shutdown hook (`app.addHook('onClose')`): terminates any spawned
   * `cloudflared` child (`SIGTERM` then `SIGKILL` after 2s) and clears the
   * runtime `PUBLIC_URL` override cleanly.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.generation += 1
    this.clearRestartTimer()
    this.livePublicUrl = null
    this.lastError = null
    this.startedAt = null
    this.state = 'stopped'
    setRuntimePublicUrlOverride(null)

    const runningChild = this.child
    this.child = null
    if (runningChild) {
      this.terminateChild(runningChild)
    }
  }
}

export function createRemoteAccessManager(
  db: Db,
  options?: RemoteAccessManagerOptions,
): RemoteAccessManager {
  return new RemoteAccessManager(db, options)
}
