/**
 * Default models for new chats (docs/providers-models.md, "Default models").
 *
 *   GET /api/default-model      the organization's default and the caller's own
 *   PUT /api/default-model      the caller's own; `{ model: null }` clears it
 *   PUT /api/org/default-model  the organization's, for owners and admins
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import type { Db } from '../db.js'
import { chooseChatDefault, getDefaultModels } from '../default-models.js'
import { loadDeviceForUse } from '../device-access.js'
import { checkOpenTerminalAgentHealth } from '../device/agent-health.js'
import { parseOpenTerminalConfig } from '../device/open-terminal.js'
import { parseModelRef } from '../providers.js'
import { BadRequestError, ForbiddenError, requireSession, sendError } from '../tenancy.js'
import { discoverDeviceProviders } from './providers.js'

export function registerDefaultModelRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/default-model', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      return reply.send(await getDefaultModels(db, session.org.id, session.user.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/default-model', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      await db.run('UPDATE memberships SET default_model = $1 WHERE org_id = $2 AND user_id = $3', [
        readModel(request),
        session.org.id,
        session.user.id,
      ])
      return reply.send(await getDefaultModels(db, session.org.id, session.user.id))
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
      const model = readModel(request)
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
      return reply.send(await getDefaultModels(db, session.org.id, session.user.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

function readModel(request: FastifyRequest): string | null {
  const model = (request.body as { model?: unknown } | null)?.model
  if (model === null) return null
  const parsed = parseModelRef(model)
  if (!parsed) throw new BadRequestError('model must be a "<provider>/<model>" reference or null')
  return `${parsed.provider}/${parsed.model}`
}

/**
 * The body of a new chat with its default model filled in, when it names none
 * and a default applies on that computer. Never fails: anything wrong with the
 * computer or the body is reported by the creation that follows.
 */
export async function withDefaultModel(
  db: Db,
  actor: { orgId: string; userId: string },
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (typeof body.model === 'string' ? body.model.trim() : body.model !== undefined) return body
  if (body.harness !== 'opencode' || typeof body.deviceId !== 'string') return body
  try {
    const defaults = await getDefaultModels(db, actor.orgId, actor.userId)
    if (!defaults.user && !defaults.org) return body
    const device = await loadDeviceForUse(db, actor.orgId, actor.userId, body.deviceId.trim(), 'full')
    const config = device.kind === 'open-terminal' ? parseOpenTerminalConfig(device.config_json) : null
    // Cached, and asked again by the creation: a computer that is off costs one wait, not two.
    if (config && !(await checkOpenTerminalAgentHealth(config, { owner: actor.orgId })).available) {
      return body
    }
    const { providers } = await discoverDeviceProviders(db, actor, device)
    const { model } = await chooseChatDefault(db, actor.orgId, actor.userId, providers)
    return model ? { ...body, model } : body
  } catch {
    return body
  }
}
