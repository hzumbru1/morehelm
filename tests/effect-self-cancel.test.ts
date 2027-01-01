import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, it } from 'node:test'
import ts from 'typescript'

const WEB_SRC = resolve(import.meta.dirname, '../apps/web/src')

/**
 * Effects that start a request, flip a state they also depend on, and cancel on
 * cleanup. Flipping the state re-runs the effect, its cleanup cancels the request
 * that was just started, and the answer is thrown away.
 */
function selfCancellingEffects(source: string, fileName = 'file.tsx'): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found: string[] = []
  const isFunction = (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression =>
    ts.isArrowFunction(n) || ts.isFunctionExpression(n)
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'useEffect') {
      const [effect, deps] = node.arguments
      if (effect && isFunction(effect) && ts.isBlock(effect.body) && deps && ts.isArrayLiteralExpression(deps)) {
        const cleanup = effect.body.statements.find(ts.isReturnStatement)?.expression
        const cancels = cleanup && /\b(?:cancelled|canceled|stale)\s*=\s*true|\b(?:active|alive|mounted)\s*=\s*false|\.abort\(/.test(cleanup.getText(file))
        if (cancels) {
          const setBeforeAnswer = new Set<string>()
          const collect = (n: ts.Node): void => {
            if (isFunction(n)) return
            if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) setBeforeAnswer.add(n.expression.text)
            ts.forEachChild(n, collect)
          }
          effect.body.statements.forEach(collect)
          for (const dep of deps.elements) {
            const name = dep.getText(file)
            if (setBeforeAnswer.has(`set${name.charAt(0).toUpperCase()}${name.slice(1)}`)) {
              found.push(`${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${name}`)
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe('effects do not cancel their own request', () => {
  it('recognises the pattern', () => {
    const effect = (deps: string) => `useEffect(() => {
      if (loading) return
      let cancelled = false
      setLoading(true)
      load().then((rows) => { if (!cancelled) setRows(rows) }).finally(() => { if (!cancelled) setLoading(false) })
      return () => { cancelled = true }
    }, [${deps}])`
    assert.deepEqual(selfCancellingEffects(effect('kind, loading')), ['1: loading'])
    assert.deepEqual(selfCancellingEffects(effect('kind, rows')), [])
  })

  it('no web component does it', () => {
    const files = readdirSync(WEB_SRC, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f))
    assert.ok(files.length > 100)
    const found = files.flatMap((f) => {
      const path = join(WEB_SRC, f)
      return selfCancellingEffects(readFileSync(path, 'utf8'), path).map((hit) => `${relative(WEB_SRC, path)}:${hit}`)
    })
    assert.deepEqual(found, [])
  })
})
