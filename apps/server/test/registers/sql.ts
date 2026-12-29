/**
 * The SQL owner-predicate guard: the part of slice 23 that actually catches
 * a forgotten predicate.
 *
 * Every read and write the server issues — SELECT, WITH, INSERT ... SELECT,
 * UPDATE, DELETE, and statements that RETURN rows — has to prove,
 * mechanically, that each sensitive table in it is scoped to its owner, or
 * the query needs a fingerprinted exception a reviewer can argue with. Deny
 * by default is the whole design. A guard
 * that only flags shapes someone already thought of would have missed the
 * original bug, which wasn't a wrong check but an absent one: devices queried
 * by org alone, in code that looked perfectly reasonable.
 *
 * What "prove" means here, and where it stops:
 *
 * - Scopes are isolated: UNION / UNION ALL / INTERSECT / EXCEPT branches and
 *   subqueries each get their own alias and predicate scope, with no alias
 *   pooling across siblings or leaking from a subquery into its parent.
 * - The resolver follows the SQL-building shapes the codebase uses:
 *   constants (including imported ones like RICH_ARTIFACT_FROM), local
 *   strings and ternaries, clause arrays built with unconditional pushes
 *   before the query and joined in order, small local functions such as
 *   fromClause and projectSelectSql, and placeholder/column lists. A
 *   conditional push, a push after the query, or a push inside an uncalled
 *   callback never counts. SQL comments (-- and block comments) are stripped
 *   before parsing, shape overflow throws instead of silently truncating,
 *   and database receivers other than `db`/`tx` fail closed.
 * - Parameters carry real provenance, never name-based trust. Gates
 *   (`loadDeviceForUse`, `requireVisibleConversationRow`, etc.) and session
 *   sources (`requireSession`, etc.) resolve to their defining file via
 *   imports/exports. Helper parameters (`userId`, `input.userId`, etc.) earn
 *   trust only by checking every call site in the source set. Row fields
 *   count only on rows returned by a real gate or a database query. Gated
 *   ids scope only their matching table and column.
 * - Joins propagate scope in the directions that are actually safe: a child
 *   of a scoped parent, and the parent a scoped row points at. A LEFT JOIN
 *   ... ON clause never filters the left table and never propagates scope
 *   back to it.
 * - An OR is accepted only in the recognised, anchored visibility shapes —
 *   creator-or-sharee (with no OR inside the sharee EXISTS), workspace
 *   owner-or-shared (workspaces only, never orphan devices), the artifact
 *   three-way, private-or-project prompts (exact 2-arm shape), and sharee-
 *   only EXISTS. Any other OR, `OR 1=1` included, contributes no proof.
 * - Helpers that take a parent id (`AUTHORIZED_PARENT_HELPERS`) and helpers
 *   that rely on caller post-checks (`POST_CHECK_HELPERS`) have their call
 *   sites checked across the codebase.
 *
 * OUT OF SCOPE — READ THIS PLAINLY:
 * `INSERT ... VALUES` without `RETURNING` or `SELECT`, and DDL (`CREATE`,
 * `ALTER`, `DROP`), remain OUT OF SCOPE of this guard. In-memory state —
 * ephemeral sessions, run registries, computer-use grants, parked
 * screenshots — never reaches SQL at all, so its isolation rests on the route
 * manifest and adversarial tests.
 */
import { createHash } from 'node:crypto'
import { DATA_OWNERS, type DataOwner } from '../../src/data-owners.js'
import {
  callsIn,
  eachNode,
  enclosingFunction,
  lineOf,
  resolveFunction,
  ts,
  type FunctionNode,
  type SourceFileInfo,
  type SourceSet,
} from './source.js'

export type ProvenanceKind = 'user' | 'org' | 'gated' | 'untrusted'
export interface Provenance {
  kind: ProvenanceKind
  /** Why, in words an error message can use ('session.user.id', 'gate:conversations'). */
  detail: string
  /** For `kind === 'gated'`, the table whose id this value vouches for (or '__minted__'). */
  table?: string
}

export interface SqlQuery {
  file: string
  line: number
  /** Enclosing named function, or 'GET /api/...' for a route handler. */
  functionName: string
  method: string
  /** Every statically possible shape; each one has to pass on its own. */
  variants: string[]
  /** Placeholder ('$1', '$9001') to where its value came from. */
  params: Map<string, Provenance>
  /** Enclosing function source, so post-check exceptions can name their comparison. */
  functionText: string
}

export interface SqlFinding {
  query: SqlQuery
  table: string
  /** Short hash of the normalized SQL; changing the query (including literals) invalidates its exception. */
  fingerprint: string
  reason: string
}

export const CLOSED_LIST_TABLE = '__closed_list__'
export const MAX_SQL_VARIANTS = 32

export interface GateSpec {
  file: string
  name: string
  table: string
  /** For wrapper gates returning `{ device, userId, orgId }`, the property holding the gated row. */
  rowProperty?: string
}

/**
 * Gates whose returned row proves the caller may reach that object.
 * Resolved strictly by defining file and function name — a local fake with
 * the same name in another file is never a gate.
 */
export const GATE_SPECS: readonly GateSpec[] = [
  { file: 'routes/conversations.ts', name: 'requireVisibleConversationRow', table: 'conversations' },
  { file: 'routes/conversations.ts', name: 'requireCreatorConversationRow', table: 'conversations' },
  { file: 'routes/conversations.ts', name: 'findVisibleConversationRow', table: 'conversations' },
  { file: 'device-access.ts', name: 'loadDeviceForUse', table: 'devices' },
  { file: 'device-access.ts', name: 'loadOwnedDeviceRow', table: 'devices' },
  { file: 'routes/desktop.ts', name: 'requireDesktopDevice', table: 'devices', rowProperty: 'device' },
  { file: 'routes/desktop-stream.ts', name: 'requireDesktopStreamDevice', table: 'devices', rowProperty: 'device' },
  { file: 'routes/browser.ts', name: 'requireBrowserDevice', table: 'devices', rowProperty: 'device' },
  { file: 'routes/devices.ts', name: 'requireOpenTerminalDevice', table: 'devices', rowProperty: 'device' },
  { file: 'routes/terminal.ts', name: 'requireDevice', table: 'devices', rowProperty: 'device' },
  { file: 'routes/providers.ts', name: 'loadDeliveryDevice', table: 'devices' },
  { file: 'routes/mcp.ts', name: 'loadMcpDevice', table: 'devices' },
  { file: 'routes/local-providers.ts', name: 'loadDevice', table: 'devices' },
  { file: 'routes/scheduled-tasks.ts', name: 'requireTask', table: 'scheduled_tasks' },
  { file: 'routes/artifacts.ts', name: 'requireOwnedArtifactRow', table: 'rich_artifacts' },
  { file: 'routes/artifacts.ts', name: 'requireVisibleArtifactRow', table: 'rich_artifacts' },
  { file: 'routes/artifacts.ts', name: 'requireSharedArtifactRow', table: 'rich_artifacts' },
  { file: 'rich-artifacts.ts', name: 'getRichArtifactRowByShareToken', table: 'rich_artifacts' },
  { file: 'routes/projects.ts', name: 'requireProjectRow', table: 'projects' },
  { file: 'routes/projects.ts', name: 'findProjectRow', table: 'projects' },
  { file: 'routes/memories.ts', name: 'requireOwnedMemory', table: 'user_memories' },
  { file: 'routes/research.ts', name: 'requireOwnedResearchRun', table: 'research_runs' },
  { file: 'routes/prompts.ts', name: 'requireUserPromptRow', table: 'saved_prompts' },
  { file: 'routes/prompts.ts', name: 'requireProjectPromptRow', table: 'saved_prompts' },
  { file: 'routes/task-webhooks.ts', name: 'ownTask', table: 'scheduled_tasks' },
  // Proves the task's webhook secret before returning its row.
  { file: 'routes/task-webhooks.ts', name: 'authenticateDelivery', table: 'scheduled_tasks' },
  // Proves a live personal API token before returning its row.
  { file: 'routes/outside-access.ts', name: 'authenticate', table: 'api_tokens' },
  { file: 'routes/workspaces.ts', name: 'loadWorkspaceForWrite', table: 'workspaces' },
  { file: 'routes/workspaces.ts', name: 'loadOpenableWorkspace', table: 'workspaces' },
  { file: 'routes/provision.ts', name: 'requireProvisionedInstance', table: 'workspaces' },
]

export const GATES_BY_KEY: ReadonlyMap<string, GateSpec> = new Map(
  GATE_SPECS.map((g) => [`${g.file}:${g.name}`, g]),
)

/** Session-producing functions, resolved strictly by defining file and name. */
export const SESSION_SOURCES: ReadonlySet<string> = new Set([
  'tenancy.ts:requireSession',
  'tenancy.ts:getSessionFromRequest',
  'settings.ts:requireInstanceAdmin',
  'fresh-reauth.ts:requireFreshReauthentication',
  'auth.ts:getSessionUser',
])

/** Auth helpers whose `.orgId` property is an authenticated org id. */
const ORG_AUTH_SOURCES: ReadonlySet<string> = new Set([
  'routes/scim.ts:requireScimAuth',
])

/** Check if an expression is `registry.resolveGrant(...)` in `routes/computer-use.ts` (computer-use grant). */
function isComputerUseGrantExpr(ctx: Context, expr: ts.Expression): boolean {
  if (ctx.file.rel !== 'routes/computer-use.ts') return false
  const inner = unwrap(expr)
  if (ts.isConditionalExpression(inner)) {
    if (isNullOrUndefinedLiteral(inner.whenFalse)) return isComputerUseGrantExpr(ctx, inner.whenTrue)
    if (isNullOrUndefinedLiteral(inner.whenTrue)) return isComputerUseGrantExpr(ctx, inner.whenFalse)
    return false
  }
  return (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    inner.expression.name.text === 'resolveGrant'
  )
}

/** Check if an expression is `resolveWebSearchGrant(...)` in `routes/web-search.ts` (run-scoped web-search grant). */
function isWebSearchGrantExpr(ctx: Context, expr: ts.Expression): boolean {
  if (ctx.file.rel !== 'routes/web-search.ts') return false
  const inner = unwrap(expr)
  if (ts.isConditionalExpression(inner)) {
    if (isNullOrUndefinedLiteral(inner.whenFalse)) return isWebSearchGrantExpr(ctx, inner.whenTrue)
    if (isNullOrUndefinedLiteral(inner.whenTrue)) return isWebSearchGrantExpr(ctx, inner.whenFalse)
    return false
  }
  return (
    ts.isCallExpression(inner) &&
    ts.isIdentifier(inner.expression) &&
    inner.expression.text === 'resolveWebSearchGrant'
  )
}

/** Check if an expression is `registry.resolveGrant(...)` in `routes/cad.ts` (run-scoped CAD MCP grant). */
function isCadMcpGrantExpr(ctx: Context, expr: ts.Expression): boolean {
  if (ctx.file.rel !== 'routes/cad.ts') return false
  const inner = unwrap(expr)
  if (ts.isConditionalExpression(inner)) {
    if (isNullOrUndefinedLiteral(inner.whenFalse)) return isCadMcpGrantExpr(ctx, inner.whenTrue)
    if (isNullOrUndefinedLiteral(inner.whenTrue)) return isCadMcpGrantExpr(ctx, inner.whenFalse)
    return false
  }
  return (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    inner.expression.name.text === 'resolveGrant'
  )
}

/** Helpers returning org ids for an authenticated user (checked against arg 1). */
const USER_ORG_ID_SOURCES: ReadonlySet<string> = new Set([
  'routes/activity.ts:userOrgIds',
  'routes/search.ts:userOrgIds',
])

/** Helpers that mint fresh primary-key ids locally. */
const ID_MINTERS: ReadonlySet<string> = new Set([
  'db.ts:newId',
  'node:crypto:randomUUID',
])

const FK_COLUMN_TABLES: Readonly<Record<string, string>> = {
  conversation_id: 'conversations',
  device_id: 'devices',
  project_id: 'projects',
  task_id: 'scheduled_tasks',
  artifact_id: 'rich_artifacts',
  checkpoint_id: 'checkpoints',
  group_id: 'scim_groups',
  workspace_id: 'workspaces',
  run_id: 'research_runs',
  memory_id: 'user_memories',
  prompt_id: 'saved_prompts',
}

/* ------------------------------------------------------------------------- */
/* AST & call-graph helpers (local to sql.ts so source.ts stays untouched)    */
/* ------------------------------------------------------------------------- */

type AnyFn = FunctionNode | ts.MethodDeclaration

function isFunctionLike(node: ts.Node): node is AnyFn {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node)
  )
}

/**
 * Walk a function's own statements/expressions WITHOUT recursing into nested
 * functions, arrow callbacks, or methods. Pushes or declarations inside an
 * uncalled callback never leak into the enclosing function.
 */
function walkOwnBody(fn: ts.Node, visit: (node: ts.Node) => void): void {
  const step = (node: ts.Node): void => {
    if (node !== fn && (isFunctionLike(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))) {
      return
    }
    visit(node)
    node.forEachChild(step)
  }
  step(fn)
}

function enclosingFunctionsOf(node: ts.Node): AnyFn[] {
  const out: AnyFn[] = []
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (isFunctionLike(current)) out.push(current)
    current = current.parent
  }
  return out
}

function ownFunctionName(fn: AnyFn): string | undefined {
  if (ts.isFunctionDeclaration(fn) && fn.name) return fn.name.text
  if (ts.isMethodDeclaration(fn) && fn.name) return fn.name.getText()
  if (
    (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
    fn.parent &&
    ts.isVariableDeclaration(fn.parent) &&
    ts.isIdentifier(fn.parent.name)
  ) {
    return fn.parent.name.text
  }
  return undefined
}

/** Resolve an imported name through `file.imports`, including external modules like `node:crypto`. */
function resolveImportSpec(
  file: SourceFileInfo,
  name: string,
): { file: string; name: string } | undefined {
  const rel = file.imports.get(name)
  if (rel) return rel
  // Also check non-relative imports (e.g. `import { randomUUID } from 'node:crypto'`)
  for (const stmt of file.sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings) &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      for (const el of stmt.importClause.namedBindings.elements) {
        if (el.name.text === name) {
          return { file: stmt.moduleSpecifier.text, name: (el.propertyName ?? el.name).text }
        }
      }
    }
  }
  return undefined
}

/**
 * Resolve a called identifier to its defining `{ file, name, node? }`.
 * Local function/variable bindings in enclosing scopes shadow imports, so a
 * local fake `function loadDeviceForUse()` resolves to the current file and
 * never impersonates `device-access.ts:loadDeviceForUse`.
 */
function resolveCallee(
  set: SourceSet,
  file: SourceFileInfo,
  name: string,
  enclosing: readonly AnyFn[],
): { file: string; name: string; node?: FunctionNode } | undefined {
  // Check local function/const declarations inside enclosing functions first.
  for (const fn of enclosing) {
    let shadowed: FunctionNode | 'non-fn' | undefined
    walkOwnBody(fn, (child) => {
      if (shadowed) return
      if (child !== fn && ts.isFunctionDeclaration(child) && child.name?.text === name) {
        shadowed = child
      } else if (ts.isVariableDeclaration(child) && ts.isIdentifier(child.name) && child.name.text === name) {
        if (child.initializer && (ts.isArrowFunction(child.initializer) || ts.isFunctionExpression(child.initializer))) {
          shadowed = child.initializer
        } else {
          shadowed = 'non-fn'
        }
      }
    })
    if (shadowed === 'non-fn') return { file: file.rel, name }
    if (shadowed) return { file: file.rel, name, node: shadowed }
    // Parameter shadowing
    for (const p of fn.parameters) {
      if (ts.isIdentifier(p.name) && p.name.text === name) return { file: file.rel, name }
    }
  }
  const resolved = resolveFunction(set, file, name)
  if (resolved) return resolved
  const imp = resolveImportSpec(file, name)
  if (imp) {
    const targetFile = set.files.get(imp.file)
    const targetFn = targetFile?.functions.get(imp.name)
    return { file: imp.file, name: imp.name, node: targetFn }
  }
  return undefined
}

interface IndexedCall {
  file: SourceFileInfo
  node: ts.CallExpression
}

const CALL_INDEX_CACHE = new WeakMap<SourceSet, Map<string, IndexedCall[]>>()

function callIndexFor(set: SourceSet): Map<string, IndexedCall[]> {
  const cached = CALL_INDEX_CACHE.get(set)
  if (cached) return cached
  const index = new Map<string, IndexedCall[]>()
  for (const file of set.files.values()) {
    eachNode(file.sf, (node) => {
      if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return
      const target = resolveCallee(set, file, node.expression.text, enclosingFunctionsOf(node))
      if (!target) return
      const key = `${target.file}:${target.name}`
      let list = index.get(key)
      if (!list) {
        list = []
        index.set(key, list)
      }
      list.push({ file, node })
    })
  }
  CALL_INDEX_CACHE.set(set, index)
  return index
}

/* ------------------------------------------------------------------------- */
/* Extraction context                                                         */
/* ------------------------------------------------------------------------- */

interface Context {
  set: SourceSet
  file: SourceFileInfo
  queryPos: number
  enclosing: AnyFn[]
  /** Local variable initializers visible before `queryPos`. */
  locals: Map<string, ts.Expression>
  /** `for (const row of iterable)` loop bindings visible at `queryPos`. */
  forOfVars: Map<string, ts.Expression>
  /** Destructured locals: name to the initializer expression and property name. */
  destructured: Map<string, { source: ts.Expression; property: string }>
  /** Parameter names of every enclosing function. */
  parameters: Set<string>
  /** Bound arguments when inlining a small SQL-building function. */
  bindings: Map<string, ts.Expression | undefined>
  /** Push calls in enclosing functions, in source order. */
  pushes: Array<{ array: string; arg: ts.Expression; conditional: boolean; pos: number }>
  /** Assignments (`=`, `+=`, etc.) to local variables before `queryPos`, in source order. */
  localAssignments: Map<string, Array<{ op: ts.SyntaxKind; expr: ts.Expression; conditional: boolean; pos: number }>>
  /** Local variables reassigned or compound-assigned before `queryPos` (`=`, `+=`, `++`, etc.). */
  mutatedLocals: Set<string>
  /** Array locals mutated via index write or mutating method (`.splice`, `.pop`, etc.) before `queryPos`. */
  mutatedArrays: Set<string>
  /** Dynamic placeholders minted for `${params.length}` and placeholder lists. */
  dynamic: Map<string, ts.Expression | undefined>
  depth: number
}

const MUTATING_ARRAY_METHODS = new Set([
  'splice',
  'pop',
  'shift',
  'unshift',
  'reverse',
  'sort',
  'fill',
  'copyWithin',
])

function isAssignmentOperatorKind(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken ||
    kind === ts.SyntaxKind.AsteriskEqualsToken ||
    kind === ts.SyntaxKind.SlashEqualsToken ||
    kind === ts.SyntaxKind.PercentEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken
  )
}

const isConditional = (node: ts.Node, stop: ts.Node): boolean => {
  let current: ts.Node | undefined = node.parent
  while (current && current !== stop) {
    if (
      ts.isIfStatement(current) ||
      ts.isForStatement(current) ||
      ts.isForOfStatement(current) ||
      ts.isForInStatement(current) ||
      ts.isWhileStatement(current) ||
      ts.isDoStatement(current) ||
      ts.isConditionalExpression(current) ||
      ts.isCaseClause(current) ||
      ts.isCatchClause(current)
    ) {
      return true
    }
    if (
      ts.isBinaryExpression(current) &&
      (current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        current.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        current.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return true
    }
    current = current.parent
  }
  return false
}

function contextFor(set: SourceSet, file: SourceFileInfo, node: ts.Node): Context {
  const queryPos = node.getStart()
  const locals = new Map<string, ts.Expression>()
  const forOfVars = new Map<string, ts.Expression>()
  const destructured = new Map<string, { source: ts.Expression; property: string }>()
  const parameters = new Set<string>()
  const pushes: Context['pushes'] = []
  const localAssignments: Context['localAssignments'] = new Map()
  const mutatedLocals = new Set<string>()
  const mutatedArrays = new Set<string>()
  const enclosing = enclosingFunctionsOf(node)

  for (const fn of enclosing) {
    for (const param of fn.parameters) {
      if (ts.isIdentifier(param.name)) parameters.add(param.name.text)
      else {
        for (const el of param.name.elements) {
          if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) parameters.add(el.name.text)
        }
      }
    }
  }

  // Record enclosing `for (const row of rows)` iterables.
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isForOfStatement(cur) && ts.isVariableDeclarationList(cur.initializer)) {
      const decl = cur.initializer.declarations[0]
      if (decl && ts.isIdentifier(decl.name) && !forOfVars.has(decl.name.text)) {
        forOfVars.set(decl.name.text, cur.expression)
      }
    }
    cur = cur.parent
  }

  // Innermost first, so a handler's local shadows the register function's.
  // Never recurse into nested functions/callbacks, and never pick up declarations
  // or pushes positioned after `queryPos`.
  for (const fn of enclosing) {
    walkOwnBody(fn, (child) => {
      if (ts.isVariableDeclaration(child) && child.initializer && child.getStart() < queryPos) {
        if (ts.isIdentifier(child.name) && !locals.has(child.name.text)) {
          locals.set(child.name.text, child.initializer)
        }
        if (ts.isObjectBindingPattern(child.name)) {
          for (const el of child.name.elements) {
            if (ts.isIdentifier(el.name) && !destructured.has(el.name.text)) {
              destructured.set(el.name.text, {
                source: child.initializer,
                property: (el.propertyName ?? el.name).getText(),
              })
            }
          }
        }
      }
      if (
        ts.isCallExpression(child) &&
        ts.isPropertyAccessExpression(child.expression) &&
        child.expression.name.text === 'push' &&
        ts.isIdentifier(child.expression.expression) &&
        child.arguments[0]
      ) {
        for (const arg of child.arguments) {
          pushes.push({
            array: child.expression.expression.text,
            arg,
            conditional: isConditional(child, fn),
            pos: child.getStart(),
          })
        }
      }
      if (child.getStart() < queryPos) {
        if (
          ts.isCallExpression(child) &&
          ts.isPropertyAccessExpression(child.expression) &&
          MUTATING_ARRAY_METHODS.has(child.expression.name.text) &&
          ts.isIdentifier(child.expression.expression)
        ) {
          mutatedArrays.add(child.expression.expression.text)
        }
        if (ts.isBinaryExpression(child) && isAssignmentOperatorKind(child.operatorToken.kind)) {
          if (ts.isIdentifier(child.left)) {
            const name = child.left.text
            mutatedLocals.add(name)
            let list = localAssignments.get(name)
            if (!list) {
              list = []
              localAssignments.set(name, list)
            }
            list.push({
              op: child.operatorToken.kind,
              expr: child.right,
              conditional: isConditional(child, fn),
              pos: child.getStart(),
            })
          } else if (ts.isElementAccessExpression(child.left) && ts.isIdentifier(child.left.expression)) {
            mutatedArrays.add(child.left.expression.text)
          }
        }
        if (
          (ts.isPrefixUnaryExpression(child) || ts.isPostfixUnaryExpression(child)) &&
          (child.operator === ts.SyntaxKind.PlusPlusToken || child.operator === ts.SyntaxKind.MinusMinusToken) &&
          ts.isIdentifier(child.operand)
        ) {
          mutatedLocals.add(child.operand.text)
        }
      }
    })
  }
  pushes.sort((a, b) => a.pos - b.pos)
  for (const list of localAssignments.values()) list.sort((a, b) => a.pos - b.pos)
  return {
    set,
    file,
    queryPos,
    enclosing,
    locals,
    forOfVars,
    destructured,
    parameters,
    bindings: new Map(),
    pushes,
    localAssignments,
    mutatedLocals,
    mutatedArrays,
    dynamic: new Map(),
    depth: 0,
  }
}

/* ------------------------------------------------------------------------- */
/* SQL resolution                                                             */
/* ------------------------------------------------------------------------- */

function cartesian(parts: string[][], ctx: Context, node: ts.Node): string[] {
  let out = ['']
  for (const part of parts) {
    out = out.flatMap((prefix) => part.map((piece) => prefix + piece))
    if (out.length > MAX_SQL_VARIANTS) {
      throw new Error(
        `${ctx.file.rel}:${lineOf(ctx.file, node)} expands to more than ${MAX_SQL_VARIANTS} SQL shapes (shape overflow). ` +
          'The SQL owner-predicate guard refuses to truncate shapes silently; split the query or simplify conditional SQL.',
      )
    }
  }
  return out
}

function unresolvable(ctx: Context, node: ts.Node): Error {
  return new Error(
    `${ctx.file.rel}:${lineOf(ctx.file, node)} builds SQL the owner-predicate guard can't read: ${node.getText().slice(0, 120)}\n` +
      'The guard understands constants, local strings and ternaries, clause arrays, small local functions and placeholder lists. ' +
      "Rewrite the query in one of those shapes, or teach test/registers/sql.ts the new one — unreadable SQL doesn't get a pass.",
  )
}

function mintDynamic(ctx: Context, expr: ts.Expression | undefined): string {
  const placeholder = `$${9001 + ctx.dynamic.size}`
  ctx.dynamic.set(placeholder, expr)
  return placeholder
}

/** Resolve a SQL-building expression into every shape it can statically take. */
export function resolveSql(ctx: Context, node: ts.Expression): string[] {
  if (ctx.depth > 10) throw unresolvable(ctx, node)
  const deeper = { ...ctx, depth: ctx.depth + 1 }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text]
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return resolveSql(deeper, node.expression)
  if (ts.isTemplateExpression(node)) {
    const parts: string[][] = [[node.head.text]]
    for (const span of node.templateSpans) {
      parts.push(resolveInterpolation(deeper, span.expression))
      parts.push([span.literal.text])
    }
    return cartesian(parts, ctx, node)
  }
  if (ts.isConditionalExpression(node)) {
    if (ts.isIdentifier(node.condition) && ctx.bindings.has(node.condition.text)) {
      return resolveSql(deeper, ctx.bindings.get(node.condition.text) ? node.whenTrue : node.whenFalse)
    }
    const variants = [...resolveSql(deeper, node.whenTrue), ...resolveSql(deeper, node.whenFalse)]
    if (variants.length > MAX_SQL_VARIANTS) {
      throw new Error(
        `${ctx.file.rel}:${lineOf(ctx.file, node)} expands to more than ${MAX_SQL_VARIANTS} SQL shapes (shape overflow).`,
      )
    }
    return variants
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return cartesian([resolveSql(deeper, node.left), resolveSql(deeper, node.right)], ctx, node)
  }
  if (ts.isIdentifier(node)) {
    if (ctx.bindings.has(node.text)) {
      const bound = ctx.bindings.get(node.text)
      if (!bound) return ['']
      return resolveSql({ ...deeper, bindings: new Map() }, bound)
    }
    const local = ctx.locals.get(node.text)
    if (local && !ts.isArrayLiteralExpression(local)) {
      const assigns = (ctx.localAssignments.get(node.text) ?? []).filter((a) => a.pos < ctx.queryPos)
      if (assigns.length === 0) {
        if (ctx.mutatedLocals.has(node.text)) throw unresolvable(ctx, node)
        return resolveSql(deeper, local)
      }
      let current = resolveSql(deeper, local)
      for (const a of assigns) {
        if (a.op === ts.SyntaxKind.EqualsToken) {
          const rhs = resolveSql(deeper, a.expr)
          current = a.conditional ? [...new Set([...current, ...rhs])] : rhs
        } else if (a.op === ts.SyntaxKind.PlusEqualsToken) {
          const rhs = resolveSql(deeper, a.expr)
          const appended = cartesian([current, rhs], ctx, a.expr)
          current = a.conditional ? [...new Set([...current, ...appended])] : appended
        } else {
          throw unresolvable(ctx, a.expr)
        }
        if (current.length > MAX_SQL_VARIANTS) {
          throw new Error(
            `${ctx.file.rel}:${lineOf(ctx.file, node)} expands to more than ${MAX_SQL_VARIANTS} SQL shapes (shape overflow).`,
          )
        }
      }
      return current
    }
    const top = ctx.file.topVars.get(node.text)
    if (top) return resolveSql(deeper, top)
    const imported = ctx.file.imports.get(node.text)
    const target = imported ? ctx.set.files.get(imported.file) : undefined
    const init = imported && target ? target.topVars.get(imported.name) : undefined
    if (target && init) return resolveSql({ ...deeper, file: target, locals: new Map() }, init)
    throw unresolvable(ctx, node)
  }
  if (ts.isCallExpression(node)) return resolveCall(deeper, node)
  if (ts.isPropertyAccessExpression(node)) {
    // Closed lists only: backup walks describeSchema, cold archive walks its own table list.
    if (
      node.name.text === 'name' &&
      (ctx.file.rel === 'backup.ts' || ctx.file.rel === 'conversation-cold-archive.ts') &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'table'
    ) {
      return [CLOSED_LIST_TABLE]
    }
    if (
      node.name.text === 'select' &&
      ctx.file.rel === 'conversation-cold-archive.ts' &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'table'
    ) {
      return ['']
    }
  }
  throw unresolvable(ctx, node)
}

function resolveInterpolation(ctx: Context, node: ts.Expression): string[] {
  // `${params.length}` right after a params.push(x) is x's placeholder.
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'length' && ts.isIdentifier(node.expression)) {
    const array = node.expression.text
    const before = ctx.pushes.filter((p) => p.array === array && p.pos < node.getStart())
    return [mintDynamic(ctx, before.at(-1)?.arg).slice(1)]
  }
  return resolveSql(ctx, node)
}

/** Check whether a `.map(fn)` callback returns strictly a placeholder (`$${...}`) or quoted column (`"${...}"`). */
function classifyMapJoinCallback(fn: ts.Expression | undefined): 'placeholder' | 'column-list' | undefined {
  if (!fn || (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn))) return undefined
  let expr: ts.Expression | undefined
  if (!ts.isBlock(fn.body)) {
    expr = fn.body as ts.Expression
  } else if (fn.body.statements.length === 1 && ts.isReturnStatement(fn.body.statements[0]!)) {
    expr = fn.body.statements[0]!.expression
  }
  if (!expr) return undefined
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression
  if (!ts.isTemplateExpression(expr) || expr.templateSpans.length !== 1) return undefined
  const head = expr.head.text
  const tail = expr.templateSpans[0]!.literal.text
  if (head === '$' && tail === '') return 'placeholder'
  if (head === '"' && tail === '"') return 'column-list'
  return undefined
}

function resolveCall(ctx: Context, node: ts.CallExpression): string[] {
  if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join') {
    const target = node.expression.expression
    const separator = node.arguments[0] && ts.isStringLiteral(node.arguments[0]) ? node.arguments[0].text : ', '
    if (ts.isIdentifier(target)) {
      if (ctx.mutatedLocals.has(target.text) || ctx.mutatedArrays.has(target.text)) {
        throw unresolvable(ctx, node)
      }
      const init = ctx.locals.get(target.text)
      if (init && ts.isArrayLiteralExpression(init)) {
        const pieces: string[][] = init.elements.map((el) => resolveSql(ctx, el as ts.Expression))
        // Only unconditional pushes BEFORE the query / join call count.
        const cutoff = Math.min(ctx.queryPos, node.getStart())
        for (const push of ctx.pushes.filter((p) => p.array === target.text && !p.conditional && p.pos < cutoff)) {
          pieces.push(resolveSql(ctx, push.arg))
        }
        return cartesian(
          pieces.map((piece, i) => (i === 0 ? piece : piece.map((p) => separator + p))),
          ctx,
          node,
        )
      }
    }
    // Strictly limited `.map(...).join(', ')` shapes: placeholder lists (`$${i + 1}`)
    // or quoted column lists (`"${c}"`), never arbitrary SQL fragments.
    if (
      ts.isCallExpression(target) &&
      ts.isPropertyAccessExpression(target.expression) &&
      target.expression.name.text === 'map' &&
      (separator === ', ' || separator === ',')
    ) {
      const kind = classifyMapJoinCallback(target.arguments[0])
      if (kind === 'placeholder') return [mintDynamic(ctx, undefined)]
      if (kind === 'column-list') return ['*']
      throw unresolvable(ctx, node)
    }
    if (
      ts.isPropertyAccessExpression(target) &&
      (separator === ', ' || separator === ',') &&
      ctx.file.rel === 'conversation-cold-archive.ts' &&
      ts.isIdentifier(target.expression) &&
      target.expression.text === 'table' &&
      target.name.text === 'columns'
    ) {
      return ['*']
    }
    throw unresolvable(ctx, node)
  }
  if (ts.isIdentifier(node.expression)) {
    // Small local SQL functions: fromClause(extraJoin), projectSelectSql('$2').
    const local = ctx.locals.get(node.expression.text)
    const fn =
      local && (ts.isArrowFunction(local) || ts.isFunctionExpression(local))
        ? { file: ctx.file.rel, name: node.expression.text, node: local }
        : resolveFunction(ctx.set, ctx.file, node.expression.text)
    if (fn) {
      const bindings = new Map<string, ts.Expression | undefined>()
      fn.node.parameters.forEach((param, i) => {
        if (ts.isIdentifier(param.name)) {
          bindings.set(param.name.text, node.arguments[i] ?? (param.initializer as ts.Expression | undefined))
        }
      })
      const locals = new Map(ctx.locals)
      let returned: ts.Expression | undefined
      if (fn.node.body && !ts.isBlock(fn.node.body)) returned = fn.node.body as ts.Expression
      else if (fn.node.body) {
        for (const statement of fn.node.body.statements) {
          if (ts.isVariableStatement(statement)) {
            for (const d of statement.declarationList.declarations) {
              if (ts.isIdentifier(d.name) && d.initializer) locals.set(d.name.text, d.initializer)
            }
          }
          if (ts.isReturnStatement(statement) && statement.expression) returned = statement.expression
        }
      }
      if (returned) return resolveSql({ ...ctx, locals, bindings }, returned)
    }
  }
  throw unresolvable(ctx, node)
}

/* ------------------------------------------------------------------------- */
/* Parameter provenance (real, call-site-driven, never name-based)            */
/* ------------------------------------------------------------------------- */

function unwrap(node: ts.Expression): ts.Expression {
  let cur = node
  for (;;) {
    if (
      ts.isAwaitExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur)
    ) {
      cur = cur.expression
    } else {
      return cur
    }
  }
}

function isNullOrUndefinedLiteral(node: ts.Expression): boolean {
  const inner = unwrap(node)
  return (
    inner.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(inner) && inner.text === 'undefined')
  )
}

/** Resolve a gate call strictly by defining file and function name. */
function gateSpecOf(ctx: Context, node: ts.Expression, depth = 0): GateSpec | undefined {
  if (depth > 4) return undefined
  const inner = unwrap(node)
  if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression)) {
    const resolved = resolveCallee(ctx.set, ctx.file, inner.expression.text, ctx.enclosing)
    if (!resolved) return undefined
    return GATES_BY_KEY.get(`${resolved.file}:${resolved.name}`)
  }
  if (ts.isIdentifier(inner)) {
    if (ctx.mutatedLocals.has(inner.text)) return undefined
    const local = ctx.locals.get(inner.text)
    if (local) return gateSpecOf(ctx, local, depth + 1)
    const dest = ctx.destructured.get(inner.text)
    if (dest) {
      const gate = gateSpecOf(ctx, dest.source, depth + 1)
      if (gate && gate.rowProperty === dest.property) return gate
    }
  }
  if (ts.isPropertyAccessExpression(inner)) {
    const gate = gateSpecOf(ctx, inner.expression, depth + 1)
    if (gate && gate.rowProperty === inner.name.text) return gate
  }
  if (ts.isConditionalExpression(inner)) {
    if (isNullOrUndefinedLiteral(inner.whenFalse)) return gateSpecOf(ctx, inner.whenTrue, depth + 1)
    if (isNullOrUndefinedLiteral(inner.whenTrue)) return gateSpecOf(ctx, inner.whenFalse, depth + 1)
    const a = gateSpecOf(ctx, inner.whenTrue, depth + 1)
    const b = gateSpecOf(ctx, inner.whenFalse, depth + 1)
    if (a && b && a.table === b.table) return a
    return undefined
  }
  return undefined
}

/** Check whether an expression came from a real session source (resolved by file+name or call sites). */
function isSessionExpr(ctx: Context, node: ts.Expression, visited: Set<string>, depth = 0): boolean {
  if (depth > 5) return false
  const inner = unwrap(node)
  if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression)) {
    const resolved = resolveCallee(ctx.set, ctx.file, inner.expression.text, ctx.enclosing)
    if (resolved && SESSION_SOURCES.has(`${resolved.file}:${resolved.name}`)) return true
    return false
  }
  if (ts.isIdentifier(inner)) {
    if (ctx.mutatedLocals.has(inner.text)) return false
    const local = ctx.locals.get(inner.text)
    if (local) return isSessionExpr(ctx, local, visited, depth + 1)
    const dest = ctx.destructured.get(inner.text)
    if (dest) {
      if (dest.property === 'session' && (gateSpecOf(ctx, dest.source) || isSessionExpr(ctx, dest.source, visited, depth + 1))) {
        return true
      }
      return false
    }
    const paramOwner = findParameterOwner(ctx, inner.text)
    if (paramOwner) {
      return checkAllCallSites(ctx.set, paramOwner.fn, paramOwner.index, 'session', visited, (siteCtx, arg) =>
        arg ? isSessionExpr(siteCtx, arg, visited, 0) : false,
      )
    }
  }
  if (ts.isPropertyAccessExpression(inner)) {
    if (inner.name.text === 'session' && gateSpecOf(ctx, inner.expression)) return true
  }
  return false
}

/** Try to infer the primary table from a `db.get`/`db.all`/`tx.get` call expression. */
function queryTableOf(expr: ts.CallExpression): string | undefined {
  const sqlArg = expr.arguments[0]
  if (!sqlArg) return undefined
  const head = stripSqlComments(literalHead(sqlArg))
  const m = /\b(?:FROM|INTO|UPDATE)\s+(?:"?[a-z_][a-z0-9_]*"?\.)?"?([a-z_][a-z0-9_]*)"?/i.exec(head)
  return m?.[1]?.toLowerCase()
}

interface RowSource {
  source: 'gate' | 'query'
  table?: string
  /** For `source === 'query'`, whether the originating DB query itself proved ownership. */
  scoped?: boolean
}

function queryCallIsScoped(ctx: Context, call: ts.CallExpression, visited: Set<string>): boolean {
  const key = `rowQuery:${ctx.file.rel}:${call.getStart()}`
  if (visited.has(key)) return false
  const [sqlNode, paramsNode] = call.arguments
  if (!sqlNode) return false
  const nextVisited = new Set(visited)
  nextVisited.add(key)
  try {
    const qCtx = contextFor(ctx.set, ctx.file, call)
    const variants = resolveSql(qCtx, sqlNode)
    const params = resolveParamsMap(qCtx, paramsNode)
    for (const [placeholder, expr] of qCtx.dynamic) {
      params.set(placeholder, expr ? provenanceOf(qCtx, expr, 0, nextVisited) : { kind: 'untrusted', detail: 'placeholder list' })
    }
    const synthetic: SqlQuery = {
      file: ctx.file.rel,
      line: lineOf(ctx.file, call),
      functionName: functionNameFor(ctx.file, call),
      method: ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : 'query',
      variants,
      params,
      functionText: '',
    }
    return variants.every((v) => unscopedTables(synthetic, v).length === 0)
  } catch {
    return false
  }
}

/**
 * Determine whether `node` holds a row returned by a real gate or a database
 * query. Plain objects, request bodies, and arbitrary variables return undefined.
 */
function rowSourceOf(ctx: Context, node: ts.Expression, visited: Set<string>, depth = 0): RowSource | undefined {
  if (depth > 5) return undefined
  const inner = unwrap(node)
  const gate = gateSpecOf(ctx, inner)
  if (gate) return { source: 'gate', table: gate.table, scoped: true }

  if (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    ts.isIdentifier(inner.expression.expression) &&
    ['db', 'tx'].includes(inner.expression.expression.text) &&
    ['get', 'all', 'query'].includes(inner.expression.name.text)
  ) {
    return { source: 'query', table: queryTableOf(inner), scoped: queryCallIsScoped(ctx, inner, visited) }
  }

  // Follow a resolved helper whose return expression is a real DB query row (e.g. findConversationRow).
  if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression) && depth < 3) {
    const resolved = resolveCallee(ctx.set, ctx.file, inner.expression.text, ctx.enclosing)
    if (resolved?.node && resolved.node.body) {
      const targetFile = ctx.set.files.get(resolved.file)
      if (targetFile) {
        const returns: ts.Expression[] = []
        if (!ts.isBlock(resolved.node.body)) {
          returns.push(resolved.node.body as ts.Expression)
        } else {
          walkOwnBody(resolved.node, (child) => {
            if (ts.isReturnStatement(child) && child.expression && !isNullOrUndefinedLiteral(child.expression)) {
              returns.push(child.expression)
            }
          })
        }
        if (returns.length > 0) {
          let agreed: RowSource | undefined
          let allQuery = true
          for (const ret of returns) {
            const retCtx = contextFor(ctx.set, targetFile, ret)
            const rs = rowSourceOf(retCtx, ret, visited, depth + 2)
            if (!rs) { allQuery = false; break }
            if (!agreed) agreed = rs
            else if (agreed.table !== rs.table) agreed = { source: 'query', table: undefined }
          }
          if (allQuery && agreed) return agreed
        }
      }
    }
  }

  // `rows[0]` or `rows.find(...)` where `rows` is a query result
  if (ts.isElementAccessExpression(inner)) {
    return rowSourceOf(ctx, inner.expression, visited, depth + 1)
  }
  if (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    ['find', 'at'].includes(inner.expression.name.text)
  ) {
    return rowSourceOf(ctx, inner.expression.expression, visited, depth + 1)
  }

  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    return rowSourceOf(ctx, inner.left, visited, depth + 1)
  }

  if (ts.isIdentifier(inner)) {
    const forOf = ctx.forOfVars.get(inner.text)
    if (forOf) return rowSourceOf(ctx, forOf, visited, depth + 1)

    const dest = ctx.destructured.get(inner.text)
    if (dest) {
      const g = gateSpecOf(ctx, dest.source)
      if (g && g.rowProperty === dest.property) return { source: 'gate', table: g.table }
    }

    if (ctx.mutatedLocals.has(inner.text)) return undefined
    const local = ctx.locals.get(inner.text)
    if (local) return rowSourceOf(ctx, local, visited, depth + 1)

    // Inline callback parameter: `rows.map((row) => ...)`
    const cbSource = callbackArrayElementSource(ctx, inner.text)
    if (cbSource) return rowSourceOf(ctx, cbSource, visited, depth + 1)

    // Function parameter: check every call site!
    const paramOwner = findParameterOwner(ctx, inner.text)
    if (paramOwner) {
      const key = `${ctx.file.rel}:${ownFunctionName(paramOwner.fn)}#${paramOwner.index}:rowSource`
      if (visited.has(key)) return undefined
      const sites = callSitesOf(ctx.set, ctx.file, paramOwner.fn)
      if (sites.length === 0) return undefined
      const nextVisited = new Set(visited)
      nextVisited.add(key)
      let agreed: RowSource | undefined
      for (const site of sites) {
        const arg = site.node.arguments[paramOwner.index]
        if (!arg) return undefined
        const siteCtx = contextFor(ctx.set, site.file, site.node)
        const rs = rowSourceOf(siteCtx, arg, nextVisited, 0)
        if (!rs) return undefined
        if (!agreed) agreed = rs
        else if (agreed.table !== rs.table) agreed = { source: 'query', table: undefined }
      }
      return agreed
    }
  }

  if (ts.isPropertyAccessExpression(inner)) {
    const g = gateSpecOf(ctx, inner.expression)
    if (g && g.rowProperty === inner.name.text) return { source: 'gate', table: g.table }
  }

  return undefined
}

function callbackArrayElementSource(ctx: Context, paramName: string): ts.Expression | undefined {
  for (const fn of ctx.enclosing) {
    const first = fn.parameters[0]
    if (first && ts.isIdentifier(first.name) && first.name.text === paramName) {
      if (
        fn.parent &&
        ts.isCallExpression(fn.parent) &&
        ts.isPropertyAccessExpression(fn.parent.expression) &&
        ['map', 'forEach', 'filter', 'find', 'flatMap', 'some', 'every'].includes(fn.parent.expression.name.text)
      ) {
        return fn.parent.expression.expression
      }
    }
  }
  return undefined
}

function findParameterOwner(
  ctx: Context,
  paramName: string,
): { fn: AnyFn; index: number; destructuredProp?: string } | undefined {
  for (const fn of ctx.enclosing) {
    for (let i = 0; i < fn.parameters.length; i++) {
      const param = fn.parameters[i]!
      if (ts.isIdentifier(param.name) && param.name.text === paramName) {
        return { fn, index: i }
      }
      if (ts.isObjectBindingPattern(param.name)) {
        for (const el of param.name.elements) {
          if (ts.isIdentifier(el.name) && el.name.text === paramName) {
            return { fn, index: i, destructuredProp: (el.propertyName ?? el.name).getText() }
          }
        }
      }
    }
  }
  return undefined
}

function callSitesOf(set: SourceSet, file: SourceFileInfo, fn: AnyFn): IndexedCall[] {
  const name = ownFunctionName(fn)
  if (!name) return []
  return callIndexFor(set).get(`${file.rel}:${name}`) ?? []
}

function checkAllCallSites(
  set: SourceSet,
  fn: AnyFn,
  paramIndex: number,
  tag: string,
  visited: Set<string>,
  predicate: (siteCtx: Context, arg: ts.Expression | undefined) => boolean,
): boolean {
  const sf = fn.getSourceFile()
  const file = [...set.files.values()].find((f) => f.sf === sf)
  if (!file) return false
  const name = ownFunctionName(fn)
  if (!name) return false
  const key = `${file.rel}:${name}#${paramIndex}:${tag}`
  if (visited.has(key)) return false
  const sites = callSitesOf(set, file, fn)
  if (sites.length === 0) return false
  const nextVisited = new Set(visited)
  nextVisited.add(key)
  return sites.every((site) => {
    const siteCtx = contextFor(set, site.file, site.node)
    return predicate(siteCtx, site.node.arguments[paramIndex])
  })
}

/** Extract the property-access chain from `a.b.c` -> `{ root: 'a', props: ['b', 'c'] }`. */
function propertyChain(node: ts.Expression): { root: ts.Expression; props: string[] } {
  const props: string[] = []
  let cur: ts.Expression = unwrap(node)
  while (ts.isPropertyAccessExpression(cur)) {
    props.unshift(cur.name.text)
    cur = unwrap(cur.expression)
  }
  return { root: cur, props }
}

/** Resolve a property path on an argument expression (e.g. `prop = ['userId']` on `{ userId: session.user.id }`). */
function resolvePropertyOnExpr(
  ctx: Context,
  expr: ts.Expression | undefined,
  props: readonly string[],
  visited: Set<string>,
  depth = 0,
  guardedTruthy = false,
): Provenance {
  if (!expr || depth > 6) return { kind: 'untrusted', detail: expr?.getText().slice(0, 60) ?? 'missing argument' }
  const inner = unwrap(expr)
  if (props.length === 0) return provenanceOf(ctx, inner, depth + 1, visited, guardedTruthy)

  // Session object: `session.user.id` / `session.org.id`
  if (props.length === 2 && props[0] === 'user' && props[1] === 'id' && isSessionExpr(ctx, inner, visited)) {
    return { kind: 'user', detail: 'session.user.id' }
  }
  if (props.length === 2 && props[0] === 'org' && props[1] === 'id' && isSessionExpr(ctx, inner, visited)) {
    return { kind: 'org', detail: 'session.org.id' }
  }

  // Object literal `{ userId: session.user.id, ... }`
  if (ts.isObjectLiteralExpression(inner)) {
    const [head, ...rest] = props
    for (let i = inner.properties.length - 1; i >= 0; i--) {
      const prop = inner.properties[i]!
      if (ts.isPropertyAssignment(prop) && prop.name.getText().replace(/['"`]/g, '') === head) {
        return resolvePropertyOnExpr(ctx, prop.initializer, rest, visited, depth + 1)
      }
      if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === head) {
        return resolvePropertyOnExpr(ctx, prop.name, rest, visited, depth + 1)
      }
      if (ts.isSpreadAssignment(prop)) {
        const res = resolvePropertyOnExpr(ctx, prop.expression, props, visited, depth + 1)
        if (res.kind !== 'untrusted') return res
      }
    }
    return { kind: 'untrusted', detail: `object literal missing ${head}` }
  }

  // Wrapper gate result: `{ device, userId, orgId }` from `requireDevice` etc.
  const gate = gateSpecOf(ctx, inner)
  if (gate) {
    if (props.length === 1 && props[0] === 'userId' && gate.rowProperty) return { kind: 'user', detail: `gate:${gate.name}.userId` }
    if (props.length === 1 && props[0] === 'orgId' && gate.rowProperty) return { kind: 'org', detail: `gate:${gate.name}.orgId` }
    if (gate.rowProperty && props[0] === gate.rowProperty) {
      if (props.length === 1) return { kind: 'gated', table: gate.table, detail: `gate:${gate.table}` }
      return provenanceOfRowField({ source: 'gate', table: gate.table }, props[1]!, `${inner.getText()}.${props.join('.')}`)
    }
    if (props.length === 1) {
      return provenanceOfRowField({ source: 'gate', table: gate.table }, props[0]!, `${inner.getText()}.${props[0]}`)
    }
  }

  // SCIM auth result: `requireScimAuth().orgId`
  if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression)) {
    const resolved = resolveCallee(ctx.set, ctx.file, inner.expression.text, ctx.enclosing)
    if (resolved && ORG_AUTH_SOURCES.has(`${resolved.file}:${resolved.name}`) && props.length === 1 && props[0] === 'orgId') {
      return { kind: 'org', detail: `${resolved.name}.orgId` }
    }
  }

  // Computer-use capability grant (`registry.authenticate(token)` in routes/computer-use.ts)
  if (isComputerUseGrantExpr(ctx, inner) && props.length === 1) {
    if (props[0] === 'orgId') return { kind: 'org', detail: 'computer-use grant.orgId' }
    if (props[0] === 'userId') return { kind: 'user', detail: 'computer-use grant.userId' }
    if (props[0] === 'deviceId') return { kind: 'gated', table: 'devices', detail: 'computer-use grant.deviceId' }
  }

  // Run-scoped web-search MCP grant (`resolveWebSearchGrant(token)` in routes/web-search.ts)
  if (isWebSearchGrantExpr(ctx, inner) && props.length === 1) {
    if (props[0] === 'orgId') return { kind: 'org', detail: 'web-search grant.orgId' }
    if (props[0] === 'userId') return { kind: 'user', detail: 'web-search grant.userId' }
  }

  // Run-scoped 3D CAD MCP grant (`registry.resolveGrant(token)` in routes/cad.ts)
  if (isCadMcpGrantExpr(ctx, inner) && props.length === 1) {
    if (props[0] === 'orgId') return { kind: 'org', detail: 'cad-mcp grant.orgId' }
    if (props[0] === 'userId') return { kind: 'user', detail: 'cad-mcp grant.userId' }
  }

  // Local variable indirection
  if (ts.isIdentifier(inner)) {
    if (ctx.mutatedLocals.has(inner.text)) {
      return { kind: 'untrusted', detail: `mutated local ${inner.text}.${props.join('.')}` }
    }
    const local = ctx.locals.get(inner.text)
    if (local) return resolvePropertyOnExpr(ctx, local, props, visited, depth + 1)

    const dest = ctx.destructured.get(inner.text)
    if (dest) return resolvePropertyOnExpr(ctx, dest.source, [dest.property, ...props], visited, depth + 1)

    // Parameter: check call sites!
    const paramOwner = findParameterOwner(ctx, inner.text)
    if (paramOwner) {
      const fullProps = paramOwner.destructuredProp ? [paramOwner.destructuredProp, ...props] : [...props]
      return provenanceFromCallSites(ctx, paramOwner.fn, paramOwner.index, fullProps, visited, guardedTruthy)
    }
  }

  // Row field on a real gate or DB query row
  if (props.length === 1) {
    const rs = rowSourceOf(ctx, inner, visited)
    if (rs) return provenanceOfRowField(rs, props[0]!, `${inner.getText()}.${props[0]}`)
  }

  return { kind: 'untrusted', detail: `${inner.getText().slice(0, 40)}.${props.join('.')}` }
}

function provenanceOfRowField(rs: RowSource, field: string, label: string): Provenance {
  if (field === 'org_id') return { kind: 'org', detail: `row field ${label}` }
  if (field === 'user_id' || field === 'owner_user_id' || field === 'created_by') {
    if (rs.source === 'query' && rs.scoped === false) {
      return { kind: 'untrusted', detail: `unscoped query row field ${label}` }
    }
    return { kind: 'user', detail: `row field ${label}` }
  }
  if (field === 'id') {
    return {
      kind: 'gated',
      table: rs.table,
      detail: `${rs.source}:${rs.table ?? 'row'} (${label})`,
    }
  }
  const fkTable = FK_COLUMN_TABLES[field]
  if (fkTable) {
    return {
      kind: 'gated',
      table: fkTable,
      detail: `${rs.source} fk:${fkTable} (${label})`,
    }
  }
  return { kind: 'untrusted', detail: label }
}

/**
 * Determine a parameter's provenance by inspecting EVERY call site of `fn` in
 * the source set. A parameter with 0 call sites, or with even one untrusted
 * call site, returns `'untrusted'`.
 */
function provenanceFromCallSites(
  ctx: Context,
  fn: AnyFn,
  paramIndex: number,
  props: readonly string[],
  visited: Set<string>,
  guardedTruthy = false,
): Provenance {
  const sf = fn.getSourceFile()
  const file = [...ctx.set.files.values()].find((f) => f.sf === sf) ?? ctx.file
  const fnName = ownFunctionName(fn)
  const propLabel = props.length > 0 ? `.${props.join('.')}` : ''
  if (!fnName) {
    return { kind: 'untrusted', detail: `anonymous function param #${paramIndex}${propLabel}` }
  }
  const key = `${file.rel}:${fnName}#${paramIndex}:${props.join('.')}`
  if (visited.has(key)) {
    // Recursive self-call: signal caller to ignore this edge unless no non-recursive call exists.
    return { kind: 'untrusted', detail: `recursive:${key}` }
  }
  const sites = callSitesOf(ctx.set, file, fn)
  if (sites.length === 0) {
    return { kind: 'untrusted', detail: `parameter of ${fnName}${propLabel} (no call sites)` }
  }
  const nextVisited = new Set(visited)
  nextVisited.add(key)

  const paramDecl = fn.parameters[paramIndex]
  const isOptional = Boolean(paramDecl && (paramDecl.questionToken || paramDecl.initializer))
  const nowGuarded =
    guardedTruthy ||
    Boolean(isOptional && paramDecl && ts.isIdentifier(paramDecl.name) && isGuardedByTruthy(ctx, paramDecl.name.text))

  let agreed: Provenance | undefined
  let nonRecursiveCount = 0
  for (const site of sites) {
    const arg = site.node.arguments[paramIndex]
    // An omitted optional parameter (e.g. `viewerUserId?: string` inside `if (viewerUserId)`)
    // cannot reach a query guarded by that parameter's truthiness.
    if (!arg && isOptional && nowGuarded) {
      continue
    }
    const siteCtx = contextFor(ctx.set, site.file, site.node)
    const p = resolvePropertyOnExpr(siteCtx, arg, props, nextVisited, 0, nowGuarded)
    if (p.detail.startsWith('recursive:')) continue
    nonRecursiveCount++
    if (p.kind === 'untrusted') {
      return {
        kind: 'untrusted',
        detail: `${fnName} param${propLabel} untrusted at ${site.file.rel}:${lineOf(site.file, site.node)} (${p.detail})`,
      }
    }
    if (!agreed) {
      agreed = p
    } else if (agreed.kind !== p.kind || (agreed.kind === 'gated' && agreed.table !== p.table)) {
      return {
        kind: 'untrusted',
        detail: `${fnName} param${propLabel} mixed provenance across call sites (${agreed.detail} vs ${p.detail})`,
      }
    }
  }
  if (!agreed || nonRecursiveCount === 0) {
    return { kind: 'untrusted', detail: `parameter of ${fnName}${propLabel} (no non-recursive call sites)` }
  }
  return { kind: agreed.kind, table: agreed.table, detail: `caller-verified ${fnName}${propLabel} (${agreed.detail})` }
}

export function provenanceOf(
  ctx: Context,
  node: ts.Expression | undefined,
  depth = 0,
  visited: Set<string> = new Set(),
  guardedTruthy = false,
): Provenance {
  if (!node || depth > 6) return { kind: 'untrusted', detail: node?.getText().slice(0, 60) ?? 'unknown' }
  const inner = unwrap(node)
  const text = inner.getText()

  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    const left = provenanceOf(ctx, inner.left, depth + 1, visited)
    if (isNullOrUndefinedLiteral(inner.right)) return left
    const right = provenanceOf(ctx, inner.right, depth + 1, visited)
    if (left.kind !== 'untrusted' && left.kind === right.kind && left.table === right.table) return left
    return { kind: 'untrusted', detail: text.slice(0, 60) }
  }
  if (ts.isConditionalExpression(inner)) {
    if (isNullOrUndefinedLiteral(inner.whenFalse)) return provenanceOf(ctx, inner.whenTrue, depth + 1, visited)
    if (isNullOrUndefinedLiteral(inner.whenTrue)) return provenanceOf(ctx, inner.whenFalse, depth + 1, visited)
    const a = provenanceOf(ctx, inner.whenTrue, depth + 1, visited)
    const b = provenanceOf(ctx, inner.whenFalse, depth + 1, visited)
    if (a.kind !== 'untrusted' && a.kind === b.kind && a.table === b.table) return a
    return { kind: 'untrusted', detail: text.slice(0, 60) }
  }

  // Object literal `{ conversation, deviceId: device.id }` (used when checking helper call sites)
  if (ts.isObjectLiteralExpression(inner)) {
    for (const prop of inner.properties) {
      const value = ts.isPropertyAssignment(prop)
        ? prop.initializer
        : ts.isShorthandPropertyAssignment(prop)
          ? prop.name
          : undefined
      if (!value) continue
      const p = provenanceOf(ctx, value, depth + 1, visited)
      if (p.kind === 'gated') return { kind: 'gated', table: p.table, detail: `object carrying ${p.detail}` }
    }
    return { kind: 'untrusted', detail: 'object with no gated row' }
  }

  // Direct call expressions
  if (ts.isCallExpression(inner)) {
    const gate = gateSpecOf(ctx, inner)
    if (gate) return { kind: 'gated', table: gate.table, detail: `gate:${gate.table}` }

    if (ts.isIdentifier(inner.expression)) {
      const resolved = resolveCallee(ctx.set, ctx.file, inner.expression.text, ctx.enclosing)
      if (resolved) {
        const key = `${resolved.file}:${resolved.name}`
        if (ID_MINTERS.has(key)) return { kind: 'gated', table: '__minted__', detail: 'id minted here' }
        if (USER_ORG_ID_SOURCES.has(key)) {
          const userArg = provenanceOf(ctx, inner.arguments[1], depth + 1, visited)
          if (userArg.kind === 'user') return { kind: 'org', detail: `${resolved.name}(${userArg.detail})` }
        }
      }
    }
    if (
      ts.isPropertyAccessExpression(inner.expression) &&
      ts.isIdentifier(inner.expression.expression) &&
      inner.expression.expression.text === 'crypto' &&
      inner.expression.name.text === 'randomUUID'
    ) {
      return { kind: 'gated', table: '__minted__', detail: 'id minted here' }
    }
    return { kind: 'untrusted', detail: text.slice(0, 60) }
  }

  // Property access chain (`session.user.id`, `row.id`, `input.userId`, `payload.user_id`, etc.)
  if (ts.isPropertyAccessExpression(inner)) {
    const { root, props } = propertyChain(inner)
    return resolvePropertyOnExpr(ctx, root, props, visited, depth + 1)
  }

  // Plain identifier
  if (ts.isIdentifier(inner)) {
    const dest = ctx.destructured.get(inner.text)
    if (dest) {
      return resolvePropertyOnExpr(ctx, dest.source, [dest.property], visited, depth + 1)
    }

    const forOf = ctx.forOfVars.get(inner.text)
    if (forOf) {
      const rs = rowSourceOf(ctx, forOf, visited)
      if (rs) return { kind: 'gated', table: rs.table, detail: `row from ${rs.source}` }
    }

    if (ctx.mutatedLocals.has(inner.text)) {
      return { kind: 'untrusted', detail: `mutated local ${inner.text}` }
    }
    const local = ctx.locals.get(inner.text)
    if (local) {
      return provenanceOf(ctx, local, depth + 1, visited)
    }

    const paramOwner = findParameterOwner(ctx, inner.text)
    if (paramOwner) {
      const props = paramOwner.destructuredProp ? [paramOwner.destructuredProp] : []
      return provenanceFromCallSites(ctx, paramOwner.fn, paramOwner.index, props, visited, guardedTruthy)
    }

    return { kind: 'untrusted', detail: inner.text }
  }

  return { kind: 'untrusted', detail: text.slice(0, 60) }
}

/* ------------------------------------------------------------------------- */
/* Query extraction (closed scan on DB receivers)                             */
/* ------------------------------------------------------------------------- */

function functionNameFor(file: SourceFileInfo, node: ts.Node): string {
  let current: ts.Node | undefined = node.parent
  let route: string | undefined
  while (current) {
    if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression) &&
      ts.isIdentifier(current.expression.expression) &&
      current.expression.expression.text === 'app' &&
      current.arguments[0]
    ) {
      const path = current.arguments[0].getText().replace(/['"`]/g, '')
      route = `${current.expression.name.text.toUpperCase()} ${path}`
    }
    if (ts.isFunctionDeclaration(current) && current.name) return route ?? current.name.text
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      current.parent &&
      ts.isVariableDeclaration(current.parent) &&
      ts.isIdentifier(current.parent.name)
    ) {
      return route ?? current.parent.name.text
    }
    if (ts.isMethodDeclaration(current) && current.name) return route ?? current.name.getText()
    current = current.parent
  }
  return route ?? '<module>'
}

/** Literal text of a SQL expression, enough to tell a read from a write. */
function literalHead(node: ts.Expression): string {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => s.literal.text).join(' ')
  if (ts.isConditionalExpression(node)) return `${literalHead(node.whenTrue)} ${literalHead(node.whenFalse)}`
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return literalHead(node.expression)
  return node.getText()
}

function isGuardedByTruthy(ctx: Context, ident: string): boolean {
  for (const fn of ctx.enclosing) {
    let guarded = false
    walkOwnBody(fn, (child) => {
      if (guarded) return
      if (
        ts.isIfStatement(child) &&
        ts.isIdentifier(child.expression) &&
        child.expression.text === ident &&
        child.thenStatement.getStart() <= ctx.queryPos &&
        ctx.queryPos <= child.thenStatement.getEnd()
      ) {
        guarded = true
      }
    })
    if (guarded) return true
  }
  return false
}

function isReadSqlText(text: string): boolean {
  const stripped = stripSqlComments(text)
  return (
    /^\s*(SELECT|WITH|UPDATE|DELETE)\b/i.test(stripped) ||
    /\bRETURNING\b/i.test(stripped) ||
    /\bDO\s+UPDATE\b/i.test(stripped) ||
    /^\s*INSERT\b[\s\S]*\bSELECT\b/i.test(stripped)
  )
}

function scopedFunctionTextFor(node: ts.Node): string {
  let current: ts.Node | undefined = node.parent
  let fallback: ts.Node | undefined
  while (current) {
    if (isFunctionLike(current)) {
      if (!fallback) fallback = current
      if (
        current.parent &&
        ts.isCallExpression(current.parent) &&
        ts.isPropertyAccessExpression(current.parent.expression) &&
        ts.isIdentifier(current.parent.expression.expression) &&
        current.parent.expression.expression.text === 'app'
      ) {
        return current.getText()
      }
      if (ownFunctionName(current)) return current.getText()
    }
    current = current.parent
  }
  return fallback?.getText() ?? ''
}

/** Low-level adapter calls inside `db.ts` itself that implement `Db`. */
const DB_INTERNAL_RECEIVERS = new Set(['this.client', 'client', 'this.executor', 'backend', 'executor'])

function looksLikeSqlArg(node: ts.Expression | undefined): boolean {
  if (!node) return false
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
    const text = stripSqlComments(literalHead(node))
    return /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.test(text) || /\b(FROM|INTO|RETURNING)\b/i.test(text)
  }
  return false
}

export function extractQueries(set: SourceSet): SqlQuery[] {
  const queries: SqlQuery[] = []
  for (const file of set.files.values()) {
    eachNode(file.sf, (node) => {
      if (!ts.isCallExpression(node)) return
      let method: string
      let object: ts.Expression
      if (ts.isPropertyAccessExpression(node.expression)) {
        method = node.expression.name.text
        object = node.expression.expression
      } else if (
        ts.isElementAccessExpression(node.expression) &&
        (ts.isStringLiteral(node.expression.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(node.expression.argumentExpression))
      ) {
        method = node.expression.argumentExpression.text
        object = node.expression.expression
      } else {
        return
      }
      if (!['get', 'all', 'query', 'run', 'exec', 'execute'].includes(method)) return

      const isKnownDb =
        ts.isIdentifier(object) &&
        (object.text === 'db' || object.text === 'tx' || (file.rel === 'routes/chat.ts' && object.text === 'handle'))
      if (!isKnownDb) {
        // Closed scan: fail on unknown database receivers (`conn.query`, `client.query`,
        // `pool.query`, `deps.db.get('SELECT ...')`, etc.) instead of silently skipping them.
        const receiverText = object.getText()
        if (file.rel === 'db.ts' && DB_INTERNAL_RECEIVERS.has(receiverText)) return
        if (method === 'query' || looksLikeSqlArg(node.arguments[0])) {
          throw new Error(
            `${file.rel}:${lineOf(file, node)} calls ${receiverText}.${method}(...) on an unrecognised database receiver. ` +
              'The SQL owner-predicate guard uses a closed receiver list (db, tx); pass db/tx directly or register the receiver in test/registers/sql.ts.',
          )
        }
        return
      }

      const [sqlNode, paramsNode] = node.arguments
      if (!sqlNode) return
      const head = stripSqlComments(literalHead(sqlNode))
      const isRead = isReadSqlText(head)
      // A constant-headed query (MEMBER_SELECT) has no literal head; resolve it.
      if (!isRead && /^\s*(INSERT|CREATE|ALTER|DROP)\b/i.test(head)) return

      const ctx = contextFor(set, file, node)
      const variants = resolveSql(ctx, sqlNode)
      if (!variants.some((v) => isReadSqlText(v))) {
        return
      }

      const params = resolveParamsMap(ctx, paramsNode)
      for (const [placeholder, expr] of ctx.dynamic) {
        params.set(placeholder, expr ? provenanceOf(ctx, expr) : { kind: 'untrusted', detail: 'placeholder list' })
      }
      queries.push({
        file: file.rel,
        line: lineOf(file, node),
        functionName: functionNameFor(file, node),
        method,
        variants,
        params,
        functionText: scopedFunctionTextFor(node),
      })
    })
  }
  return queries
}

/**
 * Resolve parameter array provenance safely:
 * - Unknown-length spreads (`[...extra, userId]`) stop index assignment instead
 *   of shifting `userId` into `$1`.
 * - Conditional arrays (`cond ? a : b`) intersect provenance at each index, so
 *   an untrusted branch makes that placeholder untrusted.
 * - Local `const params = [...]` arrays include unconditional pushes before
 *   the query; any conditional push stops further index certainty.
 */
function resolveParamsMap(ctx: Context, node: ts.Expression | undefined): Map<string, Provenance> {
  const out = new Map<string, Provenance>()
  const branches = parameterBranches(ctx, node)
  if (branches.length === 0) return out
  const maxLen = Math.max(...branches.map((b) => b.length))
  for (let i = 0; i < maxLen; i++) {
    let agreed: Provenance | undefined
    let ok = true
    for (const branch of branches) {
      const el = branch[i]
      if (!el || el === 'unknown') {
        ok = false
        break
      }
      const p = provenanceOf(ctx, el)
      if (p.kind === 'untrusted') {
        agreed = p
        ok = false
        break
      }
      if (!agreed) agreed = p
      else if (agreed.kind !== p.kind || (agreed.kind === 'gated' && agreed.table !== p.table)) {
        agreed = { kind: 'untrusted', detail: `mixed param branch provenance (${agreed.detail} vs ${p.detail})` }
        ok = false
        break
      }
    }
    out.set(`$${i + 1}`, ok && agreed ? agreed : agreed ?? { kind: 'untrusted', detail: 'conditional or spread param' })
  }
  return out
}

type ParamSlot = ts.Expression | 'unknown'

function parameterBranches(ctx: Context, node: ts.Expression | undefined, depth = 0): ParamSlot[][] {
  if (!node || depth > 5) return []
  const inner = unwrap(node)
  if (ts.isArrayLiteralExpression(inner)) {
    const slots: ParamSlot[] = []
    for (const el of inner.elements) {
      if (ts.isSpreadElement(el)) {
        const spreadBranches = parameterBranches(ctx, el.expression, depth + 1)
        if (spreadBranches.length === 1 && spreadBranches[0]!.every((s) => s !== 'unknown')) {
          slots.push(...spreadBranches[0]!)
        } else {
          // Unknown spread length: every position from here onward is unknown.
          for (let k = 0; k < 16; k++) slots.push('unknown')
          break
        }
      } else {
        slots.push(el)
      }
    }
    return [slots]
  }
  if (ts.isIdentifier(inner)) {
    if (ctx.mutatedLocals.has(inner.text) || ctx.mutatedArrays.has(inner.text)) {
      return [Array.from({ length: 16 }, () => 'unknown' as const)]
    }
    const local = ctx.locals.get(inner.text)
    if (!local) return []
    const base = parameterBranches(ctx, local, depth + 1)
    if (base.length !== 1) return base
    const slots = [...base[0]!]
    const pushes = ctx.pushes.filter((p) => p.array === inner.text && p.pos < ctx.queryPos)
    for (const p of pushes) {
      if (p.conditional) {
        for (let k = 0; k < 16; k++) slots.push('unknown')
        break
      }
      slots.push(p.arg)
    }
    return [slots]
  }
  if (ts.isConditionalExpression(inner)) {
    return [
      ...parameterBranches(ctx, inner.whenTrue, depth + 1),
      ...parameterBranches(ctx, inner.whenFalse, depth + 1),
    ]
  }
  return []
}

/* ------------------------------------------------------------------------- */
/* SQL comment stripping, normalization, and fingerprinting                   */
/* ------------------------------------------------------------------------- */

/** Strip `-- ...` and `/* ... *\/` SQL comments outside single/double quotes. */
export function stripSqlComments(sql: string): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    if (ch === "'") {
      out += ch
      i++
      while (i < sql.length) {
        const c = sql[i]!
        out += c
        i++
        if (c === "'") {
          if (sql[i] === "'") {
            out += "'"
            i++
          } else {
            break
          }
        }
      }
      continue
    }
    if (ch === '"') {
      out += ch
      i++
      while (i < sql.length) {
        const c = sql[i]!
        out += c
        i++
        if (c === '"') break
      }
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2
      while (i < sql.length && sql[i] !== '\n') i++
      out += ' '
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      out += ' '
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Normalize SQL for fingerprinting and parsing: strip comments and collapse
 * whitespace, preserving string literals so changing a literal like `'project'`
 * or `'claimed'` invalidates its exception fingerprint.
 */
export const normalizeSql = (sql: string): string =>
  stripSqlComments(sql).replace(/\s+/g, ' ').trim()

export function fingerprint(sql: string): string {
  return createHash('sha256').update(normalizeSql(sql).toUpperCase()).digest('hex').slice(0, 10)
}

/* ------------------------------------------------------------------------- */
/* The proof (per-scope, no alias pooling)                                    */
/* ------------------------------------------------------------------------- */

const OWNERS = new Map(DATA_OWNERS.map((entry) => [entry.table, entry]))
const USER_COLUMNS = new Set([
  'user_id',
  'owner_user_id',
  'created_by',
  'shared_with_user_id',
  'actor_user_id',
  'grantee_user_id',
  'requester_user_id',
])
const TOKEN_COLUMNS = new Set([
  'token_hash',
  'code_hash',
  'state',
  'jti',
  'org_share_token',
  'link_session_token_hash',
])
const STOPWORDS = new Set([
  'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'OUTER', 'CROSS', 'ON',
  'GROUP', 'ORDER', 'LIMIT', 'UNION', 'INTERSECT', 'EXCEPT', 'FOR', 'RETURNING',
  'HAVING', 'OFFSET', 'AND', 'OR', 'SET', 'VALUES', 'AS', 'USING', 'SELECT',
])

type JoinKind = 'base' | 'inner' | 'left' | 'right' | 'full'

interface Alias {
  alias: string
  table: string
  joinKind: JoinKind
  proofs: Set<string>
}

interface Predicate {
  alias: string
  column: string
  /** Single value ('$1', 'alias.column', 'SUBQUERY_0'), or all values for an IN list. */
  value: string
  allValues: string[]
  /** If this predicate came from a JOIN ... ON clause, which join and alias it belongs to. */
  onJoin?: { kind: JoinKind; rightAlias: string }
}

/** Split on top-level AND (depth 0, outside single quotes). */
export function splitAnd(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let inQuote = false
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === "'") {
      if (inQuote && text[i + 1] === "'") { i++; continue }
      inQuote = !inQuote
      continue
    }
    if (inQuote) continue
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && /^ AND /i.test(text.slice(i, i + 5))) {
      parts.push(text.slice(start, i))
      start = i + 5
      i += 4
    }
  }
  parts.push(text.slice(start))
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** Split top-level `UNION ALL` / `UNION` / `INTERSECT` / `EXCEPT` into separate sibling branches. */
function splitSetOps(sql: string): string[] {
  const branches: string[] = []
  let depth = 0
  let inQuote = false
  let start = 0
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!
    if (ch === "'") {
      if (inQuote && sql[i + 1] === "'") { i++; continue }
      inQuote = !inQuote
      continue
    }
    if (inQuote) continue
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0) {
      const m = /^\s+(?:UNION(?:\s+ALL)?|INTERSECT(?:\s+ALL)?|EXCEPT(?:\s+ALL)?)\s+/i.exec(sql.slice(i))
      if (m) {
        branches.push(sql.slice(start, i).trim())
        start = i + m[0].length
        i += m[0].length - 1
      }
    }
  }
  branches.push(sql.slice(start).trim())
  return branches.filter(Boolean)
}

interface ExtractedSubquery {
  marker: string
  sql: string
}

/** Replace depth-0 parenthesised `(SELECT ...)` / `(WITH ...)` with markers, returning them for child scopes. */
function extractDirectSubqueries(sql: string, counter: { n: number }): { text: string; children: ExtractedSubquery[] } {
  let out = ''
  const children: ExtractedSubquery[] = []
  let inQuote = false
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!
    if (ch === "'") {
      out += ch
      if (inQuote && sql[i + 1] === "'") {
        out += "'"
        i++
      } else {
        inQuote = !inQuote
      }
      continue
    }
    if (!inQuote && ch === '(' && /^\s*(?:SELECT|WITH)\b/i.test(sql.slice(i + 1, i + 16))) {
      let depth = 0
      let q = false
      let j = i
      for (; j < sql.length; j++) {
        const c = sql[j]!
        if (c === "'") {
          if (q && sql[j + 1] === "'") { j++; continue }
          q = !q
          continue
        }
        if (q) continue
        if (c === '(') depth++
        else if (c === ')' && --depth === 0) break
      }
      const marker = `SUBQUERY_${counter.n++}`
      children.push({ marker, sql: sql.slice(i + 1, j) })
      out += `(${marker})`
      i = j
    } else {
      out += ch
    }
  }
  return { text: out, children }
}

/** Strip optional schema prefix (`public.conversations` or `"public"."conversations"`). */
function normalizeTableIdent(raw: string): string {
  const parts = raw.split('.')
  const last = parts[parts.length - 1] ?? raw
  return last.replace(/^"|"$/g, '').toLowerCase()
}

interface ParsedFromAndJoins {
  aliases: Alias[]
  joinOns: Array<{ kind: JoinKind; rightAlias: string; onText: string }>
}

const CLAUSE_END_RE = /\b(?:WHERE|GROUP\s+BY|ORDER\s+BY|LIMIT|RETURNING|HAVING|UNION|INTERSECT|EXCEPT|FOR\s+UPDATE|FOR\s+SHARE|OFFSET|ON\s+CONFLICT|SET|VALUES)\b/i
const JOIN_RE = /\b(LEFT(?:\s+OUTER)?|RIGHT(?:\s+OUTER)?|FULL(?:\s+OUTER)?|INNER|CROSS)?\s*JOIN\s+((?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_]*"?)(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*))?/gi

function parseJoinKind(raw: string | undefined): JoinKind {
  if (!raw) return 'inner'
  const u = raw.toUpperCase()
  if (u.startsWith('LEFT')) return 'left'
  if (u.startsWith('RIGHT')) return 'right'
  if (u.startsWith('FULL')) return 'full'
  return 'inner'
}

/** Parse FROM (including comma joins and schema-qualified names), all JOINs + their ON clauses, UPDATE, DELETE, INSERT. */
function parseTablesAndJoins(text: string): ParsedFromAndJoins {
  const aliases: Alias[] = []
  const joinOns: Array<{ kind: JoinKind; rightAlias: string; onText: string }> = []

  const addAlias = (rawTable: string, maybeAlias: string | undefined, joinKind: JoinKind): string | undefined => {
    const table = normalizeTableIdent(rawTable)
    if (!table || table === 'subquery' || table.startsWith('subquery_')) return undefined
    const alias = maybeAlias && !STOPWORDS.has(maybeAlias.toUpperCase()) ? maybeAlias : table
    aliases.push({ alias, table, joinKind, proofs: new Set() })
    return alias
  }

  // 0. `UPDATE [ONLY] <table> [AS alias]` (skip `DO UPDATE SET` and `FOR UPDATE`).
  const updMatch = /(?<!\bDO\s+)(?<!\bFOR\s+)\bUPDATE\s+(?:ONLY\s+)?(?!SET\b)((?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_]*"?)(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*))?/i.exec(text)
  if (updMatch && updMatch[1]) {
    addAlias(updMatch[1], updMatch[2], 'base')
  }

  // 1. `FROM ...` (supports comma joins: `FROM public.a x, b AS y, c` and `DELETE FROM t USING u`)
  const fromRe = /\bFROM\s+/gi
  let fromMatch: RegExpExecArray | null
  while ((fromMatch = fromRe.exec(text)) !== null) {
    const start = fromMatch.index + fromMatch[0].length
    const rest = text.slice(start)
    // Stop at first JOIN or clause keyword at depth 0
    const endMatch = /\b(?:LEFT(?:\s+OUTER)?\s+JOIN|RIGHT(?:\s+OUTER)?\s+JOIN|FULL(?:\s+OUTER)?\s+JOIN|INNER\s+JOIN|CROSS\s+JOIN|JOIN|USING|WHERE|GROUP\s+BY|ORDER\s+BY|LIMIT|RETURNING|HAVING|UNION|INTERSECT|EXCEPT|FOR\s+UPDATE|OFFSET|ON\s+CONFLICT)\b/i.exec(rest)
    const fromSegment = endMatch ? rest.slice(0, endMatch.index) : rest
    // Split top-level commas inside FROM segment
    const items = splitTopLevelComma(fromSegment)
    for (const item of items) {
      const m = /^\s*(?:ONLY\s+)?((?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_]*"?)(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*))?/i.exec(item)
      if (m && m[1]) addAlias(m[1], m[2], 'base')
    }
  }

  // 1b. `USING ...` (PostgreSQL `DELETE FROM t USING u, v WHERE ...`)
  const usingRe = /\bUSING\s+/gi
  let usingMatch: RegExpExecArray | null
  while ((usingMatch = usingRe.exec(text)) !== null) {
    const start = usingMatch.index + usingMatch[0].length
    const rest = text.slice(start)
    // Skip column-list form `JOIN ... USING (col)`
    if (/^\s*\(/.test(rest)) continue
    const endMatch = /\b(?:LEFT(?:\s+OUTER)?\s+JOIN|RIGHT(?:\s+OUTER)?\s+JOIN|FULL(?:\s+OUTER)?\s+JOIN|INNER\s+JOIN|CROSS\s+JOIN|JOIN|WHERE|GROUP\s+BY|ORDER\s+BY|LIMIT|RETURNING|HAVING|UNION|INTERSECT|EXCEPT|FOR\s+UPDATE|OFFSET|ON\s+CONFLICT)\b/i.exec(rest)
    const usingSegment = endMatch ? rest.slice(0, endMatch.index) : rest
    const items = splitTopLevelComma(usingSegment)
    for (const item of items) {
      const m = /^\s*(?:ONLY\s+)?((?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_]*"?)(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*))?/i.exec(item)
      if (m && m[1]) addAlias(m[1], m[2], 'base')
    }
  }

  // 2. `JOIN ... ON ...` (each join keeps its own JoinKind and rightAlias)
  const joinMatches = [...text.matchAll(JOIN_RE)]
  for (let i = 0; i < joinMatches.length; i++) {
    const m = joinMatches[i]!
    const kind = parseJoinKind(m[1])
    const rightAlias = addAlias(m[2] ?? '', m[3], kind)
    const afterJoin = (m.index ?? 0) + m[0].length
    const nextJoinStart = i + 1 < joinMatches.length ? (joinMatches[i + 1]!.index ?? text.length) : text.length
    const slice = text.slice(afterJoin, nextJoinStart)
    const onMatch = /^\s+ON\s+/i.exec(slice)
    if (onMatch && rightAlias) {
      const onRest = slice.slice(onMatch[0].length)
      const end = CLAUSE_END_RE.exec(onRest)
      const onText = (end ? onRest.slice(0, end.index) : onRest).trim()
      if (onText) joinOns.push({ kind, rightAlias, onText })
    }
  }

  // 4. `INSERT INTO <table>` — add the target table when RETURNING or DO UPDATE is present!
  //    (For `INSERT INTO target (cols) SELECT ... FROM src` without RETURNING/DO UPDATE, only `src` is read.)
  if (/\bRETURNING\b/i.test(text) || /\bDO\s+UPDATE\b/i.test(text)) {
    const insMatch = /\bINSERT\s+INTO\s+((?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_]*"?)/i.exec(text)
    if (insMatch && insMatch[1]) {
      addAlias(insMatch[1], undefined, 'base')
    }
  }

  return { aliases, joinOns }
}

function splitTopLevelComma(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let inQuote = false
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === "'") {
      if (inQuote && text[i + 1] === "'") { i++; continue }
      inQuote = !inQuote
      continue
    }
    if (inQuote) continue
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && ch === ',') {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts.map((p) => p.trim()).filter(Boolean)
}

function clauseAfter(text: string, keyword: string): string {
  const match = new RegExp(`\\b${keyword}\\b`, 'i').exec(text)
  if (!match) return ''
  const rest = text.slice(match.index + match[0].length)
  const end = /\b(GROUP BY|ORDER BY|LIMIT|RETURNING|HAVING|UNION|INTERSECT|EXCEPT|FOR UPDATE|FOR SHARE|OFFSET|ON CONFLICT)\b/i.exec(rest)
  return end ? rest.slice(0, end.index) : rest
}

/** Extract the `DO UPDATE SET ... WHERE <clause>` predicate if present. */
function onConflictWhereClause(text: string): string {
  const m = /\bON\s+CONFLICT\b[\s\S]*?\bDO\s+UPDATE\b[\s\S]*?\bWHERE\b/i.exec(text)
  if (!m) return ''
  const rest = text.slice(m.index + m[0].length)
  const end = /\bRETURNING\b/i.exec(rest)
  return (end ? rest.slice(0, end.index) : rest).trim()
}

/**
 * Judge one resolved query. Each UNION/INTERSECT/EXCEPT branch and each
 * subquery is evaluated in its own isolated scope with NO alias pooling.
 */
export function unscopedTables(
  query: SqlQuery,
  sql: string,
  authorizedParent?: string,
): Array<{ table: string; reason: string }> {
  const normalized = normalizeSql(sql)
  const counter = { n: 0 }
  const out: Array<{ table: string; reason: string }> = []
  evaluateSqlTree(query, normalized, authorizedParent, new Map(), counter, out)
  return out
}

function evaluateSqlTree(
  query: SqlQuery,
  sql: string,
  authorizedParent: string | undefined,
  ancestorAliases: ReadonlyMap<string, Alias>,
  counter: { n: number },
  out: Array<{ table: string; reason: string }>,
): boolean {
  const branches = splitSetOps(sql)
  let allScoped = true
  for (const branch of branches) {
    const ok = evaluateSingleScope(query, branch, authorizedParent, ancestorAliases, counter, out)
    if (!ok) allScoped = false
  }
  return allScoped
}

function evaluateSingleScope(
  query: SqlQuery,
  branchSql: string,
  authorizedParent: string | undefined,
  ancestorAliases: ReadonlyMap<string, Alias>,
  counter: { n: number },
  out: Array<{ table: string; reason: string }>,
): boolean {
  const { text: scope, children } = extractDirectSubqueries(branchSql, counter)
  const childMap = new Map(children.map((c) => [c.marker, c.sql]))

  const { aliases, joinOns } = parseTablesAndJoins(scope)
  const byAlias = new Map<string, Alias>()
  for (const a of aliases) {
    if (!byAlias.has(a.alias)) byAlias.set(a.alias, a)
  }
  const fallback = aliases.length === 1 ? (aliases[0]?.alias ?? '') : ''
  const resolve = (qualifier: string | undefined) => qualifier ?? fallback

  const predicates: Predicate[] = []
  const visibility: Array<{ alias: string; kind: string }> = []

  // INSERT ... VALUES (...) [ON CONFLICT ... DO UPDATE ...] [RETURNING ...]
  const insertMatch =
    /\bINSERT\s+INTO\s+((?:"?[a-z_][a-z0-9_]*"?\.)?"?[a-z_][a-z0-9_]*"?)\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\)/i.exec(scope)
  if (insertMatch && (/\bRETURNING\b/i.test(scope) || /\bDO\s+UPDATE\b/i.test(scope))) {
    const targetTable = normalizeTableIdent(insertMatch[1] ?? '')
    const columns = (insertMatch[2] ?? '').split(',').map((c) => c.trim().replace(/^"|"$/g, '').toLowerCase())
    const values = splitTopLevelComma(insertMatch[3] ?? '')
    const hasDoUpdate = /\bON\s+CONFLICT\b[\s\S]*?\bDO\s+UPDATE\b/i.test(scope)
    let allowedCols: Set<string> | undefined
    if (hasDoUpdate) {
      // On `ON CONFLICT (cols) DO UPDATE ... RETURNING`, a conflicting existing
      // row is returned, so ONLY conflict-target columns (or DO UPDATE WHERE
      // predicates) prove ownership of the returned row!
      const conflictTarget = /\bON\s+CONFLICT\s*\(([^)]+)\)\s*DO\s+UPDATE\b/i.exec(scope)
      allowedCols = new Set(
        conflictTarget
          ? conflictTarget[1]!.split(',').map((c) => c.trim().replace(/^"|"$/g, '').toLowerCase())
          : [],
      )
    }
    columns.forEach((column, i) => {
      if (allowedCols && !allowedCols.has(column)) return
      const val = (values[i] ?? '').trim()
      if (/^\$\d+$/.test(val)) {
        predicates.push({ alias: targetTable, column, value: val, allValues: [val] })
      }
    })
  }

  const collectConjunct = (conjunct: string, onJoin?: { kind: JoinKind; rightAlias: string }) => {
    const pattern = visibilityPattern(conjunct, query, childMap, byAlias, resolve)
    if (pattern) {
      // LEFT JOIN ... ON never filters the left table!
      if (!onJoin || onJoin.kind === 'inner' || (onJoin.kind === 'left' && pattern.alias === onJoin.rightAlias)) {
        visibility.push(pattern)
      }
      return
    }
    if (/\bOR\b/i.test(conjunct)) return // unrecognised OR proves nothing

    // `col IN ($1, $2, ...)` or `col IN (SUBQUERY_0)`
    const inMatch = /^\(?\s*(?:(\w+)\.)?(\w+)\s+IN\s*\(([^)]+)\)\s*\)?$/i.exec(conjunct)
    if (inMatch) {
      const aliasName = resolve(inMatch[1])
      const col = (inMatch[2] ?? '').toLowerCase()
      const items = splitTopLevelComma(inMatch[3] ?? '').map((s) => s.trim()).filter(Boolean)
      if (items.length > 0) {
        predicates.push({ alias: aliasName, column: col, value: items[0]!, allValues: items, onJoin })
      }
      return
    }

    // `col = ANY($1)`
    const anyMatch = /^\(?\s*(?:(\w+)\.)?(\w+)\s*=\s*ANY\(\s*(\$\d+)\s*\)\s*\)?$/i.exec(conjunct)
    if (anyMatch) {
      const val = anyMatch[3] ?? ''
      predicates.push({ alias: resolve(anyMatch[1]), column: (anyMatch[2] ?? '').toLowerCase(), value: val, allValues: [val], onJoin })
      return
    }

    // `col = $1` or `col = other.col` or `col = (SUBQUERY_0)` (also handles `$1 = col`)
    const eqMatch = /^\(?\s*(?:(\w+)\.)?(\w+)\s*=\s*\(?\s*(\$\d+|(?:\w+\.)?\w+|SUBQUERY_\d+)\s*\)?\s*\)?$/i.exec(conjunct)
    if (eqMatch) {
      const val = eqMatch[3] ?? ''
      predicates.push({ alias: resolve(eqMatch[1]), column: (eqMatch[2] ?? '').toLowerCase(), value: val, allValues: [val], onJoin })
      return
    }
    const revEq = /^\(?\s*(\$\d+)\s*=\s*(?:(\w+)\.)?(\w+)\s*\)?$/i.exec(conjunct)
    if (revEq) {
      const val = revEq[1] ?? ''
      predicates.push({ alias: resolve(revEq[2]), column: (revEq[3] ?? '').toLowerCase(), value: val, allValues: [val], onJoin })
    }
  }

  for (const c of splitAnd(clauseAfter(scope, 'WHERE'))) collectConjunct(c)
  for (const c of splitAnd(onConflictWhereClause(scope))) collectConjunct(c)
  for (const j of joinOns) {
    for (const c of splitAnd(j.onText)) {
      collectConjunct(c, { kind: j.kind, rightAlias: j.rightAlias })
    }
  }

  // Evaluate child subqueries first? Wait: correlated subqueries read OUR
  // aliases' proofs, while `col IN (SUBQUERY_0)` needs to know if the child
  // subquery itself was scoped. So we compute our direct proofs + intra-scope
  // joins first, then evaluate child subqueries with our aliases as read-only
  // ancestors, and check `subquery:` validity!

  const allTrusted = (values: readonly string[], kind: ProvenanceKind): boolean =>
    values.length > 0 && values.every((v) => query.params.get(v)?.kind === kind)

  const allPlaceholders = (values: readonly string[]): boolean =>
    values.length > 0 && values.every((v) => /^\$\d+$/.test(v))

  const allGatedMatch = (values: readonly string[], alias: Alias, column: string, entry: DataOwner | undefined): boolean =>
    values.length > 0 &&
    values.every((v) => {
      const prov = query.params.get(v)
      return prov ? gatedMatches(prov, alias, column, entry) : false
    })

  // Apply direct proofs to local aliases.
  for (const alias of aliases) {
    const entry = OWNERS.get(alias.table)
    if (visibility.some((v) => v.alias === alias.alias)) alias.proofs.add('visibility')
    for (const p of predicates) {
      if (p.alias !== alias.alias) continue
      // LEFT JOIN ... ON never filters the left table; RIGHT JOIN ... ON never filters the right table; FULL never filters either.
      if (p.onJoin) {
        if (p.onJoin.kind === 'left' && alias.alias !== p.onJoin.rightAlias) continue
        if (p.onJoin.kind === 'right' && alias.alias === p.onJoin.rightAlias) continue
        if (p.onJoin.kind === 'full') continue
      }
      if (p.column === 'org_id' && allTrusted(p.allValues, 'org')) alias.proofs.add('org')
      if (alias.table === 'orgs' && p.column === 'id' && allTrusted(p.allValues, 'org')) alias.proofs.add('org')
      if (USER_COLUMNS.has(p.column) && allTrusted(p.allValues, 'user')) alias.proofs.add('user')
      if (alias.table === 'users' && p.column === 'id' && allTrusted(p.allValues, 'user')) alias.proofs.add('user')
      if (TOKEN_COLUMNS.has(p.column) && allPlaceholders(p.allValues)) alias.proofs.add('token')
      if (allGatedMatch(p.allValues, alias, p.column, entry)) alias.proofs.add(`gated:${p.column}`)
      if (authorizedParent && entry && parentColumnsOf(entry).includes(p.column) && allPlaceholders(p.allValues)) {
        alias.proofs.add('authorized-parent')
      }
      if (authorizedParent && p.column === 'id' && alias.table === authorizedParent && allPlaceholders(p.allValues)) {
        alias.proofs.add('authorized-parent')
      }
    }
  }

  // Join propagation within this scope (and read-only from ancestorAliases for correlated subqueries).
  // Never mutate ancestorAliases!
  const lookupAlias = (name: string): { alias: Alias; isLocal: boolean } | undefined => {
    const local = byAlias.get(name)
    if (local) return { alias: local, isLocal: true }
    const anc = ancestorAliases.get(name)
    if (anc) return { alias: anc, isLocal: false }
    return undefined
  }

  for (let round = 0; round < 6; round++) {
    for (const p of predicates) {
      if (p.allValues.length !== 1) continue
      const match = /^(\w+)\.(\w+)$/.exec(p.value)
      if (!match) continue
      const leftRef = lookupAlias(p.alias)
      const rightRef = lookupAlias(match[1] ?? '')
      if (!leftRef || !rightRef) continue

      // Direction rules for outer joins:
      // - LEFT JOIN r ON ...: propagate ONLY into `r`, NEVER from `r` back to earlier tables!
      // - RIGHT JOIN r ON ...: propagate ONLY from `r` to left, NEVER into `r`.
      // - FULL JOIN: propagate in neither direction.
      const canPropInto = (target: Alias): boolean => {
        if (!p.onJoin) return true
        if (p.onJoin.kind === 'inner') return true
        if (p.onJoin.kind === 'left') return target.alias === p.onJoin.rightAlias
        if (p.onJoin.kind === 'right') return target.alias !== p.onJoin.rightAlias
        return false
      }

      if (leftRef.isLocal && canPropInto(leftRef.alias)) {
        propagate(leftRef.alias, p.column, rightRef.alias, match[2] ?? '')
      }
      if (rightRef.isLocal && canPropInto(rightRef.alias)) {
        propagate(rightRef.alias, match[2] ?? '', leftRef.alias, p.column)
      }
    }
  }

  // Build read-only ancestor map for child subqueries (local aliases shadow outer aliases).
  const nextAncestors = new Map<string, Alias>(ancestorAliases)
  for (const a of aliases) nextAncestors.set(a.alias, a)

  // Evaluate each child subquery in its own isolated scope!
  const childScoped = new Map<string, boolean>()
  for (const child of children) {
    const ok = evaluateSqlTree(query, child.sql, authorizedParent, nextAncestors, counter, out)
    childScoped.set(child.marker, ok)
  }

  // Only grant `subquery:<col>` proof when the child subquery has a real FROM
  // clause (never trivial `IN (SELECT $1)`) AND itself passed scoping.
  for (const alias of aliases) {
    for (const p of predicates) {
      if (p.alias !== alias.alias) continue
      if (p.allValues.length === 1 && p.value.startsWith('SUBQUERY_')) {
        const subSql = childMap.get(p.value) ?? ''
        if (/\bFROM\b/i.test(subSql) && childScoped.get(p.value) === true) {
          alias.proofs.add(`subquery:${p.column}`)
        }
      }
    }
  }

  // Judge every local alias in this scope.
  let scopeOk = true
  for (const alias of aliases) {
    if (alias.table === CLOSED_LIST_TABLE) {
      out.push({ table: alias.table, reason: 'the table name comes from a closed list, so no predicate can be checked' })
      scopeOk = false
      continue
    }
    const entry = OWNERS.get(alias.table)
    if (!entry) continue // information_schema and CTEs aren't in the data-owners register
    if (!isScoped(alias, entry)) {
      scopeOk = false
      out.push({
        table: alias.table,
        reason: `${alias.table} is ${describeScope(entry)}, but the query proves only [${[...alias.proofs].join(', ') || 'nothing'}]`,
      })
    }
  }
  return scopeOk
}

/**
 * Check whether a gated id (`prov`) legitimately vouches for `alias.table`
 * through `column`. A gated project id never vouches for `conversations.project_id`
 * or `devices.id`.
 */
function gatedMatches(
  prov: Provenance,
  alias: Alias,
  column: string,
  entry: DataOwner | undefined,
): boolean {
  if (prov.kind !== 'gated') return false
  if (prov.table === '__minted__') return column === 'id'
  if (!prov.table) return false
  if (alias.table === prov.table && column === 'id') return true
  if (entry && parentTableOf(entry) === prov.table && parentColumnOf(entry) === column) return true
  if (entry?.scope === 'user-in-org' && parentColumnsOf(entry).includes(column) && FK_COLUMN_TABLES[column] === prov.table) {
    return true
  }
  if (entry?.scope === 'mixed' && prov.table === 'projects' && entry.columns.project === column) return true
  return false
}

function propagate(alias: Alias, column: string, other: Alias, otherColumn: string): void {
  if (column === 'org_id' && otherColumn === 'org_id' && other.proofs.has('org')) alias.proofs.add('org')
  if (column === 'org_id' && other.table === 'orgs' && otherColumn === 'id' && other.proofs.has('org')) alias.proofs.add('org')
  if (USER_COLUMNS.has(column) && USER_COLUMNS.has(otherColumn) && other.proofs.has('user')) alias.proofs.add('user')
  const otherEntry = OWNERS.get(other.table)
  if (!otherEntry || !isScoped(other, otherEntry)) return
  if (column === 'org_id' && (otherColumn === 'org_id' || (other.table === 'orgs' && otherColumn === 'id'))) alias.proofs.add('org')
  if (USER_COLUMNS.has(column) && (USER_COLUMNS.has(otherColumn) || (other.table === 'users' && otherColumn === 'id'))) alias.proofs.add('user')
  const entry = OWNERS.get(alias.table)
  if (!entry) return
  if (/_id$/.test(column) && otherColumn === 'id' && other.proofs.has('org')) alias.proofs.add('org')
  // The parent a scoped row points at: one row, determined by that row.
  if (column === 'id' && /_id$/.test(otherColumn)) alias.proofs.add('joined-parent')
  // A child of a scoped parent, where the register says the owner is inherited.
  if (otherColumn === 'id' && parentColumnOf(entry) === column && parentTableOf(entry) === other.table) {
    alias.proofs.add('joined-child')
  }
  // Membership-style relations: users reached through a scoped membership.
  if (column === 'id' && USER_COLUMNS.has(otherColumn)) alias.proofs.add('joined-parent')
}

function parentColumnOf(entry: DataOwner): string | undefined {
  if (entry.scope === 'parent') return entry.columns.parent
  if (entry.scope === 'device') return entry.columns.device
  if (entry.scope === 'mixed') return entry.columns.conversation
  return undefined
}

function parentColumnsOf(entry: DataOwner): string[] {
  if (entry.scope === 'mixed') return Object.values(entry.columns).filter((c) => c.endsWith('_id') && c !== 'org_id' && c !== 'owner_user_id')
  if (entry.scope === 'user-in-org') return ['conversation_id', 'device_id', 'task_id']
  const one = parentColumnOf(entry)
  return one ? [one] : []
}

function parentTableOf(entry: DataOwner): string | undefined {
  if (entry.scope === 'parent') return entry.parentTable
  if (entry.scope === 'device') return 'devices'
  if (entry.scope === 'mixed') return 'conversations'
  return undefined
}

function describeScope(entry: DataOwner): string {
  switch (entry.scope) {
    case 'instance': return 'instance data'
    case 'user': return `a person's data (${entry.columns.user})`
    case 'org': return 'org data'
    case 'org-relation': return 'how a person relates to an org'
    case 'user-in-org': return `a person's data in an org (${entry.columns.user})`
    case 'device': return 'device data, owned through its device'
    case 'parent': return `owned through ${entry.parentTable}`
    case 'mixed': return 'a table whose rows mix owners'
    case 'transient': return 'short-lived sign-in machinery'
  }
}

export function isScoped(alias: Alias, entry: DataOwner): boolean {
  const has = (...names: string[]) => names.some((n) => alias.proofs.has(n))
  const gated = [...alias.proofs].some((p) => p.startsWith('gated:'))
  const joined = has('joined-parent', 'joined-child', 'authorized-parent')
  switch (entry.scope) {
    case 'instance':
      return true
    case 'org':
      return has('org', 'token') || joined || gated
    case 'user':
      return has('user', 'token') || joined || gated
    case 'org-relation':
      return has('org', 'user', 'token') || joined || gated
    case 'user-in-org':
      return has('user', 'visibility', 'token') || joined || gated
    case 'device':
      return gated || joined || has('visibility')
    case 'parent':
      return gated || joined || has('user', 'visibility', 'token') || [...alias.proofs].some((p) => p.startsWith('subquery:'))
    case 'mixed':
      return has('user', 'visibility', 'token') || gated || joined
    case 'transient':
      return has('token', 'user') || gated || joined
  }
}

/**
 * The OR shapes that really do express visibility. Every shape is strictly
 * anchored and arm-counted:
 * - Sharee EXISTS rejects any OR or set-op inside the subquery.
 * - Workspace owner-or-shared applies ONLY to `workspaces`, never to `devices`.
 * - Prompt private-or-project requires the exact 2-arm shape and a gated project id.
 * - Creator-or-sharee / artifact three-way requires exact anchored arms.
 */
function visibilityPattern(
  conjunct: string,
  query: SqlQuery,
  subqueries: ReadonlyMap<string, string>,
  byAlias: ReadonlyMap<string, Alias>,
  resolve: (qualifier: string | undefined) => string,
): { alias: string; kind: string } | undefined {
  const trustedUser = (placeholder: string | undefined) =>
    placeholder !== undefined && query.params.get(placeholder)?.kind === 'user'

  /** Validate a sharee EXISTS subquery strictly: no OR, no set-op, exact AND conjuncts. */
  const parseShareExists = (marker: string): { outerAlias: string } | undefined => {
    const sub = subqueries.get(marker)
    if (!sub) return undefined
    if (splitSetOps(sub).length !== 1) return undefined
    if (!/\bFROM\s+(?:"?public"?\.)?"?conversation_shares"?\b/i.test(sub)) return undefined
    const where = clauseAfter(sub, 'WHERE')
    if (!where) return undefined
    const subConjuncts = splitAnd(where)
    if (subConjuncts.length === 0) return undefined
    // Reject ANY OR inside the sharee EXISTS subquery (e.g. `OR 1=1`)!
    if (subConjuncts.some((c) => /\bOR\b/i.test(c))) return undefined
    let hasTrustedUser = false
    let outerAlias: string | undefined
    for (const c of subConjuncts) {
      const userM = /^\(?\s*(?:\w+\.)?shared_with_user_id\s*=\s*(\$\d+)\s*\)?$/i.exec(c)
      if (userM && trustedUser(userM[1])) hasTrustedUser = true
      const convM = /^\(?\s*(?:\w+\.)?conversation_id\s*=\s*(\w+)\.(?:id|conversation_id)\s*\)?$/i.exec(c)
      if (convM && convM[1]) outerAlias = convM[1]
    }
    return hasTrustedUser && outerAlias ? { outerAlias } : undefined
  }

  // 1. Anchored sharee-only: `EXISTS (SUBQUERY_k)`
  const onlyExists = /^\(?\s*EXISTS\s*\((SUBQUERY_\d+)\)\s*\)?$/i.exec(conjunct)
  if (onlyExists) {
    const share = parseShareExists(onlyExists[1]!)
    if (share) return { alias: share.outerAlias, kind: 'sharee' }
    return undefined
  }

  if (!/\bOR\b/i.test(conjunct)) return undefined

  // 2. Workspace owner-or-shared (workspaces ONLY, exact 2-arm anchored OR):
  //    `(owner_user_id IS NULL OR owner_user_id = $user)` or reversed.
  const wsA = /^\(?\s*(?:(\w+)\.)?owner_user_id\s+IS\s+NULL\s+OR\s+(?:(\w+)\.)?owner_user_id\s*=\s*(\$\d+)\s*\)?$/i.exec(conjunct)
  const wsB = /^\(?\s*(?:(\w+)\.)?owner_user_id\s*=\s*(\$\d+)\s+OR\s+(?:(\w+)\.)?owner_user_id\s+IS\s+NULL\s*\)?$/i.exec(conjunct)
  const wsMatch = wsA ?? wsB
  if (wsMatch) {
    const q1 = wsA ? wsA[1] : wsB![1]
    const q2 = wsA ? wsA[2] : wsB![3]
    const userPh = wsA ? wsA[3] : wsB![2]
    const aliasName = resolve(q1 ?? q2)
    const target = byAlias.get(aliasName)
    if (
      target?.table === 'workspaces' &&
      resolve(q1) === resolve(q2) &&
      trustedUser(userPh)
    ) {
      return { alias: aliasName, kind: 'owner-or-shared' }
    }
    return undefined
  }

  // 3. Private-or-project prompts (saved_prompts ONLY, exact 2-arm anchored OR):
  //    `(user_id = $user AND project_id IS NULL) OR ($p[::text] IS NOT NULL AND project_id = $p)`
  const promptRe =
    /^\(?\s*\(?\s*(?:(\w+)\.)?user_id\s*=\s*(\$\d+)\s+AND\s+(?:(\w+)\.)?project_id\s+IS\s+NULL\s*\)?\s+OR\s+\(?\s*(?:(\$\d+)(?:::[a-z_]+)?\s+IS\s+NOT\s+NULL\s+AND\s+)?(?:(\w+)\.)?project_id\s*=\s*(\$\d+)\s*\)?\s*\)?$/i
  const promptM = promptRe.exec(conjunct)
  if (promptM) {
    const aliasName = resolve(promptM[1] ?? promptM[3] ?? promptM[5])
    const target = byAlias.get(aliasName)
    const userPh = promptM[2]
    const guardPh = promptM[4]
    const projPh = promptM[6]
    const projProv = projPh ? query.params.get(projPh) : undefined
    if (
      target?.table === 'saved_prompts' &&
      trustedUser(userPh) &&
      (!guardPh || guardPh === projPh) &&
      projProv?.kind === 'gated' &&
      projProv.table === 'projects'
    ) {
      return { alias: aliasName, kind: 'private-or-project' }
    }
    return undefined
  }

  // 4. Creator-or-sharee (and the rich_artifacts three-way adding standalone project artifacts).
  const existsMarkers = [...conjunct.matchAll(/EXISTS\s*\((SUBQUERY_\d+)\)/gi)]
  if (existsMarkers.length === 1) {
    const share = parseShareExists(existsMarkers[0]![1]!)
    const creator = /(?:(\w+)\.)?(user_id|created_by|owner_user_id)\s*=\s*(\$\d+)/i.exec(conjunct)
    if (share && creator && trustedUser(creator[3])) {
      const aliasName = resolve(creator[1])
      const target = byAlias.get(aliasName)
      if (share.outerAlias !== aliasName) return undefined
      const rest = conjunct
        .replace(/EXISTS\s*\(SUBQUERY_\d+\)/i, 'SHARES')
        .replace(/(?:\w+\.)?(?:user_id|created_by|owner_user_id)\s*=\s*\$\d+/i, 'CREATOR')
        .replace(
          /\(?\s*(?:\w+\.)?conversation_id\s+IS\s+NULL\s+AND\s+(?:\w+\.)?project_id\s+IS\s+NOT\s+NULL\s+AND\s+(?:\w+\.)?origin\s*=\s*'user'\s*\)?/i,
          'PROJECT',
        )
      const arms = rest.replace(/^\(|\)$/g, '').trim().split(/\s+OR\s+/i).map((a) => a.trim())
      const validArms = target?.table === 'rich_artifacts'
        ? new Set(['CREATOR', 'SHARES', 'PROJECT'])
        : new Set(['CREATOR', 'SHARES'])
      if (arms.length >= 2 && arms.length <= validArms.size && arms.every((a) => validArms.has(a))) {
        return { alias: aliasName, kind: 'creator-or-sharee' }
      }
    }
  }

  return undefined
}

/** Every finding in a set of queries, one per table per query. */
export function sqlFindings(
  queries: readonly SqlQuery[],
  authorizedParents: ReadonlyMap<string, string>,
): SqlFinding[] {
  const findings: SqlFinding[] = []
  for (const query of queries) {
    const parent = authorizedParents.get(`${query.file}:${query.functionName}`)
    const seen = new Map<string, string>()
    for (const variant of query.variants) {
      for (const finding of unscopedTables(query, variant, parent)) {
        if (!seen.has(finding.table)) seen.set(finding.table, finding.reason)
      }
    }
    for (const [table, reason] of seen) {
      findings.push({ query, table, fingerprint: fingerprint(query.variants.join(' || ')), reason })
    }
  }
  return findings
}

export const findingKey = (finding: { query: SqlQuery; table: string; fingerprint: string }): string =>
  `${finding.query.file} ${finding.query.functionName} ${finding.table} ${finding.fingerprint}`

/* ------------------------------------------------------------------------- */
/* Authorized-parent call sites                                               */
/* ------------------------------------------------------------------------- */

export interface AuthorizedParentHelper {
  file: string
  name: string
  /** Which argument carries the parent id, by parameter name. */
  parameter: string
  parentTable: string
  note: string
}

/**
 * Check that every caller of a declared helper hands it an id it earned:
 * gated for the helper's parent table, passed through from another declared
 * helper, or named in DECLARED_HELPER_CALLERS.
 */
export function checkAuthorizedParentCallSites(
  set: SourceSet,
  helpers: readonly AuthorizedParentHelper[],
  maintenance: ReadonlySet<string>,
): string[] {
  const problems: string[] = []
  const declaredByKey = new Map(helpers.map((h) => [`${h.file}:${h.name}`, h]))
  for (const file of set.files.values()) {
    for (const call of callsIn(file.sf)) {
      if (!ts.isIdentifier(call.node.expression)) continue
      const target = resolveCallee(set, file, call.name, enclosingFunctionsOf(call.node))
      if (!target || !target.node) continue
      const helper = declaredByKey.get(`${target.file}:${target.name}`)
      if (!helper) continue
      const index = target.node.parameters.findIndex(
        (p) => ts.isIdentifier(p.name) && p.name.text === helper.parameter,
      )
      const argument = call.node.arguments[index]
      const caller = functionNameFor(file, call.node)
      if (caller === helper.name && file.rel === helper.file) continue
      if (maintenance.has(`${file.rel}:${caller}`)) continue
      if (helpers.some((h) => h.file === file.rel && h.name === caller)) continue
      const ctx = contextFor(set, file, call.node)
      const provenance = provenanceOf(ctx, argument)
      if (provenance.kind === 'gated' && (!provenance.table || provenance.table === helper.parentTable || provenance.table === '__minted__')) {
        continue
      }
      // Also accept when a real gate (resolved to its defining file) for the matching
      // parent table was called earlier in the same function with this same id variable.
      const text = argument?.getText() ?? ''
      if (idVouchedByEarlierGate(ctx, text, helper.parentTable)) continue
      problems.push(
        `${file.rel}:${lineOf(file, call.node)} (${caller}) [category: authorized-parent-caller] calls ${helper.name} with ${text || 'nothing'} (${provenance.detail}), ` +
          `which no gate vouched for (${helper.parentTable}). Load the ${helper.parentTable} row through its gate first, or declare this caller in DECLARED_HELPER_CALLERS in test/registers/sql-exceptions.ts.`,
      )
    }
  }
  return problems
}

function isDeadBranchNode(node: ts.Node, stop: ts.Node): boolean {
  let cur: ts.Node = node
  while (cur.parent && cur.parent !== stop) {
    const parent: ts.Node = cur.parent
    if (ts.isIfStatement(parent)) {
      const cond = unwrap(parent.expression)
      if (cur === parent.thenStatement) {
        if (
          cond.kind === ts.SyntaxKind.FalseKeyword ||
          cond.kind === ts.SyntaxKind.NullKeyword ||
          (ts.isIdentifier(cond) && cond.text === 'undefined') ||
          (ts.isNumericLiteral(cond) && cond.text === '0') ||
          (ts.isPrefixUnaryExpression(cond) &&
            cond.operator === ts.SyntaxKind.ExclamationToken &&
            unwrap(cond.operand).kind === ts.SyntaxKind.TrueKeyword)
        ) {
          return true
        }
      } else if (parent.elseStatement && cur === parent.elseStatement) {
        if (cond.kind === ts.SyntaxKind.TrueKeyword) return true
      }
    }
    cur = parent
  }
  return false
}

function blockAlwaysExits(stmt: ts.Statement): boolean {
  const stmts = ts.isBlock(stmt) ? stmt.statements : [stmt]
  for (const s of stmts) {
    if (ts.isThrowStatement(s) || ts.isReturnStatement(s)) return true
  }
  return false
}

function isInSwallowedTry(node: ts.Node, stop: ts.Node): boolean {
  let cur: ts.Node = node
  while (cur.parent && cur.parent !== stop) {
    const parent: ts.Node = cur.parent
    if (ts.isTryStatement(parent) && cur === parent.tryBlock && parent.catchClause) {
      if (!blockAlwaysExits(parent.catchClause.block)) return true
    }
    cur = parent
  }
  return false
}

function gateCallerArgsUntrusted(
  ctx: Context,
  call: ts.CallExpression,
  resolved: { file: string; name: string; node?: FunctionNode },
): boolean {
  const params = resolved.node?.parameters
  if (!params) return false
  for (let i = 0; i < params.length; i++) {
    const param = params[i]!
    if (!ts.isIdentifier(param.name)) continue
    if (!/^(?:caller)?user_?id$/i.test(param.name.text)) continue
    const arg = call.arguments[i]
    if (!arg) return true
    const raw = arg.getText()
    if (/^request\.(?:params|body|query)\b/.test(raw)) return true
    const prov = provenanceOf(ctx, arg)
    if (prov.kind !== 'user') return true
  }
  return false
}

function idVouchedByEarlierGate(ctx: Context, argText: string, parentTable: string): boolean {
  if (!/^[A-Za-z_$][\w$]*(\.id)?$/.test(argText)) return false
  const ident = argText.split('.')[0]!
  for (const fn of ctx.enclosing) {
    let found = false
    walkOwnBody(fn, (child) => {
      if (found || child.getStart() >= ctx.queryPos) return
      if (ts.isCallExpression(child) && ts.isIdentifier(child.expression)) {
        const resolved = resolveCallee(ctx.set, ctx.file, child.expression.text, ctx.enclosing)
        const gate = resolved ? GATES_BY_KEY.get(`${resolved.file}:${resolved.name}`) : undefined
        if (gate && gate.table === parentTable && resolved) {
          if (isDeadBranchNode(child, fn)) return
          if (isInSwallowedTry(child, fn)) return
          if (gateCallerArgsUntrusted(ctx, child, resolved)) return
          if (child.arguments.some((a) => a.getText() === ident || a.getText() === argText)) {
            found = true
          }
        }
      }
    })
    if (found) return true
  }
  return false
}

/* ------------------------------------------------------------------------- */
/* Post-check helper call sites                                               */
/* ------------------------------------------------------------------------- */

export interface PostCheckHelper {
  file: string
  name: string
  /** Table the post-check helper loads. */
  table: string
  /** Parameter name that carries the object id (e.g. 'conversationId', 'artifactId', 'deviceId'). */
  idParameter: string
  note: string
}

export interface PostCheckCaller {
  file: string
  functionName: string
  helper: string
  reason: string
  /** Source text that MUST exist inside the calling function (not just anywhere in the file). */
  mustContain?: string
}

/**
 * Check every call site of declared post-check helpers (`findConversationRow`,
 * `requireConversationRow`, `getRichArtifactRow`, `loadOrgDevice`, etc.).
 * A call site passes only if:
 * - it is another declared post-check helper (wrapper) or authorized-parent helper, OR
 * - the id argument is already gated for the helper's table, OR
 * - the caller is declared in `callers` with a reason and (when applicable) a
 *   `mustContain` check verified inside that calling function's own source.
 */
export function checkPostCheckCallSites(
  set: SourceSet,
  helpers: readonly PostCheckHelper[],
  callers: readonly PostCheckCaller[],
  authorizedHelpers: readonly AuthorizedParentHelper[] = [],
): string[] {
  const problems: string[] = []
  const helperByKey = new Map(helpers.map((h) => [`${h.file}:${h.name}`, h]))
  const callerKey = (file: string, fn: string, helper: string) => `${file} ${fn} ${helper}`
  const declaredCallers = new Map<string, PostCheckCaller>()
  for (const c of callers) {
    const k = callerKey(c.file, c.functionName, c.helper)
    if (declaredCallers.has(k)) {
      problems.push(`duplicate POST_CHECK_CALLERS entry in test/registers/sql-exceptions.ts: ${k}`)
    }
    declaredCallers.set(k, c)
    if (c.reason.trim().length < 20) {
      problems.push(`${c.file} (${c.functionName}) [category: post-check-caller] needs a real reason in POST_CHECK_CALLERS in test/registers/sql-exceptions.ts.`)
    }
  }

  const matchedCallers = new Set<string>()

  for (const file of set.files.values()) {
    for (const call of callsIn(file.sf)) {
      if (!ts.isIdentifier(call.node.expression)) continue
      const target = resolveCallee(set, file, call.name, enclosingFunctionsOf(call.node))
      if (!target || !target.node) continue
      const helper = helperByKey.get(`${target.file}:${target.name}`)
      if (!helper) continue

      const callerName = functionNameFor(file, call.node)
      if (callerName === helper.name && file.rel === helper.file) continue
      // Wrappers (another post-check helper) and authorized-parent helpers delegate up the chain.
      if (helpers.some((h) => h.file === file.rel && h.name === callerName)) continue
      if (authorizedHelpers.some((h) => h.file === file.rel && h.name === callerName)) continue

      const index = target.node.parameters.findIndex(
        (p) => ts.isIdentifier(p.name) && p.name.text === helper.idParameter,
      )
      const argument = index >= 0 ? call.node.arguments[index] : undefined
      const ctx = contextFor(set, file, call.node)
      const prov = provenanceOf(ctx, argument)
      if (prov.kind === 'gated' && prov.table === helper.table) continue

      const k = callerKey(file.rel, callerName, helper.name)
      const declared = declaredCallers.get(k)
      if (!declared) {
        problems.push(
          `${file.rel}:${lineOf(file, call.node)} (${callerName}) [category: post-check-caller] calls post-check helper ${helper.name} with ${argument?.getText() ?? 'nothing'} (${prov.detail}). ` +
            `Route the id through a ${helper.table} gate instead, or declare this caller with its post-check in POST_CHECK_CALLERS in test/registers/sql-exceptions.ts.`,
        )
        continue
      }
      matchedCallers.add(k)
      if (declared.mustContain) {
        const fnText = scopedFunctionTextFor(call.node)
        if (!fnText.includes(declared.mustContain)) {
          problems.push(
            `${file.rel}:${lineOf(file, call.node)} (${callerName}) [category: post-check-caller] rests on \`${declared.mustContain}\`, ` +
              'which does not exist inside the calling function. Update the post-check or POST_CHECK_CALLERS in test/registers/sql-exceptions.ts.',
          )
        }
      }
    }
  }

  for (const c of callers) {
    const k = callerKey(c.file, c.functionName, c.helper)
    if (!matchedCallers.has(k)) {
      problems.push(
        `stale POST_CHECK_CALLERS entry in test/registers/sql-exceptions.ts: ${c.file} (${c.functionName}) -> ${c.helper} [category: post-check-caller]. Drop or update it.`,
      )
    }
  }

  return problems
}

/* ------------------------------------------------------------------------- */
/* Exception checking (scoped mustContain + actionable errors)                */
/* ------------------------------------------------------------------------- */

export interface SqlExceptionLike {
  file: string
  functionName: string
  table: string
  fingerprint: string
  category?: string
  reason: string
  /** Source text that MUST exist inside the scoped enclosing function (not just anywhere in the file). */
  mustContain?: string
}

/**
 * Judge findings against exceptions. `mustContain` is verified strictly inside
 * the matching finding's enclosing function (`finding.query.functionText`),
 * never against the whole file or whole server.
 */
export interface CheckSqlExceptionsOptions {
  /** Pre-existing duplicate finding keys explicitly tolerated until their queries are split or renamed. */
  allowDuplicateKeys?: ReadonlySet<string>
}

export function checkSqlExceptions(
  findings: readonly SqlFinding[],
  exceptions: readonly SqlExceptionLike[],
  options: CheckSqlExceptionsOptions = {},
): string[] {
  const problems: string[] = []
  const key = (e: SqlExceptionLike) => `${e.file} ${e.functionName} ${e.table} ${e.fingerprint}`
  const declared = new Map<string, SqlExceptionLike>()
  for (const exception of exceptions) {
    if (declared.has(key(exception))) {
      problems.push(`duplicate SQL exception in test/registers/sql-exceptions.ts: ${key(exception)}`)
    }
    declared.set(key(exception), exception)
    if (exception.reason.trim().length < 25) {
      problems.push(
        `${exception.file} (${exception.functionName}) [category: ${exception.category ?? 'unknown'}] needs a reason a reviewer can check in test/registers/sql-exceptions.ts, not a shrug`,
      )
    }
  }

  const found = new Map<string, SqlFinding>()
  const findingCounts = new Map<string, number>()
  for (const finding of findings) {
    const k = findingKey(finding)
    findingCounts.set(k, (findingCounts.get(k) ?? 0) + 1)
    if (findingCounts.get(k)! === 2 && !options.allowDuplicateKeys?.has(k)) {
      problems.push(
        `duplicate SQL finding key covers multiple queries in the same function: ${k} ` +
          '(split or distinguish the queries so one exception cannot silently cover more than one finding).',
      )
    }
    found.set(k, finding)
    const exception = declared.get(k)
    if (!exception) {
      problems.push(
        `${finding.query.file}:${finding.query.line} (${finding.query.functionName}) [category: sql-owner-predicate] reads ${finding.table} without proving its owner: ${finding.reason}. ` +
          `Add the predicate, route the id through a gate, or declare a fingerprinted exception (${finding.fingerprint}) in SQL_EXCEPTIONS in test/registers/sql-exceptions.ts.`,
      )
      continue
    }
    if (exception.mustContain && !finding.query.functionText.includes(exception.mustContain)) {
      problems.push(
        `${finding.query.file}:${finding.query.line} (${finding.query.functionName}) [category: ${exception.category ?? 'sql-exception'}] rests on \`${exception.mustContain}\`, ` +
          'which does not exist inside that function. Restore the check or update SQL_EXCEPTIONS in test/registers/sql-exceptions.ts.',
      )
    }
  }

  for (const exception of exceptions) {
    if (!found.has(key(exception))) {
      problems.push(
        `stale SQL exception in test/registers/sql-exceptions.ts: ${exception.file} (${exception.functionName}) ${exception.table} [category: ${exception.category ?? 'unknown'}] (${exception.fingerprint}). The query changed or went away, so make the claim again or drop it.`,
      )
    }
  }
  return problems
}
