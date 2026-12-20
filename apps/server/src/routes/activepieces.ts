/**
 * Native self-hosted Activepieces connector-hub routes.
 *
 * - `GET /api/activepieces` — org Activepieces config + the caller's own
 *   connection status (strictly `session.user.id`; never returns tokens).
 * - `PUT /api/activepieces/config` — org owners/admins only; set `enabled`
 *   and optional self-hosted `baseUrl`.
 * - `PUT /api/activepieces/connection` — caller-owned; save MCP endpoint URL
 *   and optional write-only Bearer token (sealed under INSTANCE_SECRET_KEY).
 * - `DELETE /api/activepieces/connection` — caller-owned; disconnect and wipe
 *   the caller's sealed token.
 * - `POST /api/activepieces/connection/probe` — caller-owned; run JSON-RPC
 *   `tools/list` and persist the read/write-classified tool snapshot.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  ACTIVEPIECES_MAX_TOKEN_LENGTH,
  loadActivepiecesOrgConfig,
  loadUserActivepiecesConnectionRow,
  probeActivepiecesMcp,
  rowToUserConnection,
  validateActivepiecesUrl,
} from '../activepieces.js'
import {
  InstanceSecretKeyMissingError,
  SECRET_CIPHERTEXT_VERSION_AAD,
  decryptInstanceSecret,
  encryptInstanceSecret,
  resolveInstanceSecretKey,
  sealedSecretVersion,
} from '../settings.js'
import { enforceUserRateLimit } from '../rate-limit.js'
import { validateOutboundUrl, type OutboundAddressPolicy } from '../ssrf.js'

const TOKEN_QUERY_PARAMS = new Set([
  'token',
  'key',
  'secret',
  'apikey',
  'xapikey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'clientsecret',
  'sig',
  'signature',
  'auth',
  'authorization',
  'password',
  'passwd',
  'pwd',
  'credential',
  'bearer',
  'session',
  'jwt',
  'pat',
])

function activepiecesTokenAad(orgId: string, userId: string): string {
  return `activepieces:${orgId}:${userId}`
}

function normalizeQueryParamName(paramName: string): string {
  return paramName.toLowerCase().replace(/[_-]/g, '')
}

function assertNoTokenQueryParams(rawUrl: string, label = 'mcpUrl'): void {
  const parsed = new URL(rawUrl)
  for (const paramName of parsed.searchParams.keys()) {
    if (TOKEN_QUERY_PARAMS.has(normalizeQueryParamName(paramName))) {
      throw new BadRequestError(
        `${label} must not contain secret query parameter "${paramName}"; use the token field instead`,
      )
    }
  }
}

function normalizeUrlPathname(pathname: string): string {
  const stripped = pathname.replace(/\/+$/, '')
  return stripped.length === 0 ? '/' : stripped
}

/**
 * Enforce that a member-supplied `mcpUrl` stays strictly within the admin's
 * pinned `baseUrl` origin and (when `baseUrl` includes a non-root path)
 * segment-boundary path prefix (`/ap` allows `/ap` and `/ap/...`, never
 * `/ap-other` or percent-encoded dot-segment traversal).
 */
function assertMatchesActivepiecesBaseUrl(mcpUrl: string, baseUrl: string): void {
  const allowed = new URL(baseUrl)
  const supplied = new URL(mcpUrl)
  if (supplied.origin !== allowed.origin) {
    throw new BadRequestError(
      `mcpUrl must match the workspace Activepieces origin (${allowed.origin})`,
    )
  }
  const basePath = normalizeUrlPathname(allowed.pathname)
  if (basePath !== '/') {
    const suppliedPath = normalizeUrlPathname(supplied.pathname)
    for (const seg of suppliedPath.split('/')) {
      if (!seg) continue
      let decoded: string
      try {
        decoded = decodeURIComponent(seg)
      } catch {
        throw new BadRequestError(
          `mcpUrl path must stay within the workspace Activepieces base path (${basePath})`,
        )
      }
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
        throw new BadRequestError(
          `mcpUrl path must stay within the workspace Activepieces base path (${basePath})`,
        )
      }
    }
    if (suppliedPath !== basePath && !suppliedPath.startsWith(`${basePath}/`)) {
      throw new BadRequestError(
        `mcpUrl path must stay within the workspace Activepieces base path (${basePath})`,
      )
    }
  }
}

function sealScopedActivepiecesToken(secret: string, orgId: string, userId: string): string {
  if (secret.length > ACTIVEPIECES_MAX_TOKEN_LENGTH) {
    throw new BadRequestError(`token must be at most ${ACTIVEPIECES_MAX_TOKEN_LENGTH} characters`)
  }
  const key = resolveInstanceSecretKey(process.env)
  if (!key) {
    throw new InstanceSecretKeyMissingError(
      'INSTANCE_SECRET_KEY is required to store Activepieces bearer tokens',
    )
  }
  return encryptInstanceSecret(secret, key, activepiecesTokenAad(orgId, userId))
}

function openScopedActivepiecesToken(
  ciphertext: string | null,
  orgId: string,
  userId: string,
): string | null {
  if (!ciphertext) return null
  const key = resolveInstanceSecretKey(process.env)
  if (!key) {
    throw new InstanceSecretKeyMissingError(
      'INSTANCE_SECRET_KEY is required to decrypt the stored Activepieces bearer token',
    )
  }
  try {
    if (sealedSecretVersion(ciphertext) === SECRET_CIPHERTEXT_VERSION_AAD) {
      return decryptInstanceSecret(ciphertext, key, activepiecesTokenAad(orgId, userId))
    }
    // Legacy v1 (unbound) ciphertext fallback for pre-AAD rows.
    return decryptInstanceSecret(ciphertext, key)
  } catch {
    throw new ConflictError(
      'stored Activepieces bearer token could not be decrypted; please re-save your connection token',
    )
  }
}

export interface ActivepiecesRouteOptions {
  /** Injectable fetch for hermetic MCP probe tests. */
  fetchFn?: typeof fetch
}

function asRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestError('request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

export function registerActivepiecesRoutes(
  app: FastifyInstance,
  db: Db,
  options: ActivepiecesRouteOptions = {},
): void {
  app.get('/api/activepieces', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const [orgConfig, connRow] = await Promise.all([
        loadActivepiecesOrgConfig(db, session.org.id),
        loadUserActivepiecesConnectionRow(db, session.org.id, session.user.id),
      ])
      return reply.send({
        orgConfig,
        connection: rowToUserConnection(connRow),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/activepieces/config', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError('only workspace owners and admins can configure Activepieces')
      }
      const body = asRecord(request.body)
      if (typeof body.enabled !== 'boolean') {
        throw new BadRequestError('enabled must be a boolean')
      }
      let baseUrl: string | null = null
      if (body.baseUrl !== undefined && body.baseUrl !== null) {
        if (typeof body.baseUrl !== 'string') {
          throw new BadRequestError('baseUrl must be a string or null')
        }
        const trimmed = body.baseUrl.trim()
        if (trimmed.length > 0) {
          baseUrl = validateActivepiecesUrl(trimmed, 'baseUrl')
          assertNoTokenQueryParams(baseUrl, 'baseUrl')
          await validateOutboundUrl(baseUrl, {
            policy: 'device',
            resolveDns: true,
            failOnDnsError: false,
            label: 'baseUrl',
          })
        } else {
          baseUrl = null
        }
      }
      const now = nowIso()
      await db.run(
        `INSERT INTO activepieces_org_config (org_id, enabled, base_url, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE
           SET enabled = EXCLUDED.enabled,
               base_url = EXCLUDED.base_url,
               updated_by = EXCLUDED.updated_by,
               updated_at = EXCLUDED.updated_at`,
        [session.org.id, body.enabled ? 1 : 0, baseUrl, session.user.id, now],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.activepiecesConfigSet,
        targetType: 'org',
        targetId: session.org.id,
        metadata: { enabled: body.enabled, hasBaseUrl: baseUrl !== null },
        ip: clientIp(request),
      })
      return reply.send({
        enabled: body.enabled,
        baseUrl,
        updatedAt: now,
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/activepieces/connection', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const orgConfig = await loadActivepiecesOrgConfig(db, session.org.id)
      if (!orgConfig.enabled) {
        throw new ForbiddenError('Activepieces is disabled for this workspace')
      }
      const body = asRecord(request.body)
      const mcpUrl = validateActivepiecesUrl(body.mcpUrl, 'mcpUrl', { allowQuery: true })
      assertNoTokenQueryParams(mcpUrl)
      if (orgConfig.baseUrl) {
        assertMatchesActivepiecesBaseUrl(mcpUrl, orgConfig.baseUrl)
      }
      const policy: OutboundAddressPolicy = orgConfig.baseUrl !== null ? 'device' : 'public'
      await validateOutboundUrl(mcpUrl, {
        policy,
        resolveDns: true,
        failOnDnsError: false,
        label: 'mcpUrl',
      })
      const existing = await loadUserActivepiecesConnectionRow(db, session.org.id, session.user.id)
      const mcpUrlChanged = existing !== undefined && existing.mcp_url !== mcpUrl
      const hasExplicitToken = 'token' in body && body.token !== undefined

      let tokenCiphertext = mcpUrlChanged && !hasExplicitToken ? null : (existing?.token_ciphertext ?? null)
      if (hasExplicitToken) {
        if (body.token === null) {
          tokenCiphertext = null
        } else if (typeof body.token === 'string') {
          const trimmedToken = body.token.trim()
          tokenCiphertext =
            trimmedToken.length === 0
              ? null
              : sealScopedActivepiecesToken(trimmedToken, session.org.id, session.user.id)
        } else {
          throw new BadRequestError('token must be a string or null')
        }
      }

      const now = nowIso()
      await db.run(
        `INSERT INTO user_activepieces_connections
           (org_id, user_id, mcp_url, token_ciphertext, last_probed_at, last_probe_error, tools_json, created_at, updated_at)
         VALUES ($1, $2, $3, $4, NULL, NULL, '[]', $5, $5)
         ON CONFLICT (org_id, user_id) DO UPDATE
           SET mcp_url = EXCLUDED.mcp_url,
               token_ciphertext = EXCLUDED.token_ciphertext,
               last_probed_at = CASE WHEN user_activepieces_connections.mcp_url <> EXCLUDED.mcp_url THEN NULL ELSE user_activepieces_connections.last_probed_at END,
               last_probe_error = CASE WHEN user_activepieces_connections.mcp_url <> EXCLUDED.mcp_url THEN NULL ELSE user_activepieces_connections.last_probe_error END,
               tools_json = CASE WHEN user_activepieces_connections.mcp_url <> EXCLUDED.mcp_url THEN '[]' ELSE user_activepieces_connections.tools_json END,
               updated_at = EXCLUDED.updated_at`,
        [session.org.id, session.user.id, mcpUrl, tokenCiphertext, now],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.activepiecesConnectionSet,
        targetType: 'activepieces_connection',
        targetId: session.user.id,
        metadata: { hasToken: tokenCiphertext !== null },
        ip: clientIp(request),
      })
      const updated = await loadUserActivepiecesConnectionRow(db, session.org.id, session.user.id)
      return reply.send(rowToUserConnection(updated))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/activepieces/connection', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      await db.run(
        `DELETE FROM user_activepieces_connections
          WHERE org_id = $1 AND user_id = $2`,
        [session.org.id, session.user.id],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.activepiecesConnectionDelete,
        targetType: 'activepieces_connection',
        targetId: session.user.id,
        metadata: {},
        ip: clientIp(request),
      })
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(
    '/api/activepieces/connection/probe',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'activepieces.connection.probe', session.user.id)) {
          return reply
        }
        const orgConfig = await loadActivepiecesOrgConfig(db, session.org.id)
        if (!orgConfig.enabled) {
          throw new ForbiddenError('Activepieces is disabled for this workspace')
        }
        const row = await loadUserActivepiecesConnectionRow(db, session.org.id, session.user.id)
        if (!row) {
          throw new BadRequestError('no Activepieces MCP connection configured yet')
        }
        if (orgConfig.baseUrl) {
          assertMatchesActivepiecesBaseUrl(row.mcp_url, orgConfig.baseUrl)
        }
        const policy: OutboundAddressPolicy = orgConfig.baseUrl !== null ? 'device' : 'public'
        await validateOutboundUrl(row.mcp_url, {
          policy,
          resolveDns: true,
          failOnDnsError: false,
          label: 'mcpUrl',
        })
        const token = openScopedActivepiecesToken(
          row.token_ciphertext,
          session.org.id,
          session.user.id,
        )
        const result = await probeActivepiecesMcp(row.mcp_url, token, options.fetchFn, undefined, {
          policy,
        })
        await db.run(
          `UPDATE user_activepieces_connections
              SET last_probed_at = $1,
                  last_probe_error = $2,
                  tools_json = $3,
                  updated_at = $1
            WHERE org_id = $4 AND user_id = $5`,
          [
            result.probedAt,
            result.ok ? null : (result.error ?? 'probe failed'),
            result.ok ? JSON.stringify(result.tools) : row.tools_json,
            session.org.id,
            session.user.id,
          ],
        )
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.activepiecesConnectionProbe,
          targetType: 'activepieces_connection',
          targetId: session.user.id,
          metadata: {
            ok: result.ok,
            readCount: result.readCount,
            writeCount: result.writeCount,
          },
          ip: clientIp(request),
        })
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}
