/**
 * Shared TypeScript-compiler-API plumbing for the register guards.
 *
 * The guards read the real server source rather than a hand-kept copy of
 * it, and they read it through the compiler the project already depends
 * on instead of through regular expressions over text. That choice is the
 * difference between a guard and a suggestion: a regex happily matches a
 * route inside a comment and misses one behind a template literal.
 *
 * What lives here is deliberately small — files, their top-level and
 * nested named functions, imports, top-level variables, and call
 * discovery. Route and SQL meaning live in their own modules, and the
 * checkers that judge declarations take plain data so tests can feed them
 * doctored inputs without touching the disk.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export { ts }

/** apps/server/src, resolved from this file so tests can run from anywhere. */
export const SRC_ROOT = fileURLToPath(new URL('../../src', import.meta.url))

export type FunctionNode = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression

export interface SourceFileInfo {
  /** Path relative to src, with forward slashes ('routes/chat.ts'). */
  rel: string
  text: string
  sf: ts.SourceFile
  /** Named functions, top-level first; a nested name never shadows an exported one. */
  functions: Map<string, FunctionNode>
  /** Local import name to the file and original name it came from. */
  imports: Map<string, { file: string; name: string }>
  /** Top-level variable initializers by name. */
  topVars: Map<string, ts.Expression>
}

export interface SourceSet {
  files: Map<string, SourceFileInfo>
}

export function eachNode(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node)
  node.forEachChild((child) => eachNode(child, visit))
}

/** Build a source set from plain texts, which is how the self-tests feed snippets in. */
export function sourceSetFromTexts(texts: Record<string, string>): SourceSet {
  const files = new Map<string, SourceFileInfo>()
  for (const [rel, text] of Object.entries(texts)) {
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true)
    const info: SourceFileInfo = { rel, text, sf, functions: new Map(), imports: new Map(), topVars: new Map() }
    for (const statement of sf.statements) {
      if (
        ts.isImportDeclaration(statement) &&
        statement.importClause?.namedBindings &&
        ts.isNamedImports(statement.importClause.namedBindings) &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const spec = statement.moduleSpecifier.text
        if (spec.startsWith('.')) {
          const target = normalize(join(dirname(rel), spec.replace(/\.js$/, '.ts'))).replaceAll('\\', '/')
          for (const element of statement.importClause.namedBindings.elements) {
            info.imports.set(element.name.text, { file: target, name: (element.propertyName ?? element.name).text })
          }
        }
      }
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        info.functions.set(statement.name.text, statement)
      }
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer) {
            info.topVars.set(declaration.name.text, declaration.initializer)
            if (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)) {
              info.functions.set(declaration.name.text, declaration.initializer)
            }
          }
        }
      }
    }
    // Nested named functions matter (route files define gates inside their
    // register function), but they never replace a top-level name.
    eachNode(sf, (node) => {
      if (ts.isFunctionDeclaration(node) && node.name && !info.functions.has(node.name.text)) {
        info.functions.set(node.name.text, node)
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
        !info.functions.has(node.name.text)
      ) {
        info.functions.set(node.name.text, node.initializer)
      }
    })
    files.set(rel, info)
  }
  return { files }
}

/** Every .ts file under apps/server/src. */
export function loadServerSources(root: string = SRC_ROOT): SourceSet {
  const texts: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.ts')) texts[relative(root, path).replaceAll('\\', '/')] = readFileSync(path, 'utf8')
    }
  }
  walk(root)
  return sourceSetFromTexts(texts)
}

/** Resolve a called name in one file to its definition, following one import. */
export function resolveFunction(
  set: SourceSet,
  from: SourceFileInfo,
  name: string,
): { file: string; name: string; node: FunctionNode } | undefined {
  const local = from.functions.get(name)
  if (local) return { file: from.rel, name, node: local }
  const imported = from.imports.get(name)
  if (!imported) return undefined
  const node = set.files.get(imported.file)?.functions.get(imported.name)
  return node ? { file: imported.file, name: imported.name, node } : undefined
}

/** 'requireSession' for a plain call, '.push' for a method call, undefined otherwise. */
export function callName(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node)) return undefined
  if (ts.isIdentifier(node.expression)) return node.expression.text
  if (ts.isPropertyAccessExpression(node.expression)) return `.${node.expression.name.text}`
  return undefined
}

export interface CallSite {
  name: string
  node: ts.CallExpression
}

export function callsIn(node: ts.Node): CallSite[] {
  const out: CallSite[] = []
  eachNode(node, (child) => {
    const name = callName(child)
    if (name && ts.isCallExpression(child)) out.push({ name, node: child })
  })
  return out
}

/**
 * Names a piece of code reaches directly, plus the names one helper hop
 * reaches. One hop is the honest depth here: route handlers delegate to a
 * gate, and gates call requireSession, while a deeper walk would start
 * crediting a handler with whatever its grandchildren happen to do on
 * some other path.
 */
export function reachableCalls(
  set: SourceSet,
  from: SourceFileInfo,
  node: ts.Node,
): { direct: Set<string>; oneHop: Set<string> } {
  const direct = new Set(callsIn(node).map((c) => c.name))
  const oneHop = new Set<string>()
  for (const name of direct) {
    if (name.startsWith('.')) continue
    const fn = resolveFunction(set, from, name)
    if (fn) for (const call of callsIn(fn.node)) oneHop.add(call.name)
  }
  return { direct, oneHop }
}

/** A statically known string: a literal, a constant, or constants joined with +. */
export function staticString(set: SourceSet, from: SourceFileInfo, node: ts.Node | undefined, depth = 0): string | undefined {
  if (!node || depth > 6) return undefined
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isIdentifier(node)) {
    const local = from.topVars.get(node.text)
    if (local) return staticString(set, from, local, depth + 1)
    const imported = from.imports.get(node.text)
    const target = imported ? set.files.get(imported.file) : undefined
    if (imported && target) return staticString(set, target, target.topVars.get(imported.name), depth + 1)
    return undefined
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticString(set, from, node.left, depth + 1)
    const right = staticString(set, from, node.right, depth + 1)
    return left !== undefined && right !== undefined ? left + right : undefined
  }
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) return staticString(set, from, node.expression, depth + 1)
  return undefined
}

/** 1-based line of a node, for error messages a person can act on. */
export function lineOf(file: SourceFileInfo, node: ts.Node): number {
  return file.sf.getLineAndCharacterOfPosition(node.getStart()).line + 1
}

/** The nearest enclosing function of a node, if any. */
export function enclosingFunction(node: ts.Node): FunctionNode | ts.MethodDeclaration | undefined {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isArrowFunction(current) ||
      ts.isFunctionExpression(current) ||
      ts.isMethodDeclaration(current)
    ) {
      return current
    }
    current = current.parent
  }
  return undefined
}

/**
 * Evaluate a statically known boolean truthiness of an expression, or
 * undefined when its value depends on runtime state.
 */
export function staticBoolean(node: ts.Expression): boolean | undefined {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return staticBoolean(node.expression)
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (node.kind === ts.SyntaxKind.NullKeyword) return false
  if (ts.isIdentifier(node) && (node.text === 'undefined' || node.text === 'NaN')) return false
  if (ts.isNumericLiteral(node)) return Number(node.text) !== 0
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text.length > 0
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = staticBoolean(node.operand)
    return inner === undefined ? undefined : !inner
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const left = staticBoolean(node.left)
      if (left === false) return false
      if (left === true) return staticBoolean(node.right)
      return undefined
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      const left = staticBoolean(node.left)
      if (left === true) return true
      if (left === false) return staticBoolean(node.right)
      return undefined
    }
    if (
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken
    ) {
      const literalValue = (expr: ts.Expression): string | number | boolean | null | undefined | symbol => {
        const sym = Symbol.for('unknown')
        if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) return literalValue(expr.expression)
        if (expr.kind === ts.SyntaxKind.TrueKeyword) return true
        if (expr.kind === ts.SyntaxKind.FalseKeyword) return false
        if (expr.kind === ts.SyntaxKind.NullKeyword) return null
        if (ts.isIdentifier(expr) && expr.text === 'undefined') return undefined
        if (ts.isNumericLiteral(expr)) return Number(expr.text)
        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
        return sym
      }
      const sym = Symbol.for('unknown')
      const l = literalValue(node.left)
      const r = literalValue(node.right)
      if (l !== sym && r !== sym) {
        if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) return l === r
        if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken) return l !== r
        if (op === ts.SyntaxKind.EqualsEqualsToken) return l == r
        return l != r
      }
    }
  }
  return undefined
}

/** True when a statement unconditionally exits normal sequential control flow. */
export function isUnconditionalTerminator(stmt: ts.Statement): boolean {
  if (
    ts.isReturnStatement(stmt) ||
    ts.isThrowStatement(stmt) ||
    ts.isBreakStatement(stmt) ||
    ts.isContinueStatement(stmt)
  ) {
    return true
  }
  if (ts.isBlock(stmt)) {
    return stmt.statements.some((s) => isUnconditionalTerminator(s))
  }
  if (ts.isIfStatement(stmt)) {
    const cond = staticBoolean(stmt.expression)
    if (cond === true) return isUnconditionalTerminator(stmt.thenStatement)
    if (cond === false) return stmt.elseStatement ? isUnconditionalTerminator(stmt.elseStatement) : false
    return (
      isUnconditionalTerminator(stmt.thenStatement) &&
      !!stmt.elseStatement &&
      isUnconditionalTerminator(stmt.elseStatement)
    )
  }
  if (ts.isTryStatement(stmt)) {
    if (stmt.finallyBlock && isUnconditionalTerminator(stmt.finallyBlock)) return true
    return (
      isUnconditionalTerminator(stmt.tryBlock) &&
      (!stmt.catchClause || isUnconditionalTerminator(stmt.catchClause.block))
    )
  }
  return false
}

export interface ControlFlowCalls {
  /** Calls guaranteed to execute on the normal (non-early-error) path, including 1-hop guaranteed helpers. */
  guaranteed: Set<string>
  /** Calls on any statically live (non-dead, non-post-return, non-uncalled) path, including 1-hop live helpers. */
  live: Set<string>
  /** Direct live calls inside the node itself (before helper expansion). */
  directLive: Set<string>
}

function isNestedFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node)
  )
}

function collectLocalControlFlowCalls(root: ts.Node): { guaranteed: Set<string>; live: Set<string> } {
  const guaranteed = new Set<string>()
  const live = new Set<string>()

  const walkExpr = (expr: ts.Node, isGuaranteed: boolean, outG: Set<string>, outL: Set<string>): void => {
    if (isNestedFunctionLike(expr)) return
    if (ts.isCallExpression(expr)) {
      const name = callName(expr)
      if (name) {
        outL.add(name)
        if (isGuaranteed) outG.add(name)
      }
      // Handle IIFE: (() => ...)()
      const callee = ts.isParenthesizedExpression(expr.expression) ? expr.expression.expression : expr.expression
      if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) {
        walkBody(callee.body, isGuaranteed, outG, outL)
      } else {
        walkExpr(expr.expression, isGuaranteed, outG, outL)
      }
      for (const arg of expr.arguments) walkExpr(arg, isGuaranteed, outG, outL)
      return
    }
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        walkExpr(expr.left, isGuaranteed, outG, outL)
        const leftBool = staticBoolean(expr.left)
        if (leftBool === false) return
        walkExpr(expr.right, isGuaranteed && leftBool === true, outG, outL)
        return
      }
      if (op === ts.SyntaxKind.BarBarToken) {
        walkExpr(expr.left, isGuaranteed, outG, outL)
        const leftBool = staticBoolean(expr.left)
        if (leftBool === true) return
        walkExpr(expr.right, isGuaranteed && leftBool === false, outG, outL)
        return
      }
      if (op === ts.SyntaxKind.QuestionQuestionToken) {
        walkExpr(expr.left, isGuaranteed, outG, outL)
        walkExpr(expr.right, false, outG, outL)
        return
      }
    }
    if (ts.isConditionalExpression(expr)) {
      walkExpr(expr.condition, isGuaranteed, outG, outL)
      const condBool = staticBoolean(expr.condition)
      if (condBool === true) {
        walkExpr(expr.whenTrue, isGuaranteed, outG, outL)
        return
      }
      if (condBool === false) {
        walkExpr(expr.whenFalse, isGuaranteed, outG, outL)
        return
      }
      const tg = new Set<string>()
      const fg = new Set<string>()
      walkExpr(expr.whenTrue, isGuaranteed, tg, outL)
      walkExpr(expr.whenFalse, isGuaranteed, fg, outL)
      if (isGuaranteed) {
        for (const n of tg) if (fg.has(n)) outG.add(n)
      }
      return
    }
    expr.forEachChild((child) => walkExpr(child, isGuaranteed, outG, outL))
  }

  const walkStmt = (stmt: ts.Statement, isGuaranteed: boolean, outG: Set<string>, outL: Set<string>): void => {
    if (isNestedFunctionLike(stmt)) return
    if (ts.isBlock(stmt)) {
      walkStatements(stmt.statements, isGuaranteed, outG, outL)
      return
    }
    if (ts.isIfStatement(stmt)) {
      walkExpr(stmt.expression, isGuaranteed, outG, outL)
      const condBool = staticBoolean(stmt.expression)
      if (condBool === true) {
        walkStmt(stmt.thenStatement, isGuaranteed, outG, outL)
        return
      }
      if (condBool === false) {
        if (stmt.elseStatement) walkStmt(stmt.elseStatement, isGuaranteed, outG, outL)
        return
      }
      const tg = new Set<string>()
      const eg = new Set<string>()
      walkStmt(stmt.thenStatement, isGuaranteed, tg, outL)
      if (stmt.elseStatement) {
        walkStmt(stmt.elseStatement, isGuaranteed, eg, outL)
        if (isGuaranteed) {
          for (const n of tg) if (eg.has(n)) outG.add(n)
        }
      }
      return
    }
    if (ts.isTryStatement(stmt)) {
      walkStmt(stmt.tryBlock, isGuaranteed, outG, outL)
      if (stmt.catchClause) walkStmt(stmt.catchClause.block, false, new Set<string>(), outL)
      if (stmt.finallyBlock) walkStmt(stmt.finallyBlock, isGuaranteed, outG, outL)
      return
    }
    if (ts.isSwitchStatement(stmt)) {
      walkExpr(stmt.expression, isGuaranteed, outG, outL)
      for (const clause of stmt.caseBlock.clauses) {
        if (ts.isCaseClause(clause)) walkExpr(clause.expression, false, new Set<string>(), outL)
        walkStatements(clause.statements, false, new Set<string>(), outL)
      }
      return
    }
    if (ts.isForStatement(stmt)) {
      if (stmt.initializer) walkExpr(stmt.initializer, isGuaranteed, outG, outL)
      if (stmt.condition) walkExpr(stmt.condition, isGuaranteed, outG, outL)
      if (stmt.incrementor) walkExpr(stmt.incrementor, false, new Set<string>(), outL)
      walkStmt(stmt.statement, false, new Set<string>(), outL)
      return
    }
    if (ts.isForOfStatement(stmt) || ts.isForInStatement(stmt)) {
      walkExpr(stmt.expression, isGuaranteed, outG, outL)
      walkStmt(stmt.statement, false, new Set<string>(), outL)
      return
    }
    if (ts.isWhileStatement(stmt)) {
      walkExpr(stmt.expression, isGuaranteed, outG, outL)
      const condBool = staticBoolean(stmt.expression)
      if (condBool === false) return
      walkStmt(stmt.statement, isGuaranteed && condBool === true, outG, outL)
      return
    }
    if (ts.isDoStatement(stmt)) {
      walkStmt(stmt.statement, isGuaranteed, outG, outL)
      walkExpr(stmt.expression, isGuaranteed, outG, outL)
      return
    }
    if (ts.isLabeledStatement(stmt)) {
      walkStmt(stmt.statement, isGuaranteed, outG, outL)
      return
    }
    // ExpressionStatement, VariableStatement, ReturnStatement, ThrowStatement, etc.
    stmt.forEachChild((child) => walkExpr(child, isGuaranteed, outG, outL))
  }

  const walkStatements = (
    stmts: readonly ts.Statement[],
    isGuaranteed: boolean,
    outG: Set<string>,
    outL: Set<string>,
  ): void => {
    for (const stmt of stmts) {
      walkStmt(stmt, isGuaranteed, outG, outL)
      if (isUnconditionalTerminator(stmt)) break
    }
  }

  const walkBody = (body: ts.Node, isGuaranteed: boolean, outG: Set<string>, outL: Set<string>): void => {
    if (ts.isBlock(body)) walkStatements(body.statements, isGuaranteed, outG, outL)
    else walkExpr(body, isGuaranteed, outG, outL)
  }

  if (ts.isFunctionDeclaration(root) || ts.isArrowFunction(root) || ts.isFunctionExpression(root) || ts.isMethodDeclaration(root)) {
    if (root.body) walkBody(root.body, true, guaranteed, live)
  } else if (ts.isBlock(root)) {
    walkStatements(root.statements, true, guaranteed, live)
  } else {
    walkExpr(root, true, guaranteed, live)
  }

  return { guaranteed, live }
}

/**
 * Control-flow-aware call reachability for a route handler or helper:
 * - ignores statically dead branches (`if (false)`, `false && ...`),
 * - stops after unconditional `return` / `throw`,
 * - ignores uncalled nested functions and callbacks,
 * - separates guaranteed calls from conditional/live calls, and expands 1 hop
 *   through resolved helper functions without crediting conditional helpers
 *   as guaranteed.
 */
export function controlFlowReachableCalls(
  set: SourceSet,
  from: SourceFileInfo,
  node: ts.Node,
): ControlFlowCalls {
  const local = collectLocalControlFlowCalls(node)
  const guaranteed = new Set(local.guaranteed)
  const live = new Set(local.live)
  const directLive = new Set(local.live)

  for (const name of local.guaranteed) {
    if (name.startsWith('.')) continue
    const fn = resolveFunction(set, from, name)
    if (!fn) continue
    const sub = collectLocalControlFlowCalls(fn.node)
    for (const c of sub.guaranteed) guaranteed.add(c)
    for (const c of sub.live) live.add(c)
  }
  for (const name of local.live) {
    if (local.guaranteed.has(name) || name.startsWith('.')) continue
    const fn = resolveFunction(set, from, name)
    if (!fn) continue
    const sub = collectLocalControlFlowCalls(fn.node)
    for (const c of sub.live) live.add(c)
  }

  return { guaranteed, live, directLive }
}
