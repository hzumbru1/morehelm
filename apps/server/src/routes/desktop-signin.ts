/**
 * Browser sign-in handoff for the desktop app (#162).
 *
 * The app keeps a random verifier in memory and opens the browser with its
 * SHA-256. The signed-in browser mints a one-time code for that hash; only the
 * app can redeem it, so a code read off a `morehelm://` link is useless.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Db } from '../db.js'
import { nowIso } from '../db.js'
import { createSessionIfNoPendingRecovery } from '../account-recovery.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { hashSessionToken, type SessionAuthMethod } from '../auth.js'
import { enforceRateLimit } from '../rate-limit.js'
import {
  HttpError,
  attachSessionCookie,
  readSessionToken,
  requireSession,
  sendError,
} from '../tenancy.js'

const CODE_TTL_MS = 2 * 60 * 1000
/** base64url of 32 bytes: both the challenge (SHA-256) and the verifier. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const REFUSED = 'invalid or expired sign-in code'

const sha256 = (value: string): string => createHash('sha256').update(value).digest('base64url')

interface CodeRow {
  challenge: string
  user_id: string
  org_id: string
  session_hash: string
}

function field(body: unknown, name: string): string {
  const value = (body as Record<string, unknown> | null | undefined)?.[name]
  return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : ''
}

export function registerDesktopSigninRoutes(app: FastifyInstance, db: Db): void {
  app.post('/api/auth/desktop/code', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceRateLimit(request, reply, 'auth.desktop_code')) return reply
      const challenge = field(request.body, 'challenge')
      if (!challenge) throw new HttpError(400, 'a valid challenge is required')
      const code = randomBytes(32).toString('base64url')
      await db.run('DELETE FROM desktop_signin_codes WHERE expires_at < $1', [nowIso()])
      await db.run(
        `INSERT INTO desktop_signin_codes (code_hash, challenge, user_id, org_id, session_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          sha256(code),
          challenge,
          session.user.id,
          session.org.id,
          hashSessionToken(readSessionToken(request)!),
          new Date(Date.now() + CODE_TTL_MS).toISOString(),
        ],
      )
      return reply.send({ code })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // No session yet, but CSRF still applies, so another site can't sign this
  // browser into an account of its choosing.
  app.post('/api/auth/desktop/exchange', async (request, reply) => {
    try {
      if (enforceRateLimit(request, reply, 'auth.desktop_exchange')) return reply
      const code = field(request.body, 'code')
      const verifier = field(request.body, 'verifier')
      if (!code || !verifier) throw new HttpError(400, REFUSED)
      const codeHash = sha256(code)
      const row = await db.get<CodeRow>(
        `SELECT challenge, user_id, org_id, session_hash FROM desktop_signin_codes
          WHERE code_hash = $1 AND used_at IS NULL AND expires_at > $2`,
        [codeHash, nowIso()],
      )
      // Checked before the code is spent, so a wrong guess can't burn it.
      if (!row || row.challenge !== sha256(verifier)) throw new HttpError(400, REFUSED)
      const spent = await db.run(
        'UPDATE desktop_signin_codes SET used_at = $1 WHERE code_hash = $2 AND used_at IS NULL',
        [nowIso(), codeHash],
      )
      if (spent === 0) throw new HttpError(400, REFUSED)
      // Signing out, recovery and removal all delete the approving session.
      const source = await db.get<{ auth_method: SessionAuthMethod | null }>(
        'SELECT auth_method FROM sessions WHERE token_hash = $1 AND user_id = $2 AND expires_at > $3',
        [row.session_hash, row.user_id, nowIso()],
      )
      if (!source) throw new HttpError(400, REFUSED)
      const token = await createSessionIfNoPendingRecovery(db, row.user_id, {
        authMethod: source.auth_method ?? 'password',
      })
      if (!token) throw new HttpError(400, REFUSED)
      attachSessionCookie(reply, token, request)
      await writeAudit(db, {
        orgId: row.org_id,
        actorUserId: row.user_id,
        action: AUDIT_ACTIONS.desktopSignin,
        targetType: 'user',
        targetId: row.user_id,
        metadata: {},
        ip: clientIp(request),
      })
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
