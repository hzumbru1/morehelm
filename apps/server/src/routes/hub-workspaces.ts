/**
 * HTTP routes for per-user persistent Hub Workspaces (#185).
 *
 * Opt-in via `MOREHELM_HUB_WORKSPACES_DIR` + `MOREHELM_HUB_WORKSPACES_IMAGE`
 * (or an injected `HubWorkspaceProvider` in tests). Never exposes host
 * filesystem paths (`workspaceDir`) in API responses.
 */
import type { FastifyInstance } from 'fastify'
import type { Db } from '../db.js'
import {
  createHubWorkspaceManager,
  type HubWorkspaceInfo,
  type HubWorkspaceNetworkMode,
  type HubWorkspaceProvider,
} from '../hub-workspaces.js'
import { enforceUserRateLimit } from '../rate-limit.js'
import { HttpError, requireSession, sendError } from '../tenancy.js'

export interface PublicHubWorkspace {
  containerName: string
  startedAt: number
  lastUsedAt: number
}

function toPublicWorkspace(info: HubWorkspaceInfo): PublicHubWorkspace {
  return {
    containerName: info.containerName,
    startedAt: info.startedAt,
    lastUsedAt: info.lastUsedAt,
  }
}

/**
 * Instantiate the opt-in Docker Hub Workspace provider from environment
 * variables when `MOREHELM_HUB_WORKSPACES_DIR` is set.
 */
export function resolveHubWorkspaceProviderFromEnv(): HubWorkspaceProvider | null {
  const baseDir = process.env.MOREHELM_HUB_WORKSPACES_DIR?.trim()
  if (!baseDir) return null
  const image = process.env.MOREHELM_HUB_WORKSPACES_IMAGE?.trim() || 'ubuntu:24.04'
  const rawIdleMin = Number(process.env.MOREHELM_HUB_WORKSPACES_IDLE_MINUTES ?? '15')
  const idleTimeoutMs =
    Number.isFinite(rawIdleMin) && rawIdleMin >= 1 ? rawIdleMin * 60_000 : 15 * 60_000
  const rawMem = Number(process.env.MOREHELM_HUB_WORKSPACES_MEMORY_MB ?? '2048')
  const memoryMb = Number.isFinite(rawMem) && rawMem >= 128 ? rawMem : 2048
  const rawCpus = Number(process.env.MOREHELM_HUB_WORKSPACES_CPUS ?? '2')
  const cpus = Number.isFinite(rawCpus) && rawCpus > 0 ? rawCpus : 2
  const networkMode: HubWorkspaceNetworkMode =
    process.env.MOREHELM_HUB_WORKSPACES_NETWORK === 'bridge' ? 'bridge' : 'none'
  return createHubWorkspaceManager({
    baseDir,
    image,
    idleTimeoutMs,
    memoryMb,
    cpus,
    networkMode,
    sweepIntervalMs: 60_000,
  })
}

export function registerHubWorkspaceRoutes(
  app: FastifyInstance,
  db: Db,
  providerOverride?: HubWorkspaceProvider | null,
): HubWorkspaceProvider | null {
  const provider =
    providerOverride === undefined ? resolveHubWorkspaceProviderFromEnv() : providerOverride
  if (provider) {
    app.addHook('onClose', async () => {
      await provider.disposeAll().catch(() => undefined)
    })
  }
  app.get('/api/hub-workspaces/me', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (!provider) {
        return reply.send({ enabled: false, active: false, workspace: null })
      }
      const match =
        provider
          .listActive()
          .find((w) => w.orgId === session.org.id && w.userId === session.user.id) ?? null
      return reply.send({
        enabled: true,
        active: match !== null,
        workspace: match ? toPublicWorkspace(match) : null,
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/hub-workspaces/me/start', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceUserRateLimit(request, reply, 'hub-workspaces.start', session.user.id)) return
      if (!provider) {
        throw new HttpError(503, 'Hub Workspaces are not enabled on this hub.')
      }
      const info = await provider.ensureRunning(session.org.id, session.user.id)
      return reply.send({
        enabled: true,
        active: true,
        workspace: toPublicWorkspace(info),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/hub-workspaces/me/stop', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceUserRateLimit(request, reply, 'hub-workspaces.stop', session.user.id)) return
      if (!provider) {
        throw new HttpError(503, 'Hub Workspaces are not enabled on this hub.')
      }
      await provider.stopUser(session.org.id, session.user.id)
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/hub-workspaces/me', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceUserRateLimit(request, reply, 'hub-workspaces.delete', session.user.id)) return
      if (!provider) {
        throw new HttpError(503, 'Hub Workspaces are not enabled on this hub.')
      }
      await provider.deleteUserWorkspace(session.org.id, session.user.id)
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })
  return provider
}
