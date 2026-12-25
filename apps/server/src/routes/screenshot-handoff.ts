/**
 * Desktop screenshot-to-chat handoff:
 *
 *   POST /api/account/pending-screenshot       Stage a captured PNG (in memory, 120s TTL, max 5 MB)
 *   GET  /api/account/pending-screenshot/:id   Consume once as image/png (owner-only, no-store)
 *
 * Keeps the Tauri desktop shell's security invariant intact: zero Tauri IPC is
 * exposed to the remote hub webview. Instead, the Rust shell captures a region
 * or window natively, stages the PNG here using its keychain session cookie,
 * and opens `/?screenshot=<id>` in the main webview so the Chat composer
 * fetches and attaches it directly into `pendingAttachments`.
 */
import { trimChars } from '@morehelm/shared'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { BadRequestError, NotFoundError, requireSession, sendError } from '../tenancy.js'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
export const MAX_PENDING_SCREENSHOT_BYTES = 5 * 1024 * 1024
const MAX_PENDING_SCREENSHOT_BODY_BYTES = 8 * 1024 * 1024
const PENDING_SCREENSHOT_TTL_MS = 120_000
const MAX_STAGED_PER_USER = 5

interface StagedScreenshot {
  id: string
  orgId: string
  userId: string
  filename: string
  bytes: Buffer
  expiresAt: number
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function sanitizeFilename(raw: unknown): string {
  if (typeof raw !== 'string') return 'screenshot.png'
  const cleaned = trimChars(raw.trim().replace(/[^A-Za-z0-9._-]+/g, '-'), '-').slice(0, 80)
  if (!cleaned) return 'screenshot.png'
  return cleaned.toLowerCase().endsWith('.png') ? cleaned : `${cleaned}.png`
}

function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= PNG_MAGIC.length && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
}

export function registerScreenshotHandoffRoutes(app: FastifyInstance, db: Db): void {
  const staged = new Map<string, StagedScreenshot>()

  function pruneExpired(): void {
    const now = Date.now()
    for (const [id, entry] of staged) {
      if (entry.expiresAt <= now) staged.delete(id)
    }
  }

  app.post(
    '/api/account/pending-screenshot',
    { bodyLimit: MAX_PENDING_SCREENSHOT_BODY_BYTES },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        pruneExpired()
        const session = await requireSession(db, request)
        const body = asRecord(request.body)
        const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : ''
        if (!dataBase64) throw new BadRequestError('dataBase64 is required')

        const bytes = Buffer.from(dataBase64, 'base64')
        if (bytes.length === 0) throw new BadRequestError('screenshot image is empty')
        if (bytes.length > MAX_PENDING_SCREENSHOT_BYTES) {
          throw new BadRequestError(
            `screenshot must be ${MAX_PENDING_SCREENSHOT_BYTES} bytes or smaller`,
          )
        }
        if (!isPngBuffer(bytes)) {
          throw new BadRequestError('screenshot must be a valid PNG image')
        }

        // Bound per-user staged slots so repeated captures cannot bloat RAM.
        const ownEntries = [...staged.values()]
          .filter((e) => e.orgId === session.org.id && e.userId === session.user.id)
          .sort((a, b) => a.expiresAt - b.expiresAt)
        while (ownEntries.length >= MAX_STAGED_PER_USER) {
          const oldest = ownEntries.shift()
          if (oldest) staged.delete(oldest.id)
        }

        const id = randomBytes(18).toString('base64url')
        const filename = sanitizeFilename(body.filename)
        staged.set(id, {
          id,
          orgId: session.org.id,
          userId: session.user.id,
          filename,
          bytes,
          expiresAt: Date.now() + PENDING_SCREENSHOT_TTL_MS,
        })

        return reply.send({ id, filename, sizeBytes: bytes.length })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.get(
    '/api/account/pending-screenshot/:id',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        pruneExpired()
        const session = await requireSession(db, request)
        const rawId = asRecord(request.params).id
        const id = typeof rawId === 'string' ? rawId : ''
        const entry = id ? staged.get(id) : undefined
        if (!entry || entry.orgId !== session.org.id || entry.userId !== session.user.id) {
          throw new NotFoundError('pending screenshot not found')
        }
        // Single-use: consume immediately.
        staged.delete(id)
        return reply
          .code(200)
          .header('content-type', 'image/png')
          .header('cache-control', 'no-store')
          .header('x-screenshot-filename', entry.filename)
          .send(entry.bytes)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}
