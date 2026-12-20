/**
 * Workspace provisioning + lifecycle routes (OpenChamber containers and
 * Open Terminal device hosts).
 *
 * These routes turn Overseeker into the *provisioner* for per-user OpenChamber
 * instances and for sandboxed Open Terminal device hosts, extending the link
 * registry in routes/workspaces.ts:
 *
 *   POST /api/workspaces/provision          owners/admins: create a container,
 *                                           publish it over Tailscale and insert
 *                                           an `openchamber` workspace row. The
 *                                           generated UI password is returned in
 *                                           the response exactly once **and**
 *                                           stored sealed (AES-256-GCM under
 *                                           `INSTANCE_SECRET_KEY`) in
 *                                           `workspaces.secret_ciphertext` for
 *                                           the one-click sign-in route
 *                                           (`GET /api/workspaces/:id/open`).
 *                                           Without a valid key the route fails
 *                                           `503` before touching docker.
 *   POST /api/workspaces/provision-shared   owners/admins: the same
 *                                           provisioning, but always org-scoped
 *                                           and at most one per org — a second
 *                                           call is a `409` while the org
 *                                           already has a managed org-scoped
 *                                           OpenChamber row. Every org member
 *                                           sees and opens the shared
 *                                           workspace through the normal
 *                                           visibility rules and the one-click
 *                                           sign-in hand-off.
 *   POST /api/workspaces/provision-open-terminal
 *                                           owners/admins: create an Open
 *                                           Terminal container on the hub host
 *                                           (same Docker + Tailscale pattern),
 *                                           register it as an `open-terminal`
 *                                           **device** (baseUrl loopback, API
 *                                           key sealed in `devices.config_json`)
 *                                           and insert an `open-terminal`
 *                                           workspace row pointing at it. The
 *                                           generated API key is returned
 *                                           exactly once; without a valid
 *                                           `INSTANCE_SECRET_KEY` the route
 *                                           fails `503` before touching docker.
 *   POST /api/workspaces/:id/start          owners/admins or the row owner:
 *   POST /api/workspaces/:id/stop           docker start/stop/restart of a
 *   POST /api/workspaces/:id/restart        provisioned workspace, dispatched
 *                                           by kind (OpenChamber or Open
 *                                           Terminal provisioner). External
 *                                           (add-by-URL) links are a `400`.
 *   POST /api/workspaces/:id/deprovision    owners/admins: remove container +
 *                                           serve rule + row (data volumes
 *                                           only with `{ purge: true }`). For an
 *                                           Open Terminal row the linked device
 *                                           row is deleted too.
 *
 * The existing `GET/POST/PUT/DELETE /api/workspaces` routes are untouched:
 * external links keep working exactly as before, and only rows with
 * `container_name` (i.e. Overseeker-provisioned ones) have lifecycle actions.
 *
 * Every route is org-scoped off the session: an id from another org is a 404
 * and never confirms the row exists. All provisioning/lifecycle actions are
 * audited as `workspace.provision` / `workspace.start` / `workspace.stop` /
 * `workspace.restart` / `workspace.deprovision` with no secrets in metadata
 * (Open Terminal provisioning additionally audits `device.create`).
 *
 * The plaintext UI password / API key never reaches the database, the audit
 * log or any other response: the row holds only the AES-256-GCM ciphertext,
 * which the open route (OpenChamber) or the device adapter (Open Terminal)
 * decrypts in memory.
 *
 * Infrastructure work is delegated to ./openchamber-provisioner.ts and
 * ./open-terminal-provisioner.ts, whose command runners are injectable so
 * tests never touch real docker/tailscale.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Role, SessionUser } from '@overseeker/shared'
import type { Db } from '../db.js'
import { newId, nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  MAX_WORKSPACE_NAME_LENGTH,
  rowToWorkspace,
  type Workspace,
  type WorkspaceRow,
} from './workspaces.js'
import {
  OpenChamberProvisioner,
  type ContainerStatus,
  type ProvisionedInstance,
  type ProvisionerOptions,
} from '../openchamber-provisioner.js'
import {
  OpenTerminalProvisioner,
  type OpenTerminalProvisionedInstance,
  type OpenTerminalProvisionerOptions,
} from '../open-terminal-provisioner.js'
import {
  DEVICE_TOKEN_KEY_MISSING_MESSAGE,
  serializeOpenTerminalConfig,
} from '../device/open-terminal.js'
import {
  OPEN_TERMINAL_DEVICE_CAPABILITIES,
  rowToDevice,
  type DeviceRow,
} from './devices.js'
import {
  InstanceSecretKeyMissingError,
  WORKSPACE_SECRET_KEY_MISSING_MESSAGE,
  encryptInstanceSecret,
  resolveInstanceSecretKey,
  resolveOpenChamberImageSettings,
  resolveOpenTerminalImageSettings,
} from '../settings.js'

/** Who a provisioned workspace is shared with (`org`, the default, or `user`). */
export type ProvisionScope = 'org' | 'user'

/** Path of the shared-org-workspace provisioning endpoint. */
export const WORKSPACE_PROVISION_SHARED_PATH = '/api/workspaces/provision-shared'

/** Raw `workspaces` row: the registry columns already include the metadata. */
export type ProvisionedWorkspaceRow = WorkspaceRow

/**
 * Workspace as returned by the provisioning/lifecycle routes: the registry
 * shape (which already carries `containerName`/`httpPort`/`httpsPort`/
 * `provisioned`/`status`) — kept as a named alias for route callers/tests.
 */
export type ProvisionedWorkspace = Workspace

/** Lifecycle actions that map 1:1 onto docker subcommands. */
type LifecycleAction = 'start' | 'stop' | 'restart'

/** Columns selected into {@link ProvisionedWorkspaceRow}. */
const PROVISIONED_WORKSPACE_COLUMNS =
  'id, org_id, owner_user_id, name, kind, url, device_id, container_name, http_port, https_port, created_by, created_at'

/** Options for {@link registerProvisionRoutes}. */
export interface ProvisionRouteOptions extends ProvisionerOptions {
  /** Shared provisioner instance (the real app builds one for both route sets). */
  provisioner?: OpenChamberProvisioner
  /**
   * Shared Open Terminal provisioner instance. Tests pass one built on a fake
   * command runner; the real app builds one alongside the OpenChamber one.
   */
  openTerminalProvisioner?: OpenTerminalProvisioner
  /** Open Terminal provisioner options, used when no instance is passed. */
  openTerminal?: OpenTerminalProvisionerOptions
  /**
   * Environment read for `INSTANCE_SECRET_KEY` (default: `process.env`).
   * Tests inject an explicit map so a suite never depends on (or mutates) the
   * real process environment.
   */
  env?: NodeJS.ProcessEnv
}

/**
 * Register the provisioning and lifecycle routes on `app`.
 *
 * `options` is forwarded to {@link OpenChamberProvisioner}; tests pass a fake
 * `runner` (and explicit ports/tailnet DNS) so the suite never runs docker or
 * tailscale, and `app.ts` passes one shared `provisioner` so the list route can
 * report live container status.
 */
export function registerProvisionRoutes(
  app: FastifyInstance,
  db: Db,
  options: ProvisionRouteOptions = {},
): void {
  const provisioner = options.provisioner ?? new OpenChamberProvisioner(options)
  const openTerminalProvisioner =
    options.openTerminalProvisioner ?? new OpenTerminalProvisioner(options.openTerminal ?? {})
  const env = options.env ?? process.env

  app.post('/api/workspaces/provision', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isOrgAdmin(session.role)) {
        throw new ForbiddenError('workspaces can only be provisioned by owners and admins')
      }

      const body = asRecord(request.body)
      const name = parseWorkspaceName(body.name)
      const scope = parseProvisionScope(body.scope)
      const { workspace, password } = await provisionOpenChamberWorkspace(
        db,
        provisioner,
        env,
        session,
        { name, scope, ip: clientIp(request) },
      )
      // The plaintext password is part of the one-time response only: the row
      // holds just the sealed ciphertext used by the open route, and neither
      // the audit event nor any list response ever carries it.
      return reply.send({ workspace, password })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(WORKSPACE_PROVISION_SHARED_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isOrgAdmin(session.role)) {
        throw new ForbiddenError('workspaces can only be provisioned by owners and admins')
      }

      const body = asRecord(request.body)
      const name = parseWorkspaceName(body.name)

      // One shared workspace per org: an existing managed org-scoped
      // OpenChamber row (provisioned by Overseeker, not an external link)
      // means a second shared instance would split the org's shared sessions
      // instead of sharing them. Personal (`user`-scoped) provisions are
      // unaffected — the check only looks at org-shared managed rows.
      const existing = await db.get(
        `SELECT id FROM workspaces
          WHERE org_id = $1 AND kind = 'openchamber'
            AND container_name IS NOT NULL AND owner_user_id IS NULL
          LIMIT 1`,
        [session.org.id],
      )
      if (existing) {
        throw new ConflictError(
          'this org already has a shared OpenChamber workspace; open it from the Workspaces panel or deprovision it first',
        )
      }

      const { workspace, password } = await provisionOpenChamberWorkspace(
        db,
        provisioner,
        env,
        session,
        { name, scope: 'org', shared: true, ip: clientIp(request) },
      )
      return reply.send({ workspace, password })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/workspaces/provision-open-terminal', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isOrgAdmin(session.role)) {
        throw new ForbiddenError('workspaces can only be provisioned by owners and admins')
      }

      const body = asRecord(request.body)
      const name = parseWorkspaceName(body.name)
      const scope = parseProvisionScope(body.scope)

      // The generated API key has to be sealable into the device row before
      // anything is created on the host. A missing or invalid
      // INSTANCE_SECRET_KEY therefore fails as a 503 here — no docker, no
      // tailscale, no rows — instead of leaving a device host the hub cannot
      // authenticate to.
      const secretKey = resolveInstanceSecretKey(env)
      if (!secretKey) {
        throw new InstanceSecretKeyMissingError(DEVICE_TOKEN_KEY_MISSING_MESSAGE)
      }

      const workspaceId = newId()
      const deviceId = newId()
      // The image is resolved per request from Settings → Instance (stored
      // value, then `OPEN_TERMINAL_IMAGE`, then the built-in default) so a
      // saved image applies to the next provision without restarting the
      // server. Container first: a failed provision cleans itself up and
      // inserts no rows.
      const { image } = await resolveOpenTerminalImageSettings(db)
      const provisioned = await openTerminalProvisioner.provision({
        orgId: session.org.id,
        orgSlug: session.org.slug,
        workspaceId,
        image,
      })

      // Seal the generated API key into the device row. The hub reaches the
      // container over loopback with it; the workspace row carries no
      // credential at all. Encryption cannot realistically fail with a valid
      // key, but if it did the container is rolled back rather than left
      // without rows.
      let configJson: string
      try {
        configJson = serializeOpenTerminalConfig(
          { baseUrl: `http://127.0.0.1:${provisioned.httpPort}`, token: provisioned.token },
          env,
        )
      } catch (err) {
        await openTerminalProvisioner.rollback(provisioned)
        throw err
      }

      const deviceRow: DeviceRow = {
        id: deviceId,
        org_id: session.org.id,
        // The provisioned device belongs to the user who provisioned it.
        owner_user_id: session.user.id,
        disconnected_at: null,
        name,
        kind: 'open-terminal',
        status: 'unknown',
        capabilities_json: JSON.stringify(OPEN_TERMINAL_DEVICE_CAPABILITIES),
        config_json: configJson,
        created_at: nowIso(),
      }
      const row: ProvisionedWorkspaceRow = {
        id: workspaceId,
        org_id: session.org.id,
        owner_user_id: scope === 'user' ? session.user.id : null,
        name,
        kind: 'open-terminal',
        url: provisioned.url,
        device_id: deviceId,
        container_name: provisioned.containerName,
        http_port: provisioned.httpPort,
        https_port: provisioned.httpsPort,
        created_by: session.user.id,
        created_at: nowIso(),
      }

      try {
        await db.run(
          `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            deviceRow.id,
            deviceRow.org_id,
            deviceRow.owner_user_id,
            deviceRow.name,
            deviceRow.kind,
            deviceRow.status,
            deviceRow.capabilities_json,
            deviceRow.config_json,
            deviceRow.created_at,
          ],
        )
        await db.run(
          `INSERT INTO workspaces
             (id, org_id, owner_user_id, name, kind, url, device_id,
              container_name, http_port, https_port, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            row.id,
            row.org_id,
            row.owner_user_id,
            row.name,
            row.kind,
            row.url,
            row.device_id,
            row.container_name,
            row.http_port,
            row.https_port,
            row.created_by,
            row.created_at,
          ],
        )
      } catch (err) {
        // Never leave a container behind when its rows cannot be written.
        // A half-written device row is removed too (best-effort: the container
        // rollback is what must not be skipped).
        await db.run('DELETE FROM devices WHERE id = $1 AND org_id = $2', [
          deviceId,
          session.org.id,
        ]).catch(() => undefined)
        await openTerminalProvisioner.rollback(provisioned)
        throw err
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.deviceCreate,
        targetType: 'device',
        targetId: deviceRow.id,
        metadata: { name: deviceRow.name, kind: deviceRow.kind, provisioned: true },
        ip: clientIp(request),
      })
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.workspaceProvision,
        targetType: 'workspace',
        targetId: row.id,
        metadata: {
          name: row.name,
          kind: row.kind,
          scope,
          containerName: row.container_name,
          httpPort: row.http_port,
          httpsPort: row.https_port,
          deviceId: row.device_id,
        },
        ip: clientIp(request),
      })

      // The plaintext API key is part of the one-time response only: the
      // device row holds just the sealed ciphertext used by the device
      // adapter, and neither the audit event nor any list response ever
      // carries it.
      return reply.send({
        workspace: rowToProvisionedWorkspace(row, 'running'),
        device: rowToDevice(deviceRow),
        token: provisioned.token,
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  for (const action of ['start', 'stop', 'restart'] as const) {
    app.post<{ Params: { id: string } }>(
      `/api/workspaces/:id/${action}`,
      async (request, reply) => {
        try {
          const session = await requireSession(db, request)
          const row = await loadWorkspaceRow(db, session.org.id, readWorkspaceId(request))
          if (!canManageLifecycle(session.role, row, session.user.id)) {
            throw new ForbiddenError(
              'only owners, admins or the workspace owner can start, stop or restart this workspace',
            )
          }
          const managed = requireProvisionedInstance(row)
          if (managed.kind === 'open-terminal') {
            const instance: OpenTerminalProvisionedInstance = managed.instance
            if (action === 'start') await openTerminalProvisioner.start(instance)
            else if (action === 'stop') await openTerminalProvisioner.stop(instance)
            else await openTerminalProvisioner.restart(instance)
          } else {
            if (action === 'start') await provisioner.start(managed.instance)
            else if (action === 'stop') await provisioner.stop(managed.instance)
            else await provisioner.restart(managed.instance)
          }

          await writeAudit(db, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: lifecycleAuditAction(action),
            targetType: 'workspace',
            targetId: row.id,
            metadata: {
              name: row.name,
              kind: row.kind,
              containerName: row.container_name,
              httpPort: row.http_port,
              httpsPort: row.https_port,
            },
            ip: clientIp(request),
          })

          return reply.send({
            workspace: rowToProvisionedWorkspace(row, action === 'stop' ? 'stopped' : 'running'),
          })
        } catch (err) {
          return sendError(reply, err)
        }
      },
    )
  }

  app.post<{ Params: { id: string } }>(
    '/api/workspaces/:id/deprovision',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (!isOrgAdmin(session.role)) {
          throw new ForbiddenError('workspaces can only be deprovisioned by owners and admins')
        }
        const row = await loadWorkspaceRow(db, session.org.id, readWorkspaceId(request))
        const managed = requireProvisionedInstance(row)
        const purge = asRecord(request.body).purge === true

        if (managed.kind === 'open-terminal') {
          await openTerminalProvisioner.deprovision({ ...managed.instance, purge })
        } else {
          await provisioner.deprovision({ ...managed.instance, purge })
        }
        await db.run('DELETE FROM workspaces WHERE id = $1 AND org_id = $2', [
          row.id,
          session.org.id,
        ])
        // A provisioned Open Terminal row owns its device row: remove it too,
        // so a deprovisioned host does not linger in Devices.
        if (managed.kind === 'open-terminal' && row.device_id) {
          await db.run('DELETE FROM devices WHERE id = $1 AND org_id = $2', [
            row.device_id,
            session.org.id,
          ])
        }

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.workspaceDeprovision,
          targetType: 'workspace',
          targetId: row.id,
          metadata: {
            name: row.name,
            kind: row.kind,
            containerName: row.container_name,
            purge,
          },
          ip: clientIp(request),
        })

        return reply.send({ ok: true, purged: purge })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

/**
 * Provision an Overseeker-managed OpenChamber container and insert its
 * workspace row — the shared core behind `POST /api/workspaces/provision`
 * and `POST /api/workspaces/provision-shared`.
 *
 * Container first: a failed provision cleans itself up and inserts no row.
 * The generated UI password is sealed (AES-256-GCM under
 * `INSTANCE_SECRET_KEY`) before anything is created on the host, so a
 * missing or invalid key fails as a `503` with no docker, no tailscale and
 * no row — instead of leaving an instance that could never be opened
 * through Overseeker. The plaintext password is returned exactly once in
 * the result; the row holds only the ciphertext, and neither the audit event
 * nor any later response carries it.
 */
export interface ProvisionOpenChamberOptions {
  /** Display name for the workspace row. */
  name: string
  /** `org` (owner NULL) or `user` (owner = the caller). */
  scope: ProvisionScope
  /**
   * True when this is the org's single shared workspace: only recorded in
   * the audit metadata (`shared: true`) — the one-per-org rule itself lives
   * in the `provision-shared` route.
   */
  shared?: boolean
  /** Client IP for the audit row. */
  ip?: string | null
}

export async function provisionOpenChamberWorkspace(
  db: Db,
  provisioner: OpenChamberProvisioner,
  env: NodeJS.ProcessEnv,
  session: SessionUser,
  options: ProvisionOpenChamberOptions,
): Promise<{ workspace: ProvisionedWorkspace; password: string }> {
  const { name, scope } = options

  const secretKey = resolveInstanceSecretKey(env)
  if (!secretKey) {
    throw new InstanceSecretKeyMissingError(WORKSPACE_SECRET_KEY_MISSING_MESSAGE)
  }

  const workspaceId = newId()
  // The image is resolved per request from Settings → Instance (stored
  // value, then `OPENCHAMBER_IMAGE`, then the built-in default) so a saved
  // image applies to the next provision without restarting the server.
  const { image } = await resolveOpenChamberImageSettings(db, env)
  const provisioned = await provisioner.provision({
    orgId: session.org.id,
    orgSlug: session.org.slug,
    workspaceId,
    image,
  })

  // Seal the generated UI password for the one-click sign-in route. The
  // row only ever holds the ciphertext; the plaintext is returned once in
  // this result. Encryption cannot realistically fail with a valid key, but
  // if it did the container is rolled back rather than left without a row.
  let secretCiphertext: string
  try {
    secretCiphertext = encryptInstanceSecret(provisioned.password, secretKey)
  } catch (err) {
    await provisioner.rollback(provisioned)
    throw err
  }

  const row: ProvisionedWorkspaceRow = {
    id: workspaceId,
    org_id: session.org.id,
    owner_user_id: scope === 'user' ? session.user.id : null,
    name,
    kind: 'openchamber',
    url: provisioned.url,
    device_id: null,
    container_name: provisioned.containerName,
    http_port: provisioned.httpPort,
    https_port: provisioned.httpsPort,
    created_by: session.user.id,
    created_at: nowIso(),
  }

  try {
    await db.run(
      `INSERT INTO workspaces
         (id, org_id, owner_user_id, name, kind, url,
          container_name, http_port, https_port, secret_ciphertext, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        row.id,
        row.org_id,
        row.owner_user_id,
        row.name,
        row.kind,
        row.url,
        row.container_name,
        row.http_port,
        row.https_port,
        secretCiphertext,
        row.created_by,
        row.created_at,
      ],
    )
  } catch (err) {
    // Never leave a container behind when its row cannot be written.
    await provisioner.rollback(provisioned)
    throw err
  }

  await writeAudit(db, {
    orgId: session.org.id,
    actorUserId: session.user.id,
    action: AUDIT_ACTIONS.workspaceProvision,
    targetType: 'workspace',
    targetId: row.id,
    metadata: {
      name: row.name,
      kind: row.kind,
      scope,
      ...(options.shared ? { shared: true } : {}),
      containerName: row.container_name,
      httpPort: row.http_port,
      httpsPort: row.https_port,
    },
    ip: options.ip ?? null,
  })

  return {
    // `docker run` just succeeded, so the instance is running.
    workspace: rowToProvisionedWorkspace(row, 'running'),
    password: provisioned.password,
  }
}

/* ------------------------------------------------------------------------- */
/* Mapping / helpers                                                         */
/* ------------------------------------------------------------------------- */

/**
 * Map a raw provisioned row onto the API shape.
 *
 * `status` is known from the just-completed action for provision/create
 * replies; the list route supplies it from `docker inspect`.
 */
export function rowToProvisionedWorkspace(
  row: ProvisionedWorkspaceRow,
  status: ContainerStatus = 'unknown',
): ProvisionedWorkspace {
  return rowToWorkspace(row, status)
}

/** True for owners and admins (the workspace administration tier). */
function isOrgAdmin(role: Role): boolean {
  return role === 'owner' || role === 'admin'
}

/**
 * Who may start/stop/restart a provisioned workspace: an owner/admin of the
 * org, or the member who owns a user-scoped row.
 */
function canManageLifecycle(role: Role, row: ProvisionedWorkspaceRow, userId: string): boolean {
  return isOrgAdmin(role) || (row.owner_user_id !== null && row.owner_user_id === userId)
}

/**
 * Infrastructure handle for a provisioned row, or a `400` for an external
 * (add-by-URL) link — only Overseeker-managed containers support lifecycle
 * actions. The kind decides which provisioner runs the action: OpenChamber
 * rows use the OpenChamber provisioner, Open Terminal rows the Open Terminal
 * one. Remote-desktop links are never provisioned, so they are a `400` too.
 */
function requireProvisionedInstance(
  row: ProvisionedWorkspaceRow,
): {
  kind: 'openchamber' | 'open-terminal'
  instance: ProvisionedInstance & OpenTerminalProvisionedInstance
} {
  if (!row.container_name) {
    throw new BadRequestError(
      'only Overseeker-provisioned workspaces support this action; external links are managed outside Overseeker',
    )
  }
  if (row.kind === 'open-terminal') {
    return {
      kind: 'open-terminal',
      instance: {
        containerName: row.container_name,
        httpPort: row.http_port ?? null,
        httpsPort: row.https_port ?? null,
      },
    }
  }
  if (row.kind === 'openchamber') {
    return {
      kind: 'openchamber',
      instance: {
        containerName: row.container_name,
        httpPort: row.http_port ?? null,
        httpsPort: row.https_port ?? null,
      },
    }
  }
  throw new BadRequestError(
    'only Overseeker-provisioned OpenChamber and Open Terminal workspaces support this action; remote-desktop links are managed outside Overseeker',
  )
}

/** Session + org-scoped row lookup: an unknown/foreign id is a 404. */
async function loadWorkspaceRow(
  db: Db,
  orgId: string,
  workspaceId: string,
): Promise<ProvisionedWorkspaceRow> {
  const row = await db.get<ProvisionedWorkspaceRow>(
    `SELECT ${PROVISIONED_WORKSPACE_COLUMNS} FROM workspaces WHERE id = $1 AND org_id = $2`,
    [workspaceId, orgId],
  )
  if (!row) throw new NotFoundError('workspace not found')
  return row
}

function lifecycleAuditAction(action: LifecycleAction): string {
  if (action === 'start') return AUDIT_ACTIONS.workspaceStart
  if (action === 'stop') return AUDIT_ACTIONS.workspaceStop
  return AUDIT_ACTIONS.workspaceRestart
}

function readWorkspaceId(request: FastifyRequest): string {
  const raw = (request.params as { id?: unknown } | undefined)?.id
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('workspace id is required')
  }
  return raw
}

function parseWorkspaceName(value: unknown): string {
  if (typeof value !== 'string') throw new BadRequestError('name is required')
  const name = value.trim()
  if (name.length === 0) throw new BadRequestError('name is required')
  if (name.length > MAX_WORKSPACE_NAME_LENGTH) {
    throw new BadRequestError(`name must be ${MAX_WORKSPACE_NAME_LENGTH} characters or fewer`)
  }
  return name
}

/** `scope` defaults to org-shared; anything other than `org`/`user` is a 400. */
function parseProvisionScope(value: unknown): ProvisionScope {
  if (value === undefined || value === null) return 'org'
  if (value === 'org' || value === 'user') return value
  throw new BadRequestError("scope must be 'org' or 'user'")
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
