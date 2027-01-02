/**
 * Architectural contract guard: safe process spawning and termination.
 *
 * Scans every `.ts` file under `apps/server/src/` via the TypeScript AST
 * (ignoring comments and string literals):
 *   1. Forbids `shell: true` (or any non-`false` `shell` option property in
 *      object literals) and forbids importing `exec` / `execSync` from
 *      `node:child_process`.
 *   2. Forbids checking `!child.killed` / `!this.child.killed` inside
 *      `setTimeout` kill-escalation timers (Node flips `child.killed = true`
 *      immediately on `SIGTERM`, which silently skips `SIGKILL` escalation).
 *   3. Enforces an explicit audited allowlist of server files permitted to
 *      import `node:child_process` (static or dynamic), failing CI if a new
 *      file spawns subprocesses without review.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SERVER_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src')

/**
 * Audited allowlist of server source files permitted to import `node:child_process`.
 * Every entry MUST spawn with `shell: false` (or `execFile`), validate arguments
 * strictly, sanitize environment variables, and clean up children on shutdown.
 */
const ALLOWED_CHILD_PROCESS_FILES = new Set<string>([
  'acp/acp.ts',
  'acp/auth-list.ts',
  'agent-browser/cdp-client.ts',
  'cad-runner.ts',
  'checkpoints.ts',
  'device/git-local.ts',
  'hosted-mcp-runner.ts',
  'hub-workspaces.ts',
  'keep-awake.ts',
  'local-providers.ts',
  'mcp-check.ts',
  'openchamber-provisioner.ts',
  'preview/port-scanner.ts',
  'remote-access.ts',
  'tailscale-diagnostics.ts',
  'transcribe.ts',
])

const CHILD_PROCESS_SPECIFIERS = new Set(['node:child_process', 'child_process'])
const FORBIDDEN_CHILD_PROCESS_IMPORTS = new Set(['exec', 'execSync'])

function walkServerTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkServerTsFiles(full, out)
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

function toPosixRel(fullPath: string): string {
  return relative(SERVER_SRC, fullPath).split(sep).join('/')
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

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function isSetTimeoutCallee(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === 'setTimeout') return true
  if (
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === 'setTimeout' &&
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === 'globalThis' || expr.expression.text === 'global')
  ) {
    return true
  }
  return false
}

export interface SpawnAuditResult {
  violations: string[]
  childProcessImporters: string[]
}

export function scanSourceForSpawnViolations(relPath: string, text: string): SpawnAuditResult {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const violations: string[] = []
  let importsChildProcess = false

  visit(sf, (node) => {
    // 1. Static imports from node:child_process / child_process.
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (CHILD_PROCESS_SPECIFIERS.has(node.moduleSpecifier.text)) {
        importsChildProcess = true
        const bindings = node.importClause?.namedBindings
        if (bindings && ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            const imported = spec.propertyName?.text ?? spec.name.text
            if (FORBIDDEN_CHILD_PROCESS_IMPORTS.has(imported)) {
              violations.push(
                `${relPath}:${lineOf(sf, spec)} imports forbidden shell-invoking ${imported}() from ${node.moduleSpecifier.text}; use execFile() or spawn(..., { shell: false })`,
              )
            }
          }
        }
      }
    }

    // 2. Dynamic import('node:child_process') or require('node:child_process').
    if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require'
      if ((isDynamicImport || isRequire) && node.arguments.length >= 1) {
        const first = node.arguments[0]
        if (
          first &&
          (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) &&
          CHILD_PROCESS_SPECIFIERS.has(first.text)
        ) {
          importsChildProcess = true
        }
      }
    }

    // 3. Forbid `shell: true` (or string shell path) in object literals passed to spawn/execFile.
    if (ts.isPropertyAssignment(node) && propertyNameText(node.name) === 'shell') {
      const init = node.initializer
      if (
        init.kind === ts.SyntaxKind.TrueKeyword ||
        ts.isStringLiteral(init) ||
        ts.isNoSubstitutionTemplateLiteral(init)
      ) {
        violations.push(
          `${relPath}:${lineOf(sf, node)} sets shell option to ${init.getText(sf)}; always pass shell: false and an explicit argv array`,
        )
      }
    }

    // 4. Forbid `!child.killed` / `!this.child.killed` inside setTimeout kill-escalation callbacks.
    if (ts.isCallExpression(node) && isSetTimeoutCallee(node.expression)) {
      const callback = node.arguments[0]
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        visit(callback.body, (inner) => {
          if (
            ts.isPrefixUnaryExpression(inner) &&
            inner.operator === ts.SyntaxKind.ExclamationToken &&
            ts.isPropertyAccessExpression(inner.operand) &&
            inner.operand.name.text === 'killed'
          ) {
            violations.push(
              `${relPath}:${lineOf(sf, inner)} checks ${inner.getText(sf)} inside setTimeout; Node flips child.killed=true immediately on SIGTERM, breaking SIGKILL escalation (check exitCode === null && signalCode === null or a tracked exited flag instead)`,
            )
          }
        })
      }
    }
  })

  if (importsChildProcess && !ALLOWED_CHILD_PROCESS_FILES.has(relPath)) {
    violations.push(
      `${relPath} imports node:child_process but is not in ALLOWED_CHILD_PROCESS_FILES; review spawn safety (shell: false, arg validation, env scrubbing, teardown) before adding`,
    )
  }

  return {
    violations,
    childProcessImporters: importsChildProcess ? [relPath] : [],
  }
}

describe('Safe process spawn & SIGKILL escalation contract', () => {
  it('enforces zero shell:true, safe setTimeout SIGKILL escalation, and audited child_process allowlist across apps/server/src', () => {
    const files = walkServerTsFiles(SERVER_SRC).sort()
    const violations: string[] = []
    const actualImporters = new Set<string>()

    for (const full of files) {
      const rel = toPosixRel(full)
      const res = scanSourceForSpawnViolations(rel, readFileSync(full, 'utf8'))
      violations.push(...res.violations)
      for (const imp of res.childProcessImporters) actualImporters.add(imp)
    }

    for (const allowed of ALLOWED_CHILD_PROCESS_FILES) {
      if (!actualImporters.has(allowed)) {
        violations.push(
          `ALLOWED_CHILD_PROCESS_FILES contains stale entry ${allowed} that no longer imports child_process; remove it`,
        )
      }
    }

    expect(violations).toEqual([])
  })

  it('catches shell:true, exec(), !child.killed in setTimeout, and unlisted child_process imports while ignoring comments and safe patterns', () => {
    // Bad: shell: true
    expect(
      scanSourceForSpawnViolations(
        'remote-access.ts',
        `import { spawn } from 'node:child_process'\nspawn('cloudflared', ['tunnel'], { shell: true })\n`,
      ).violations.some((v) => v.includes('shell option')),
    ).toBe(true)

    // Bad: exec() import
    expect(
      scanSourceForSpawnViolations(
        'remote-access.ts',
        `import { exec } from 'node:child_process'\nexec('ls')\n`,
      ).violations.some((v) => v.includes('forbidden shell-invoking exec()')),
    ).toBe(true)

    // Bad: !this.child.killed inside setTimeout
    expect(
      scanSourceForSpawnViolations(
        'hosted-mcp-runner.ts',
        `function stop(c: any) { c.kill('SIGTERM'); setTimeout(() => { if (!c.killed) c.kill('SIGKILL') }, 1500) }\n`,
      ).violations.some((v) => v.includes('SIGKILL escalation')),
    ).toBe(true)

    // Bad: unlisted file importing node:child_process (static and dynamic)
    expect(
      scanSourceForSpawnViolations(
        'routes/new-unreviewed.ts',
        `import { execFile } from 'node:child_process'\nexport const x = execFile\n`,
      ).violations.some((v) => v.includes('ALLOWED_CHILD_PROCESS_FILES')),
    ).toBe(true)
    expect(
      scanSourceForSpawnViolations(
        'routes/new-dynamic.ts',
        `export async function run() { return import('node:child_process') }\n`,
      ).violations.some((v) => v.includes('ALLOWED_CHILD_PROCESS_FILES')),
    ).toBe(true)

    // Good: comments, type definitions, shell: false, and exitCode check inside setTimeout
    const safeResult = scanSourceForSpawnViolations(
      'remote-access.ts',
      `// Never pass shell: true or !child.killed inside setTimeout
       import { spawn } from 'node:child_process'
       interface Opts { shell: string }
       const note = 'shell: true is forbidden'
       export function terminate(child: any) {
         if (!child.killed && child.exitCode === null) {
           child.kill('SIGTERM')
           setTimeout(() => {
             if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
           }, 1500)
         }
         return spawn('cloudflared', ['--version'], { shell: false })
       }
      `,
    )
    expect(safeResult.violations).toEqual([])
  })
})
