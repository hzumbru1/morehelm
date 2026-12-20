/**
 * Composer dictation local transcription routes.
 *
 *   GET  /api/transcribe/status  — whether the hub has local transcription ready
 *   POST /api/transcribe         — transcribe recorded audio locally (no cloud hop)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { requireSession, sendError } from '../tenancy.js'
import {
  MAX_TRANSCRIBE_BODY_BYTES,
  getLocalTranscribeStatus,
  parseAudioBase64,
  parseAudioMimeType,
  transcribeAudioLocal,
} from '../transcribe.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function registerTranscribeRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/transcribe/status', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await requireSession(db, request)
      return reply.send(await getLocalTranscribeStatus())
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    '/api/transcribe',
    { bodyLimit: MAX_TRANSCRIBE_BODY_BYTES },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const body = asRecord(request.body)
        const { mimeType, ext } = parseAudioMimeType(body.mimeType)
        const bytes = parseAudioBase64(body.audioBase64)
        const language =
          typeof body.language === 'string' && /^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{2,8})?$/.test(body.language.trim())
            ? body.language.trim()
            : undefined
        const result = await transcribeAudioLocal({ bytes, mimeType, ext, language, userId: session.user.id })
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}
