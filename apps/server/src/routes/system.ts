/**
 * Instance-admin system status, on-demand image pull, managed-image update
 * and hub restart (`GET /api/admin/system`, `POST /api/admin/system/pull`,
 * `POST /api/admin/system/update`, `POST /api/admin/system/restart`).
 *
 * This is the read/probe counterpart of Settings → Instance: the same
 * instance-admin seat that edits `GET/PUT /api/admin/settings` can see what the
 * deployment is actually running on and pre-pull the OpenChamber image used by
 * one-click provisioning.
 *
 *   GET /api/admin/system
 *     → `{ version, nodeVersion, openChamberImage, openChamberImageSource,
 *       dockerAvailable, tailscaleAvailable, database, upgradeCheck }`
 *       (`upgradeCheck` is the last completed upgrade check, or `null`;
       `plainHttpWarning` is the D-9b plain-HTTP exposure warning for this
       deployment, or `null` when the hub is not exposed over plain HTTP).
 *   GET /api/admin/system/upgrade-check
 *     → the last completed upgrade check, or `{ checkedAt: null,
 *       components: [] }` when none has run yet.
 *   POST /api/admin/system/upgrade-check
 *     → runs a fresh upgrade check (see `src/upgrade-check.ts`) and returns
 *       it. Checks only: nothing is pulled, installed or restarted. Audited
 *       as `system.upgrade_check` (component names only).
 *       `version` is the app's package.json version (the repo root's release
 *       version, with the server package as fallback) and
 *       `openChamberImageSource` is
 *       `settings` (stored in the DB), `env` (`OPENCHAMBER_IMAGE`) or
 *       `default` (the built-in image). Host availability comes from short
 *       `docker version` / `tailscale version` probes; `database` is
 *       `postgres` when `DATABASE_URL` selects the `pg` driver and `pglite`
 *       for the embedded database. No secret is read or returned.
 *
 *   POST /api/admin/system/pull  `{ image?: string }`
 *     → `{ ok: true, image }` after a `docker pull` of the requested image, or
 *       of the effective Settings → Instance image when the body carries none.
 *       The image must look like a container image reference (`400` otherwise);
 *       a missing docker on the host is a `503`; a failed pull is a `502` and
 *       the docker exit code is reported, never its full output. The pull is
 *       audited as `system.image_pull` (image reference only, no secrets).
 *
 *   POST /api/admin/system/update  `{ image?: string, workspaceIds?: string[] }`
 *     → `{ ok, image, updated: [{ id, name, containerName, status }],
 *       failed: [{ id, name, error }] }` after pulling the image and recreating
 *       the selected Overseeker-provisioned OpenChamber containers on it. The
 *       image defaults to the effective Settings → Instance value; omitting
 *       `workspaceIds` (or passing an empty list) selects every managed
 *       OpenChamber row, otherwise only the listed row ids are considered.
 *       Selection only ever includes `kind = 'openchamber'` rows that carry a
 *       container name: external add-by-URL links and Open Terminal links are
 *       never touched. Each selected row is inspected, recreated sequentially
 *       with the same container name, loopback port mapping, environment and
 *       volumes, and polled on loopback until ready. Only the image changes and
 *       the Tailscale serve rule is left in place. A failed run/readiness check
 *       restores the inspected old image and waits for rollback readiness. A
 *       managed row whose sealed UI password cannot be decrypted (missing or
 *       rotated `INSTANCE_SECRET_KEY`, hand-edited ciphertext) is reported in
 *       `failed` instead of being recreated. `ok` is true only when nothing
 *       failed and the HTTP status stays `200` on partial failure.
 *
 *       The body is validated before any host command (`400` for a non-image or
 *       malformed `workspaceIds`), docker availability is a `503` and a failed
 *       pull is a `502` with nothing recreated. The update is audited as
 *       `system.update` with the image, the updated count and the failed
 *       workspace **names** only — never a password, ciphertext, id or docker
 *       output.
 *
 *   POST /api/admin/system/restart  `{}`
 *     → `{ ok: true }` after scheduling a graceful hub shutdown through the
 *       injected `onRestart` handler (`src/index.ts` wires it to the same
 *       shutdown path SIGINT/SIGTERM take). The response is sent first; the
 *       shutdown begins {@link SYSTEM_RESTART_DELAY_MS} later so the caller
 *       sees the acknowledgement, and the supervisor (launchd `KeepAlive`,
 *       Docker restart policy) relaunches the hub — this is how
 *       Settings → Instance applies a freshly deployed build without shell
 *       access. When no handler is wired (tests, embedded apps) the route
 *       answers `503` instead of pretending. Audited as `system.restart`.
 *
 * Pulling deliberately does **not** restart or recreate any existing
 * container: a workspace keeps running its current image until the instance
 * admin explicitly updates it with `POST /api/admin/system/update` (or it is
 * provisioned/restarted, which reuses the same container). All three routes are
 * instance-admin only: anonymous is `401` and any other signed-in account is
 * `403`.
 *
 * Host commands go through an injectable {@link CommandRunner} exactly like the
 * provisioner, so the test suite records the argv without a docker daemon. The
 * probes use a short timeout while `docker pull` uses {@link
 * SYSTEM_PULL_TIMEOUT_MS}.
 */
import { existsSync } from 'node:fs'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { resolveAppVersion } from '../app-version.js'
import { isPostgresUrl } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { enforceAdminReauthRateLimit, requireFreshReauthentication } from '../fresh-reauth.js'
import {
  decryptWorkspaceSecret,
  isOpenChamberImageReference,
  requireInstanceAdmin,
  resolveOpenChamberImageSettings,
  type OpenChamberImageSource,
} from '../settings.js'
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  MACOS_TAILSCALE_CLI,
  OpenChamberProvisioner,
  ProvisioningError,
  createCommandRunner,
  type CommandRunner,
} from '../openchamber-provisioner.js'
import { BadRequestError, HttpError, sendError } from '../tenancy.js'
import { assessPlainHttpExposure, resolveTrustProxy } from '../deployment.js'
import { resolveTlsConfig } from '../tls.js'
import {
  getLastUpgradeCheck,
  runUpgradeCheck,
  setLastUpgradeCheck,
  type UpgradeCheckOptions,
  type UpgradeCheckResult,
} from '../upgrade-check.js'

/** Path of the instance system-status endpoint. */
export const ADMIN_SYSTEM_PATH = '/api/admin/system'

/** Path of the instance image-pull endpoint. */
export const ADMIN_SYSTEM_PULL_PATH = '/api/admin/system/pull'

/**
 * Path of the upgrade-check endpoints: `GET` returns the last completed
 * check (or an empty result when none has run), `POST` runs a fresh check.
 */
export const ADMIN_SYSTEM_UPGRADE_CHECK_PATH = '/api/admin/system/upgrade-check'

export { resolveAppVersion } from '../app-version.js'

/**
 * Path of the instance image-update endpoint: pull the image and recreate the
 * selected managed OpenChamber workspaces on it.
 */
export const ADMIN_SYSTEM_UPDATE_PATH = '/api/admin/system/update'

/**
 * Path of the hub-restart endpoint: answer, then gracefully shut the hub
 * down so its supervisor relaunches it (Settings → Instance → Restart hub).
 */
export const ADMIN_SYSTEM_RESTART_PATH = '/api/admin/system/restart'

/** Delay between the restart response and the shutdown, so the reply flushes. */
export const SYSTEM_RESTART_DELAY_MS = 250

/** `docker pull` timeout (the same 120 s the provisioner's runner uses). */
export const SYSTEM_PULL_TIMEOUT_MS = DEFAULT_COMMAND_TIMEOUT_MS

/** Availability probes must answer fast: the status endpoint is a GET. */
export const SYSTEM_PROBE_TIMEOUT_MS = 5_000

/** `503` message when the host has no usable docker CLI/daemon. */
export const SYSTEM_DOCKER_UNAVAILABLE_MESSAGE = 'docker is not available on the server host'

/** `503` message when the hub runs as a containerised control plane (no Docker socket). */
export const SYSTEM_CONTAINER_DOCKER_MESSAGE =
  'this hub runs as a containerised control plane without a Docker socket; managed-container provisioning, image pulls, and updates require a native hub'

/** Plain notice shown in Settings → Instance for containerised hubs. */
export const CONTAINER_CONTROL_PLANE_NOTICE =
  'This hub is running in a container as a control plane only (no Docker socket is mounted). Managed-container provisioning, image pulls and updates, hub-local OpenCode chat, and hub-local git require a native hub or a connected device.'

/** Deployment runtime mode reported by `GET /api/admin/system`. */
export type SystemDeploymentMode = 'container' | 'native'

/** Detect whether this hub process is running inside a container. */
export function isContainerizedHub(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OVERSEEKER_DEPLOYMENT_MODE === 'container' || env.OVERSEEKER_CONTAINERIZED === '1') {
    return true
  }
  if (env.OVERSEEKER_DEPLOYMENT_MODE === 'native' || env.OVERSEEKER_CONTAINERIZED === '0') {
    return false
  }
  return (
    Boolean(env.KUBERNETES_SERVICE_HOST) ||
    existsSync('/.dockerenv') ||
    existsSync('/run/.containerenv') ||
    existsSync('/.containerenv')
  )
}

/** Database driver actually backing this deployment. */
export type SystemDatabase = 'postgres' | 'pglite'

/** Body of `GET /api/admin/system` (no secrets). */
export interface AdminSystemInfo {
  /** App version from `package.json` (repo root, server package fallback). */
  version: string
  /** Node.js runtime version, e.g. `v24.4.0` (`process.version`). */
  nodeVersion: string
  /** Effective image one-click OpenChamber provisioning would use. */
  openChamberImage: string
  /** Where that image came from (stored setting, env, built-in default). */
  openChamberImageSource: OpenChamberImageSource
  /** True when `docker version` succeeds (CLI present and daemon reachable). */
  dockerAvailable: boolean
  /** True when the Tailscale CLI (`tailscale version`) is usable. */
  tailscaleAvailable: boolean
  /** `postgres` for a `postgres://` DATABASE_URL, otherwise embedded `pglite`. */
  database: SystemDatabase
  /**
   * Last completed upgrade check (`null` when none has run yet — on demand
   * or on the `UPGRADE_CHECK_INTERVAL_MS` schedule). The runtime panel
   * renders this; a fresh check is `POST /api/admin/system/upgrade-check`.
   */
  upgradeCheck: UpgradeCheckResult | null
  /**
   * D-9b plain-HTTP warning (see `assessPlainHttpExposure` in
   * deployment.ts): a sentence naming the exposure when this hub serves
   * plain HTTP on a non-loopback, non-tailnet interface without built-in
   * TLS or a trusted TLS-terminating proxy, else `null`. The runtime panel
   * renders it as an alert so the operator sees it without reading logs.
   */
  plainHttpWarning: string | null
  /** Whether this hub runs in a container (`control plane only`) or natively. */
  deploymentMode: SystemDeploymentMode
  /** Plain explanation when running in a container, else `null`. */
  containerNotice: string | null
}

/** Body of a successful `POST /api/admin/system/pull`. */
export interface SystemImagePullResponse {
  ok: true
  /** The image reference that was pulled. */
  image: string
}

/** One managed workspace recreated on the new image and confirmed ready. */
export interface SystemUpdateUpdatedItem {
  /** `workspaces.id`. */
  id: string
  /** Workspace display name. */
  name: string
  /** Docker container that was recreated. */
  containerName: string
  /** Loopback OpenChamber returned an HTTP response below 500 after the run. */
  status: 'ready'
}

/** One managed workspace that could not be updated (never carries a secret). */
export interface SystemUpdateFailedItem {
  /** `workspaces.id`. */
  id: string
  /** Workspace display name. */
  name: string
  /** Short reason; a docker exit code, never raw output or a credential. */
  error: string
}

/** Body of `POST /api/admin/system/update` (no password/ciphertext ever). */
export interface SystemUpdateResponse {
  /** True only when the pull succeeded and no selected workspace failed. */
  ok: boolean
  /** The image that was pulled and used for every recreate. */
  image: string
  /** Managed workspaces recreated on the new image, in selection order. */
  updated: SystemUpdateUpdatedItem[]
  /** Managed workspaces that were selected but could not be updated. */
  failed: SystemUpdateFailedItem[]
}

/** Body of a successful `POST /api/admin/system/restart`. */
export interface SystemRestartResponse {
  ok: true
}

/** Options for {@link registerSystemRoutes}; every one is injectable. */
export interface SystemRouteOptions {
  /** Runner for the availability probes (tests pass a fake). */
  runner?: CommandRunner
  /** Runner for `docker pull` (default: {@link runner}, else a 120 s runner). */
  pullRunner?: CommandRunner
  /**
   * Provisioner used by `POST /api/admin/system/update` to inspect, recreate,
   * readiness-check and, when needed, roll back containers. Defaults to one
   * built on the pull runner, so production uses the regular 120 s runner and
   * tests can inject deterministic readiness/sleep behavior on the provisioner.
   */
  provisioner?: OpenChamberProvisioner
  /** Docker executable (default: `docker`). */
  dockerBin?: string
  /** Tailscale executable (default: macOS app CLI when present, else PATH). */
  tailscaleBin?: string
  /**
   * Upgrade-check options (`fetch` and `opencode --version` runner for
   * `POST /api/admin/system/upgrade-check`; see `src/upgrade-check.ts`).
   * Tests pass fakes so no network or CLI is needed.
   */
  upgradeCheck?: UpgradeCheckOptions
  /** App-version override (default: read from package.json). */
  version?: string
  /**
   * Hub-restart handler for `POST /api/admin/system/restart`. The production
   * entry point (`src/index.ts`) wires this to its graceful shutdown; the
   * supervisor relaunches the process. Unset (tests, embedded apps) → the
   * route answers `503`.
   */
  onRestart?: () => void
  /** Delay before {@link onRestart} runs (default {@link SYSTEM_RESTART_DELAY_MS}; tests use `0`). */
  restartDelayMs?: number
  /** Database-driver override (default: derived from `DATABASE_URL`). */
  database?: SystemDatabase
  /** Container-mode override (default: detected from env / `/.dockerenv`). */
  containerized?: boolean
  /** Environment for image resolution/database detection (default: process.env). */
  env?: NodeJS.ProcessEnv
}

/**
 * The D-9b warning for the deployment this process is running, resolved
 * from the same environment the entry point used: the bind `HOST`
 * (default loopback), built-in TLS (`resolveTlsConfig`) and the trusted
 * proxy flag (`resolveTrustProxy`). A resolver throwing means the entry
 * point would already have failed fast on that configuration, so the
 * helper treats it as "not enabled" rather than failing the status read.
 */
function plainHttpWarningForEnv(env: NodeJS.ProcessEnv): string | null {
  const host = (env.HOST ?? '').trim() || '127.0.0.1'
  let tlsEnabled = false
  try {
    tlsEnabled = resolveTlsConfig(env).enabled
  } catch {
    tlsEnabled = false
  }
  let trustProxy = false
  try {
    trustProxy = resolveTrustProxy(env, host)
  } catch {
    trustProxy = false
  }
  return assessPlainHttpExposure({ host, tlsEnabled, trustProxy }).warning
}

/**
 * Register the instance-admin system routes.
 *
 * The probe/pull runners default to real `execFile`-backed runners (short
 * timeout for probes, 120 s for pulls); tests pass fakes so no docker daemon or
 * tailscale is required.
 */
export function registerSystemRoutes(
  app: FastifyInstance,
  db: Db,
  options: SystemRouteOptions = {},
): void {
  const env = options.env ?? process.env
  const dockerBin = options.dockerBin?.trim() || 'docker'
  const tailscaleBin = options.tailscaleBin?.trim() || defaultTailscaleBin()
  const probeRunner = options.runner ?? createCommandRunner(SYSTEM_PROBE_TIMEOUT_MS)
  const pullRunner =
    options.pullRunner ?? options.runner ?? createCommandRunner(SYSTEM_PULL_TIMEOUT_MS)
  // The update route recreates containers with the same command runner the pull
  // uses, so a production deployment gets the regular 120 s docker runner and a
  // test that injects a fake runner also records the recreate argv.
  const updateProvisioner =
    options.provisioner ??
    new OpenChamberProvisioner({
      dockerBin,
      tailscaleBin,
      runner: pullRunner,
    })
  const version = options.version?.trim() || resolveAppVersion()
  const database = options.database ?? databaseKind(env)
  const containerized = options.containerized ?? isContainerizedHub(env)
  const dockerUnavailableMessage = containerized
    ? SYSTEM_CONTAINER_DOCKER_MESSAGE
    : SYSTEM_DOCKER_UNAVAILABLE_MESSAGE

  app.get(ADMIN_SYSTEM_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await requireInstanceAdmin(db, request)
      const image = await resolveOpenChamberImageSettings(db, env)
      const [dockerAvailable, tailscaleAvailable] = await Promise.all([
        commandSucceeds(probeRunner, dockerBin, ['version', '--format', '{{.Server.Version}}']),
        commandSucceeds(probeRunner, tailscaleBin, ['version']),
      ])
      const info: AdminSystemInfo = {
        version,
        nodeVersion: process.version,
        openChamberImage: image.image,
        openChamberImageSource: image.source,
        dockerAvailable,
        tailscaleAvailable,
        database,
        upgradeCheck: getLastUpgradeCheck(),
        plainHttpWarning: plainHttpWarningForEnv(env),
        deploymentMode: containerized ? 'container' : 'native',
        containerNotice: containerized ? CONTAINER_CONTROL_PLANE_NOTICE : null,
      }
      return reply.send(info)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(ADMIN_SYSTEM_PULL_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      const requested = readPullImage(request.body)
      const image =
        requested ?? (await resolveOpenChamberImageSettings(db, env)).image

      // A missing/unreachable docker is a 503, checked before attempting the
      // pull so the caller gets an actionable error instead of a raw exit code.
      if (!(await commandSucceeds(probeRunner, dockerBin, ['version', '--format', '{{.Server.Version}}']))) {
        throw new HttpError(503, dockerUnavailableMessage)
      }

      const result = await pullRunner(dockerBin, ['pull', image])
      if (result.code !== 0) {
        // Best-effort failure detail, never the raw output (it can carry
        // registry credentials embedded in a URL, for example).
        console.error(`[system] docker pull failed with exit code ${result.code}`)
        throw new HttpError(502, `could not pull the OpenChamber image (docker exit ${result.code})`)
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.systemImagePull,
        targetType: 'instance',
        metadata: { image },
        ip: clientIp(request),
      })

      return reply.send({ ok: true, image } satisfies SystemImagePullResponse)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get(ADMIN_SYSTEM_UPGRADE_CHECK_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await requireInstanceAdmin(db, request)
      return reply.send(getLastUpgradeCheck() ?? { checkedAt: null, components: [] })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(ADMIN_SYSTEM_UPGRADE_CHECK_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      // Checks only: no image is pulled, no container is touched, nothing
      // is installed. The result is stored in memory for the runtime panel
      // and audited with component names only (no versions are secrets, but
      // the audit row stays minimal on purpose).
      const result = await runUpgradeCheck(db, {
        ...options.upgradeCheck,
        // The Overseeker row compares the same version GET /api/admin/system
        // reports (an explicit override in upgradeCheck options wins).
        appVersion: options.upgradeCheck?.appVersion ?? version,
      })
      setLastUpgradeCheck(result)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.systemUpgradeCheck,
        targetType: 'instance',
        metadata: {
          components: result.components.map((component) => component.component),
          updatesAvailable: result.components
            .filter((component) => component.upToDate === false)
            .map((component) => component.component),
        },
        ip: clientIp(request),
      })

      return reply.send(result)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(ADMIN_SYSTEM_RESTART_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      if (!options.onRestart) {
        throw new HttpError(
          503,
          'hub restart is not available in this deployment (the server was not started by the production entry point)',
        )
      }
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.systemRestart,
        targetType: 'instance',
        metadata: {},
        ip: clientIp(request),
      })
      // Answer first: the shutdown starts after the delay so this response
      // reaches the browser (which then polls /api/health and reloads onto
      // the relaunched hub) instead of dying with the connection.
      const timer = setTimeout(
        () => options.onRestart?.(),
        options.restartDelayMs ?? SYSTEM_RESTART_DELAY_MS,
      )
      if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
        ;(timer as unknown as { unref: () => void }).unref()
      }
      return reply.send({ ok: true } satisfies SystemRestartResponse)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(ADMIN_SYSTEM_UPDATE_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      const body = asRecord(request.body)
      if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })
      // Validate the body before touching the host: a bad image reference or a
      // malformed id list must never reach docker.
      const requestedImage = readPullImage(body)
      const workspaceIds = readUpdateWorkspaceIds(body)
      const image =
        requestedImage ?? (await resolveOpenChamberImageSettings(db, env)).image

      // A missing/unreachable docker is a 503 before the pull (and long before
      // any container is removed).
      if (
        !(await commandSucceeds(probeRunner, dockerBin, [
          'version',
          '--format',
          '{{.Server.Version}}',
        ]))
      ) {
        throw new HttpError(503, dockerUnavailableMessage)
      }

      const pull = await pullRunner(dockerBin, ['pull', image])
      if (pull.code !== 0) {
        // Nothing is recreated when the pull fails: keep every workspace on its
        // current image. Only the exit code is reported, never raw output.
        console.error(`[system] docker pull failed with exit code ${pull.code}`)
        throw new HttpError(502, `could not pull the OpenChamber image (docker exit ${pull.code})`)
      }

      const rows = await selectManagedWorkspaces(db, workspaceIds)
      const updated: SystemUpdateUpdatedItem[] = []
      const failed: SystemUpdateFailedItem[] = []

      // Sequential on purpose: each recreate removes and re-runs one container,
      // and the host should not take a burst of concurrent docker operations.
      for (const row of rows) {
        const item = { id: row.id, name: row.name }
        // The UI password is decrypted in memory for this one `docker run` argv.
        // A missing/rotated INSTANCE_SECRET_KEY or a hand-edited ciphertext means
        // the row cannot be recreated safely (and could not be opened later), so
        // it is reported instead of recreated.
        const password = row.secret_ciphertext
          ? decryptWorkspaceSecret(row.secret_ciphertext, env)
          : null
        if (password === null) {
          failed.push({
            ...item,
            error:
              'no usable sealed credential for one-click sign-in; provision the workspace again',
          })
          continue
        }
        try {
          await updateProvisioner.recreate(
            {
              containerName: row.container_name,
              httpPort: row.http_port,
              httpsPort: null,
            },
            password,
            image,
          )
        } catch (err) {
          // Never forward an arbitrary error: it could contain host output. The
          // provisioner's messages carry at most a docker exit code.
          const message =
            err instanceof ProvisioningError
              ? err.message
              : 'could not recreate the OpenChamber container'
          console.error(`[system] could not recreate workspace ${row.id}`)
          failed.push({ ...item, error: message })
          continue
        }
        updated.push({
          ...item,
          containerName: row.container_name,
          status: 'ready',
        })
      }

      // Audit without secrets: the image, the number updated and the **names**
      // of the failed workspaces only.
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.systemUpdate,
        targetType: 'instance',
        metadata: {
          image,
          updated: updated.length,
          failed: failed.map((entry) => entry.name),
        },
        ip: clientIp(request),
      })

      return reply.send({
        ok: failed.length === 0,
        image,
        updated,
        failed,
      } satisfies SystemUpdateResponse)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */


/** True when `docker`/`tailscale` answers successfully (never throws). */
async function commandSucceeds(
  runner: CommandRunner,
  command: string,
  args: readonly string[],
): Promise<boolean> {
  try {
    const outcome = await runner(command, [...args])
    return outcome.code === 0
  } catch {
    return false
  }
}

/**
 * Optional `image` from a pull/update body. Omitted/empty means "the effective
 * Settings → Instance image"; a non-string or non-image value is a `400`.
 */
function readPullImage(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
  const value = (body as Record<string, unknown>).image
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new BadRequestError('image must be a container image reference')
  }
  const image = value.trim()
  if (image.length === 0) return null
  if (!isOpenChamberImageReference(image)) {
    throw new BadRequestError('image must be a container image reference')
  }
  return image
}

/**
 * Optional `workspaceIds` from the update body.
 *
 * `null` means "every managed OpenChamber workspace"; an explicit non-empty
 * list restricts the update to those ids (duplicates collapsed). An empty list
 * behaves like an omitted one. Anything that is not an array of non-empty
 * strings is a `400` before the host is touched.
 */
function readUpdateWorkspaceIds(body: Record<string, unknown>): string[] | null {
  const value = body.workspaceIds
  if (value === undefined || value === null) return null
  if (!Array.isArray(value)) {
    throw new BadRequestError('workspaceIds must be an array of workspace ids')
  }
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new BadRequestError('workspaceIds must be an array of workspace ids')
    }
    ids.push(entry.trim())
  }
  return ids.length > 0 ? Array.from(new Set(ids)) : null
}

/** The subset of a `workspaces` row the update route needs. */
interface ManagedWorkspaceRow {
  id: string
  name: string
  container_name: string
  http_port: number | null
  secret_ciphertext: string | null
}

/**
 * The Overseeker-managed OpenChamber rows an update applies to: rows of kind
 * `openchamber` that carry a container name (i.e. provisioned by Overseeker,
 * not an external add-by-URL link), optionally restricted to `workspaceIds`.
 *
 * External links, Open Terminal links and the rows' own secrets are never
 * selected; the `id` filter is applied in memory so a caller cannot smuggle a
 * foreign/unknown id into the query.
 */
async function selectManagedWorkspaces(
  db: Db,
  workspaceIds: readonly string[] | null,
): Promise<ManagedWorkspaceRow[]> {
  const rows = await db.all<ManagedWorkspaceRow>(
    `SELECT id, name, container_name, http_port, secret_ciphertext
       FROM workspaces
      WHERE kind = 'openchamber'
        AND container_name IS NOT NULL
      ORDER BY created_at ASC, id ASC`,
  )
  if (workspaceIds === null) return rows
  const wanted = new Set(workspaceIds)
  return rows.filter((row) => wanted.has(row.id))
}

/** A request body as a plain record, or an empty one for anything else. */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** `postgres` for a `postgres://` URL, else the embedded `pglite` driver. */
function databaseKind(env: NodeJS.ProcessEnv): SystemDatabase {
  const url = typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : ''
  return isPostgresUrl(url) ? 'postgres' : 'pglite'
}

/** Tailscale CLI: the macOS app bundle when present, otherwise PATH. */
function defaultTailscaleBin(): string {
  return existsSync(MACOS_TAILSCALE_CLI) ? MACOS_TAILSCALE_CLI : 'tailscale'
}
