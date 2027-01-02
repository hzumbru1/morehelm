/**
 * Route discovery and the pure manifest checker.
 *
 * Discovery runs twice, on purpose. The test builds the real app and
 * collects what Fastify registers, because only Fastify knows the truth
 * about loops, deferred plugins and generated HEAD routes. This module
 * also reads the source, because only the source can say whether a handler
 * that claims to need a session actually reaches requireSession. The two
 * lists have to agree with each other and with the manifest, so neither a
 * route the source reader can't see nor a declaration nobody enforces can
 * slip through quietly.
 *
 * The source reader understands the registration shapes the codebase uses:
 * literal and constant paths, template paths built from constants, the
 * install-asset loop over its closed list, and the provision lifecycle
 * loop over start/stop/restart. A new shape it can't read shows up as a
 * mismatch against Fastify's list, which is the right way to find out.
 */
import {
  callName,
  controlFlowReachableCalls,
  eachNode,
  isUnconditionalTerminator,
  lineOf,
  resolveFunction,
  staticBoolean,
  staticString,
  ts,
  type SourceFileInfo,
  type SourceSet,
} from './source.js'

/** Who is calling, before any question about the object they named. */
export type RoutePrincipal =
  | 'public'
  | 'credentials'
  | 'session'
  | 'session-or-metrics-token'
  | 'scim-bearer'
  | 'pairing-code'
  | 'computer-use-grant'
  | 'api-token'
  | 'webhook-secret'
  | 'oidc'
  | 'recovery-token'
  | 'device-tunnel'

/** Extra gates a route carries beyond its principal and object rule. */
export type RouteModifier = 'fresh-reauth' | 'org-admin' | 'instance-admin' | 'legal-exempt'

export interface RouteDeclaration {
  method: string
  url: string
  principal: RoutePrincipal
  /** The object rule: whose thing this touches, and what makes it theirs. */
  object: string
  modifiers: readonly RouteModifier[]
  /** True for the two WebSockets, which must never be declared as plain HTTP. */
  socket: boolean
}

export interface DiscoveredRoute {
  method: string
  url: string
  websocket: boolean
}

export interface StaticRoute extends DiscoveredRoute {
  file: string
  line: number
  /** Calls guaranteed to run on the normal (non-early-error) path (direct + 1-hop guaranteed helpers). */
  guaranteedCalls: Set<string>
  /** Calls on any statically live (non-dead, non-post-return, non-uncalled) path (direct + 1-hop). */
  liveCalls: Set<string>
  /** Direct live calls in the handler itself (excludes conditional helpers). */
  directLiveCalls: Set<string>
  /** True when the handler has a real, reachable AST org-admin gate that refuses non-admins. */
  hasOrgAdminGate: boolean
}

const MANIFEST_PATH = 'apps/server/test/registers/route-manifest.ts'

export const routeKey = (route: { method: string; url: string }): string => `${route.method} ${route.url}`

/**
 * Fastify generates a HEAD twin for every GET. Those twins aren't routes
 * anyone wrote, so the manifest doesn't declare them — but a HEAD with no
 * GET beside it is a real route someone wrote, and it must be declared.
 */
export function realRoutes(discovered: readonly DiscoveredRoute[]): DiscoveredRoute[] {
  const gets = new Set(discovered.filter((r) => r.method === 'GET').map((r) => r.url))
  return discovered.filter((r) => !(r.method === 'HEAD' && gets.has(r.url)))
}

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options'])

/** Helpers that unconditionally throw/refuse anyone who isn't an org owner or admin. */
export const ORG_ADMIN_GATES = [
  'requireManager',
  'requireCurrentManager',
  'requireAdminRole',
  'requireOrgManager',
  'requireProviderManager',
  'requireMcpManager',
  'requireLocalProviderManager',
] as const

/** Boolean predicates that return true for org owners/admins (must be used in a terminating guard `if`). */
export const ORG_ADMIN_PREDICATES = ['isOrgAdmin', 'isAdminRole'] as const

const ORG_ADMIN_GATE_SET = new Set<string>(ORG_ADMIN_GATES)
const ORG_ADMIN_PREDICATE_SET = new Set<string>(ORG_ADMIN_PREDICATES)

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur)) cur = cur.expression
  return cur
}

function isRolePropertyAccess(expr: ts.Expression): boolean {
  const e = unwrapExpr(expr)
  return ts.isPropertyAccessExpression(e) && e.name.text === 'role'
}

function stringLiteralText(expr: ts.Expression): string | undefined {
  const e = unwrapExpr(expr)
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text
  return undefined
}

/** Matches `x.role === 'owner'` / `x.role !== 'admin'` (in either operand order). */
function roleComparison(expr: ts.Expression): { op: '===' | '!=='; value: string } | undefined {
  const e = unwrapExpr(expr)
  if (!ts.isBinaryExpression(e)) return undefined
  const kind = e.operatorToken.kind
  const op =
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken || kind === ts.SyntaxKind.EqualsEqualsToken
      ? '==='
      : kind === ts.SyntaxKind.ExclamationEqualsEqualsToken || kind === ts.SyntaxKind.ExclamationEqualsToken
        ? '!=='
        : undefined
  if (!op) return undefined
  if (isRolePropertyAccess(e.left)) {
    const val = stringLiteralText(e.right)
    if (val) return { op, value: val }
  }
  if (isRolePropertyAccess(e.right)) {
    const val = stringLiteralText(e.left)
    if (val) return { op, value: val }
  }
  return undefined
}

/**
 * True when an AST condition expresses "caller is NOT an org owner/admin":
 * - `!isOrgAdmin(...)` / `!isAdminRole(...)`
 * - `x.role !== 'owner' && x.role !== 'admin'`
 * - `!(x.role === 'owner' || x.role === 'admin')`
 */
function isNotOrgAdminCondition(expr: ts.Expression): boolean {
  const e = unwrapExpr(expr)
  // !isOrgAdmin(...) / !isAdminRole(...) / !(x.role === 'owner' || x.role === 'admin')
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = unwrapExpr(e.operand)
    const name = callName(inner)
    if (name && ORG_ADMIN_PREDICATE_SET.has(name)) return true
    if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const l = roleComparison(inner.left)
      const r = roleComparison(inner.right)
      if (l?.op === '===' && r?.op === '===') {
        const vals = new Set([l.value, r.value])
        if (vals.has('owner') && vals.has('admin')) return true
      }
    }
    return false
  }
  // x.role !== 'owner' && x.role !== 'admin'
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    const l = roleComparison(e.left)
    const r = roleComparison(e.right)
    if (l?.op === '!==' && r?.op === '!==') {
      const vals = new Set([l.value, r.value])
      if (vals.has('owner') && vals.has('admin')) return true
    }
  }
  return false
}

/**
 * Detect whether a function/block has a guaranteed AST `if (<notOrgAdmin>) { throw/return }`
 * guard on its normal path (ignoring dead branches, post-return code, and nested functions).
 */
function hasGuaranteedInlineOrgAdminGuard(root: ts.Node): boolean {
  const checkStmt = (stmt: ts.Statement): boolean => {
    if (
      ts.isFunctionDeclaration(stmt) ||
      ts.isClassDeclaration(stmt)
    ) {
      return false
    }
    if (ts.isBlock(stmt)) return checkStatements(stmt.statements)
    if (ts.isIfStatement(stmt)) {
      const cond = staticBoolean(stmt.expression)
      if (cond === true) return checkStmt(stmt.thenStatement)
      if (cond === false) return stmt.elseStatement ? checkStmt(stmt.elseStatement) : false
      if (isNotOrgAdminCondition(stmt.expression) && isUnconditionalTerminator(stmt.thenStatement)) {
        return true
      }
      if (stmt.elseStatement) {
        return checkStmt(stmt.thenStatement) && checkStmt(stmt.elseStatement)
      }
      return false
    }
    if (ts.isTryStatement(stmt)) {
      return checkStmt(stmt.tryBlock) || (stmt.finallyBlock ? checkStmt(stmt.finallyBlock) : false)
    }
    return false
  }

  const checkStatements = (stmts: readonly ts.Statement[]): boolean => {
    for (const stmt of stmts) {
      if (checkStmt(stmt)) return true
      if (isUnconditionalTerminator(stmt)) break
    }
    return false
  }

  if (ts.isFunctionDeclaration(root) || ts.isArrowFunction(root) || ts.isFunctionExpression(root) || ts.isMethodDeclaration(root)) {
    return root.body && ts.isBlock(root.body) ? checkStatements(root.body.statements) : false
  }
  if (ts.isBlock(root)) return checkStatements(root.statements)
  return false
}

function hasGuaranteedOrgAdminGate(
  set: SourceSet,
  file: SourceFileInfo,
  target: ts.Node,
  guaranteedCalls: ReadonlySet<string>,
): boolean {
  for (const gate of ORG_ADMIN_GATE_SET) {
    if (guaranteedCalls.has(gate)) return true
  }
  if (hasGuaranteedInlineOrgAdminGuard(target)) return true
  for (const name of guaranteedCalls) {
    if (name.startsWith('.')) continue
    const fn = resolveFunction(set, file, name)
    if (fn && hasGuaranteedInlineOrgAdminGuard(fn.node)) return true
  }
  return false
}

/** Expand a route path expression into the URLs it registers. */
function routeUrls(set: SourceSet, file: SourceFileInfo, node: ts.Expression): string[] {
  const literal = staticString(set, file, node)
  if (literal !== undefined) return [literal]
  if (ts.isTemplateExpression(node)) {
    const values = node.templateSpans.map((span) => staticString(set, file, span.expression))
    if (values.every((v) => v !== undefined)) {
      return [node.head.text + node.templateSpans.map((span, i) => values[i] + span.literal.text).join('')]
    }
    // The provision lifecycle loop: for (const action of ['start','stop','restart']).
    // Read the array out of the enclosing loop rather than trusting a copy here.
    let current: ts.Node | undefined = node.parent
    while (current) {
      if (ts.isForOfStatement(current)) {
        const iterable = ts.isAsExpression(current.expression) ? current.expression.expression : current.expression
        if (ts.isArrayLiteralExpression(iterable)) {
          const actions = iterable.elements.map((e) => staticString(set, file, e)).filter((v): v is string => v !== undefined)
          return actions.map(
            (action) => node.head.text + node.templateSpans.map((span) => action + span.literal.text).join(''),
          )
        }
      }
      current = current.parent
    }
  }
  if (ts.isIdentifier(node) && node.text === 'route') {
    // The install-asset loop destructures { route, file } from INSTALL_ASSETS.
    const init = file.topVars.get('INSTALL_ASSETS')
    const array = init && ts.isAsExpression(init) ? init.expression : init
    if (array && ts.isArrayLiteralExpression(array)) {
      return array.elements.flatMap((element) => {
        if (!ts.isObjectLiteralExpression(element)) return []
        const prop = element.properties.find((p) => p.name?.getText() === 'route')
        return prop && ts.isPropertyAssignment(prop) ? [staticString(set, file, prop.initializer) ?? ''] : []
      })
    }
  }
  throw new Error(
    `[unreadable-route] ${file.rel}:${lineOf(file, node)} registers a route whose path the guard can't read (${node.getText().slice(0, 80)}). ` +
      'Use a literal, a constant, or teach test/registers/routes.ts the new shape — an unreadable route is an unguarded one.',
  )
}

const FASTIFY_AUTH_HOOKS = new Set(['onRequest', 'preParsing', 'preValidation', 'preHandler'])

/** Every app.<method> registration in the source, with control-flow-aware call reachability. */
export function extractStaticRoutes(set: SourceSet): StaticRoute[] {
  const routes: StaticRoute[] = []
  for (const file of set.files.values()) {
    eachNode(file.sf, (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
      const method = node.expression.name.text
      const object = node.expression.expression
      if (!METHODS.has(method) || !ts.isIdentifier(object) || object.text !== 'app') return
      const [path, ...rest] = node.arguments
      if (!path) return
      const websocket = rest.some(
        (arg) => ts.isObjectLiteralExpression(arg) && arg.properties.some((p) => p.name?.getText() === 'websocket'),
      )
      const guaranteedCalls = new Set<string>()
      const liveCalls = new Set<string>()
      const directLiveCalls = new Set<string>()
      let hasOrgAdminGate = false

      const inspectTarget = (expr: ts.Expression): void => {
        const resolved = ts.isIdentifier(expr) ? resolveFunction(set, file, expr.text) : undefined
        const targetFile = resolved ? (set.files.get(resolved.file) ?? file) : file
        const target = resolved?.node ?? expr
        const cf = controlFlowReachableCalls(set, targetFile, target)
        for (const name of cf.guaranteed) guaranteedCalls.add(name)
        for (const name of cf.live) liveCalls.add(name)
        for (const name of cf.directLive) directLiveCalls.add(name)
        if (hasGuaranteedOrgAdminGate(set, targetFile, target, cf.guaranteed)) {
          hasOrgAdminGate = true
        }
      }

      for (const arg of rest) {
        if (ts.isObjectLiteralExpression(arg)) {
          for (const prop of arg.properties) {
            if (!ts.isPropertyAssignment(prop) || !FASTIFY_AUTH_HOOKS.has(prop.name.getText())) continue
            if (ts.isArrayLiteralExpression(prop.initializer)) {
              for (const el of prop.initializer.elements) inspectTarget(el)
            } else {
              inspectTarget(prop.initializer)
            }
          }
          continue
        }
        inspectTarget(arg)
      }

      for (const url of routeUrls(set, file, path)) {
        routes.push({
          method: method.toUpperCase(),
          url,
          websocket,
          file: file.rel,
          line: lineOf(file, node),
          guaranteedCalls,
          liveCalls,
          directLiveCalls,
          hasOrgAdminGate,
        })
      }
    })
  }
  return routes
}

/**
 * Judge a manifest against discovered routes and source evidence. Plain
 * data in, problems out, so the self-tests can doctor any of the three.
 */
export function checkRouteManifest(input: {
  manifest: readonly RouteDeclaration[]
  discovered: readonly DiscoveredRoute[]
  staticRoutes: readonly StaticRoute[]
  legalAllowlist: ReadonlySet<string>
}): string[] {
  const problems: string[] = []
  const real = realRoutes(input.discovered)
  const declared = new Map<string, RouteDeclaration>()
  for (const entry of input.manifest) {
    if (declared.has(routeKey(entry))) {
      problems.push(
        `[duplicate-route] ${routeKey(entry)} is declared twice in ${MANIFEST_PATH}. Remove the duplicate entry.`,
      )
    }
    declared.set(routeKey(entry), entry)
    if (entry.object.trim().length < 12) {
      problems.push(
        `[missing-object-rule] ${routeKey(entry)} in ${MANIFEST_PATH} needs a real object rule (>= 12 chars), not a placeholder.`,
      )
    }
  }
  const actual = new Map(real.map((r) => [routeKey(r), r]))
  const staticByKey = new Map(input.staticRoutes.map((r) => [routeKey(r), r]))

  for (const route of real) {
    if (!declared.has(routeKey(route))) {
      const loc = staticByKey.get(routeKey(route))
      const where = loc ? `${loc.file}:${loc.line}` : 'runtime Fastify registration'
      problems.push(
        `[undeclared-route] ${routeKey(route)} (${where}) is registered but missing from ${MANIFEST_PATH}. Add a route declaration with its principal, object rule, and modifiers.`,
      )
    }
  }
  for (const entry of input.manifest) {
    const route = actual.get(routeKey(entry))
    if (!route) {
      problems.push(
        `[stale-route] ${routeKey(entry)} is declared in ${MANIFEST_PATH} but no longer registered by Fastify. Remove the stale entry.`,
      )
    } else if (route.websocket !== entry.socket) {
      problems.push(
        route.websocket
          ? `[socket-mismatch] ${routeKey(entry)} is a WebSocket declared as plain HTTP in ${MANIFEST_PATH}. Use socket(...) instead.`
          : `[socket-mismatch] ${routeKey(entry)} is plain HTTP declared as a WebSocket in ${MANIFEST_PATH}. Set socket: false.`,
      )
    }
  }

  for (const route of real) {
    if (!staticByKey.has(routeKey(route))) {
      problems.push(
        `[unmapped-route] ${routeKey(route)} is registered at runtime by Fastify, but the static source reader in test/registers/routes.ts could not find its handler.`,
      )
    }
  }
  for (const route of input.staticRoutes) {
    if (!actual.has(routeKey(route))) {
      problems.push(
        `[unregistered-route] ${routeKey(route)} (${route.file}:${route.line}) appears in source, but Fastify never registers it at runtime.`,
      )
    }
  }

  for (const entry of input.manifest) {
    const route = staticByKey.get(routeKey(entry))
    if (!route) continue
    const loc = `${route.file}:${route.line}`

    // Session principal (forward + reverse)
    const guaranteedSession = route.guaranteedCalls.has('requireSession') || route.guaranteedCalls.has('requireAuth')
    const liveSession = route.liveCalls.has('requireSession') || route.liveCalls.has('requireAuth')
    if (entry.principal === 'session' && !guaranteedSession) {
      problems.push(
        `[missing-session-gate] ${routeKey(entry)} (${loc}) declares principal 'session' in ${MANIFEST_PATH}, but never unconditionally reaches requireSession/requireAuth (calls behind if(false), after return/throw, or inside conditional/uncalled helpers do not count).`,
      )
    }
    if (entry.principal !== 'session' && entry.principal !== 'session-or-metrics-token' && liveSession) {
      problems.push(
        `[undeclared-session-principal] ${routeKey(entry)} (${loc}) declares principal '${entry.principal}' in ${MANIFEST_PATH}, but its handler reaches requireSession/requireAuth. Declare principal: 'session'.`,
      )
    }

    // Metrics dual-auth principal (forward + reverse)
    const guaranteedMetricsAuth = route.guaranteedCalls.has('requireMetricsAuth')
    const liveMetricsAuth = route.liveCalls.has('requireMetricsAuth')
    if (entry.principal === 'session-or-metrics-token' && (!guaranteedMetricsAuth || !liveSession)) {
      problems.push(
        `[missing-metrics-auth-gate] ${routeKey(entry)} (${loc}) declares principal 'session-or-metrics-token' in ${MANIFEST_PATH}, but never unconditionally reaches requireMetricsAuth with a live requireSession fallback.`,
      )
    }
    if (entry.principal !== 'session-or-metrics-token' && liveMetricsAuth) {
      problems.push(
        `[undeclared-metrics-auth-principal] ${routeKey(entry)} (${loc}) declares principal '${entry.principal}' in ${MANIFEST_PATH}, but its handler reaches requireMetricsAuth. Declare principal: 'session-or-metrics-token'.`,
      )
    }

    // SCIM bearer principal (forward + reverse)
    const guaranteedScim = route.guaranteedCalls.has('requireScimAuth')
    const liveScim = route.liveCalls.has('requireScimAuth')
    if (entry.principal === 'scim-bearer' && !guaranteedScim) {
      problems.push(
        `[missing-scim-gate] ${routeKey(entry)} (${loc}) declares principal 'scim-bearer' in ${MANIFEST_PATH}, but never unconditionally reaches requireScimAuth.`,
      )
    }
    if (entry.principal !== 'scim-bearer' && liveScim) {
      problems.push(
        `[undeclared-scim-principal] ${routeKey(entry)} (${loc}) declares principal '${entry.principal}' in ${MANIFEST_PATH}, but its handler reaches requireScimAuth. Declare principal: 'scim-bearer'.`,
      )
    }

    // Org-admin modifier (forward + reverse, AST-only)
    if (entry.modifiers.includes('org-admin') && !route.hasOrgAdminGate) {
      problems.push(
        `[missing-org-admin-gate] ${routeKey(entry)} (${loc}) declares modifier 'org-admin' in ${MANIFEST_PATH}, but its handler has no guaranteed AST org-admin gate (comments, ignored return values, dead branches, and conditional helpers do not count).`,
      )
    }
    if (!entry.modifiers.includes('org-admin') && route.hasOrgAdminGate) {
      problems.push(
        `[undeclared-org-admin] ${routeKey(entry)} (${loc}) enforces an org-admin gate, but ${MANIFEST_PATH} omits the 'org-admin' modifier. Add 'org-admin' to modifiers.`,
      )
    }

    // Instance-admin modifier (forward + reverse, AST-only)
    const guaranteedInstanceAdmin = route.guaranteedCalls.has('requireInstanceAdmin')
    const liveInstanceAdmin = route.liveCalls.has('requireInstanceAdmin')
    if (entry.modifiers.includes('instance-admin') && !guaranteedInstanceAdmin) {
      problems.push(
        `[missing-instance-admin-gate] ${routeKey(entry)} (${loc}) declares modifier 'instance-admin' in ${MANIFEST_PATH}, but never unconditionally reaches requireInstanceAdmin.`,
      )
    }
    if (!entry.modifiers.includes('instance-admin') && liveInstanceAdmin) {
      problems.push(
        `[undeclared-instance-admin] ${routeKey(entry)} (${loc}) reaches requireInstanceAdmin, but ${MANIFEST_PATH} omits the 'instance-admin' modifier. Add 'instance-admin' to modifiers.`,
      )
    }

    // Fresh re-authentication modifier (forward + reverse)
    // Allows either guaranteed reachability (direct or via guaranteed helper) OR a direct live call
    // in the handler (e.g. conditional re-auth when changing sensitive fields on PUT /api/admin/settings),
    // while rejecting dead branches, post-return calls, and conditional/uncalled helpers.
    const reachableFreshReauth =
      route.guaranteedCalls.has('requireFreshReauthentication') ||
      route.directLiveCalls.has('requireFreshReauthentication')
    const liveFreshReauth = route.liveCalls.has('requireFreshReauthentication')
    if (entry.modifiers.includes('fresh-reauth') && !reachableFreshReauth) {
      problems.push(
        `[missing-fresh-reauth-gate] ${routeKey(entry)} (${loc}) declares modifier 'fresh-reauth' in ${MANIFEST_PATH}, but never reaches requireFreshReauthentication on a live path.`,
      )
    }
    if (!entry.modifiers.includes('fresh-reauth') && liveFreshReauth) {
      problems.push(
        `[undeclared-fresh-reauth] ${routeKey(entry)} (${loc}) reaches requireFreshReauthentication, but ${MANIFEST_PATH} omits the 'fresh-reauth' modifier. Add 'fresh-reauth' to modifiers.`,
      )
    }
  }

  // The legal gate, in both directions. A route may skip terms acceptance
  // only when the manifest says so and the gate's allowlist (or its SCIM
  // prefix) really lets it through; an allowlist entry nobody declares is
  // exactly how a future route inherits an exemption by accident.
  const exemptPaths = new Set(
    input.manifest.filter((e) => e.modifiers.includes('legal-exempt')).map((e) => e.url),
  )
  const gateExempt = (url: string): boolean =>
    !url.startsWith('/api/') || input.legalAllowlist.has(url) || url === '/api/scim/v2' || url.startsWith('/api/scim/v2/')
  for (const url of exemptPaths) {
    if (!gateExempt(url)) {
      problems.push(
        `[legal-exempt-mismatch] ${url} declares modifier 'legal-exempt' in ${MANIFEST_PATH}, but the legal gate does not exempt it.`,
      )
    }
  }
  for (const entry of input.manifest) {
    if (gateExempt(entry.url) && !exemptPaths.has(entry.url)) {
      problems.push(
        `[undeclared-legal-exempt] ${routeKey(entry)} is exempt from the legal gate, but ${MANIFEST_PATH} omits 'legal-exempt'. Add 'legal-exempt' to modifiers.`,
      )
    }
  }
  for (const url of input.legalAllowlist) {
    if (!input.manifest.some((e) => e.url === url)) {
      problems.push(
        `[stale-legal-allowlist] LEGAL_GATE_ALLOWLIST names ${url}, which matches no route in ${MANIFEST_PATH}.`,
      )
    }
  }
  return problems
}
