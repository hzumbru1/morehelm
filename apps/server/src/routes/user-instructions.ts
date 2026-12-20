/**
 * Per-user custom instructions and response style routes.
 *
 *   GET /api/account/instructions
 *   PUT /api/account/instructions
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import type { Db } from '../db.js'
import { BadRequestError, requireSession, sendError } from '../tenancy.js'
import {
  getUserInstructions,
  parseResponseStyle,
  parseUserInstructionsText,
  saveUserInstructions,
} from '../user-instructions.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function registerUserInstructionRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/account/instructions', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      return reply.send(await getUserInstructions(db, session.org.id, session.user.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/account/instructions', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      const hasInstructions = Object.prototype.hasOwnProperty.call(body, 'instructions')
      const hasStyle = Object.prototype.hasOwnProperty.call(body, 'responseStyle')
      if (!hasInstructions && !hasStyle) {
        throw new BadRequestError('instructions or responseStyle is required')
      }
      const next = await saveUserInstructions(db, session.org.id, session.user.id, {
        ...(hasInstructions ? { instructions: parseUserInstructionsText(body.instructions) } : {}),
        ...(hasStyle ? { responseStyle: parseResponseStyle(body.responseStyle) } : {}),
      })
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.userInstructionsUpdate,
        targetType: 'user',
        targetId: session.user.id,
        metadata: {
          responseStyle: next.responseStyle,
          instructionsLength: next.instructions.length,
        },
        ip: clientIp(request),
      })
      return reply.send(next)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
