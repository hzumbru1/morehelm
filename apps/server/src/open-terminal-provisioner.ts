/**
 * Open Terminal provisioner: one isolated Open Terminal container per device
 * host, on the hub host (see docs/admin-settings.md).
 *
 * This is the Open Terminal equivalent of the OpenChamber provisioner
 * (`openchamber-provisioner.ts`) and reuses its host-command pattern: every
 * host touch goes through an injectable {@link CommandRunner} (`command, args
 * -> { code, stdout, stderr }`), so tests pass a fake runner and inspect the
 * exact argv instead of needing docker or tailscale.
 *
 * Provisioning sequence (same shape as OpenChamber, different image/ports):
 *   1. choose a free loopback HTTP port (3100+) by asking `docker ps` which
 *      `127.0.0.1:<port>->` mappings exist;
 *   2. choose a free Tailscale HTTPS port (8544+) from `tailscale serve status`;
 *   3. generate a >=32-byte API key and `docker run -d` the image with one
 *      named home volume (`<container>-home:/home/user`);
 *   4. `tailscale serve --bg --https=<https> <http>` publishes it on the tailnet.
 *
 * The route layer (routes/provision.ts) owns the database rows: a `devices`
 * row (kind `open-terminal`, baseUrl `http://127.0.0.1:<httpPort>`, the token
 * sealed in `config_json`) and a `workspaces` row (kind `open-terminal`, the
 * public URL, container metadata). Any failure after `docker run` cleans up
 * (serve rule off + `docker rm -f`) and surfaces a 502 (docker) / 503
 * (tailscale) error with no secrets in the message.
 *
 * Differences from the OpenChamber provisioner, deliberately:
 * - no UI password / one-click sign-in: the generated value is the Open
 *   Terminal **API key**, sealed in the device row (never in the workspace
 *   row), and the hub talks to the container over loopback with it;
 * - no `recreate()`: `POST /api/admin/system/update` stays OpenChamber-only;
 *   an Open Terminal container is updated by deprovisioning and provisioning
 *   again (its home volume survives unless purged);
 * - the container runs with `--restart unless-stopped`, so a hub-host reboot
 *   brings the device host back without a manual start.
 *
 * The container's shell is **inside the container**, not the hub host — the
 * same caveat as the documented Docker install (docs/cross-platform.md). A
 * provisioned Open Terminal is a sandboxed device host, not a remote shell
 * onto the hub machine itself.
 */
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import { HttpError } from './tenancy.js'
import {
  MACOS_TAILSCALE_CLI,
  defaultCommandRunner,
  type CommandRunner,
} from './openchamber-provisioner.js'
import { existsSync } from 'node:fs'

/** Image every provisioned Open Terminal container runs. */
export const OPEN_TERMINAL_IMAGE = 'ghcr.io/open-webui/open-terminal:latest'

/**
 * Environment fallback for the provisioned image, used by the provisioning
 * route after the stored Settings → Instance `openTerminalImage` (see
 * settings.ts `resolveOpenTerminalImageSettings`). Unset means
 * {@link OPEN_TERMINAL_IMAGE}.
 */
export const OPEN_TERMINAL_IMAGE_ENV = 'OPEN_TERMINAL_IMAGE'

/** Default timeout for a host command (`docker run`/`pull`, `tailscale`). */
export const OPEN_TERMINAL_COMMAND_TIMEOUT_MS = 120_000

/** Total readiness budget after a new `docker run`. */
export const OPEN_TERMINAL_READINESS_TIMEOUT_MS = 60_000

/** Delay between readiness attempts while budget remains. */
export const OPEN_TERMINAL_READINESS_POLL_INTERVAL_MS = 500

/** Port the Open Terminal image listens on inside the container. */
export const OPEN_TERMINAL_CONTAINER_PORT = 8000

/** Lowest loopback HTTP port the provisioner hands out (`3100+`). */
export const OPEN_TERMINAL_HTTP_PORT_BASE = 3100

/** Lowest Tailscale HTTPS port the provisioner hands out (`8544+`). */
export const OPEN_TERMINAL_HTTPS_PORT_BASE = 8544

/** Entropy for the generated API key: >=32 bytes (the app asks for 32+). */
export const OPEN_TERMINAL_TOKEN_BYTES = 32

/**
 * Infrastructure failure while provisioning/managing an Open Terminal
 * container. Rendered by the route layer as `{ error }` with a 502
 * (docker/cleanup) or 503 (tailscale) status. The message never contains the
 * generated API key.
 */
export class OpenTerminalProvisioningError extends HttpError {
  constructor(statusCode: 502 | 503, message: string) {
    super(statusCode, message)
    this.name = 'OpenTerminalProvisioningError'
  }
}

/** Everything the provisioner needs to stand up one device host. */
export interface OpenTerminalProvisionInput {
  /** Org id (used as the container-name short part when no slug is known). */
  orgId: string
  /** Org slug, preferred over the org id for the container name. */
  orgSlug?: string | null
  /** Workspace row id; the provisioner derives the container name from it. */
  workspaceId: string
  /**
   * Container image for this instance, overriding the provisioner's configured
   * image for one call. The provisioning route passes the effective
   * Settings → Instance `openTerminalImage` (stored setting, then
   * `OPEN_TERMINAL_IMAGE`, then {@link OPEN_TERMINAL_IMAGE}). Omitted, empty
   * or whitespace-only means "use the configured image".
   */
  image?: string | null
}

/** What a successful provisioning run produced. The token is not stored. */
export interface OpenTerminalProvisionResult {
  containerName: string
  httpPort: number
  httpsPort: number
  tailnetDns: string
  /** Public URL inserted into `workspaces.url`: `https://<dns>:<https>/`. */
  url: string
  /** Generated API key — sealed into the device row, returned once. */
  token: string
}

/** A provisioned device host's infrastructure handle. */
export interface OpenTerminalProvisionedInstance {
  containerName: string
  httpPort: number | null
  httpsPort: number | null
}

/** One bounded loopback HTTP readiness attempt (see openchamber-provisioner.ts). */
export type OpenTerminalReadinessProbe = (
  url: string,
  timeoutMs: number,
) => Promise<number | null>

/** Injectable delay between readiness attempts. */
export type OpenTerminalSleep = (timeoutMs: number) => Promise<void>

/** Options for {@link OpenTerminalProvisioner}; every one is injectable. */
export interface OpenTerminalProvisionerOptions {
  /** Host command runner (default: execFile). Tests pass a fake. */
  runner?: CommandRunner
  /** Docker executable (default: `docker`). */
  dockerBin?: string
  /** Tailscale executable (default: macOS app CLI when present, else PATH). */
  tailscaleBin?: string
  /** Container image (default: {@link OPEN_TERMINAL_IMAGE}). */
  image?: string
  /** First loopback HTTP port to try (default: 3100). */
  httpPortBase?: number
  /** First HTTPS port to try (default: 8544). */
  httpsPortBase?: number
  /** Explicit loopback HTTP port, bypassing port discovery (tests/deploy). */
  httpPort?: number
  /** Explicit Tailscale HTTPS port, bypassing discovery (tests/deploy). */
  httpsPort?: number
  /** Force the tailnet DNS name instead of reading `tailscale status --json`. */
  tailnetDns?: string
  /** Hostname fallback when the tailnet DNS name cannot be resolved. */
  hostname?: string
  /** API-key generator override (tests); default: 32 random bytes, base64url. */
  generateToken?: () => string
  /** Loopback HTTP readiness attempt (default: bounded `fetch`). */
  readinessProbe?: OpenTerminalReadinessProbe
  /** Delay between readiness attempts (default: `setTimeout`). */
  sleep?: OpenTerminalSleep
  /** Monotonic clock override, paired with `sleep` in deterministic tests. */
  now?: () => number
  /** Total readiness budget for a new container. */
  readinessTimeoutMs?: number
  /** Delay between readiness attempts. */
  readinessPollIntervalMs?: number
  /** Extra Tailscale CLI candidates checked before PATH, in order. */
  tailscaleCandidates?: readonly string[]
}

/**
 * Provision and manage one isolated Open Terminal container + Tailscale serve
 * rule. One instance is created per route plugin registration and reused for
 * every device host; it holds no per-host state.
 */
export class OpenTerminalProvisioner {
  private readonly runner: CommandRunner
  private readonly dockerBin: string
  private readonly tailscaleBin: string
  private readonly image: string
  private readonly httpPortBase: number
  private readonly httpsPortBase: number
  private readonly explicitHttpPort: number | undefined
  private readonly explicitHttpsPort: number | undefined
  private readonly configuredTailnetDns: string | undefined
  private readonly configuredHostname: string | undefined
  private readonly generateToken: () => string
  private readonly readinessProbe: OpenTerminalReadinessProbe
  private readonly sleep: OpenTerminalSleep
  private readonly now: () => number
  private readonly readinessTimeoutMs: number
  private readonly readinessPollIntervalMs: number

  constructor(options: OpenTerminalProvisionerOptions = {}) {
    this.runner = options.runner ?? defaultCommandRunner
    this.dockerBin = options.dockerBin?.trim() || 'docker'
    this.tailscaleBin = resolveTailscaleBin(options)
    this.image = options.image?.trim() || OPEN_TERMINAL_IMAGE
    this.httpPortBase = normalisePortBase(options.httpPortBase, OPEN_TERMINAL_HTTP_PORT_BASE)
    this.httpsPortBase = normalisePortBase(options.httpsPortBase, OPEN_TERMINAL_HTTPS_PORT_BASE)
    this.explicitHttpPort = optionalPort(options.httpPort, 'httpPort')
    this.explicitHttpsPort = optionalPort(options.httpsPort, 'httpsPort')
    this.configuredTailnetDns = options.tailnetDns?.trim() || undefined
    this.configuredHostname = options.hostname?.trim() || undefined
    this.generateToken = options.generateToken ?? (() => generateOpenTerminalToken())
    this.readinessProbe = options.readinessProbe ?? defaultOpenTerminalReadinessProbe
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? (() => performance.now())
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? OPEN_TERMINAL_READINESS_TIMEOUT_MS
    this.readinessPollIntervalMs =
      options.readinessPollIntervalMs ?? OPEN_TERMINAL_READINESS_POLL_INTERVAL_MS
    if (!Number.isFinite(this.readinessTimeoutMs) || this.readinessTimeoutMs < 0) {
      throw new OpenTerminalProvisioningError(503, 'invalid Open Terminal readiness timeout configuration')
    }
    if (!Number.isFinite(this.readinessPollIntervalMs) || this.readinessPollIntervalMs <= 0) {
      throw new OpenTerminalProvisioningError(503, 'invalid Open Terminal readiness poll interval configuration')
    }
  }

  /**
   * Stand up a brand-new Open Terminal container and publish it over Tailscale.
   *
   * On failure the container/serve rule created by this call are removed before
   * throwing, so a failed provision never leaves orphans and the route inserts
   * no rows. The container must answer HTTP on loopback within the readiness
   * budget, or the provision is rolled back the same way.
   */
  async provision(input: OpenTerminalProvisionInput): Promise<OpenTerminalProvisionResult> {
    const containerName = openTerminalContainerName(input.orgSlug ?? input.orgId, input.workspaceId)
    const token = this.generateToken()
    const httpPort = await this.pickHttpPort()
    const httpsPort = await this.pickHttpsPort()
    const tailnetDns = await this.resolveTailnetDns()

    const image = optionalImage(input.image) ?? this.image
    const dockerArgs = this.dockerRunArgs(containerName, httpPort, token, image)
    const dockerRun = await this.runner(this.dockerBin, dockerArgs)
    if (dockerRun.code !== 0) {
      await this.removeContainer(containerName)
      console.error(`[provision-ot] docker run failed with exit code ${dockerRun.code}`)
      throw new OpenTerminalProvisioningError(
        502,
        `could not start the Open Terminal container (docker exit ${dockerRun.code})`,
      )
    }

    const serve = await this.serveOn(httpsPort, httpPort)
    if (serve.code !== 0) {
      await this.serveOff(httpsPort)
      await this.removeContainer(containerName)
      console.error(`[provision-ot] tailscale serve failed with exit code ${serve.code}`)
      throw new OpenTerminalProvisioningError(
        503,
        serve.code === 127
          ? 'the tailscale CLI is not available; cannot publish the Open Terminal instance'
          : `could not publish the Open Terminal instance over Tailscale (tailscale exit ${serve.code})`,
      )
    }

    if (!(await this.waitForReadiness(httpPort))) {
      await this.serveOff(httpsPort)
      await this.removeContainer(containerName)
      console.error('[provision-ot] provisioned Open Terminal container did not become ready')
      throw new OpenTerminalProvisioningError(
        502,
        `the Open Terminal container did not become ready within ${this.readinessTimeoutMs} ms`,
      )
    }

    return {
      containerName,
      httpPort,
      httpsPort,
      tailnetDns,
      url: `https://${tailnetDns}:${httpsPort}/`,
      token,
    }
  }

  /** Remove the container + serve rule after a failed database insert. */
  async rollback(result: Pick<OpenTerminalProvisionResult, 'containerName' | 'httpsPort'>): Promise<void> {
    await this.serveOff(result.httpsPort)
    await this.removeContainer(result.containerName)
  }

  /**
   * Start a provisioned device host: `docker start`, then re-assert the
   * Tailscale serve rule (idempotent, so a stopped/restarted container keeps
   * its URL).
   */
  async start(instance: OpenTerminalProvisionedInstance): Promise<void> {
    await this.runDocker(['start', instance.containerName], 'start')
    await this.ensureServe(instance)
  }

  /** Stop a provisioned device host container (its URL/rows stay in place). */
  async stop(instance: OpenTerminalProvisionedInstance): Promise<void> {
    await this.runDocker(['stop', instance.containerName], 'stop')
  }

  /** Restart a provisioned device host and re-assert its serve rule. */
  async restart(instance: OpenTerminalProvisionedInstance): Promise<void> {
    await this.runDocker(['restart', instance.containerName], 'restart')
    await this.ensureServe(instance)
  }

  /**
   * Remove a provisioned device host's infrastructure: `docker rm -f`, its
   * Tailscale serve rule off, and — only when `purge` is true — its home
   * volume. The volume is kept by default so a deprovision can be undone by
   * re-provisioning onto the same named volume.
   */
  async deprovision(instance: OpenTerminalProvisionedInstance & { purge?: boolean }): Promise<void> {
    const removal = await this.runner(this.dockerBin, ['rm', '-f', instance.containerName])
    if (removal.code !== 0 && !isMissingContainer(removal.stderr)) {
      console.error(`[provision-ot] docker rm -f failed with exit code ${removal.code}`)
      throw new OpenTerminalProvisioningError(
        502,
        `could not remove the Open Terminal container (docker exit ${removal.code})`,
      )
    }
    if (instance.httpsPort !== null) await this.serveOff(instance.httpsPort)
    if (instance.purge) {
      const volume = await this.runner(this.dockerBin, ['volume', 'rm', volumeName(instance.containerName)])
      if (volume.code !== 0 && !isMissingVolume(volume.stderr)) {
        throw new OpenTerminalProvisioningError(
          502,
          'the container was removed but its home volume could not be deleted',
        )
      }
    }
  }

  /**
   * `docker run -d` argv for one device host (exposed for tests/diagnostics).
   * `image` defaults to the configured image; the route passes the effective
   * Settings → Instance value for that one provision.
   */
  dockerRunArgs(
    containerName: string,
    httpPort: number,
    token: string,
    image: string = this.image,
  ): string[] {
    return [
      'run',
      '-d',
      '--name',
      containerName,
      '--restart',
      'unless-stopped',
      '-p',
      `127.0.0.1:${httpPort}:${OPEN_TERMINAL_CONTAINER_PORT}`,
      '-v',
      `${volumeName(containerName)}:/home/user`,
      '-e',
      `OPEN_TERMINAL_API_KEY=${token}`,
      image,
    ]
  }

  /**
   * Current lifecycle status of a provisioned container via `docker inspect`.
   * Never throws: an unreachable docker daemon or any unexpected inspection
   * failure is `unknown`; a container name that no longer exists is `error`.
   */
  async inspectStatus(containerName: string): Promise<'running' | 'stopped' | 'error' | 'unknown'> {
    const name = containerName.trim()
    if (!name) return 'unknown'
    const result = await this.runner(this.dockerBin, [
      'inspect',
      '--format',
      '{{.State.Status}}',
      name,
    ])
    if (result.code !== 0) {
      const stderr = result.stderr.toLowerCase()
      if (stderr.includes('no such container') || stderr.includes('no such object')) {
        return 'error'
      }
      return 'unknown'
    }
    return containerStatusFromState(result.stdout)
  }

  /** Pick the first free loopback HTTP port at/after the configured base. */
  async pickHttpPort(): Promise<number> {
    if (this.explicitHttpPort !== undefined) return this.explicitHttpPort
    const used = await this.usedDockerLoopbackPorts()
    return firstFreePort(used, this.httpPortBase, 'loopback HTTP')
  }

  /** Pick the first free Tailscale HTTPS port at/after the configured base. */
  async pickHttpsPort(): Promise<number> {
    if (this.explicitHttpsPort !== undefined) return this.explicitHttpsPort
    const used = await this.usedServeHttpsPorts()
    return firstFreePort(used, this.httpsPortBase, 'Tailscale HTTPS')
  }

  /** Public tailnet DNS name for the URL: option, env, `tailscale status`, host. */
  async resolveTailnetDns(): Promise<string> {
    if (this.configuredTailnetDns) return stripTrailingDot(this.configuredTailnetDns)
    const fromEnv = process.env.TAILSCALE_DNS_NAME?.trim()
    if (fromEnv) return stripTrailingDot(fromEnv)

    const status = await this.runner(this.tailscaleBin, ['status', '--json'])
    if (status.code === 0 && status.stdout.trim().length > 0) {
      const dns = readTailnetDnsName(status.stdout)
      if (dns) return dns
    }
    return this.configuredHostname ?? hostname() ?? 'localhost'
  }

  /** Ports already mapped by docker containers (`127.0.0.1:<port>->`). */
  async usedDockerLoopbackPorts(): Promise<Set<number>> {
    const used = new Set<number>()
    const result = await this.runner(this.dockerBin, ['ps', '--format', '{{.Ports}}'])
    if (result.code !== 0) return used
    for (const match of result.stdout.matchAll(/(?:127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):(\d+)->/g)) {
      const port = Number(match[1])
      if (Number.isInteger(port)) used.add(port)
    }
    return used
  }

  /** HTTPS ports already served by `tailscale serve`. */
  async usedServeHttpsPorts(): Promise<Set<number>> {
    const used = new Set<number>()
    const result = await this.runner(this.tailscaleBin, ['serve', 'status'])
    if (result.code !== 0) return used
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = line.match(/https:\/\/[^\s/]+:(\d+)/i)
      if (!match) continue
      const port = Number(match[1])
      if (Number.isInteger(port)) used.add(port)
    }
    return used
  }

  /** `tailscale serve --bg --https=<https> <http>` (result, no throw). */
  private serveOn(httpsPort: number, httpPort: number): Promise<{ code: number; stdout: string; stderr: string }> {
    return this.runner(this.tailscaleBin, [
      'serve',
      '--bg',
      `--https=${httpsPort}`,
      String(httpPort),
    ])
  }

  /** Best-effort `tailscale serve --https=<https> off`. */
  private async serveOff(httpsPort: number): Promise<void> {
    await this.runner(this.tailscaleBin, ['serve', `--https=${httpsPort}`, 'off'])
  }

  /** Re-assert the serve rule for an existing device host (start/restart). */
  private async ensureServe(instance: OpenTerminalProvisionedInstance): Promise<void> {
    if (instance.httpPort === null || instance.httpsPort === null) return
    const serve = await this.serveOn(instance.httpsPort, instance.httpPort)
    if (serve.code !== 0) {
      console.error(`[provision-ot] tailscale serve failed with exit code ${serve.code}`)
      throw new OpenTerminalProvisioningError(
        503,
        serve.code === 127
          ? 'the tailscale CLI is not available; cannot publish the Open Terminal instance'
          : `could not publish the Open Terminal instance over Tailscale (tailscale exit ${serve.code})`,
      )
    }
  }

  /** Run a docker lifecycle command, mapping a non-zero exit onto a 502. */
  private async runDocker(args: string[], action: string): Promise<void> {
    const result = await this.runner(this.dockerBin, args)
    if (result.code === 0) return
    console.error(`[provision-ot] docker ${action} failed with exit code ${result.code}`)
    throw new OpenTerminalProvisioningError(
      502,
      `could not ${action} the Open Terminal container (docker exit ${result.code})`,
    )
  }

  /** Best-effort `docker rm -f`; cleanup must not mask the actionable error. */
  private async removeContainer(containerName: string): Promise<void> {
    try {
      await this.runner(this.dockerBin, ['rm', '-f', containerName])
    } catch {
      // CommandRunner normally maps failures to outcomes; tolerate a broken
      // injected/host runner here so rollback can still be attempted.
    }
  }

  /** Poll `GET /` on loopback until ready, with one budget across all attempts. */
  private async waitForReadiness(httpPort: number): Promise<boolean> {
    const url = `http://127.0.0.1:${httpPort}/`
    let remaining = this.readinessTimeoutMs
    for (;;) {
      const attemptStarted = this.now()
      let status: number | null = null
      try {
        status = await this.readinessProbe(url, Math.max(1, remaining))
      } catch {
        // A probe exception is just a not-yet-ready attempt; never expose it.
      }
      if (status !== null && status >= 100 && status < 500) return true

      remaining -= Math.max(0, this.now() - attemptStarted)
      if (remaining <= 0) return false
      const pause = Math.min(this.readinessPollIntervalMs, remaining)
      const pauseStarted = this.now()
      try {
        await this.sleep(pause)
      } catch {
        // A failed delay must not bypass rollback; consume the budget and retry.
      }
      remaining -= Math.max(pause, this.now() - pauseStarted)
      if (remaining <= 0) return false
    }
  }
}

/**
 * Derive the docker container name for a device host:
 * `overseeker-ot-<org short>-<workspace short id>`.
 */
export function openTerminalContainerName(orgKey: string, workspaceId: string): string {
  const orgPart = shortNamePart(orgKey, 12) || 'org'
  const idPart = shortNamePart(workspaceId, 8) || 'ws'
  return `overseeker-ot-${orgPart}-${idPart}`
}

/** Named home volume attached to one provisioned container. */
export function openTerminalVolumeName(containerName: string): string {
  return `${containerName}-home`
}

/** Generate the Open Terminal API key: 32 random bytes, base64url-encoded. */
export function generateOpenTerminalToken(bytes: number = OPEN_TERMINAL_TOKEN_BYTES): string {
  const size = Math.max(OPEN_TERMINAL_TOKEN_BYTES, Math.floor(bytes))
  return randomBytes(size).toString('base64url')
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** Default readiness attempt: any HTTP response below 500 means the API is up. */
async function defaultOpenTerminalReadinessProbe(
  url: string,
  timeoutMs: number,
): Promise<number | null> {
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
    })
    if (response.body) void response.body.cancel().catch(() => undefined)
    return response.status
  } catch {
    return null
  }
}

/** Production delay; tests inject a no-op and rely on the consumed budget. */
function defaultSleep(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs))
}

/** Lifecycle status from `docker inspect --format '{{.State.Status}}'` output. */
function containerStatusFromState(state: string): 'running' | 'stopped' | 'error' | 'unknown' {
  switch (state.trim().toLowerCase()) {
    case 'running':
      return 'running'
    case 'created':
    case 'exited':
    case 'paused':
    case 'restarting':
      return 'stopped'
    case 'dead':
    case 'removing':
      return 'error'
    default:
      return 'unknown'
  }
}

/** A trimmed, non-empty image override, or null when the caller supplied none. */
function optionalImage(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** First free port from `base` (inclusive); a 503 when the range is exhausted. */
function firstFreePort(used: ReadonlySet<number>, base: number, label: string): number {
  let port = base
  while (used.has(port)) port += 1
  if (port > 65_535) {
    throw new OpenTerminalProvisioningError(503, `no free ${label} port is available for the Open Terminal instance`)
  }
  return port
}

/** Sanitised, length-limited container-name part (lower-case `[a-z0-9-]`). */
function shortNamePart(value: string, maxLength: number): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '')
}

/** Strip the trailing dot Tailscale puts on DNS names. */
function stripTrailingDot(value: string): string {
  return value.trim().replace(/\.+$/g, '')
}

/** `Self.DNSName` out of `tailscale status --json`, or null. */
function readTailnetDnsName(stdout: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (parsed === null || typeof parsed !== 'object') return null
    const self = (parsed as { Self?: unknown }).Self
    if (self === null || typeof self !== 'object') return null
    const dnsName = (self as { DNSName?: unknown }).DNSName
    if (typeof dnsName !== 'string') return null
    const trimmed = stripTrailingDot(dnsName)
    return trimmed.length > 0 ? trimmed : null
  } catch {
    return null
  }
}

/** True when docker says the container is already gone (nothing to clean up). */
function isMissingContainer(stderr: string): boolean {
  return /no such (?:container|object)/i.test(stderr)
}

/** True when docker says the volume is already gone (purge still succeeded). */
function isMissingVolume(stderr: string): boolean {
  return /no such volume/i.test(stderr)
}

/** Validate an optional configured port, or throw a 503 (misconfiguration). */
function optionalPort(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new OpenTerminalProvisioningError(503, `invalid Open Terminal provisioner ${label} configuration`)
  }
  return value
}

/** Validate a port base, falling back to the default when unusable. */
function normalisePortBase(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isInteger(value) || value < 1 || value > 65_535) return fallback
  return value
}

/** Tailscale CLI: explicit option, macOS app bundle, then PATH. */
function resolveTailscaleBin(options: OpenTerminalProvisionerOptions): string {
  const explicit = options.tailscaleBin?.trim()
  if (explicit) return explicit
  const candidates = options.tailscaleCandidates ?? [MACOS_TAILSCALE_CLI]
  for (const candidate of candidates) {
    if (!candidate) continue
    if (existsSync(candidate)) return candidate
  }
  return 'tailscale'
}

/** Named volume helper (kept as a function so tests can import the name rule). */
function volumeName(containerName: string): string {
  return openTerminalVolumeName(containerName)
}
