/**
 * Source-device binding & outbound-tunnel streaming transport for org-shared
 * models (schema v74).
 *
 * Security invariants:
 * - Only the owner of `sourceDeviceId` may create or edit a device-bound share.
 * - `sourcePort` is restricted to `SHARED_MODEL_SOURCE_PORTS` (8080, 8888,
 *   11434, 1234, 8000) both on save and on every proxy/discover request.
 * - Tunnel requests never pass raw `authorization` headers; sealed upstream
 *   API keys are passed exclusively via `upstreamBearer` for `targetPort`
 *   requests so the node never leaks `open-terminal.key`.
 * - Direct (LAN/Tailscale) devices continue using the pinned-DNS `base_url`
 *   proxy path.
 */
import {
  SHARED_MODEL_SOURCE_PORTS,
  isAllowedSharedModelSourcePort,
  type LocalProviderKind,
  type SharedModelSourceDevice,
  type SharedModelSourcePort,
} from '@morehelm/shared'
import type { Db } from './db.js'
import {
  findConnectedNodeTunnelManager,
  isAnyNodeTunnelConnected,
  type NodeTunnelManager,
} from './device/node-tunnel-manager.js'
import {
  OpenTerminalRequestError,
  inspectOpenTerminalConfig,
} from './device/open-terminal.js'
import {
  normalizeLocalProviderBaseUrl,
  readOpenAiModels,
} from './local-providers.js'
import type { OrgSharedModelRow } from './shared-models.js'
import { SsrfBlockedError, validateOutboundUrl } from './ssrf.js'
import { BadRequestError, ForbiddenError, NotFoundError } from './tenancy.js'

export interface SharedModelTunnelFetchOptions {
  method?: 'GET' | 'POST' | 'HEAD'
  headers?: Record<string, string>
  body?: string | Uint8Array | Buffer
  timeoutMs?: number
  signal?: AbortSignal
  targetPort: SharedModelSourcePort
  stream?: boolean
  upstreamBearer?: string
}

export interface SharedModelTunnelClient {
  isConnected(deviceId: string): boolean
  fetch(
    deviceId: string,
    pathname: string,
    options: SharedModelTunnelFetchOptions,
  ): Promise<Response>
}

/**
 * Default adapter backed by the hub's live `NodeTunnelManager` registry.
 * Passes `targetPort`, `stream`, and `upstreamBearer` through to
 * `NodeTunnelManager.fetch`.
 */
export function createNodeTunnelSharedModelClient(
  nodeTunnels?: NodeTunnelManager,
): SharedModelTunnelClient {
  return {
    isConnected(deviceId: string): boolean {
      return nodeTunnels ? nodeTunnels.isConnected(deviceId) : isAnyNodeTunnelConnected(deviceId)
    },
    fetch(
      deviceId: string,
      pathname: string,
      options: SharedModelTunnelFetchOptions,
    ): Promise<Response> {
      const manager = nodeTunnels ?? findConnectedNodeTunnelManager(deviceId)
      if (!manager || !manager.isConnected(deviceId)) {
        return Promise.reject(
          new OpenTerminalRequestError(
            'upstream',
            'open-terminal is unreachable: device tunnel is offline',
            undefined,
            true,
            'ECONNREFUSED',
          ),
        )
      }
      return manager.fetch(deviceId, pathname, options)
    },
  }
}

export class SourceDeviceOfflineError extends Error {
  readonly status = 503
  constructor(
    message: string,
    readonly code: 'source_device_offline' | 'tunnel_outdated' = 'source_device_offline',
  ) {
    super(message)
    this.name = 'SourceDeviceOfflineError'
  }
}

export interface SourceDeviceRow {
  id: string
  org_id: string
  owner_user_id: string | null
  name: string
  kind: string
  config_json: string | null
  disconnected_at: string | null
}

/**
 * Load one org-scoped device row for shared-model ownership verification,
 * status display, or authorized proxy dispatch.
 */
async function loadSourceDeviceRow(
  db: Db,
  orgId: string,
  deviceId: string,
): Promise<SourceDeviceRow | undefined> {
  return db.get<SourceDeviceRow>(
    `SELECT id, org_id, owner_user_id, name, kind, config_json, disconnected_at
       FROM devices
      WHERE id = $1 AND org_id = $2`,
    [deviceId, orgId],
  )
}

export interface ResolvedSourceDeviceSave {
  sourceDeviceId: string
  sourcePort: SharedModelSourcePort
  baseUrl: string
  transport: 'tunnel' | 'direct'
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1'
}

/**
 * Validate and resolve optional source-device binding on `PUT /api/shared-models/:slug`.
 *
 * Enforces that only the owner of the existing (if any) and target source
 * device may create or modify a device-bound share, and that `sourcePort` is
 * on the fixed loopback model-server allowlist.
 */
export async function resolveSourceDeviceForSave(
  db: Db,
  orgId: string,
  userId: string,
  existing: OrgSharedModelRow | undefined,
  input: {
    sourceDeviceId?: unknown
    sourcePort?: unknown
    rawBaseUrl?: unknown
  },
): Promise<ResolvedSourceDeviceSave | null> {
  // If editing an existing device-bound share, only that device's owner may edit it.
  if (existing?.source_device_id) {
    const existingDevice = await loadSourceDeviceRow(db, orgId, existing.source_device_id)
    if (existingDevice && existingDevice.owner_user_id !== userId) {
      throw new ForbiddenError('only the owner of the source device can edit this shared model')
    }
  }

  const rawDeviceId =
    typeof input.sourceDeviceId === 'string' ? input.sourceDeviceId.trim() : ''
  const hasDeviceId = rawDeviceId.length > 0
  const hasPort = input.sourcePort !== undefined && input.sourcePort !== null && input.sourcePort !== ''

  if (!hasDeviceId && !hasPort) {
    return null
  }
  if (!hasDeviceId || !hasPort) {
    throw new BadRequestError('sourceDeviceId and sourcePort must both be provided together')
  }

  const parsedPort =
    typeof input.sourcePort === 'number'
      ? input.sourcePort
      : typeof input.sourcePort === 'string' && /^\d+$/.test(input.sourcePort.trim())
        ? Number(input.sourcePort.trim())
        : NaN
  if (!isAllowedSharedModelSourcePort(parsedPort)) {
    throw new BadRequestError(
      `sourcePort must be one of: ${SHARED_MODEL_SOURCE_PORTS.join(', ')}`,
    )
  }

  const device = await loadSourceDeviceRow(db, orgId, rawDeviceId)
  if (!device) {
    throw new NotFoundError('source device not found')
  }
  if (device.owner_user_id !== userId) {
    throw new ForbiddenError('only the owner of the source device can share a model from it')
  }
  if (device.kind !== 'open-terminal') {
    throw new BadRequestError('sourceDeviceId must be a paired computer')
  }

  const stored = inspectOpenTerminalConfig(device.config_json)
  if (stored.transport === 'tunnel') {
    return {
      sourceDeviceId: device.id,
      sourcePort: parsedPort,
      baseUrl: `tunnel://${device.id}:${parsedPort}`,
      transport: 'tunnel',
    }
  }

  // Direct (LAN/Tailscale) device: derive or validate a hub-reachable baseUrl.
  let candidateBaseUrl = normalizeLocalProviderBaseUrl(input.rawBaseUrl)
  if (candidateBaseUrl) {
    try {
      const parsed = new URL(candidateBaseUrl)
      if (isLoopbackHostname(parsed.hostname)) {
        candidateBaseUrl = null
      }
    } catch {
      candidateBaseUrl = null
    }
  }
  if (!candidateBaseUrl) {
    if (!stored.baseUrl) {
      throw new BadRequestError('source device does not have a reachable base URL configured')
    }
    try {
      const devUrl = new URL(stored.baseUrl)
      const host = devUrl.hostname.includes(':') ? `[${devUrl.hostname}]` : devUrl.hostname
      candidateBaseUrl = `http://${host}:${parsedPort}`
    } catch {
      throw new BadRequestError('source device does not have a valid base URL configured')
    }
  }
  try {
    await validateOutboundUrl(candidateBaseUrl, {
      policy: 'device',
      requireHttps: false,
      resolveDns: false,
      label: 'shared model baseUrl',
    })
  } catch (err) {
    if (err instanceof SsrfBlockedError) throw new BadRequestError(err.message)
    throw err
  }

  return {
    sourceDeviceId: device.id,
    sourcePort: parsedPort,
    baseUrl: candidateBaseUrl,
    transport: 'direct',
  }
}

/**
 * Resolve live source-device metadata for a list of shared-model rows so
 * `GET /api/shared-models` and `PUT /api/shared-models/:slug` can render
 * "Hosted on <Device> (Tunnel)" and live online/offline status without
 * exposing raw `127.0.0.1` URLs.
 */
export async function loadSourceDeviceStatuses(
  db: Db,
  orgId: string,
  rows: readonly OrgSharedModelRow[],
  tunnelClient: SharedModelTunnelClient,
): Promise<Map<string, SharedModelSourceDevice>> {
  const out = new Map<string, SharedModelSourceDevice>()
  const uniqueIds = new Set<string>()
  for (const row of rows) {
    if (row.source_device_id) uniqueIds.add(row.source_device_id)
  }
  if (uniqueIds.size === 0) return out

  const deviceById = new Map<string, SourceDeviceRow | undefined>()
  await Promise.all(
    [...uniqueIds].map(async (deviceId) => {
      deviceById.set(deviceId, await loadSourceDeviceRow(db, orgId, deviceId))
    }),
  )

  for (const row of rows) {
    if (!row.source_device_id || !isAllowedSharedModelSourcePort(row.source_port)) continue
    const device = deviceById.get(row.source_device_id)
    if (!device) {
      out.set(row.slug, {
        deviceId: row.source_device_id,
        deviceName: null,
        port: row.source_port,
        transport: row.base_url.startsWith('tunnel://') ? 'tunnel' : 'direct',
        online: false,
        disconnected: true,
      })
      continue
    }
    const stored = inspectOpenTerminalConfig(device.config_json)
    const transport: 'tunnel' | 'direct' = stored.transport === 'tunnel' ? 'tunnel' : 'direct'
    const disconnected = device.disconnected_at !== null
    const online = !disconnected && (transport === 'tunnel' ? tunnelClient.isConnected(device.id) : true)
    out.set(row.slug, {
      deviceId: device.id,
      deviceName: device.name,
      port: row.source_port,
      transport,
      online,
      disconnected,
    })
  }
  return out
}

export interface TunnelProxyTarget {
  deviceId: string
  deviceName: string
  targetPort: SharedModelSourcePort
}

/**
 * Determine whether a shared-model proxy or discover call should route over
 * the outbound tunnel. Returns `null` when the endpoint uses the Direct
 * `base_url` path; throws `SourceDeviceOfflineError` (503) when a bound source
 * device is deleted, severed, or its tunnel is offline.
 */
export async function resolveTunnelTargetForProxy(
  db: Db,
  orgId: string,
  row: OrgSharedModelRow,
  tunnelClient: SharedModelTunnelClient,
): Promise<TunnelProxyTarget | null> {
  if (!row.source_device_id || row.source_port === null || row.source_port === undefined) {
    if (row.base_url.startsWith('tunnel://')) {
      throw new SourceDeviceOfflineError(
        'Hosting device for this shared model is no longer connected to the workspace.',
      )
    }
    return null
  }
  if (!isAllowedSharedModelSourcePort(row.source_port)) {
    throw new SourceDeviceOfflineError(
      'Shared model source port is not in the allowed port list.',
    )
  }
  const device = await loadSourceDeviceRow(db, orgId, row.source_device_id)
  if (!device) {
    throw new SourceDeviceOfflineError(
      'Hosting device for this shared model is no longer available.',
    )
  }
  if (device.disconnected_at !== null) {
    throw new SourceDeviceOfflineError(
      `Hosting device "${device.name}" is disconnected. Reconnect it to use this shared model.`,
    )
  }
  const stored = inspectOpenTerminalConfig(device.config_json)
  if (stored.transport !== 'tunnel') {
    return null
  }
  if (!tunnelClient.isConnected(device.id)) {
    throw new SourceDeviceOfflineError(
      `Hosting device "${device.name}" is offline (outbound tunnel disconnected).`,
    )
  }
  return {
    deviceId: device.id,
    deviceName: device.name,
    targetPort: row.source_port,
  }
}

export function mapTunnelRequestError(
  err: unknown,
  target: TunnelProxyTarget,
  tunnelClient: SharedModelTunnelClient,
): never {
  if (err instanceof OpenTerminalRequestError) {
    if (err.causeCode === 'TUNNEL_OUTDATED') {
      throw new SourceDeviceOfflineError(err.message, 'tunnel_outdated')
    }
    if (err.causeCode === 'ECONNREFUSED' || err.causeCode === 'ECONNRESET') {
      if (!tunnelClient.isConnected(target.deviceId)) {
        throw new SourceDeviceOfflineError(
          `Hosting device "${target.deviceName}" is offline (outbound tunnel disconnected).`,
        )
      }
      throw new SourceDeviceOfflineError(
        `Model server on "${target.deviceName}" (port ${target.targetPort}) is not responding.`,
      )
    }
    if (err.causeCode === 'ETIMEDOUT') {
      throw new SourceDeviceOfflineError(
        `Model server on "${target.deviceName}" (port ${target.targetPort}) did not answer in time.`,
      )
    }
  }
  throw err
}

/** GET one JSON document from a tunnel-bound model server; `body` is null when it isn't JSON. */
export async function fetchJsonViaTunnel(input: {
  tunnelClient: SharedModelTunnelClient
  target: TunnelProxyTarget
  pathname: string
  apiKey: string | null
  timeoutMs: number
}): Promise<{ status: number; body: unknown }> {
  const { tunnelClient, target, pathname, apiKey, timeoutMs } = input
  let res: Response
  try {
    res = await tunnelClient.fetch(target.deviceId, pathname, {
      method: 'GET',
      headers: { accept: 'application/json' },
      targetPort: target.targetPort,
      timeoutMs,
      ...(apiKey ? { upstreamBearer: apiKey } : {}),
    })
  } catch (err) {
    mapTunnelRequestError(err, target, tunnelClient)
  }
  const text = await res.text()
  try {
    return { status: res.status, body: JSON.parse(text) as unknown }
  } catch {
    return { status: res.status, body: null }
  }
}

/**
 * Probe models on a tunnel-bound shared model endpoint via the loopback channel.
 */
export async function discoverModelsViaTunnel(input: {
  tunnelClient: SharedModelTunnelClient
  target: TunnelProxyTarget
  kind: LocalProviderKind
  providerId: string
  apiKey: string | null
  timeoutMs?: number
}): Promise<{ models: string[] }> {
  const { tunnelClient, target, kind, providerId, apiKey, timeoutMs = 10_000 } = input

  const fetchJson = (pathname: string) =>
    fetchJsonViaTunnel({ tunnelClient, target, pathname, apiKey, timeoutMs })

  if (kind === 'ollama') {
    const tags = await fetchJson('/api/tags')
    if (
      tags.status === 200 &&
      tags.body &&
      typeof tags.body === 'object' &&
      Array.isArray((tags.body as { models?: unknown }).models)
    ) {
      const names = ((tags.body as { models: unknown[] }).models)
        .map((entry) =>
          entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string'
            ? (entry as { name: string }).name.trim()
            : '',
        )
        .filter((name) => name.length > 0)
      return { models: names }
    }
  }

  const openai = await fetchJson('/v1/models')
  if (openai.status !== 200) {
    throw new Error(`model server on "${target.deviceName}" answered HTTP ${openai.status}`)
  }
  const probed = readOpenAiModels(openai.body, kind === 'unsloth' ? 'unsloth' : 'custom', providerId)
  const prefix = `${providerId}/`
  const bareIds = probed.models
    .map((m) => (m.id.startsWith(prefix) ? m.id.slice(prefix.length) : m.id))
    .filter((id) => id.length > 0)
  return { models: bareIds }
}
