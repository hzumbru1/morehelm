/**
 * Architectural contract guard: stateful runtime lifecycle hooks.
 *
 * Ensures every stateful runtime/session/tunnel/worker manager wired in
 * `apps/server/src/app.ts` has explicit teardown across:
 *   1. Server shutdown (`onClose`)
 *   2. Backup restore (`beforeRestore` — both drain passes)
 *   3. Member removal / SCIM offboarding (`offboardLiveMemberWork` in
 *      `apps/server/src/member-cleanup.ts` and `memberOffboarding` in `app.ts`)
 *
 * Also ratchets stateful `create*(Manager|Service|Pool|Registry|Hub|Store|Lock)`
 * factories instantiated in `app.ts` so adding a new runtime manager fails CI
 * until its shutdown, restore-drain, and member-offboarding hooks are reviewed
 * and registered here.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SERVER_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src')

/**
 * Closed, audited catalog of stateful factories instantiated in `app.ts`.
 * Adding a new runtime manager/pool/service/registry/hub in `app.ts` requires
 * wiring its cleanup hooks AND explicitly registering it here.
 */
const KNOWN_APP_STATEFUL_FACTORIES = new Set<string>([
  'createAcpSessionPool',
  'createAgentBrowserMcpRegistry',
  'createAgentBrowserService',
  'createArtifactCollabHub',
  'createBrowserBridgeRegistry',
  'createCadMcpRegistry',
  'createComputerUseRegistry',
  'createConnectorProxyRegistry',
  'createGitCheckoutLock',
  'createNodeTunnelManager',
  'createRemoteAccessManager',
  'createRunRegistry',
  'createScheduledTaskRetryManager',
  'createSharedModelProxyRegistry',
  'createWorktreeSetupStore',
])

const STATEFUL_FACTORY_RE = /^create[A-Z][A-Za-z0-9]*(?:Manager|Service|Pool|Registry|Hub|Store|Lock)$/

function parseTs(fileName: string, text: string): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function readServerFile(relPath: string): string {
  return readFileSync(resolve(SERVER_SRC, relPath), 'utf8')
}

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

/** Collect all `create*(Manager|Service|Pool|Registry|Hub|Store|Lock)` calls in a source file. */
export function findStatefulFactoryCalls(fileName: string, text: string): string[] {
  const sf = parseTs(fileName, text)
  const found = new Set<string>()
  visit(sf, (node) => {
    if (!ts.isCallExpression(node)) return
    if (ts.isIdentifier(node.expression) && STATEFUL_FACTORY_RE.test(node.expression.text)) {
      found.add(node.expression.text)
    }
  })
  return [...found].sort()
}

/** Extract the text of every `*.addHook('onClose', <fn>)` callback in a source file. */
export function extractOnCloseHookBodies(fileName: string, text: string): string[] {
  const sf = parseTs(fileName, text)
  const bodies: string[] = []
  visit(sf, (node) => {
    if (!ts.isCallExpression(node)) return
    if (!ts.isPropertyAccessExpression(node.expression)) return
    if (node.expression.name.text !== 'addHook') return
    const [hookArg, handlerArg] = node.arguments
    if (!hookArg || !handlerArg) return
    if (ts.isStringLiteral(hookArg) && hookArg.text === 'onClose') {
      bodies.push(handlerArg.getText(sf))
    }
  })
  return bodies
}

/** Extract the text of `varName = <expr>` assignments in a source file (e.g. `stopRemoteAccess = ...`). */
export function extractAssignedCallbackBodies(
  fileName: string,
  text: string,
  varName: string,
): string[] {
  const sf = parseTs(fileName, text)
  const bodies: string[] = []
  visit(sf, (node) => {
    if (!ts.isBinaryExpression(node)) return
    if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return
    if (ts.isIdentifier(node.left) && node.left.text === varName) {
      bodies.push(node.right.getText(sf))
    }
  })
  return bodies
}

/** Extract a named property value from a specific function call's options object (e.g. `beforeRestore` in `registerBackupRoutes`). */
export function extractCallOptionProperty(
  fileName: string,
  text: string,
  calleeName: string,
  propName: string,
): string | null {
  const sf = parseTs(fileName, text)
  let result: string | null = null
  visit(sf, (node) => {
    if (result !== null || !ts.isCallExpression(node)) return
    if (!ts.isIdentifier(node.expression) || node.expression.text !== calleeName) return
    for (const arg of node.arguments) {
      if (!ts.isObjectLiteralExpression(arg)) continue
      for (const prop of arg.properties) {
        if (ts.isPropertyAssignment(prop) && propertyNameText(prop.name) === propName) {
          result = prop.initializer.getText(sf)
          return
        }
      }
    }
  })
  return result
}

/** Extract a named variable initializer (e.g. `const memberOffboarding = { ... }`). */
export function extractVariableInitializer(
  fileName: string,
  text: string,
  varName: string,
): string | null {
  const sf = parseTs(fileName, text)
  let result: string | null = null
  visit(sf, (node) => {
    if (result !== null || !ts.isVariableDeclaration(node)) return
    if (ts.isIdentifier(node.name) && node.name.text === varName && node.initializer) {
      result = node.initializer.getText(sf)
    }
  })
  return result
}

/** Extract a named function declaration body text (e.g. `offboardLiveMemberWork`). */
export function extractFunctionBody(
  fileName: string,
  text: string,
  fnName: string,
): string | null {
  const sf = parseTs(fileName, text)
  let result: string | null = null
  visit(sf, (node) => {
    if (result !== null || !ts.isFunctionDeclaration(node)) return
    if (node.name?.text === fnName && node.body) {
      result = node.body.getText(sf)
    }
  })
  return result
}

/** Collect all property-call expressions (`obj.method`) invoked inside an AST snippet. */
function collectMemberCalls(snippet: string): string[] {
  const sf = parseTs('snippet.ts', snippet)
  const calls: string[] = []
  visit(sf, (node) => {
    if (!ts.isCallExpression(node)) return
    if (ts.isPropertyAccessExpression(node.expression)) {
      calls.push(node.expression.getText(sf))
    } else if (ts.isIdentifier(node.expression)) {
      calls.push(node.expression.text)
    }
  })
  return calls
}

export interface LifecycleAuditInput {
  appSource: string
  memberCleanupSource: string
  ephemeralRouteSource: string
  hostedMcpRunnerSource: string
  mcpRouteSource: string
  connectorProxyRouteSource: string
}

export function auditLifecycleContracts(input: LifecycleAuditInput): string[] {
  const violations: string[] = []

  // 1. Every stateful factory created in app.ts must be in the audited catalog.
  const factories = findStatefulFactoryCalls('app.ts', input.appSource)
  for (const factory of factories) {
    if (!KNOWN_APP_STATEFUL_FACTORIES.has(factory)) {
      violations.push(
        `app.ts instantiates undocumented stateful factory ${factory}(); wire its onClose/beforeRestore/offboardLiveMemberWork cleanup and add it to KNOWN_APP_STATEFUL_FACTORIES`,
      )
    }
  }
  for (const known of KNOWN_APP_STATEFUL_FACTORIES) {
    if (!factories.includes(known)) {
      violations.push(
        `KNOWN_APP_STATEFUL_FACTORIES contains stale entry ${known} not found in app.ts; remove it to keep the ratchet tight`,
      )
    }
  }

  // 2. onClose hooks must tear down remoteAccess, agentBrowser, acpSessionPool, ephemeral, and hostedMcp.
  const appCloseText = extractOnCloseHookBodies('app.ts', input.appSource).join('\n')
  const stopRemoteAccessBody = extractAssignedCallbackBodies('app.ts', input.appSource, 'stopRemoteAccess').join('\n')
  const stopAgentBrowserBody = extractAssignedCallbackBodies('app.ts', input.appSource, 'stopAgentBrowser').join('\n')

  if (!appCloseText.includes('stopRemoteAccess') || !stopRemoteAccessBody.includes('remoteAccess.dispose')) {
    violations.push('onClose in app.ts must dispose remoteAccess via stopRemoteAccess -> remoteAccess.dispose()')
  }
  if (!appCloseText.includes('stopAgentBrowser') || !stopAgentBrowserBody.includes('agentBrowser.disposeAll')) {
    violations.push('onClose in app.ts must dispose agentBrowser via stopAgentBrowser -> agentBrowser.disposeAll()')
  }
  if (!appCloseText.includes('acpSessionPool.close')) {
    violations.push('onClose in app.ts must close acpSessionPool via acpSessionPool.close()')
  }
  if (!appCloseText.includes('nodeTunnels.disposeAll')) {
    violations.push('onClose in app.ts must dispose nodeTunnels via nodeTunnels.disposeAll()')
  }
  const stopScheduledTaskRetriesBody = extractAssignedCallbackBodies(
    'app.ts',
    input.appSource,
    'stopScheduledTaskRetries',
  ).join('\n')
  if (
    !appCloseText.includes('stopScheduledTaskRetries') ||
    !stopScheduledTaskRetriesBody.includes('scheduledTaskRetries.stop')
  ) {
    violations.push(
      'onClose in app.ts must stop scheduledTaskRetries via stopScheduledTaskRetries -> scheduledTaskRetries.stop()',
    )
  }

  const ephemeralCloseText = extractOnCloseHookBodies('routes/ephemeral.ts', input.ephemeralRouteSource).join('\n')
  if (!ephemeralCloseText.includes('disposeSession')) {
    violations.push('routes/ephemeral.ts must register an onClose hook disposing all ephemeral sessions')
  }

  const hostedCloseHookBody = extractFunctionBody(
    'hosted-mcp-runner.ts',
    input.hostedMcpRunnerSource,
    'registerHostedMcpCloseHook',
  )
  const hostedCloseText = hostedCloseHookBody
    ? extractOnCloseHookBodies('hosted-mcp-runner.ts', hostedCloseHookBody).join('\n')
    : ''
  if (!hostedCloseText.includes('disposeAll')) {
    violations.push('hosted-mcp-runner.ts registerHostedMcpCloseHook() must add an onClose hook calling disposeAll()')
  }
  if (
    !input.mcpRouteSource.includes('registerHostedMcpCloseHook') ||
    !input.connectorProxyRouteSource.includes('registerHostedMcpCloseHook')
  ) {
    violations.push(
      'routes/mcp.ts and routes/connector-mcp-proxy.ts must invoke registerHostedMcpCloseHook(app, db)',
    )
  }

  // 3. beforeRestore in app.ts must drain ALL 5 stateful managers (in both passes for persistent pools).
  const beforeRestoreBody = extractCallOptionProperty(
    'app.ts',
    input.appSource,
    'registerBackupRoutes',
    'beforeRestore',
  )
  if (!beforeRestoreBody) {
    violations.push('app.ts registerBackupRoutes() must provide a beforeRestore cleanup hook')
  } else {
    const calls = collectMemberCalls(beforeRestoreBody)
    const countMatching = (pattern: RegExp) => calls.filter((c) => pattern.test(c)).length

    if (countMatching(/\bremoteAccess\.stop$/) < 2) {
      violations.push('beforeRestore in app.ts must stop remoteAccess in both drain passes')
    }
    if (countMatching(/\bnodeTunnels\.closeAllConnections$/) < 2) {
      violations.push('beforeRestore in app.ts must close all nodeTunnels connections in both drain passes')
    }
    if (countMatching(/\bagentBrowser\.closeAllSessions$/) < 2) {
      violations.push('beforeRestore in app.ts must close all agentBrowser sessions in both drain passes')
    }
    if (countMatching(/\bephemeral\.disposeAllSessions$/) < 1) {
      violations.push('beforeRestore in app.ts must dispose all ephemeral sessions via ephemeral.disposeAllSessions()')
    }
    if (countMatching(/\bacpSessionPool\.disposeAll$/) < 2) {
      violations.push('beforeRestore in app.ts must dispose acpSessionPool in both drain passes')
    }
    if (countMatching(/getSharedHostedMcpManager\(db\)\.disposeAll$/) < 2) {
      violations.push(
        'beforeRestore in app.ts must dispose hosted MCP workers via getSharedHostedMcpManager(db).disposeAll() in both drain passes',
      )
    }
    if (countMatching(/\bruns\.cancelAll$/) < 1) {
      violations.push('beforeRestore in app.ts must cancel live runs via runs.cancelAll()')
    }
    if (countMatching(/\bscheduledTaskRetries\.clearAll$/) < 2) {
      violations.push('beforeRestore in app.ts must clear scheduledTaskRetries in both drain passes')
    }
  }

  // 4. Member offboarding (app.ts memberOffboarding + member-cleanup.ts offboardLiveMemberWork).
  const memberOffboardingInit = extractVariableInitializer('app.ts', input.appSource, 'memberOffboarding')
  if (!memberOffboardingInit) {
    violations.push('app.ts must construct a shared memberOffboarding object for member removal and SCIM')
  } else {
    if (!memberOffboardingInit.includes('getSharedHostedMcpManager(db).evictUser')) {
      violations.push(
        'app.ts memberOffboarding must wire evictHostedMcpForUser -> getSharedHostedMcpManager(db).evictUser',
      )
    }
    if (!memberOffboardingInit.includes('nodeTunnels.disconnectUser')) {
      violations.push(
        'app.ts memberOffboarding must wire disconnectNodeTunnelsForUser -> nodeTunnels.disconnectUser',
      )
    }
    if (!memberOffboardingInit.includes('agentBrowser.closeSessionsForUser')) {
      violations.push('app.ts memberOffboarding must close agentBrowser sessions for the offboarded user')
    }
    if (!memberOffboardingInit.includes('ephemeral.disposeSessionsForUser')) {
      violations.push('app.ts memberOffboarding must dispose ephemeral sessions for the offboarded user')
    }
    if (!memberOffboardingInit.includes('acpSessionPool')) {
      violations.push('app.ts memberOffboarding must pass acpSessionPool for per-user disposal')
    }
    if (!memberOffboardingInit.includes('scheduledTaskRetries.cancelForUser')) {
      violations.push(
        'app.ts memberOffboarding must wire cancelScheduledTaskRetriesForUser -> scheduledTaskRetries.cancelForUser',
      )
    }
  }

  if (
    !input.appSource.includes('registerMemberRoutes(instance, db, memberOffboarding)') ||
    !input.appSource.includes('registerScimRoutes(instance, db, memberOffboarding)')
  ) {
    violations.push(
      'app.ts must pass memberOffboarding to both registerMemberRoutes and registerScimRoutes',
    )
  }

  const offboardBody = extractFunctionBody(
    'member-cleanup.ts',
    input.memberCleanupSource,
    'offboardLiveMemberWork',
  )
  if (!offboardBody) {
    violations.push('member-cleanup.ts must export offboardLiveMemberWork()')
  } else {
    if (!offboardBody.includes('evictHostedMcpForUser')) {
      violations.push('offboardLiveMemberWork() must call deps.evictHostedMcpForUser')
    }
    if (!offboardBody.includes('disconnectNodeTunnelsForUser')) {
      violations.push('offboardLiveMemberWork() must call deps.disconnectNodeTunnelsForUser')
    }
    if (!offboardBody.includes('disposeSessionsForUser')) {
      violations.push('offboardLiveMemberWork() must call deps.ephemeral.disposeSessionsForUser')
    }
    if (!offboardBody.includes('disposeForUser')) {
      violations.push('offboardLiveMemberWork() must call deps.acpSessionPool.disposeForUser')
    }
    if (!offboardBody.includes('cancelForUser')) {
      violations.push('offboardLiveMemberWork() must call deps.runs.cancelForUser')
    }
    if (!offboardBody.includes('cancelScheduledTaskRetriesForUser')) {
      violations.push('offboardLiveMemberWork() must call deps.cancelScheduledTaskRetriesForUser')
    }
  }

  return violations
}

function loadRealLifecycleInputs(): LifecycleAuditInput {
  return {
    appSource: readServerFile('app.ts'),
    memberCleanupSource: readServerFile('member-cleanup.ts'),
    ephemeralRouteSource: readServerFile('routes/ephemeral.ts'),
    hostedMcpRunnerSource: readServerFile('hosted-mcp-runner.ts'),
    mcpRouteSource: readServerFile('routes/mcp.ts'),
    connectorProxyRouteSource: readServerFile('routes/connector-mcp-proxy.ts'),
  }
}

describe('Stateful runtime lifecycle hooks contract', () => {
  it('wires onClose, beforeRestore, and offboardLiveMemberWork for every registered runtime manager', () => {
    const violations = auditLifecycleContracts(loadRealLifecycleInputs())
    expect(violations).toEqual([])
  })

  it('fails immediately when a manager is dropped from onClose, beforeRestore, or member offboarding', () => {
    const baseline = loadRealLifecycleInputs()

    const missingRemoteRestore = auditLifecycleContracts({
      ...baseline,
      appSource: baseline.appSource.replaceAll('remoteAccess.stop()', 'Promise.resolve()'),
    })
    expect(missingRemoteRestore.some((v) => v.includes('beforeRestore') && v.includes('remoteAccess'))).toBe(
      true,
    )

    const missingTunnelRestore = auditLifecycleContracts({
      ...baseline,
      appSource: baseline.appSource.replaceAll(
        "nodeTunnels.closeAllConnections(1001, 'backup restore')",
        'undefined',
      ),
    })
    expect(missingTunnelRestore.some((v) => v.includes('beforeRestore') && v.includes('nodeTunnels'))).toBe(
      true,
    )

    const missingHostedEvict = auditLifecycleContracts({
      ...baseline,
      memberCleanupSource: baseline.memberCleanupSource.replaceAll(
        'deps.evictHostedMcpForUser?.(orgId, userId)',
        '// removed',
      ),
    })
    expect(missingHostedEvict.some((v) => v.includes('evictHostedMcpForUser'))).toBe(true)

    const missingAgentBrowserClose = auditLifecycleContracts({
      ...baseline,
      appSource: baseline.appSource.replaceAll('agentBrowser.disposeAll()', 'Promise.resolve()'),
    })
    expect(
      missingAgentBrowserClose.some((v) => v.includes('onClose') && v.includes('agentBrowser')),
    ).toBe(true)

    const undocumentedManager = auditLifecycleContracts({
      ...baseline,
      appSource: `${baseline.appSource}\nfunction demo() { const m = createRogueSessionManager(); return m }\n`,
    })
    expect(undocumentedManager.some((v) => v.includes('createRogueSessionManager'))).toBe(true)
  })
})
