/**
 * Default models for new chats (docs/providers-models.md, "Default models").
 *
 *   GET /api/default-model      the organization's default, the caller's own, and what can be chosen
 *   PUT /api/default-model      the caller's own; `{ model: null }` clears it
 *   PUT /api/org/default-model  the organization's, for owners and admins
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DefaultModelSettings, DeviceProviders } from '@morehelm/shared'
import { isModelAllowedByPolicy } from '@morehelm/shared'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import type { Db } from '../db.js'
import { chooseChatDefault, getDefaultModels } from '../default-models.js'
import { loadDeviceForUse } from '../device-access.js'
import { getOrgGovernancePolicy } from '../org-governance.js'
import { parseModelRef } from '../providers.js'
import { listAuthorizedSharedModelProviders, parseSharedModelRef } from '../shared-models.js'
import { BadRequestError, ForbiddenError, requireSession, sendError } from '../tenancy.js'
import { discoverDeviceProviders } from './providers.js'

export function registerDefaultModelRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/default-model', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      return reply.send(await settingsFor(db, session.org.id, session.user.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/default-model', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      await db.run('UPDATE memberships SET default_model = $1 WHERE org_id = $2 AND user_id = $3', [
        await readModel(db, session.org.id, request),
        session.org.id,
        session.user.id,
      ])
      return reply.send(await settingsFor(db, session.org.id, session.user.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/org/default-model', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError('the organization default model can only be set by owners and admins')
      }
      const model = await readModel(db, session.org.id, request)
      await db.run('UPDATE orgs SET default_model = $1 WHERE id = $2', [model, session.org.id])
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgDefaultModelUpdate,
        targetType: 'org',
        targetId: session.org.id,
        metadata: { model },
        ip: clientIp(request),
      })
      return reply.send(await settingsFor(db, session.org.id, session.user.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

async function readModel(db: Db, orgId: string, request: FastifyRequest): Promise<string | null> {
  const value = (request.body as { model?: unknown } | null)?.model
  if (value === null) return null
  const parsed = parseModelRef(value)
  if (!parsed) throw new BadRequestError('model must be a "<provider>/<model>" reference or null')
  const model = `${parsed.provider}/${parsed.model}`
  const governance = await getOrgGovernancePolicy(db, orgId)
  if (!isModelAllowedByPolicy(model, governance)) {
    const blockedOnly =
      Boolean(governance.blockedModels?.length) &&
      (!governance.allowedModels?.length ||
        isModelAllowedByPolicy(model, { allowedModels: governance.allowedModels }))
    throw new ForbiddenError(
      blockedOnly
        ? `${model} is disabled by this workspace’s model policy, so new chats could not use it. Choose another model, or ask an owner or admin to re-enable it.`
        : `${model} is not on this workspace’s list of allowed models, so new chats could not use it. Choose another model, or ask an owner or admin to allow it.`,
    )
  }
  return model
}

async function settingsFor(db: Db, orgId: string, userId: string): Promise<DefaultModelSettings> {
  const [defaults, { allowedModels, blockedModels }, shared] = await Promise.all([
    getDefaultModels(db, orgId, userId),
    getOrgGovernancePolicy(db, orgId),
    listAuthorizedSharedModelProviders(db, orgId, userId),
  ])
  return {
    ...defaults,
    allowedModels: allowedModels?.length ? allowedModels : null,
    ...(blockedModels?.length ? { blockedModels } : {}),
    shared,
  }
}

/** How long a new chat waits to hear whether the computer offers its default. */
const ASK_COMPUTER_MS = 3_000

/**
 * The default model for a new chat on this computer, or null when none
 * applies; creation then uses the first allowed model, if there are rules. Never
 * waits long and never fails: anything wrong with the computer is reported by
 * the creation that follows.
 */
export async function defaultModelFor(
  db: Db,
  actor: { orgId: string; userId: string },
  deviceId: string,
): Promise<string | null> {
  const defaults = await getDefaultModels(db, actor.orgId, actor.userId)
  if (!defaults.user && !defaults.org) return null
  const choose = async (listed: Pick<DeviceProviders, 'providers' | 'error'>) => {
    const { model, source } = await chooseChatDefault(db, actor.orgId, actor.userId, listed)
    return source === 'rules' ? null : model
  }
  const unasked = await choose({
    providers: await listAuthorizedSharedModelProviders(db, actor.orgId, actor.userId),
    error: 'not asked',
  })
  // Only a computer's own model needs the computer's answer.
  if (!unasked || parseSharedModelRef(unasked)) return unasked
  let timer: NodeJS.Timeout | undefined
  try {
    const device = await loadDeviceForUse(db, actor.orgId, actor.userId, deviceId, 'full')
    const listed = await Promise.race([
      discoverDeviceProviders(db, actor, device),
      new Promise<null>((resolve) => {
        timer = setTimeout(resolve, ASK_COMPUTER_MS, null)
      }),
    ])
    return listed ? await choose(listed) : unasked
  } catch {
    return unasked
  } finally {
    clearTimeout(timer)
  }
}

/** The body of a new chat with its default model filled in, when it names none. */
export async function withDefaultModel(
  db: Db,
  actor: { orgId: string; userId: string },
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (typeof body.model === 'string' ? body.model.trim() : body.model !== undefined) return body
  if (body.harness !== 'opencode' || typeof body.deviceId !== 'string') return body
  const model = await defaultModelFor(db, actor, body.deviceId.trim())
  return model ? { ...body, model } : body
}
