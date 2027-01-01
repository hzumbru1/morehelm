/**
 * Built-in org-managed, per-user OAuth 2.1 + PKCE connector routes (schema v50).
 *
 * - `GET    /api/oauth-connectors`                    org members see apps + their own connection status
 * - `POST   /api/oauth-connectors/apps`               org owners/admins register an OAuth app
 * - `POST   /api/oauth-connectors/register-mcp`       org owners/admins 1-click register a Remote MCP app via OAuth 2.1 DCR
 * - `PUT    /api/oauth-connectors/apps/:id`           org owners/admins update an OAuth app
 * - `DELETE /api/oauth-connectors/apps/:id`           org owners/admins delete an OAuth app
 * - `POST   /api/oauth-connectors/apps/:id/connect`   member starts PKCE S256 OAuth flow
 * - `GET    /api/oauth-connectors/callback`           session-bound callback exchanging code for sealed tokens
 * - `DELETE /api/oauth-connectors/apps/:id/connection`          member disconnects & wipes their own sealed tokens
 * - `DELETE /api/oauth-connectors/apps/:id/connections/:userId` org owners/admins disconnect a member's sealed tokens (disconnect-only)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { isNativeOAuthConnectorProvider, trimEndChars } from '@morehelm/shared'
import type { Db } from '../db.js'
import { newId, nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  UnauthorizedError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  DcrUnsupportedError,
  discoverAndRegisterMcpOAuth,
  inferMcpConnectorMetadata,
} from '../oauth-dcr.js'
import { SsrfResponseTooLargeError, type DnsLookupFn } from '../ssrf.js'
import {
  OAUTH_CONNECTOR_CALLBACK_PATH,
  beginOAuthConnectDb,
  computeOAuthAppIdentityHash,
  consumeOAuthStateDb,
  exchangeOAuthCode,
  parseOAuthAppStoredConfig,
  parseOAuthScopes,
  sealOAuthAppSecret,
  serializeOAuthAppStoredConfig,
  validateOAuthEndpointUrl,
  validateOAuthMcpUrl,
  type OAuthConnectorAppRow,
  type OAuthConnectorProvider,
  type OAuthTokenEndpointAuthMethod,
  type OAuthUserConnectionRow,
} from '../oauth-connectors.js'
import { enforceUserRateLimit } from '../rate-limit.js'
import {
  revokeConnectorGrantsForApp,
  revokeConnectorGrantsForUser,
} from '../connector-mcp-proxy.js'
import type { AcpSessionPool } from '../acp/session-pool.js'
import { resolveHubOrigin } from './chat.js'

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/
const ALLOWED_OAUTH_PROVIDERS: ReadonlySet<string> = new Set<OAuthConnectorProvider>([
  'microsoft',
  'google',
  'github',
  'slack',
  'notion',
  'linear',
  'generic',
])

function resolveDcrProvider(
  raw: unknown,
  fallback: OAuthConnectorProvider,
): OAuthConnectorProvider {
  if (typeof raw !== 'string') return fallback
  const normalized = raw.trim().toLowerCase()
  return ALLOWED_OAUTH_PROVIDERS.has(normalized)
    ? (normalized as OAuthConnectorProvider)
    : fallback
}

export interface OAuthConnectorRouteOptions {
  fetchFn?: typeof fetch
  hubOrigin?: string
  isRestoring?: () => boolean
  dcrLookup?: DnsLookupFn
  acpSessionPool?: Pick<AcpSessionPool, 'disposeForOrg' | 'disposeForUser'>
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function parseProvider(value: unknown): OAuthConnectorProvider {
  if (typeof value === 'string' && (value === 'generic' || isNativeOAuthConnectorProvider(value))) {
    return value
  }
  throw new BadRequestError(
    "provider must be one of 'microsoft', 'google', 'github', 'slack', 'notion', 'linear', or 'generic'",
  )
}

function parseOptionalTokenEndpointAuthMethod(
  value: unknown,
): OAuthTokenEndpointAuthMethod | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  if (value === 'none' || value === 'client_secret_post' || value === 'client_secret_basic') {
    return value
  }
  throw new BadRequestError(
    "tokenEndpointAuthMethod must be 'none', 'client_secret_post', or 'client_secret_basic'",
  )
}

function parseScopes(value: unknown): string[] {
  if (value === undefined) return []
  if (Array.isArray(value)) {
    return value
      .filter((v): v is string => typeof v === 'string')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  if (typeof value === 'string') {
    return value.split(/\s+/).map((s) => s.trim()).filter(Boolean)
  }
  throw new BadRequestError('scopes must be a string or array of strings')
}

function toAppView(
  app: OAuthConnectorAppRow,
  conn?: Pick<OAuthUserConnectionRow, 'expires_at' | 'scope' | 'account_label' | 'connected_at'> | null,
) {
  return {
    id: app.id,
    slug: app.slug,
    name: app.name,
    provider: app.provider,
    authorizationUrl: app.authorization_url,
    tokenUrl: app.token_url,
    clientId: app.client_id,
    hasClientSecret: Boolean(app.client_secret_ciphertext),
    scopes: parseOAuthScopes(app.scopes_json),
    mcpUrl: app.mcp_url,
    enabled: Number(app.enabled) !== 0,
    connection: conn
      ? {
          connected: true,
          expiresAt: conn.expires_at,
          scope: conn.scope,
          accountLabel: conn.account_label,
          connectedAt: conn.connected_at,
        }
      : { connected: false },
  }
}

export function registerOAuthConnectorRoutes(
  app: FastifyInstance,
  db: Db,
  options: OAuthConnectorRouteOptions = {},
): void {
  app.get('/api/oauth-connectors', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const isManager = session.role === 'owner' || session.role === 'admin'
      const apps = await db.all<OAuthConnectorAppRow>(
        isManager
          ? `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                    client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
               FROM oauth_connector_apps
              WHERE org_id = $1
              ORDER BY name ASC, id ASC`
          : `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                    client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
               FROM oauth_connector_apps
              WHERE org_id = $1 AND enabled = 1
              ORDER BY name ASC, id ASC`,
        [session.org.id],
      )
      const conns = await db.all<
        Pick<OAuthUserConnectionRow, 'app_id' | 'expires_at' | 'scope' | 'account_label' | 'connected_at'>
      >(
        `SELECT app_id, expires_at, scope, account_label, connected_at
           FROM oauth_user_connections
          WHERE org_id = $1 AND user_id = $2`,
        [session.org.id, session.user.id],
      )
      const connByApp = new Map(conns.map((c) => [c.app_id, c]))
      const origin = (options.hubOrigin ?? resolveHubOrigin()).replace(/\/+$/, '')
      return reply.send({
        callbackUrl: `${origin}${OAUTH_CONNECTOR_CALLBACK_PATH}`,
        apps: apps.map((row) => toAppView(row, connByApp.get(row.id) ?? null)),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/oauth-connectors/apps', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError('only workspace owners and admins can manage OAuth connector apps')
      }
      const body = asRecord(request.body)
      const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : ''
      if (!SLUG_RE.test(slug)) {
        throw new BadRequestError('slug must be lowercase alphanumeric with hyphens (1-63 chars)')
      }
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name) throw new BadRequestError('name is required')
      const provider = parseProvider(body.provider ?? 'generic')
      const authorizationUrl = validateOAuthEndpointUrl(
        typeof body.authorizationUrl === 'string' ? body.authorizationUrl : '',
        'authorizationUrl',
      )
      const tokenUrl = validateOAuthEndpointUrl(
        typeof body.tokenUrl === 'string' ? body.tokenUrl : '',
        'tokenUrl',
      )
      const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : ''
      if (!clientId) throw new BadRequestError('clientId is required')
      const scopes = parseScopes(body.scopes)
      const mcpUrl =
        typeof body.mcpUrl === 'string' && body.mcpUrl.trim().length > 0
          ? await validateOAuthMcpUrl(body.mcpUrl)
          : null
      const tokenEndpointAuthMethod =
        parseOptionalTokenEndpointAuthMethod(body.tokenEndpointAuthMethod) ?? null
      const scopesJson = serializeOAuthAppStoredConfig({
        scopes,
        tokenEndpointAuthMethod,
        mcpUrl,
      })
      const enabled = body.enabled === undefined ? true : Boolean(body.enabled)
      const id = `oapp_${newId()}`
      const secretCipher =
        typeof body.clientSecret === 'string' && body.clientSecret.trim().length > 0
          ? sealOAuthAppSecret(body.clientSecret.trim(), session.org.id, id)
          : null
      const now = nowIso()

      await db.run(
        `INSERT INTO oauth_connector_apps
           (id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)`,
        [
          id,
          session.org.id,
          slug,
          name,
          provider,
          authorizationUrl,
          tokenUrl,
          clientId,
          secretCipher,
          scopesJson,
          mcpUrl,
          enabled ? 1 : 0,
          session.user.id,
          now,
        ],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.oauthConnectorAppUpsert,
        targetType: 'org',
        targetId: id,
        metadata: { slug, provider, enabled, hasClientSecret: Boolean(secretCipher) },
        ip: clientIp(request),
      })
      await options.acpSessionPool?.disposeForOrg(session.org.id)
      const created = await db.get<OAuthConnectorAppRow>(
        `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
           FROM oauth_connector_apps
          WHERE id = $1 AND org_id = $2`,
        [id, session.org.id],
      )
      return reply.code(201).send({ app: created ? toAppView(created) : { id } })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/oauth-connectors/register-mcp', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError('only workspace owners and admins can register OAuth MCP connectors')
      }
      if (enforceUserRateLimit(request, reply, 'oauth.connector.dcr', session.user.id)) {
        return reply
      }
      if (options.isRestoring?.()) {
        throw new HttpError(503, 'backup restore is in progress; try again shortly')
      }

      const body = asRecord(request.body)
      const rawMcpUrl = typeof body.mcpUrl === 'string' ? body.mcpUrl.trim() : ''
      const explicitScopes = body.scopes !== undefined ? parseScopes(body.scopes) : undefined

      // Callback URI is always server-computed; client-supplied redirect_uri values are ignored.
      const origin = trimEndChars(options.hubOrigin ?? resolveHubOrigin(), '/')
      const redirectUri = `${origin}${OAUTH_CONNECTOR_CALLBACK_PATH}`

      const registered = await discoverAndRegisterMcpOAuth({
        mcpUrl: rawMcpUrl,
        redirectUri,
        ...(explicitScopes && explicitScopes.length > 0 ? { scopes: explicitScopes } : {}),
        ...(options.dcrLookup ? { lookup: options.dcrLookup } : {}),
        ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      })

      if (options.isRestoring?.()) {
        throw new HttpError(503, 'backup restore is in progress; try again shortly')
      }

      const inferred = inferMcpConnectorMetadata(registered.mcpUrl)
      const provider = resolveDcrProvider(body.provider, inferred.provider)
      const name =
        typeof body.name === 'string' && body.name.trim().length > 0
          ? body.name.trim().slice(0, 120)
          : inferred.name
      const explicitSlug =
        typeof body.slug === 'string' && body.slug.trim().length > 0
          ? body.slug.trim().toLowerCase()
          : null
      const requestedSlug = explicitSlug ?? inferred.slug
      if (!SLUG_RE.test(requestedSlug)) {
        throw new BadRequestError('slug must be lowercase alphanumeric with hyphens (1-63 chars)')
      }

      const nextScopesJson = serializeOAuthAppStoredConfig({
        scopes: registered.scopes,
        resourceUrl: registered.resourceUrl,
        tokenEndpointAuthMethod: registered.tokenEndpointAuthMethod ?? null,
        mcpUrl: registered.mcpUrl,
      })
      const now = nowIso()

      const upsertResult = await withTransaction(db, async (tx) => {
        const existingByMcp = await tx.get<OAuthConnectorAppRow>(
          `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                  client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
             FROM oauth_connector_apps
            WHERE org_id = $1 AND mcp_url = $2
            LIMIT 1
              FOR UPDATE`,
          [session.org.id, registered.mcpUrl],
        )
        const existingBySlug =
          !existingByMcp && explicitSlug
            ? await tx.get<OAuthConnectorAppRow>(
                `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                        client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
                   FROM oauth_connector_apps
                  WHERE org_id = $1 AND slug = $2
                  LIMIT 1
                    FOR UPDATE`,
                [session.org.id, explicitSlug],
              )
            : undefined
        const existing = existingByMcp ?? existingBySlug

        if (existing) {
          const identityChanged =
            provider !== existing.provider ||
            registered.authorizeUrl !== existing.authorization_url ||
            registered.tokenUrl !== existing.token_url ||
            registered.clientId !== existing.client_id ||
            registered.mcpUrl !== (existing.mcp_url ?? null) ||
            nextScopesJson !== existing.scopes_json
          const secretCipher = registered.clientSecret
            ? sealOAuthAppSecret(registered.clientSecret, session.org.id, existing.id)
            : null
          await tx.run(
            `UPDATE oauth_connector_apps
                SET name = $1, provider = $2, authorization_url = $3, token_url = $4,
                    client_id = $5, client_secret_ciphertext = $6, scopes_json = $7,
                    mcp_url = $8, enabled = 1, updated_at = $9
              WHERE id = $10 AND org_id = $11`,
            [
              name,
              provider,
              registered.authorizeUrl,
              registered.tokenUrl,
              registered.clientId,
              secretCipher,
              nextScopesJson,
              registered.mcpUrl,
              now,
              existing.id,
              session.org.id,
            ],
          )
          let connectionsInvalidated = 0
          if (identityChanged) {
            await tx.run(
              `DELETE FROM oauth_pending_states WHERE org_id = $1 AND app_id = $2`,
              [session.org.id, existing.id],
            )
            connectionsInvalidated = await tx.run(
              `DELETE FROM oauth_user_connections WHERE org_id = $1 AND app_id = $2`,
              [session.org.id, existing.id],
            )
          }
          return {
            id: existing.id,
            slug: existing.slug,
            created: false,
            identityChanged,
            connectionsInvalidated,
            hasClientSecret: Boolean(secretCipher),
          }
        }

        let finalSlug = requestedSlug
        if (!explicitSlug) {
          const slugConflict = await tx.get<{ id: string }>(
            `SELECT id FROM oauth_connector_apps WHERE org_id = $1 AND slug = $2 LIMIT 1`,
            [session.org.id, finalSlug],
          )
          if (slugConflict) {
            const suffix = newId().slice(0, 6).toLowerCase()
            finalSlug = `${requestedSlug.slice(0, 56)}-${suffix}`
          }
        }

        const id = `oapp_${newId()}`
        const secretCipher = registered.clientSecret
          ? sealOAuthAppSecret(registered.clientSecret, session.org.id, id)
          : null
        await tx.run(
          `INSERT INTO oauth_connector_apps
             (id, org_id, slug, name, provider, authorization_url, token_url, client_id,
              client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, $12, $13, $13)`,
          [
            id,
            session.org.id,
            finalSlug,
            name,
            provider,
            registered.authorizeUrl,
            registered.tokenUrl,
            registered.clientId,
            secretCipher,
            nextScopesJson,
            registered.mcpUrl,
            session.user.id,
            now,
          ],
        )
        return {
          id,
          slug: finalSlug,
          created: true,
          identityChanged: false,
          connectionsInvalidated: 0,
          hasClientSecret: Boolean(secretCipher),
        }
      })

      if (upsertResult.identityChanged) {
        revokeConnectorGrantsForApp(session.org.id, upsertResult.id)
      }
      await options.acpSessionPool?.disposeForOrg(session.org.id)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.oauthConnectorDcrRegister,
        targetType: 'org',
        targetId: upsertResult.id,
        metadata: {
          slug: upsertResult.slug,
          provider,
          mcpUrl: registered.mcpUrl,
          created: upsertResult.created,
          hasClientSecret: upsertResult.hasClientSecret,
          connectionsInvalidated: upsertResult.connectionsInvalidated,
        },
        ip: clientIp(request),
      })

      const saved = await db.get<OAuthConnectorAppRow>(
        `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
           FROM oauth_connector_apps
          WHERE id = $1 AND org_id = $2`,
        [upsertResult.id, session.org.id],
      )
      const conn = saved
        ? await db.get<
            Pick<OAuthUserConnectionRow, 'expires_at' | 'scope' | 'account_label' | 'connected_at'>
          >(
            `SELECT expires_at, scope, account_label, connected_at
               FROM oauth_user_connections
              WHERE org_id = $1 AND app_id = $2 AND user_id = $3`,
            [session.org.id, saved.id, session.user.id],
          )
        : null
      const view = saved ? toAppView(saved, conn ?? null) : { id: upsertResult.id }
      return reply.code(upsertResult.created ? 201 : 200).send({
        app: view,
        connector: view,
        connectPath: `/api/oauth-connectors/apps/${upsertResult.id}/connect`,
        created: upsertResult.created,
      })
    } catch (err) {
      if (err instanceof DcrUnsupportedError) {
        return reply.code(err.statusCode).send({ error: err.message, code: err.code })
      }
      if (err instanceof SsrfResponseTooLargeError) {
        return sendError(
          reply,
          new HttpError(502, 'OAuth metadata or registration response exceeded the 64 KiB safety limit'),
        )
      }
      return sendError(reply, err)
    }
  })

  app.put<{ Params: { id: string } }>(
    '/api/oauth-connectors/apps/:id',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (session.role !== 'owner' && session.role !== 'admin') {
          throw new ForbiddenError('only workspace owners and admins can manage OAuth connector apps')
        }
        const existing = await db.get<OAuthConnectorAppRow>(
          `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                  client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
             FROM oauth_connector_apps
            WHERE id = $1 AND org_id = $2`,
          [request.params.id, session.org.id],
        )
        if (!existing) throw new NotFoundError('OAuth connector app not found')

        const body = asRecord(request.body)
        const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name
        const provider = body.provider !== undefined ? parseProvider(body.provider) : existing.provider
        const authorizationUrl =
          body.authorizationUrl !== undefined
            ? validateOAuthEndpointUrl(String(body.authorizationUrl), 'authorizationUrl')
            : existing.authorization_url
        const tokenUrl =
          body.tokenUrl !== undefined
            ? validateOAuthEndpointUrl(String(body.tokenUrl), 'tokenUrl')
            : existing.token_url
        const clientId =
          typeof body.clientId === 'string' && body.clientId.trim()
            ? body.clientId.trim()
            : existing.client_id
        const existingStoredConfig = parseOAuthAppStoredConfig(existing.scopes_json)
        const scopes =
          body.scopes !== undefined ? parseScopes(body.scopes) : existingStoredConfig.scopes
        const mcpUrl =
          body.mcpUrl === undefined
            ? existing.mcp_url
            : body.mcpUrl === null || body.mcpUrl === ''
              ? null
              : await validateOAuthMcpUrl(String(body.mcpUrl))
        // Preserve validated RFC 9728 PRM resourceUrl across non-URL edits (e.g. rename/toggle),
        // and clear it if mcpUrl changes so tokens never pin to a stale resource identifier.
        const resourceUrl =
          (mcpUrl ?? null) !== (existing.mcp_url ?? null) ? null : existingStoredConfig.resourceUrl
        const parsedAuthMethod = parseOptionalTokenEndpointAuthMethod(body.tokenEndpointAuthMethod)
        const tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod | null =
          parsedAuthMethod !== undefined
            ? parsedAuthMethod
            : existingStoredConfig.tokenEndpointAuthMethod
        const enabled = body.enabled === undefined ? existing.enabled === 1 : Boolean(body.enabled)
        const nextScopesJson = serializeOAuthAppStoredConfig({
          scopes,
          resourceUrl,
          tokenEndpointAuthMethod,
          mcpUrl,
        })

        // Any change to provider, identity endpoints, client_id, mcp_url, or scopes invalidates
        // every existing user connection so an admin edit cannot harvest tokens (#107).
        const identityChanged =
          provider !== existing.provider ||
          authorizationUrl !== existing.authorization_url ||
          tokenUrl !== existing.token_url ||
          clientId !== existing.client_id ||
          (mcpUrl ?? null) !== (existing.mcp_url ?? null) ||
          nextScopesJson !== existing.scopes_json
        const hasExplicitSecret = 'clientSecret' in body && body.clientSecret !== undefined
        let secretCipher =
          identityChanged && !hasExplicitSecret ? null : existing.client_secret_ciphertext
        if (hasExplicitSecret) {
          if (body.clientSecret === null) {
            secretCipher = null
          } else if (typeof body.clientSecret === 'string') {
            const trimmedSecret = body.clientSecret.trim()
            secretCipher =
              trimmedSecret.length === 0
                ? null
                : sealOAuthAppSecret(trimmedSecret, session.org.id, existing.id)
          } else {
            throw new BadRequestError('clientSecret must be a string or null')
          }
        }
        const now = nowIso()
        const connectionsInvalidated = await withTransaction(db, async (tx) => {
          const locked = await tx.get<OAuthConnectorAppRow>(
            `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                    client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
               FROM oauth_connector_apps
              WHERE id = $1 AND org_id = $2
                FOR UPDATE`,
            [existing.id, session.org.id],
          )
          if (!locked) throw new NotFoundError('OAuth connector app not found')
          const effectiveIdentityChanged =
            identityChanged ||
            computeOAuthAppIdentityHash(locked) !== computeOAuthAppIdentityHash(existing)
          await tx.run(
            `UPDATE oauth_connector_apps
                SET name = $1, provider = $2, authorization_url = $3, token_url = $4,
                    client_id = $5, client_secret_ciphertext = $6, scopes_json = $7,
                    mcp_url = $8, enabled = $9, updated_at = $10
              WHERE id = $11 AND org_id = $12`,
            [
              name,
              provider,
              authorizationUrl,
              tokenUrl,
              clientId,
              secretCipher,
              nextScopesJson,
              mcpUrl,
              enabled ? 1 : 0,
              now,
              existing.id,
              session.org.id,
            ],
          )
          if (effectiveIdentityChanged || !enabled) {
            await tx.run(
              `DELETE FROM oauth_pending_states WHERE org_id = $1 AND app_id = $2`,
              [session.org.id, existing.id],
            )
          }
          if (effectiveIdentityChanged) {
            return tx.run(
              `DELETE FROM oauth_user_connections WHERE org_id = $1 AND app_id = $2`,
              [session.org.id, existing.id],
            )
          }
          return 0
        })
        if (identityChanged || !enabled) {
          revokeConnectorGrantsForApp(session.org.id, existing.id)
        }
        await options.acpSessionPool?.disposeForOrg(session.org.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.oauthConnectorAppUpsert,
          targetType: 'org',
          targetId: existing.id,
          metadata: {
            slug: existing.slug,
            provider,
            enabled,
            hasClientSecret: Boolean(secretCipher),
            identityChanged,
            connectionsInvalidated,
          },
          ip: clientIp(request),
        })
        const updated = await db.get<OAuthConnectorAppRow>(
          `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                  client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
             FROM oauth_connector_apps
            WHERE id = $1 AND org_id = $2`,
          [existing.id, session.org.id],
        )
        return reply.send({ app: updated ? toAppView(updated) : { id: existing.id } })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete<{ Params: { id: string } }>(
    '/api/oauth-connectors/apps/:id',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (session.role !== 'owner' && session.role !== 'admin') {
          throw new ForbiddenError('only workspace owners and admins can manage OAuth connector apps')
        }
        const deleted = await db.run(
          `DELETE FROM oauth_connector_apps WHERE id = $1 AND org_id = $2`,
          [request.params.id, session.org.id],
        )
        if (deleted === 0) throw new NotFoundError('OAuth connector app not found')
        revokeConnectorGrantsForApp(session.org.id, request.params.id)
        await options.acpSessionPool?.disposeForOrg(session.org.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.oauthConnectorAppDelete,
          targetType: 'org',
          targetId: request.params.id,
          ip: clientIp(request),
        })
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/oauth-connectors/apps/:id/connect',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'oauth.connector.connect', session.user.id)) {
          return reply
        }
        const appRow = await db.get<OAuthConnectorAppRow>(
          `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                  client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
             FROM oauth_connector_apps
            WHERE id = $1 AND org_id = $2 AND enabled = 1`,
          [request.params.id, session.org.id],
        )
        if (!appRow) throw new NotFoundError('OAuth connector app not found or disabled')
        const origin = (options.hubOrigin ?? resolveHubOrigin()).replace(/\/+$/, '')
        const redirectUri = `${origin}${OAUTH_CONNECTOR_CALLBACK_PATH}`
        const { authorizeUrl } = await beginOAuthConnectDb(db, {
          app: appRow,
          userId: session.user.id,
          redirectUri,
        })
        return reply.send({ authorizeUrl, redirectUri })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

const OAUTH_CALLBACK_UNAUTHORIZED_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Sign in required — MoreHelm</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #161616; color: #f4f4f4; margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
  main { max-width: 460px; background: #202020; border: 1px solid #393939; padding: 24px; }
  h1 { margin: 0 0 10px; font-size: 18px; }
  p { margin: 0 0 14px; color: #c6c6c6; line-height: 1.5; font-size: 14px; }
  a { display: inline-block; background: #42be65; color: #0c0c0c; text-decoration: none; font-weight: 600; padding: 10px 14px; font-size: 14px; }
</style>
</head>
<body>
<main>
  <h1>Sign in on this address first</h1>
  <p>MoreHelm received your app authorization callback on this public URL, but this browser is not signed in here yet (for example, if you started connecting from another address or your session expired).</p>
  <p>Open MoreHelm on this address, sign in, and click <strong>Connect</strong> again.</p>
  <a href="/">Open MoreHelm &amp; sign in</a>
</main>
</body>
</html>`

  app.get(OAUTH_CONNECTOR_CALLBACK_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const query = (request.query ?? {}) as Record<string, unknown>
      const state = typeof query.state === 'string' ? query.state : ''
      const code = typeof query.code === 'string' ? query.code : ''
      if (!state) throw new BadRequestError('missing OAuth state')
      if (typeof query.error === 'string' && query.error) {
        // Consume state even on error callback and never reflect raw provider text (#114).
        await consumeOAuthStateDb(db, state, session.org.id, session.user.id).catch(() => {})
        const safeErr = /^[A-Za-z0-9_-]{1,64}$/.test(query.error) ? query.error : 'authorization_failed'
        throw new BadRequestError(`OAuth authorization denied: ${safeErr}`)
      }
      if (!code) throw new BadRequestError('missing OAuth authorization code')

      const pending = await consumeOAuthStateDb(db, state, session.org.id, session.user.id)
      const appRow = await db.get<OAuthConnectorAppRow>(
        `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
                client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
           FROM oauth_connector_apps
          WHERE id = $1 AND org_id = $2 AND enabled = 1`,
        [pending.appId, session.org.id],
      )
      if (!appRow) throw new NotFoundError('OAuth connector app not found or disabled')
      if (computeOAuthAppIdentityHash(appRow) !== pending.appIdentityHash) {
        throw new ConflictError(
          'OAuth connector app changed while authorization was in progress; please reconnect',
        )
      }

      const result = await exchangeOAuthCode(db, {
        app: appRow,
        userId: session.user.id,
        code,
        codeVerifier: pending.codeVerifier,
        redirectUri: pending.redirectUri,
        expectedAppIdentityHash: pending.appIdentityHash,
        ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      })
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.oauthConnectorConnect,
        targetType: 'org',
        targetId: appRow.id,
        metadata: { slug: appRow.slug, provider: appRow.provider },
        ip: clientIp(request),
      })
      await options.acpSessionPool?.disposeForUser(session.org.id, session.user.id)
      const accept = String(request.headers.accept ?? '')
      if (accept.includes('application/json')) {
        return reply.send({ ok: true, appId: appRow.id, expiresAt: result.expiresAt })
      }
      return reply.redirect('/?oauth_connected=' + encodeURIComponent(appRow.slug))
    } catch (err) {
      const accept = String(request.headers.accept ?? '')
      if (err instanceof UnauthorizedError && !accept.includes('application/json')) {
        return reply
          .code(401)
          .header('cache-control', 'no-store')
          .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
          .header('content-type', 'text/html; charset=utf-8')
          .send(OAUTH_CALLBACK_UNAUTHORIZED_HTML)
      }
      return sendError(reply, err)
    }
  })

  app.delete<{ Params: { id: string } }>(
    '/api/oauth-connectors/apps/:id/connection',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        await db.run(
          `DELETE FROM oauth_user_connections
            WHERE org_id = $1 AND app_id = $2 AND user_id = $3`,
          [session.org.id, request.params.id, session.user.id],
        )
        revokeConnectorGrantsForUser(session.org.id, session.user.id)
        await options.acpSessionPool?.disposeForUser(session.org.id, session.user.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.oauthConnectorDisconnect,
          targetType: 'org',
          targetId: request.params.id,
          ip: clientIp(request),
        })
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/oauth-connectors/apps/:id/connections/:userId',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (session.role !== 'owner' && session.role !== 'admin') {
          throw new ForbiddenError(
            'only workspace owners and admins can disconnect member OAuth connections',
          )
        }
        const appId = request.params.id.trim()
        const targetUserId = request.params.userId.trim()
        if (!appId || !targetUserId) {
          throw new BadRequestError('app id and userId are required')
        }
        const existingApp = await db.get<{ id: string }>(
          `SELECT id FROM oauth_connector_apps WHERE id = $1 AND org_id = $2`,
          [appId, session.org.id],
        )
        if (!existingApp) throw new NotFoundError('OAuth connector app not found')
        // Disconnect-only: never reads tokens; deletes only the target member's row in this org.
        const deleted = await db.run(
          `DELETE FROM oauth_user_connections
            WHERE org_id = $1 AND app_id = $2 AND user_id = $3`,
          [session.org.id, appId, targetUserId],
        )
        revokeConnectorGrantsForUser(session.org.id, targetUserId)
        await options.acpSessionPool?.disposeForUser(session.org.id, targetUserId)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.oauthConnectorDisconnect,
          targetType: 'org',
          targetId: appId,
          metadata: { targetUserId, disconnected: deleted > 0 },
          ip: clientIp(request),
        })
        return reply.send({ ok: true, disconnected: deleted > 0 })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}
