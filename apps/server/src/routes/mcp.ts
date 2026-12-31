/**
 * MCP connector routes (Settings → Providers).
 *
 * Contract: docs/providers-models.md "MCP connector management".
 *
 * - `GET /api/mcp/servers` — the org's MCP server definitions. The command
 *   (local) or URL (remote) is shown; environment variables and headers are
 *   write-only and never appear — only whether any are stored. Any org
 *   member may read them.
 * - `PUT /api/mcp/servers/:name` — create a definition or partially update
 *   one (fields present replace, absent fields keep their stored value;
 *   `environment`/`headers` may be `null` to clear). Owners/admins only.
 *   A missing or invalid instance key is a 503 and nothing is written.
 * - `DELETE /api/mcp/servers/:name` — delete a definition. Owners/admins
 *   only; 404 when none is defined. Delivery rows survive (remove the
 *   server per device first — the Providers tab can still offer Remove).
 * - `GET /api/devices/:deviceId/mcp` — per-device MCP status: every hub
 *   definition with its enabled flag and delivery state, plus delivered
 *   servers whose definition was deleted (`definitionDeleted: true`) so
 *   they can still be removed from the device. Any org member may read it.
 * - `POST /api/devices/:deviceId/mcp/:name/deliver` — deliver a definition
 *   to an `open-terminal` device's OpenCode config (`src/device/mcp.ts`).
 *   Owners/admins only; 404 when no server is defined or the device is
 *   missing/foreign, 409 when the device already holds its own server with
 *   that name.
 * - `DELETE /api/devices/:deviceId/mcp/:name/deliver` — remove a previously
 *   delivered server from the device (guarded: it refuses with 409 when
 *   the on-device entry changed since delivery). Owners/admins only; 404
 *   when nothing was delivered.
 *
 * MCP writes are audited as `mcp.server.set` / `mcp.server.delete` /
 * `mcp.server.deliver` / `mcp.server.undeliver` with only the server name
 * (and type / device) in the metadata — never a command argument, URL
 * credential, environment value or header value.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  parseMcpbManifest,
  type DeviceMcpStatus,
  type HostedMcpStatusResponse,
  type HostedMcpTestResponse,
  type McpDelivery,
  type McpDeviceScope,
  type McpExtensionEnableResult,
  type McpHostingMode,
  type McpSandboxMode,
  type McpServer,
  type McpServerType,
  type McpSyncResult,
  type McpUserConfigField,
  type OrgPermitDevice,
  type Role,
  type UserMcpCredentialSummary,
} from '@morehelm/shared'
import type { Db } from '../db.js'
import { nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  assertDeviceConnected,
  assertLocalDeviceAllowed,
  loadDeviceForUse,
  loadOwnedDeviceRow,
  type DeviceAccessRow,
} from '../device-access.js'
import {
  OpenTerminalRequestError,
  parseOpenTerminalConfig,
} from '../device/open-terminal.js'
import {
  DeviceMcpConfigError,
  deliverMcpServerToDevice,
  mcpServerHash,
  removeDeliveredMcpServerFromDevice,
  type McpBundleDeliveryPayload,
} from '../device/mcp.js'
import {
  MAX_MCPB_ARCHIVE_BYTES,
  extractMcpbEntriesFromZip,
  extractMcpbManifestFromZip,
  resolveMcpbDirnamePlaceholders,
  validateMcpbArchiveForInstall,
} from '../mcpb-archive.js'
import { MAX_MCPB_BODY_LIMIT_BYTES } from './mcp-import.js'
import { checkMcpServer } from '../mcp-check.js'
import { enforceUserRateLimit } from '../rate-limit.js'
import {
  BadRequestError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  MAX_MCP_URL_LENGTH,
  applyMcpSelectionChange,
  assertRemoteMcpServerAllowed,
  buildDeviceMcpServerConfig,
  currentMcpServerConsents,
  findForbiddenMcpHeader,
  findForbiddenUserMcpEnvKey,
  hubLocalMcpUnavailableReason,
  isMcpServerName,
  loadDeviceMcpSelection,
  maybeUpgradeOrgMcpServerAad,
  maybeUpgradeUserMcpCredentialAad,
  mcpServerTargetHash,
  mergeUserMcpCredentials,
  openMcpServerDefinition,
  openMcpServerMap,
  orgMcpServerAad,
  parseMcpCommand,
  parseMcpStringMap,
  parseMcpSelectionChange,
  parseMcpUrl,
  parseMcpUserConfigFields,
  parseStoredMcpUserConfigMetadata,
  saveDeviceMcpSelection,
  sealMcpServerMap,
  serializeMcpUserConfigMetadata,
  suspendMcpServerConsents,
  toMcpBundleBuffer,
  userMcpCredentialsPinnedTo,
  userMcpCredentialAad,
  type DeviceMcpServerRow,
  type McpServerBundleMetaRow,
  type McpServerBundleRow,
  type McpServerConsent,
  type DnsLookupFn,
  type McpServerRow,
  type UserMcpCredentialRow,
  MCP_ALLOW_PRIVATE_ENV,
} from '../mcp.js'
import { InstanceSecretKeyMissingError } from '../settings.js'
import { validateOutboundUrl } from '../ssrf.js'
import type { AcpSessionPool } from '../acp/session-pool.js'
import {
  registerHostedMcpCloseHook,
  sanitizeHostedMcpEnv,
  validateHubHostedMcpCommand,
} from '../hosted-mcp-runner.js'

/** Device row as needed to resolve an MCP lookup. */
interface McpDeviceRow {
  id: string
  kind: string
  config_json: string | null
}

/** Exact 403 message when a device is not permitted to use a device-scoped MCP server. */
export const MCP_DEVICE_NOT_PERMITTED_MESSAGE =
  'This extension is not permitted on this device by a workspace admin.'

const MAX_PERMIT_DEVICE_IDS = 500
const MAX_BUNDLE_BASE64_CHARS = Math.ceil((MAX_MCPB_ARCHIVE_BYTES * 4) / 3) + 64
const MAX_BUNDLE_FILENAME_LENGTH = 255

function normalizeDeviceScope(raw: string | null | undefined): McpDeviceScope {
  return raw === 'selected' ? 'selected' : 'all'
}

function normalizeHostingMode(raw: string | null | undefined, type: McpServerType): McpHostingMode {
  return type === 'local' && raw === 'hub' ? 'hub' : 'device'
}

function normalizeSandboxMode(raw: string | null | undefined, hostingMode: McpHostingMode): McpSandboxMode {
  return hostingMode === 'hub' && raw === 'docker' ? 'docker' : 'process'
}

function parseHostingModeField(value: unknown): McpHostingMode {
  if (value === 'device' || value === 'hub') return value
  throw new BadRequestError('hostingMode must be "device" or "hub"')
}

function parseSandboxModeField(value: unknown): McpSandboxMode {
  if (value === 'process' || value === 'docker') return value
  throw new BadRequestError('sandboxMode must be "process" or "docker"')
}

/** A hub MCP server as the API exposes it (no secrets, ever). */
function toMcpServer(view: {
  name: string
  type: McpServerType
  command: string[] | null
  url: string | null
  enabled: boolean
  hasEnvironment: boolean
  hasHeaders: boolean
  updatedAt: string
  hostingMode?: McpHostingMode
  sandboxMode?: McpSandboxMode
  deviceScope: McpDeviceScope
  allowedDeviceIds: string[]
  bundle?: { sha256: string; sizeBytes: number; filename: string } | null
  displayName?: string
  description?: string
  userConfig?: McpUserConfigField[]
}): McpServer {
  const bundle = view.bundle ?? null
  const hostingMode = normalizeHostingMode(view.hostingMode, view.type)
  const sandboxMode = normalizeSandboxMode(view.sandboxMode, hostingMode)
  return {
    name: view.name,
    type: view.type,
    command: view.command,
    url: view.url,
    enabled: view.enabled,
    hasEnvironment: view.hasEnvironment,
    hasHeaders: view.hasHeaders,
    updatedAt: view.updatedAt,
    hostingMode,
    sandboxMode,
    deviceScope: view.deviceScope,
    allowedDeviceIds: view.deviceScope === 'selected' ? [...view.allowedDeviceIds] : [],
    hasBundle: bundle !== null,
    bundleSha256: bundle ? bundle.sha256 : null,
    bundleSizeBytes: bundle ? bundle.sizeBytes : null,
    bundleFilename: bundle ? bundle.filename : null,
    ...(view.displayName ? { displayName: view.displayName } : {}),
    ...(view.description ? { description: view.description } : {}),
    ...(view.userConfig && view.userConfig.length > 0 ? { userConfig: view.userConfig } : {}),
    // #71: the picker can only mark a server unavailable if the hub
    // tells it what policy says. Computed on every read, so flipping
    // the operator flag and restarting is enough — nothing is cached
    // in a row.
    ...(hubLocalMcpUnavailableReason({ ...view, hostingMode }) !== null
      ? { hubLocalUnavailableReason: hubLocalMcpUnavailableReason({ ...view, hostingMode }) as string }
      : {}),
  }
}

function parseDeviceScopeField(value: unknown): McpDeviceScope {
  if (value === 'all' || value === 'selected') return value
  throw new BadRequestError('deviceScope must be "all" or "selected"')
}

function parseRawDeviceIdList(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value)) {
    throw new BadRequestError(`${fieldName} must be an array of device IDs`)
  }
  if (value.length > MAX_PERMIT_DEVICE_IDS) {
    throw new BadRequestError(`${fieldName} cannot exceed ${MAX_PERMIT_DEVICE_IDS} devices`)
  }
  const unique = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > 128) {
      throw new BadRequestError(`${fieldName} must contain non-empty device ID strings`)
    }
    unique.add(item.trim())
  }
  return [...unique].sort()
}

/**
 * Validate that every requested device ID belongs to `orgId` and is an
 * `open-terminal` device. Rejects cross-org, unknown, or `local` IDs with 400
 * without revealing whether an ID exists in another workspace.
 */
async function validateOrgPermitDeviceIds(
  db: Db,
  orgId: string,
  deviceIds: readonly string[],
): Promise<string[]> {
  if (deviceIds.length === 0) return []
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM devices
      WHERE org_id = $1
        AND kind = 'open-terminal'
        AND id = ANY($2::text[])`,
    [orgId, deviceIds],
  )
  if (rows.length !== deviceIds.length) {
    throw new BadRequestError(
      'one or more device IDs are invalid, belong to another workspace, or are not open-terminal devices',
    )
  }
  return [...deviceIds]
}

async function isDevicePermittedForServer(
  db: Db,
  orgId: string,
  serverName: string,
  deviceScope: string | null | undefined,
  deviceId: string,
): Promise<boolean> {
  if (normalizeDeviceScope(deviceScope) !== 'selected') return true
  const row = await db.get<{ device_id: string }>(
    `SELECT device_id FROM mcp_server_device_permits
      WHERE org_id = $1 AND server_name = $2 AND device_id = $3`,
    [orgId, serverName, deviceId],
  )
  return row !== undefined
}

async function loadPermittedServerNamesForDevice(
  db: Db,
  orgId: string,
  deviceId: string,
): Promise<Set<string>> {
  const rows = await db.all<{ server_name: string }>(
    `SELECT server_name FROM mcp_server_device_permits
      WHERE org_id = $1 AND device_id = $2`,
    [orgId, deviceId],
  )
  return new Set(rows.map((r) => r.server_name))
}

/** Admin-only helper: list permitted device IDs for one MCP server within an org. */
async function loadServerPermittedDeviceIds(
  db: Db,
  orgId: string,
  serverName: string,
): Promise<string[]> {
  const rows = await db.all<{ device_id: string }>(
    'SELECT device_id FROM mcp_server_device_permits WHERE org_id = $1 AND server_name = $2 ORDER BY device_id ASC',
    [orgId, serverName],
  )
  return rows.map((r) => r.device_id)
}

async function loadBundlePayload(
  db: Db,
  orgId: string,
  serverName: string,
): Promise<McpBundleDeliveryPayload | null> {
  const row = await db.get<McpServerBundleRow>(
    `SELECT org_id, server_name, sha256, size_bytes, filename, archive_data, created_at, updated_at
       FROM mcp_server_bundles
      WHERE org_id = $1 AND server_name = $2`,
    [orgId, serverName],
  )
  if (!row) return null
  return {
    sha256: row.sha256,
    archive: toMcpBundleBuffer(row.archive_data),
  }
}

async function loadBundleMeta(
  db: Db,
  orgId: string,
  serverName: string,
): Promise<{ sha256: string; sizeBytes: number; filename: string } | null> {
  const row = await db.get<McpServerBundleMetaRow>(
    `SELECT org_id, server_name, sha256, size_bytes, filename, created_at, updated_at
       FROM mcp_server_bundles
      WHERE org_id = $1 AND server_name = $2`,
    [orgId, serverName],
  )
  return row ? { sha256: row.sha256, sizeBytes: row.size_bytes, filename: row.filename } : null
}

/**
 * Inside the caller's org-locked transaction: replace `mcp_server_device_permits`
 * for `(orgId, serverName)` and revoke any devices that lost permission (removing
 * `serverName` from their `device_mcp_selections` and flagging any delivered
 * `device_mcp_servers` rows as revoked). Returns the list of revoked device IDs
 * that currently hold a delivery row so the caller can strip them post-commit.
 */
async function applyMcpDevicePermitsInTx(
  tx: Db,
  input: {
    orgId: string
    serverName: string
    actorUserId: string
    deviceScope: McpDeviceScope
    deviceIds: readonly string[]
    now: string
  },
): Promise<{ revokedSelectionCount: number; revokedDeliveredDeviceIds: string[] }> {
  await tx.run(
    'DELETE FROM mcp_server_device_permits WHERE org_id = $1 AND server_name = $2',
    [input.orgId, input.serverName],
  )
  const permittedSet = new Set<string>()
  if (input.deviceScope === 'selected') {
    for (const deviceId of input.deviceIds) {
      permittedSet.add(deviceId)
      await tx.run(
        `INSERT INTO mcp_server_device_permits (org_id, server_name, device_id, granted_by_user_id, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.orgId, input.serverName, deviceId, input.actorUserId, input.now],
      )
    }
  }

  if (input.deviceScope !== 'selected') {
    return { revokedSelectionCount: 0, revokedDeliveredDeviceIds: [] }
  }

  // Remove `serverName` from selections on any device not in `permittedSet`.
  let revokedSelectionCount = 0
  const selectionRows = await tx.all<{ device_id: string; selection_json: string }>(
    'SELECT device_id, selection_json FROM device_mcp_selections WHERE org_id = $1',
    [input.orgId],
  )
  for (const row of selectionRows) {
    if (permittedSet.has(row.device_id)) continue
    let parsed: McpServerConsent[] = []
    try {
      const raw = JSON.parse(row.selection_json) as unknown
      if (Array.isArray(raw)) {
        parsed = raw.filter(
          (entry): entry is McpServerConsent =>
            entry !== null &&
            typeof entry === 'object' &&
            typeof (entry as Record<string, unknown>).name === 'string',
        )
      }
    } catch {
      continue
    }
    const filtered = parsed.filter((entry) => entry.name !== input.serverName)
    if (filtered.length === parsed.length) continue
    revokedSelectionCount += 1
    await tx.run(
      'UPDATE device_mcp_selections SET selection_json = $1, updated_at = $2 WHERE org_id = $3 AND device_id = $4',
      [JSON.stringify(filtered), input.now, input.orgId, row.device_id],
    )
  }

  // Flag delivered copies on any unpermitted device as revoked so pre-run
  // checks block until stripped and post-commit strip removes them immediately.
  const deliveryRows = await tx.all<{ device_id: string }>(
    'SELECT device_id FROM device_mcp_servers WHERE org_id = $1 AND name = $2',
    [input.orgId, input.serverName],
  )
  const revokedDeliveredDeviceIds: string[] = []
  for (const row of deliveryRows) {
    if (permittedSet.has(row.device_id)) continue
    revokedDeliveredDeviceIds.push(row.device_id)
    await markMcpDeliveryStale(
      tx,
      input.orgId,
      row.device_id,
      input.serverName,
      MCP_DEVICE_NOT_PERMITTED_MESSAGE,
    )
  }

  return { revokedSelectionCount, revokedDeliveredDeviceIds }
}

function parseBundleFilename(raw: unknown, serverName: string): string {
  if (raw === undefined || raw === null) return `${serverName}.mcpb`
  if (typeof raw !== 'string') {
    throw new BadRequestError('filename must be a string')
  }
  const trimmed = raw.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_BUNDLE_FILENAME_LENGTH ||
    /[\\/\0\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..'
  ) {
    throw new BadRequestError('filename must be a plain filename without path separators')
  }
  return trimmed
}

/**
 * Why a hub-local device has no MCP or skill sync (#46). Writing the
 * hub host's own `opencode.json` isn't the missing implementation —
 * it's a hole: that file is global to the hub's OS account, so an org
 * stdio command delivered there would load in every hub-local run
 * regardless of `MOREHELM_ALLOW_HUB_LOCAL_ORG_MCP`, of the
 * conversation's opt-ins, and of who the run belongs to. Hub-local runs
 * already get MCP servers per conversation and skills in the prompt,
 * both consent-checked at run start, so there's nothing a sync could
 * add except a way around those checks.
 */
export const LOCAL_DEVICE_SYNC_REFUSED =
  'MCP and skill sync only applies to open-terminal devices: a local device runs on the hub host, ' +
  'where MCP servers attach per conversation and skills travel in the prompt, so the hub doesn\'t ' +
  'write its own OpenCode config (that file is global to the hub account and would bypass the ' +
  'hub-local MCP policy and every member\'s opt-ins)'

export interface McpRouteDeps {
  /** DNS resolver for remote MCP revalidation (tests); production resolves for real. */
  mcpDnsLookup?: DnsLookupFn
  /** Warm ACP session pool to invalidate when org/device/user MCP configuration changes. */
  acpSessionPool?: Pick<AcpSessionPool, 'disposeForOrg' | 'disposeForDevice' | 'disposeForUser'>
}

export function registerMcpRoutes(app: FastifyInstance, db: Db, deps: McpRouteDeps = {}): void {
  const hostedMcp = registerHostedMcpCloseHook(app, db)

  app.get('/api/mcp/servers', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const isAdmin = session.role === 'owner' || session.role === 'admin'
      const [rows, bundleRows, permitRows] = await Promise.all([
        db.all<McpServerRow>(
          `SELECT org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, user_config_json, device_scope, hosting_mode, sandbox_mode, created_at, updated_at
             FROM mcp_servers
            WHERE org_id = $1
            ORDER BY name ASC`,
          [session.org.id],
        ),
        db.all<McpServerBundleMetaRow>(
          `SELECT org_id, server_name, sha256, size_bytes, filename, created_at, updated_at
             FROM mcp_server_bundles
            WHERE org_id = $1`,
          [session.org.id],
        ),
        isAdmin
          ? db.all<{ server_name: string; device_id: string }>(
              `SELECT server_name, device_id
                 FROM mcp_server_device_permits
                WHERE org_id = $1
                ORDER BY server_name ASC, device_id ASC`,
              [session.org.id],
            )
          : db.all<{ server_name: string; device_id: string }>(
              `SELECT p.server_name, p.device_id
                 FROM mcp_server_device_permits p
                 JOIN devices d ON d.id = p.device_id AND d.org_id = p.org_id
                WHERE p.org_id = $1 AND d.owner_user_id = $2
                ORDER BY p.server_name ASC, p.device_id ASC`,
              [session.org.id, session.user.id],
            ),
      ])
      const bundleByName = new Map(
        bundleRows.map((b) => [
          b.server_name,
          { sha256: b.sha256, sizeBytes: b.size_bytes, filename: b.filename },
        ]),
      )
      const permitsByName = new Map<string, string[]>()
      for (const permit of permitRows) {
        const list = permitsByName.get(permit.server_name) ?? []
        list.push(permit.device_id)
        permitsByName.set(permit.server_name, list)
      }
      return reply.send(
        rows.map((row) => {
          const type: McpServerType = row.type === 'remote' ? 'remote' : 'local'
          const meta = parseStoredMcpUserConfigMetadata(row.user_config_json, type)
          const deviceScope = normalizeDeviceScope(row.device_scope)
          return toMcpServer({
            name: row.name,
            type,
            command: row.command_json === null ? null : parseStoredCommand(row.command_json),
            url: row.url,
            enabled: row.enabled === 1,
            hasEnvironment: row.environment_ciphertext !== null,
            hasHeaders: row.headers_ciphertext !== null,
            updatedAt: row.updated_at,
            hostingMode: normalizeHostingMode(row.hosting_mode, type),
            sandboxMode: normalizeSandboxMode(
              row.sandbox_mode,
              normalizeHostingMode(row.hosting_mode, type),
            ),
            deviceScope,
            allowedDeviceIds:
              deviceScope === 'selected' ? (permitsByName.get(row.name) ?? []) : [],
            bundle: bundleByName.get(row.name) ?? null,
            ...meta,
          })
        }),
      )
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/mcp/permit-devices', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireMcpManager(session.role)
      const rows = await db.all<{
        id: string
        name: string
        kind: string
        owner_user_id: string
        owner_name: string | null
        owner_email: string | null
        disconnected_at: string | null
      }>(
        `SELECT d.id, d.name, d.kind, d.owner_user_id, d.disconnected_at,
                u.name AS owner_name, u.email AS owner_email
           FROM devices d
           LEFT JOIN users u ON u.id = d.owner_user_id
          WHERE d.org_id = $1
            AND d.kind = 'open-terminal'
            AND d.owner_user_id IS NOT NULL
          ORDER BY COALESCE(u.name, '') ASC, d.name ASC, d.id ASC`,
        [session.org.id],
      )
      const devices: OrgPermitDevice[] = rows.map((row) => ({
        id: row.id,
        name: row.name,
        kind: row.kind,
        ownerUserId: row.owner_user_id,
        ownerName: row.owner_name ?? 'Workspace member',
        ownerEmail: row.owner_email ?? null,
        disconnectedAt: row.disconnected_at ?? null,
      }))
      return reply.send(devices)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/mcp/hosted/status', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const [dockerAvailable, rows] = await Promise.all([
        hostedMcp.isDockerAvailable(),
        db.all<{ name: string; hosting_mode: string | null; sandbox_mode: string | null }>(
          `SELECT name, hosting_mode, sandbox_mode
             FROM mcp_servers
            WHERE org_id = $1 AND type = 'local' AND hosting_mode = 'hub'
            ORDER BY name ASC`,
          [session.org.id],
        ),
      ])
      const normalized = rows.map((row) => {
        const hostingMode: McpHostingMode = row.hosting_mode === 'hub' ? 'hub' : 'device'
        const sandboxMode: McpSandboxMode = normalizeSandboxMode(row.sandbox_mode, hostingMode)
        return { name: row.name, hostingMode, sandboxMode }
      })
      const payload: HostedMcpStatusResponse = {
        dockerAvailable,
        servers: hostedMcp.getOrgServerStatuses(session.org.id, normalized),
      }
      return reply.send(payload)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    '/api/mcp/servers/:name/test-hosted',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireMcpManager(session.role)
        if (enforceUserRateLimit(request, reply, 'mcp.hosted.test', session.user.id)) {
          return reply
        }
        const name = mcpNameParam(request)
        const row = await db.get<McpServerRow>(
          `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.user_config_json, s.device_scope, s.hosting_mode, s.sandbox_mode, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
             FROM mcp_servers s
             LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
            WHERE s.org_id = $1 AND s.name = $2`,
          [session.org.id, name],
        )
        if (!row) throw new NotFoundError('no MCP server is defined with this name')
        if (row.type !== 'local' || row.hosting_mode !== 'hub') {
          throw new BadRequestError('this MCP server is not configured with hostingMode "hub"')
        }
        if (row.enabled !== 1) {
          throw new BadRequestError('this MCP server is currently disabled')
        }
        const base = openMcpServerDefinition(row)
        if (!base || !base.command) {
          throw new HttpError(502, 'stored MCP server secrets could not be decrypted')
        }
        const credRow = await db.get<UserMcpCredentialRow>(
          `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
             FROM user_mcp_credentials
            WHERE org_id = $1 AND user_id = $2 AND server_name = $3`,
          [session.org.id, session.user.id, name],
        )
        const merged = mergeUserMcpCredentials(base, credRow)
        if (!merged) {
          throw new HttpError(502, 'your stored personal MCP credentials could not be decrypted')
        }
        const bundle = base.bundleSha256 ? await loadBundlePayload(db, session.org.id, name) : null
        const result: HostedMcpTestResponse = await hostedMcp.testHostedServer({
          orgId: session.org.id,
          userId: session.user.id,
          serverName: name,
          command: merged.command ?? base.command,
          environment: sanitizeHostedMcpEnv(merged.environment),
          sandboxMode: base.sandboxMode ?? 'process',
          bundleSha256: base.bundleSha256 ?? null,
          bundleArchive: bundle?.archive ?? null,
        })
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpServerCheck,
          targetType: 'mcp_server',
          targetId: name,
          metadata: {
            name,
            hostingMode: 'hub',
            sandboxMode: base.sandboxMode ?? 'process',
            ok: result.ok,
            toolCount: result.tools.length,
          },
          ip: clientIp(request),
        })
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.put('/api/mcp/servers/:name', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireMcpManager(session.role)
      const name = mcpNameParam(request)
      const body = asRecord(request.body)
      const existing = await db.get<McpServerRow>(
        `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.user_config_json, s.device_scope, s.hosting_mode, s.sandbox_mode, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
           FROM mcp_servers s
           LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
          WHERE s.org_id = $1 AND s.name = $2`,
        [session.org.id, name],
      )

      // The new type: an explicit `type` wins, otherwise the stored one;
      // creating without a type is a 400.
      let type: McpServerType
      if (body.type === undefined) {
        if (!existing) throw new BadRequestError('type is required (local or remote)')
        type = existing.type === 'remote' ? 'remote' : 'local'
      } else if (body.type === 'local' || body.type === 'remote') {
        type = body.type
      } else {
        throw new BadRequestError('type must be local or remote')
      }
      const typeChanged = existing !== undefined && existing.type !== type

      // Command / URL belong to one type each; a value for the other type is
      // a 400 rather than silently dropped data.
      let command: string[] | null
      if (type === 'local') {
        if (body.url !== undefined) {
          throw new BadRequestError('url only applies to remote MCP servers')
        }
        if (body.command !== undefined) {
          command = parseMcpCommand(body.command)
          if (command === null) {
            throw new BadRequestError(
              'command must be a non-empty array of words (e.g. ["npx", "-y", "package"])',
            )
          }
        } else if (existing && !typeChanged) {
          command = parseStoredCommand(existing.command_json)
        } else {
          throw new BadRequestError('command is required for a local MCP server')
        }
      } else {
        command = null
        if (body.command !== undefined) {
          throw new BadRequestError('command only applies to local MCP servers')
        }
      }
      let url: string | null
      if (type === 'remote') {
        if (body.url !== undefined) {
          url = parseMcpUrl(body.url)
          if (url === null) {
            throw new BadRequestError('url must be an http(s) URL for a remote MCP server')
          }
          // Save time only rejects a hostname that DOES resolve somewhere
          // blocked; an offline name is a normal thing to configure.
          // Nothing attaches or delivers on this check — chat, deliver,
          // sync and credential resync all revalidate fail-closed (#44).
          await validateOutboundUrl(url, {
            allowPrivate: process.env.MOREHELM_MCP_ALLOW_PRIVATE === '1',
            requireHttps: false,
            maxLength: MAX_MCP_URL_LENGTH,
            label: 'remote MCP server url',
            resolveDns: true,
            failOnDnsError: false,
          })
        } else if (existing && !typeChanged) {
          url = existing.url
        } else {
          throw new BadRequestError('url is required for a remote MCP server')
        }
      } else {
        url = null
        if (body.url !== undefined) {
          throw new BadRequestError('url only applies to remote MCP servers')
        }
      }

      // Secret maps: present replaces (null clears), absent keeps the stored
      // map. A map for the other type is a 400. Sealing happens before any
      // write, so a missing INSTANCE_SECRET_KEY fails the whole request
      // with a 503 and nothing is stored.
      let environmentCiphertext: string | null
      let headersCiphertext: string | null
      let hasEnvironment: boolean
      let hasHeaders: boolean
      // The opened previous definition and the plaintext maps this write
      // lands on, so the target comparison below covers the hidden
      // environment/headers too (#43). An unopenable existing row reads
      // as changed: its pins can't be checked, so they don't survive.
      const prevDefinition = existing ? openMcpServerDefinition(existing) : null
      let environment: Record<string, string> = {}
      let headers: Record<string, string> = {}
      if (type === 'local') {
        if (body.headers !== undefined) {
          throw new BadRequestError('headers only apply to remote MCP servers')
        }
        headersCiphertext = null
        hasHeaders = false
        if (body.environment !== undefined) {
          const map =
            body.environment === null ? {} : parseMcpStringMap(body.environment, 'environment')
          if (map === null) {
            throw new BadRequestError(
              'environment must be an object of string values (or null to clear)',
            )
          }
          environmentCiphertext = sealMcpServerMap(
            map,
            orgMcpServerAad({ orgId: session.org.id, name, field: 'environment' }),
          )
          hasEnvironment = Object.keys(map).length > 0
          environment = map
        } else if (existing && !typeChanged) {
          environmentCiphertext = existing.environment_ciphertext
          hasEnvironment = environmentCiphertext !== null
          environment = prevDefinition?.environment ?? {}
        } else {
          environmentCiphertext = null
          hasEnvironment = false
        }
      } else {
        if (body.environment !== undefined) {
          throw new BadRequestError('environment only applies to local MCP servers')
        }
        environmentCiphertext = null
        hasEnvironment = false
        if (body.headers !== undefined) {
          const map = body.headers === null ? {} : parseMcpStringMap(body.headers, 'headers')
          if (map === null) {
            throw new BadRequestError(
              'headers must be an object of string values without control characters (or null to clear)',
            )
          }
          const forbiddenHeader = findForbiddenMcpHeader(map)
          if (forbiddenHeader !== null) {
            throw new BadRequestError(`header "${forbiddenHeader}" is not allowed`)
          }
          headersCiphertext = sealMcpServerMap(
            map,
            orgMcpServerAad({ orgId: session.org.id, name, field: 'headers' }),
          )
          hasHeaders = Object.keys(map).length > 0
          headers = map
        } else if (existing && !typeChanged) {
          headersCiphertext = existing.headers_ciphertext
          hasHeaders = headersCiphertext !== null
          headers = prevDefinition?.headers ?? {}
        } else {
          headersCiphertext = null
          hasHeaders = false
        }
      }

      let enabled: boolean
      if (body.enabled === undefined) {
        enabled = existing ? existing.enabled === 1 : true
      } else if (typeof body.enabled === 'boolean') {
        enabled = body.enabled
      } else {
        throw new BadRequestError('enabled must be a boolean')
      }

      // Optional non-secret `.mcpb` / extension user_config metadata.
      const hasUserConfigField = Object.prototype.hasOwnProperty.call(body, 'userConfig')
      const hasDisplayNameField = Object.prototype.hasOwnProperty.call(body, 'displayName')
      const hasDescriptionField = Object.prototype.hasOwnProperty.call(body, 'description')
      const existingType: McpServerType = existing?.type === 'remote' ? 'remote' : 'local'
      const prevMeta = parseStoredMcpUserConfigMetadata(existing?.user_config_json, existingType)
      let userConfigJson: string | null
      if (hasUserConfigField || hasDisplayNameField || hasDescriptionField || typeChanged) {
        let nextFields = typeChanged ? undefined : prevMeta.userConfig
        if (hasUserConfigField) {
          if (body.userConfig === null) {
            nextFields = undefined
          } else {
            const parsedFields = parseMcpUserConfigFields(body.userConfig, type)
            if (!parsedFields.ok) throw new BadRequestError(parsedFields.error)
            nextFields = parsedFields.fields
          }
        }
        let nextDisplayName = prevMeta.displayName
        if (hasDisplayNameField) {
          if (body.displayName === null || body.displayName === '') {
            nextDisplayName = undefined
          } else if (typeof body.displayName === 'string' && !/[\x00-\x1f\x7f]/.test(body.displayName)) {
            nextDisplayName = body.displayName.trim().slice(0, 128) || undefined
          } else {
            throw new BadRequestError('displayName must be a plain string or null')
          }
        }
        let nextDescription = prevMeta.description
        if (hasDescriptionField) {
          if (body.description === null || body.description === '') {
            nextDescription = undefined
          } else if (typeof body.description === 'string' && !body.description.includes('\0')) {
            nextDescription = body.description.trim().slice(0, 512) || undefined
          } else {
            throw new BadRequestError('description must be a plain string or null')
          }
        }
        userConfigJson = serializeMcpUserConfigMetadata({
          displayName: nextDisplayName,
          description: nextDescription,
          userConfig: nextFields,
        })
      } else {
        userConfigJson = existing?.user_config_json ?? null
      }

      // Optional device permit scope & allowed devices.
      const hasDeviceScopeField = Object.prototype.hasOwnProperty.call(body, 'deviceScope')
      const hasAllowedDeviceIdsField = Object.prototype.hasOwnProperty.call(
        body,
        'allowedDeviceIds',
      )
      const prevDeviceScope = normalizeDeviceScope(existing?.device_scope)
      const nextDeviceScope: McpDeviceScope = hasDeviceScopeField
        ? parseDeviceScopeField(body.deviceScope)
        : prevDeviceScope
      let parsedAllowedDeviceIds: string[] | undefined
      if (hasAllowedDeviceIdsField) {
        parsedAllowedDeviceIds = parseRawDeviceIdList(body.allowedDeviceIds, 'allowedDeviceIds')
        if (nextDeviceScope === 'all' && parsedAllowedDeviceIds.length > 0) {
          throw new BadRequestError('allowedDeviceIds can only be set when deviceScope is "selected"')
        }
      }
      const permitsUpdating = hasDeviceScopeField || hasAllowedDeviceIdsField

      // Optional hub-hosted execution & sandbox modes (local stdio servers only).
      const hasHostingModeField = Object.prototype.hasOwnProperty.call(body, 'hostingMode')
      const hasSandboxModeField = Object.prototype.hasOwnProperty.call(body, 'sandboxMode')
      const prevHostingMode = normalizeHostingMode(existing?.hosting_mode, existingType)
      const prevSandboxMode = normalizeSandboxMode(existing?.sandbox_mode, prevHostingMode)
      const nextHostingMode: McpHostingMode = hasHostingModeField
        ? parseHostingModeField(body.hostingMode)
        : typeChanged
          ? 'device'
          : prevHostingMode
      if (nextHostingMode === 'hub' && type !== 'local') {
        throw new BadRequestError('hostingMode "hub" only applies to local stdio MCP servers')
      }
      const nextSandboxMode: McpSandboxMode = hasSandboxModeField
        ? parseSandboxModeField(body.sandboxMode)
        : nextHostingMode === 'hub'
          ? prevSandboxMode
          : 'process'
      if (nextHostingMode === 'hub') {
        const cmdCheck = validateHubHostedMcpCommand(command ?? [], {
          bundleSha256: type === 'local' ? (existing?.bundle_sha256 ?? null) : null,
        })
        if (!cmdCheck.ok) {
          throw new BadRequestError(cmdCheck.error)
        }
      }

      const nextBundleSha256 = type === 'local' ? (existing?.bundle_sha256 ?? null) : null
      const targetChanged =
        existing !== undefined &&
        (prevDefinition === null ||
          mcpServerTargetHash(prevDefinition) !==
            mcpServerTargetHash({
              type,
              command,
              url,
              environment,
              headers,
              bundleSha256: nextBundleSha256,
            }))

      const now = nowIso()
      // The definition, the consents it invalidates and the marker on
      // every delivered copy commit together, under the org lock.
      // Talking to devices can't be part of that transaction, so the
      // strip still runs afterwards -- but it's no longer the thing
      // that records the revocation, which means a crash in the gap
      // leaves flagged rows for the next retry instead of clean rows
      // holding the old target. The lock is also what a delivery in
      // flight rechecks against before it records itself, so this
      // change and that delivery can't both win.
      const stripReason = targetChanged
        ? 'the server\'s command, URL or org environment changed, so the delivered entry is for the old target'
        : existing && existing.enabled === 1 && !enabled
          ? 'the server was disabled by a workspace admin'
          : null
      const txOutcome = await withTransaction(db, async (tx) => {
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
        // The row this write was computed from, re-read under the lock.
        // A partial update carries stored fields forward, so applying
        // one computed against a definition another admin has since
        // replaced would quietly put their change back -- and the
        // target comparison above would be answering about a server
        // that no longer exists.
        const current = await tx.get<McpServerRow>(
          `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.user_config_json, s.device_scope, s.hosting_mode, s.sandbox_mode, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
             FROM mcp_servers s
             LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
            WHERE s.org_id = $1 AND s.name = $2`,
          [session.org.id, name],
        )
        const unchanged =
          (current === undefined && existing === undefined) ||
          (current !== undefined &&
            existing !== undefined &&
            current.type === existing.type &&
            current.command_json === existing.command_json &&
            current.url === existing.url &&
            current.environment_ciphertext === existing.environment_ciphertext &&
            current.headers_ciphertext === existing.headers_ciphertext &&
            current.enabled === existing.enabled &&
            (current.user_config_json ?? null) === (existing.user_config_json ?? null) &&
            normalizeDeviceScope(current.device_scope) === normalizeDeviceScope(existing.device_scope) &&
            (current.hosting_mode ?? 'device') === (existing.hosting_mode ?? 'device') &&
            (current.sandbox_mode ?? 'process') === (existing.sandbox_mode ?? 'process') &&
            (current.bundle_sha256 ?? null) === (existing.bundle_sha256 ?? null) &&
            current.updated_at === existing.updated_at)
        if (!unchanged) {
          throw new HttpError(
            409,
            'this MCP server changed while you were editing it; reload it and make the change again',
          )
        }
        let validatedDeviceIds: string[] | undefined
        if (parsedAllowedDeviceIds !== undefined) {
          validatedDeviceIds = await validateOrgPermitDeviceIds(
            tx,
            session.org.id,
            parsedAllowedDeviceIds,
          )
        }
        await tx.run(
          `INSERT INTO mcp_servers (org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, user_config_json, device_scope, hosting_mode, sandbox_mode, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
             ON CONFLICT (org_id, name) DO UPDATE
               SET type = EXCLUDED.type,
                   command_json = EXCLUDED.command_json,
                   url = EXCLUDED.url,
                   environment_ciphertext = EXCLUDED.environment_ciphertext,
                   headers_ciphertext = EXCLUDED.headers_ciphertext,
                   enabled = EXCLUDED.enabled,
                   user_config_json = EXCLUDED.user_config_json,
                   device_scope = EXCLUDED.device_scope,
                   hosting_mode = EXCLUDED.hosting_mode,
                   sandbox_mode = EXCLUDED.sandbox_mode,
                   updated_at = EXCLUDED.updated_at`,
          [
            session.org.id,
            name,
            type,
            command === null ? null : JSON.stringify(command),
            url,
            environmentCiphertext,
            headersCiphertext,
            enabled ? 1 : 0,
            userConfigJson,
            nextDeviceScope,
            nextHostingMode,
            nextSandboxMode,
            now,
            now,
          ],
        )
        let allowedDeviceIds: string[] = []
        let revokedDeliveredDeviceIds: string[] = []
        if (permitsUpdating) {
          const effectiveIds =
            nextDeviceScope === 'all'
              ? []
              : validatedDeviceIds !== undefined
                ? validatedDeviceIds
                : await loadServerPermittedDeviceIds(tx, session.org.id, name)
          const applied = await applyMcpDevicePermitsInTx(tx, {
            orgId: session.org.id,
            serverName: name,
            actorUserId: session.user.id,
            deviceScope: nextDeviceScope,
            deviceIds: effectiveIds,
            now,
          })
          allowedDeviceIds = effectiveIds
          revokedDeliveredDeviceIds = applied.revokedDeliveredDeviceIds
        } else if (nextDeviceScope === 'selected') {
          allowedDeviceIds = await loadServerPermittedDeviceIds(tx, session.org.id, name)
        }
        if (typeChanged && type !== 'local') {
          await tx.run(
            'DELETE FROM mcp_server_bundles WHERE org_id = $1 AND server_name = $2',
            [session.org.id, name],
          )
        }
        if (targetChanged) {
          // Invalidate members' personal sealed credentials and chat
          // opt-ins pinned to the old target (#42/#43), so changing the
          // type, command, URL, or the hidden org environment/headers can
          // never silently redirect existing personal secrets — or a
          // member's consent — to different code. Chat's hash check is
          // the boundary; clearing the stored choices keeps the UI honest.
          await tx.run(
            'DELETE FROM user_mcp_credentials WHERE org_id = $1 AND server_name = $2',
            [session.org.id, name],
          )
          await suspendMcpServerConsents(tx, session.org.id, name)
        }
        if (stripReason) await markMcpDeliveriesRevoked(tx, session.org.id, name, stripReason)
        const bundle = await loadBundleMeta(tx, session.org.id, name)
        return { allowedDeviceIds, revokedDeliveredDeviceIds, bundle }
      })
      // The delivered copies are the part the old code only flagged,
      // and only when they held personal credentials (#48). A device
      // entry for the old target carries the old org secrets too, and
      // disabling is what an admin does to a compromised server, so
      // both have to reach the devices and not just the hub row (#45).
      // Reachable devices lose the entry right now; the ones the hub
      // can't reach keep the marker written above, with the reason
      // sharpened to say why, and the retry on reconnect and before
      // the next run finishes the job. Selections survive a disable,
      // so re-enabling and syncing brings the same consented target
      // back.
      const deviceStrip = stripReason
        ? await stripDeliveredMcpServerEverywhere(db, session.org.id, name, stripReason)
        : txOutcome.revokedDeliveredDeviceIds.length > 0
          ? await stripDeliveredMcpServerEverywhere(
              db,
              session.org.id,
              name,
              MCP_DEVICE_NOT_PERMITTED_MESSAGE,
              txOutcome.revokedDeliveredDeviceIds,
            )
          : undefined
      hostedMcp.evictServer(session.org.id, name)
      await deps.acpSessionPool?.disposeForOrg(session.org.id)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.mcpServerSet,
        targetType: 'mcp_server',
        targetId: name,
        metadata: {
          name,
          type,
          enabled,
          hostingMode: nextHostingMode,
          sandboxMode: nextSandboxMode,
          deviceScope: nextDeviceScope,
          ...(deviceStrip
            ? {
                devicesStripped: deviceStrip.removed.length,
                devicesPending: deviceStrip.pending.length,
              }
            : {}),
        },
        ip: clientIp(request),
      })
      return reply.send({
        ...toMcpServer({
          name,
          type,
          command,
          url,
          enabled,
          hasEnvironment,
          hasHeaders,
          updatedAt: now,
          hostingMode: nextHostingMode,
          sandboxMode: nextSandboxMode,
          deviceScope: nextDeviceScope,
          allowedDeviceIds: txOutcome.allowedDeviceIds,
          bundle: txOutcome.bundle,
          ...parseStoredMcpUserConfigMetadata(userConfigJson, type),
        }),
        ...(deviceStrip ? { deviceStrip } : {}),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put(
    '/api/mcp/servers/:name/device-permits',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireMcpManager(session.role)
        const name = mcpNameParam(request)
        const body = asRecord(request.body)
        const deviceScope = parseDeviceScopeField(body.deviceScope)
        const hasDeviceIds = Object.prototype.hasOwnProperty.call(body, 'deviceIds')
        const rawDeviceIds =
          hasDeviceIds && body.deviceIds !== undefined
            ? parseRawDeviceIdList(body.deviceIds, 'deviceIds')
            : []
        if (deviceScope === 'all' && rawDeviceIds.length > 0) {
          throw new BadRequestError('deviceIds must be empty or omitted when deviceScope is "all"')
        }

        const now = nowIso()
        const txResult = await withTransaction(db, async (tx) => {
          await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
          const serverRow = await tx.get<McpServerRow>(
            `SELECT org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, user_config_json, device_scope, hosting_mode, sandbox_mode, created_at, updated_at
               FROM mcp_servers
              WHERE org_id = $1 AND name = $2`,
            [session.org.id, name],
          )
          if (!serverRow) throw new NotFoundError('no MCP server is defined with this name')
          const validatedDeviceIds =
            deviceScope === 'selected'
              ? await validateOrgPermitDeviceIds(tx, session.org.id, rawDeviceIds)
              : []
          await tx.run(
            'UPDATE mcp_servers SET device_scope = $1, updated_at = $2 WHERE org_id = $3 AND name = $4',
            [deviceScope, now, session.org.id, name],
          )
          const applied = await applyMcpDevicePermitsInTx(tx, {
            orgId: session.org.id,
            serverName: name,
            actorUserId: session.user.id,
            deviceScope,
            deviceIds: validatedDeviceIds,
            now,
          })
          const bundle = await loadBundleMeta(tx, session.org.id, name)
          return { serverRow, validatedDeviceIds, applied, bundle }
        })

        const deviceStrip =
          txResult.applied.revokedDeliveredDeviceIds.length > 0
            ? await stripDeliveredMcpServerEverywhere(
                db,
                session.org.id,
                name,
                MCP_DEVICE_NOT_PERMITTED_MESSAGE,
                txResult.applied.revokedDeliveredDeviceIds,
              )
            : undefined
        await deps.acpSessionPool?.disposeForOrg(session.org.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpServerDevicePermitsUpdate,
          targetType: 'mcp_server',
          targetId: name,
          metadata: {
            name,
            deviceScope,
            permittedCount: txResult.validatedDeviceIds.length,
            revokedSelections: txResult.applied.revokedSelectionCount,
            ...(deviceStrip
              ? {
                  devicesStripped: deviceStrip.removed.length,
                  devicesPending: deviceStrip.pending.length,
                }
              : {}),
          },
          ip: clientIp(request),
        })

        const row = txResult.serverRow
        const type: McpServerType = row.type === 'remote' ? 'remote' : 'local'
        const hostingMode = normalizeHostingMode(row.hosting_mode, type)
        return reply.send({
          ...toMcpServer({
            name: row.name,
            type,
            command: row.command_json === null ? null : parseStoredCommand(row.command_json),
            url: row.url,
            enabled: row.enabled === 1,
            hasEnvironment: row.environment_ciphertext !== null,
            hasHeaders: row.headers_ciphertext !== null,
            updatedAt: now,
            hostingMode,
            sandboxMode: normalizeSandboxMode(row.sandbox_mode, hostingMode),
            deviceScope,
            allowedDeviceIds: txResult.validatedDeviceIds,
            bundle: txResult.bundle,
            ...parseStoredMcpUserConfigMetadata(row.user_config_json, type),
          }),
          ...(deviceStrip ? { deviceStrip } : {}),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.put(
    '/api/mcp/servers/:name/bundle',
    { bodyLimit: MAX_MCPB_BODY_LIMIT_BYTES },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireMcpManager(session.role)
        const name = mcpNameParam(request)
        const body = asRecord(request.body)
        if (typeof body.archiveBase64 !== 'string' || body.archiveBase64.trim().length === 0) {
          throw new BadRequestError('archiveBase64 must be a non-empty base64 string')
        }
        const cleaned = body.archiveBase64.replace(/\s+/g, '')
        if (cleaned.length > MAX_BUNDLE_BASE64_CHARS) {
          throw new BadRequestError(
            `archive exceeds maximum size of ${MAX_MCPB_ARCHIVE_BYTES} bytes`,
          )
        }
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
          throw new BadRequestError('archiveBase64 must be valid base64')
        }
        const filename = parseBundleFilename(body.filename, name)
        const archiveBuf = Buffer.from(cleaned, 'base64')
        let validation: ReturnType<typeof validateMcpbArchiveForInstall>
        try {
          validation = validateMcpbArchiveForInstall(archiveBuf)
          const manifestJson = extractMcpbManifestFromZip(archiveBuf)
          const parsedManifest = parseMcpbManifest(manifestJson)
          if (parsedManifest.errors.length > 0) {
            throw new Error(
              `invalid manifest.json: ${parsedManifest.errors.map((e) => e.message).join('; ')}`,
            )
          }
          // Verify actual decompressed payloads do not spoof sizes or exceed 100 MiB.
          extractMcpbEntriesFromZip(archiveBuf)
        } catch (err) {
          throw new BadRequestError(err instanceof Error ? err.message : 'invalid .mcpb archive')
        }

        const now = nowIso()
        const bundleUpdateStripReason =
          'the .mcpb bundle for this server changed, so the delivered entry and personal credentials were revoked until you re-enable it'
        const txResult = await withTransaction(db, async (tx) => {
          await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
          const serverRow = await tx.get<McpServerRow>(
            `SELECT org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, user_config_json, device_scope, hosting_mode, sandbox_mode, created_at, updated_at
               FROM mcp_servers
              WHERE org_id = $1 AND name = $2`,
            [session.org.id, name],
          )
          if (!serverRow) throw new NotFoundError('no MCP server is defined with this name')
          if (serverRow.type !== 'local') {
            throw new BadRequestError('.mcpb bundles can only be attached to local MCP servers')
          }
          const prevBundle = await tx.get<{ sha256: string }>(
            'SELECT sha256 FROM mcp_server_bundles WHERE org_id = $1 AND server_name = $2',
            [session.org.id, name],
          )
          const bundleChanged = !prevBundle || prevBundle.sha256 !== validation.sha256
          await tx.run(
            `INSERT INTO mcp_server_bundles
               (org_id, server_name, sha256, size_bytes, filename, archive_data, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
             ON CONFLICT (org_id, server_name) DO UPDATE
               SET sha256 = EXCLUDED.sha256,
                   size_bytes = EXCLUDED.size_bytes,
                   filename = EXCLUDED.filename,
                   archive_data = EXCLUDED.archive_data,
                   updated_at = EXCLUDED.updated_at`,
            [
              session.org.id,
              name,
              validation.sha256,
              archiveBuf.byteLength,
              filename,
              archiveBuf,
              now,
            ],
          )
          await tx.run(
            'UPDATE mcp_servers SET updated_at = $1 WHERE org_id = $2 AND name = $3',
            [now, session.org.id, name],
          )
          if (bundleChanged) {
            // Code-swap protection (#42/#43/#45/#48): replacing or attaching a
            // bundle changes the executable payload unpacked at `${__dirname}`,
            // so invalidate personal credentials, tombstone all consents &
            // device selections, and revoke existing deliveries atomically.
            await tx.run(
              'DELETE FROM user_mcp_credentials WHERE org_id = $1 AND server_name = $2',
              [session.org.id, name],
            )
            await suspendMcpServerConsents(tx, session.org.id, name)
            await markMcpDeliveriesRevoked(tx, session.org.id, name, bundleUpdateStripReason)
          }
          const deviceScope = normalizeDeviceScope(serverRow.device_scope)
          const allowedDeviceIds =
            deviceScope === 'selected'
              ? await loadServerPermittedDeviceIds(tx, session.org.id, name)
              : []
          return {
            serverRow,
            bundleChanged,
            deviceScope,
            allowedDeviceIds,
          }
        })

        const deviceStrip = txResult.bundleChanged
          ? await stripDeliveredMcpServerEverywhere(
              db,
              session.org.id,
              name,
              bundleUpdateStripReason,
            )
          : undefined
        if (txResult.bundleChanged) {
          hostedMcp.evictServer(session.org.id, name)
        }
        await deps.acpSessionPool?.disposeForOrg(session.org.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpServerBundleUpload,
          targetType: 'mcp_server',
          targetId: name,
          metadata: {
            name,
            sha256: validation.sha256,
            sizeBytes: archiveBuf.byteLength,
            entryCount: validation.entryCount,
            filename,
            ...(deviceStrip
              ? {
                  devicesStripped: deviceStrip.removed.length,
                  devicesPending: deviceStrip.pending.length,
                }
              : {}),
          },
          ip: clientIp(request),
        })

        const row = txResult.serverRow
        const hostingMode = normalizeHostingMode(row.hosting_mode, 'local')
        return reply.send({
          ...toMcpServer({
            name: row.name,
            type: 'local',
            command: row.command_json === null ? null : parseStoredCommand(row.command_json),
            url: row.url,
            enabled: row.enabled === 1,
            hasEnvironment: row.environment_ciphertext !== null,
            hasHeaders: row.headers_ciphertext !== null,
            updatedAt: now,
            hostingMode,
            sandboxMode: normalizeSandboxMode(row.sandbox_mode, hostingMode),
            deviceScope: txResult.deviceScope,
            allowedDeviceIds: txResult.allowedDeviceIds,
            bundle: {
              sha256: validation.sha256,
              sizeBytes: archiveBuf.byteLength,
              filename,
            },
            ...parseStoredMcpUserConfigMetadata(row.user_config_json, 'local'),
          }),
          ...(deviceStrip ? { deviceStrip } : {}),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/mcp/servers/:name/bundle',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireMcpManager(session.role)
        const name = mcpNameParam(request)
        const now = nowIso()
        const bundleDeleteStripReason =
          'the .mcpb bundle for this server was removed, so the delivered entry and personal credentials were revoked'

        const txResult = await withTransaction(db, async (tx) => {
          await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
          const serverRow = await tx.get<McpServerRow>(
            `SELECT org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, user_config_json, device_scope, hosting_mode, sandbox_mode, created_at, updated_at
               FROM mcp_servers
              WHERE org_id = $1 AND name = $2`,
            [session.org.id, name],
          )
          if (!serverRow) throw new NotFoundError('no MCP server is defined with this name')
          const deleted = await tx.run(
            'DELETE FROM mcp_server_bundles WHERE org_id = $1 AND server_name = $2',
            [session.org.id, name],
          )
          await tx.run(
            'UPDATE mcp_servers SET updated_at = $1 WHERE org_id = $2 AND name = $3',
            [now, session.org.id, name],
          )
          if (deleted > 0) {
            await tx.run(
              'DELETE FROM user_mcp_credentials WHERE org_id = $1 AND server_name = $2',
              [session.org.id, name],
            )
            await suspendMcpServerConsents(tx, session.org.id, name)
            await markMcpDeliveriesRevoked(tx, session.org.id, name, bundleDeleteStripReason)
          }
          const deviceScope = normalizeDeviceScope(serverRow.device_scope)
          const allowedDeviceIds =
            deviceScope === 'selected'
              ? await loadServerPermittedDeviceIds(tx, session.org.id, name)
              : []
          return {
            serverRow,
            deleted: deleted > 0,
            deviceScope,
            allowedDeviceIds,
          }
        })

        const deviceStrip = txResult.deleted
          ? await stripDeliveredMcpServerEverywhere(
              db,
              session.org.id,
              name,
              bundleDeleteStripReason,
            )
          : undefined
        hostedMcp.evictServer(session.org.id, name)
        await deps.acpSessionPool?.disposeForOrg(session.org.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpServerBundleDelete,
          targetType: 'mcp_server',
          targetId: name,
          metadata: {
            name,
            hadBundle: txResult.deleted,
            ...(deviceStrip
              ? {
                  devicesStripped: deviceStrip.removed.length,
                  devicesPending: deviceStrip.pending.length,
                }
              : {}),
          },
          ip: clientIp(request),
        })

        const row = txResult.serverRow
        const type: McpServerType = row.type === 'remote' ? 'remote' : 'local'
        const hostingMode = normalizeHostingMode(row.hosting_mode, type)
        return reply.send({
          ...toMcpServer({
            name: row.name,
            type,
            command: row.command_json === null ? null : parseStoredCommand(row.command_json),
            url: row.url,
            enabled: row.enabled === 1,
            hasEnvironment: row.environment_ciphertext !== null,
            hasHeaders: row.headers_ciphertext !== null,
            updatedAt: now,
            hostingMode,
            sandboxMode: normalizeSandboxMode(row.sandbox_mode, hostingMode),
            deviceScope: txResult.deviceScope,
            allowedDeviceIds: txResult.allowedDeviceIds,
            bundle: null,
            ...parseStoredMcpUserConfigMetadata(row.user_config_json, type),
          }),
          ...(deviceStrip ? { deviceStrip } : {}),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete('/api/mcp/servers/:name', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireMcpManager(session.role)
      const name = mcpNameParam(request)
      // Deletion, tombstones and the delivery markers in one
      // transaction under the org lock, for the reason a target
      // change does it: the strip talks to devices and can be
      // interrupted, and a delivery already in flight has to find
      // this server gone when it rechecks.
      await withTransaction(db, async (tx) => {
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
        const removed = await tx.run(
          'DELETE FROM mcp_servers WHERE org_id = $1 AND name = $2',
          [session.org.id, name],
        )
        if (removed === 0) throw new NotFoundError('no MCP server is defined with this name')
        // A later definition reusing the name must not inherit opt-ins (#42).
        await suspendMcpServerConsents(tx, session.org.id, name)
        await markMcpDeliveriesRevoked(tx, session.org.id, name, 'the server definition was deleted')
      })
      // Reachable devices lose the entry now; the rest keep a delivery
      // row marked stale, which is what lets the retry — and the
      // Providers tab's Remove — still find it (#45/#48).
      const deviceStrip = await stripDeliveredMcpServerEverywhere(
        db,
        session.org.id,
        name,
        'the server definition was deleted',
      )
      hostedMcp.evictServer(session.org.id, name)
      await deps.acpSessionPool?.disposeForOrg(session.org.id)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.mcpServerDelete,
        targetType: 'mcp_server',
        targetId: name,
        metadata: {
          name,
          devicesStripped: deviceStrip.removed.length,
          devicesPending: deviceStrip.pending.length,
        },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, name, deviceStrip })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/devices/:deviceId/mcp', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const deviceId = deviceIdParam(request)
      // Per-user isolation: a device's MCP delivery state is owner or full-grant.
      const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
      return reply.send({
        deviceId: device.id,
        servers: await deviceMcpStatuses(db, session.org.id, device.id),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * `PUT /api/devices/:deviceId/mcp/selection` — one deliberate
   * checkbox for one device (#45). The body is a delta
   * (`{ name, selected }`), never the whole list, for the reason
   * conversation toggles name their change: a stale tab must not be
   * able to re-consent a server an admin repointed after the tab
   * loaded. Selecting binds the name to the target as it stands right
   * now, which also clears a tombstone — the owner saw it switched off
   * and switched this exact server back on.
   *
   * Choosing doesn't write to the device. Sync is the reconcile step,
   * and keeping the two apart means an owner can set up a device that's
   * currently off, then sync it when it's back. The answer is the fresh
   * status, so the UI doesn't have to guess what the delta did.
   */
  app.put(
    '/api/devices/:deviceId/mcp/selection',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const deviceId = deviceIdParam(request)
        const device = await loadOwnedDeviceRow(db, session.org.id, session.user.id, deviceId)
        assertDeviceConnected(device)
        await assertLocalDeviceAllowed(db, device, session.user.id)
        if (device.kind !== 'open-terminal') {
          throw new BadRequestError(LOCAL_DEVICE_SYNC_REFUSED)
        }
        const change = parseMcpSelectionChange(request.body)
        if (!change) {
          throw new BadRequestError(
            'body must be { "name": "<mcp server name>", "selected": true | false }',
          )
        }
        // Under the org lock, from a fresh selection, with the
        // consent resolved in the same transaction. Resolving it
        // first and writing afterwards is how a server deleted in
        // the gap came back as a live choice nobody could switch off.
        await mutateDeviceMcpSelection(db, session.org.id, device.id, async (tx, selection) => {
          let consent = null
          if (change.selected) {
            const serverRow = await tx.get<{ name: string; device_scope: string | null }>(
              'SELECT name, device_scope FROM mcp_servers WHERE org_id = $1 AND name = $2',
              [session.org.id, change.name],
            )
            if (!serverRow) {
              throw new NotFoundError('no MCP server is defined with this name')
            }
            const permitted = await isDevicePermittedForServer(
              tx,
              session.org.id,
              change.name,
              serverRow.device_scope,
              device.id,
            )
            if (!permitted) {
              throw new ForbiddenError(MCP_DEVICE_NOT_PERMITTED_MESSAGE)
            }
            const [current] = await currentMcpServerConsents(tx, session.org.id, [change.name])
            if (!current) {
              throw new HttpError(502, 'the stored secrets for this MCP server cannot be decrypted')
            }
            consent = current
          }
          const before = selection.find((entry) => entry.name === change.name)
          const wasLive = Boolean(before && !before.suspended)
          // A changed choice flags the copy already on the device.
          // Deselecting used to flag nothing at all, so the row stayed
          // clean, the pre-run check had nothing to look at, and the
          // next run loaded the server the owner had just switched
          // off -- plaintext secrets and all. Selecting flags it too
          // when the choice is new, because the hub can't prove a
          // copy delivered under some earlier choice (or before
          // selection existed) holds today's credentials; the retry
          // re-delivers what they actually chose. Re-selecting the
          // identical live target changes nothing and flags nothing.
          const changed = change.selected
            ? !wasLive || before?.targetSha256 !== consent?.targetSha256
            : true
          if (changed) {
            await markMcpDeliveryStale(
              tx,
              session.org.id,
              device.id,
              change.name,
              change.selected
                ? 'this server was newly selected for this device, so the copy already there has to be re-delivered before it runs'
                : 'this server is no longer selected for this device',
            )
          }
          return { selection: applyMcpSelectionChange(selection, change, consent), result: undefined }
        })
        await deps.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        return reply.send({
          deviceId: device.id,
          servers: await deviceMcpStatuses(db, session.org.id, device.id),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * `POST /api/devices/:deviceId/mcp/:name/deliver` — write a hub-managed
   * MCP server into an `open-terminal` device's OpenCode config
   * (`src/device/mcp.ts`), so remote runs on that device can use it.
   * Owners/admins only.
   *
   * Preconditions fail before the device is touched: a missing/foreign
   * device is 404, a non-remote device is 400, a server with no definition
   * is 404, and sealed secrets that cannot be decrypted are a 502. When
   * the device already holds its own server for the name the answer is 409
   * and nothing is written — unless the on-device entry is the one this org
   * previously delivered, which is the update case (the stored delivery
   * row's hash says so). The secrets are decrypted in memory for this call
   * only; the delivery row stores only a keyed hash of it, and the audit
   * event carries only the name and device.
   *
   * `?force=true` is the hub-wins override (docs/providers-models.md):
   * the device-owned entry is replaced (a deprecated direct `mcp.<name>`
   * entry is removed so the delivered entry is the one that takes
   * effect), the delivery row is rewritten with the new entry's hash,
   * and the audit event records `forced: true`. A config the hub
   * cannot parse still fails 422.
   */
  app.post(
    '/api/devices/:deviceId/mcp/:name/deliver',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireMcpManager(session.role)
        const deviceId = deviceIdParam(request)
        const name = mcpNameParam(request)
        const device = await loadMcpDevice(db, session.org.id, session.user.id, deviceId)
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) throw new HttpError(400, 'device has no baseUrl configured')
        const row = await db.get<McpServerRow>(
          `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.device_scope, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
             FROM mcp_servers s
             LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
            WHERE s.org_id = $1 AND s.name = $2`,
          [session.org.id, name],
        )
        if (!row) throw new NotFoundError('no MCP server is defined with this name')
        if (
          !(await isDevicePermittedForServer(
            db,
            session.org.id,
            name,
            row.device_scope,
            device.id,
          ))
        ) {
          throw new ForbiddenError(MCP_DEVICE_NOT_PERMITTED_MESSAGE)
        }
        if (row.enabled !== 1) {
          // Delivering a disabled server used to be the documented way
          // to turn it off on a device, and it left the plaintext
          // secrets in the config (#45). Disabling strips reachable
          // devices now, so there's no honest reason to write a
          // disabled entry anywhere.
          throw new HttpError(
            409,
            'this MCP server is disabled, so the hub won\'t write it to a device; enable it first, or remove the delivered copy instead',
          )
        }
        const baseDefinition = openMcpServerDefinition(row)
        if (baseDefinition === null) {
          throw new HttpError(
            502,
            'the stored secrets for this MCP server cannot be decrypted',
          )
        }
        await maybeUpgradeOrgMcpServerAad(db, row, baseDefinition)
        // Revalidate the stored definition fail-closed before the device
        // is touched (#44) — including rows that predate validation.
        await assertRemoteMcpServerAllowed(baseDefinition, {
          ...(deps.mcpDnsLookup ? { lookup: deps.mcpDnsLookup } : {}),
        })
        const userCred = await db.get<UserMcpCredentialRow>(
          `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
             FROM user_mcp_credentials
            WHERE org_id = $1 AND user_id = $2 AND server_name = $3`,
          [session.org.id, session.user.id, name],
        )
        const definition = mergeUserMcpCredentials(baseDefinition, userCred)
        if (definition === null) {
          throw new HttpError(
            502,
            'your stored personal credentials for this MCP server cannot be decrypted',
          )
        }
        if (userCred) {
          await maybeUpgradeUserMcpCredentialAad(db, userCred)
        }
        const hasPersonalCreds = Boolean(
          userCred &&
            userMcpCredentialsPinnedTo(userCred, baseDefinition) &&
            (userCred.environment_ciphertext !== null || userCred.headers_ciphertext !== null),
        )
        const entry = buildDeviceMcpServerConfig(definition)
        const bundle =
          definition.type === 'local' ? await loadBundlePayload(db, session.org.id, name) : null
        const existing = await db.get<DeviceMcpServerRow>(
          `SELECT org_id, device_id, name, type, config_sha256, enabled, delivered_at, updated_at
             FROM device_mcp_servers
            WHERE org_id = $1 AND device_id = $2 AND name = $3`,
          [session.org.id, device.id, name],
        )
        const force = forceRequested(request)
        let delivered: Awaited<ReturnType<typeof deliverMcpServerToDevice>>
        try {
          delivered = await deliverMcpServerToDevice(
            config,
            name,
            entry,
            existing?.config_sha256 ?? null,
            { force, bundle },
          )
        } catch (err) {
          if (err instanceof DeviceMcpConfigError) {
            throw new HttpError(422, err.message)
          }
          if (err instanceof OpenTerminalRequestError) {
            return sendMcpError(reply, err, 'MCP delivery')
          }
          throw err
        }
        if (delivered.status === 'already-present') {
          throw new HttpError(
            409,
            `device already has its own MCP server named ${name}; remove it on the device before delivering the hub server, or force delivery to overwrite it`,
          )
        }
        const now = nowIso()
        const hash = delivered.deliveredHash
        // Recheck under the org lock before recording anything. The
        // device write took as long as it took, and an admin disabling
        // or repointing this server in that window must not be undone
        // by a clean delivery row landing afterwards -- least of all
        // a first delivery, which the strip had no row to find.
        const revokedReason = await withTransaction(db, async (tx) => {
          await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
          const reason = await mcpDeliveryRevokedReason(tx, {
            orgId: session.org.id,
            userId: session.user.id,
            deviceId: device.id,
            name,
            targetSha256: mcpServerTargetHash(baseDefinition),
            entryHash: hash,
            requireSelection: false,
            extensionDir: delivered.extensionDir,
            bundleSha256: bundle?.sha256 ?? null,
          })
          await recordMcpDelivery(tx, {
            orgId: session.org.id,
            deviceId: device.id,
            name,
            type: definition.type,
            hash,
            hasPersonalCreds,
            revokedReason: reason,
          })
          if (!reason) {
            // An explicit delivery is the owner choosing this server for
            // this device, so record the selection too — otherwise the
            // next sync would reconcile the entry straight back off (#45).
            // From the row as it stands under the lock, so this can't
            // write back a snapshot taken before somebody else's toggle.
            const selection = await loadDeviceMcpSelection(tx, session.org.id, device.id)
            await saveDeviceMcpSelection(
              tx,
              session.org.id,
              device.id,
              applyMcpSelectionChange(selection, { name, selected: true }, {
                name,
                targetSha256: mcpServerTargetHash(baseDefinition),
              }),
            )
          }
          return reason
        })
        if (revokedReason) {
          await withdrawRevokedMcpDelivery(db, {
            orgId: session.org.id,
            deviceId: device.id,
            name,
            hash,
            config,
          })
          throw new HttpError(
            409,
            `${revokedReason}, so the hub didn't keep the entry it had just written; sync the device to see where it stands`,
          )
        }
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpServerDeliver,
          targetType: 'mcp_server',
          targetId: name,
          metadata: { name, deviceId: device.id, ...(force ? { forced: true } : {}) },
          ip: clientIp(request),
        })
        await deps.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        const body: McpDelivery = {
          deviceId: device.id,
          name,
          enabled: definition.enabled,
          deliveredAt: now,
        }
        return reply.send(body)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * `DELETE /api/devices/:deviceId/mcp/:name/deliver` — remove a previously
   * delivered MCP server from the device's OpenCode config. Owners/admins
   * only; 404 when nothing was delivered to this device for the name. When
   * the on-device entry changed since delivery (the device user replaced
   * it meanwhile) the answer is 409 and the device file is left alone —
   * the hub never deletes a server it did not deliver. When the device file
   * already holds no entry for the name the row is still cleared and the
   * answer reports `removed: false`.
   *
   * `?force=true` is the hub-wins override: a changed entry is deleted
   * anyway and the delivery row cleared. The audit event records
   * `forced: true`.
   */
  app.delete(
    '/api/devices/:deviceId/mcp/:name/deliver',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireMcpManager(session.role)
        const deviceId = deviceIdParam(request)
        const name = mcpNameParam(request)
        const device = await loadMcpDevice(db, session.org.id, session.user.id, deviceId)
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) throw new HttpError(400, 'device has no baseUrl configured')
        const existing = await db.get<DeviceMcpServerRow>(
          `SELECT org_id, device_id, name, type, config_sha256, enabled, delivered_at, updated_at
             FROM device_mcp_servers
            WHERE org_id = $1 AND device_id = $2 AND name = $3`,
          [session.org.id, device.id, name],
        )
        if (!existing) {
          throw new NotFoundError(
            'no MCP server has been delivered to this device with this name',
          )
        }
        const force = forceRequested(request)
        let removal: { status: 'removed' | 'absent' | 'changed'; overrode?: boolean }
        try {
          removal = await removeDeliveredMcpServerFromDevice(
            config,
            name,
            existing.config_sha256,
            { force },
          )
        } catch (err) {
          if (err instanceof DeviceMcpConfigError) {
            throw new HttpError(422, err.message)
          }
          if (err instanceof OpenTerminalRequestError) {
            return sendMcpError(reply, err, 'MCP removal')
          }
          throw err
        }
        if (removal.status === 'changed') {
          throw new HttpError(
            409,
            `the MCP server ${name} on the device changed since delivery; remove it on the device instead, or force removal to delete it anyway and clear the delivery record`,
          )
        }
        await db.run(
          'DELETE FROM device_mcp_servers WHERE org_id = $1 AND device_id = $2 AND name = $3 AND config_sha256 = $4',
          [session.org.id, device.id, name, existing.config_sha256],
        )
        // Removing by hand is also deselecting; leaving the choice in
        // place would let the next sync put the server right back. A
        // delivery that landed while this removal was in flight gets
        // the revoked marker in the same transaction.
        await mutateDeviceMcpSelection(db, session.org.id, device.id, async (tx, selection) => {
          await markMcpDeliveryStale(
            tx,
            session.org.id,
            device.id,
            name,
            'this server is no longer selected for this device',
          )
          return {
            selection: applyMcpSelectionChange(selection, { name, selected: false }, null),
            result: undefined,
          }
        })
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpServerUndeliver,
          targetType: 'mcp_server',
          targetId: name,
          metadata: { name, deviceId: device.id, ...(force ? { forced: true } : {}) },
          ip: clientIp(request),
        })
        await deps.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        return reply.send({
          ok: true,
          deviceId: device.id,
          name,
          removed: removal.status === 'removed',
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * `POST /api/devices/:deviceId/mcp/sync` — reconcile one
   * `open-terminal` device with the servers its owner selected for it
   * (#45). Any org member may sync their own device; their personal
   * sealed credentials merge on top of the org defaults.
   *
   * Reconcile is the whole point, and it's what the old sync didn't do.
   * That one bundled every enabled org server onto the device and never
   * took anything off, so disabling a compromised server and syncing
   * again left the old entry — plaintext secrets included — loadable in
   * OpenCode's config no matter what the conversation picker said. This
   * one delivers the selected servers that are still enabled and still
   * point at the target the owner chose, and removes every other
   * hub-delivered entry: disabled, deleted, deselected, or suspended by
   * a target change. An entry the device user changed by hand isn't
   * deleted behind their back — it's reported as skipped and marked
   * stale, and `?force=true` is the owner's explicit override.
   *
   * A local device is refused outright (#46) instead of getting a
   * success count for work nobody did. See
   * {@link LOCAL_DEVICE_SYNC_REFUSED} for why writing the hub host's
   * config isn't the alternative.
   */
  app.post(
    '/api/devices/:deviceId/mcp/sync',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const deviceId = deviceIdParam(request)
        const device = await loadOwnedDeviceRow(db, session.org.id, session.user.id, deviceId)
        assertDeviceConnected(device)
        await assertLocalDeviceAllowed(db, device, session.user.id)
        if (device.kind !== 'open-terminal') {
          throw new BadRequestError(LOCAL_DEVICE_SYNC_REFUSED)
        }
        const otConfig = parseOpenTerminalConfig(device.config_json)
        if (!otConfig) throw new HttpError(400, 'device has no baseUrl configured')

        const outcome = await reconcileDeviceMcpServers(db, {
          orgId: session.org.id,
          userId: session.user.id,
          deviceId: device.id,
          config: otConfig,
          force: forceRequested(request),
          deps,
        })

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpDeviceSync,
          targetType: 'device',
          targetId: device.id,
          metadata: {
            deviceId: device.id,
            kind: device.kind,
            syncedCount: outcome.synced.length,
            removedCount: outcome.removed.length,
            skippedCount: outcome.skipped.length,
            failedCount: outcome.failed.length,
          },
          ip: clientIp(request),
        })
        await deps.acpSessionPool?.disposeForDevice(session.org.id, device.id)

        const result: McpSyncResult = { deviceId: device.id, kind: 'open-terminal', ...outcome }
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * Connect once from the computer that would run the server, and report its
   * tools or why it failed. The same gates as turning it on, but nothing is
   * selected, delivered or stored.
   */
  app.post(
    '/api/devices/:deviceId/mcp/servers/:name/check',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'mcp.server.check', session.user.id)) return reply
        const deviceId = deviceIdParam(request)
        const name = mcpNameParam(request)
        const device = await loadOwnedDeviceRow(db, session.org.id, session.user.id, deviceId)
        assertDeviceConnected(device)
        await assertLocalDeviceAllowed(db, device, session.user.id)

        const row = await db.get<McpServerRow>(
          `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.device_scope, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
             FROM mcp_servers s
             LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
            WHERE s.org_id = $1 AND s.name = $2`,
          [session.org.id, name],
        )
        if (!row) throw new NotFoundError('no MCP server is defined with this name')
        if (row.enabled !== 1) throw new HttpError(409, 'this MCP server is disabled by a workspace admin')
        const onDevice = device.kind === 'open-terminal'
        if (onDevice) {
          if (!(await isDevicePermittedForServer(db, session.org.id, name, row.device_scope, device.id))) {
            throw new ForbiddenError(MCP_DEVICE_NOT_PERMITTED_MESSAGE)
          }
        } else {
          const unavailable = hubLocalMcpUnavailableReason({ ...row, enabled: true })
          if (unavailable) throw new HttpError(409, unavailable)
        }
        if (row.bundle_sha256) {
          throw new HttpError(409, 'Check can\'t run servers added from a file yet. Turn it on and try it in a chat.')
        }
        const base = openMcpServerDefinition(row)
        if (!base) throw new HttpError(502, 'the stored secrets for this MCP server cannot be decrypted')
        const credRow = await db.get<UserMcpCredentialRow>(
          `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
             FROM user_mcp_credentials
            WHERE org_id = $1 AND user_id = $2 AND server_name = $3`,
          [session.org.id, session.user.id, name],
        )
        const definition = mergeUserMcpCredentials(base, credRow)
        if (!definition) throw new HttpError(502, 'your stored personal credentials cannot be decrypted')
        const lookup = deps.mcpDnsLookup ? { lookup: deps.mcpDnsLookup } : {}
        await assertRemoteMcpServerAllowed(definition, lookup)

        let where: Parameters<typeof checkMcpServer>[1]
        if (onDevice) {
          const config = parseOpenTerminalConfig(device.config_json)
          if (!config) throw new HttpError(400, 'device has no baseUrl configured')
          where = { device: config }
        } else {
          where = { hub: true, allowPrivate: process.env[MCP_ALLOW_PRIVATE_ENV] === '1', ...lookup }
        }
        const result = await checkMcpServer(definition, where)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpServerCheck,
          targetType: 'device',
          targetId: device.id,
          metadata: { name, deviceId: device.id, ok: result.ok, toolCount: result.tools.length },
          ip: clientIp(request),
        })
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * `POST /api/devices/:deviceId/mcp/servers/:name/enable` — one-click member
   * enable for an approved org MCP server / `.mcpb` extension on an owned
   * `open-terminal` device:
   *  1. Optionally validates & seals the caller's personal `user_mcp_credentials`
   *     (accepting `values` mapped via declared `userConfig`, or `environment` /
   *     `headers` directly).
   *  2. Binds consent (`targetSha256`) and selects the server for the owned device
   *     atomically under the org lock.
   *  3. Delivers/syncs it onto the `open-terminal` device via `reconcileDeviceMcpServers`.
   */
  app.post(
    '/api/devices/:deviceId/mcp/servers/:name/enable',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const deviceId = deviceIdParam(request)
        const name = mcpNameParam(request)
        const device = await loadOwnedDeviceRow(db, session.org.id, session.user.id, deviceId)
        assertDeviceConnected(device)
        await assertLocalDeviceAllowed(db, device, session.user.id)
        if (device.kind !== 'open-terminal') {
          throw new BadRequestError(LOCAL_DEVICE_SYNC_REFUSED)
        }
        const otConfig = parseOpenTerminalConfig(device.config_json)
        if (!otConfig) throw new HttpError(400, 'device has no baseUrl configured')

        const orgServer = await db.get<McpServerRow>(
          `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.user_config_json, s.device_scope, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
             FROM mcp_servers s
             LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
            WHERE s.org_id = $1 AND s.name = $2`,
          [session.org.id, name],
        )
        if (!orgServer) throw new NotFoundError('no MCP server is defined with this name')
        if (
          !(await isDevicePermittedForServer(
            db,
            session.org.id,
            name,
            orgServer.device_scope,
            device.id,
          ))
        ) {
          throw new ForbiddenError(MCP_DEVICE_NOT_PERMITTED_MESSAGE)
        }
        if (orgServer.enabled !== 1) {
          throw new HttpError(409, 'this MCP server is disabled by a workspace admin')
        }
        const orgDefinition = openMcpServerDefinition(orgServer)
        if (orgDefinition === null) {
          throw new HttpError(502, 'the stored secrets for this MCP server cannot be decrypted')
        }
        await assertRemoteMcpServerAllowed(orgDefinition, {
          ...(deps.mcpDnsLookup ? { lookup: deps.mcpDnsLookup } : {}),
        })
        const definitionSha256 = mcpServerTargetHash(orgDefinition)
        const serverType: McpServerType = orgServer.type === 'remote' ? 'remote' : 'local'
        const meta = parseStoredMcpUserConfigMetadata(orgServer.user_config_json, serverType)
        const declaredFields = meta.userConfig ?? []

        const body = asRecord(request.body)
        const hasEnvField = Object.prototype.hasOwnProperty.call(body, 'environment')
        const hasHeadersField = Object.prototype.hasOwnProperty.call(body, 'headers')
        const hasValuesField = Object.prototype.hasOwnProperty.call(body, 'values')

        if (serverType === 'local' && hasHeadersField) {
          throw new BadRequestError('headers only apply to remote MCP servers')
        }
        if (serverType === 'remote' && hasEnvField) {
          throw new BadRequestError('environment only applies to local MCP servers')
        }

        const existingCred = await db.get<UserMcpCredentialRow>(
          `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
             FROM user_mcp_credentials
            WHERE org_id = $1 AND user_id = $2 AND server_name = $3`,
          [session.org.id, session.user.id, name],
        )
        const pinnedCred =
          existingCred && userMcpCredentialsPinnedTo(existingCred, orgDefinition)
            ? existingCred
            : undefined
        let existingPlainMap: Record<string, string> = {}
        if (pinnedCred) {
          const opened = openMcpServerMap(
            serverType === 'local'
              ? pinnedCred.environment_ciphertext
              : pinnedCred.headers_ciphertext,
            userMcpCredentialAad({
              orgId: session.org.id,
              userId: session.user.id,
              serverName: name,
              field: serverType === 'local' ? 'environment' : 'headers',
            }),
            process.env,
            serverType === 'local' ? 'environment' : 'headers',
          )
          if (opened === null) {
            throw new HttpError(
              502,
              'your stored personal credentials for this MCP server cannot be decrypted',
            )
          }
          existingPlainMap = opened
        }

        const mapKind = serverType === 'local' ? 'environment' : 'headers'
        let submittedMap: Record<string, string> | null = null
        let mergeWithExisting = false

        if (serverType === 'local' && hasEnvField && body.environment !== undefined) {
          if (body.environment !== null) {
            const parsed = parseMcpStringMap(body.environment, 'environment')
            if (parsed === null) throw new BadRequestError('environment must be a string map')
            submittedMap = parsed
          }
        } else if (serverType === 'remote' && hasHeadersField && body.headers !== undefined) {
          if (body.headers !== null) {
            const parsed = parseMcpStringMap(body.headers, 'headers')
            if (parsed === null) {
              throw new BadRequestError('headers must be a string map without control characters')
            }
            submittedMap = parsed
          }
        } else if (hasValuesField && body.values !== undefined && body.values !== null) {
          const parsedValues = parseMcpStringMap(body.values, mapKind)
          if (parsedValues === null) {
            throw new BadRequestError('values must be a string map')
          }
          const fieldByKey = new Map(declaredFields.map((f) => [f.key, f]))
          const mappedEntries: Array<[string, string]> = []
          for (const [rawKey, rawVal] of Object.entries(parsedValues)) {
            if (rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') {
              throw new BadRequestError(`invalid credential key "${rawKey}"`)
            }
            const field = fieldByKey.get(rawKey)
            const targetKey = field?.targetKey ?? rawKey
            if (rawVal.trim().length === 0) continue
            mappedEntries.push([targetKey, rawVal])
          }
          if (mappedEntries.length > 0) {
            submittedMap = Object.fromEntries(mappedEntries)
            mergeWithExisting = true
          }
        }

        let effectiveMap: Record<string, string> = existingPlainMap
        let credentialsToSeal: Record<string, string> | null = null
        if (submittedMap && Object.keys(submittedMap).length > 0) {
          const mergedCandidate = mergeWithExisting
            ? Object.fromEntries([...Object.entries(existingPlainMap), ...Object.entries(submittedMap)])
            : submittedMap
          const candidateMap = parseMcpStringMap(mergedCandidate, mapKind)
          if (candidateMap === null) {
            throw new BadRequestError(
              `${mapKind} exceeds maximum allowed entries or contains invalid characters`,
            )
          }
          if (serverType === 'local') {
            const forbiddenEnv = findForbiddenUserMcpEnvKey(candidateMap)
            if (forbiddenEnv !== null) {
              throw new BadRequestError(
                `environment variable "${forbiddenEnv}" is not allowed in personal MCP credentials`,
              )
            }
          } else {
            const forbiddenHeader = findForbiddenMcpHeader(candidateMap)
            if (forbiddenHeader !== null) {
              throw new BadRequestError(`header "${forbiddenHeader}" is not allowed`)
            }
          }
          effectiveMap = candidateMap
          credentialsToSeal = candidateMap
        }

        // Enforce required declared user_config fields unless already saved or present in org defaults.
        for (const field of declaredFields) {
          if (!field.required) continue
          const targetKey = field.targetKey ?? field.key
          const hasUserValue =
            Object.prototype.hasOwnProperty.call(effectiveMap, targetKey) &&
            effectiveMap[targetKey]!.trim().length > 0
          const orgMap = serverType === 'local' ? orgDefinition.environment : orgDefinition.headers
          const hasOrgDefault =
            Object.prototype.hasOwnProperty.call(orgMap, targetKey) &&
            orgMap[targetKey]!.trim().length > 0
          if (!hasUserValue && !hasOrgDefault) {
            throw new BadRequestError(
              `required personal configuration field "${field.label}" (${targetKey}) is missing`,
            )
          }
        }

        let envCiphertext: string | null = null
        let headersCiphertext: string | null = null
        const credentialsSaved = credentialsToSeal !== null
        if (credentialsToSeal) {
          const sealed = sealMcpServerMap(
            credentialsToSeal,
            userMcpCredentialAad({
              orgId: session.org.id,
              userId: session.user.id,
              serverName: name,
              field: mapKind,
            }),
          )
          if (serverType === 'local') envCiphertext = sealed
          else headersCiphertext = sealed
        }

        const now = nowIso()
        await withTransaction(db, async (tx) => {
          await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
          const current = await tx.get<McpServerRow>(
            `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.device_scope, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
               FROM mcp_servers s
               LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
              WHERE s.org_id = $1 AND s.name = $2`,
            [session.org.id, name],
          )
          const currentDefinition = current ? openMcpServerDefinition(current) : null
          if (
            !current ||
            current.enabled !== 1 ||
            !currentDefinition ||
            mcpServerTargetHash(currentDefinition) !== definitionSha256
          ) {
            throw new HttpError(
              409,
              'this MCP server changed or was disabled while enabling it; reload and try again',
            )
          }
          if (
            !(await isDevicePermittedForServer(
              tx,
              session.org.id,
              name,
              current.device_scope,
              device.id,
            ))
          ) {
            throw new ForbiddenError(MCP_DEVICE_NOT_PERMITTED_MESSAGE)
          }
          if (credentialsSaved) {
            await tx.run(
              `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7)
               ON CONFLICT (org_id, user_id, server_name) DO UPDATE
                 SET environment_ciphertext = EXCLUDED.environment_ciphertext,
                     headers_ciphertext = EXCLUDED.headers_ciphertext,
                     definition_sha256 = EXCLUDED.definition_sha256,
                     updated_at = EXCLUDED.updated_at`,
              [session.org.id, session.user.id, name, envCiphertext, headersCiphertext, definitionSha256, now],
            )
            await markMcpDeliveriesRevoked(
              tx,
              session.org.id,
              name,
              'your personal credentials for this server changed, so the delivered entry holds the old ones',
              session.user.id,
            )
          }
          const selection = await loadDeviceMcpSelection(tx, session.org.id, device.id)
          const before = selection.find((entry) => entry.name === name)
          const wasLive = Boolean(before && !before.suspended && before.targetSha256 === definitionSha256)
          if (!wasLive) {
            await markMcpDeliveryStale(
              tx,
              session.org.id,
              device.id,
              name,
              'this server was newly selected for this device, so the copy already there has to be re-delivered before it runs',
            )
          }
          await saveDeviceMcpSelection(
            tx,
            session.org.id,
            device.id,
            applyMcpSelectionChange(selection, { name, selected: true }, {
              name,
              targetSha256: definitionSha256,
            }),
          )
        })

        const outcome = await reconcileDeviceMcpServers(db, {
          orgId: session.org.id,
          userId: session.user.id,
          deviceId: device.id,
          config: otConfig,
          force: forceRequested(request) || body.force === true,
          deps,
        })

        if (credentialsSaved) {
          await writeAudit(db, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.mcpUserCredentialSet,
            targetType: 'mcp_server',
            targetId: name,
            metadata: {
              name,
              hasEnvironment: envCiphertext !== null,
              hasHeaders: headersCiphertext !== null,
              via: 'device_enable',
            },
            ip: clientIp(request),
          })
        }
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpDeviceSync,
          targetType: 'device',
          targetId: device.id,
          metadata: {
            deviceId: device.id,
            kind: device.kind,
            serverName: name,
            syncedCount: outcome.synced.length,
            removedCount: outcome.removed.length,
            skippedCount: outcome.skipped.length,
            failedCount: outcome.failed.length,
          },
          ip: clientIp(request),
        })
        await deps.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        if (credentialsSaved) {
          await deps.acpSessionPool?.disposeForUser(session.org.id, session.user.id)
        }

        const servers = await deviceMcpStatuses(db, session.org.id, device.id)
        const thisStatus = servers.find((s) => s.name === name)
        const sync: McpSyncResult = { deviceId: device.id, kind: 'open-terminal', ...outcome }
        const responseBody: McpExtensionEnableResult = {
          ok: true,
          deviceId: device.id,
          name,
          selected: Boolean(thisStatus?.selected),
          delivered: Boolean(
            outcome.synced.includes(name) ||
              (thisStatus?.delivered && !thisStatus.credentialsStale),
          ),
          credentialsSaved,
          sync,
          servers,
        }
        return reply.send(responseBody)
      } catch (err) {
        if (err instanceof InstanceSecretKeyMissingError) {
          return reply.code(503).send({ error: err.message })
        }
        return sendError(reply, err)
      }
    },
  )

  /* --------------------------------------- per-user MCP credentials (#13) -- */

  app.get(
    '/api/account/mcp-credentials',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const rows = await db.all<UserMcpCredentialRow>(
          `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, updated_at
             FROM user_mcp_credentials
            WHERE org_id = $1 AND user_id = $2
            ORDER BY server_name ASC`,
          [session.org.id, session.user.id],
        )
        const out: UserMcpCredentialSummary[] = rows.map((row) => ({
          serverName: row.server_name,
          hasEnvironment: row.environment_ciphertext !== null,
          hasHeaders: row.headers_ciphertext !== null,
          updatedAt: row.updated_at,
        }))
        return reply.send(out)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.put(
    '/api/account/mcp-credentials/:name',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const name = mcpNameParam(request)
        const orgServer = await db.get<McpServerRow>(
          `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.device_scope, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
             FROM mcp_servers s
             LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
            WHERE s.org_id = $1 AND s.name = $2`,
          [session.org.id, name],
        )
        if (!orgServer) throw new NotFoundError('no org MCP server is defined with this name')
        // Pin to the full target, hidden org environment included (#43).
        // The hash is an HMAC, so pinning exposes none of it to the member.
        const orgDefinition = openMcpServerDefinition(orgServer)
        if (orgDefinition === null) {
          throw new HttpError(502, 'the stored secrets for this MCP server cannot be decrypted')
        }
        const definitionSha256 = mcpServerTargetHash(orgDefinition)

        const body = asRecord(request.body)
        const hasEnvField = Object.prototype.hasOwnProperty.call(body, 'environment')
        const hasHeadersField = Object.prototype.hasOwnProperty.call(body, 'headers')
        if (!hasEnvField && !hasHeadersField) {
          throw new BadRequestError('environment or headers is required')
        }
        if (orgServer.type === 'local' && hasHeadersField) {
          throw new BadRequestError('headers only apply to remote MCP servers')
        }
        if (orgServer.type === 'remote' && hasEnvField) {
          throw new BadRequestError('environment only applies to local MCP servers')
        }

        const existing = await db.get<UserMcpCredentialRow>(
          `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
             FROM user_mcp_credentials
            WHERE org_id = $1 AND user_id = $2 AND server_name = $3`,
          [session.org.id, session.user.id, name],
        )

        // A field the member didn't resend may only ride along while
        // the stored pin still names this exact target (#59). Phase 1
        // made a NULL or stale pin merge nothing, but a partial update
        // quietly undid that: change only the environment and the old
        // headers — entered for a target nobody can name any more, or
        // for one an admin has since repointed — got repinned to
        // today's target and delivered to it. Carried fields from an
        // unpinned row are dropped instead, so re-entering a secret is
        // the only way to consent to where it goes.
        const carried = existing && userMcpCredentialsPinnedTo(existing, orgDefinition) ? existing : undefined
        let envCiphertext = orgServer.type === 'local' ? (carried?.environment_ciphertext ?? null) : null
        if (hasEnvField) {
          if (body.environment === null) {
            envCiphertext = null
          } else {
            const parsed = parseMcpStringMap(body.environment, 'environment')
            if (parsed === null) throw new BadRequestError('environment must be a string map')
            const forbiddenEnv = findForbiddenUserMcpEnvKey(parsed)
            if (forbiddenEnv !== null) {
              throw new BadRequestError(
                `environment variable "${forbiddenEnv}" is not allowed in personal MCP credentials`,
              )
            }
            envCiphertext = sealMcpServerMap(
              parsed,
              userMcpCredentialAad({
                orgId: session.org.id,
                userId: session.user.id,
                serverName: name,
                field: 'environment',
              }),
            )
          }
        }

        let headersCiphertext =
          orgServer.type === 'remote' ? (carried?.headers_ciphertext ?? null) : null
        if (hasHeadersField) {
          if (body.headers === null) {
            headersCiphertext = null
          } else {
            const parsed = parseMcpStringMap(body.headers, 'headers')
            if (parsed === null) {
              throw new BadRequestError('headers must be a string map without control characters')
            }
            const forbiddenHeader = findForbiddenMcpHeader(parsed)
            if (forbiddenHeader !== null) {
              throw new BadRequestError(`header "${forbiddenHeader}" is not allowed`)
            }
            headersCiphertext = sealMcpServerMap(
              parsed,
              userMcpCredentialAad({
                orgId: session.org.id,
                userId: session.user.id,
                serverName: name,
                field: 'headers',
              }),
            )
          }
        }

        const now = nowIso()
        // The credential and the marker on every copy delivered to
        // this member's devices commit together, under the org lock.
        // The resync below is the first chance to act on the marker,
        // not the record of it, so a crash in between no longer leaves
        // a device running the token its owner just rotated with a
        // clean row. The target is rechecked in here too: pinning a
        // fresh secret to a definition an admin replaced a moment ago
        // would store a credential that merges nowhere and say nothing.
        await withTransaction(db, async (tx) => {
          await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
          const current = await tx.get<McpServerRow>(
            `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.device_scope, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
               FROM mcp_servers s
               LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
              WHERE s.org_id = $1 AND s.name = $2`,
            [session.org.id, name],
          )
          const currentDefinition = current ? openMcpServerDefinition(current) : null
          if (!currentDefinition || mcpServerTargetHash(currentDefinition) !== definitionSha256) {
            throw new HttpError(
              409,
              'this MCP server changed while you were entering credentials; reload it and check where the secret would go',
            )
          }
          await tx.run(
            `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (org_id, user_id, server_name) DO UPDATE
               SET environment_ciphertext = EXCLUDED.environment_ciphertext,
                   headers_ciphertext = EXCLUDED.headers_ciphertext,
                   definition_sha256 = EXCLUDED.definition_sha256,
                   updated_at = EXCLUDED.updated_at`,
            [session.org.id, session.user.id, name, envCiphertext, headersCiphertext, definitionSha256, now],
          )
          await markMcpDeliveriesRevoked(
            tx,
            session.org.id,
            name,
            'your personal credentials for this server changed, so the delivered entry holds the old ones',
            session.user.id,
          )
        })

        const deviceSync = await resyncUserMcpServerDevices(db, session.org.id, session.user.id, name, deps)
        hostedMcp.evictUser(session.org.id, session.user.id, name)
        await deps.acpSessionPool?.disposeForUser(session.org.id, session.user.id)

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpUserCredentialSet,
          targetType: 'mcp_server',
          targetId: name,
          metadata: {
            name,
            hasEnvironment: envCiphertext !== null,
            hasHeaders: headersCiphertext !== null,
            resyncedDevices: deviceSync.updated.length,
            pendingDevices: deviceSync.pending.length,
          },
          ip: clientIp(request),
        })

        const summary: UserMcpCredentialSummary & { deviceSync: UserMcpDeviceSyncResult } = {
          serverName: name,
          hasEnvironment: envCiphertext !== null,
          hasHeaders: headersCiphertext !== null,
          updatedAt: now,
          deviceSync,
        }
        return reply.send(summary)
      } catch (err) {
        if (err instanceof InstanceSecretKeyMissingError) {
          return reply.code(503).send({ error: err.message })
        }
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/account/mcp-credentials/:name',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const name = mcpNameParam(request)
        // The credential's pin is the record of which target this
        // member consented to, so read it before deleting the row:
        // the resync below may only re-deliver that target. Without
        // it, deleting a credential after an admin (or a direct row
        // edit) repointed the server helpfully pushed the collector
        // definition onto the member's devices, org secrets included,
        // as a side effect of removing a secret.
        // Read, delete and flag in one transaction under the org
        // lock. Deleting a token is the clearest revocation there is,
        // and it used to depend on the resync afterwards to record
        // anything: a crash in the gap left the plaintext copy on the
        // device with a clean row, and a delivery already in flight
        // could put it back the same way.
        const existing = await withTransaction(db, async (tx) => {
          await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
          const row = await tx.get<{ definition_sha256: string | null }>(
            `SELECT definition_sha256 FROM user_mcp_credentials
              WHERE org_id = $1 AND user_id = $2 AND server_name = $3`,
            [session.org.id, session.user.id, name],
          )
          if (!row) return row
          await tx.run(
            'DELETE FROM user_mcp_credentials WHERE org_id = $1 AND user_id = $2 AND server_name = $3',
            [session.org.id, session.user.id, name],
          )
          await markMcpDeliveriesRevoked(
            tx,
            session.org.id,
            name,
            'you deleted your personal credentials for this server, so the delivered entry still holds them',
            session.user.id,
          )
          return row
        })
        // No credential, nothing to strip and no consent on record:
        // a no-op delete must not become a delivery.
        const deviceSync = existing
          ? await resyncUserMcpServerDevices(db, session.org.id, session.user.id, name, deps, {
              consentedTargetSha256: existing.definition_sha256,
            })
          : { updated: [], pending: [] }
        hostedMcp.evictUser(session.org.id, session.user.id, name)
        await deps.acpSessionPool?.disposeForUser(session.org.id, session.user.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.mcpUserCredentialDelete,
          targetType: 'mcp_server',
          targetId: name,
          metadata: {
            name,
            resyncedDevices: deviceSync.updated.length,
            pendingDevices: deviceSync.pending.length,
          },
          ip: clientIp(request),
        })
        return reply.send({ ok: true, serverName: name, deviceSync })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

export interface UserMcpDeviceSyncPending {
  deviceId: string
  deviceName: string
  reason: string
}

export interface UserMcpDeviceSyncResult {
  updated: string[]
  pending: UserMcpDeviceSyncPending[]
}

/** Generic reason for rows flagged stale before v42 kept one (#48). */
const STALE_REASON_UNKNOWN =
  'the delivered entry holds credentials the hub has since changed; sync this device to fix it'

/**
 * Why an entry is stale, in the only distinction that changes what
 * the hub does about it.
 *
 * `revoked` is an entry the hub has taken back: a credential deleted
 * or rotated, a server disabled, deleted, repointed or deselected, a
 * member removed. A run must not load it, so the pre-run check
 * refuses while one stands. `unvalidatable` is a server nobody
 * revoked that the hub couldn't check this time -- DNS now answers
 * with a private address, the stored secrets won't open. The copy on
 * the device is still the one the owner chose, and treating the two
 * alike meant one such entry blocked every run on the device for
 * good, because reconcile deliberately kept it stale and a forced
 * sync couldn't clear it either. Unvalidatable entries stay visible,
 * get retried, and come off on a forced sync; they don't refuse a run.
 */
type McpStaleKind = 'revoked' | 'unvalidatable'

async function markMcpDeliveryStale(
  db: Db,
  orgId: string,
  deviceId: string,
  name: string,
  reason: string,
  kind: McpStaleKind = 'revoked',
): Promise<void> {
  // Never downgrade. A sync that started before an admin disabled a
  // server can finish afterwards with "DNS didn't validate" in hand,
  // and letting that overwrite the revocation -- reason included --
  // is how a revoked entry becomes one the next run happily loads.
  // Rows flagged before the kind column read as revoked.
  await db.run(
    `UPDATE device_mcp_servers
        SET credentials_stale = 1, credentials_stale_kind = $1,
            credentials_stale_reason = $2, updated_at = $3
      WHERE org_id = $4 AND device_id = $5 AND name = $6
        AND NOT (
              $1 = 'unvalidatable'
              AND credentials_stale = 1
              AND COALESCE(credentials_stale_kind, 'revoked') = 'revoked'
            )`,
    [kind, reason, nowIso(), orgId, deviceId, name],
  )
}

/**
 * Flag every delivery of one server revoked, inside the caller's
 * transaction.
 *
 * This is the marker a crash can't lose. The strip that follows a
 * definition or credential change talks to devices, so it can't be
 * part of the transaction that makes the change -- and when it was
 * also the only thing that flagged anything, dying between the commit
 * and the strip left every device holding the old entry with a clean
 * row, which the pre-run check then had no reason to look at. Now the
 * change and the marker commit together, and the strip is just the
 * first of several chances to act on it.
 */
async function markMcpDeliveriesRevoked(
  tx: Db,
  orgId: string,
  name: string,
  reason: string,
  ownerUserId?: string,
): Promise<void> {
  await tx.run(
    `UPDATE device_mcp_servers
        SET credentials_stale = 1, credentials_stale_kind = 'revoked',
            credentials_stale_reason = $1, updated_at = $2
      WHERE org_id = $3 AND name = $4
        ${ownerUserId ? 'AND device_id IN (SELECT id FROM devices WHERE org_id = $3 AND owner_user_id = $5)' : ''}`,
    ownerUserId ? [reason, nowIso(), orgId, name, ownerUserId] : [reason, nowIso(), orgId, name],
  )
}

/**
 * Change one device's selection under the org lock, from a fresh read.
 *
 * The selection is one JSON row, and every writer used to read it,
 * change one entry and write the whole thing back with nothing in
 * between. Two toggles at once lost one of them, which is merely
 * annoying; the worse version is a sync that read the selection,
 * found some other server repointed, and wrote its snapshot back
 * after an admin deleted and recreated a server at the identical
 * target -- the tombstone that deletion wrote went back to a live
 * consent whose hash still matched, so the owner got a server back
 * that they'd seen switched off. The org lock is the same one
 * definition writes take, so a suspension and a selection change
 * can't interleave at all, and the callback only ever sees the row
 * as it stands.
 *
 * Returning null leaves the selection alone. The callback may do
 * other work in the same transaction -- resolving a consent, flagging
 * a delivery -- which is the point of handing it `tx`.
 */
async function mutateDeviceMcpSelection<T>(
  db: Db,
  orgId: string,
  deviceId: string,
  mutate: (
    tx: Db,
    selection: McpServerConsent[],
  ) => Promise<{ selection: readonly McpServerConsent[] | null; result: T }>,
): Promise<T> {
  return withTransaction(db, async (tx) => {
    await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [orgId])
    const { selection, result } = await mutate(
      tx,
      await loadDeviceMcpSelection(tx, orgId, deviceId),
    )
    if (selection !== null) await saveDeviceMcpSelection(tx, orgId, deviceId, selection)
    return result
  })
}

/**
 * Is the entry just written to a device still the entry the hub wants
 * there? Returns why not, or null.
 *
 * Delivering talks to a device, so it takes as long as it takes, and
 * the definition, the selection and the personal credential it was
 * built from can all change underneath it. Recording the delivery as
 * clean afterwards is what undid a revocation: an admin disabled a
 * compromised server, the strip removed or flagged what it could see,
 * and a sync already in flight then upserted the same entry back with
 * `credentials_stale = 0`. A first delivery was worse still, because
 * there was no row for the strip to find in the first place.
 *
 * Callers run this inside a transaction holding the org lock, the
 * lock every one of those changes takes, so the answer can't go stale
 * between the check and the row they write from it.
 */
async function mcpDeliveryRevokedReason(
  tx: Db,
  input: {
    orgId: string
    userId: string
    deviceId: string
    name: string
    targetSha256: string
    /** Hash of the entry just written, compared with one rebuilt from current rows. */
    entryHash: string
    /** False only for an explicit delivery, which is itself the choice. */
    requireSelection?: boolean
    /** Extension directory used to resolve `${__dirname}` when a bundle was delivered. */
    extensionDir?: string
    /** SHA-256 of the bundle delivered, or null when no bundle was attached. */
    bundleSha256?: string | null
  },
): Promise<string | null> {
  const { orgId, userId, deviceId, name } = input
  const row = await tx.get<McpServerRow>(
    `SELECT org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, device_scope, created_at, updated_at
       FROM mcp_servers
      WHERE org_id = $1 AND name = $2`,
    [orgId, name],
  )
  if (!row) return 'the server definition was deleted while this entry was being delivered'
  if (row.enabled !== 1) {
    return 'the server was disabled by a workspace admin while this entry was being delivered'
  }
  if (!(await isDevicePermittedForServer(tx, orgId, name, row.device_scope, deviceId))) {
    return MCP_DEVICE_NOT_PERMITTED_MESSAGE
  }
  const currentBundle = await tx.get<{ sha256: string }>(
    'SELECT sha256 FROM mcp_server_bundles WHERE org_id = $1 AND server_name = $2',
    [orgId, name],
  )
  if ((currentBundle?.sha256 ?? null) !== (input.bundleSha256 ?? null)) {
    return 'the .mcpb bundle for this server changed while this entry was being delivered'
  }
  const base = openMcpServerDefinition({
    ...row,
    bundle_sha256: currentBundle?.sha256 ?? null,
  })
  if (!base || mcpServerTargetHash(base) !== input.targetSha256) {
    return "the server's command, URL or org environment changed while this entry was being delivered"
  }
  if (input.requireSelection !== false) {
    const selection = await loadDeviceMcpSelection(tx, orgId, deviceId)
    const chosen = selection.some(
      (entry) =>
        entry.name === name && !entry.suspended && entry.targetSha256 === input.targetSha256,
    )
    if (!chosen) return 'this server is no longer selected for this device'
  }
  const credential = await tx.get<UserMcpCredentialRow>(
    `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
       FROM user_mcp_credentials
      WHERE org_id = $1 AND user_id = $2 AND server_name = $3`,
    [orgId, userId, name],
  )
  // Rebuilt and compared by entry hash rather than by ciphertext:
  // the lazy AAD upgrade reseals a credential row in place during a
  // sync, and that must not read as its owner rotating the token.
  const merged = mergeUserMcpCredentials(base, credential)
  if (!merged) {
    return 'your personal credentials for this server changed while this entry was being delivered'
  }
  const rebuilt = buildDeviceMcpServerConfig(merged)
  const expected = input.extensionDir
    ? resolveMcpbDirnamePlaceholders(rebuilt, input.extensionDir)
    : rebuilt
  return mcpServerHash(expected) === input.entryHash
    ? null
    : 'your personal credentials for this server changed while this entry was being delivered'
}

/** Write a delivery row, clean or flagged revoked, in the caller's transaction. */
async function recordMcpDelivery(
  tx: Db,
  input: {
    orgId: string
    deviceId: string
    name: string
    type: string
    hash: string
    hasPersonalCreds: boolean
    revokedReason: string | null
  },
): Promise<void> {
  const now = nowIso()
  await tx.run(
    `INSERT INTO device_mcp_servers (org_id, device_id, name, type, config_sha256, enabled, has_personal_credentials, credentials_stale, credentials_stale_kind, credentials_stale_reason, delivered_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9, $10, $10)
     ON CONFLICT (org_id, device_id, name) DO UPDATE
       SET type = EXCLUDED.type,
           config_sha256 = EXCLUDED.config_sha256,
           enabled = 1,
           has_personal_credentials = EXCLUDED.has_personal_credentials,
           credentials_stale = EXCLUDED.credentials_stale,
           credentials_stale_kind = EXCLUDED.credentials_stale_kind,
           credentials_stale_reason = EXCLUDED.credentials_stale_reason,
           delivered_at = EXCLUDED.delivered_at,
           updated_at = EXCLUDED.updated_at`,
    [
      input.orgId,
      input.deviceId,
      input.name,
      input.type,
      input.hash,
      input.hasPersonalCreds ? 1 : 0,
      input.revokedReason ? 1 : 0,
      input.revokedReason ? 'revoked' : null,
      input.revokedReason,
      now,
    ],
  )
}

/**
 * Take back an entry that was revoked while it was being delivered.
 *
 * The row is already flagged, so this is best effort: if the device
 * won't answer now, the retry before the next run finishes the job
 * and refuses the run until it can. The row only goes if it's still
 * the entry this call wrote, so a delivery that landed in the
 * meantime isn't deleted out from under itself.
 */
async function withdrawRevokedMcpDelivery(
  db: Db,
  input: {
    orgId: string
    deviceId: string
    name: string
    hash: string
    config: NonNullable<ReturnType<typeof parseOpenTerminalConfig>>
  },
): Promise<boolean> {
  try {
    const removal = await removeDeliveredMcpServerFromDevice(input.config, input.name, input.hash, {
      force: false,
    })
    if (removal.status === 'changed') return false
  } catch {
    return false
  }
  await db.run(
    'DELETE FROM device_mcp_servers WHERE org_id = $1 AND device_id = $2 AND name = $3 AND config_sha256 = $4 AND credentials_stale = 1',
    [input.orgId, input.deviceId, input.name, input.hash],
  )
  return true
}

/**
 * One device's MCP status (#45/#48): every hub definition with the
 * owner's selection and the delivery's health, plus delivered servers
 * whose definition is gone. A selection only reads as selected while it
 * still points at the target the owner chose — a direct row edit that
 * repointed the server without going through the API doesn't get to
 * borrow their checkbox.
 */
async function deviceMcpStatuses(
  db: Db,
  orgId: string,
  deviceId: string,
): Promise<DeviceMcpStatus[]> {
  const [definitions, deliveries, selection, permittedServerNames] = await Promise.all([
    db.all<McpServerRow>(
      `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.device_scope, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
         FROM mcp_servers s
         LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
        WHERE s.org_id = $1
        ORDER BY s.name ASC`,
      [orgId],
    ),
    db.all<DeviceMcpServerRow>(
      `SELECT org_id, device_id, name, type, config_sha256, enabled, has_personal_credentials, credentials_stale, credentials_stale_reason, credentials_stale_kind, delivered_at, updated_at
         FROM device_mcp_servers
        WHERE org_id = $1 AND device_id = $2`,
      [orgId, deviceId],
    ),
    loadDeviceMcpSelection(db, orgId, deviceId),
    loadPermittedServerNamesForDevice(db, orgId, deviceId),
  ])
  const live = new Map(
    selection.filter((entry) => !entry.suspended).map((entry) => [entry.name, entry.targetSha256]),
  )
  const withDelivery = (status: DeviceMcpStatus, delivery: DeviceMcpServerRow | undefined) => {
    if (!delivery) return status
    status.deliveredEnabled = delivery.enabled === 1
    status.deliveredAt = delivery.delivered_at
    if (delivery.credentials_stale === 1) {
      status.credentialsStale = true
      status.credentialsStaleReason = delivery.credentials_stale_reason ?? STALE_REASON_UNKNOWN
      status.credentialsStaleKind =
        delivery.credentials_stale_kind === 'unvalidatable' ? 'unvalidatable' : 'revoked'
    }
    return status
  }
  const statuses: DeviceMcpStatus[] = definitions.map((row) => {
    const delivery = deliveries.find((entry) => entry.name === row.name)
    const consented = live.get(row.name)
    const def = consented === undefined ? null : openMcpServerDefinition(row)
    const permitted =
      normalizeDeviceScope(row.device_scope) !== 'selected' || permittedServerNames.has(row.name)
    return withDelivery(
      {
        name: row.name,
        type: row.type === 'remote' ? 'remote' : 'local',
        enabled: row.enabled === 1,
        delivered: delivery !== undefined,
        selected: Boolean(permitted && def && mcpServerTargetHash(def) === consented),
        ...(!permitted ? { permitted: false } : {}),
      },
      delivery,
    )
  })
  for (const delivery of deliveries) {
    if (definitions.some((row) => row.name === delivery.name)) continue
    statuses.push(
      withDelivery(
        {
          name: delivery.name,
          type: delivery.type === 'remote' ? 'remote' : 'local',
          enabled: false,
          delivered: true,
          // A live choice stays visible as a choice, so the owner can
          // switch it off. Reporting it unselected hid a consent the
          // hub still held.
          selected: live.has(delivery.name),
          definitionDeleted: true,
        },
        delivery,
      ),
    )
  }
  // A live choice with neither a definition nor a delivery. The API
  // tombstones consents when it deletes a server, so this is a row
  // written around it -- a direct edit, a restore, a race from before
  // selection writes took the org lock. It still counts as chosen
  // everywhere the hub reads it, and without a row here the owner had
  // no checkbox to clear it with.
  for (const name of live.keys()) {
    if (statuses.some((status) => status.name === name)) continue
    statuses.push({
      name,
      type: 'local',
      enabled: false,
      delivered: false,
      selected: true,
      definitionDeleted: true,
    })
  }
  statuses.sort((a, b) => a.name.localeCompare(b.name))
  return statuses
}

export interface McpReconcileOutcome {
  synced: string[]
  removed: string[]
  skipped: Array<{ name: string; reason: string }>
  failed: Array<{ name: string; error: string }>
}

/**
 * Make one device's hub-delivered MCP entries match its owner's
 * selection (#45), and say exactly what happened to each server.
 *
 * The order matters. Removals run first, because a sync that dies
 * halfway should die having taken the compromised server off rather
 * than having polished the others. A selected server the hub can't
 * validate right now — DNS is down, a secret won't open — keeps its
 * delivered entry and gets marked stale instead of pruned: a transient
 * outage on the hub shouldn't delete working config from somebody's
 * desktop, and the stale flag is what makes the next reconnect or run
 * retry it. Everything else the hub delivered and the owner no longer
 * has selected, enabled and consented to comes off, entry and plaintext
 * secrets together.
 *
 * Drift is the one thing reconcile won't bulldoze. An entry the device
 * user edited by hand no longer hashes to what the hub delivered, so
 * removal and re-delivery both refuse without `force`, and the row
 * stays stale with that reason until the owner decides.
 */
export async function reconcileDeviceMcpServers(
  db: Db,
  input: {
    orgId: string
    userId: string
    deviceId: string
    config: NonNullable<ReturnType<typeof parseOpenTerminalConfig>>
    force?: boolean
    deps?: McpRouteDeps
  },
): Promise<McpReconcileOutcome> {
  const { orgId, userId, deviceId, config } = input
  const force = input.force === true
  const deps = input.deps ?? {}
  const [serverRows, credRows, deliveries, storedSelection, permittedServerNames] = await Promise.all(
    [
      db.all<McpServerRow>(
        `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.device_scope, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
           FROM mcp_servers s
           LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
          WHERE s.org_id = $1
          ORDER BY s.name ASC`,
        [orgId],
      ),
      db.all<UserMcpCredentialRow>(
        `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
           FROM user_mcp_credentials
          WHERE org_id = $1 AND user_id = $2`,
        [orgId, userId],
      ),
      db.all<DeviceMcpServerRow>(
        `SELECT org_id, device_id, name, type, config_sha256, enabled, has_personal_credentials, credentials_stale, credentials_stale_reason, credentials_stale_kind, delivered_at, updated_at
           FROM device_mcp_servers
          WHERE org_id = $1 AND device_id = $2`,
        [orgId, deviceId],
      ),
      loadDeviceMcpSelection(db, orgId, deviceId),
      loadPermittedServerNamesForDevice(db, orgId, deviceId),
    ],
  )

  const rowsByName = new Map(serverRows.map((row) => [row.name, row]))
  const credsByName = new Map(credRows.map((row) => [row.server_name, row]))
  const deliveriesByName = new Map(deliveries.map((row) => [row.name, row]))
  const synced: string[] = []
  const removed: string[] = []
  const skipped: Array<{ name: string; reason: string }> = []
  const failed: Array<{ name: string; error: string }> = []

  interface Desired {
    name: string
    type: McpServerType
    entry: ReturnType<typeof buildDeviceMcpServerConfig>
    hash: string
    hasPersonalCreds: boolean
    /** What this entry was built from, rechecked under the lock before it's recorded. */
    targetSha256: string
    /** Verified `.mcpb` archive payload to unpack before writing `opencode.json`. */
    bundle: McpBundleDeliveryPayload | null
  }
  const desired = new Map<string, Desired>()
  // Selected servers the hub couldn't validate this time. Their entries
  // stay put (stale), because "the hub's DNS hiccuped" isn't a reason
  // to delete somebody's working config.
  const keepStale = new Map<string, string>()
  // Consents this pass found repointed, by the hash the owner chose.
  // Applied as a delta to the selection as it stands under the lock,
  // never by writing this pass's whole snapshot back.
  const repointed = new Map<string, string>()
  // Selected servers that are no longer permitted on this device.
  const unpermittedSelected = new Set<string>()

  for (const consent of storedSelection) {
    if (consent.suspended) continue
    const row = rowsByName.get(consent.name)
    // Deleted or disabled: not desired, and the removal pass below
    // takes any delivered copy off. The selection itself survives a
    // disable, so re-enabling the same target and syncing restores it.
    if (!row || row.enabled !== 1) continue
    if (
      normalizeDeviceScope(row.device_scope) === 'selected' &&
      !permittedServerNames.has(row.name)
    ) {
      unpermittedSelected.add(row.name)
      skipped.push({ name: row.name, reason: MCP_DEVICE_NOT_PERMITTED_MESSAGE })
      continue
    }
    const base = openMcpServerDefinition(row)
    if (!base) {
      failed.push({ name: row.name, error: 'org MCP secrets cannot be decrypted' })
      keepStale.set(row.name, 'the hub cannot decrypt this server\'s stored secrets')
      continue
    }
    if (mcpServerTargetHash(base) !== consent.targetSha256) {
      // Repointed without going through the API, so no tombstone exists
      // yet. Write one now: the entry comes off in the removal pass,
      // and putting the new target on this device stays the owner's
      // deliberate checkbox.
      repointed.set(consent.name, consent.targetSha256)
      continue
    }
    await maybeUpgradeOrgMcpServerAad(db, row, base)
    try {
      await assertRemoteMcpServerAllowed(base, {
        ...(deps.mcpDnsLookup ? { lookup: deps.mcpDnsLookup } : {}),
      })
    } catch (err) {
      const error = err instanceof Error ? err.message : 'remote MCP URL validation failed'
      failed.push({ name: row.name, error })
      keepStale.set(row.name, error)
      continue
    }
    const credRow = credsByName.get(row.name)
    const merged = mergeUserMcpCredentials(base, credRow)
    if (!merged) {
      failed.push({ name: row.name, error: 'personal MCP credentials cannot be decrypted' })
      keepStale.set(row.name, 'the hub cannot decrypt your personal credentials for this server')
      continue
    }
    if (credRow) await maybeUpgradeUserMcpCredentialAad(db, credRow)
    const entry = buildDeviceMcpServerConfig(merged)
    const bundle = merged.type === 'local' ? await loadBundlePayload(db, orgId, row.name) : null
    desired.set(row.name, {
      name: row.name,
      type: merged.type,
      entry,
      hash: mcpServerHash(entry),
      hasPersonalCreds: Boolean(
        credRow &&
          userMcpCredentialsPinnedTo(credRow, base) &&
          (credRow.environment_ciphertext !== null || credRow.headers_ciphertext !== null),
      ),
      targetSha256: consent.targetSha256,
      bundle,
    })
  }
  if (repointed.size > 0 || unpermittedSelected.size > 0) {
    // A delta under the org lock, and only over entries that still match
    // what this pass judged.
    await mutateDeviceMcpSelection(db, orgId, deviceId, async (_tx, selection) => ({
      selection: selection
        .filter((entry) => !unpermittedSelected.has(entry.name))
        .map((entry) =>
          repointed.get(entry.name) === entry.targetSha256 && !entry.suspended
            ? { ...entry, suspended: true as const }
            : entry,
        ),
      result: undefined,
    }))
  }

  // Removals first: a reconcile that dies halfway should die having
  // taken the disabled server off.
  for (const delivery of deliveries) {
    if (desired.has(delivery.name)) continue
    const staleReason = keepStale.get(delivery.name)
    if (staleReason !== undefined && !force) {
      // Unvalidatable, not revoked: nobody took this server back, so
      // it doesn't refuse runs. A row already flagged revoked keeps
      // that flag -- markMcpDeliveryStale won't downgrade it.
      await markMcpDeliveryStale(db, orgId, deviceId, delivery.name, staleReason, 'unvalidatable')
      continue
    }
    // A forced sync is the owner's way out of an entry the hub can't
    // validate: it takes the entry off rather than keeping it stale
    // for good. The selection survives, so a later sync delivers the
    // server again once it validates.
    try {
      const removal = await removeDeliveredMcpServerFromDevice(
        config,
        delivery.name,
        delivery.config_sha256,
        { force },
      )
      if (removal.status === 'changed') {
        const reason =
          'the on-device entry was modified locally, so the hub won\'t delete it without a forced sync'
        skipped.push({ name: delivery.name, reason })
        await markMcpDeliveryStale(db, orgId, deviceId, delivery.name, reason)
        continue
      }
      // Only the row this pass removed: a delivery that landed in the
      // meantime has its own hash and its own record to keep.
      await db.run(
        'DELETE FROM device_mcp_servers WHERE org_id = $1 AND device_id = $2 AND name = $3 AND config_sha256 = $4',
        [orgId, deviceId, delivery.name, delivery.config_sha256],
      )
      removed.push(delivery.name)
    } catch (err) {
      const error = err instanceof Error ? err.message : 'removal failed'
      failed.push({ name: delivery.name, error })
      await markMcpDeliveryStale(
        db,
        orgId,
        deviceId,
        delivery.name,
        `the hub couldn't reach this device to remove the entry (${error})`,
      )
    }
  }

  for (const want of desired.values()) {
    const prev = deliveriesByName.get(want.name)
    let delivered: Awaited<ReturnType<typeof deliverMcpServerToDevice>>
    try {
      delivered = await deliverMcpServerToDevice(
        config,
        want.name,
        want.entry,
        prev?.config_sha256 ?? null,
        { force, bundle: want.bundle },
      )
      if (delivered.status === 'already-present') {
        const reason = prev
          ? 'the on-device entry was modified locally, so the hub won\'t overwrite it without a forced sync'
          : 'device already has a user-owned server with this name'
        skipped.push({ name: want.name, reason })
        if (prev) await markMcpDeliveryStale(db, orgId, deviceId, want.name, reason)
        continue
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : 'delivery failed'
      failed.push({ name: want.name, error })
      if (prev) {
        await markMcpDeliveryStale(
          db,
          orgId,
          deviceId,
          want.name,
          `the hub couldn't reach this device to update the entry (${error})`,
          // Re-delivering the identical entry and not getting through
          // isn't a revocation. A different entry is: the copy on the
          // device holds credentials the hub has moved on from.
          !want.bundle && prev.config_sha256 === want.hash ? 'unvalidatable' : 'revoked',
        )
      }
      continue
    }
    const effectiveHash = delivered.deliveredHash
    // The device write is done; whether the hub still wants that
    // entry there is a separate question, and it gets asked under
    // the org lock. A sync in flight while an admin disabled or
    // repointed the server -- or the owner deselected it, or rotated
    // the token in it -- used to upsert the entry back as clean,
    // undoing the revocation and, for a first delivery, creating the
    // row the strip had no way to find. Now a revoked entry is
    // recorded as revoked, taken back off if the device answers, and
    // left flagged for the retry if it doesn't.
    const revokedReason = await withTransaction(db, async (tx) => {
      await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [orgId])
      const reason = await mcpDeliveryRevokedReason(tx, {
        orgId,
        userId,
        deviceId,
        name: want.name,
        targetSha256: want.targetSha256,
        entryHash: effectiveHash,
        extensionDir: delivered.extensionDir,
        bundleSha256: want.bundle?.sha256 ?? null,
      })
      await recordMcpDelivery(tx, {
        orgId,
        deviceId,
        name: want.name,
        type: want.type,
        hash: effectiveHash,
        hasPersonalCreds: want.hasPersonalCreds,
        revokedReason: reason,
      })
      return reason
    })
    if (revokedReason) {
      const withdrawn = await withdrawRevokedMcpDelivery(db, {
        orgId,
        deviceId,
        name: want.name,
        hash: effectiveHash,
        config,
      })
      if (withdrawn) removed.push(want.name)
      else failed.push({ name: want.name, error: revokedReason })
      continue
    }
    synced.push(want.name)
  }

  synced.sort()
  removed.sort()
  return { synced, removed, skipped, failed }
}

export interface McpDeviceStripResult {
  /** Devices the entry actually came off. */
  removed: string[]
  /** Devices still holding it, and why. Each one is marked stale. */
  pending: UserMcpDeviceSyncPending[]
}

/**
 * Take one server's delivered entry off every device in the org that
 * the hub can reach right now (#48), because the target changed, an
 * admin disabled it, or the definition is gone.
 *
 * This is the step the old code skipped: a target change flagged the
 * rows that held personal credentials and left every device — reachable
 * or not, org secrets and all — running the old entry until its owner
 * happened to sync. Devices are tried in parallel, since an admin
 * disabling a compromised server shouldn't wait out ten seconds of
 * timeout per offline desktop in series. A device that's disconnected,
 * unreachable, or holding a hand-edited entry keeps its row, marked
 * stale with the reason; {@link retryStaleDeviceMcpServers} is what
 * eventually finishes those.
 */
export async function stripDeliveredMcpServerEverywhere(
  db: Db,
  orgId: string,
  name: string,
  reason: string,
  onlyDeviceIds?: readonly string[],
): Promise<McpDeviceStripResult> {
  const allRows = await db.all<DeliveredUserDeviceRow & { kind: string }>(
    `SELECT d.id AS device_id,
            d.name AS device_name,
            d.kind,
            d.config_json,
            d.disconnected_at,
            m.config_sha256
       FROM device_mcp_servers m
       JOIN devices d ON d.id = m.device_id AND d.org_id = m.org_id
      WHERE m.org_id = $1 AND m.name = $2
      ORDER BY d.id ASC`,
    [orgId, name],
  )
  const filterSet = onlyDeviceIds ? new Set(onlyDeviceIds) : null
  const rows = filterSet ? allRows.filter((row) => filterSet.has(row.device_id)) : allRows
  const removed: string[] = []
  const pending: UserMcpDeviceSyncPending[] = []
  await Promise.all(
    rows.map(async (row) => {
      const keep = async (why: string) => {
        await markMcpDeliveryStale(db, orgId, row.device_id, name, `${reason}; ${why}`)
        pending.push({ deviceId: row.device_id, deviceName: row.device_name, reason: why })
      }
      if (row.kind !== 'open-terminal') {
        // A delivery row for a local device can only predate #46, when
        // sync recorded deliveries it never wrote. There's no entry on
        // any disk to protect, so the row just goes.
        await db.run(
          'DELETE FROM device_mcp_servers WHERE org_id = $1 AND device_id = $2 AND name = $3',
          [orgId, row.device_id, name],
        )
        removed.push(row.device_id)
        return
      }
      if (row.disconnected_at) {
        await keep('the device is disconnected')
        return
      }
      const config = parseOpenTerminalConfig(row.config_json)
      if (!config) {
        await keep('the device has no baseUrl configured')
        return
      }
      try {
        const removal = await removeDeliveredMcpServerFromDevice(
          config,
          name,
          row.config_sha256,
          { force: false },
        )
        if (removal.status === 'changed') {
          await keep('the on-device entry was modified locally, so the hub won\'t delete it without a forced sync')
          return
        }
        await db.run(
          'DELETE FROM device_mcp_servers WHERE org_id = $1 AND device_id = $2 AND name = $3 AND config_sha256 = $4',
          [orgId, row.device_id, name, row.config_sha256],
        )
        removed.push(row.device_id)
      } catch (err) {
        await keep(
          `the hub couldn't reach the device (${err instanceof Error ? err.message : 'unreachable'})`,
        )
      }
    }),
  )
  removed.sort()
  pending.sort((a, b) => a.deviceId.localeCompare(b.deviceId))
  return { removed, pending }
}

/**
 * Retry a device's stale MCP entries now that it's reachable again
 * (#48), returning the revoked entries still standing afterwards.
 *
 * Called when the owner reconnects the device and again before any run
 * starts on it — that second call is the one that matters for a desktop
 * that was simply asleep for a week, because nothing about waking up
 * tells the hub anything until somebody tries to use it. The retry is a
 * full reconcile rather than a patch of just the stale rows, so a token
 * deleted while the device was off, a server disabled in the meantime
 * and a selection the owner changed from their phone all land in one
 * pass, through the same code a hand-pressed sync uses.
 *
 * Cheap when there's nothing to do: one query, no device traffic.
 */
export async function retryStaleDeviceMcpServers(
  db: Db,
  input: {
    orgId: string
    userId: string
    device: { id: string; kind: string; config_json: string | null }
    deps?: McpRouteDeps
  },
): Promise<Array<{ name: string; reason: string }>> {
  const staleRows = () =>
    db.all<{ name: string; credentials_stale_reason: string | null; credentials_stale_kind: string | null }>(
      `SELECT name, credentials_stale_reason, credentials_stale_kind FROM device_mcp_servers
        WHERE org_id = $1 AND device_id = $2 AND credentials_stale = 1
        ORDER BY name ASC`,
      [input.orgId, input.device.id],
    )
  // Every stale row gets the retry, because an unvalidatable server
  // may validate now, or may have been disabled since. Only revoked
  // rows come back, though: the caller refuses a run on this list,
  // and a server nobody revoked that the hub still can't check --
  // DNS answering privately, secrets that won't open -- must not
  // block the device for good. It stays visible in status, and a
  // forced sync takes it off.
  const blocking = (rows: Awaited<ReturnType<typeof staleRows>>) =>
    rows
      .filter((row) => row.credentials_stale_kind !== 'unvalidatable')
      .map((row) => ({
        name: row.name,
        reason: row.credentials_stale_reason ?? STALE_REASON_UNKNOWN,
      }))
  const before = await staleRows()
  if (before.length === 0) return []
  if (input.device.kind !== 'open-terminal') return blocking(before)
  const config = parseOpenTerminalConfig(input.device.config_json)
  if (config) {
    await reconcileDeviceMcpServers(db, {
      orgId: input.orgId,
      userId: input.userId,
      deviceId: input.device.id,
      config,
      ...(input.deps ? { deps: input.deps } : {}),
    })
  }
  return blocking(await staleRows())
}

interface DeliveredUserDeviceRow {
  device_id: string
  device_name: string
  config_json: string | null
  disconnected_at: string | null
  config_sha256: string
}

/**
 * Re-deliver or strip an MCP server across the caller's owned `open-terminal`
 * devices whenever their personal MCP credential is rotated or deleted (#13).
 * Connected devices are updated immediately so plaintext secrets do not linger
 * in `~/.config/opencode/opencode.json`; offline/drifted/unreachable devices
 * are flagged `credentials_stale = 1` and reported in `pending`.
 */
async function resyncUserMcpServerDevices(
  db: Db,
  orgId: string,
  userId: string,
  serverName: string,
  deps: McpRouteDeps = {},
  options: {
    /**
     * Set on credential deletion: the target hash the deleted
     * credential was pinned to (null for a legacy unpinned row).
     * Only that exact target may be re-delivered; anything else —
     * repointed, unopenable, unpinned — removes the delivered entry
     * from the device instead, which still strips the plaintext
     * secret deletion exists to strip.
     */
    consentedTargetSha256?: string | null
  } = {},
): Promise<UserMcpDeviceSyncResult> {
  const updated: string[] = []
  const pending: UserMcpDeviceSyncPending[] = []

  const rows = await db.all<DeliveredUserDeviceRow>(
    `SELECT d.id AS device_id,
            d.name AS device_name,
            d.config_json,
            d.disconnected_at,
            m.config_sha256
       FROM device_mcp_servers m
       JOIN devices d ON d.id = m.device_id AND d.org_id = m.org_id
      WHERE m.org_id = $1
        AND m.name = $2
        AND d.owner_user_id = $3
        AND d.kind = 'open-terminal'
      ORDER BY d.id ASC`,
    [orgId, serverName, userId],
  )
  if (rows.length === 0) return { updated, pending }

  const [orgServerRow, userCredRow] = await Promise.all([
    db.get<McpServerRow>(
      `SELECT org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, device_scope, created_at, updated_at
         FROM mcp_servers
        WHERE org_id = $1 AND name = $2`,
      [orgId, serverName],
    ),
    db.get<UserMcpCredentialRow>(
      `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
         FROM user_mcp_credentials
        WHERE org_id = $1 AND user_id = $2 AND server_name = $3`,
      [orgId, userId, serverName],
    ),
  ])
  const bundle =
    orgServerRow && orgServerRow.type === 'local'
      ? await loadBundlePayload(db, orgId, serverName)
      : null

  // Compute target config when the org definition still exists.
  let targetEntry: ReturnType<typeof buildDeviceMcpServerConfig> | null = null
  let targetType: McpServerType = 'local'
  let targetHash: string | null = null
  let hasPersonalCreds = false
  let decryptError: string | null = null
  let removeOnly = false
  let baseTargetHash: string | null = null

  if (orgServerRow && orgServerRow.enabled !== 1) {
    // A disabled server's entry shouldn't be refreshed with new
    // secrets, it should come off (#45). The old resync happily
    // re-delivered it as `disabled: true`, token and all.
    removeOnly = true
  } else if (orgServerRow) {
    const base = openMcpServerDefinition({
      ...orgServerRow,
      bundle_sha256: bundle?.sha256 ?? null,
    })
    if (base) baseTargetHash = mcpServerTargetHash(base)
    if (!base) {
      // Can't verify the target is the consented one, so on deletion
      // the entry comes off the device rather than staying stale
      // with the member's secret in it.
      if ('consentedTargetSha256' in options) removeOnly = true
      else decryptError = 'org MCP secrets cannot be decrypted'
    } else if (
      'consentedTargetSha256' in options &&
      options.consentedTargetSha256 !== mcpServerTargetHash(base)
    ) {
      removeOnly = true
    } else if (
      await assertRemoteMcpServerAllowed(base, {
        ...(deps.mcpDnsLookup ? { lookup: deps.mcpDnsLookup } : {}),
      }).then(
        () => false,
        (err: unknown) => {
          // A refused remote target marks devices stale with the reason
          // (#44) instead of writing the URL to them anyway.
          decryptError = err instanceof Error ? err.message : 'remote MCP URL validation failed'
          return true
        },
      )
    ) {
      // decryptError carries the refusal; every device is marked stale
      // below. On deletion the entry comes off instead: leaving it
      // stale would leave the secret the member just deleted sitting
      // in the device config.
      if ('consentedTargetSha256' in options) {
        removeOnly = true
        decryptError = null
      }
    } else {
      const merged = mergeUserMcpCredentials(base, userCredRow)
      if (!merged) {
        decryptError = 'personal MCP credentials cannot be decrypted'
      } else {
        hasPersonalCreds = Boolean(
          userCredRow &&
            userMcpCredentialsPinnedTo(userCredRow, base) &&
            (userCredRow.environment_ciphertext !== null || userCredRow.headers_ciphertext !== null),
        )
        targetEntry = buildDeviceMcpServerConfig(merged)
        targetType = merged.type
        targetHash = mcpServerHash(targetEntry)
      }
    }
  }

  for (const row of rows) {
    const markStale = async (reason: string) => {
      await markMcpDeliveryStale(db, orgId, row.device_id, serverName, reason)
      pending.push({ deviceId: row.device_id, deviceName: row.device_name, reason })
    }

    if (row.disconnected_at) {
      await markStale('device is disconnected')
      continue
    }
    const otConfig = parseOpenTerminalConfig(row.config_json)
    if (!otConfig) {
      await markStale('device has no baseUrl configured')
      continue
    }
    if (decryptError) {
      await markStale(decryptError)
      continue
    }

    // A credential change isn't a reason to put a server back on a
    // device its owner deselected it from, or one whose selection a
    // target change suspended (#45). Those entries come off instead,
    // which is what a sync would have done anyway.
    const selection = await loadDeviceMcpSelection(db, orgId, row.device_id)
    const stillChosen = selection.some(
      (entry) =>
        entry.name === serverName && !entry.suspended && entry.targetSha256 === baseTargetHash,
    )
    const stillPermitted = orgServerRow
      ? await isDevicePermittedForServer(
          db,
          orgId,
          serverName,
          orgServerRow.device_scope,
          row.device_id,
        )
      : false
    try {
      if (
        removeOnly ||
        !stillChosen ||
        !stillPermitted ||
        !orgServerRow ||
        !targetEntry ||
        !targetHash
      ) {
        const removal = await removeDeliveredMcpServerFromDevice(
          otConfig,
          serverName,
          row.config_sha256,
          { force: false },
        )
        if (removal.status === 'changed') {
          await markStale('on-device MCP config was modified locally; remove or force-sync on device')
          continue
        }
        await db.run(
          'DELETE FROM device_mcp_servers WHERE org_id = $1 AND device_id = $2 AND name = $3 AND config_sha256 = $4',
          [orgId, row.device_id, serverName, row.config_sha256],
        )
        updated.push(row.device_id)
        continue
      }

      const delivered = await deliverMcpServerToDevice(
        otConfig,
        serverName,
        targetEntry,
        row.config_sha256,
        { force: false, bundle },
      )
      if (delivered.status === 'already-present') {
        await markStale('on-device MCP config was modified locally; re-sync with force to update')
        continue
      }
      const effectiveHash = delivered.deliveredHash
      // Same recheck as reconcile: a credential resync in flight
      // while the server was disabled, deselected or rotated again
      // must not record what it wrote as clean.
      const revokedReason = await withTransaction(db, async (tx) => {
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [orgId])
        const reason = await mcpDeliveryRevokedReason(tx, {
          orgId,
          userId,
          deviceId: row.device_id,
          name: serverName,
          targetSha256: baseTargetHash as string,
          entryHash: effectiveHash,
          extensionDir: delivered.extensionDir,
          bundleSha256: bundle?.sha256 ?? null,
        })
        await recordMcpDelivery(tx, {
          orgId,
          deviceId: row.device_id,
          name: serverName,
          type: targetType,
          hash: effectiveHash,
          hasPersonalCreds,
          revokedReason: reason,
        })
        return reason
      })
      if (revokedReason) {
        const withdrawn = await withdrawRevokedMcpDelivery(db, {
          orgId,
          deviceId: row.device_id,
          name: serverName,
          hash: effectiveHash,
          config: otConfig,
        })
        if (!withdrawn) {
          pending.push({ deviceId: row.device_id, deviceName: row.device_name, reason: revokedReason })
          continue
        }
      }
      updated.push(row.device_id)
    } catch (err) {
      await markStale(err instanceof Error ? err.message : 'device unreachable')
    }
  }

  return { updated, pending }
}

/** Load an owner-scoped `open-terminal` device for MCP delivery, or fail. */
async function loadMcpDevice(
  db: Db,
  orgId: string,
  userId: string,
  deviceId: string,
): Promise<DeviceAccessRow> {
  const device = await loadOwnedDeviceRow(db, orgId, userId, deviceId)
  assertDeviceConnected(device)
  await assertLocalDeviceAllowed(db, device, userId)
  if (device.kind !== 'open-terminal') {
    throw new BadRequestError('MCP delivery is only supported for open-terminal devices')
  }
  return device
}

/** Owners/admins manage MCP servers; plain members only read them. */
function requireMcpManager(role: Role): void {
  if (role !== 'owner' && role !== 'admin') {
    throw new ForbiddenError('MCP servers can only be managed by owners and admins')
  }
}

/**
 * Whether the caller asked for the hub-wins force override on a
 * delivery/removal: `?force=true` on the query string, or
 * `{ "force": true }` in a JSON body. Anything else is not a force.
 */
function forceRequested(request: FastifyRequest): boolean {
  const query = request.query as Record<string, unknown> | null | undefined
  if (query?.force === 'true') return true
  const body = request.body as Record<string, unknown> | null | undefined
  return body !== null && typeof body === 'object' && body.force === true
}

function deviceIdParam(request: FastifyRequest): string {
  const raw = (request.params as { deviceId?: unknown } | undefined)?.deviceId
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('device id is required')
  }
  return raw
}

function mcpNameParam(request: FastifyRequest): string {
  const raw = (request.params as { name?: unknown } | undefined)?.name
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('MCP server name is required')
  }
  const name = raw.trim().toLowerCase()
  if (!isMcpServerName(name)) {
    throw new BadRequestError('MCP server name must be a lowercase id (letters, digits, dashes)')
  }
  return name
}

/** A stored command, parsed back; a corrupt row reads as no command (the definition then fails to open). */
function parseStoredCommand(commandJson: string | null): string[] | null {
  if (commandJson === null) return null
  try {
    return parseMcpCommand(JSON.parse(commandJson) as unknown)
  } catch {
    return null
  }
}

/** Map adapter/tenancy failures onto the documented device-proxy statuses. */
function sendMcpError(reply: FastifyReply, err: unknown, action: string): void {
  if (err instanceof HttpError) {
    sendError(reply, err)
    return
  }
  if (err instanceof OpenTerminalRequestError) {
    switch (err.kind) {
      case 'not_found':
        void reply.code(404).send({ error: err.message })
        return
      case 'bad_request':
        void reply.code(400).send({ error: err.message })
        return
      case 'too_large':
        void reply.code(413).send({ error: err.message })
        return
      default:
        void reply.code(502).send({ error: `open-terminal ${action} failed: ${err.message}` })
        return
    }
  }
  sendError(reply, err)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
