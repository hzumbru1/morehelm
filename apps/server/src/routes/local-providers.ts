/**
 * Local-provider endpoints (Settings → Providers).
 *
 * Contract: docs/providers-models.md "Local providers".
 *
 * - `GET /api/devices/:deviceId/local-providers` — the org's configured
 *   local endpoints for one device (Ollama / LM Studio / vLLM / custom
 *   OpenAI-compatible). Any org member may read it; a missing or foreign
 *   device is 404.
 * - `PUT /api/devices/:deviceId/local-providers/:provider` — configure (or
 *   reconfigure) one endpoint: `{ kind, baseUrl, models?, apiKey? }`.
 *   Owners/admins only. A built-in kind's provider id must be the kind itself
 *   (`ollama`/`ollama`); a custom endpoint takes any other provider id and
 *   its model list (`models`, one id per entry). Built-in kinds discover
 *   their models live, so `models` must be empty for them. `apiKey` is the
 *   endpoint's optional API key for servers that require one: a string
 *   replaces the stored key (sealed, write-only), `null` or `""` clears
 *   it, and omitting the field keeps the stored key. Updating an
 *   endpoint that is delivered to a remote device does not touch the
 *   device — the delivery goes stale (`deliveredStale` in the list) until
 *   it is re-delivered.
 * - `DELETE /api/devices/:deviceId/local-providers/:provider` — remove the
 *   endpoint configuration. Owners/admins only; 404 when none is
 *   configured, 409 while a delivery stands (remove the delivery first,
 *   so the guarded removal on the device is not lost).
 * - `POST /api/devices/:deviceId/local-providers/:provider/deliver` —
 *   deliver the endpoint into an `open-terminal` device's OpenCode config
 *   (`src/device/local-providers.ts`). Owners/admins only; 404 when no
 *   endpoint is configured, 400 for a local device (local runs receive the
 *   endpoint through `OPENCODE_CONFIG_CONTENT` instead), 409 when the
 *   device already holds its own endpoint for the provider, 422 when the
 *   device config cannot be merged safely.
 * - `DELETE /api/devices/:deviceId/local-providers/:provider/deliver` —
 *   remove a previously delivered endpoint from the device (guarded: it
 *   refuses with 409 when the on-device entry changed since delivery).
 *   Owners/admins only; 404 when nothing was delivered.
 * - `POST /api/devices/:deviceId/local-providers/:provider/discover` —
 *   probe the endpoint now and return its models (local devices only — the
 *   hub cannot reach a remote device's loopback). Owners/admins only; a
 *   failed probe is a 200 with an `error` field and no models, so the UI
 *   can explain what to do. Used to fill a custom endpoint's model list
 *   and to test a connection.
 *
 * Endpoint writes are audited as `local.provider.set` /
 * `local.provider.delete` / `local.provider.deliver` /
 * `local.provider.undeliver` with only the provider, kind, device and a
 * `hasApiKey` boolean in the metadata — the key itself is sealed at rest
 * and never returned, logged or audited.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type {
  DeviceLocalProvider,
  DeviceLocalProviders,
  LocalProviderKind,
  LocalProviderProbe,
  ModelServerScanResult,
  Role,
} from '@morehelm/shared'
import type { Db } from '../db.js'
import { nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  assertDeviceConnected,
  assertLocalDeviceAllowed,
  loadOwnedDeviceRow,
  type DeviceAccessRow,
} from '../device-access.js'
import {
  OpenTerminalRequestError,
  inspectOpenTerminalConfig,
  parseOpenTerminalConfig,
} from '../device/open-terminal.js'
import { scanOpenTerminalLoopbackServers } from '../device/remote-scan.js'
import {
  DeviceLocalProviderConfigError,
  deliverLocalProviderToDevice,
  localProviderHash,
  removeDeliveredLocalProviderFromDevice,
} from '../device/local-providers.js'
import { deliveredSettingsFingerprint } from '../device/delivery-fingerprint.js'
import {
  BadRequestError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  BUILTIN_LOCAL_PROVIDER_KINDS,
  MODEL_SERVER_SCAN_ALLOWLIST,
  defaultBaseUrlForKind,
  discoverTailscaleScanHosts,
  isLocalProviderKind,
  isSafeNetworkScanHost,
  loadDeviceLocalProviders,
  localProviderConfigEntry,
  localProviderDisplayName,
  normalizeLocalProviderBaseUrl,
  openLocalProviderApiKey,
  parseLocalProviderModels,
  probeLocalEndpoint,
  scanAllowlistedModelServers,
  sealLocalProviderApiKey,
  storedLocalProviderModels,
  type DeviceLocalProviderRow,
  type NetworkScanHost,
} from '../local-providers.js'
import { isProviderId, MAX_CREDENTIAL_SECRET_LENGTH } from '../providers.js'
import type { AcpSessionPool } from '../acp/session-pool.js'

/** Device row as needed to resolve a local-provider lookup. */
interface LocalProviderDeviceRow {
  id: string
  kind: string
  config_json: string | null
}

export interface LocalProviderRouteOptions {
  /** Optional scanner override (tests pass a fake to avoid touching live local servers). */
  scanModelServers?: typeof scanAllowlistedModelServers
  /** Optional remote Open Terminal loopback scanner override for tests. */
  scanRemoteDeviceLoopback?: typeof scanOpenTerminalLoopbackServers
  /** Optional Tailscale/network host discovery override for tests. */
  discoverNetworkHosts?: () => Promise<NetworkScanHost[]>
  /** Warm ACP session pool disposed when local provider endpoints/keys change. */
  acpSessionPool?: AcpSessionPool
}

export function registerLocalProviderRoutes(
  app: FastifyInstance,
  db: Db,
  options: LocalProviderRouteOptions = {},
): void {
  app.get('/api/devices/:deviceId/local-providers', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const device = await loadDevice(db, session.org.id, session.user.id, deviceIdParam(request))
      const rows = await loadDeviceLocalProviders(db, session.org.id, device.id)
      const body: DeviceLocalProviders = {
        deviceId: device.id,
        providers: rows.map((row) => toDeviceLocalProvider(row)),
      }
      return reply.send(body)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put(
    '/api/devices/:deviceId/local-providers/:provider',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireLocalProviderManager(session.role)
        const device = await loadDevice(db, session.org.id, session.user.id, deviceIdParam(request))
        const provider = providerParam(request)
        const body = asRecord(request.body)
        const kind = parseKind(body.kind)
        const baseUrl = parseBaseUrl(body.baseUrl)
        validateProviderKind(provider, kind)
        const models = parseModels(body.models, kind)
        const apiKeyUpdate = parseApiKeyUpdate(body.apiKey)
        const existing = await loadRow(db, session.org.id, device.id, provider)
        // Resolve the sealed key to store: a new key is sealed now (503
        // when INSTANCE_SECRET_KEY is unusable), `clear` drops it, and
        // `keep` carries the existing ciphertext over untouched.
        const apiKeyCiphertext =
          apiKeyUpdate.action === 'set'
            ? sealLocalProviderApiKey(apiKeyUpdate.secret)
            : apiKeyUpdate.action === 'clear'
              ? null
              : (existing?.api_key_ciphertext ?? null)
        const now = nowIso()
        await db.run(
          `INSERT INTO device_local_providers
             (org_id, device_id, provider, kind, base_url, models_json, api_key_ciphertext, delivered_at, delivered_sha256, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, $8, $9)
           ON CONFLICT (org_id, device_id, provider) DO UPDATE
             SET kind = EXCLUDED.kind,
                 base_url = EXCLUDED.base_url,
                 models_json = EXCLUDED.models_json,
                 api_key_ciphertext = EXCLUDED.api_key_ciphertext,
                 updated_at = EXCLUDED.updated_at`,
          [
            session.org.id,
            device.id,
            provider,
            kind,
            baseUrl,
            models.length > 0 ? JSON.stringify(models) : null,
            apiKeyCiphertext,
            now,
            now,
          ],
        )
        await options.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.localProviderSet,
          targetType: 'local_provider',
          targetId: provider,
          metadata: { provider, kind, deviceId: device.id, hasApiKey: apiKeyCiphertext !== null },
          ip: clientIp(request),
        })
        const row = await db.get<DeviceLocalProviderRow>(
          `SELECT org_id, device_id, provider, kind, base_url, models_json,
                  api_key_ciphertext, delivered_at, delivered_sha256, created_at, updated_at
             FROM device_local_providers
            WHERE org_id = $1 AND device_id = $2 AND provider = $3`,
          [session.org.id, device.id, provider],
        )
        if (!row) throw new HttpError(500, 'local provider was not saved')
        return reply.send(toDeviceLocalProvider(row))
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/devices/:deviceId/local-providers/:provider',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireLocalProviderManager(session.role)
        const device = await loadDevice(db, session.org.id, session.user.id, deviceIdParam(request))
        const provider = providerParam(request)
        const row = await loadRow(db, session.org.id, device.id, provider)
        if (!row) throw new NotFoundError('no local provider is configured for this device')
        if (row.delivered_at !== null) {
          throw new HttpError(
            409,
            `local provider ${provider} is delivered to this device; remove the delivery first`,
          )
        }
        await db.run(
          'DELETE FROM device_local_providers WHERE org_id = $1 AND device_id = $2 AND provider = $3',
          [session.org.id, device.id, provider],
        )
        await options.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.localProviderDelete,
          targetType: 'local_provider',
          targetId: provider,
          metadata: { provider, deviceId: device.id },
          ip: clientIp(request),
        })
        return reply.send({ ok: true, deviceId: device.id, provider })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * Deliver one configured endpoint to an `open-terminal` device's OpenCode
   * config. Preconditions fail before the device is touched: a missing or
   * foreign device is 404, a non-remote device is 400, an unconfigured
   * endpoint is 404. When the device already holds its own endpoint for
   * the provider the answer is 409 — unless the on-device entry is the one
   * this org previously delivered, which is the re-deliver/update case.
   *
   * `?force=true` is the hub-wins override (docs/providers-models.md):
   * the device-owned entry is replaced (a legacy `provider.<id>` entry
   * is removed so the delivered entry takes effect), the stored
   * delivery hash is rewritten, and the audit event records
   * `forced: true`. A config the hub cannot parse still fails 422.
   */
  app.post(
    '/api/devices/:deviceId/local-providers/:provider/deliver',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireLocalProviderManager(session.role)
        const device = await loadDevice(db, session.org.id, session.user.id, deviceIdParam(request))
        const provider = providerParam(request)
        const row = await loadRow(db, session.org.id, device.id, provider)
        if (!row) throw new NotFoundError('no local provider is configured for this device')
        if (device.kind !== 'open-terminal') {
          throw new BadRequestError(
            'local provider delivery is only supported for open-terminal devices; local runs receive the endpoint through the agent environment',
          )
        }
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) throw new HttpError(400, 'device has no baseUrl configured')
        if (!isLocalProviderKind(row.kind)) {
          throw new HttpError(500, `stored local provider ${provider} has an unknown kind`)
        }
        // No context sizes here: the model can be reloaded at another size
        // any time, so they are filled in right before each run instead
        // (`refreshDeliveredContextSizes`).
        const entry = localProviderConfigEntry(
          row.kind,
          row.provider,
          row.base_url,
          storedLocalProviderModels(row),
          openLocalProviderApiKey(row) ?? undefined,
        )
        const force = forceRequested(request)
        const now = nowIso()
        let delivered: { configPath: string; status: 'merged' | 'already-present'; overrode?: boolean }
        try {
          delivered = await deliverLocalProviderToDevice(
            config,
            row.provider,
            entry,
            {
              load: async () =>
                (await loadRow(db, session.org.id, device.id, provider))?.delivered_sha256 ?? null,
              save: async () => {
                await db.run(
                  `UPDATE device_local_providers
                      SET delivered_at = $1, delivered_sha256 = $2, updated_at = $3
                    WHERE org_id = $4 AND device_id = $5 AND provider = $6`,
                  [now, localProviderHash(entry), now, session.org.id, device.id, provider],
                )
              },
            },
            { force },
          )
        } catch (err) {
          if (err instanceof DeviceLocalProviderConfigError) {
            throw new HttpError(422, err.message)
          }
          if (err instanceof OpenTerminalRequestError) {
            return sendLocalProviderError(reply, err, 'local provider delivery')
          }
          throw err
        }
        if (delivered.status === 'already-present') {
          throw new HttpError(
            409,
            `device already has its own endpoint for ${provider}; remove it on the device before delivering the hub endpoint, or force delivery to overwrite it`,
          )
        }
        await options.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.localProviderDeliver,
          targetType: 'local_provider',
          targetId: provider,
          metadata: { provider, deviceId: device.id, ...(force ? { forced: true } : {}) },
          ip: clientIp(request),
        })
        return reply.send({ deviceId: device.id, provider, deliveredAt: now })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * Remove a previously delivered endpoint from the device. Owners/admins
   * only; 404 when nothing was delivered. When the on-device entry changed
   * since delivery the answer is 409 and the device file is left alone.
   *
   * `?force=true` is the hub-wins override: a changed entry is deleted
   * anyway and the delivery state cleared. The audit event records
   * `forced: true`.
   */
  app.delete(
    '/api/devices/:deviceId/local-providers/:provider/deliver',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireLocalProviderManager(session.role)
        const device = await loadDevice(db, session.org.id, session.user.id, deviceIdParam(request))
        const provider = providerParam(request)
        const row = await loadRow(db, session.org.id, device.id, provider)
        if (!row || row.delivered_at === null || row.delivered_sha256 === null) {
          throw new NotFoundError('no local provider has been delivered to this device')
        }
        if (device.kind !== 'open-terminal') {
          throw new BadRequestError(
            'local provider delivery is only supported for open-terminal devices',
          )
        }
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) throw new HttpError(400, 'device has no baseUrl configured')
        const force = forceRequested(request)
        let removal: { status: 'removed' | 'absent' | 'changed'; overrode?: boolean }
        try {
          removal = await removeDeliveredLocalProviderFromDevice(
            config,
            row.provider,
            {
              load: async () =>
                (await loadRow(db, session.org.id, device.id, provider))?.delivered_sha256 ?? null,
            },
            { force },
          )
        } catch (err) {
          if (err instanceof DeviceLocalProviderConfigError) {
            throw new HttpError(422, err.message)
          }
          if (err instanceof OpenTerminalRequestError) {
            return sendLocalProviderError(reply, err, 'local provider removal')
          }
          throw err
        }
        if (removal.status === 'changed') {
          throw new HttpError(
            409,
            `the endpoint for ${provider} on the device changed since delivery; remove it on the device instead, or force removal to delete it anyway and clear the delivery record`,
          )
        }
        const now = nowIso()
        await db.run(
          `UPDATE device_local_providers
              SET delivered_at = NULL, delivered_sha256 = NULL, updated_at = $1
            WHERE org_id = $2 AND device_id = $3 AND provider = $4`,
          [now, session.org.id, device.id, provider],
        )
        await options.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.localProviderUndeliver,
          targetType: 'local_provider',
          targetId: provider,
          metadata: { provider, deviceId: device.id, ...(force ? { forced: true } : {}) },
          ip: clientIp(request),
        })
        return reply.send({
          ok: true,
          deviceId: device.id,
          provider,
          removed: removal.status === 'removed',
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * Probe one configured endpoint now (local devices only). A failed probe
   * is a 200 with an `error` field, like discovery itself, so the UI can
   * explain the failure instead of showing a transport error.
   */
  app.post(
    '/api/devices/:deviceId/local-providers/:provider/discover',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireLocalProviderManager(session.role)
        const device = await loadDevice(db, session.org.id, session.user.id, deviceIdParam(request))
        const provider = providerParam(request)
        const row = await loadRow(db, session.org.id, device.id, provider)
        if (!row) throw new NotFoundError('no local provider is configured for this device')
        if (device.kind !== 'local') {
          throw new BadRequestError(
            'the endpoint lives on the device, so only the device itself can probe it; enter the model ids manually',
          )
        }
        if (!isLocalProviderKind(row.kind)) {
          throw new HttpError(500, `stored local provider ${provider} has an unknown kind`)
        }
        const body: LocalProviderProbe = {
          provider: row.provider,
          kind: row.kind,
          baseUrl: row.base_url,
          models: [],
        }
        try {
          const probed = await probeLocalEndpoint(row.kind, row.provider, row.base_url, {
            apiKey: openLocalProviderApiKey(row) ?? undefined,
            includeModelProps: true,
          })
          body.models = probed.models
          if (probed.capabilities) body.capabilities = probed.capabilities
        } catch (err) {
          body.error = err instanceof Error ? err.message : 'local endpoint probe failed'
        }
        return reply.send(body)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * Button-triggered, consented model-server discovery (Slice 43 + network discovery).
   * - Owner-only (`loadOwnedDeviceRow` — admins get disconnect, not discovery).
   * - Works on both `local` and `open-terminal` devices.
   * - Rejects any caller-supplied host, port, path, url, or baseUrl (`400`).
   * - Probes only the fixed allowlist of model-server ports on hub loopback,
   *   the caller's paired Open Terminal device hosts, and online Tailscale peers.
   * - Never saves anything to `device_local_providers`.
   * - Audited as `local.provider.scan`.
   */
  app.post(
    '/api/devices/:deviceId/local-providers/scan',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const device = await loadDevice(db, session.org.id, session.user.id, deviceIdParam(request))
        const body = request.body === undefined || request.body === null ? {} : asRecord(request.body)
        for (const forbidden of ['host', 'hostname', 'port', 'path', 'url', 'baseUrl', 'base_url']) {
          if (forbidden in body && body[forbidden] !== undefined) {
            throw new BadRequestError(
              `model-server discovery uses a fixed port allowlist and does not accept "${forbidden}"`,
            )
          }
        }
        let kinds: Exclude<LocalProviderKind, 'custom'>[] | undefined
        if (body.kinds !== undefined) {
          if (!Array.isArray(body.kinds)) {
            throw new BadRequestError('kinds must be an array of built-in local provider kinds')
          }
          const allowed = new Set(MODEL_SERVER_SCAN_ALLOWLIST.map((t) => t.kind))
          const parsed: Exclude<LocalProviderKind, 'custom'>[] = []
          for (const entry of body.kinds) {
            if (typeof entry !== 'string' || !allowed.has(entry as Exclude<LocalProviderKind, 'custom'>)) {
              throw new BadRequestError(`unknown model-server scan kind: ${String(entry)}`)
            }
            const kind = entry as Exclude<LocalProviderKind, 'custom'>
            if (!parsed.includes(kind)) parsed.push(kind)
          }
          kinds = parsed
        }
        const rawScope = body.scope
        if (
          rawScope !== undefined &&
          rawScope !== 'all' &&
          rawScope !== 'loopback' &&
          rawScope !== 'network'
        ) {
          throw new BadRequestError('scope must be one of: all, loopback, network')
        }
        const includeNetwork = rawScope !== 'loopback'

        const extraHosts: NetworkScanHost[] = []
        if (includeNetwork) {
          const pairedRows = await db.all<{ name: string; config_json: string | null }>(
            `SELECT name, config_json
               FROM devices
              WHERE org_id = $1
                AND owner_user_id = $2
                AND kind = 'open-terminal'
                AND disconnected_at IS NULL`,
            [session.org.id, session.user.id],
          )
          for (const row of pairedRows) {
            const inspected = inspectOpenTerminalConfig(row.config_json)
            if (!inspected.baseUrl) continue
            try {
              const host = new URL(inspected.baseUrl).hostname
              if (host && isSafeNetworkScanHost(host)) {
                extraHosts.push({
                  host,
                  source: 'paired-device',
                  hostLabel: `Device: ${row.name}`,
                })
              }
            } catch {
              // Ignore malformed stored baseUrl
            }
          }
          const discoverNet = options.discoverNetworkHosts ?? discoverTailscaleScanHosts
          const tailscaleHosts = await discoverNet().catch(() => [])
          extraHosts.push(...tailscaleHosts)
        }

        const isRemoteDevice = device.kind === 'open-terminal'
        const remoteConfig = isRemoteDevice ? parseOpenTerminalConfig(device.config_json) : null
        const scanRemote = options.scanRemoteDeviceLoopback ?? scanOpenTerminalLoopbackServers
        const scanner = options.scanModelServers ?? scanAllowlistedModelServers

        const [deviceLoopbackServers, scanned] = await Promise.all([
          remoteConfig
            ? scanRemote(remoteConfig, device.name, kinds).catch(() => [])
            : Promise.resolve([]),
          scanner(kinds, undefined, undefined, extraHosts, {
            includeHubLoopback: !isRemoteDevice,
          }),
        ])
        const seenServers = new Set<string>()
        const mergedServers = [...deviceLoopbackServers, ...scanned.servers].filter((server) => {
          const key = `${server.provider}:${server.baseUrl}`
          if (seenServers.has(key)) return false
          seenServers.add(key)
          return true
        })
        const result: ModelServerScanResult = {
          deviceId: device.id,
          scannedAt: nowIso(),
          targetsChecked: scanned.targetsChecked,
          hostsChecked:
            (scanned.hostsChecked ?? (isRemoteDevice ? 0 : 1) + extraHosts.length) +
            (remoteConfig ? 1 : 0),
          servers: mergedServers,
        }
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.localProviderScan,
          targetType: 'device',
          targetId: device.id,
          metadata: {
            deviceId: device.id,
            targetsChecked: result.targetsChecked,
            hostsChecked: result.hostsChecked,
            foundKinds: result.servers.map((s) => s.kind),
            foundCount: result.servers.length,
          },
          ip: clientIp(request),
        })
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

/** The API shape of one stored row, with delivery staleness computed. */
function toDeviceLocalProvider(row: DeviceLocalProviderRow): DeviceLocalProvider {
  const kind = (isLocalProviderKind(row.kind) ? row.kind : 'custom') as LocalProviderKind
  const models = storedLocalProviderModels(row)
  const delivered = row.delivered_at !== null && row.delivered_sha256 !== null
  let deliveredStale = false
  if (delivered && row.delivered_sha256 !== null) {
    // The staleness comparison uses the entry exactly as it would be
    // delivered now — API key included — so changing only the key marks
    // the delivery stale like any other endpoint change. Context sizes
    // filled in later are left out on both sides, so a model reload on
    // the device can't make a good delivery look stale.
    const current = localProviderConfigEntry(
      kind,
      row.provider,
      row.base_url,
      models,
      openLocalProviderApiKey(row) ?? undefined,
    )
    deliveredStale = localProviderHash(current) !== deliveredSettingsFingerprint(row.delivered_sha256)
  }
  const out: DeviceLocalProvider = {
    deviceId: row.device_id,
    provider: row.provider,
    kind,
    baseUrl: row.base_url,
    models,
    hasApiKey: row.api_key_ciphertext !== null,
    delivered,
    deliveredStale,
    defaultBaseUrl: defaultBaseUrlForKind(kind),
  }
  if (row.delivered_at !== null) out.deliveredAt = row.delivered_at
  return out
}

/** Load an owner-scoped device for local-provider work, or fail. */
async function loadDevice(
  db: Db,
  orgId: string,
  userId: string,
  deviceId: string,
): Promise<DeviceAccessRow> {
  const device = await loadOwnedDeviceRow(db, orgId, userId, deviceId)
  assertDeviceConnected(device)
  await assertLocalDeviceAllowed(db, device, userId)
  return device
}

async function loadRow(
  db: Db,
  orgId: string,
  deviceId: string,
  provider: string,
): Promise<DeviceLocalProviderRow | undefined> {
  return db.get<DeviceLocalProviderRow>(
    `SELECT org_id, device_id, provider, kind, base_url, models_json,
            api_key_ciphertext, delivered_at, delivered_sha256, created_at, updated_at
       FROM device_local_providers
      WHERE org_id = $1 AND device_id = $2 AND provider = $3`,
    [orgId, deviceId, provider],
  )
}

/** Owners/admins manage local providers; plain members only read them. */
function requireLocalProviderManager(role: Role): void {
  if (role !== 'owner' && role !== 'admin') {
    throw new ForbiddenError('local providers can only be managed by owners and admins')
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

function providerParam(request: FastifyRequest): string {
  const raw = (request.params as { provider?: unknown } | undefined)?.provider
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('provider is required')
  }
  const provider = raw.trim().toLowerCase()
  if (!isProviderId(provider)) {
    throw new BadRequestError('provider must be a lowercase id (letters, digits, dashes)')
  }
  return provider
}

function parseKind(value: unknown): LocalProviderKind {
  if (!isLocalProviderKind(value)) {
    throw new BadRequestError('kind must be one of: ollama, lmstudio, vllm, unsloth, custom')
  }
  return value
}

function parseBaseUrl(value: unknown): string {
  const baseUrl = normalizeLocalProviderBaseUrl(value)
  if (baseUrl === null) {
    throw new BadRequestError('baseUrl must be an http(s) URL, e.g. http://127.0.0.1:11434')
  }
  return baseUrl
}

/**
 * A built-in kind's provider id is the kind itself; a custom endpoint may
 * not take a built-in id (its models would collide with the built-in
 * discovery for that provider).
 */
function validateProviderKind(provider: string, kind: LocalProviderKind): void {
  if (kind === 'custom') {
    if ((BUILTIN_LOCAL_PROVIDER_KINDS as readonly string[]).includes(provider)) {
      throw new BadRequestError(
        `provider "${provider}" is a built-in local provider; use kind "${provider}" for it`,
      )
    }
    return
  }
  if (provider !== kind) {
    throw new BadRequestError(`provider must be "${kind}" for kind "${kind}"`)
  }
}

/**
 * Custom endpoints carry their model list; built-in kinds discover theirs
 * live, so a list for one is rejected rather than silently ignored.
 */
function parseModels(value: unknown, kind: LocalProviderKind): string[] {
  if (value === undefined || value === null) return []
  const models = parseLocalProviderModels(value)
  if (models === null) {
    throw new BadRequestError('models must be an array of model ids (one per line in the form)')
  }
  if (kind !== 'custom' && kind !== 'unsloth' && models.length > 0) {
    throw new BadRequestError(
      `models are discovered live for ${localProviderDisplayName(kind, kind)}; do not list them here`,
    )
  }
  return models
}

/**
 * The `apiKey` field of a PUT body, as a three-way update:
 *
 * - field absent → `keep` (the stored key, if any, is untouched — this is
 *   what the Settings form sends when its key field is left blank);
 * - `null` or an empty/blank string → `clear`;
 * - any other string → `set` (sealed by the caller).
 *
 * Anything else (a number, an object) is a 400.
 */
type ApiKeyUpdate = { action: 'keep' } | { action: 'clear' } | { action: 'set'; secret: string }

function parseApiKeyUpdate(value: unknown): ApiKeyUpdate {
  if (value === undefined) return { action: 'keep' }
  if (value === null) return { action: 'clear' }
  if (typeof value !== 'string') {
    throw new BadRequestError('apiKey must be a string (or null to clear it)')
  }
  const secret = value.trim()
  if (secret.length === 0) return { action: 'clear' }
  if (secret.length > MAX_CREDENTIAL_SECRET_LENGTH) {
    throw new BadRequestError(
      `apiKey must be ${MAX_CREDENTIAL_SECRET_LENGTH} characters or fewer`,
    )
  }
  return { action: 'set', secret }
}

/** Map adapter failures onto the documented device-proxy statuses. */
function sendLocalProviderError(reply: FastifyReply, err: unknown, action: string): void {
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
