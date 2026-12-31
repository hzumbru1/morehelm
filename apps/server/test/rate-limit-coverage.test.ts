/**
 * Architectural contract guard: rate-limit coverage on high-impact routes.
 *
 * Scans every route file under `apps/server/src/routes/*.ts` via the TypeScript
 * AST to ensure:
 *   1. Mutating `/api/admin/*` routes (`POST`, `PUT`, `PATCH`, `DELETE`) wire
 *      explicit rate limiting (`enforceAdminReauthRateLimit`,
 *      `enforceUserRateLimit`, `enforceRateLimit`, a `FixedWindowRateLimiter`,
 *      or Fastify `config: { rateLimit: ... }`).
 *   2. Read (`GET`) routes that expose cache-bypassing probe query flags
 *      (`fresh`, `refresh`, `force`) wire explicit per-user/per-route rate
 *      limiting so callers cannot amplify outbound probes.
 *
 * Pre-existing unthrottled endpoints on main are ratcheted in closed legacy
 * sets so:
 *   - No new unthrottled admin mutation or cache-bypassing probe can land.
 *   - Removing a rate limiter from any already-protected route fails CI.
 *   - Once a legacy route gains rate limiting, the test prompts removing it
 *     from the legacy set so the debt only shrinks over time.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const ROUTES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../src/routes')

const MUTATING_METHODS = new Set(['post', 'put', 'patch', 'delete'])
const ALL_ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete'])

const RATE_LIMIT_IDENTIFIERS = new Set([
  'enforceUserRateLimit',
  'enforceRateLimit',
  'enforceAdminReauthRateLimit',
])

const CACHE_BYPASS_QUERY_KEYS = new Set(['fresh', 'refresh', 'force'])

/**
 * Closed ratchet of pre-existing `/api/admin/*` mutating routes that currently
 * rely only on instance-admin auth + the global Fastify limiter. Do NOT add
 * new entries — wire `enforceAdminReauthRateLimit` / `enforceUserRateLimit` /
 * `config: { rateLimit: ... }` on every new `/api/admin/*` write endpoint.
 */
const LEGACY_UNTHROTTLED_ADMIN_ROUTES = new Set<string>([
  'POST /api/admin/settings/email/test',
  'POST /api/admin/system/pull',
  'POST /api/admin/system/restart',
  'POST /api/admin/system/upgrade-check',
])

/**
 * Closed ratchet of pre-existing `GET` routes reading cache-bypassing probe
 * flags (`fresh`/`refresh`/`force`) before per-route probe throttling. Do NOT
 * add new entries — throttle every new cache-bypassing read probe!
 */
const LEGACY_UNTHROTTLED_FRESH_PROBES = new Set<string>([
  'GET /api/devices/:deviceId/agents',
  'GET /api/devices/:deviceId/providers',
])

function visit(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node)
  ts.forEachChild(node, (child) => visit(child, fn))
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text
  }
  return null
}

/** Collect top-level `const NAME = '/path'` string constants in a route file. */
function collectStringConstants(sf: ts.SourceFile): Map<string, string> {
  const map = new Map<string, string>()
  visit(sf, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return
    if (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer)) {
      map.set(node.name.text, node.initializer.text)
    }
  })
  return map
}

function resolveRoutePath(expr: ts.Expression, consts: Map<string, string>): string | null {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text
  }
  if (ts.isIdentifier(expr)) {
    return consts.get(expr.text) ?? null
  }
  if (ts.isTemplateExpression(expr)) {
    let out = expr.head.text
    for (const span of expr.templateSpans) {
      const part = resolveRoutePath(span.expression, consts)
      if (part === null) return null
      out += part + span.literal.text
    }
    return out
  }
  return null
}

function hasFastifyRouteRateLimitConfig(optionsNode: ts.Expression | undefined): boolean {
  if (!optionsNode || !ts.isObjectLiteralExpression(optionsNode)) return false
  let found = false
  visit(optionsNode, (node) => {
    if (found || !ts.isPropertyAssignment(node)) return
    if (propertyNameText(node.name) === 'rateLimit') {
      found = true
    }
  })
  return found
}

/**
 * Collect local helper functions in a route file that either invoke a rate
 * limiter or inspect `fresh`/`refresh`/`force` query parameters (1-hop transitivity
 * covers helpers like `requireBackupReauth()` and `refreshRequested()`).
 */
function analyzeLocalHelpers(sf: ts.SourceFile): {
  rateLimitingHelpers: Set<string>
  freshProbeHelpers: Set<string>
  limiterVars: Set<string>
} {
  const rateLimitingHelpers = new Set<string>()
  const freshProbeHelpers = new Set<string>()
  const limiterVars = new Set<string>()

  // Identify local FixedWindowRateLimiter instances (e.g. `const freshHealthProbeLimiter = new FixedWindowRateLimiter(...)`).
  visit(sf, (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isNewExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      node.initializer.expression.text === 'FixedWindowRateLimiter'
    ) {
      limiterVars.add(node.name.text)
    }
  })

  const inspectFn = (name: string, body: ts.Node) => {
    if (nodeHasRateLimitCall(body, limiterVars, new Set())) {
      rateLimitingHelpers.add(name)
    }
    if (nodeReadsCacheBypassQuery(body, new Set())) {
      freshProbeHelpers.add(name)
    }
  }

  visit(sf, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      inspectFn(node.name.text, node.body)
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      inspectFn(node.name.text, node.initializer.body)
    }
  })

  return { rateLimitingHelpers, freshProbeHelpers, limiterVars }
}

function nodeHasRateLimitCall(
  root: ts.Node,
  limiterVars: Set<string>,
  rateLimitingHelpers: Set<string>,
): boolean {
  let found = false
  visit(root, (node) => {
    if (found || !ts.isCallExpression(node)) return
    if (ts.isIdentifier(node.expression)) {
      const name = node.expression.text
      if (RATE_LIMIT_IDENTIFIERS.has(name) || rateLimitingHelpers.has(name)) {
        found = true
      }
      return
    }
    if (ts.isPropertyAccessExpression(node.expression)) {
      if (
        ts.isIdentifier(node.expression.expression) &&
        limiterVars.has(node.expression.expression.text) &&
        node.expression.name.text === 'check'
      ) {
        found = true
      }
    }
  })
  return found
}

function nodeReadsCacheBypassQuery(root: ts.Node, freshProbeHelpers: Set<string>): boolean {
  let found = false
  visit(root, (node) => {
    if (found) return
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (freshProbeHelpers.has(node.expression.text)) {
        found = true
        return
      }
    }
    // Match `query.fresh`, `query?.refresh`, `request.query.force`, etc.
    if (ts.isPropertyAccessExpression(node) && CACHE_BYPASS_QUERY_KEYS.has(node.name.text)) {
      const lhsText = node.expression.getText()
      if (/\bquery\b/i.test(lhsText)) {
        found = true
      }
    }
    // Match `const { fresh, refresh, force } = request.query` destructuring.
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      /\bquery\b/i.test(node.initializer.getText())
    ) {
      for (const el of node.name.elements) {
        const key = el.propertyName
          ? ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : null
          : ts.isIdentifier(el.name)
            ? el.name.text
            : null
        if (key && CACHE_BYPASS_QUERY_KEYS.has(key)) {
          found = true
        }
      }
    }
  })
  return found
}

export interface InspectedRoute {
  file: string
  method: string
  path: string
  isAdminMutation: boolean
  readsFreshProbeParam: boolean
  hasRateLimit: boolean
}

export function inspectRouteFile(fileName: string, text: string): InspectedRoute[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const consts = collectStringConstants(sf)
  const { rateLimitingHelpers, freshProbeHelpers, limiterVars } = analyzeLocalHelpers(sf)
  const routes: InspectedRoute[] = []

  visit(sf, (node) => {
    if (!ts.isCallExpression(node)) return
    if (!ts.isPropertyAccessExpression(node.expression)) return
    const method = node.expression.name.text.toLowerCase()
    if (!ALL_ROUTE_METHODS.has(method)) return
    if (node.arguments.length < 2) return

    const path = resolveRoutePath(node.arguments[0]!, consts)
    if (!path || !path.startsWith('/api/')) return

    const optionsArg = node.arguments.length >= 3 ? node.arguments[1] : undefined
    const handlerArg = node.arguments[node.arguments.length - 1]!
    const handlerBody =
      ts.isArrowFunction(handlerArg) || ts.isFunctionExpression(handlerArg)
        ? handlerArg.body
        : handlerArg

    const isAdminMutation = path.startsWith('/api/admin/') && MUTATING_METHODS.has(method)
    const readsFreshProbeParam =
      method === 'get' && nodeReadsCacheBypassQuery(handlerBody, freshProbeHelpers)
    const hasRateLimit =
      hasFastifyRouteRateLimitConfig(optionsArg) ||
      nodeHasRateLimitCall(handlerBody, limiterVars, rateLimitingHelpers)

    routes.push({
      file: fileName,
      method: method.toUpperCase(),
      path,
      isAdminMutation,
      readsFreshProbeParam,
      hasRateLimit,
    })
  })

  return routes
}

export function auditRateLimitCoverage(
  routeFiles: ReadonlyArray<{ file: string; text: string }>,
  options: {
    legacyAdmin?: ReadonlySet<string>
    legacyProbes?: ReadonlySet<string>
  } = {},
): string[] {
  const legacyAdmin = options.legacyAdmin ?? LEGACY_UNTHROTTLED_ADMIN_ROUTES
  const legacyProbes = options.legacyProbes ?? LEGACY_UNTHROTTLED_FRESH_PROBES
  const violations: string[] = []
  const seenAdmin = new Map<string, InspectedRoute>()
  const seenProbes = new Map<string, InspectedRoute>()

  for (const { file, text } of routeFiles) {
    for (const route of inspectRouteFile(file, text)) {
      const key = `${route.method} ${route.path}`
      if (route.isAdminMutation) {
        seenAdmin.set(key, route)
        if (!route.hasRateLimit && !legacyAdmin.has(key)) {
          violations.push(
            `${route.file}: ${key} is an unthrottled /api/admin/* mutating route; wire enforceAdminReauthRateLimit, enforceUserRateLimit, enforceRateLimit, or config: { rateLimit }`,
          )
        }
      }
      if (route.readsFreshProbeParam) {
        seenProbes.set(key, route)
        if (!route.hasRateLimit && !legacyProbes.has(key)) {
          violations.push(
            `${route.file}: ${key} exposes a cache-bypassing fresh/refresh/force probe without rate limiting; wire enforceUserRateLimit, FixedWindowRateLimiter, or config: { rateLimit }`,
          )
        }
      }
    }
  }

  for (const key of legacyAdmin) {
    const route = seenAdmin.get(key)
    if (!route) {
      violations.push(`LEGACY_UNTHROTTLED_ADMIN_ROUTES has stale entry "${key}" (route removed); delete it`)
    } else if (route.hasRateLimit) {
      violations.push(
        `LEGACY_UNTHROTTLED_ADMIN_ROUTES entry "${key}" is now rate-limited; remove it to tighten the ratchet`,
      )
    }
  }

  for (const key of legacyProbes) {
    const route = seenProbes.get(key)
    if (!route) {
      violations.push(`LEGACY_UNTHROTTLED_FRESH_PROBES has stale entry "${key}" (route removed); delete it`)
    } else if (route.hasRateLimit) {
      violations.push(
        `LEGACY_UNTHROTTLED_FRESH_PROBES entry "${key}" is now rate-limited; remove it to tighten the ratchet`,
      )
    }
  }

  return violations
}

describe('Rate-limit coverage contract on /api/admin/* mutations and cache-bypassing probes', () => {
  it('enforces rate-limit coverage across apps/server/src/routes/*.ts with zero regressions', () => {
    const files = readdirSync(ROUTES_DIR)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
      .sort()
      .map((file) => ({
        file,
        text: readFileSync(join(ROUTES_DIR, file), 'utf8'),
      }))

    const allRoutes = files.flatMap((f) => inspectRouteFile(f.file, f.text))
    // Sanity check: confirm our AST scanner actually discovered real admin mutations & health probe.
    expect(
      allRoutes.some(
        (r) => r.method === 'PUT' && r.path === '/api/admin/remote-access' && r.hasRateLimit,
      ),
    ).toBe(true)
    expect(
      allRoutes.some(
        (r) =>
          r.method === 'GET' &&
          r.path === '/api/devices/:deviceId/health' &&
          r.readsFreshProbeParam &&
          r.hasRateLimit,
      ),
    ).toBe(true)

    expect(auditRateLimitCoverage(files)).toEqual([])
  })

  it('rejects new unthrottled /api/admin/* mutations and unthrottled ?fresh=1 probes, and accepts properly limited ones', () => {
    const unthrottledAdmin = `
      export function register(app: any) {
        app.post('/api/admin/danger', async (_req: any, reply: any) => reply.send({ ok: true }))
      }
    `
    expect(
      auditRateLimitCoverage([{ file: 'admin-new.ts', text: unthrottledAdmin }], {
        legacyAdmin: new Set(),
        legacyProbes: new Set(),
      }).some((v) => v.includes('POST /api/admin/danger')),
    ).toBe(true)

    const throttledAdmin = `
      export function register(app: any) {
        app.post('/api/admin/safe-reauth', async (req: any, reply: any) => {
          if (enforceAdminReauthRateLimit(req, reply, 'u1')) return reply
          return reply.send({ ok: true })
        })
        app.delete(
          '/api/admin/safe-config',
          { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
          async (_req: any, reply: any) => reply.send({ ok: true }),
        )
      }
    `
    expect(
      auditRateLimitCoverage([{ file: 'admin-safe.ts', text: throttledAdmin }], {
        legacyAdmin: new Set(),
        legacyProbes: new Set(),
      }),
    ).toEqual([])

    const unthrottledProbe = `
      export function register(app: any) {
        app.get('/api/devices/:id/probe', async (request: any, reply: any) => {
          const fresh = request.query?.fresh === '1'
          return reply.send({ fresh })
        })
      }
    `
    expect(
      auditRateLimitCoverage([{ file: 'probe-bad.ts', text: unthrottledProbe }], {
        legacyAdmin: new Set(),
        legacyProbes: new Set(),
      }).some((v) => v.includes('GET /api/devices/:id/probe')),
    ).toBe(true)

    const throttledProbe = `
      export function register(app: any) {
        app.get('/api/devices/:id/probe', async (request: any, reply: any) => {
          const { fresh } = request.query as { fresh?: string }
          if (fresh === '1' && enforceUserRateLimit(request, reply, 'probe', 'u1')) return reply
          return reply.send({ ok: true })
        })
      }
    `
    expect(
      auditRateLimitCoverage([{ file: 'probe-good.ts', text: throttledProbe }], {
        legacyAdmin: new Set(),
        legacyProbes: new Set(),
      }),
    ).toEqual([])
  })
})
