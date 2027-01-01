/**
 * Providers/Models routes (Settings → Providers).
 *
 * Contract: docs/providers-models.md.
 *
 * - `GET /api/devices/:deviceId/providers` — providers/models discovered on
 *   one org-scoped device. A `local` device is probed over ACP on the hub
 *   (`src/acp/discover.ts`); an `open-terminal` device answers through its
 *   existing `GET /agents` discovery (`src/device/open-terminal.ts`). A
 *   missing or foreign device is 404. Discovery failures are reported in the
 *   body's `error` field (with an empty provider list) instead of a 5xx, so
 *   the UI — which fires this request when a conversation form mounts — can
 *   explain what to do without a console error every time a device is down.
 * - `GET /api/devices/:deviceId/health` — whether the device's agent
 *   (`opencode`) can run a turn right now (same discovery, cached, bounded).
 *   A device without OpenCode answers 200 with `agentAvailable: false` and
 *   a human `error` so the Devices panel can badge it; local devices answer
 *   400 (they keep their existing failure mode).
 * - `GET /api/providers/credentials` — the org's stored provider credentials
 *   as `{ provider, envVar, hasCredential, updatedAt }`; the secret is
 *   write-only and never appears. Any org member may read it.
 * - `POST /api/devices/:deviceId/providers/credentials/:provider/deliver` —
 *   deliver the org's stored key for one provider to an `open-terminal`
 *   device's OpenCode config (`src/device/credentials.ts`). Owners/admins
 *   only; 404 when no key is stored or the device is missing/foreign, 409
 *   when the device already holds its own key for the provider.
 * - `DELETE /api/devices/:deviceId/providers/credentials/:provider/deliver` —
 *   remove a previously delivered key from the device (guarded: it refuses
 *   with 409 when the on-device key changed since delivery). Owners/admins
 *   only; 404 when nothing was delivered.
 * - `GET /api/devices/:deviceId/providers` also carries a `credentials` array
 *   (one row per provider the org stores or the device offers): `hubStored`,
 *   `delivered`, `deliveredAt` and `deviceModels` (discovery only — whether
 *   the device offers models for the provider, never a read of its secrets).
 *   For a local device it also carries a `chatgpt` field when the hub could
 *   read the host's OpenCode auth listing (`src/acp/auth-list.ts`): whether
 *   a ChatGPT subscription sign-in exists there and is the active OpenAI
 *   login. The listing is structural only — no labels or credential
 *   material ever reach the response. Remote devices carry no `chatgpt`
 *   field: the hub cannot inspect their sign-ins.
 * - `PUT /api/providers/credentials/:provider` — store (or replace) one
 *   provider credential, sealed with AES-256-GCM under `INSTANCE_SECRET_KEY`
 *   exactly like the OIDC client secret. Owners/admins only; a missing or
 *   invalid instance key is a 503 and nothing is written.
 * - `DELETE /api/providers/credentials/:provider` — clear one stored
 *   credential. Owners/admins only; 404 when none is stored.
 *
 * Credential writes are audited as `provider.credential.set` /
 * `provider.credential.delete` with only the provider id and env var in the
 * metadata — never the secret.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type {
  DeviceAgentHealth,
  DeviceAgentStatus,
  DeviceCredentialDelivery,
  DeviceProvider,
  DeviceProviderCredentialStatus,
  DeviceProviders,
  Role,
} from '@morehelm/shared'
import type { Db } from '../db.js'
import {
  OWNER_AGENTS,
  PROVIDER_PRESETS,
  filterDeviceProvidersByPolicy,
  isModelAllowedByPolicy,
  isOwnerAgent,
  isProviderPresetCategory,
  listProviderPresets,
  type OwnerAgentId,
} from '@morehelm/shared'
import { getOrgGovernancePolicy } from '../org-governance.js'
import { newId, nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { chooseChatDefault } from '../default-models.js'
import { createHarness } from '../harness.js'
import { loadPlanUsage, recordPlanUsage } from '../plan-usage.js'
import { assertAgentAllowed,
  assertDeviceConnected,
  assertLocalDeviceAllowed,
  loadDeviceForUse,
  loadOwnedDeviceRow,
  type DeviceAccessRow,
} from '../device-access.js'
import { discoverLocalModels } from '../acp/discover.js'
import type { AcpSessionPool } from '../acp/session-pool.js'
import {
  applyDeviceAuth,
  chatGptStatusForProviders,
  chatGptSubscriptionStatus,
  detectLocalOpencodeAuth,
  withGoogleAiPlan,
  type OpencodeAuthIntegration,
} from '../acp/auth-list.js'
import {
  checkOpenTerminalAgentHealth,
  getCachedDeviceUnreachable,
  markDeviceReachable,
  markDeviceUnreachable,
  probeOpenTerminalAgents,
} from '../device/agent-health.js'
import {
  DEVICE_PROBE_TIMEOUT_MS,
  OpenTerminalRequestError,
  isOpenTerminalUnreachableError,
  listOpenTerminalAgents,
  parseOpenTerminalConfig,
} from '../device/open-terminal.js'
import {
  DeviceCredentialConfigError,
  deliverProviderCredentialToDevice,
  removeDeliveredProviderCredentialFromDevice,
} from '../device/credentials.js'
import { refreshDeliveredContextSizes } from '../device/local-providers.js'
import { deliveryFingerprint } from '../device/delivery-fingerprint.js'
import {
  BadRequestError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import { FixedWindowRateLimiter, RATE_LIMITED_ERROR, enforceUserRateLimit } from '../rate-limit.js'
import {
  loadDeviceLocalProviders,
  mergeLocalProvidersIntoDiscovery,
} from '../local-providers.js'
import {
  SHARED_MODEL_PROVIDER_PREFIX,
  listAuthorizedSharedModelProviders,
} from '../shared-models.js'
import {
  MAX_CREDENTIAL_SECRET_LENGTH,
  defaultEnvVarForProvider,
  isEnvVarName,
  isProviderId,
  loadProviderCredentialEnv,
  openProviderCredential,
  sealProviderCredential,
  type ProviderCredentialRow,
} from '../providers.js'

/** Device row as needed to resolve a providers lookup. */
interface ProviderDeviceRow {
  id: string
  kind: string
  config_json: string | null
}

/** A delivered-key record (no secret — only a keyed hash of the delivered key). */
interface DeviceProviderCredentialRow {
  org_id: string
  device_id: string
  provider: string
  env_var: string
  secret_sha256: string
  delivered_at: string
  updated_at: string
}

/**
 * Per-provider credential status for one device: the org's stored keys, the
 * hub's delivery rows for the device, and the models discovery just listed
 * (a provider with models but no delivery is using a key its own user
 * configured). Discovery failure still yields rows for the stored and
 * delivered providers, with `deviceModels: 0`.
 */
async function deviceCredentialStatuses(
  db: Db,
  orgId: string,
  deviceId: string,
  modelIds: string[],
): Promise<DeviceProviderCredentialStatus[]> {
  const stored = await db.all<{ provider: string }>(
    'SELECT provider FROM provider_credentials WHERE org_id = $1',
    [orgId],
  )
  const delivered = await db.all<DeviceProviderCredentialRow>(
    `SELECT org_id, device_id, provider, env_var, secret_sha256, delivered_at, updated_at
       FROM device_provider_credentials
      WHERE org_id = $1 AND device_id = $2`,
    [orgId, deviceId],
  )
  const providers = new Set<string>()
  for (const row of stored) providers.add(row.provider)
  for (const row of delivered) providers.add(row.provider)
  for (const modelId of modelIds) {
    const slash = modelId.indexOf('/')
    if (slash > 0) providers.add(modelId.slice(0, slash))
  }
  return [...providers].sort().map((provider) => {
    const delivery = delivered.find((row) => row.provider === provider)
    const status: DeviceProviderCredentialStatus = {
      provider,
      hubStored: stored.some((row) => row.provider === provider),
      delivered: delivery !== undefined,
      deviceModels: modelIds.filter((modelId) => modelId.startsWith(`${provider}/`)).length,
    }
    if (delivery) status.deliveredAt = delivery.delivered_at
    return status
  })
}

/**
 * Merge the device's configured local endpoints into a discovery list (see
 * `mergeLocalProvidersIntoDiscovery`). A rows-load failure never fails
 * discovery — the agent's list stands on its own.
 */
async function withLocalProviders(
  db: Db,
  orgId: string,
  deviceId: string,
  providers: DeviceProvider[],
  local: boolean,
): Promise<DeviceProvider[]> {
  try {
    const rows = await loadDeviceLocalProviders(db, orgId, deviceId)
    return await mergeLocalProvidersIntoDiscovery(providers, rows, local)
  } catch {
    return providers
  }
}

/**
 * Append workspace-shared model endpoints authorized for `userId` (all members
 * or matching workspace/SCIM groups). A load failure never fails device discovery.
 */
async function withSharedModelProviders(
  db: Db,
  orgId: string,
  userId: string,
  providers: DeviceProvider[],
): Promise<DeviceProvider[]> {
  // A run writes the shared entry into the computer's config, so its agent lists those
  // models too. Only the hub says which shared models this person gets.
  const own = providers.map((p) => ({
    ...p,
    models: p.models.filter((m) => !m.id.startsWith(SHARED_MODEL_PROVIDER_PREFIX)),
  }))
  try {
    return [...own, ...(await listAuthorizedSharedModelProviders(db, orgId, userId))]
  } catch {
    return own
  }
}

/** Attach credential statuses to a discovery body; a status failure never fails discovery. */
async function withCredentialStatuses<T extends { deviceId: string; providers: DeviceProvider[] }>(
  db: Db,
  orgId: string,
  body: T,
  modelIds: string[],
  integrations: OpencodeAuthIntegration[] | null = null,
): Promise<T & { credentials: DeviceProviderCredentialStatus[] }> {
  const enriched = withGoogleAiPlan(body, integrations)
  try {
    const credentials = await deviceCredentialStatuses(db, orgId, body.deviceId, modelIds)
    return { ...enriched, credentials }
  } catch {
    return { ...enriched, credentials: [] }
  }
}

export interface ProviderRouteDeps {
  /** Warm ACP session pool disposed when provider credentials change or deliver/remove. */
  acpSessionPool?: AcpSessionPool
  /** Override the default fail-fast device probe timeout (tests). */
  probeTimeoutMs?: number
  /** Injectable plan-usage probe override (tests stub this instead of spawning owner CLIs). */
  probePlanUsage?: (input: {
    orgId: string
    userId: string
    device: DeviceAccessRow
    harness: OwnerAgentId
  }) => Promise<unknown | null>
}

const PLAN_USAGE_PROBE_TIMEOUT_MS = 8_000

async function defaultProbeOwnerAgentPlanUsage(input: {
  orgId: string
  userId: string
  device: DeviceAccessRow
  harness: OwnerAgentId
}): Promise<{ available: boolean; report: unknown | null; error?: string }> {
  const config = parseOpenTerminalConfig(input.device.config_json)
  if (!config) {
    return { available: false, report: null, error: 'device has no baseUrl configured' }
  }
  const { name, provider } = OWNER_AGENTS[input.harness]
  const [agent] = await listOpenTerminalAgents(config, { provider, owner: input.orgId })
  if (!agent || !agent.available) {
    return {
      available: false,
      report: null,
      error: agent?.error ?? `${name} is not available on this computer`,
    }
  }
  let captured: unknown | null = null
  const probeId = `plan-probe-${input.device.id}-${input.harness}`
  const run = createHarness(input.harness, {
    remote: {
      config,
      provider,
      owner: input.orgId,
      chat: probeId,
      requestId: newId(),
    },
    handshakeTimeoutMs: PLAN_USAGE_PROBE_TIMEOUT_MS,
    onPlanUsage: (report) => {
      captured = report
    },
  })
  try {
    if (run.prepare) {
      await run.prepare(
        { conversationId: `plan-probe-${input.device.id}-${input.harness}`, text: '' },
        () => undefined,
      )
    }
    return { available: true, report: captured }
  } finally {
    if (run.dispose) await run.dispose().catch(() => undefined)
    else run.cancel()
  }
}

/** Remember whether a paired device answered, so its status dot is not "unknown" forever. */
async function recordDeviceStatus(
  db: Db,
  device: { id: string; org_id: string; status: string },
  reachable: boolean,
): Promise<void> {
  const status = reachable ? 'online' : 'offline'
  if (device.status === status) return
  await db.run('UPDATE devices SET status = $1 WHERE id = $2 AND org_id = $3', [
    status,
    device.id,
    device.org_id,
  ])
}

/** What one computer offers: its agent's models, its saved servers and the shared ones. */
export async function discoverDeviceProviders(
  db: Db,
  actor: { orgId: string; userId: string },
  device: Awaited<ReturnType<typeof loadDeviceForUse>>,
  options: { force?: boolean; timeoutMs?: number } = {},
): Promise<DeviceProviders> {
  if (device.kind === 'local') {
    // The probe runs with the org's stored credentials so the list
    // reflects what the hub can actually run.
    const extraEnv = await loadProviderCredentialEnv(db, actor.orgId)
    // Detection of the hub host's own OpenCode sign-ins (a ChatGPT
    // subscription) runs alongside the probe. It is best-effort and
    // never fails discovery: `null` means the auth listing could not
    // be read at all, and the response then carries no `chatgpt`
    // field — "could not check", never a fabricated "not connected".
    const authPromise = detectLocalOpencodeAuth()
    try {
      const discovered = await discoverLocalModels({ extraEnv })
      const integrations = await authPromise
      // Annotate before the local-provider merge, so a configured
      // endpoint that reuses the `openai` id replaces the agent's row
      // (and its auth state) instead of inheriting the label.
      const annotated = integrations
        ? applyDeviceAuth(discovered.providers, integrations)
        : discovered.providers
      const localMerged = await withLocalProviders(
        db,
        actor.orgId,
        device.id,
        annotated,
        true,
      )
      const providers = await withSharedModelProviders(
        db,
        actor.orgId,
        actor.userId,
        localMerged,
      )
      const modelIds = providers.flatMap((provider) =>
        provider.models.map((model) => model.id),
      )
      return await withCredentialStatuses(
        db,
        actor.orgId,
        {
          ...discovered,
          deviceId: device.id,
          providers,
          ...(integrations
            ? { chatgpt: chatGptStatusForProviders(chatGptSubscriptionStatus(integrations), providers) }
            : {}),
        },
        modelIds, integrations)
    } catch (err) {
      const integrations = await authPromise
      const localMerged = await withLocalProviders(db, actor.orgId, device.id, [], true)
      const providers = await withSharedModelProviders(
        db,
        actor.orgId,
        actor.userId,
        localMerged,
      )
      const modelIds = providers.flatMap((provider) =>
        provider.models.map((model) => model.id),
      )
      return await withCredentialStatuses(
        db,
        actor.orgId,
        {
          deviceId: device.id,
          providers,
          defaultModel: null,
          error: err instanceof Error ? err.message : 'model discovery failed',
          ...(integrations
            ? { chatgpt: chatGptStatusForProviders(chatGptSubscriptionStatus(integrations), providers) }
            : {}),
        },
        modelIds, integrations)
    }
  }

  if (device.kind === 'open-terminal') {
    const config = parseOpenTerminalConfig(device.config_json)
    if (!config) throw new HttpError(400, 'device has no baseUrl configured')
    const unreachableKey = {
      orgId: actor.orgId,
      deviceId: device.id,
      baseUrl: config.baseUrl,
      token: config.token,
    }
    if (!options.force) {
      const cached = getCachedDeviceUnreachable(unreachableKey)
      if (cached) {
        await recordDeviceStatus(db, device, false)
        const localMerged = await withLocalProviders(db, actor.orgId, device.id, [], false)
        const providers = await withSharedModelProviders(
          db,
          actor.orgId,
          actor.userId,
          localMerged,
        )
        const modelIds = providers.flatMap((provider) =>
          provider.models.map((model) => model.id),
        )
        return await withCredentialStatuses(
          db,
          actor.orgId,
          {
            deviceId: device.id,
            providers,
            defaultModel: null,
            error: cached.error,
          },
          modelIds,
        )
      }
    }
    try {
      // Probe reachability & agents FIRST (fail-fast ~4.5s, deduplicated with /health)
      // so an offline computer never burns an extra 10s inside refreshDeliveredContextSizes.
      const agents = await probeOpenTerminalAgents(config, {
        provider: 'opencode',
        owner: actor.orgId,
        deviceId: device.id,
        timeoutMs: options.timeoutMs ?? DEVICE_PROBE_TIMEOUT_MS,
        force: options.force,
      })
      await recordDeviceStatus(db, device, true)
      // So a model downloaded since the server was sent shows up. Only the owner writes there.
      if (device.owner_user_id === actor.userId) {
        await refreshDeliveredContextSizes(db, config, { orgId: actor.orgId, deviceId: device.id, model: null })
      }
      const localMerged = await withLocalProviders(
        db,
        actor.orgId,
        device.id,
        agents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          available: agent.available,
          ...(agent.error ? { error: agent.error } : {}),
          models: agent.models,
        })),
        false,
      )
      const providers = await withSharedModelProviders(
        db,
        actor.orgId,
        actor.userId,
        localMerged,
      )
      const modelIds = providers.flatMap((provider) =>
        provider.models.map((model) => model.id),
      )
      return await withCredentialStatuses(
        db,
        actor.orgId,
        {
          deviceId: device.id,
          providers,
          // Open Terminal's discovery does not report the current model.
          defaultModel: null,
        },
        modelIds,
      )
    } catch (err) {
      // Discovery failure is data, not a transport failure: the UI
      // fires this request when a conversation form mounts, so a 5xx
      // would pollute the browser console every time a device is down.
      // The error text still says what happened; an older Open
      // Terminal without the agents endpoint gets its own message.
      const isNotFound = err instanceof OpenTerminalRequestError && err.kind === 'not_found'
      const reachable = err instanceof OpenTerminalRequestError && !err.unreachable
      const error = isNotFound
        ? 'this device does not support agent discovery'
        : err instanceof Error
          ? err.message
          : 'model discovery failed'
      await recordDeviceStatus(db, device, reachable)
      // An older Open Terminal answered 404 (reachable!), so refresh its delivered local context sizes.
      if (isNotFound && device.owner_user_id === actor.userId) {
        await refreshDeliveredContextSizes(db, config, { orgId: actor.orgId, deviceId: device.id, model: null })
      }
      const localMerged = await withLocalProviders(db, actor.orgId, device.id, [], false)
      const providers = await withSharedModelProviders(
        db,
        actor.orgId,
        actor.userId,
        localMerged,
      )
      const modelIds = providers.flatMap((provider) =>
        provider.models.map((model) => model.id),
      )
      return await withCredentialStatuses(
        db,
        actor.orgId,
        {
          deviceId: device.id,
          providers,
          defaultModel: null,
          error,
        },
        modelIds,
      )
    }
  }

  throw new BadRequestError('device kind does not support providers')
}

/**
 * Claude or Codex on one computer: the models its own CLI offers. None of the
 * hub's keys, model servers or shared models reach these agents, so none are added.
 */
async function discoverOwnerAgent(
  orgId: string,
  device: DeviceAccessRow,
  harness: OwnerAgentId,
  options: { force?: boolean; timeoutMs?: number } = {},
): Promise<DeviceProviders> {
  const config = parseOpenTerminalConfig(device.config_json)
  if (!config) throw new HttpError(400, 'device has no baseUrl configured')
  const unreachableKey = {
    orgId,
    deviceId: device.id,
    baseUrl: config.baseUrl,
    token: config.token,
  }
  if (!options.force) {
    const cached = getCachedDeviceUnreachable(unreachableKey)
    if (cached) {
      return { deviceId: device.id, providers: [], defaultModel: null, error: cached.error }
    }
  }
  const { name, provider, signIn } = OWNER_AGENTS[harness]
  const row = { id: harness, name, available: false, models: [] }
  try {
    const [agent] = await listOpenTerminalAgents(config, {
      provider,
      owner: orgId,
      timeoutMs: options.timeoutMs ?? DEVICE_PROBE_TIMEOUT_MS,
    })
    markDeviceReachable(unreachableKey)
    if (agent) {
      // Claude lists its own "default" too, which would read as a second Default in the picker.
      const models = agent.models.filter((model) => model.id !== 'default')
      return {
        deviceId: device.id,
        providers: [{
          ...row,
          available: agent.available && models.length > 0,
          models,
          // The sign-in is the CLI's own; MoreHelm neither offers one nor sees it.
          ...(agent.available && models.length > 0
            ? {}
            : { error: `Run "${signIn}" in a terminal there and sign in.${agent.error ? ` (${agent.error})` : ''}` }),
        }],
        defaultModel: null,
      }
    }
    return { deviceId: device.id, providers: [], defaultModel: null, error: `${name} is not set up on this computer` }
  } catch (err) {
    const error = err instanceof Error ? err.message : 'model discovery failed'
    if (isOpenTerminalUnreachableError(err)) {
      markDeviceUnreachable(unreachableKey, error)
    }
    return { deviceId: device.id, providers: [], defaultModel: null, error }
  }
}

/** Max forced/fresh health probes per user per device per minute (cached probes stay unrestricted). */
export const FRESH_HEALTH_PROBE_LIMIT_MAX = 6
export const FRESH_HEALTH_PROBE_LIMIT_WINDOW_MS = 60_000

export function registerProviderRoutes(
  app: FastifyInstance,
  db: Db,
  deps: ProviderRouteDeps = {},
): void {
  const probeTimeoutMs = deps.probeTimeoutMs ?? DEVICE_PROBE_TIMEOUT_MS
  const freshHealthProbeLimiter = new FixedWindowRateLimiter({
    max: FRESH_HEALTH_PROBE_LIMIT_MAX,
    windowMs: FRESH_HEALTH_PROBE_LIMIT_WINDOW_MS,
  })

  app.get('/api/devices/:deviceId/providers', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const deviceId = deviceIdParam(request)
      // Per-user isolation: the provider catalog is a device-use surface —
      // only the device's owner may read it (404 for anyone else), and a
      // disconnected device refuses (409).
      const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'read')
      const force = refreshRequested(request)

      const query = request.query as { harness?: unknown; includeBlocked?: unknown }
      const canIncludeBlocked = session.role === 'owner' || session.role === 'admin'
      const includeBlocked =
        canIncludeBlocked &&
        (query.includeBlocked === '1' || query.includeBlocked === 'true')
      const governance = includeBlocked ? null : await getOrgGovernancePolicy(db, session.org.id)
      const applyPolicy = (catalog: DeviceProviders): DeviceProviders => {
        if (!governance) return catalog
        const providers = filterDeviceProvidersByPolicy(catalog.providers, governance)
        const defaultModel =
          catalog.defaultModel && isModelAllowedByPolicy(catalog.defaultModel, governance)
            ? catalog.defaultModel
            : null
        return { ...catalog, providers, defaultModel }
      }

      const { harness } = query
      if (typeof harness === 'string' && isOwnerAgent(harness)) {
        assertAgentAllowed(device, session.user.id, harness)
        const discovered = await discoverOwnerAgent(session.org.id, device, harness, {
          force,
          timeoutMs: probeTimeoutMs,
        })
        return reply.send(applyPolicy(discovered))
      }

      const listed = applyPolicy(
        await discoverDeviceProviders(
          db,
          { orgId: session.org.id, userId: session.user.id },
          device,
          { force, timeoutMs: probeTimeoutMs },
        ),
      )
      const chatDefault = await chooseChatDefault(db, session.org.id, session.user.id, listed)
      return reply.send({ ...listed, chatDefault })
    } catch (err) {
      return sendProviderError(reply, err, 'agent discovery')
    }
  })

  /** Curated local, cloud, and gateway provider metadata (public URLs and env var hints only). */
  app.get('/api/providers/presets', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await requireSession(db, request)
      const { category } = request.query as { category?: unknown }
      if (category !== undefined) {
        if (!isProviderPresetCategory(category)) {
          return reply.code(400).send({ error: 'category must be local, cloud, or gateway' })
        }
        return reply.send({ presets: listProviderPresets({ category }) })
      }
      return reply.send({ presets: PROVIDER_PRESETS })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /** What the adapter last reported of the plan, to the owner of the computer and nobody else. */
  app.get('/api/devices/:deviceId/plan-usage', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceIdParam(request), 'read')
      const { harness } = request.query as { harness?: unknown }
      if (typeof harness !== 'string' || !isOwnerAgent(harness)) {
        return reply.code(400).send({ error: 'harness must be claude, codex, or gemini' })
      }
      assertAgentAllowed(device, session.user.id, harness)
      const usage = await loadPlanUsage(db, session.org.id, session.user.id, device.id, harness)
      return reply.send({ usage })
    } catch (err) {
      return sendProviderError(reply, err, 'plan usage')
    }
  })

  /** Explicitly probe/refresh owner-agent plan usage and persist the latest snapshot. */
  app.post(
    '/api/devices/:deviceId/plan-usage/refresh',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceIdParam(request), 'read')
        const body =
          request.body !== null && typeof request.body === 'object' && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>)
            : {}
        const query = (request.query ?? {}) as { harness?: unknown }
        const rawHarness = body.harness ?? query.harness
        if (typeof rawHarness !== 'string' || !isOwnerAgent(rawHarness)) {
          return reply.code(400).send({ error: 'harness must be claude, codex, or gemini' })
        }
        assertAgentAllowed(device, session.user.id, rawHarness)
        const probedAt = nowIso()

        if (deps.probePlanUsage) {
          const report = await deps.probePlanUsage({
            orgId: session.org.id,
            userId: session.user.id,
            device,
            harness: rawHarness,
          })
          const usage = await recordPlanUsage(db, {
            orgId: session.org.id,
            userId: session.user.id,
            deviceId: device.id,
            harness: rawHarness,
            report,
            source: 'probe',
            at: probedAt,
            probedAt,
          })
          return reply.send({ usage, refreshed: report !== null && usage !== null, probedAt })
        }

        const probed = await defaultProbeOwnerAgentPlanUsage({
          orgId: session.org.id,
          userId: session.user.id,
          device,
          harness: rawHarness,
        })
        if (!probed.available) {
          const existing = await loadPlanUsage(db, session.org.id, session.user.id, device.id, rawHarness)
          return reply.send({
            usage: existing,
            refreshed: false,
            probedAt,
            ...(probed.error ? { error: probed.error } : {}),
          })
        }
        const usage = await recordPlanUsage(db, {
          orgId: session.org.id,
          userId: session.user.id,
          deviceId: device.id,
          harness: rawHarness,
          report: probed.report,
          source: 'probe',
          at: probedAt,
          probedAt,
        })
        return reply.send({
          usage,
          refreshed: probed.report !== null && usage !== null,
          probedAt,
        })
      } catch (err) {
        return sendProviderError(reply, err, 'plan usage refresh')
      }
    },
  )

  /**
   * Which of Claude, Codex, and Gemini the signed-in person can use on this
   * computer: only when they own it. Pass `?includeAll=1` to receive rich
   * subscription status for every owner agent (configured or not).
   */
  app.get('/api/devices/:deviceId/agents', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceIdParam(request), 'read')
      const config = parseOpenTerminalConfig(device.config_json)
      if (device.kind !== 'open-terminal' || device.owner_user_id !== session.user.id || !config) {
        return reply.send({ agents: [] })
      }
      const query = (request.query ?? {}) as { includeAll?: unknown }
      const includeAll = query.includeAll === '1' || query.includeAll === 'true'
      const force = refreshRequested(request)
      const unreachableKey = {
        orgId: session.org.id,
        deviceId: device.id,
        baseUrl: config.baseUrl,
        token: config.token,
      }

      const buildUnreachableAgents = (error: string): DeviceAgentStatus[] => {
        if (!includeAll) return []
        return (Object.keys(OWNER_AGENTS) as OwnerAgentId[]).map((harness) => {
          const meta = OWNER_AGENTS[harness]
          return {
            id: harness,
            harness,
            name: meta.name,
            provider: meta.provider,
            configured: false,
            available: false,
            signedIn: false,
            modelsCount: 0,
            signInCommand: meta.signIn,
            installHint: meta.installHint,
            error,
          }
        })
      }

      // Fast-path: skip probing if this device was just proven unreachable.
      if (!force) {
        const cached = getCachedDeviceUnreachable(unreachableKey)
        if (cached) {
          await recordDeviceStatus(db, device, false)
          return reply.send({ agents: buildUnreachableAgents(cached.error) })
        }
      }

      // Check reachability ONCE (shared/deduplicated with /health and /providers)
      // before fanning out 3 separate owner-agent probes (claude, codex, gemini).
      const health = await checkOpenTerminalAgentHealth(config, {
        owner: session.org.id,
        deviceId: device.id,
        timeoutMs: probeTimeoutMs,
        force,
      })
      if (!health.reachable) {
        await recordDeviceStatus(db, device, false)
        return reply.send({
          agents: buildUnreachableAgents(health.error ?? 'device is unreachable'),
        })
      }
      await recordDeviceStatus(db, device, true)

      const found = await Promise.all(
        (Object.keys(OWNER_AGENTS) as OwnerAgentId[]).map(async (harness) => {
          const meta = OWNER_AGENTS[harness]
          // A computer without the agent answers 400; one that is off, nothing at all.
          const [agent] = await listOpenTerminalAgents(config, {
            provider: meta.provider,
            owner: session.org.id,
            timeoutMs: probeTimeoutMs,
          }).catch((err: unknown) => {
            if (isOpenTerminalUnreachableError(err)) {
              markDeviceUnreachable(
                unreachableKey,
                err instanceof Error ? err.message : 'open-terminal is unreachable',
              )
            }
            return []
          })
          if (!includeAll) {
            return agent
              ? { harness, available: agent.available, ...(agent.error ? { error: agent.error } : {}) }
              : null
          }
          const models = (agent?.models ?? []).filter((model) => model.id !== 'default')
          const configured = agent !== undefined
          const available = Boolean(agent && agent.available)
          const status: DeviceAgentStatus = {
            id: harness,
            harness,
            name: meta.name,
            provider: meta.provider,
            configured,
            available,
            signedIn: configured && available && models.length > 0,
            modelsCount: models.length,
            ...(models.length > 0 ? { models } : {}),
            signInCommand: meta.signIn,
            installHint: meta.installHint,
            ...(agent?.error ? { error: agent.error } : {}),
          }
          return status
        }),
      )
      return reply.send({ agents: found.filter((agent) => agent !== null) })
    } catch (err) {
      return sendProviderError(reply, err, 'agent discovery')
    }
  })

  /**
   * `GET /api/devices/:deviceId/health` — whether the device's agent can run
   * a turn right now. An `open-terminal` device is probed through its
   * existing `GET /agents` discovery (cached for a minute, bounded by a
   * probe timeout — see `src/device/agent-health.ts`); a missing or foreign
   * device is 404, an unconfigured one is 400, and a device without OpenCode
   * (or an unreachable agent endpoint) answers 200 with
   * `agentAvailable: false` and a human `error`, so the Devices panel can
   * show the state as a badge instead of a failed request. Local devices
   * keep their existing failure mode (the run fails at spawn) and do not
   * support this endpoint.
   */
  app.get('/api/devices/:deviceId/health', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const deviceId = deviceIdParam(request)
      const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'read')
      if (device.kind !== 'open-terminal') {
        throw new BadRequestError('device kind does not support agent health')
      }
      const config = parseOpenTerminalConfig(device.config_json)
      if (!config) throw new HttpError(400, 'device has no baseUrl configured')
      const force = refreshRequested(request)
      if (force) {
        const freshKey = `${session.user.id}:${device.id}`
        const freshLimit = freshHealthProbeLimiter.check(freshKey)
        if (!freshLimit.allowed) {
          return reply
            .code(429)
            .header('retry-after', String(freshLimit.retryAfterSeconds))
            .send({ error: RATE_LIMITED_ERROR })
        }
        if (enforceUserRateLimit(request, reply, `devices.health.fresh:${device.id}`, session.user.id)) {
          return reply
        }
      }
      const health = await checkOpenTerminalAgentHealth(config, {
        owner: session.org.id,
        deviceId: device.id,
        timeoutMs: probeTimeoutMs,
        force,
        retryTransient: device.status === 'online',
      })
      const body: DeviceAgentHealth = {
        deviceId: device.id,
        agentAvailable: health.available,
        reachable: health.reachable,
      }
      await recordDeviceStatus(db, device, health.reachable)
      if (health.error) body.error = health.error
      return reply.send(body)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/providers/credentials', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rows = await db.all<ProviderCredentialRow>(
        `SELECT org_id, provider, env_var, secret_ciphertext, created_at, updated_at
           FROM provider_credentials
          WHERE org_id = $1
          ORDER BY provider ASC`,
        [session.org.id],
      )
      return reply.send(
        rows.map((row) => ({
          provider: row.provider,
          envVar: row.env_var,
          hasCredential: true,
          updatedAt: row.updated_at,
        })),
      )
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put(
    '/api/providers/credentials/:provider',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireProviderManager(session.role)
        const provider = providerParam(request)
        const body = asRecord(request.body)

        const secret = typeof body.secret === 'string' ? body.secret.trim() : ''
        if (!secret) throw new BadRequestError('secret is required')
        if (secret.length > MAX_CREDENTIAL_SECRET_LENGTH) {
          throw new BadRequestError(
            `secret must be ${MAX_CREDENTIAL_SECRET_LENGTH} characters or fewer`,
          )
        }
        const envVar =
          body.envVar === undefined
            ? defaultEnvVarForProvider(provider)
            : parseEnvVar(body.envVar)

        // Seal before any write, so a missing INSTANCE_SECRET_KEY fails the
        // whole request with a 503 and nothing is stored.
        const secretCiphertext = sealProviderCredential(secret, {
          orgId: session.org.id,
          provider,
          envVar,
        })
        const now = nowIso()
        await db.run(
          `INSERT INTO provider_credentials (org_id, provider, env_var, secret_ciphertext, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (org_id, provider) DO UPDATE
             SET env_var = EXCLUDED.env_var,
                 secret_ciphertext = EXCLUDED.secret_ciphertext,
                 updated_at = EXCLUDED.updated_at`,
          [session.org.id, provider, envVar, secretCiphertext, now, now],
        )
        await deps.acpSessionPool?.disposeForOrg(session.org.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.providerCredentialSet,
          targetType: 'provider_credential',
          targetId: provider,
          metadata: { provider, envVar },
          ip: clientIp(request),
        })
        return reply.send({ provider, envVar, hasCredential: true, updatedAt: now })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/providers/credentials/:provider',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireProviderManager(session.role)
        const provider = providerParam(request)
        const removed = await db.run(
          'DELETE FROM provider_credentials WHERE org_id = $1 AND provider = $2',
          [session.org.id, provider],
        )
        if (removed === 0) throw new NotFoundError('no credential is stored for this provider')
        await deps.acpSessionPool?.disposeForOrg(session.org.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.providerCredentialDelete,
          targetType: 'provider_credential',
          targetId: provider,
          metadata: { provider },
          ip: clientIp(request),
        })
        return reply.send({ ok: true, provider })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * `POST /api/devices/:deviceId/providers/credentials/:provider/deliver` —
   * write the org's stored key for one provider into an `open-terminal`
   * device's OpenCode config (`src/device/credentials.ts`), so remote runs
   * on that device can use it. Owners/admins only.
   *
   * Preconditions fail before the device is touched: a missing/foreign
   * device is 404, a non-remote device is 400, a provider with no stored key
   * is 404, and a stored key that cannot be decrypted is 502. When the
   * device already holds its own key for the provider the answer is 409 and
   * nothing is written — unless the on-device key is the one this org
   * previously delivered, which is the key-rotation case (the stored delivery
   * row's hash says so). The plaintext is decrypted in memory for this call
   * only; the delivery row stores only a keyed hash of it, and the audit event
   * carries only the provider and device.
   *
   * `?force=true` is the hub-wins override (docs/providers-models.md):
   * the device-owned key is overwritten, the delivery row is rewritten
   * with the new key's hash (drift cleared), and the audit event
   * records `forced: true`. A config the hub cannot parse still fails
   * 422 — force never writes over a file it cannot model.
   */
  app.post(
    '/api/devices/:deviceId/providers/credentials/:provider/deliver',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireProviderManager(session.role)
        const deviceId = deviceIdParam(request)
        const provider = providerParam(request)
        const device = await loadDeliveryDevice(db, session.org.id, session.user.id, deviceId)
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) throw new HttpError(400, 'device has no baseUrl configured')
        const row = await db.get<ProviderCredentialRow>(
          `SELECT org_id, provider, env_var, secret_ciphertext, created_at, updated_at
             FROM provider_credentials
            WHERE org_id = $1 AND provider = $2`,
          [session.org.id, provider],
        )
        if (!row) throw new NotFoundError('no credential is stored for this provider')
        const secret = openProviderCredential(row.secret_ciphertext, {
          orgId: row.org_id,
          provider: row.provider,
          envVar: row.env_var,
        })
        if (secret === null || secret.length === 0) {
          throw new HttpError(
            502,
            'the stored credential for this provider cannot be decrypted',
          )
        }
        const existing = await db.get<DeviceProviderCredentialRow>(
          `SELECT org_id, device_id, provider, env_var, secret_sha256, delivered_at, updated_at
             FROM device_provider_credentials
            WHERE org_id = $1 AND device_id = $2 AND provider = $3`,
          [session.org.id, device.id, provider],
        )
        const force = forceRequested(request)
        let delivered: { configPath: string; status: 'merged' | 'already-present'; overrode?: boolean }
        try {
          delivered = await deliverProviderCredentialToDevice(
            config,
            provider,
            secret,
            existing?.secret_sha256 ?? null,
            { force },
          )
        } catch (err) {
          if (err instanceof DeviceCredentialConfigError) {
            throw new HttpError(422, err.message)
          }
          if (err instanceof OpenTerminalRequestError) {
            return sendProviderError(reply, err, 'credential delivery')
          }
          throw err
        }
        if (delivered.status === 'already-present') {
          throw new HttpError(
            409,
            `device already has its own credential for ${provider}; remove it on the device before delivering the hub key, or force delivery to overwrite it`,
          )
        }
        const now = nowIso()
        await db.run(
          `INSERT INTO device_provider_credentials (org_id, device_id, provider, env_var, secret_sha256, delivered_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (org_id, device_id, provider) DO UPDATE
             SET env_var = EXCLUDED.env_var,
                 secret_sha256 = EXCLUDED.secret_sha256,
                 delivered_at = EXCLUDED.delivered_at,
                 updated_at = EXCLUDED.updated_at`,
          [session.org.id, device.id, provider, row.env_var, deliveryFingerprint(secret), now, now],
        )
        await deps.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.providerCredentialDeliver,
          targetType: 'provider_credential',
          targetId: provider,
          metadata: { provider, deviceId: device.id, ...(force ? { forced: true } : {}) },
          ip: clientIp(request),
        })
        const body: DeviceCredentialDelivery = {
          deviceId: device.id,
          provider,
          envVar: row.env_var,
          deliveredAt: now,
        }
        return reply.send(body)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * `DELETE /api/devices/:deviceId/providers/credentials/:provider/deliver` —
   * remove a previously delivered key from the device's OpenCode config.
   * Owners/admins only; 404 when nothing was delivered to this device for
   * the provider. When the on-device key changed since delivery (the device
   * user replaced it meanwhile) the answer is 409 and the device file is left
   * alone — the hub never deletes a key it did not deliver. When the device
   * file already holds no key for the provider the row is still cleared and
   * the answer reports `removed: false`.
   *
   * `?force=true` is the hub-wins override: a changed key is deleted
   * anyway and the delivery row cleared — the way out of the drift
   * lockout where neither deliver nor remove could proceed. The audit
   * event records `forced: true`.
   */
  app.delete(
    '/api/devices/:deviceId/providers/credentials/:provider/deliver',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        requireProviderManager(session.role)
        const deviceId = deviceIdParam(request)
        const provider = providerParam(request)
        const device = await loadDeliveryDevice(db, session.org.id, session.user.id, deviceId)
        const config = parseOpenTerminalConfig(device.config_json)
        if (!config) throw new HttpError(400, 'device has no baseUrl configured')
        const existing = await db.get<DeviceProviderCredentialRow>(
          `SELECT org_id, device_id, provider, env_var, secret_sha256, delivered_at, updated_at
             FROM device_provider_credentials
            WHERE org_id = $1 AND device_id = $2 AND provider = $3`,
          [session.org.id, device.id, provider],
        )
        if (!existing) {
          throw new NotFoundError(
            'no credential has been delivered to this device for this provider',
          )
        }
        const force = forceRequested(request)
        let removal: { status: 'removed' | 'absent' | 'changed'; overrode?: boolean }
        try {
          removal = await removeDeliveredProviderCredentialFromDevice(
            config,
            provider,
            existing.secret_sha256,
            { force },
          )
        } catch (err) {
          if (err instanceof DeviceCredentialConfigError) {
            throw new HttpError(422, err.message)
          }
          if (err instanceof OpenTerminalRequestError) {
            return sendProviderError(reply, err, 'credential removal')
          }
          throw err
        }
        if (removal.status === 'changed') {
          throw new HttpError(
            409,
            `the credential for ${provider} on the device changed since delivery; remove it on the device instead, or force removal to delete it anyway and clear the delivery record`,
          )
        }
        await db.run(
          'DELETE FROM device_provider_credentials WHERE org_id = $1 AND device_id = $2 AND provider = $3',
          [session.org.id, device.id, provider],
        )
        await deps.acpSessionPool?.disposeForDevice(session.org.id, device.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.providerCredentialUndeliver,
          targetType: 'provider_credential',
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
}

/**
 * Load an owner-scoped `open-terminal` device for credential delivery, or
 * fail. Delivery writes the org's provider keys onto a device, so it is
 * the device owner's operation on top of the manager-role gate at the
 * call sites: an admin who does not own the device gets a 404 here, and
 * a disconnected device a 409.
 */
async function loadDeliveryDevice(
  db: Db,
  orgId: string,
  userId: string,
  deviceId: string,
): Promise<DeviceAccessRow> {
  const device = await loadOwnedDeviceRow(db, orgId, userId, deviceId)
  assertDeviceConnected(device)
  await assertLocalDeviceAllowed(db, device, userId)
  if (device.kind !== 'open-terminal') {
    throw new BadRequestError('credential delivery is only supported for open-terminal devices')
  }
  return device
}

/** Owners/admins manage provider credentials; plain members only read them. */
function requireProviderManager(role: Role): void {
  if (role !== 'owner' && role !== 'admin') {
    throw new ForbiddenError('provider credentials can only be managed by owners and admins')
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

/** Whether a read probe explicitly requested bypassing short-lived probe caches. */
function refreshRequested(request: FastifyRequest): boolean {
  const query = request.query as Record<string, unknown> | null | undefined
  return (
    query?.fresh === '1' ||
    query?.fresh === 'true' ||
    query?.refresh === '1' ||
    query?.refresh === 'true' ||
    query?.force === '1' ||
    query?.force === 'true'
  )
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

function parseEnvVar(value: unknown): string {
  if (typeof value !== 'string' || !isEnvVarName(value.trim())) {
    throw new BadRequestError('envVar must be an environment variable name (e.g. ANTHROPIC_API_KEY)')
  }
  return value.trim()
}

/** Map adapter/tenancy failures onto the documented device-proxy statuses. */
function sendProviderError(reply: FastifyReply, err: unknown, action: string): void {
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
