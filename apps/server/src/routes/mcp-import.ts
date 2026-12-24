/**
 * MCP import preview route (Slice 44 foundation + `.mcpb` manifest & archive support).
 *
 * `POST /api/mcp/import/preview` — org owners/admins only; validates either
 * pasted `mcpServers` JSON (per-entry), an `.mcpb` bundle `manifest.json`, or
 * an uploaded `.mcpb` ZIP archive (`format: 'mcpb-archive'`, up to 25 MiB)
 * without executing anything or writing to the database.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { parseMcpServersJson, parseMcpbManifest } from '@overseeker/shared'
import type { Db } from '../db.js'
import {
  MAX_MCPB_ARCHIVE_BYTES,
  extractMcpbManifestFromZip,
  manifestJsonUsesDirname,
  validateMcpbArchiveForInstall,
} from '../mcpb-archive.js'
import {
  BadRequestError,
  ForbiddenError,
  requireSession,
  sendError,
} from '../tenancy.js'

const MAX_IMPORT_BYTES = 256_000
const MAX_ARCHIVE_BASE64_CHARS = Math.ceil((MAX_MCPB_ARCHIVE_BYTES * 4) / 3) + 64
/** Route-scoped JSON body limit supporting up to 25 MiB base64-encoded `.mcpb` uploads. */
export const MAX_MCPB_BODY_LIMIT_BYTES = 40 * 1024 * 1024

export function registerMcpImportRoutes(app: FastifyInstance, db: Db): void {
  app.post(
    '/api/mcp/import/preview',
    { bodyLimit: MAX_MCPB_BODY_LIMIT_BYTES },
    async (request: FastifyRequest, reply: FastifyReply) => {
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
        if (format !== 'mcpServers' && format !== 'mcpb' && format !== 'mcpb-archive') {
          throw new BadRequestError('format must be "mcpServers", "mcpb", or "mcpb-archive"')
        }

        if (format === 'mcpb-archive') {
          if (typeof body.archiveBase64 !== 'string' || body.archiveBase64.trim().length === 0) {
            throw new BadRequestError('archiveBase64 must be a non-empty base64 string')
          }
          const cleaned = body.archiveBase64.replace(/\s+/g, '')
          if (cleaned.length > MAX_ARCHIVE_BASE64_CHARS) {
            throw new BadRequestError(
              `archive exceeds maximum size of ${MAX_MCPB_ARCHIVE_BYTES} bytes`,
            )
          }
          if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
            throw new BadRequestError('archiveBase64 must be valid base64')
          }
          const buf = Buffer.from(cleaned, 'base64')
          let validation: ReturnType<typeof validateMcpbArchiveForInstall>
          let manifestJson: string
          try {
            validation = validateMcpbArchiveForInstall(buf)
            manifestJson = extractMcpbManifestFromZip(buf)
          } catch (err) {
            throw new BadRequestError(err instanceof Error ? err.message : 'invalid .mcpb archive')
          }
          const parsed = parseMcpbManifest(manifestJson)
          const usesDirname =
            manifestJsonUsesDirname(manifestJson) ||
            parsed.entries.some(
              (entry) =>
                Boolean(entry.command?.includes('${__dirname}')) ||
                Boolean(entry.args?.some((arg) => arg.includes('${__dirname}'))),
            )
          return reply.send({
            ...parsed,
            bundleStats: {
              sha256: validation.sha256,
              sizeBytes: buf.byteLength,
              entryCount: validation.entryCount,
              usesDirname,
            },
          })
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
    },
  )
}
