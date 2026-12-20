/**
 * OpenChamber provisioner: one isolated OpenChamber container per workspace.
 *
 * This module owns the *infrastructure* side of a provisioned workspace — the
 * `docker` container and the `tailscale serve` HTTPS proxy in front of it — and
 * nothing else. The route layer (routes/provision.ts) owns the database row and
 * the audit events; the UI password is handed back to the caller and is never
 * written to the database, the audit log or any log line here.
 *
 * Everything that touches the host goes through an injectable
 * {@link CommandRunner} (`command, args -> { code, stdout, stderr }`). The
 * default runner is `child_process.execFile`; tests pass a fake runner and
 * inspect the exact argv, so no real docker/tailscale is needed.
 *
 * Provisioning sequence:
 *   1. choose a free loopback HTTP port (3100+) by asking `docker ps` which
 *      `127.0.0.1:<port>->` mappings exist;
 *   2. choose a free Tailscale HTTPS port (8544+) from `tailscale serve status`;
 *   3. generate a >=32-byte UI password and `docker run -d` the image (the
 *      provisioner's configured image, or the one passed on the provision call
 *      by the provisioning route) with per-workspace config/data/ssh/workspaces
 *      volumes;
 *   4. `tailscale serve --bg --https=<https> <http>` publishes it on the tailnet.
 *
 * Any failure after `docker run` cleans up (serve rule off + `docker rm -f`)
 * and surfaces a 502 (docker) / 503 (tailscale) error with no secrets in the
 * message. `deprovision()` removes the container and serve rule, optionally
 * purging the data volumes (`{ purge: true }`).
 *
 * `recreate()` is the in-place upgrade used by `POST /api/admin/system/update`:
 * it snapshots the existing container, removes and re-runs it with the same
 * name, port mapping, environment and volumes but a new image, then waits for
 * loopback HTTP readiness. A failed run or readiness probe restores the old
 * image and waits for it too, leaving the serve rule and data volumes untouched.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { promisify } from 'node:util'
import { HttpError } from './tenancy.js'

/** Outcome of one host command. Never throws for a non-zero exit. */
export interface CommandOutcome {
  /** Process exit code (0 = success); 127 when the executable is missing. */
  code: number
  stdout: string
  stderr: string
}

/** Injectable host command runner (real `execFile`, or a fake in tests). */
export type CommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<CommandOutcome>

/**
 * One bounded loopback HTTP readiness attempt. The timeout is the remaining
 * readiness budget; implementations must not wait longer than it. Return the
 * HTTP status, or null when no response was available. Any status below 500
 * (including 401) is ready; network errors and 5xx are not.
 */
export type OpenChamberReadinessProbe = (
  url: string,
  timeoutMs: number,
) => Promise<number | null>

/** Injectable delay between readiness attempts. */
export type OpenChamberSleep = (timeoutMs: number) => Promise<void>

/** Image every provisioned workspace container runs. */
export const OPENCHAMBER_IMAGE = 'ghcr.io/openchamber/openchamber:latest'

/**
 * Environment fallback for the provisioned image, used by the provisioning
 * route after the stored Settings → Instance `openchamberImage` (see
 * settings.ts `resolveOpenChamberImageSettings`). Unset means
 * {@link OPENCHAMBER_IMAGE}.
 */
export const OPENCHAMBER_IMAGE_ENV = 'OPENCHAMBER_IMAGE'

/** Default timeout for a host command (`docker run`/`pull`, `tailscale`). */
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

/** Total readiness budget after each new/rollback `docker run`. */
export const OPENCHAMBER_READINESS_TIMEOUT_MS = 60_000

/** Delay between readiness attempts while budget remains. */
export const OPENCHAMBER_READINESS_POLL_INTERVAL_MS = 500

/** Port the OpenChamber image listens on inside the container. */
export const OPENCHAMBER_CONTAINER_PORT = 3000

/** Lowest loopback HTTP port the provisioner hands out (`3100+`). */
export const OPENCHAMBER_HTTP_PORT_BASE = 3100

/** Lowest Tailscale HTTPS port the provisioner hands out (`8544+`). */
export const OPENCHAMBER_HTTPS_PORT_BASE = 8544

/** Entropy for the generated UI password: >=32 bytes (the app asks for 32+). */
export const OPENCHAMBER_PASSWORD_BYTES = 32

/** Tailscale macOS-app CLI, used when it exists before falling back to PATH. */
export const MACOS_TAILSCALE_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

/**
 * Environment override for the tailnet DNS name used in the public URL
 * (`https://<dns>:<https>/`). Normally resolved from `tailscale status --json`.
 */
export const TAILNET_DNS_ENV = 'TAILSCALE_DNS_NAME'

/**
 * Per-workspace volume mounts inside the OpenChamber image. Each container gets
 * its own four named volumes so config, sessions, SSH keys and workspaces stay
 * isolated per person/workspace.
 */
export const OPENCHAMBER_VOLUME_MOUNTS: readonly { suffix: string; target: string }[] = [
  { suffix: 'config', target: '/home/openchamber/.config' },
  { suffix: 'data', target: '/home/openchamber/.local' },
  { suffix: 'ssh', target: '/home/openchamber/.ssh' },
  { suffix: 'workspaces', target: '/home/openchamber/workspaces' },
]

/**
 * Build an `execFile`-backed runner with the given timeout (default 120 s),
 * mapped onto {@link CommandOutcome}. A command that exits non-zero, is
 * missing (`ENOENT` -> 127) or times out resolves with a non-zero code instead
 * of throwing, so callers always see a {@link CommandOutcome}.
 */
export function createCommandRunner(
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
): CommandRunner {
  const run = promisify(execFile)
  return async (command, args) => {
    try {
      const { stdout, stderr } = await run(command, [...args], {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      })
      return { code: 0, stdout, stderr }
    } catch (err) {
      const failure = err as {
        code?: unknown
        stdout?: unknown
        stderr?: unknown
        message?: unknown
      }
      let code = 1
      if (typeof failure.code === 'number') code = failure.code
      else if (failure.code === 'ENOENT') code = 127
      const stdout = typeof failure.stdout === 'string' ? failure.stdout : ''
      const stderr =
        typeof failure.stderr === 'string'
          ? failure.stderr
          : typeof failure.message === 'string'
            ? failure.message
            : ''
      return { code, stdout, stderr }
    }
  }
}

/** Default runner: `execFile` with a 120 s timeout, mapped onto {@link CommandOutcome}. */
export const defaultCommandRunner: CommandRunner = createCommandRunner()

/**
 * Infrastructure failure while provisioning/managing an OpenChamber container.
 * Rendered by the route layer as `{ error }` with a 502 (docker/cleanup) or 503
 * (tailscale) status. The message never contains the generated password.
 */
export class ProvisioningError extends HttpError {
  constructor(statusCode: 502 | 503, message: string) {
    super(statusCode, message)
    this.name = 'ProvisioningError'
  }
}

/** Everything the provisioner needs to stand up one instance. */
export interface ProvisionInput {
  /** Org id (used as the container-name short part when no slug is known). */
  orgId: string
  /** Org slug, preferred over the org id for the container name. */
  orgSlug?: string | null
  /** Workspace row id; the provisioner derives the container name from it. */
  workspaceId: string
  /**
   * Container image for this instance, overriding the provisioner's configured
   * image for one call. The provisioning route passes the effective
   * Settings → Instance `openchamberImage` (stored setting, then
   * `OPENCHAMBER_IMAGE`, then {@link OPENCHAMBER_IMAGE}), so a saved image
   * applies to the next provision without recreating the provisioner. Omitted,
   * empty or whitespace-only means "use the configured image".
   */
  image?: string | null
}

/** What a successful provisioning run produced. The password is not stored. */
export interface ProvisionResult {
  containerName: string
  httpPort: number
  httpsPort: number
  tailnetDns: string
  /** Public URL inserted into `workspaces.url`: `https://<dns>:<https>/`. */
  url: string
  /** Generated UI password — returned to the caller exactly once. */
  password: string
}

/** A provisioned workspace's infrastructure handle (see `workspaces` columns). */
export interface ProvisionedInstance {
  containerName: string
  httpPort: number | null
  httpsPort: number | null
}

/** Existing container configuration captured before any recreate change. */
interface RecreateContainerConfig {
  image: string
  env: string[]
  /** Complete `docker run -v` values, including any mount options. */
  volumes: string[]
}

/**
 * Lifecycle status reported for a provisioned workspace.
 *
 * `running`/`stopped` come from `docker inspect`; `error` means the recorded
 * container is gone (drift); `unknown` means the status could not be determined
 * (docker unavailable, inspection failed) or the row is an external link.
 */
export type ContainerStatus = 'running' | 'stopped' | 'error' | 'unknown'

/**
 * Map `docker inspect --format '{{.State.Status}}'` output onto
 * {@link ContainerStatus}. An unrecognised state is `unknown`, never a guess.
 */
export function containerStatusFromState(state: string): ContainerStatus {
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


/** Options for {@link OpenChamberProvisioner}; every one is injectable. */
export interface ProvisionerOptions {
  /** Host command runner (default: execFile). Tests pass a fake. */
  runner?: CommandRunner
  /** Docker executable (default: `docker`). */
  dockerBin?: string
  /** Tailscale executable (default: macOS app CLI when present, else PATH). */
  tailscaleBin?: string
  /** Container image (default: {@link OPENCHAMBER_IMAGE}). */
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
  /** Password generator override (tests); default: 32 random bytes, base64url. */
  generatePassword?: () => string
  /** Loopback HTTP readiness attempt (default: bounded `fetch`). */
  readinessProbe?: OpenChamberReadinessProbe
  /** Delay between readiness attempts (default: `setTimeout`). */
  sleep?: OpenChamberSleep
  /** Monotonic clock override, paired with `sleep` in deterministic tests. */
  now?: () => number
  /** Total readiness budget for a new or rolled-back container. */
  readinessTimeoutMs?: number
  /** Delay between readiness attempts. */
  readinessPollIntervalMs?: number
  /** Extra Tailscale CLI candidates checked before PATH, in order. */
  tailscaleCandidates?: readonly string[]
}

/**
 * Provision and manage one isolated OpenChamber container + Tailscale serve
 * rule. One instance is created per route plugin registration and reused for
 * every workspace; it holds no per-workspace state.
 */
export class OpenChamberProvisioner {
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
  private readonly generatePassword: () => string
  private readonly readinessProbe: OpenChamberReadinessProbe
  private readonly sleep: OpenChamberSleep
  private readonly now: () => number
  private readonly readinessTimeoutMs: number
  private readonly readinessPollIntervalMs: number

  constructor(options: ProvisionerOptions = {}) {
    this.runner = options.runner ?? defaultCommandRunner
    this.dockerBin = options.dockerBin?.trim() || 'docker'
    this.tailscaleBin = resolveTailscaleBin(options)
    this.image = options.image?.trim() || OPENCHAMBER_IMAGE
    this.httpPortBase = normalisePortBase(options.httpPortBase, OPENCHAMBER_HTTP_PORT_BASE)
    this.httpsPortBase = normalisePortBase(options.httpsPortBase, OPENCHAMBER_HTTPS_PORT_BASE)
    this.explicitHttpPort = optionalPort(options.httpPort, 'httpPort')
    this.explicitHttpsPort = optionalPort(options.httpsPort, 'httpsPort')
    this.configuredTailnetDns = options.tailnetDns?.trim() || undefined
    this.configuredHostname = options.hostname?.trim() || undefined
    this.generatePassword = options.generatePassword ?? (() => generateOpenChamberPassword())
    this.readinessProbe = options.readinessProbe ?? defaultOpenChamberReadinessProbe
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? (() => performance.now())
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? OPENCHAMBER_READINESS_TIMEOUT_MS
    this.readinessPollIntervalMs =
      options.readinessPollIntervalMs ?? OPENCHAMBER_READINESS_POLL_INTERVAL_MS
    if (!Number.isFinite(this.readinessTimeoutMs) || this.readinessTimeoutMs < 0) {
      throw new ProvisioningError(503, 'invalid OpenChamber readiness timeout configuration')
    }
    if (!Number.isFinite(this.readinessPollIntervalMs) || this.readinessPollIntervalMs <= 0) {
      throw new ProvisioningError(503, 'invalid OpenChamber readiness poll interval configuration')
    }
  }

  /**
   * Stand up a brand-new OpenChamber container and publish it over Tailscale.
   *
   * On failure the container/serve rule created by this call are removed before
   * throwing, so a failed provision never leaves orphans and the route inserts
   * no workspace row.
   */
  async provision(input: ProvisionInput): Promise<ProvisionResult> {
    const containerName = provisionContainerName(input.orgSlug ?? input.orgId, input.workspaceId)
    const password = this.generatePassword()
    const httpPort = await this.pickHttpPort()
    const httpsPort = await this.pickHttpsPort()
    const tailnetDns = await this.resolveTailnetDns()

    const image = optionalImage(input.image) ?? this.image
    const dockerArgs = this.dockerRunArgs(containerName, httpPort, password, image)
    const dockerRun = await this.runner(this.dockerBin, dockerArgs)
    if (dockerRun.code !== 0) {
      // A failed `docker run` can still leave a created-but-not-started
      // container behind; remove it before reporting the failure.
      await this.removeContainer(containerName)
      console.error(`[provision] docker run failed with exit code ${dockerRun.code}`)
      throw new ProvisioningError(
        502,
        `could not start the OpenChamber container (docker exit ${dockerRun.code})`,
      )
    }

    const serve = await this.serveOn(httpsPort, httpPort)
    if (serve.code !== 0) {
      // Undo both halves of the partial provision, then fail with a 503.
      await this.serveOff(httpsPort)
      await this.removeContainer(containerName)
      console.error(`[provision] tailscale serve failed with exit code ${serve.code}`)
      throw new ProvisioningError(
        503,
        serve.code === 127
          ? 'the tailscale CLI is not available; cannot publish the OpenChamber instance'
          : `could not publish the OpenChamber instance over Tailscale (tailscale exit ${serve.code})`,
      )
    }

    return {
      containerName,
      httpPort,
      httpsPort,
      tailnetDns,
      url: `https://${tailnetDns}:${httpsPort}/`,
      password,
    }
  }

  /** Remove the container + serve rule after a failed database insert. */
  async rollback(result: Pick<ProvisionResult, 'containerName' | 'httpsPort'>): Promise<void> {
    await this.serveOff(result.httpsPort)
    await this.removeContainer(result.containerName)
  }

  /**
   * Start a provisioned workspace: `docker start`, then re-assert the Tailscale
   * serve rule (idempotent, so a stopped/restarted container keeps its URL).
   */
  async start(instance: ProvisionedInstance): Promise<void> {
    await this.runDocker(['start', instance.containerName], 'start')
    await this.ensureServe(instance)
  }

  /** Stop a provisioned workspace container (its URL/row stay in place). */
  async stop(instance: ProvisionedInstance): Promise<void> {
    await this.runDocker(['stop', instance.containerName], 'stop')
  }

  /** Restart a provisioned workspace container and re-assert its serve rule. */
  async restart(instance: ProvisionedInstance): Promise<void> {
    await this.runDocker(['restart', instance.containerName], 'restart')
    await this.ensureServe(instance)
  }

  /**
   * Recreate a provisioned workspace's container on a (possibly new) image.
   *
   * Inspect the old image/environment/volume configuration before changing
   * anything, then `docker rm -f` and `docker run -d` with the same name,
   * loopback port, environment and mounts. The UI password comes from the
   * sealed workspace credential rather than trusting the inspected value. The
   * Tailscale serve rule and every volume are deliberately left untouched.
   *
   * A successful `docker run` is not enough: the loopback URL must return an
   * HTTP response below 500 within the configured budget. If either the new run
   * or readiness fails, make a best-effort return to the inspected old image
   * with identical configuration and require it to become ready too. The row
   * still fails (the requested update did not happen), but a successful rollback
   * leaves the old service usable. A failed rollback is called out explicitly.
   * Passwords, inspected environment and raw docker output never enter errors.
   */
  async recreate(
    instance: ProvisionedInstance,
    password: string,
    image: string = this.image,
  ): Promise<void> {
    const httpPort = instance.httpPort
    if (
      typeof httpPort !== 'number' ||
      !Number.isInteger(httpPort) ||
      httpPort < 1 ||
      httpPort > 65_535
    ) {
      throw new ProvisioningError(
        502,
        'the workspace has no recorded loopback HTTP port, so its container cannot be recreated without changing the published port',
      )
    }
    const imageRef = optionalImage(image) ?? this.image
    const previous = await this.inspectRecreateConfig(instance.containerName)

    const removal = await this.runner(this.dockerBin, ['rm', '-f', instance.containerName])
    if (removal.code !== 0 && !isMissingContainer(removal.stderr)) {
      console.error(`[provision] docker rm -f failed with exit code ${removal.code}`)
      throw new ProvisioningError(
        502,
        `could not remove the existing OpenChamber container (docker exit ${removal.code})`,
      )
    }

    const dockerRun = await this.runner(
      this.dockerBin,
      this.recreateRunArgs(instance.containerName, httpPort, password, imageRef, previous),
    )
    if (dockerRun.code !== 0) {
      console.error(`[provision] docker run failed with exit code ${dockerRun.code}`)
      return this.rollbackRecreate(
        instance.containerName,
        httpPort,
        password,
        previous,
        `could not recreate the OpenChamber container (docker exit ${dockerRun.code})`,
      )
    }

    if (await this.waitForReadiness(httpPort)) return

    console.error('[provision] recreated OpenChamber container did not become ready')
    return this.rollbackRecreate(
      instance.containerName,
      httpPort,
      password,
      previous,
      `the recreated OpenChamber container did not become ready within ${this.readinessTimeoutMs} ms`,
    )
  }

  /** Capture all rollback-relevant configuration before the old container is removed. */
  private async inspectRecreateConfig(
    containerName: string,
  ): Promise<RecreateContainerConfig | null> {
    const inspection = await this.runner(this.dockerBin, ['inspect', containerName])
    if (inspection.code !== 0) {
      // Preserve the existing drift behavior: a genuinely absent old container
      // can be recreated, but there is no old image to which we can roll back.
      if (isMissingContainer(inspection.stderr)) return null
      console.error(`[provision] docker inspect failed with exit code ${inspection.code}`)
      throw new ProvisioningError(
        502,
        `could not inspect the existing OpenChamber container before recreate (docker exit ${inspection.code})`,
      )
    }
    const config = parseRecreateContainerConfig(inspection.stdout)
    if (config) return config
    throw new ProvisioningError(
      502,
      'could not read the existing OpenChamber container configuration before recreate',
    )
  }

  /** Build a recreate/rollback run from the inspected config, changing only the image. */
  private recreateRunArgs(
    containerName: string,
    httpPort: number,
    password: string,
    image: string,
    previous: RecreateContainerConfig | null,
  ): string[] {
    const args = [
      'run',
      '-d',
      '--name',
      containerName,
      '-p',
      `127.0.0.1:${httpPort}:${OPENCHAMBER_CONTAINER_PORT}`,
    ]
    const env = previous
      ? replaceUiPassword(previous.env, password)
      : [`OPENCHAMBER_UI_PASSWORD=${password}`]
    for (const entry of env) args.push('-e', entry)
    const volumes =
      previous?.volumes ??
      OPENCHAMBER_VOLUME_MOUNTS.map(
        (volume) => `${volumeName(containerName, volume.suffix)}:${volume.target}`,
      )
    for (const volume of volumes) args.push('-v', volume)
    args.push(image)
    return args
  }

  /**
   * Best-effort restoration after a failed update. This always throws a safe
   * per-row error; its text distinguishes a ready rollback from a failed one.
   */
  private async rollbackRecreate(
    containerName: string,
    httpPort: number,
    password: string,
    previous: RecreateContainerConfig | null,
    updateError: string,
  ): Promise<never> {
    // Remove the failed/half-created new container, never any named volume.
    await this.removeContainer(containerName)
    if (previous === null) {
      throw new ProvisioningError(
        502,
        `${updateError}; rollback was unavailable because the previous container was absent`,
      )
    }

    const rollbackRun = await this.runner(
      this.dockerBin,
      this.recreateRunArgs(containerName, httpPort, password, previous.image, previous),
    )
    if (rollbackRun.code !== 0) {
      await this.removeContainer(containerName)
      console.error(`[provision] rollback docker run failed with exit code ${rollbackRun.code}`)
      throw new ProvisioningError(
        502,
        `${updateError}; rollback to the previous image failed (docker exit ${rollbackRun.code})`,
      )
    }
    if (!(await this.waitForReadiness(httpPort))) {
      console.error('[provision] rolled-back OpenChamber container did not become ready')
      throw new ProvisioningError(
        502,
        `${updateError}; rollback to the previous image failed because it did not become ready within ${this.readinessTimeoutMs} ms`,
      )
    }
    throw new ProvisioningError(
      502,
      `${updateError}; rolled back to the previous image and restored readiness`,
    )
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

      // Account for time spent in the probe as well as deterministic injected
      // sleeps. Decrementing the requested sleep even when a fake returns early
      // keeps timeout tests finite without real timers.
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

  /**
   * Remove a provisioned workspace's infrastructure: `docker rm -f`, its
   * Tailscale serve rule off, and — only when `purge` is true — the four data
   * volumes. Volumes are kept by default so a deprovision can be undone by
   * re-provisioning onto the same named volumes.
   */
  async deprovision(instance: ProvisionedInstance & { purge?: boolean }): Promise<void> {
    const removal = await this.runner(this.dockerBin, ['rm', '-f', instance.containerName])
    if (removal.code !== 0 && !isMissingContainer(removal.stderr)) {
      console.error(`[provision] docker rm -f failed with exit code ${removal.code}`)
      throw new ProvisioningError(
        502,
        `could not remove the OpenChamber container (docker exit ${removal.code})`,
      )
    }
    if (instance.httpsPort !== null) await this.serveOff(instance.httpsPort)
    if (instance.purge) {
      const removed = await this.purgeVolumes(instance.containerName)
      if (!removed) {
        throw new ProvisioningError(
          502,
          'the container was removed but not all workspace data volumes could be deleted',
        )
      }
    }
  }

  /**
   * `docker run -d` argv for one workspace (exposed for tests/diagnostics).
   * `image` defaults to the configured image; the route passes the effective
   * Settings → Instance value for that one provision.
   */
  dockerRunArgs(
    containerName: string,
    httpPort: number,
    password: string,
    image: string = this.image,
  ): string[] {
    const args = [
      'run',
      '-d',
      '--name',
      containerName,
      '-p',
      `127.0.0.1:${httpPort}:${OPENCHAMBER_CONTAINER_PORT}`,
      '-e',
      `OPENCHAMBER_UI_PASSWORD=${password}`,
    ]
    for (const volume of OPENCHAMBER_VOLUME_MOUNTS) {
      args.push('-v', `${volumeName(containerName, volume.suffix)}:${volume.target}`)
    }
    args.push(image)
    return args
  }

  /**
   * Current lifecycle status of a provisioned container via `docker inspect`.
   *
   * Never throws: an unreachable docker daemon or any unexpected inspection
   * failure is `unknown`; a container name that no longer exists is `error`.
   */
  async inspectStatus(containerName: string): Promise<ContainerStatus> {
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
    const fromEnv = process.env[TAILNET_DNS_ENV]?.trim()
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
  private serveOn(httpsPort: number, httpPort: number): Promise<CommandOutcome> {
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

  /** Re-assert the serve rule for an existing workspace (start/restart). */
  private async ensureServe(instance: ProvisionedInstance): Promise<void> {
    if (instance.httpPort === null || instance.httpsPort === null) return
    const serve = await this.serveOn(instance.httpsPort, instance.httpPort)
    if (serve.code !== 0) {
      console.error(`[provision] tailscale serve failed with exit code ${serve.code}`)
      throw new ProvisioningError(
        503,
        serve.code === 127
          ? 'the tailscale CLI is not available; cannot publish the OpenChamber instance'
          : `could not publish the OpenChamber instance over Tailscale (tailscale exit ${serve.code})`,
      )
    }
  }

  /** Run a docker lifecycle command, mapping a non-zero exit onto a 502. */
  private async runDocker(args: string[], action: string): Promise<void> {
    const result = await this.runner(this.dockerBin, args)
    if (result.code === 0) return
    console.error(`[provision] docker ${action} failed with exit code ${result.code}`)
    throw new ProvisioningError(
      502,
      `could not ${action} the OpenChamber container (docker exit ${result.code})`,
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

  /** Delete the four per-workspace volumes; true when all are gone/absent. */
  private async purgeVolumes(containerName: string): Promise<boolean> {
    let allRemoved = true
    for (const volume of OPENCHAMBER_VOLUME_MOUNTS) {
      const name = volumeName(containerName, volume.suffix)
      const result = await this.runner(this.dockerBin, ['volume', 'rm', name])
      if (result.code !== 0 && !isMissingVolume(result.stderr)) allRemoved = false
    }
    return allRemoved
  }
}

/**
 * Derive the docker container name for a workspace:
 * `overseeker-oc-<org short>-<workspace short id>`.
 *
 * `orgKey` is the org slug when known (readable) or its id; both parts are
 * lower-cased and reduced to docker-safe `[a-z0-9-]`, so the result is a valid
 * container name (and the prefix makes every Overseeker container easy to
 * spot in `docker ps`).
 */
export function provisionContainerName(orgKey: string, workspaceId: string): string {
  const orgPart = shortNamePart(orgKey, 12) || 'org'
  const idPart = shortNamePart(workspaceId, 8) || 'ws'
  return `overseeker-oc-${orgPart}-${idPart}`
}

/** Named volume attached to one provisioned container. */
export function volumeName(containerName: string, suffix: string): string {
  return `${containerName}-${suffix}`
}

/** Generate the OpenChamber UI password: 32 random bytes, base64url-encoded. */
export function generateOpenChamberPassword(bytes: number = OPENCHAMBER_PASSWORD_BYTES): string {
  const size = Math.max(OPENCHAMBER_PASSWORD_BYTES, Math.floor(bytes))
  return randomBytes(size).toString('base64url')
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** Default readiness attempt: any HTTP response below 500 means the UI is up. */
export async function defaultOpenChamberReadinessProbe(
  url: string,
  timeoutMs: number,
): Promise<number | null> {
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
    })
    // Response headers are sufficient. Cancel an unused body so keep-alive
    // sockets do not retain response data while the next poll is scheduled.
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

/** Parse the subset of `docker inspect` needed for an exact safe rollback. */
function parseRecreateContainerConfig(stdout: string): RecreateContainerConfig | null {
  try {
    const parsed: unknown = JSON.parse(stdout)
    const value = Array.isArray(parsed) ? parsed[0] : parsed
    const container = recordValue(value)
    const config = recordValue(container?.Config)
    // Prefer the immutable image id: Config.Image can be a mutable tag such as
    // `latest` that the just-completed pull has already moved to the new build.
    const image =
      typeof container?.Image === 'string' && container.Image.trim().length > 0
        ? container.Image
        : config?.Image
    if (!container || !config || typeof image !== 'string' || image.trim().length === 0) {
      return null
    }
    if (config.Env !== undefined && config.Env !== null && !isStringArray(config.Env)) {
      return null
    }

    const hostConfig = recordValue(container.HostConfig)
    let volumes: string[] = []
    if (hostConfig?.Binds !== undefined && hostConfig.Binds !== null) {
      if (!isStringArray(hostConfig.Binds)) return null
      volumes = [...hostConfig.Binds]
    } else if (container.Mounts !== undefined && container.Mounts !== null) {
      if (!Array.isArray(container.Mounts)) return null
      for (const value of container.Mounts) {
        const mount = recordValue(value)
        const destination = mount?.Destination
        const source =
          typeof mount?.Name === 'string' && mount.Name.length > 0
            ? mount.Name
            : mount?.Source
        if (
          !mount ||
          typeof destination !== 'string' ||
          destination.length === 0 ||
          typeof source !== 'string' ||
          source.length === 0
        ) {
          return null
        }
        volumes.push(`${source}:${destination}${mount.RW === false ? ':ro' : ''}`)
      }
    }

    return {
      image: image.trim(),
      env: isStringArray(config.Env) ? [...config.Env] : [],
      volumes,
    }
  } catch {
    return null
  }
}

/** Replace the sealed UI credential without duplicating or reordering other env. */
function replaceUiPassword(env: readonly string[], password: string): string[] {
  const replacement = `OPENCHAMBER_UI_PASSWORD=${password}`
  let found = false
  const result: string[] = []
  for (const entry of env) {
    if (entry.startsWith('OPENCHAMBER_UI_PASSWORD=')) {
      if (!found) result.push(replacement)
      found = true
    } else {
      result.push(entry)
    }
  }
  if (!found) result.push(replacement)
  return result
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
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
    throw new ProvisioningError(503, `no free ${label} port is available for the OpenChamber instance`)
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
    throw new ProvisioningError(503, `invalid provisioner ${label} configuration`)
  }
  return value
}

/** Validate a port base, falling back to the default when unusable. */
function normalisePortBase(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isInteger(value) || value < 1 || value > 65_535) return fallback
  return value
}

/** Tailscale CLI: explicit option, macOS app bundle, then PATH. */
function resolveTailscaleBin(options: ProvisionerOptions): string {
  const explicit = options.tailscaleBin?.trim()
  if (explicit) return explicit
  const candidates = options.tailscaleCandidates ?? [MACOS_TAILSCALE_CLI]
  for (const candidate of candidates) {
    if (!candidate) continue
    if (existsSync(candidate)) return candidate
  }
  return 'tailscale'
}
