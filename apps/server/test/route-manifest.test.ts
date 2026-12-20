/**
 * The route manifest against the app Fastify actually builds, the handlers
 * in the source, and the legal gate — plus mutations for each rule.
 *
 * Static web serving is out of scope on purpose. The test deletes WEB_DIST
 * and the app refuses its default dist under Vitest, so the bundle and the
 * SPA fallback never register here. They're public files with no account
 * data, and a manifest whose shape depended on whether someone had run a
 * web build would be worse than one that names the gap.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp, type RegisteredRoute } from '../src/app.js'
import { createDb, type Db } from '../src/db.js'
import { LEGAL_GATE_ALLOWLIST } from '../src/routes/legal.js'
import { ROUTE_MANIFEST } from './registers/route-manifest.js'
import {
  checkRouteManifest,
  extractStaticRoutes,
  realRoutes,
  type DiscoveredRoute,
  type RouteDeclaration,
} from './registers/routes.js'
import { loadServerSources, sourceSetFromTexts } from './registers/source.js'

let db: Db
let discovered: DiscoveredRoute[]
const staticRoutes = extractStaticRoutes(loadServerSources())
const inputs = () => ({
  manifest: ROUTE_MANIFEST,
  discovered,
  staticRoutes,
  legalAllowlist: LEGAL_GATE_ALLOWLIST,
})

function checkSyntheticRoute(source: string, declaration: RouteDeclaration): string[] {
  const routes = extractStaticRoutes(sourceSetFromTexts({ 'routes/synthetic.ts': source }))
  const synthDiscovered: DiscoveredRoute[] = routes.map((r) => ({
    method: r.method,
    url: r.url,
    websocket: r.websocket,
  }))
  return checkRouteManifest({
    manifest: [declaration],
    discovered: synthDiscovered,
    staticRoutes: routes,
    legalAllowlist: new Set(),
  })
}

beforeAll(async () => {
  delete process.env.WEB_DIST
  db = await createDb(':memory:')
  const registered: RegisteredRoute[] = []
  const app = buildApp(db, { onRoute: (route) => registered.push(route), updatesDir: null })
  await app.ready()
  discovered = registered.flatMap((route) =>
    (Array.isArray(route.method) ? route.method : [route.method]).map((method) => ({
      method,
      url: route.url,
      websocket: route.websocket,
    })),
  )
  await app.close()
})

afterAll(async () => {
  await db.close()
})

describe('route manifest', () => {
  it('declares every real route, with Fastify HEAD twins set aside', () => {
    const real = realRoutes(discovered)
    expect(real.length).toBeGreaterThan(0)
    expect(checkRouteManifest(inputs())).toEqual([])
    expect(ROUTE_MANIFEST).toHaveLength(real.length)
    expect(ROUTE_MANIFEST.filter((r) => r.socket)).toHaveLength(real.filter((r) => r.websocket).length)
  })

  it('fails on an undeclared route and on a stale declaration', () => {
    const undeclared = ROUTE_MANIFEST.filter((r) => r.url !== '/api/devices')
    const undeclaredOut = checkRouteManifest({ ...inputs(), manifest: undeclared }).join('\n')
    expect(undeclaredOut).toMatch(/\[undeclared-route\].*GET \/api\/devices \(routes\/devices\.ts:\d+\)/)
    expect(undeclaredOut).toMatch(/apps\/server\/test\/registers\/route-manifest\.ts/)
    const first = ROUTE_MANIFEST[0]
    if (!first) throw new Error('manifest is empty')
    const stale = [...ROUTE_MANIFEST, { ...first, url: '/api/gone', object: 'A route that no longer exists anywhere.' }]
    expect(checkRouteManifest({ ...inputs(), manifest: stale }).join('\n')).toMatch(/\[stale-route\].*\/api\/gone/)
    expect(checkRouteManifest({ ...inputs(), manifest: [...ROUTE_MANIFEST, first] }).join('\n')).toMatch(/\[duplicate-route\].*declared twice/)
  })

  it('fails when a session route is flipped to public', () => {
    const flipped = ROUTE_MANIFEST.map((r) =>
      r.method === 'GET' && r.url === '/api/devices' ? { ...r, principal: 'public' as const } : r,
    )
    expect(checkRouteManifest({ ...inputs(), manifest: flipped }).join('\n')).toMatch(
      /\[undeclared-session-principal\].*GET \/api\/devices \(routes\/devices\.ts:\d+\)/,
    )
  })

  it('fails when a public route claims a session it never requires', () => {
    const flipped = ROUTE_MANIFEST.map((r) =>
      r.url === '/api/legal/documents' ? { ...r, principal: 'session' as const } : r,
    )
    expect(checkRouteManifest({ ...inputs(), manifest: flipped }).join('\n')).toMatch(
      /\[missing-session-gate\].*GET \/api\/legal\/documents \(routes\/legal\.ts:\d+\)/,
    )
  })

  it('fails on an org-admin claim with no role check behind it', () => {
    const claimed = ROUTE_MANIFEST.map((r) =>
      r.method === 'GET' && r.url === '/api/memories' ? { ...r, modifiers: ['org-admin' as const] } : r,
    )
    expect(checkRouteManifest({ ...inputs(), manifest: claimed }).join('\n')).toMatch(
      /\[missing-org-admin-gate\].*GET \/api\/memories \(routes\/memories\.ts:\d+\)/,
    )
  })

  it('fails when a WebSocket is declared as plain HTTP', () => {
    const flattened = ROUTE_MANIFEST.map((r) => (r.socket ? { ...r, socket: false } : r))
    expect(checkRouteManifest({ ...inputs(), manifest: flattened }).join('\n')).toMatch(/\[socket-mismatch\].*is a WebSocket declared as plain HTTP/)
  })

  it('fails when a legal exemption goes undeclared', () => {
    const hidden = ROUTE_MANIFEST.map((r) =>
      r.url === '/api/pair/claim' ? { ...r, modifiers: [] } : r,
    )
    expect(checkRouteManifest({ ...inputs(), manifest: hidden }).join('\n')).toMatch(/\[undeclared-legal-exempt\].*POST \/api\/pair\/claim/)
  })

  it('treats a HEAD with no GET beside it as a real route', () => {
    expect(realRoutes([{ method: 'HEAD', url: '/api/only-head', websocket: false }])).toHaveLength(1)
    expect(
      realRoutes([
        { method: 'GET', url: '/api/x', websocket: false },
        { method: 'HEAD', url: '/api/x', websocket: false },
      ]),
    ).toHaveLength(1)
  })

  describe('reachability and reverse-check hardening', () => {
    const sessionDecl: RouteDeclaration = {
      method: 'GET',
      url: '/api/synthetic',
      principal: 'session',
      object: 'Synthetic route for reachability self-testing.',
      modifiers: [],
      socket: false,
    }

    it('rejects requireSession behind if (false), after return/throw, or in an uncalled/conditional helper', () => {
      const deadBranch = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { if (false) { await requireSession(db, req) } return reply.send({}) })`,
        sessionDecl,
      ).join('\n')
      expect(deadBranch).toMatch(/\[missing-session-gate\].*routes\/synthetic\.ts:1/)

      const afterReturn = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { return reply.send({}); await requireSession(db, req) })`,
        sessionDecl,
      ).join('\n')
      expect(afterReturn).toMatch(/\[missing-session-gate\]/)

      const afterThrow = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { throw new Error('boom'); await requireSession(db, req) })`,
        sessionDecl,
      ).join('\n')
      expect(afterThrow).toMatch(/\[missing-session-gate\]/)

      const uncalledHelper = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { const unused = () => requireSession(db, req); return reply.send({}) })`,
        sessionDecl,
      ).join('\n')
      expect(uncalledHelper).toMatch(/\[missing-session-gate\]/)

      const conditionalBranch = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { if (req.query.auth) { await requireSession(db, req) } return reply.send({}) })`,
        sessionDecl,
      ).join('\n')
      expect(conditionalBranch).toMatch(/\[missing-session-gate\]/)

      const conditionalHelper = checkSyntheticRoute(
        `
        async function maybeAuth(db: any, req: any, flag: boolean) { if (flag) await requireSession(db, req) }
        app.get('/api/synthetic', async (req, reply) => { await maybeAuth(db, req, false); return reply.send({}) })
        `,
        sessionDecl,
      ).join('\n')
      expect(conditionalHelper).toMatch(/\[missing-session-gate\]/)

      // Real unconditional call passes
      const realCall = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { await requireSession(db, req); return reply.send({}) })`,
        sessionDecl,
      )
      expect(realCall).toEqual([])
    })

    it('rejects dead or conditional requireScimAuth, requireInstanceAdmin, and requireFreshReauthentication', () => {
      const deadScim = checkSyntheticRoute(
        `app.get('/api/scim/v2/Fake', async (req, reply) => { if (false) await requireScimAuth(db, req); return reply.send({}) })`,
        {
          ...sessionDecl,
          url: '/api/scim/v2/Fake',
          principal: 'scim-bearer',
          modifiers: ['legal-exempt'],
        },
      ).join('\n')
      expect(deadScim).toMatch(/\[missing-scim-gate\]/)

      const deadInstanceAdmin = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { await requireSession(db, req); return reply.send({}); await requireInstanceAdmin(db, req) })`,
        { ...sessionDecl, modifiers: ['instance-admin'] },
      ).join('\n')
      expect(deadInstanceAdmin).toMatch(/\[missing-instance-admin-gate\]/)

      const commentInstanceAdmin = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { await requireSession(db, req); /* instanceAdmin */ return reply.send({}) })`,
        { ...sessionDecl, modifiers: ['instance-admin'] },
      ).join('\n')
      expect(commentInstanceAdmin).toMatch(/\[missing-instance-admin-gate\]/)

      const conditionalReauthHelper = checkSyntheticRoute(
        `
        async function maybeReauth(db: any, req: any, flag: boolean) { if (flag) await requireFreshReauthentication(db, req) }
        app.get('/api/synthetic', async (req, reply) => { await requireSession(db, req); await maybeReauth(db, req, false); return reply.send({}) })
        `,
        { ...sessionDecl, modifiers: ['fresh-reauth'] },
      ).join('\n')
      expect(conditionalReauthHelper).toMatch(/\[missing-fresh-reauth-gate\]/)

      const deadReauth = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { await requireSession(db, req); if (false) await requireFreshReauthentication(db, req); return reply.send({}) })`,
        { ...sessionDecl, modifiers: ['fresh-reauth'] },
      ).join('\n')
      expect(deadReauth).toMatch(/\[missing-fresh-reauth-gate\]/)
    })

    it('rejects org-admin checks in comments or ignored return values, and accepts real AST guards', () => {
      const commentRole = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { const session = await requireSession(db, req); /* session.role !== 'owner' */ return reply.send({}) })`,
        { ...sessionDecl, modifiers: ['org-admin'] },
      ).join('\n')
      expect(commentRole).toMatch(/\[missing-org-admin-gate\]/)

      const ignoredReturn = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { const session = await requireSession(db, req); isOrgAdmin(session); return reply.send({}) })`,
        { ...sessionDecl, modifiers: ['org-admin'] },
      ).join('\n')
      expect(ignoredReturn).toMatch(/\[missing-org-admin-gate\]/)

      const realInlineGuard = checkSyntheticRoute(
        `app.get('/api/synthetic', async (req, reply) => { const session = await requireSession(db, req); if (session.role !== 'owner' && session.role !== 'admin') throw new Error('403'); return reply.send({}) })`,
        { ...sessionDecl, modifiers: ['org-admin'] },
      )
      expect(realInlineGuard).toEqual([])
    })

    it('enforces reverse checks for SCIM, org-admin, instance-admin, and fresh-reauth', () => {
      // SCIM route declared public
      const scimAsPublic = ROUTE_MANIFEST.map((r) =>
        r.method === 'GET' && r.url === '/api/scim/v2/Users' ? { ...r, principal: 'public' as const } : r,
      )
      expect(checkRouteManifest({ ...inputs(), manifest: scimAsPublic }).join('\n')).toMatch(
        /\[undeclared-scim-principal\].*GET \/api\/scim\/v2\/Users/,
      )

      // Undeclared org-admin (helper gate AND inline guard)
      const missingOrgAdmin = ROUTE_MANIFEST.map((r) =>
        (r.method === 'GET' && r.url === '/api/audit') || (r.method === 'GET' && r.url === '/api/org/oidc')
          ? { ...r, modifiers: [] }
          : r,
      )
      const orgAdminOut = checkRouteManifest({ ...inputs(), manifest: missingOrgAdmin }).join('\n')
      expect(orgAdminOut).toMatch(/\[undeclared-org-admin\].*GET \/api\/audit \(routes\/audit\.ts:\d+\)/)
      expect(orgAdminOut).toMatch(/\[undeclared-org-admin\].*GET \/api\/org\/oidc \(routes\/org-oidc\.ts:\d+\)/)

      // Undeclared instance-admin
      const missingInstanceAdmin = ROUTE_MANIFEST.map((r) =>
        r.method === 'GET' && r.url === '/api/admin/settings' ? { ...r, modifiers: [] } : r,
      )
      expect(checkRouteManifest({ ...inputs(), manifest: missingInstanceAdmin }).join('\n')).toMatch(
        /\[undeclared-instance-admin\].*GET \/api\/admin\/settings \(routes\/settings\.ts:\d+\)/,
      )

      // Undeclared fresh-reauth
      const missingFreshReauth = ROUTE_MANIFEST.map((r) =>
        r.method === 'POST' && r.url === '/api/admin/backup' ? { ...r, modifiers: ['instance-admin' as const] } : r,
      )
      expect(checkRouteManifest({ ...inputs(), manifest: missingFreshReauth }).join('\n')).toMatch(
        /\[undeclared-fresh-reauth\].*POST \/api\/admin\/backup \(routes\/backup\.ts:\d+\)/,
      )
    })
  })
})
