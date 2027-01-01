/**
 * HTTP routes for GitHub OAuth 2.0 Device Flow (RFC 8628).
 *
 * - `POST /api/oauth-connectors/apps/:id/device/start` — starts device flow for a configured GitHub app.
 * - `POST /api/oauth-connectors/apps/:id/device/poll` — polls GitHub & seals per-user tokens on approval.
 * - `POST /api/oauth-connectors/github/device/quick-start` — 1-click GitHub device flow when
 *   `MOREHELM_GITHUB_DEVICE_CLIENT_ID` is set (or an enabled GitHub OAuth app already exists).
 */
import type { FastifyInstance } from 'fastify'
import { findOAuthConnectorPreset } from '@morehelm/shared'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { newId, nowIso, withTransaction, type Db } from '../db.js'
import { serializeOAuthAppStoredConfig, type OAuthConnectorAppRow } from '../oauth-connectors.js'
import {
  GITHUB_DEVICE_CLIENT_ID_ENV,
  pollGitHubDeviceFlow,
  startGitHubDeviceFlow,
} from '../oauth-device-flow.js'
import { enforceUserRateLimit } from '../rate-limit.js'
import { BadRequestError, HttpError, NotFoundError, requireSession, sendError } from '../tenancy.js'
import type { OAuthConnectorRouteOptions } from './oauth-connectors.js'

function findGitHubApp(db: Db, orgId: string): Promise<OAuthConnectorAppRow | undefined> {
  return db.get<OAuthConnectorAppRow>(
    `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
       FROM oauth_connector_apps
      WHERE org_id = $1 AND provider = 'github' AND enabled = 1
      ORDER BY created_at ASC
      LIMIT 1`,
    [orgId],
  )
}

/** Create the org's GitHub app from the hub's own client id, or return the one a concurrent caller just made. */
function createGitHubApp(
  db: Db,
  orgId: string,
  userId: string,
): Promise<OAuthConnectorAppRow | undefined> {
  const envClientId = process.env[GITHUB_DEVICE_CLIENT_ID_ENV]?.trim() ?? ''
  if (!envClientId) {
    throw new HttpError(
      503,
      `GitHub Device Flow is not configured yet. Add a GitHub OAuth App Client ID under Apps & tools, or set ${GITHUB_DEVICE_CLIENT_ID_ENV} on the hub.`,
    )
  }
  return withTransaction(db, async (tx) => {
    await tx.get('SELECT pg_advisory_xact_lock(hashtext($1))', [`github-quick-start:${orgId}`])
    const existing = await findGitHubApp(tx, orgId)
    if (existing) return existing

    const preset = findOAuthConnectorPreset('github')
    const id = newId()
    const now = nowIso()
    const existingSlug = await tx.get<{ id: string }>(
      `SELECT id FROM oauth_connector_apps WHERE org_id = $1 AND slug = 'github'`,
      [orgId],
    )
    await tx.run(
      `INSERT INTO oauth_connector_apps
         (id, org_id, slug, name, provider, authorization_url, token_url, client_id,
          client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'github', $5, $6, $7, NULL, $8, NULL, 1, $9, $10, $10)`,
      [
        id,
        orgId,
        existingSlug ? `github-${id.slice(0, 6).toLowerCase()}` : 'github',
        preset?.name ?? 'GitHub',
        preset?.authorizationUrl ?? 'https://github.com/login/oauth/authorize',
        preset?.tokenUrl ?? 'https://github.com/login/oauth/access_token',
        envClientId,
        serializeOAuthAppStoredConfig({
          scopes: preset?.recommendedScopes ? [...preset.recommendedScopes] : ['repo', 'read:user'],
        }),
        userId,
        now,
      ],
    )
    return findGitHubApp(tx, orgId)
  })
}

export function registerOAuthDeviceFlowRoutes(
  app: FastifyInstance,
  db: Db,
  options: OAuthConnectorRouteOptions = {},
): void {
  app.post<{ Params: { id: string } }>(
    '/api/oauth-connectors/apps/:id/device/start',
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
        const started = await startGitHubDeviceFlow({
          app: appRow,
          userId: session.user.id,
          ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
        })
        return reply.send({ appId: appRow.id, ...started })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/oauth-connectors/apps/:id/device/poll',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'oauth.connector.device_poll', session.user.id)) {
          return reply
        }
        const body =
          request.body && typeof request.body === 'object' && !Array.isArray(request.body)
            ? (request.body as Record<string, unknown>)
            : null
        const flowId = typeof body?.flowId === 'string' ? body.flowId.trim() : ''
        if (!flowId || flowId.length > 128) throw new BadRequestError('flowId is required')
        const result = await pollGitHubDeviceFlow(db, {
          orgId: session.org.id,
          userId: session.user.id,
          appId: request.params.id,
          flowId,
          ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
        })
        if (result.status === 'connected') {
          await writeAudit(db, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.oauthConnectorConnect,
            targetType: 'org',
            targetId: request.params.id,
            metadata: { provider: 'github', grantType: 'device_code' },
            ip: clientIp(request),
          })
          await options.acpSessionPool?.disposeForUser(session.org.id, session.user.id)
        }
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post('/api/oauth-connectors/github/device/quick-start', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceUserRateLimit(request, reply, 'oauth.connector.connect', session.user.id)) {
        return reply
      }
      const appRow =
        (await findGitHubApp(db, session.org.id)) ?? (await createGitHubApp(db, session.org.id, session.user.id))
      if (!appRow) throw new NotFoundError('GitHub OAuth connector app not found')
      const started = await startGitHubDeviceFlow({
        app: appRow,
        userId: session.user.id,
        ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      })
      return reply.send({ appId: appRow.id, ...started })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
