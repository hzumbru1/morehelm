/**
 * Licensing, Terms of Use & Legal Acceptance routes (schema v36):
 *
 *   GET  /api/legal/documents         (public: Apache-2.0 LICENSE, TERMS.md, DISCLAIMER.md)
 *   GET  /api/account/legal-acceptance (authenticated: current user's acceptance status)
 *   POST /api/account/legal-acceptance (authenticated: record acceptance + audit event)
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { LegalAcceptanceStatus, LegalDocuments } from '@morehelm/shared'
import type { Db } from '../db.js'
import { nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { BadRequestError, getSessionFromRequest, requireSession, sendError } from '../tenancy.js'
import { CURRENT_TERMS_VERSION, hasAcceptedCurrentTerms } from '../legal-acceptance.js'

// The version and the acceptance check live in src/legal-acceptance.ts
// now (#66), because the run starter and the machine endpoints ask the
// same question this hook does. Re-exported so callers keep one import
// path for everything legal.
export { CURRENT_TERMS_VERSION, hasAcceptedCurrentTerms }
export const LICENSE_NAME = 'Apache-2.0'

const SUMMARY =
  'MoreHelm is self-hosted software licensed under Apache-2.0 and provided strictly "AS IS", ' +
  'without warranty or author liability. Deploying organizations and users assume sole ' +
  'responsibility for infrastructure security, credentials, AI agent actions, MCP tools, and compliance.'

const FALLBACK_LICENSE = `Apache License, Version 2.0 (January 2004)
http://www.apache.org/licenses/

7. Disclaimer of Warranty. Licensor provides the Work on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND.
8. Limitation of Liability. In no event and under no legal theory shall any Contributor be liable for any direct, indirect, special, incidental, or consequential damages arising out of the use or inability to use the Work.`

const FALLBACK_TERMS = `# MoreHelm — Self-Hosted Software Terms of Use & Operator Responsibility Agreement

Version: ${CURRENT_TERMS_VERSION}

THE SOFTWARE IS PROVIDED "AS IS" WITHOUT WARRANTY OF ANY KIND. TO THE MAXIMUM EXTENT PERMITTED BY LAW, THE AUTHORS ACCEPT NO LIABILITY FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, OR CONSEQUENTIAL DAMAGES. DEPLOYING ORGANIZATIONS AGREE TO INDEMNIFY AND HOLD HARMLESS THE AUTHORS AND ASSUME SOLE RESPONSIBILITY FOR SECURITY, COMPLIANCE, AND AI AGENT ACTIONS.`

const FALLBACK_DISCLAIMER = `# MoreHelm — Software & Autonomous AI Agent Risk Disclaimer

Version: ${CURRENT_TERMS_VERSION}

MoreHelm connects AI models to real machines, terminals, filesystems, desktop GUIs, and MCP servers. It is provided "AS IS" with zero author liability. Always review AI actions and isolate sensitive environments.`

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url))

function readLegalFile(filename: string, fallback: string): string {
  try {
    const content = readFileSync(`${REPO_ROOT}/${filename}`, 'utf8').trim()
    return content.length > 0 ? content : fallback
  } catch {
    return fallback
  }
}

let cachedDocs: LegalDocuments | null = null

export function loadLegalDocuments(): LegalDocuments {
  if (cachedDocs) return cachedDocs
  cachedDocs = {
    licenseName: LICENSE_NAME,
    termsVersion: CURRENT_TERMS_VERSION,
    summary: SUMMARY,
    licenseText: readLegalFile('LICENSE', FALLBACK_LICENSE),
    termsMarkdown: readLegalFile('TERMS.md', FALLBACK_TERMS),
    disclaimerMarkdown: readLegalFile('DISCLAIMER.md', FALLBACK_DISCLAIMER),
  }
  return cachedDocs
}

interface AcceptanceRow {
  terms_version: string
  accepted_at: string
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Paths allowed for an authenticated session before legal terms acceptance (#5). */
export const LEGAL_GATE_ALLOWLIST = new Set([
  '/api/health',
  '/api/ready',
  '/api/auth/status',
  '/api/auth/csrf',
  '/api/auth/register',
  '/api/auth/login',
  '/api/auth/invites/accept',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/oidc/status',
  '/api/auth/oidc/start',
  '/api/auth/oidc/callback',
  '/api/auth/oidc/totp',
  '/api/auth/desktop/exchange',
  '/api/auth/recovery/inspect',
  '/api/auth/recovery/totp-setup',
  '/api/auth/recovery/complete',
  '/api/legal/documents',
  '/api/account/legal-acceptance',
  '/api/pair/claim',
  '/api/computer-use/mcp',
  '/api/nodes/tunnel',
])

/**
 * Enforce the terms-of-use acceptance gate server-side (#5) on all `/api/*`
 * requests carrying a valid `wb_session` cookie (including WebSocket upgrades).
 * Unauthenticated requests and non-session machine endpoints pass through
 * here so their own auth handlers respond normally — but passing this hook
 * no longer means passing the gate (#66). The chat run starter refuses a
 * non-accepting actor, which covers scheduled tasks, queued prompts, and
 * research, since all three start runs through it. Computer-use tool calls
 * and pairing-code claims check the grant's or code's owner themselves.
 *
 * SCIM is the one machine surface that stays exempt on purpose. A SCIM
 * token is the org's identity provider, not a person's agent, and the
 * calls that matter most are deprovisioning people who have left. Stopping
 * those because the admin who minted the token hasn't accepted new terms
 * would keep departed employees' accounts alive — a worse outcome than
 * the one the gate exists to prevent.
 */
export function registerLegalAcceptanceGate(app: FastifyInstance, db: Db): void {
  app.addHook('preValidation', async (request: FastifyRequest, reply: FastifyReply) => {
    // Judge the route Fastify matched, never the raw request target.
    // The router percent-decodes before it matches, so a hook reading
    // `request.raw.url` saw `/%61pi/members`, decided it wasn't an API
    // path, and waved through a request the router then served as
    // `/api/members` — the whole API, ephemeral runs included, for the
    // price of encoding one letter. `routeOptions.url` is the pattern
    // that matched (`/api/members/:userId`), which is also why the
    // allowlist above can stay a list of exact static routes: no
    // parameter value can ever look like one of them. The decoded raw
    // path is only a fallback for a request with no matched route, and
    // a malformed escape there reads as written rather than throwing.
    const rawPath = (request.raw.url ?? '').split('?')[0] ?? ''
    let decodedPath = rawPath
    try {
      decodedPath = decodeURIComponent(rawPath)
    } catch {
      /* a malformed escape is compared as written */
    }
    const pathname = request.routeOptions?.url ?? decodedPath
    if (!pathname.startsWith('/api/')) return
    if (LEGAL_GATE_ALLOWLIST.has(pathname)) return
    if (pathname === '/api/scim/v2' || pathname.startsWith('/api/scim/v2/')) return

    const session = await getSessionFromRequest(db, request)
    if (!session) return

    if (await hasAcceptedCurrentTerms(db, session.user.id)) return

    return reply.code(403).send({
      error: 'terms acceptance required',
      termsRequired: true,
      termsVersion: CURRENT_TERMS_VERSION,
    })
  })
}

export function registerLegalRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/legal/documents', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send(loadLegalDocuments())
  })

  app.get('/api/account/legal-acceptance', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await db.get<AcceptanceRow>(
        `SELECT terms_version, accepted_at
           FROM legal_acceptances
          WHERE user_id = $1 AND terms_version = $2`,
        [session.user.id, CURRENT_TERMS_VERSION],
      )
      const status: LegalAcceptanceStatus = {
        termsVersion: CURRENT_TERMS_VERSION,
        accepted: row !== undefined,
        acceptedAt: row?.accepted_at ?? null,
      }
      return reply.send(status)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/account/legal-acceptance', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      const termsVersion = typeof body.termsVersion === 'string' ? body.termsVersion.trim() : ''
      const accepted = body.accepted === true

      if (!accepted) {
        throw new BadRequestError('accepted must be true to record terms acceptance')
      }
      if (termsVersion !== CURRENT_TERMS_VERSION) {
        throw new BadRequestError(`termsVersion must match current version ${CURRENT_TERMS_VERSION}`)
      }

      const existing = await db.get<AcceptanceRow>(
        `SELECT terms_version, accepted_at
           FROM legal_acceptances
          WHERE user_id = $1 AND terms_version = $2`,
        [session.user.id, termsVersion],
      )

      let acceptedAt = existing?.accepted_at ?? null
      if (!existing) {
        acceptedAt = nowIso()
        const ip = clientIp(request)
        await db.run(
          `INSERT INTO legal_acceptances (user_id, org_id, terms_version, accepted_at, accepted_ip)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (user_id, terms_version) DO NOTHING`,
          [session.user.id, session.org.id, termsVersion, acceptedAt, ip],
        )
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.legalTermsAccept,
          targetType: 'user',
          targetId: session.user.id,
          metadata: { termsVersion, licenseName: LICENSE_NAME },
          ip,
        })
      }

      const status: LegalAcceptanceStatus = {
        termsVersion,
        accepted: true,
        acceptedAt,
      }
      return reply.send(status)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
