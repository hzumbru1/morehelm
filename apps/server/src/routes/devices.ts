/**
 * Device routes: org-scoped device registry + Open Terminal file proxy.
 * Contract: docs/mvp-spec.md "Devices".
 *
 * A `local` device is the machine running this server; an `open-terminal`
 * device is a separate machine running the Open Terminal server. Its
 * connection settings live in `devices.config_json`, with bearer tokens sealed
 * by AES-256-GCM under `INSTANCE_SECRET_KEY` (legacy plaintext remains readable
 * until its next connection update). Responses expose only `config.baseUrl` and
 * `hasToken`; neither plaintext nor ciphertext is returned.
 *
 * The file proxy (`GET /api/devices/:id/files`, `…/files/content`) only works
 * for configured `open-terminal` devices and always checks the session cookie,
 * org ownership of the device and the device kind before calling upstream.
 *
 * Registry mutations are scoped to the device's owner (per-user device
 * isolation, schema v25 — see ../device-access.ts):
 *
 *   PATCH  /api/devices/:id  device owner only; body `{ name?, baseUrl?,
 *                            token? }`. A `local`
 *                            device only accepts `name`; an `open-terminal`
 *                            device accepts all three. An omitted `token` keeps
 *                            the stored one and a supplied token replaces it;
 *                            blank tokens/baseUrls are a `400`, and a `baseUrl`
 *                            must be an absolute http(s) URL. `kind` is never
 *                            editable. Capabilities are recomputed: baseUrl +
 *                            token is a fully-featured device, baseUrl alone is
 *                            not usable yet, and a local device stays local.
 *   DELETE /api/devices/:id  device owner only; removes the row and
 *                            answers `{ ok: true }`.
 *   POST   /api/devices/:id/disconnect
 *                            the device owner OR an org owner/admin severs
 *                            the device: while `disconnected_at` is set the
 *                            hub refuses all traffic to it. This is the one
 *                            power an admin holds over another user's
 *                            device — disconnect only, never use or edit.
 *   POST   /api/devices/:id/reconnect
 *                            device owner only; clears the severed state.
 *
 * All answer `401` without a session and `404` for an unknown device, a
 * foreign-org device, or — on the owner-only routes — another member's
 * device. Edits are audited as `device.update` (metadata: name, kind and
 * the changed field names — never a token value), deletions as
 * `device.delete`, and the sever/restore pair as `device.disconnect` /
 * `device.reconnect`.
 *
 * Node pairing (the Devices panel's "Pair a new node" wizard):
 *
 *   POST /api/devices/pairing-codes     any org member whose role the
 *                                       org's device-registration policy
 *                                       allows (default: every role);
 *                                       mints a single-use
 *                                       code (10 minutes, only its SHA-256
 *                                       hash is stored) and returns it once.
 *                                       A claimed device is owned by the
 *                                       member who minted the code.
 *   GET  /api/devices/pairing-codes/:id the minter (or an org owner/admin),
 *                                       own org; the wizard polls it for
 *                                       `waiting | claimed | expired`.
 *   POST /api/pair/claim                public + rate-limited; the node
 *                                       installer exchanges `{ code, name,
 *                                       baseUrl, token }` for a device row in
 *                                       the minting org. The claim is atomic
 *                                       (the first caller flips `claimed_at`),
 *                                       and both mint and claim are audited.
 */
import { fileVersion } from '../file-version.js'
import { createHash, randomBytes } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { homedir, hostname as osHostname } from 'node:os'
import { dirname, join, sep } from 'node:path'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type {
  Device,
  DeviceKind,
  DeviceSandboxBackend,
  DeviceSandboxMode,
  DeviceSandboxNetwork,
  DeviceSandboxPolicy,
  HarnessId,
  HubOpenTerminalStatus,
  Role,
} from '@morehelm/shared'
import type { Db } from '../db.js'
import { newId, nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit, writeAuditOrThrow } from '../audit.js'
import { canRoleRegisterDevices } from '../org-device-settings.js'
import { isInstanceAdmin, requireInstanceAdmin } from '../settings.js'
import { ForbiddenError, HttpError, NotFoundError, requireSession, sendError } from '../tenancy.js'
import {
  loadDeviceForUse,
  loadOwnedDeviceRow,
  writeCoalescedDeviceReadAudit,
  writeDeviceUseAudit,
  type DeviceAccessRow,
} from '../device-access.js'
import type { OpenTerminalConfig } from '../device/open-terminal.js'
import {
  OpenTerminalRequestError,
  closeOpenTerminalBrowserSession,
  commitOpenTerminalGit,
  createOpenTerminalGitPr,
  getOpenTerminalGitDiff,
  getOpenTerminalGitStatus,
  inspectOpenTerminalConfig,
  isOpenTerminalDirectory,
  listOpenTerminalFiles,
  normaliseOpenTerminalBaseUrl,
  parseOpenTerminalConfig,
  readOpenTerminalFile,
  serializeOpenTerminalConfig,
  validateOpenTerminalBaseUrl,
} from '../device/open-terminal.js'
import {
  commitLocalGit,
  createLocalGitPr,
  getLocalGitDiff,
  getLocalGitStatus,
} from '../device/git-local.js'
import {
  LOCAL_EXECUTION_DISABLED,
  configuredWorkspaceRoot,
  isLocalExecutionAllowed,
  isLocalTerminalEnabled,
} from '../device/local.js'
import { revokeComputerUseGrantsForDevice } from '../computer-use.js'
import { revokeCadMcpGrantsForDevice } from '../cad-mcp.js'
import { enforceRateLimit } from '../rate-limit.js'
import { isMockHarnessEnabled } from '../harness.js'
import {
  hasAcceptedCurrentTerms,
  legalAcceptanceEnforcedByDefault,
} from '../legal-acceptance.js'
import { retryStaleDeviceMcpServers, type McpRouteDeps } from './mcp.js'
import { createNotification } from '../notifications.js'
import { retryPendingBrowserSessionCloses, type DeviceGrantDeps } from '../device-grants.js'
import {
  DEFAULT_DEVICE_SANDBOX_POLICY,
  deviceSandboxPolicyFromRow,
  effectiveDeviceSandboxMode,
  parseDeviceSandboxPolicy,
  sandboxPoliciesEqual,
} from '../sandbox-policy.js'
import {
  createGitCheckoutLock,
  resolveCanonicalCheckoutRoot,
  type GitCheckoutLock,
} from '../git/shared-checkout-guard.js'
import { findNodeTunnelTelemetry, isAnyNodeTunnelConnected, type NodeTunnelManager } from '../device/node-tunnel-manager.js'
import { NODE_TUNNEL_CLOSE_PAUSED, NODE_TUNNEL_CLOSE_REVOKED, formatTunnelBaseUrl, generateTunnelSecret } from '../device/node-tunnel-protocol.js'

export interface DeviceRow {
  id: string
  org_id: string
  owner_user_id: string | null
  disconnected_at: string | null
  name: string
  kind: DeviceKind
  status: Device['status']
  capabilities_json: string
  config_json: string | null
  created_at: string
  requestable?: number
  sandbox_mode?: DeviceSandboxMode | null
  sandbox_backend?: DeviceSandboxBackend | null
  sandbox_network?: DeviceSandboxNetwork | null
  sandbox_workspace_root?: string | null
}

/**
 * Current local capabilities, including legacy rows whose stored JSON predates
 * the execution gates. The local files capability stays unchanged: the file
 * proxy and web UI remain Open Terminal-only, so this does not expose hub files.
 */
export function localDeviceCapabilities(): Device['capabilities'] {
  return {
    terminal: isLocalTerminalEnabled(),
    files: true,
    browser: false,
    desktop: false,
    harnesses: isMockHarnessEnabled() ? ['mock', 'opencode'] : ['opencode'],
  }
}

/** Capabilities reported for an `open-terminal` device with connection settings. */
export const OPEN_TERMINAL_DEVICE_CAPABILITIES: Device['capabilities'] = {
  terminal: true,
  files: true,
  browser: true,
  desktop: true,
  harnesses: [],
}

/** Capabilities of an `open-terminal` device that has not been configured yet. */
const NON_LOCAL_DEVICE_CAPABILITIES: Device['capabilities'] = {
  terminal: false,
  files: false,
  browser: false,
  desktop: false,
  harnesses: [],
}

/** Column list matching {@link DeviceRow}, in select order. */
const DEVICE_COLUMNS = `id, org_id, owner_user_id, disconnected_at, name, kind, status, capabilities_json, config_json, created_at, requestable, sandbox_mode, sandbox_backend, sandbox_network, sandbox_workspace_root`

const DEVICE_KINDS: readonly DeviceKind[] = ['local', 'open-terminal']
const HARNESS_IDS: readonly HarnessId[] = ['mock', 'opencode']

/** Longest accepted device name. */
const MAX_DEVICE_NAME_LENGTH = 120
/** Longest accepted bearer token (Open Terminal keys are ~64 chars). */
const MAX_TOKEN_LENGTH = 4096

/** Claim route for node pairing (public, rate-limited). */
export const PAIRING_CLAIM_PATH = '/api/pair/claim'

/** How long a minted pairing code stays claimable. */
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000

/** Crockford base32 (no I/L/O/U): read-aloud friendly, case-insensitive. */
const PAIRING_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** A fresh pairing code, displayed grouped as `XXXX-XXXX-XXXX`. */
function generatePairingCode(): string {
  const bytes = randomBytes(12)
  let raw = ''
  // 256 is an exact multiple of 32, so the modulo mapping is uniform.
  for (let i = 0; i < 12; i++) raw += PAIRING_CODE_ALPHABET[bytes[i] % 32]
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`
}

/** SHA-256 of the normalised code (dashes/spaces stripped, uppercased). */
function hashPairingCode(code: string): string {
  return createHash('sha256')
    .update(code.replace(/[\s-]/g, '').toUpperCase())
    .digest('hex')
}

interface PairingCodeRow {
  id: string
  org_id: string
  code_hash: string
  created_by: string
  created_at: string
  expires_at: string
  claimed_at: string | null
  device_id: string | null
}

export function rowToDevice(row: DeviceRow, nodeTunnels?: NodeTunnelManager): Device & { isHubLocal: boolean } {
  const device: Device & { isHubLocal: boolean } = {
    id: row.id,
    orgId: row.org_id,
    name: row.name,
    kind: row.kind,
    isHubLocal: row.kind === 'local',
    status: row.status,
    capabilities:
      row.kind === 'local' ? localDeviceCapabilities() : parseCapabilities(row.capabilities_json),
    createdAt: row.created_at,
  }
  if (row.owner_user_id) device.ownerUserId = row.owner_user_id
  if (row.disconnected_at) device.disconnectedAt = row.disconnected_at
  if (row.requestable !== undefined) device.requestable = row.requestable === 1
  device.sandbox =
    row.kind === 'local'
      ? { ...DEFAULT_DEVICE_SANDBOX_POLICY }
      : deviceSandboxPolicyFromRow(row)
  // Local devices keep the original response shape (no config/hasToken keys).
  if (row.kind === 'open-terminal') {
    // Listing remains available after a key rotation/misconfiguration, but
    // exposes only the non-secret URL and whether a credential exists.
    const stored = inspectOpenTerminalConfig(row.config_json)
    device.config = stored.baseUrl ? { baseUrl: stored.baseUrl } : {}
    device.hasToken = stored.hasToken
    device.transport = stored.transport ?? 'direct'
    if (device.transport === 'tunnel') {
      device.tunnelConnected = nodeTunnels ? nodeTunnels.isConnected(row.id) : isAnyNodeTunnelConnected(row.id)
      const telemetry = nodeTunnels ? nodeTunnels.getDeviceTelemetry(row.id) : findNodeTunnelTelemetry(row.id)
      if (telemetry) device.tunnelTelemetry = telemetry
    }
  }
  return device
}

/**
 * The limited shape an org owner/admin sees for another member's device:
 * identity, owner and severed state — enough to disconnect it, never its
 * connection settings or credential flags.
 */
export function rowToDeviceSummary(row: DeviceRow): Device & { isHubLocal: boolean } {
  const device = rowToDevice({ ...row, config_json: null, sandbox_workspace_root: null })
  delete device.config
  delete device.hasToken
  return device
}

/** Insert a device row (create + pairing claim share the exact write). */
/**
 * The device-registration gate: creating a device and minting a pairing
 * code are the only surfaces the org's role policy covers. Everything
 * else — claiming a minted code, using an existing device — is governed
 * by ownership, not by this policy (see src/org-device-settings.ts).
 */
async function assertCanRegisterDevice(
  db: Db,
  session: { org: { id: string }; role: Role },
): Promise<void> {
  if (await canRoleRegisterDevices(db, session.org.id, session.role)) return
  throw new ForbiddenError(
    'Your role can’t add devices in this workspace. An owner or admin can change who can add devices in Settings → People.',
  )
}

async function insertDeviceRow(db: Db, device: Device, configJson: string | null): Promise<void> {
  const sandbox = device.sandbox ?? DEFAULT_DEVICE_SANDBOX_POLICY
  await db.run(
    `INSERT INTO devices (
       id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json,
       sandbox_mode, sandbox_backend, sandbox_network, sandbox_workspace_root, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      device.id,
      device.orgId,
      device.ownerUserId ?? null,
      device.name,
      device.kind,
      device.status,
      JSON.stringify(device.capabilities),
      configJson,
      sandbox.mode,
      sandbox.backend,
      sandbox.network,
      sandbox.mode !== 'none' ? (sandbox.workspaceRoot ?? null) : null,
      device.createdAt,
    ],
  )
}

/** Read optional installer-configured hub Open Terminal settings from env (never exposed in plaintext). */
export function readHubOpenTerminalEnv(
  env: NodeJS.ProcessEnv = process.env,
): { name: string; baseUrl: string; token: string; sandbox: DeviceSandboxPolicy } | null {
  const baseUrl = normaliseOpenTerminalBaseUrl(env.MOREHELM_HUB_OPEN_TERMINAL_URL)
  const token = (env.MOREHELM_HUB_OPEN_TERMINAL_TOKEN ?? '').trim()
  if (!baseUrl || !token || token.length > MAX_TOKEN_LENGTH) return null
  const rawName = (env.MOREHELM_HUB_OPEN_TERMINAL_NAME ?? '').trim()
  const fallbackName = osHostname().split('.')[0]?.trim() || 'This hub'
  const name = (rawName || fallbackName).slice(0, MAX_DEVICE_NAME_LENGTH)

  const rawMode = env.MOREHELM_HUB_SANDBOX_MODE?.trim()
  const rawBackend = env.MOREHELM_HUB_SANDBOX_BACKEND?.trim()
  const rawNetwork = env.MOREHELM_HUB_SANDBOX_NETWORK?.trim()
  const rawRoot = env.MOREHELM_HUB_SANDBOX_ROOT?.trim()
  let sandbox: DeviceSandboxPolicy = { ...DEFAULT_DEVICE_SANDBOX_POLICY }
  if (rawMode || rawBackend || rawNetwork || rawRoot) {
    try {
      sandbox = parseDeviceSandboxPolicy({
        mode: rawMode || 'none',
        ...(rawBackend ? { backend: rawBackend } : {}),
        ...(rawNetwork ? { network: rawNetwork } : {}),
        ...(rawRoot ? { workspaceRoot: rawRoot } : {}),
      })
    } catch {
      // Fail closed to unsandboxed ('none') if hub sandbox env vars are malformed.
      sandbox = { ...DEFAULT_DEVICE_SANDBOX_POLICY }
    }
  }
  return { name, baseUrl, token, sandbox }
}

function matchHubOpenTerminalRow(rows: DeviceRow[], baseUrl: string): DeviceRow | null {
  for (const row of rows) {
    const inspected = inspectOpenTerminalConfig(row.config_json)
    if (inspected.baseUrl === baseUrl && inspected.hasToken) return row
  }
  return null
}

/**
 * Register the hub's installer-configured Open Terminal device for an instance
 * admin (called on first-account setup and the 1-click Devices banner).
 * Returns null if hub Open Terminal env vars are not configured.
 */
export async function connectHubOpenTerminalDevice(
  db: Db,
  orgId: string,
  userId: string,
  ip: string | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Device | null> {
  const cfg = readHubOpenTerminalEnv(env)
  if (!cfg) return null

  await assertDeviceBaseUrlSaveable(cfg.baseUrl)
  const configJson = serializeOpenTerminalConfig({ baseUrl: cfg.baseUrl, token: cfg.token })
  const device: Device & { isHubLocal: boolean } = {
    id: newId(),
    orgId,
    ownerUserId: userId,
    name: cfg.name,
    kind: 'open-terminal',
    isHubLocal: false,
    status: 'unknown',
    capabilities: OPEN_TERMINAL_DEVICE_CAPABILITIES,
    config: { baseUrl: cfg.baseUrl },
    hasToken: true,
    sandbox: { ...cfg.sandbox },
    createdAt: nowIso(),
  }
  await insertDeviceRow(db, device, configJson)
  await writeAudit(db, {
    orgId,
    actorUserId: userId,
    action: AUDIT_ACTIONS.deviceCreate,
    targetType: 'device',
    targetId: device.id,
    metadata: { name: device.name, kind: device.kind, autoConnectedHub: true },
    ip,
  })
  return device
}

export function registerDeviceRoutes(
  app: FastifyInstance,
  db: Db,
  options: McpRouteDeps & {
    enforceLegalAcceptance?: boolean
    grantDeps?: DeviceGrantDeps
    gitLock?: GitCheckoutLock
    nodeTunnels?: NodeTunnelManager
  } = {},
): void {
  const deps = options
  const grantDeps: DeviceGrantDeps = options.grantDeps ?? {}
  const gitLock: GitCheckoutLock = options.gitLock ?? createGitCheckoutLock()
  const enforceLegalAcceptance =
    options.enforceLegalAcceptance ?? legalAcceptanceEnforcedByDefault()
  app.get('/api/devices', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const own = await db.all<DeviceRow>(
        `SELECT ${DEVICE_COLUMNS}
           FROM devices
          WHERE org_id = $1 AND owner_user_id = $2
          ORDER BY created_at DESC, ctid DESC`,
        [session.org.id, session.user.id],
      )
      const devices = own.map((row) => rowToDevice(row, options.nodeTunnels))
      const seenIds = new Set(devices.map((d) => d.id))

      // Devices actively shared with the caller via device_grants.
      const now = nowIso()
      const shared = await db.all<
        DeviceRow & {
          grant_id: string
          grant_level: 'read' | 'full'
          grant_expires_at: string
          owner_name: string | null
        }
      >(
        `SELECT d.id, d.org_id, d.owner_user_id, d.disconnected_at, d.name, d.kind,
                d.status, d.capabilities_json, d.config_json, d.created_at, d.requestable,
                d.sandbox_mode, d.sandbox_backend, d.sandbox_network, d.sandbox_workspace_root,
                g.id AS grant_id, g.level AS grant_level, g.expires_at AS grant_expires_at,
                u.name AS owner_name
           FROM device_grants g
           JOIN devices d ON d.id = g.device_id AND d.org_id = g.org_id
           JOIN memberships m ON m.org_id = g.org_id AND m.user_id = g.grantee_user_id
           LEFT JOIN users u ON u.id = d.owner_user_id
          WHERE g.org_id = $1
            AND g.grantee_user_id = $2
            AND g.ended_at IS NULL
            AND g.expires_at > $3
            AND d.owner_user_id IS NOT NULL
            AND d.owner_user_id <> $2
          ORDER BY CASE g.level WHEN 'full' THEN 0 ELSE 1 END, g.expires_at DESC`,
        [session.org.id, session.user.id, now],
      )
      for (const row of shared) {
        if (seenIds.has(row.id)) continue
        seenIds.add(row.id)
        const mapped = rowToDeviceSummary(row)
        mapped.accessLevel = row.grant_level
        mapped.grantId = row.grant_id
        mapped.grantExpiresAt = row.grant_expires_at
        if (row.owner_name) mapped.ownerName = row.owner_name
        devices.push(mapped)
      }

      // Org owners/admins also see the other members' devices, in the
      // limited summary shape: visible so they can be disconnected (the
      // admin kill switch), never usable or editable by the admin.
      if (session.role === 'owner' || session.role === 'admin') {
        const others = await db.all<DeviceRow & { owner_name: string | null }>(
          `SELECT d.id, d.org_id, d.owner_user_id, d.disconnected_at, d.name, d.kind,
                  d.status, d.capabilities_json, d.config_json, d.created_at, d.requestable,
                  d.sandbox_mode, d.sandbox_backend, d.sandbox_network, d.sandbox_workspace_root,
                  u.name AS owner_name
             FROM devices d
             LEFT JOIN users u ON u.id = d.owner_user_id
            WHERE d.org_id = $1 AND (d.owner_user_id IS NULL OR d.owner_user_id <> $2)
            ORDER BY d.created_at DESC, d.ctid DESC`,
          [session.org.id, session.user.id],
        )
        for (const row of others) {
          if (seenIds.has(row.id)) continue
          seenIds.add(row.id)
          const mapped = rowToDeviceSummary(row)
          if (row.owner_name) mapped.ownerName = row.owner_name
          devices.push(mapped)
        }
      }
      // Requestable, connected devices owned by other org members are listed
      // in the summary shape (no config/secrets/URLs) so members can request
      // access from the Devices panel (#85).
      const requestable = await db.all<DeviceRow & { owner_name: string | null }>(
        `SELECT d.id, d.org_id, d.owner_user_id, d.disconnected_at, d.name, d.kind,
                d.status, d.capabilities_json, d.config_json, d.created_at, d.requestable,
                d.sandbox_mode, d.sandbox_backend, d.sandbox_network, d.sandbox_workspace_root,
                u.name AS owner_name
           FROM devices d
           LEFT JOIN users u ON u.id = d.owner_user_id
          WHERE d.org_id = $1
            AND d.requestable = 1
            AND d.disconnected_at IS NULL
            AND d.owner_user_id IS NOT NULL
            AND d.owner_user_id <> $2
          ORDER BY d.created_at DESC, d.ctid DESC`,
        [session.org.id, session.user.id],
      )
      for (const row of requestable) {
        if (seenIds.has(row.id)) continue
        seenIds.add(row.id)
        const mapped = rowToDeviceSummary(row)
        if (row.owner_name) mapped.ownerName = row.owner_name
        devices.push(mapped)
      }
      return reply.send(devices)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/devices/hub-terminal', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!(await isInstanceAdmin(db, session.user.id))) {
        const hidden: HubOpenTerminalStatus = { configured: false, connected: false }
        return reply.send(hidden)
      }
      const cfg = readHubOpenTerminalEnv()
      if (!cfg) {
        const unconfigured: HubOpenTerminalStatus = { configured: false, connected: false }
        return reply.send(unconfigured)
      }
      const rows = await db.all<DeviceRow>(
        `SELECT ${DEVICE_COLUMNS}
           FROM devices
          WHERE org_id = $1
            AND owner_user_id = $2
            AND kind = 'open-terminal'
            AND disconnected_at IS NULL`,
        [session.org.id, session.user.id],
      )
      const existing = matchHubOpenTerminalRow(rows, cfg.baseUrl)
      const status: HubOpenTerminalStatus = {
        configured: true,
        connected: Boolean(existing),
        name: existing?.name ?? cfg.name,
        baseUrl: cfg.baseUrl,
        ...(existing ? { deviceId: existing.id } : {}),
      }
      return reply.send(status)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    '/api/devices/hub-terminal/connect',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { session } = await requireInstanceAdmin(db, request)
        const cfg = readHubOpenTerminalEnv()
        if (!cfg) {
          throw new HttpError(
            400,
            'Hub Open Terminal auto-connect is not configured (set MOREHELM_HUB_OPEN_TERMINAL_URL and MOREHELM_HUB_OPEN_TERMINAL_TOKEN in hub.env).',
          )
        }
        const rows = await db.all<DeviceRow>(
          `SELECT ${DEVICE_COLUMNS}
             FROM devices
            WHERE org_id = $1
              AND owner_user_id = $2
              AND kind = 'open-terminal'
              AND disconnected_at IS NULL`,
          [session.org.id, session.user.id],
        )
        const existing = matchHubOpenTerminalRow(rows, cfg.baseUrl)
        if (existing) return reply.send(rowToDevice(existing, options.nodeTunnels))

        const device = await connectHubOpenTerminalDevice(
          db,
          session.org.id,
          session.user.id,
          clientIp(request),
        )
        if (!device) {
          throw new HttpError(
            400,
            'Hub Open Terminal auto-connect is not configured (set MOREHELM_HUB_OPEN_TERMINAL_URL and MOREHELM_HUB_OPEN_TERMINAL_TOKEN in hub.env).',
          )
        }
        return reply.send(device)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post('/api/devices', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      // Registration is open to any org member by default — under
      // per-user isolation the device belongs to its creator alone, so
      // it no longer needs a manager role (it did when devices were
      // org-shared) — but the org's device-registration policy can
      // restrict which roles may add devices (Settings → People).
      await assertCanRegisterDevice(db, session)
      const body = asRecord(request.body)

      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name) throw new HttpError(400, 'name is required')
      if (name.length > MAX_DEVICE_NAME_LENGTH) {
        throw new HttpError(400, `name must be ${MAX_DEVICE_NAME_LENGTH} characters or fewer`)
      }

      const rawKind = typeof body.kind === 'string' ? body.kind : 'local'
      if (!DEVICE_KINDS.includes(rawKind as DeviceKind)) {
        throw new HttpError(400, `kind must be one of: ${DEVICE_KINDS.join(', ')}`)
      }
      const kind = rawKind as DeviceKind
      if (kind === 'local' && !isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })) {
        throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
      }

      const config = kind === 'open-terminal' ? parseCreateConfig(body) : null
      if (config) await assertDeviceBaseUrlSaveable(config.baseUrl)
      const sandbox =
        body.sandbox !== undefined
          ? parseDeviceSandboxPolicy(body.sandbox)
          : { ...DEFAULT_DEVICE_SANDBOX_POLICY }
      if (kind === 'local' && sandbox.mode !== 'none') {
        throw new HttpError(
          400,
          'Local hub devices execute directly on the hub host and cannot use a sandbox mode; use an open-terminal node for workspace or read-only sandboxing.',
        )
      }
      // Encryption is deliberately completed before INSERT and before audit.
      const configJson = config ? serializeOpenTerminalConfig(config) : null
      const capabilities =
        kind === 'local'
          ? localDeviceCapabilities()
          : config
            ? OPEN_TERMINAL_DEVICE_CAPABILITIES
            : NON_LOCAL_DEVICE_CAPABILITIES

      const device: Device & { isHubLocal: boolean } = {
        id: newId(),
        orgId: session.org.id,
        ownerUserId: session.user.id,
        name,
        kind,
        isHubLocal: kind === 'local',
        status: kind === 'local' ? 'online' : 'unknown',
        capabilities,
        sandbox,
        createdAt: nowIso(),
      }
      if (kind === 'open-terminal') {
        device.config = config ? { baseUrl: config.baseUrl } : {}
        device.hasToken = Boolean(config?.token)
      }

      await insertDeviceRow(db, device, configJson)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.deviceCreate,
        targetType: 'device',
        targetId: device.id,
        metadata: { name: device.name, kind: device.kind },
        ip: clientIp(request),
      })
      if (body.sandbox !== undefined && !sandboxPoliciesEqual(DEFAULT_DEVICE_SANDBOX_POLICY, sandbox)) {
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceSandboxUpdate,
          targetType: 'device',
          targetId: device.id,
          metadata: {
            mode: sandbox.mode,
            backend: sandbox.backend,
            network: sandbox.network,
            hasWorkspaceRoot: Boolean(sandbox.workspaceRoot),
          },
          ip: clientIp(request),
        })
      }

      return reply.send(device)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // ---- Node pairing ------------------------------------------------------
  // Mint: any org member whose role the org's device-registration
  // policy allows (the claimed device will be theirs). The plaintext
  // code is returned exactly once; the row stores only its hash.
  app.post('/api/devices/pairing-codes', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      await assertCanRegisterDevice(db, session)
      const code = generatePairingCode()
      const id = newId()
      const createdAt = nowIso()
      const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS).toISOString()
      await db.run(
        `INSERT INTO pairing_codes (id, org_id, code_hash, created_by, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, session.org.id, hashPairingCode(code), session.user.id, createdAt, expiresAt],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.devicePairingMint,
        targetType: 'device',
        metadata: {},
        ip: clientIp(request),
      })
      return reply.send({ pairingId: id, code, expiresAt })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // Status: the wizard polls this until the node claims the code.
  app.get<{ Params: { id: string } }>(
    '/api/devices/pairing-codes/:id',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const row = await db.get<PairingCodeRow>(
          `SELECT id, org_id, code_hash, created_by, created_at, expires_at, claimed_at, device_id
             FROM pairing_codes
            WHERE id = $1 AND org_id = $2`,
          [request.params.id, session.org.id],
        )
        if (!row) throw new NotFoundError('pairing code not found')
        // The wizard polls its own code; org owners/admins may inspect any.
        if (
          row.created_by !== session.user.id &&
          session.role !== 'owner' &&
          session.role !== 'admin'
        ) {
          throw new NotFoundError('pairing code not found')
        }
        const status = row.claimed_at
          ? 'claimed'
          : Date.parse(row.expires_at) <= Date.now()
            ? 'expired'
            : 'waiting'
        let deviceName: string | undefined
        if (row.device_id) {
          const device = await db.get<{ name: string }>(
            'SELECT name FROM devices WHERE id = $1 AND org_id = $2',
            [row.device_id, session.org.id],
          )
          deviceName = device?.name
        }
        return reply.send({ status, deviceId: row.device_id ?? undefined, deviceName })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // Claim: public (the node has no hub account) but rate-limited per IP and
  // gated by the single-use code itself. The installer's curl has no browser
  // provenance, so the CSRF double-submit does not apply (see security.ts).
  app.post(PAIRING_CLAIM_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      if (enforceRateLimit(request, reply, 'pair.claim')) return reply
      const body = asRecord(request.body)
      const code = typeof body.code === 'string' ? body.code : ''
      if (!code.trim()) throw new HttpError(400, 'code is required')
      const name =
        typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, MAX_DEVICE_NAME_LENGTH)
          : 'New node'
      const wantsTunnel = body.transport === 'tunnel'
      const config = wantsTunnel ? null : parseCreateConfig(body)
      if (!wantsTunnel) {
        if (!config) throw new HttpError(400, 'baseUrl must be an http(s) URL')
        if (!config.token) throw new HttpError(400, 'token is required')
      }
      const sandbox =
        body.sandbox !== undefined
          ? parseDeviceSandboxPolicy(body.sandbox)
          : { ...DEFAULT_DEVICE_SANDBOX_POLICY }

      const row = await db.get<PairingCodeRow>(
        `SELECT id, org_id, code_hash, created_by, created_at, expires_at, claimed_at, device_id
           FROM pairing_codes
          WHERE code_hash = $1`,
        [hashPairingCode(code)],
      )
      // One generic answer for unknown and expired codes (no oracle).
      if (!row || Date.parse(row.expires_at) <= Date.now()) {
        throw new HttpError(400, 'invalid or expired pairing code')
      }
      if (row.claimed_at) throw new HttpError(409, 'pairing code already used')

      // Only now, with a live code in hand: checking the address before
      // the code would let anyone who asked learn how the hub resolves a
      // name, and checking it inside the transaction would burn the code
      // on a refused URL. Here a blocked address leaves the code
      // claimable once the installer has a real one. That ordering keeps
      // the endpoint from being a public DNS oracle, which isn't the
      // same as telling a code holder nothing -- they still get an
      // answer per attempt until the code is claimed or expires, and a
      // name with no usable address says so. The claim rate limit and
      // the code's ten minutes are what bound that, and the person
      // holding the code is the one the minter handed it to.
      if (!wantsTunnel && config) await assertDeviceBaseUrlSaveable(config.baseUrl)
      const deviceId = newId()
      const tunnelSecret = wantsTunnel ? generateTunnelSecret() : null
      const storedConfigJson = wantsTunnel
        ? JSON.stringify({ transport: 'tunnel', baseUrl: formatTunnelBaseUrl(deviceId), tunnelSecretHash: tunnelSecret!.hash })
        : serializeOpenTerminalConfig(config!)
      const claimedAt = nowIso()
      const device: Device & { isHubLocal: boolean } = {
        id: deviceId,
        orgId: row.org_id,
        ownerUserId: row.created_by,
        name,
        kind: 'open-terminal',
        isHubLocal: false,
        status: 'unknown',
        capabilities: OPEN_TERMINAL_DEVICE_CAPABILITIES,
        sandbox,
        createdAt: claimedAt,
        config: { baseUrl: wantsTunnel ? formatTunnelBaseUrl(deviceId) : config!.baseUrl },
        hasToken: true,
        transport: wantsTunnel ? 'tunnel' : 'direct',
      }
      // Claim, device insert and audit commit or roll back together. The
      // atomic UPDATE ... WHERE claimed_at IS NULL still decides the race
      // (only the first caller flips the row), but if the insert then fails,
      // the flip rolls back with it — the code stays unclaimed and the
      // installer can retry instead of finding the code permanently burned.
      await withTransaction(db, async (tx) => {
        // Re-verify at claim time that the minter is still a member of the org
        // (an ex-member must not register a node after removal). Role-policy
        // narrowing after mint intentionally keeps an in-flight code claimable
        // while the user remains a member (see test/device-registration.test.ts).
        const minter = await tx.get<{ role: Role }>(
          'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
          [row.org_id, row.created_by],
        )
        if (!minter) {
          throw new ForbiddenError(
            'the user who created this pairing code is no longer a member of this workspace',
          )
        }
        // A pairing code is a capability the minter handed to a machine,
        // and this claim carries no session for the HTTP legal gate to
        // check (#66). The code isn't consumed by the refusal — the
        // throw rolls the transaction back before the flip — so the
        // installer can retry the same code once its owner has accepted,
        // as long as it hasn't expired in the meantime.
        if (
          enforceLegalAcceptance &&
          !(await hasAcceptedCurrentTerms(tx, row.created_by))
        ) {
          throw new ForbiddenError(
            'the user who created this pairing code has not accepted the current terms; they need to sign in and accept them, then run the installer again',
          )
        }
        const claimed = await tx.run(
          'UPDATE pairing_codes SET claimed_at = $1, device_id = $2 WHERE id = $3 AND claimed_at IS NULL',
          [claimedAt, deviceId, row.id],
        )
        if (claimed === 0) throw new HttpError(409, 'pairing code already used')
        await insertDeviceRow(tx, device, storedConfigJson)
        await writeAudit(tx, {
          orgId: row.org_id,
          actorUserId: row.created_by,
          action: AUDIT_ACTIONS.devicePairingClaim,
          targetType: 'device',
          targetId: deviceId,
          metadata: { name, via: 'pairing', transport: wantsTunnel ? 'tunnel' : 'direct' },
          ip: clientIp(request),
        })
      })
      return reply.send(
        tunnelSecret ? { ok: true, deviceId, tunnelToken: tunnelSecret.token } : { ok: true, deviceId },
      )
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.patch<{ Params: { id: string } }>(
    '/api/devices/:id',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const row = await loadOrgDevice(db, session.org.id, readDeviceId(request))
        // Per-user isolation: only the device's owner may edit it. An org
        // admin who does not own the device gets the same 404 as a
        // stranger — admin power over another user's device is
        // disconnect-only.
        if (row.owner_user_id !== session.user.id) {
          throw new NotFoundError('device not found')
        }
        const patch = await parseDevicePatch(asRecord(request.body), row)

        const configJson = patch.configJson
        const capabilitiesJson = JSON.stringify(patch.capabilities)
        const sandboxWorkspaceRoot =
          patch.sandbox.mode !== 'none' ? (patch.sandbox.workspaceRoot ?? null) : null

        await db.run(
          `UPDATE devices
              SET name = $1,
                  capabilities_json = $2,
                  config_json = $3,
                  sandbox_mode = $4,
                  sandbox_backend = $5,
                  sandbox_network = $6,
                  sandbox_workspace_root = $7
            WHERE id = $8 AND org_id = $9`,
          [
            patch.name,
            capabilitiesJson,
            configJson,
            patch.sandbox.mode,
            patch.sandbox.backend,
            patch.sandbox.network,
            sandboxWorkspaceRoot,
            row.id,
            session.org.id,
          ],
        )

        const updated: DeviceRow = {
          ...row,
          name: patch.name,
          capabilities_json: capabilitiesJson,
          config_json: configJson,
          sandbox_mode: patch.sandbox.mode,
          sandbox_backend: patch.sandbox.backend,
          sandbox_network: patch.sandbox.network,
          sandbox_workspace_root: sandboxWorkspaceRoot,
        }

        if (patch.sandboxChanged) {
          await grantDeps.disposeAcpForDevice?.(session.org.id, row.id).catch(() => 0)
        }

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceUpdate,
          targetType: 'device',
          targetId: row.id,
          // Field names only: a token value must never reach the audit log.
          metadata: { name: updated.name, kind: updated.kind, changed: patch.changed },
          ip: clientIp(request),
        })

        if (patch.sandboxChanged) {
          await writeAudit(db, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.deviceSandboxUpdate,
            targetType: 'device',
            targetId: row.id,
            metadata: {
              mode: patch.sandbox.mode,
              backend: patch.sandbox.backend,
              network: patch.sandbox.network,
              hasWorkspaceRoot: Boolean(patch.sandbox.workspaceRoot),
            },
            ip: clientIp(request),
          })
        }

        return reply.send(rowToDevice(updated, options.nodeTunnels))
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete<{ Params: { id: string } }>(
    '/api/devices/:id',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const row = await loadOrgDevice(db, session.org.id, readDeviceId(request))
        // Hard delete is device-owner-only too: an admin's recourse for a
        // misbehaving device is disconnect (below), not removal.
        if (row.owner_user_id !== session.user.id) {
          throw new NotFoundError('device not found')
        }

        const at = nowIso()
        const ip = clientIp(request)
        const { activeGrants: endedGrants, openBrowserSessions } = await withTransaction(db, async (tx) => {
          const activeGrants = await tx.all<{
            id: string
            grantee_user_id: string
            level: string
          }>(
            `SELECT id, grantee_user_id, level
               FROM device_grants
              WHERE org_id = $1 AND device_id = $2 AND ended_at IS NULL`,
            [session.org.id, row.id],
          )
          // Capture open browser sessions before DELETE FROM devices cascades
          // device_grant_browser_sessions away (#78).
          const sessionsToClose = await tx.all<{ session_id: string; session_key: string }>(
            `SELECT session_id, session_key
               FROM device_grant_browser_sessions
              WHERE org_id = $1 AND device_id = $2 AND closed_at IS NULL`,
            [session.org.id, row.id],
          )
          if (activeGrants.length > 0) {
            await tx.run(
              `UPDATE device_grants
                  SET ended_at = $1,
                      updated_at = $1,
                      end_reason = 'device_deleted',
                      ended_by_user_id = $2
                WHERE org_id = $3 AND device_id = $4 AND ended_at IS NULL`,
              [at, session.user.id, session.org.id, row.id],
            )
            const granteeIds = [...new Set(activeGrants.map((g) => g.grantee_user_id))]
            for (const granteeId of granteeIds) {
              await tx.run(
                `UPDATE scheduled_tasks
                    SET enabled = 0, next_run_at = NULL, updated_at = $1
                  WHERE org_id = $2 AND user_id = $3 AND device_id = $4 AND enabled = 1`,
                [at, session.org.id, granteeId, row.id],
              )
              await tx.run(
                `UPDATE queued_prompts
                    SET status = 'failed',
                        error = 'device access grant ended (device_deleted)',
                        resolved_at = $1
                  WHERE org_id = $2 AND user_id = $3 AND device_id = $4 AND status IN ('queued', 'paused')`,
                [at, session.org.id, granteeId, row.id],
              )
              await tx.run(
                `UPDATE device_grant_browser_sessions
                    SET close_requested_at = COALESCE(close_requested_at, $1)
                  WHERE org_id = $2 AND device_id = $3 AND user_id = $4 AND closed_at IS NULL`,
                [at, session.org.id, row.id, granteeId],
              )
            }
            for (const grant of activeGrants) {
              await writeAuditOrThrow(tx, {
                orgId: session.org.id,
                actorUserId: session.user.id,
                action: AUDIT_ACTIONS.deviceGrantRevoke,
                targetType: 'device',
                targetId: row.id,
                ip,
                metadata: {
                  deviceId: row.id,
                  ownerUserId: row.owner_user_id,
                  grantId: grant.id,
                  granteeUserId: grant.grantee_user_id,
                  level: grant.level,
                  endReason: 'device_deleted',
                  revokeAccessOnly: false,
                },
              })
            }
          }

          await tx.run('DELETE FROM devices WHERE id = $1 AND org_id = $2', [row.id, session.org.id])
          // A deleted device must not leave remote-desktop links pointing at a
          // device that no longer exists: clear the link (the row itself stays,
          // so its URL still opens as a plain link).
          await tx.run(
            'UPDATE workspaces SET device_id = NULL WHERE device_id = $1 AND org_id = $2',
            [row.id, session.org.id],
          )

          await writeAuditOrThrow(tx, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.deviceDelete,
            targetType: 'device',
            targetId: row.id,
            metadata: { name: row.name, kind: row.kind },
            ip,
          })

          return { activeGrants, openBrowserSessions: sessionsToClose }
        })

        revokeComputerUseGrantsForDevice(session.org.id, row.id, 'device_deleted')
        revokeCadMcpGrantsForDevice(session.org.id, row.id)
        options.nodeTunnels?.disconnectDevice(row.id, NODE_TUNNEL_CLOSE_REVOKED, 'device deleted')
        await grantDeps.disposeAcpForDevice?.(session.org.id, row.id).catch(() => 0)
        const granteeIds = [...new Set(endedGrants.map((g) => g.grantee_user_id))]
        const runCancelUserIds = row.owner_user_id
          ? [...new Set([...granteeIds, row.owner_user_id])]
          : granteeIds
        for (const targetUserId of runCancelUserIds) {
          if (grantDeps.runs) {
            await grantDeps.runs
              .cancelForUserOnDevice(
                session.org.id,
                targetUserId,
                row.id,
                grantDeps.cancelGraceMs ?? 5_000,
                'offboarded',
              )
              .catch(() => {})
          }
          if (grantDeps.disposeEphemeralForUserOnDevice) {
            await grantDeps
              .disposeEphemeralForUserOnDevice(session.org.id, targetUserId, row.id)
              .catch(() => {})
          }
        }
        if (openBrowserSessions.length > 0 && row.kind === 'open-terminal') {
          const config = parseOpenTerminalConfig(row.config_json)
          if (config) {
            const closeTab = grantDeps.closeBrowserTab ?? closeOpenTerminalBrowserSession
            for (const browserSession of openBrowserSessions) {
              await closeTab(config, {
                sessionId: browserSession.session_id,
                sessionKey: browserSession.session_key,
              }).catch(() => {})
            }
          }
        }
        for (const granteeId of granteeIds) {
          await createNotification(db, {
            userId: granteeId,
            orgId: session.org.id,
            type: 'device_grant',
            title: 'Device access ended',
            body: `Your access to ${row.name} ended because the device was deleted.`,
            deviceName: row.name,
          }).catch(() => {})
        }

        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // Disconnect: sever a device so the hub refuses all traffic to it
  // until its owner reconnects it. The device owner may disconnect their
  // own device; an org owner/admin may disconnect ANY device in the org
  // (the kill switch) — that is the only power they hold over another
  // user's device. Idempotent; audited once per actual transition.
  app.post<{ Params: { id: string } }>(
    '/api/devices/:id/disconnect',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const row = await loadOrgDevice(db, session.org.id, readDeviceId(request))
        const isDeviceOwner = row.owner_user_id === session.user.id
        const isOrgManager = session.role === 'owner' || session.role === 'admin'
        if (!isDeviceOwner && !isOrgManager) throw new NotFoundError('device not found')
        if (!row.disconnected_at) {
          const at = nowIso()
          const ip = clientIp(request)
          const endedGrants = await withTransaction(db, async (tx) => {
            const changed = await tx.run(
              'UPDATE devices SET disconnected_at = $1 WHERE id = $2 AND org_id = $3 AND disconnected_at IS NULL',
              [at, row.id, session.org.id],
            )
            if (changed === 0) return null
            const activeGrants = await tx.all<{
              id: string
              grantee_user_id: string
              level: string
            }>(
              `SELECT id, grantee_user_id, level
                 FROM device_grants
                WHERE org_id = $1 AND device_id = $2 AND ended_at IS NULL`,
              [session.org.id, row.id],
            )
            if (activeGrants.length > 0) {
              await tx.run(
                `UPDATE device_grants
                    SET ended_at = $1,
                        updated_at = $1,
                        end_reason = 'device_disconnected',
                        ended_by_user_id = $2
                  WHERE org_id = $3 AND device_id = $4 AND ended_at IS NULL`,
                [at, session.user.id, session.org.id, row.id],
              )
              const granteeIds = [...new Set(activeGrants.map((g) => g.grantee_user_id))]
              for (const granteeId of granteeIds) {
                await tx.run(
                  `UPDATE scheduled_tasks
                      SET enabled = 0, next_run_at = NULL, updated_at = $1
                    WHERE org_id = $2 AND user_id = $3 AND device_id = $4 AND enabled = 1`,
                  [at, session.org.id, granteeId, row.id],
                )
                await tx.run(
                  `UPDATE queued_prompts
                      SET status = 'failed',
                          error = 'device access grant ended (device_disconnected)',
                          resolved_at = $1
                    WHERE org_id = $2 AND user_id = $3 AND device_id = $4 AND status IN ('queued', 'paused')`,
                  [at, session.org.id, granteeId, row.id],
                )
              }
              for (const grant of activeGrants) {
                await writeAuditOrThrow(tx, {
                  orgId: session.org.id,
                  actorUserId: session.user.id,
                  action: AUDIT_ACTIONS.deviceGrantRevoke,
                  targetType: 'device',
                  targetId: row.id,
                  ip,
                  metadata: {
                    deviceId: row.id,
                    ownerUserId: row.owner_user_id,
                    grantId: grant.id,
                    granteeUserId: grant.grantee_user_id,
                    level: grant.level,
                    endReason: 'device_disconnected',
                    revokeAccessOnly: false,
                  },
                })
              }
            }
            // Queue close for ALL open browser sessions on the device (not only granted ones).
            await tx.run(
              `UPDATE device_grant_browser_sessions
                  SET close_requested_at = COALESCE(close_requested_at, $1)
                WHERE org_id = $2 AND device_id = $3 AND closed_at IS NULL`,
              [at, session.org.id, row.id],
            )
            await writeAuditOrThrow(tx, {
              orgId: session.org.id,
              actorUserId: session.user.id,
              action: AUDIT_ACTIONS.deviceDisconnect,
              targetType: 'device',
              targetId: row.id,
              metadata: { name: row.name, ownerUserId: row.owner_user_id },
              ip,
            })
            return activeGrants
          })
          if (endedGrants !== null) {
            row.disconnected_at = at
            revokeComputerUseGrantsForDevice(session.org.id, row.id, 'device_disconnected')
            revokeCadMcpGrantsForDevice(session.org.id, row.id)
            options.nodeTunnels?.disconnectDevice(row.id, NODE_TUNNEL_CLOSE_PAUSED, 'device disconnected')
            await grantDeps.disposeAcpForDevice?.(session.org.id, row.id).catch(() => 0)
            const granteeIds = [...new Set(endedGrants.map((g) => g.grantee_user_id))]
            const runCancelUserIds = row.owner_user_id
              ? [...new Set([...granteeIds, row.owner_user_id])]
              : granteeIds
            for (const targetUserId of runCancelUserIds) {
              if (grantDeps.runs) {
                await grantDeps.runs
                  .cancelForUserOnDevice(
                    session.org.id,
                    targetUserId,
                    row.id,
                    grantDeps.cancelGraceMs ?? 5_000,
                    'offboarded',
                  )
                  .catch(() => {})
              }
              if (grantDeps.disposeEphemeralForUserOnDevice) {
                await grantDeps
                  .disposeEphemeralForUserOnDevice(session.org.id, targetUserId, row.id)
                  .catch(() => {})
              }
            }
            await retryPendingBrowserSessionCloses(db, row.id, grantDeps.closeBrowserTab).catch(
              () => {},
            )
            for (const granteeId of granteeIds) {
              await createNotification(db, {
                userId: granteeId,
                orgId: session.org.id,
                type: 'device_grant',
                title: 'Device access ended',
                body: `Your access to ${row.name} ended because the device was disconnected.`,
                deviceName: row.name,
              }).catch(() => {})
            }
          }
        }
        return reply.send(isDeviceOwner ? rowToDevice(row, options.nodeTunnels) : rowToDeviceSummary(row))
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // Reconnect: device owner only — an admin who severed a device cannot
  // quietly restore it; the owner decides when their machine is back.
  app.post<{ Params: { id: string } }>(
    '/api/devices/:id/reconnect',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const row = await loadOwnedDeviceRow(db, session.org.id, session.user.id, readDeviceId(request))
        if (row.disconnected_at) {
          await db.run('UPDATE devices SET disconnected_at = NULL WHERE id = $1 AND org_id = $2', [
            row.id,
            session.org.id,
          ])
          row.disconnected_at = null
          // The device may have missed a credential deletion, a
          // disable or a target change while it was severed (#48).
          // Reconnecting is the owner saying it's reachable again, so
          // the stale entries get their retry now rather than waiting
          // for a sync nobody remembers to press. Best-effort on
          // purpose: a device that turns out not to be reachable yet
          // still reconnects, the rows stay stale with the reason, and
          // the check before the next run is the one that insists.
          await retryStaleDeviceMcpServers(db, {
            orgId: session.org.id,
            userId: session.user.id,
            device: row,
            deps,
          }).catch(() => [])
          await writeAudit(db, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.deviceReconnect,
            targetType: 'device',
            targetId: row.id,
            metadata: { name: row.name, ownerUserId: row.owner_user_id },
            ip: clientIp(request),
          })
        }
        return reply.send(rowToDevice(row, options.nodeTunnels))
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /* ----------------------------------------------------------------------- */
  /* Open Terminal file proxy                                                */
  /* ----------------------------------------------------------------------- */

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/devices/:id/files',
    async (request, reply) => {
      try {
        const { config, device, userId } = await requireOpenTerminalDevice(db, request)
        const path = readPathQuery(request, { required: false })
        const listing = await listOpenTerminalFiles(config, path ?? undefined)
        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: userId,
          action: AUDIT_ACTIONS.deviceFileList,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: { path: path ?? null },
        })
        return reply.send(listing)
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'file listing')
      }
    },
  )

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/devices/:id/dirs',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const device = await loadDeviceForUse(
          db,
          session.org.id,
          session.user.id,
          readDeviceId(request),
          'read',
        )
        const requested = readPathQuery(request, { required: false })
        if (device.kind === 'local') {
          if (!isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })) {
            throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
          }
          const workspaceRoot = configuredWorkspaceRoot()
          let realWorkspaceRoot: string | null = null
          if (workspaceRoot) {
            try {
              realWorkspaceRoot = await realpath(workspaceRoot)
            } catch {
              throw new HttpError(400, 'MOREHELM_WORKSPACE_ROOT does not exist on this host')
            }
          }
          const base = requested || realWorkspaceRoot || homedir()
          let resolved: string
          try {
            resolved = await realpath(base)
          } catch {
            throw new HttpError(400, `directory not found: ${base}`)
          }
          if (
            realWorkspaceRoot &&
            resolved !== realWorkspaceRoot &&
            !resolved.startsWith(realWorkspaceRoot + sep)
          ) {
            throw new ForbiddenError('path is outside MOREHELM_WORKSPACE_ROOT')
          }
          let entries
          try {
            entries = await readdir(resolved, { withFileTypes: true })
          } catch {
            throw new HttpError(400, `path is not a readable directory: ${base}`)
          }
          const directories = entries
            .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
            .map((e) => ({ name: e.name, path: join(resolved, e.name) }))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 200)
          const parentDir = dirname(resolved)
          const atJailRoot = realWorkspaceRoot !== null && resolved === realWorkspaceRoot
          await writeCoalescedDeviceReadAudit(db, {
            orgId: device.org_id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.deviceDirectoryList,
            deviceId: device.id,
            ownerUserId: device.owner_user_id,
            request,
            coalesceKey: resolved,
            metadata: { path: resolved },
          })
          return reply.send({
            path: resolved,
            parent: !atJailRoot && parentDir !== resolved ? parentDir : null,
            directories,
          })
        }
        if (device.kind === 'open-terminal') {
          const config = parseOpenTerminalConfig(device.config_json)
          if (!config) throw new HttpError(400, 'open-terminal device is missing baseUrl or token')
          const listing = await listOpenTerminalFiles(config, requested ?? undefined)
          const directories = listing.entries
            .filter((e) => e.type === 'directory' && !e.name.startsWith('.'))
            .map((e) => ({ name: e.name, path: e.path }))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 200)
          const parentDir = dirname(listing.path)
          await writeCoalescedDeviceReadAudit(db, {
            orgId: device.org_id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.deviceDirectoryList,
            deviceId: device.id,
            ownerUserId: device.owner_user_id,
            request,
            coalesceKey: listing.path,
            metadata: { path: listing.path },
          })
          return reply.send({
            path: listing.path,
            parent: parentDir !== listing.path ? parentDir : null,
            directories,
          })
        }
        throw new HttpError(400, 'directory browsing requires a local or open-terminal device')
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'directory listing')
      }
    },
  )

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/devices/:id/git',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, readDeviceId(request), 'read')
        const path = readPathQuery(request, { required: false })
        if (device.kind === 'local') {
          if (!isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })) {
            throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
          }
          if (!path) {
            throw new HttpError(400, 'path is required for git status on a local device')
          }
          const status = await getLocalGitStatus(path)
          await writeCoalescedDeviceReadAudit(db, {
            orgId: device.org_id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.deviceGitStatus,
            deviceId: device.id,
            ownerUserId: device.owner_user_id,
            request,
            coalesceKey: path,
            metadata: { path },
          })
          return reply.send(status)
        }
        if (device.kind !== 'open-terminal') {
          throw new HttpError(400, 'git status is only available for local and open-terminal devices')
        }
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) {
          throw new HttpError(400, 'open-terminal device is missing baseUrl or token')
        }
        const status = await getOpenTerminalGitStatus(config, path ?? undefined)
        await writeCoalescedDeviceReadAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceGitStatus,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          coalesceKey: path ?? '',
          metadata: { path: path ?? null },
        })
        return reply.send(status)
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'git status')
      }
    },
  )

  app.get<{
    Params: { id: string }
    Querystring: { path?: string; file?: string; staged?: string; untracked?: string }
  }>('/api/devices/:id/git/diff', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const device = await loadDeviceForUse(db, session.org.id, session.user.id, readDeviceId(request), 'read')
      const path = readPathQuery(request, { required: false })
      const query = asRecord(request.query)
      const file = typeof query.file === 'string' && query.file.trim() ? query.file.trim() : undefined
      const staged = query.staged === 'true' || query.staged === '1'
      const untracked = query.untracked === 'true' || query.untracked === '1'

      if (device.kind === 'local') {
        if (!isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })) {
          throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
        }
        if (!path) throw new HttpError(400, 'path is required for git diff on a local device')
        const diff = await getLocalGitDiff(path, { file, staged, untracked })
        await writeCoalescedDeviceReadAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceGitDiff,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          coalesceKey: `${path}\0${file ?? ''}\0${staged ? 1 : 0}${untracked ? 1 : 0}`,
          metadata: { path, file: file ?? null, staged, untracked },
        })
        return reply.send(diff)
      }
      if (device.kind !== 'open-terminal') {
        throw new HttpError(400, 'git diff is only available for local and open-terminal devices')
      }
      const config = parseOpenTerminalConfig(device.config_json)
      if (!config) throw new HttpError(400, 'open-terminal device is missing baseUrl or token')
      const diff = await getOpenTerminalGitDiff(config, {
        root: path ?? undefined,
        file,
        staged,
        untracked,
      })
      await writeCoalescedDeviceReadAudit(db, {
        orgId: device.org_id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.deviceGitDiff,
        deviceId: device.id,
        ownerUserId: device.owner_user_id,
        request,
        coalesceKey: `${path ?? ''}\0${file ?? ''}\0${staged ? 1 : 0}${untracked ? 1 : 0}`,
        metadata: { path: path ?? null, file: file ?? null, staged, untracked },
      })
      return reply.send(diff)
    } catch (err) {
      return sendDeviceProxyError(reply, err, 'git diff')
    }
  })

  app.post<{ Params: { id: string } }>('/api/devices/:id/git/commit', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const device = await loadDeviceForUse(db, session.org.id, session.user.id, readDeviceId(request), 'full')
      if (effectiveDeviceSandboxMode(device) === 'read-only') {
        throw new ForbiddenError('git commit is disabled on read-only sandboxed devices')
      }
      const body = asRecord(request.body)
      const path = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined
      const message = typeof body.message === 'string' ? body.message.trim() : ''
      if (!message) throw new HttpError(400, 'commit message is required')
      if (message.length > 4000) throw new HttpError(400, 'commit message is too long')
      const stageAll = body.stageAll === true
      const files = Array.isArray(body.files)
        ? body.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        : undefined

      let result
      if (device.kind === 'local') {
        if (!isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })) {
          throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
        }
        if (!path) throw new HttpError(400, 'path is required for git commit on a local device')
        const canonicalRoot = await resolveCanonicalCheckoutRoot({ kind: 'local', path })
        result = await gitLock.run(device.id, canonicalRoot, () =>
          commitLocalGit(path, { message, files, stageAll }),
        )
      } else if (device.kind === 'open-terminal') {
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) throw new HttpError(400, 'open-terminal device is missing baseUrl or token')
        const canonicalRoot = await resolveCanonicalCheckoutRoot({
          kind: 'open-terminal',
          path: path ?? '.',
        })
        result = await gitLock.run(device.id, canonicalRoot, () =>
          commitOpenTerminalGit(config, { root: path, message, files, stageAll }),
        )
      } else {
        throw new HttpError(400, 'git commit is only available for local and open-terminal devices')
      }

      await writeDeviceUseAudit(db, {
        orgId: device.org_id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.deviceGitCommit,
        deviceId: device.id,
        ownerUserId: device.owner_user_id,
        request,
        metadata: { path: path ?? null, stageAll, fileCount: files?.length ?? 0 },
      })
      return reply.send(result)
    } catch (err) {
      return sendDeviceProxyError(reply, err, 'git commit')
    }
  })

  app.post<{ Params: { id: string } }>('/api/devices/:id/git/pr', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const device = await loadDeviceForUse(db, session.org.id, session.user.id, readDeviceId(request), 'full')
      if (effectiveDeviceSandboxMode(device) === 'read-only') {
        throw new ForbiddenError('creating pull requests is disabled on read-only sandboxed devices')
      }
      const body = asRecord(request.body)
      const path = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined
      const title = typeof body.title === 'string' ? body.title.trim() : ''
      if (!title) throw new HttpError(400, 'PR title is required')
      if (title.length > 256) throw new HttpError(400, 'PR title is too long')
      const prBody = typeof body.body === 'string' ? body.body : ''
      const base = typeof body.base === 'string' && body.base.trim() ? body.base.trim() : undefined
      const draft = body.draft === true
      const push = body.push !== false

      let result
      if (device.kind === 'local') {
        if (!isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })) {
          throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
        }
        if (!path) throw new HttpError(400, 'path is required for opening a PR on a local device')
        const canonicalRoot = await resolveCanonicalCheckoutRoot({ kind: 'local', path })
        result = await gitLock.run(device.id, canonicalRoot, () =>
          createLocalGitPr(path, { title, body: prBody, base, draft, push }),
        )
      } else if (device.kind === 'open-terminal') {
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) throw new HttpError(400, 'open-terminal device is missing baseUrl or token')
        const canonicalRoot = await resolveCanonicalCheckoutRoot({
          kind: 'open-terminal',
          path: path ?? '.',
        })
        result = await gitLock.run(device.id, canonicalRoot, () =>
          createOpenTerminalGitPr(config, {
            root: path,
            title,
            body: prBody,
            base,
            draft,
            push,
          }),
        )
      } else {
        throw new HttpError(400, 'opening a PR is only available for local and open-terminal devices')
      }

      await writeDeviceUseAudit(db, {
        orgId: device.org_id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.deviceGitPrCreate,
        deviceId: device.id,
        ownerUserId: device.owner_user_id,
        request,
        metadata: { path: path ?? null, draft, pushed: push, prUrl: result.url ?? null },
      })
      return reply.send(result)
    } catch (err) {
      return sendDeviceProxyError(reply, err, 'pull request creation')
    }
  })

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    '/api/devices/:id/files/content',
    async (request, reply) => {
      try {
        const { config, device, userId } = await requireOpenTerminalDevice(db, request)
        const path = readPathQuery(request, { required: true })
        try {
          const file = await readOpenTerminalFile(config, path)
          await writeDeviceUseAudit(db, {
            orgId: device.org_id,
            actorUserId: userId,
            action: AUDIT_ACTIONS.deviceFileRead,
            deviceId: device.id,
            ownerUserId: device.owner_user_id,
            request,
            metadata: { path },
          })
          // Sent back on save, so a file that changed meanwhile isn't overwritten.
          return reply.send({ ...file, version: fileVersion(file.content) })
        } catch (err) {
          // Open Terminal answers 404 for a directory too; distinguish it so a
          // directory is a client error (400), not "file not found" (404).
          if (err instanceof OpenTerminalRequestError && err.kind === 'not_found') {
            if (await isOpenTerminalDirectory(config, path)) {
              throw new HttpError(400, 'path is a directory')
            }
          }
          throw err
        }
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'file read')
      }
    },
  )
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Session + owner-scoped device lookup for the file proxy (the device-use
 * gate: another member's device is a 404, a disconnected device a 409).
 * Throws 401 (no session), 404 (unknown/foreign/not-yours device), 409
 * (disconnected), 400 (not an open-terminal device, or missing connection
 * settings).
 */
async function requireOpenTerminalDevice(
  db: Db,
  request: FastifyRequest,
): Promise<{ config: OpenTerminalConfig; device: DeviceAccessRow; userId: string }> {
  const session = await requireSession(db, request)
  const deviceId = readDeviceId(request)
  const row = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'read')
  if (row.kind !== 'open-terminal') {
    throw new HttpError(400, 'device does not support files: only open-terminal devices do')
  }
  const config = parseOpenTerminalConfig(row.config_json)
  if (!config) throw new HttpError(400, 'device has no baseUrl configured')
  return { config, device: row, userId: session.user.id }
}

function readDeviceId(request: FastifyRequest): string {
  const raw = (request.params as { id?: unknown } | undefined)?.id
  if (typeof raw !== 'string' || raw.length === 0) throw new HttpError(400, 'device id is required')
  return raw
}

/**
 * Org-scoped device lookup for PATCH/DELETE. A foreign device is
 * indistinguishable from an unknown one: the query is never global.
 */
async function loadOrgDevice(db: Db, orgId: string, deviceId: string): Promise<DeviceRow> {
  const row = await db.get<DeviceRow>(
    `SELECT ${DEVICE_COLUMNS}
       FROM devices
      WHERE id = $1 AND org_id = $2`,
    [deviceId, orgId],
  )
  if (!row) throw new NotFoundError('device not found')
  return row
}

/** The validated effect of one PATCH /api/devices/:id body. */
interface DevicePatch {
  name: string
  /** Serialized sealed config, or the original row for a name-only edit. */
  configJson: string | null
  capabilities: Device['capabilities']
  sandbox: DeviceSandboxPolicy
  sandboxChanged: boolean
  /** Names of the fields whose value actually changed (never their values). */
  changed: string[]
}

/**
 * Validate a PATCH body against the stored row.
 *
 * A local device can edit `name` and `sandbox`; an open-terminal device also
 * accepts `baseUrl` and `token`. Omitted open-terminal fields keep their stored
 * value (so an omitted token keeps the current token), while a supplied one is
 * validated and replaces it. `kind` is immutable. Throws a 400 for anything
 * else; the returned capabilities follow from the resulting configuration.
 */
async function parseDevicePatch(body: Record<string, unknown>, row: DeviceRow): Promise<DevicePatch> {
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(body, key)

  if (has('kind') && body.kind !== row.kind) {
    throw new HttpError(400, 'device kind cannot be changed')
  }

  const changed: string[] = []
  let name = row.name
  if (has('name')) {
    name = parseDeviceName(body.name)
    if (name !== row.name) changed.push('name')
  }

  const currentSandbox = deviceSandboxPolicyFromRow(row)
  let sandbox = currentSandbox
  let sandboxChanged = false
  if (has('sandbox')) {
    sandbox = parseDeviceSandboxPolicy(body.sandbox)
    if (!sandboxPoliciesEqual(currentSandbox, sandbox)) {
      sandboxChanged = true
      changed.push('sandbox')
    }
  }

  if (row.kind === 'local') {
    if (has('baseUrl') || has('token')) {
      throw new HttpError(400, 'local devices only support editing the name and sandbox')
    }
    if (!has('name') && !has('sandbox')) throw new HttpError(400, 'name or sandbox is required')
    if (sandbox.mode !== 'none') {
      throw new HttpError(
        400,
        'Local hub devices execute directly on the hub host and cannot use a sandbox mode; use an open-terminal node for workspace or read-only sandboxing.',
      )
    }
    return {
      name,
      configJson: null,
      capabilities: localDeviceCapabilities(),
      sandbox,
      sandboxChanged,
      changed,
    }
  }

  if (!has('name') && !has('baseUrl') && !has('token') && !has('sandbox')) {
    throw new HttpError(400, 'name, baseUrl, token or sandbox is required')
  }

  const existing = inspectOpenTerminalConfig(row.config_json)
  let baseUrl = existing.baseUrl
  let token = existing.token
  const connectionUpdate = has('baseUrl') || has('token')
  if (existing.transport === 'tunnel' && connectionUpdate) {
    throw new HttpError(400, 'tunneled devices cannot edit baseUrl or token directly; rotate the tunnel token instead')
  }

  if (has('baseUrl')) {
    baseUrl = parseDeviceBaseUrl(body.baseUrl)
    if (baseUrl !== existing.baseUrl) changed.push('baseUrl')
  }
  if (has('token')) {
    token = parseDeviceToken(body.token)
    if (token !== existing.token) changed.push('token')
  }

  if (!baseUrl) {
    // A token with nowhere to be sent cannot be stored; only the name/sandbox changed.
    if (has('token')) throw new HttpError(400, 'baseUrl is required before a token can be set')
    return {
      name,
      configJson: null,
      capabilities: NON_LOCAL_DEVICE_CAPABILITIES,
      sandbox,
      sandboxChanged,
      changed,
    }
  }

  if (!connectionUpdate) {
    // A rename or sandbox edit neither needs the instance key nor rewrites/seals the token.
    // Preserve legacy rows byte-for-byte until a token/baseUrl edit migrates them.
    return {
      name,
      configJson: row.config_json,
      capabilities: existing.hasToken
        ? OPEN_TERMINAL_DEVICE_CAPABILITIES
        : NON_LOCAL_DEVICE_CAPABILITIES,
      sandbox,
      sandboxChanged,
      changed,
    }
  }

  // The resulting URL, not just a supplied one: a token-only edit on a
  // row that predates this check shouldn't quietly re-arm an address
  // the hub won't dial. A rename never gets here, so a device whose
  // name has started resolving somewhere blocked can still be renamed
  // and deleted.
  await assertDeviceBaseUrlSaveable(baseUrl)

  if (existing.tokenUnavailable && !has('token')) {
    // A baseUrl edit retains the credential, so it must be decryptable before
    // that credential can be resealed. A replacement token is still allowed.
    throw new HttpError(
      503,
      'the stored Open Terminal device token cannot be decrypted; check INSTANCE_SECRET_KEY or supply a replacement token',
    )
  }

  // This also migrates a readable legacy plaintext token on its next
  // token/baseUrl update. Missing/invalid keys throw 503 before any DB write.
  const configJson = serializeOpenTerminalConfig({ baseUrl, token })
  const capabilities = token ? OPEN_TERMINAL_DEVICE_CAPABILITIES : NON_LOCAL_DEVICE_CAPABILITIES
  return { name, configJson, capabilities, sandbox, sandboxChanged, changed }
}

function parseDeviceName(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'name is required')
  const name = value.trim()
  if (name.length === 0) throw new HttpError(400, 'name is required')
  if (name.length > MAX_DEVICE_NAME_LENGTH) {
    throw new HttpError(400, `name must be ${MAX_DEVICE_NAME_LENGTH} characters or fewer`)
  }
  return name
}

/**
 * Refuse a device address the hub must never dial, at the moment it's
 * saved rather than the moment someone opens a pane.
 *
 * An unresolvable name passes on purpose -- the machine may not be up
 * yet, and pairing it in advance is a real flow -- while a literal
 * metadata address, a metadata hostname and a name with nothing but
 * blocked addresses are all a 400 here. A `.local` name answering with
 * link-local entries beside its LAN address isn't: the connect-time
 * transports pin to the usable addresses, so the rest are never
 * candidates. This is the courtesy check that
 * gives a person the error while they're looking at the field; the
 * check that counts runs again at connect time in the adapter, where
 * the answer is pinned and a name can't rebind out from under it.
 */
async function assertDeviceBaseUrlSaveable(baseUrl: string): Promise<void> {
  await validateOpenTerminalBaseUrl(baseUrl, { failOnDnsError: false })
}

/** A supplied baseUrl must be a non-empty absolute http(s) URL (never cleared). */
function parseDeviceBaseUrl(value: unknown): string {
  const baseUrl = normaliseOpenTerminalBaseUrl(value)
  if (!baseUrl) throw new HttpError(400, 'baseUrl must be an http(s) URL')
  return baseUrl
}

/** A supplied token replaces the stored one; blank is rejected, not "keep". */
function parseDeviceToken(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'token must be a string')
  const token = value.trim()
  if (token.length === 0) throw new HttpError(400, 'token must not be blank')
  if (token.length > MAX_TOKEN_LENGTH) {
    throw new HttpError(400, `token must be ${MAX_TOKEN_LENGTH} characters or fewer`)
  }
  return token
}

function readPathQuery(request: FastifyRequest, options: { required: true }): string
function readPathQuery(request: FastifyRequest, options: { required: false }): string | null
function readPathQuery(request: FastifyRequest, options: { required: boolean }): string | null {
  const raw = (request.query as { path?: unknown } | undefined)?.path
  if (raw === undefined || raw === null || raw === '') {
    if (options.required) throw new HttpError(400, 'path is required')
    return null
  }
  if (typeof raw !== 'string') throw new HttpError(400, 'path must be a string')
  if (raw.includes('\0')) throw new HttpError(400, 'path contains an invalid character')
  return raw
}

/** Map adapter/tenancy failures onto the documented device-proxy statuses. */
export function sendDeviceProxyError(reply: FastifyReply, err: unknown, action: string): void {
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

/**
 * Validate the optional `baseUrl`/`token` fields of POST /api/devices.
 * Both are optional (an open-terminal device can be registered before its
 * agent is reachable); an unusable `baseUrl` is a 400.
 */
function parseCreateConfig(body: Record<string, unknown>): OpenTerminalConfig | null {
  const rawBaseUrl = body.baseUrl
  const rawToken = body.token

  let baseUrl: string | null = null
  if (rawBaseUrl !== undefined && rawBaseUrl !== null && rawBaseUrl !== '') {
    baseUrl = normaliseOpenTerminalBaseUrl(rawBaseUrl)
    if (!baseUrl) {
      throw new HttpError(400, 'baseUrl must be an http(s) URL')
    }
  }

  let token = ''
  if (rawToken !== undefined && rawToken !== null && rawToken !== '') {
    if (typeof rawToken !== 'string') throw new HttpError(400, 'token must be a string')
    const trimmed = rawToken.trim()
    if (trimmed.length > MAX_TOKEN_LENGTH) {
      throw new HttpError(400, `token must be ${MAX_TOKEN_LENGTH} characters or fewer`)
    }
    token = trimmed
  }

  if (!baseUrl) return null
  return { baseUrl, token }
}

function parseCapabilities(json: string): Device['capabilities'] {
  const fallback: Device['capabilities'] = {
    terminal: false,
    files: false,
    browser: false,
    desktop: false,
    harnesses: [],
  }
  try {
    const parsed = JSON.parse(json) as Partial<Device['capabilities']>
    if (parsed === null || typeof parsed !== 'object') return fallback
    return {
      terminal: parsed.terminal === true,
      files: parsed.files === true,
      browser: parsed.browser === true,
      desktop: parsed.desktop === true,
      harnesses: Array.isArray(parsed.harnesses)
        ? parsed.harnesses.filter((id): id is HarnessId => HARNESS_IDS.includes(id as HarnessId))
        : [],
    }
  } catch {
    return fallback
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
