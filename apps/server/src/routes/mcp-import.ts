/**
 * MCP import preview route (Slice 44 foundation + `.mcpb` manifest support).
 *
 * `POST /api/mcp/import/preview` — org owners/admins only; validates either
 * pasted `mcpServers` JSON (per-entry) or an `.mcpb` bundle `manifest.json`
 * without executing anything or writing to the database.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { parseMcpServersJson, parseMcpbManifest } from '@overseeker/shared'
import type { Db } from '../db.js'
import {
  BadRequestError,
  ForbiddenError,
  requireSession,
  sendError,
} from '../tenancy.js'

const MAX_IMPORT_BYTES = 256_000

export function registerMcpImportRoutes(app: FastifyInstance, db: Db): void {
  app.post('/api/mcp/import/preview', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError('only workspace owners and admins can preview MCP imports')
      }
      const body =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : null
      if (!body) throw new BadRequestError('request body must be a JSON object')

      const format = body.format
      if (format !== 'mcpServers' && format !== 'mcpb') {
        throw new BadRequestError('format must be "mcpServers" or "mcpb"')
      }
      if (typeof body.content !== 'string' || body.content.trim().length === 0) {
        throw new BadRequestError('content must be a non-empty JSON string')
      }
      if (Buffer.byteLength(body.content, 'utf8') > MAX_IMPORT_BYTES) {
        throw new BadRequestError(`import content must be at most ${MAX_IMPORT_BYTES} bytes`)
      }

      const result =
        format === 'mcpb'
          ? parseMcpbManifest(body.content)
          : parseMcpServersJson(body.content)
      return reply.send(result)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
