/**
 * Request/session/tenancy helpers.
 *
 * Routes get the current SessionUser from the `wb_session` cookie and every
 * org-scoped query is keyed on `session.org.id` after an explicit membership
 * assertion. This is the isolation boundary for the MVP.
 *
 * Database access is async (Postgres dialect, see db.ts), so the session and
 * membership helpers return promises.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Role, SessionUser } from '@morehelm/shared'
import type { Db } from './db.js'
import { SESSION_COOKIE, SESSION_TTL_MS, SESSION_TTL_SECONDS, getSessionUser } from './auth.js'
import { getEffectivePublicUrl, getRuntimePublicUrlOverride } from './public-url.js'

export { SESSION_COOKIE, SESSION_TTL_MS, SESSION_TTL_SECONDS, getSessionUser }
export type { Db }

/** HTTP error with a status code; rendered as `{ error }` by sendError(). */
export class HttpError extends Error {
  readonly statusCode: number

  constructor(statusCode: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.statusCode = statusCode
  }
}

export class BadRequestError extends HttpError {
  constructor(message = 'bad request') {
    super(400, message)
    this.name = 'BadRequestError'
  }
}

export class UnauthorizedError extends HttpError {
  constructor(message = 'unauthorized') {
    super(401, message)
    this.name = 'UnauthorizedError'
  }
}

export class ForbiddenError extends HttpError {
  constructor(message = 'forbidden') {
    super(403, message)
    this.name = 'ForbiddenError'
  }
}

export class NotFoundError extends HttpError {
  constructor(message = 'not found') {
    super(404, message)
    this.name = 'NotFoundError'
  }
}

export class ConflictError extends HttpError {
  constructor(message = 'conflict') {
    super(409, message)
    this.name = 'ConflictError'
  }
}

/** Send an error as the shared ApiError shape (`{ error: string }`). */
export function sendError(reply: FastifyReply, err: unknown): void {
  if (err instanceof HttpError) {
    void reply.code(err.statusCode).send({ error: err.message })
    return
  }
  reply.log.error(err)
  void reply.code(500).send({ error: 'internal server error' })
}

/** `wb_session` value from the cookie plugin, with a raw-header fallback. */
export function readSessionToken(request: FastifyRequest): string | null {
  const cookies = (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies
  const fromPlugin = cookies?.[SESSION_COOKIE]
  if (typeof fromPlugin === 'string' && fromPlugin.length > 0) return fromPlugin

  const header = request.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue
    const value = part.slice(eq + 1).trim()
    if (value.length === 0) return null
    try {
      return decodeURIComponent(value)
    } catch {
      return null
    }
  }
  return null
}

/** SessionUser for the request, or null when not authenticated. */
export async function getSessionFromRequest(db: Db, request: FastifyRequest): Promise<SessionUser | null> {
  const token = readSessionToken(request)
  return token ? getSessionUser(db, token) : null
}

/** Alias of getSessionFromRequest for callers that prefer the other name. */
export const getRequestSession = getSessionFromRequest

/**
 * Require an authenticated request. Argument order is forgiving: pass
 * (db, request) or (request, db).
 */
export function requireSession(db: Db, request: FastifyRequest): Promise<SessionUser>
export function requireSession(request: FastifyRequest, db: Db): Promise<SessionUser>
export async function requireSession(a: Db | FastifyRequest, b: FastifyRequest | Db): Promise<SessionUser> {
  const [db, request] = orderDbRequest(a, b)
  const session = await getSessionFromRequest(db, request)
  if (!session) throw new UnauthorizedError()
  return session
}

/** Alias of requireSession. */
export const requireAuth = requireSession

/** Role the user holds in the org, or null when not a member. */
export async function getMembershipRole(db: Db, userId: string, orgId: string): Promise<Role | null> {
  const row = await db.get<{ role: Role }>(
    'SELECT role FROM memberships WHERE user_id = $1 AND org_id = $2',
    [userId, orgId],
  )
  return row?.role ?? null
}

/** Throws ForbiddenError unless the user is a member of the org. */
export async function assertOrgMembership(db: Db, userId: string, orgId: string): Promise<Role> {
  const role = await getMembershipRole(db, userId, orgId)
  if (!role) throw new ForbiddenError('not a member of this organization')
  return role
}

/**
 * Require a session *and* membership of `orgId` (defaults to the session's
 * primary org). Returns the session plus the role held in that org.
 */
export async function requireOrgMember(
  db: Db,
  request: FastifyRequest,
  orgId?: string,
): Promise<{ session: SessionUser; role: Role }> {
  const session = await requireSession(db, request)
  const targetOrgId = orgId ?? session.org.id
  if (targetOrgId === session.org.id) return { session, role: session.role }
  const role = await assertOrgMembership(db, session.user.id, targetOrgId)
  return { session, role }
}

/* ------------------------------------------------------------------------- */
/* Session cookie                                                            */
/* ------------------------------------------------------------------------- */

/** Env flag that forces `Secure` on the session cookie (`1` = on). */
export const COOKIE_SECURE_ENV = 'COOKIE_SECURE'

function parseHttpsOriginHost(
  raw: string | undefined,
): { host: string; hostname: string } | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:') return null
    return {
      host: parsed.host.toLowerCase(),
      hostname: parsed.hostname.toLowerCase(),
    }
  } catch {
    return null
  }
}

/**
 * True when `request`'s Host matches the given `https://` origin (case-insensitive,
 * normalizing implicit `:443`).
 */
export function isRequestToHttpsOrigin(
  request: FastifyRequest,
  rawOrigin: string | undefined,
): boolean {
  const target = parseHttpsOriginHost(rawOrigin)
  if (!target) return false
  const rawHost = (request.host || request.headers?.host || '').trim().toLowerCase()
  if (!rawHost) return false
  if (rawHost === target.host) return true
  if (rawHost === `${target.hostname}:443` && target.host === target.hostname) return true
  if (rawHost === target.hostname && target.host === `${target.hostname}:443`) return true
  return false
}

/**
 * True when the session cookie must carry the `Secure` attribute.
 *
 * Enabled by `COOKIE_SECURE=1` (explicit override), by an HTTPS request
 * (`request.protocol === 'https'`), or by an `https://` `PUBLIC_URL`.
 * When a live managed HTTPS tunnel override is active and `request` is
 * supplied, plain-HTTP loopback/LAN requests whose Host does not match the
 * HTTPS public origin stay non-`Secure` so local/LAN admins are never locked
 * out of signing in or stopping the tunnel.
 */
export function isSessionCookieSecure(
  env: NodeJS.ProcessEnv = process.env,
  request?: FastifyRequest,
): boolean {
  const flag = (env[COOKIE_SECURE_ENV] ?? '').trim().toLowerCase()
  if (flag === '1' || flag === 'true' || flag === 'yes' || flag === 'on') return true
  if (request?.protocol === 'https') return true

  const runtimeOverride = getRuntimePublicUrlOverride()
  const staticPublicUrl = env.PUBLIC_URL?.trim()

  if (!request) {
    const publicUrl = (getEffectivePublicUrl(env) ?? '').toLowerCase()
    return publicUrl.startsWith('https://')
  }

  if (runtimeOverride !== null) {
    if (isRequestToHttpsOrigin(request, runtimeOverride)) return true
    if (isRequestToHttpsOrigin(request, staticPublicUrl)) return true
    return false
  }

  return (staticPublicUrl ?? '').toLowerCase().startsWith('https://')
}

/** Cookie `Set-Cookie` value for a session token. */
export function serializeSessionCookie(
  token: string,
  maxAgeSeconds = SESSION_TTL_SECONDS,
  request?: FastifyRequest,
): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  if (isSessionCookieSecure(process.env, request)) parts.push('Secure')
  return parts.join('; ')
}

/** Set the HttpOnly SameSite=Lax session cookie (plugin or plain header). */
export function attachSessionCookie(
  reply: FastifyReply,
  token: string,
  request?: FastifyRequest,
): void {
  const effectiveRequest = request ?? (reply as Partial<FastifyReply>).request
  const secure = isSessionCookieSecure(process.env, effectiveRequest)
  const cookieReply = reply as FastifyReply & {
    setCookie?: (name: string, value: string, options: Record<string, unknown>) => unknown
  }
  if (typeof cookieReply.setCookie === 'function') {
    cookieReply.setCookie(SESSION_COOKIE, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: SESSION_TTL_SECONDS,
      secure,
    })
    return
  }
  reply.header('set-cookie', serializeSessionCookie(token, SESSION_TTL_SECONDS, effectiveRequest))
}

/** Expire the session cookie. Does not touch the sessions table. */
export function clearSessionCookie(reply: FastifyReply, request?: FastifyRequest): void {
  const effectiveRequest = request ?? (reply as Partial<FastifyReply>).request
  const secure = isSessionCookieSecure(process.env, effectiveRequest)
  const cookieReply = reply as FastifyReply & {
    clearCookie?: (name: string, options: Record<string, unknown>) => unknown
  }
  if (typeof cookieReply.clearCookie === 'function') {
    cookieReply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax', secure })
    return
  }
  reply.header('set-cookie', serializeSessionCookie('', 0, effectiveRequest))
}

function orderDbRequest(a: Db | FastifyRequest, b: FastifyRequest | Db): [Db, FastifyRequest] {
  if (looksLikeDb(a)) return [a, b as FastifyRequest]
  return [b as Db, a as FastifyRequest]
}

/**
 * Distinguish a Db handle from a FastifyRequest. Both have a `query` property,
 * but only Db exposes it as a function alongside `dialect: 'postgres'`.
 */
function looksLikeDb(value: unknown): value is Db {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as Partial<Db>
  return (
    candidate.dialect === 'postgres' &&
    typeof candidate.query === 'function' &&
    typeof candidate.get === 'function'
  )
}
