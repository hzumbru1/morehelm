/**
 * Safe, zero-eval spreadsheet formula engine and CSV serializer for rich sheet
 * artifacts.
 *
 * Formulas start with `=` (e.g. `=SUM(B2:B10)`, `=IF(C2>100, "High", "OK")`,
 * `=(B2-C2)/B2`). Evaluation uses a recursive-descent parser with strict node,
 * depth, range, and cycle bounds so untrusted sheets can never execute code or
 * stall the browser.
 */

export interface SheetEvalCell {
  raw: string
  display: string
  numeric: number | null
  isFormula: boolean
  error: string | null
}

export interface CellCoord {
  row: number
  col: number
}

const MAX_TOKENS = 256
const MAX_PARSE_DEPTH = 24
const MAX_RANGE_CELLS = 5_000

/** Convert 0-based column index to Excel-style column label (0 -> A, 26 -> AA). */
export function columnIndexToLabel(col: number): string {
  if (!Number.isInteger(col) || col < 0) return ''
  let n = col + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

/** Parse an Excel-style cell reference like `B4` or `$AA$12` into 0-based coordinates. */
export function parseCellRef(ref: string): CellCoord | null {
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,5})$/.exec(ref.trim())
  if (!match) return null
  const letters = match[1]!.toUpperCase()
  const rowNum = Number(match[2]!)
  if (!Number.isSafeInteger(rowNum) || rowNum < 1) return null
  let col = 0
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64)
  }
  return { row: rowNum - 1, col: col - 1 }
}

/** Serialize a 2D string grid to RFC 4180 CSV. */
export function serializeCsv(rows: readonly (readonly string[])[]): string {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const text = String(cell ?? '')
          if (/[",\r\n]/.test(text)) {
            return `"${text.replace(/"/g, '""')}"`
          }
          return text
        })
        .join(','),
    )
    .join('\n')
}

type FormulaValue =
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'empty' }
  | { kind: 'error'; code: string }

type Token =
  | { type: 'number'; value: number }
  | { type: 'string'; value: string }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: string }
  | { type: 'paren'; value: '(' | ')' }
  | { type: 'comma' }
  | { type: 'colon' }

function tokenizeFormula(expr: string): Token[] | null {
  const tokens: Token[] = []
  let i = 0
  const len = expr.length
  while (i < len) {
    if (tokens.length >= MAX_TOKENS) return null
    const ch = expr[i]!
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '"') {
      i += 1
      let str = ''
      let closed = false
      while (i < len) {
        if (expr[i] === '"') {
          if (i + 1 < len && expr[i + 1] === '"') {
            str += '"'
            i += 2
          } else {
            i += 1
            closed = true
            break
          }
        } else {
          str += expr[i]!
          i += 1
        }
      }
      if (!closed) return null
      tokens.push({ type: 'string', value: str })
      continue
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < len && expr[i + 1]! >= '0' && expr[i + 1]! <= '9')) {
      const start = i
      while (i < len && ((expr[i]! >= '0' && expr[i]! <= '9') || expr[i] === '.')) i += 1
      if (i < len && (expr[i] === 'e' || expr[i] === 'E')) {
        const expStart = i
        i += 1
        if (i < len && (expr[i] === '+' || expr[i] === '-')) i += 1
        const digitsStart = i
        while (i < len && expr[i]! >= '0' && expr[i]! <= '9') i += 1
        if (i === digitsStart) i = expStart
      }
      let num = Number(expr.slice(start, i))
      if (!Number.isFinite(num)) return null
      if (i < len && expr[i] === '%') {
        num /= 100
        i += 1
      }
      tokens.push({ type: 'number', value: num })
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i
      while (i < len && /[A-Za-z0-9_$]/.test(expr[i]!)) i += 1
      tokens.push({ type: 'ident', value: expr.slice(start, i) })
      continue
    }
    const two = expr.slice(i, i + 2)
    if (two === '<=' || two === '>=' || two === '<>' || two === '!=') {
      tokens.push({ type: 'op', value: two })
      i += 2
      continue
    }
    if ('+-*/^=<>'.includes(ch)) {
      tokens.push({ type: 'op', value: ch })
      i += 1
      continue
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'paren', value: ch })
      i += 1
      continue
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' })
      i += 1
      continue
    }
    if (ch === ':') {
      tokens.push({ type: 'colon' })
      i += 1
      continue
    }
    return null
  }
  return tokens
}

function parsePlainNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const pct = trimmed.endsWith('%')
  const stripped = (pct ? trimmed.slice(0, -1) : trimmed).replace(/^\$/, '').replace(/,/g, '').trim()
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(stripped)) return null
  const num = Number(stripped)
  if (!Number.isFinite(num)) return null
  return pct ? num / 100 : num
}

function toNumber(v: FormulaValue): number | null {
  if (v.kind === 'number') return v.value
  if (v.kind === 'boolean') return v.value ? 1 : 0
  if (v.kind === 'empty') return 0
  if (v.kind === 'string') return parsePlainNumber(v.value)
  return null
}

function toTruthy(v: FormulaValue): boolean {
  if (v.kind === 'boolean') return v.value
  if (v.kind === 'number') return v.value !== 0
  if (v.kind === 'string') return v.value.length > 0 && v.value.toUpperCase() !== 'FALSE'
  return false
}

function toText(v: FormulaValue): string {
  if (v.kind === 'string') return v.value
  if (v.kind === 'number') return formatComputedNumber(v.value)
  if (v.kind === 'boolean') return v.value ? 'TRUE' : 'FALSE'
  if (v.kind === 'error') return v.code
  return ''
}

function formatComputedNumber(n: number): string {
  if (!Number.isFinite(n)) return '#NUM!'
  const rounded = Math.abs(n) < 1e-12 ? 0 : Number(n.toPrecision(12))
  return String(rounded)
}

function compareValues(a: FormulaValue, b: FormulaValue): number {
  const na = toNumber(a)
  const nb = toNumber(b)
  if (na !== null && nb !== null) return na - nb
  return toText(a).localeCompare(toText(b))
}

/**
 * Evaluate all cells in a 2D sheet grid, resolving formulas (`=...`) safely.
 * Returns a grid matching `rows.length` with normalized width `columnCount`.
 */
export function evaluateSheetGrid(
  rows: readonly (readonly string[])[],
  columnCount?: number,
): SheetEvalCell[][] {
  const width =
    columnCount ?? rows.reduce((max, r) => Math.max(max, r.length), 0)
  const cache = new Map<string, FormulaValue>()
  const visiting = new Set<string>()

  function getCellValue(r: number, c: number): FormulaValue {
    if (r < 0 || c < 0 || r >= rows.length || c >= width) {
      return { kind: 'empty' }
    }
    const key = `${r}:${c}`
    const cached = cache.get(key)
    if (cached) return cached
    const raw = (rows[r]?.[c] ?? '').trim()
    if (!raw) {
      const empty: FormulaValue = { kind: 'empty' }
      cache.set(key, empty)
      return empty
    }
    if (!raw.startsWith('=')) {
      const num = parsePlainNumber(raw)
      const val: FormulaValue =
        num !== null
          ? { kind: 'number', value: num }
          : raw.toUpperCase() === 'TRUE'
            ? { kind: 'boolean', value: true }
            : raw.toUpperCase() === 'FALSE'
              ? { kind: 'boolean', value: false }
              : { kind: 'string', value: raw }
      cache.set(key, val)
      return val
    }
    if (visiting.has(key)) return { kind: 'error', code: '#CYCLE!' }
    visiting.add(key)
    const evaluated = evalFormulaText(raw.slice(1))
    visiting.delete(key)
    cache.set(key, evaluated)
    return evaluated
  }

  function expandRange(startRef: string, endRef: string): FormulaValue[] | FormulaValue {
    const a = parseCellRef(startRef)
    const b = parseCellRef(endRef)
    if (!a || !b) return { kind: 'error', code: '#REF!' }
    const r0 = Math.min(a.row, b.row)
    const r1 = Math.max(a.row, b.row)
    const c0 = Math.min(a.col, b.col)
    const c1 = Math.max(a.col, b.col)
    if ((r1 - r0 + 1) * (c1 - c0 + 1) > MAX_RANGE_CELLS) {
      return { kind: 'error', code: '#REF!' }
    }
    const out: FormulaValue[] = []
    for (let r = r0; r <= r1; r += 1) {
      for (let c = c0; c <= c1; c += 1) {
        out.push(getCellValue(r, c))
      }
    }
    return out
  }

  function evalFormulaText(expr: string): FormulaValue {
    const rawTokens = tokenizeFormula(expr)
    if (!rawTokens || rawTokens.length === 0) return { kind: 'error', code: '#ERR!' }
    const tokens = rawTokens
    let pos = 0

    const peek = (offset = 0): Token | undefined => tokens[pos + offset]
    const consume = (): Token => tokens[pos++]!

    function parseComparison(depth: number): FormulaValue {
      if (depth > MAX_PARSE_DEPTH) return { kind: 'error', code: '#ERR!' }
      let left = parseAdditive(depth + 1)
      if (left.kind === 'error') return left
      const t = peek()
      if (t && t.type === 'op' && ['=', '<>', '!=', '<', '<=', '>', '>='].includes(t.value)) {
        consume()
        const right = parseAdditive(depth + 1)
        if (right.kind === 'error') return right
        const cmp = compareValues(left, right)
        let ok = false
        switch (t.value) {
          case '=':
            ok = cmp === 0
            break
          case '<>':
          case '!=':
            ok = cmp !== 0
            break
          case '<':
            ok = cmp < 0
            break
          case '<=':
            ok = cmp <= 0
            break
          case '>':
            ok = cmp > 0
            break
          case '>=':
            ok = cmp >= 0
            break
        }
        left = { kind: 'boolean', value: ok }
      }
      return left
    }

    function parseAdditive(depth: number): FormulaValue {
      if (depth > MAX_PARSE_DEPTH) return { kind: 'error', code: '#ERR!' }
      let left = parseMultiplicative(depth + 1)
      while (left.kind !== 'error') {
        const t = peek()
        if (!t || t.type !== 'op' || (t.value !== '+' && t.value !== '-')) break
        consume()
        const right = parseMultiplicative(depth + 1)
        if (right.kind === 'error') return right
        const a = toNumber(left)
        const b = toNumber(right)
        if (a === null || b === null) return { kind: 'error', code: '#VALUE!' }
        left = { kind: 'number', value: t.value === '+' ? a + b : a - b }
      }
      return left
    }

    function parseMultiplicative(depth: number): FormulaValue {
      if (depth > MAX_PARSE_DEPTH) return { kind: 'error', code: '#ERR!' }
      let left = parsePower(depth + 1)
      while (left.kind !== 'error') {
        const t = peek()
        if (!t || t.type !== 'op' || (t.value !== '*' && t.value !== '/')) break
        consume()
        const right = parsePower(depth + 1)
        if (right.kind === 'error') return right
        const a = toNumber(left)
        const b = toNumber(right)
        if (a === null || b === null) return { kind: 'error', code: '#VALUE!' }
        if (t.value === '/') {
          if (b === 0) return { kind: 'error', code: '#DIV/0!' }
          left = { kind: 'number', value: a / b }
        } else {
          left = { kind: 'number', value: a * b }
        }
      }
      return left
    }

    function parsePower(depth: number): FormulaValue {
      if (depth > MAX_PARSE_DEPTH) return { kind: 'error', code: '#ERR!' }
      const left = parseUnary(depth + 1)
      if (left.kind === 'error') return left
      const t = peek()
      if (t && t.type === 'op' && t.value === '^') {
        consume()
        const right = parsePower(depth + 1)
        if (right.kind === 'error') return right
        const a = toNumber(left)
        const b = toNumber(right)
        if (a === null || b === null) return { kind: 'error', code: '#VALUE!' }
        const val = Math.pow(a, b)
        if (!Number.isFinite(val)) return { kind: 'error', code: '#NUM!' }
        return { kind: 'number', value: val }
      }
      return left
    }

    function parseUnary(depth: number): FormulaValue {
      if (depth > MAX_PARSE_DEPTH) return { kind: 'error', code: '#ERR!' }
      const t = peek()
      if (t && t.type === 'op' && (t.value === '+' || t.value === '-')) {
        consume()
        const operand = parseUnary(depth + 1)
        if (operand.kind === 'error') return operand
        const n = toNumber(operand)
        if (n === null) return { kind: 'error', code: '#VALUE!' }
        return { kind: 'number', value: t.value === '-' ? -n : n }
      }
      return parsePrimary(depth + 1)
    }

    function parseArgList(depth: number): FormulaValue[][] | FormulaValue {
      const groups: FormulaValue[][] = []
      const next = peek()
      if (next && next.type === 'paren' && next.value === ')') {
        consume()
        return groups
      }
      while (pos < tokens.length) {
        const a = peek()
        const b = peek(1)
        const c = peek(2)
        if (
          a &&
          a.type === 'ident' &&
          b &&
          b.type === 'colon' &&
          c &&
          c.type === 'ident'
        ) {
          consume()
          consume()
          consume()
          const expanded = expandRange(a.value, c.value)
          if (!Array.isArray(expanded)) return expanded
          groups.push(expanded)
        } else {
          const val = parseComparison(depth + 1)
          groups.push([val])
        }
        const sep = peek()
        if (sep && sep.type === 'comma') {
          consume()
          continue
        }
        if (sep && sep.type === 'paren' && sep.value === ')') {
          consume()
          return groups
        }
        return { kind: 'error', code: '#ERR!' }
      }
      return { kind: 'error', code: '#ERR!' }
    }

    function evalFunction(name: string, groups: FormulaValue[][]): FormulaValue {
      const fn = name.toUpperCase()
      const flat = groups.flat()
      const firstErr = flat.find((v) => v.kind === 'error')

      if (fn === 'IF') {
        const cond = groups[0]?.[0]
        if (!cond) return { kind: 'error', code: '#ERR!' }
        if (cond.kind === 'error') return cond
        const branch = toTruthy(cond)
          ? (groups[1]?.[0] ?? { kind: 'boolean', value: true })
          : (groups[2]?.[0] ?? { kind: 'boolean', value: false })
        return branch
      }

      if (firstErr) return firstErr

      const numbers = flat
        .filter((v) => v.kind === 'number')
        .map((v) => (v as { kind: 'number'; value: number }).value)

      switch (fn) {
        case 'SUM':
          return { kind: 'number', value: numbers.reduce((acc, n) => acc + n, 0) }
        case 'AVERAGE':
        case 'AVG':
          if (numbers.length === 0) return { kind: 'error', code: '#DIV/0!' }
          return {
            kind: 'number',
            value: numbers.reduce((acc, n) => acc + n, 0) / numbers.length,
          }
        case 'MEDIAN': {
          if (numbers.length === 0) return { kind: 'error', code: '#NUM!' }
          const sorted = [...numbers].sort((a, b) => a - b)
          const mid = Math.floor(sorted.length / 2)
          return {
            kind: 'number',
            value:
              sorted.length % 2 === 1
                ? sorted[mid]!
                : (sorted[mid - 1]! + sorted[mid]!) / 2,
          }
        }
        case 'MIN':
          return { kind: 'number', value: numbers.length > 0 ? Math.min(...numbers) : 0 }
        case 'MAX':
          return { kind: 'number', value: numbers.length > 0 ? Math.max(...numbers) : 0 }
        case 'COUNT':
          return { kind: 'number', value: numbers.length }
        case 'COUNTA':
          return {
            kind: 'number',
            value: flat.filter((v) => v.kind !== 'empty').length,
          }
        case 'ABS': {
          const n = groups[0]?.[0] ? toNumber(groups[0][0]) : null
          if (n === null) return { kind: 'error', code: '#VALUE!' }
          return { kind: 'number', value: Math.abs(n) }
        }
        case 'ROUND': {
          const n = groups[0]?.[0] ? toNumber(groups[0][0]) : null
          const digits = groups[1]?.[0] ? toNumber(groups[1][0]) : 0
          if (n === null || digits === null) return { kind: 'error', code: '#VALUE!' }
          const factor = Math.pow(10, Math.max(-10, Math.min(10, Math.trunc(digits))))
          return { kind: 'number', value: Math.round(n * factor) / factor }
        }
        case 'CONCAT':
        case 'CONCATENATE':
          return { kind: 'string', value: flat.map(toText).join('') }
        case 'LEN':
          return { kind: 'number', value: groups[0]?.[0] ? toText(groups[0][0]).length : 0 }
        case 'UPPER':
          return { kind: 'string', value: groups[0]?.[0] ? toText(groups[0][0]).toUpperCase() : '' }
        case 'LOWER':
          return { kind: 'string', value: groups[0]?.[0] ? toText(groups[0][0]).toLowerCase() : '' }
        default:
          return { kind: 'error', code: '#NAME?' }
      }
    }

    function parsePrimary(depth: number): FormulaValue {
      if (depth > MAX_PARSE_DEPTH) return { kind: 'error', code: '#ERR!' }
      const t = peek()
      if (!t) return { kind: 'error', code: '#ERR!' }
      if (t.type === 'number') {
        consume()
        return { kind: 'number', value: t.value }
      }
      if (t.type === 'string') {
        consume()
        return { kind: 'string', value: t.value }
      }
      if (t.type === 'paren' && t.value === '(') {
        consume()
        const inner = parseComparison(depth + 1)
        const closing = peek()
        if (!closing || closing.type !== 'paren' || closing.value !== ')') {
          return { kind: 'error', code: '#ERR!' }
        }
        consume()
        return inner
      }
      if (t.type === 'ident') {
        consume()
        const after = peek()
        if (after && after.type === 'paren' && after.value === '(') {
          consume()
          const args = parseArgList(depth + 1)
          if (!Array.isArray(args)) return args
          return evalFunction(t.value, args)
        }
        const upper = t.value.toUpperCase()
        if (upper === 'TRUE') return { kind: 'boolean', value: true }
        if (upper === 'FALSE') return { kind: 'boolean', value: false }
        const coord = parseCellRef(t.value)
        if (!coord) return { kind: 'error', code: '#NAME?' }
        return getCellValue(coord.row, coord.col)
      }
      return { kind: 'error', code: '#ERR!' }
    }

    const result = parseComparison(0)
    if (pos !== tokens.length && result.kind !== 'error') {
      return { kind: 'error', code: '#ERR!' }
    }
    return result
  }

  return rows.map((row, r) =>
    Array.from({ length: width }, (_, c): SheetEvalCell => {
      const raw = row[c] ?? ''
      const trimmed = raw.trim()
      const isFormula = trimmed.startsWith('=')
      if (!isFormula) {
        const numeric = parsePlainNumber(trimmed)
        return {
          raw,
          display: raw,
          numeric,
          isFormula: false,
          error: null,
        }
      }
      const val = getCellValue(r, c)
      if (val.kind === 'error') {
        return {
          raw,
          display: val.code,
          numeric: null,
          isFormula: true,
          error: val.code,
        }
      }
      if (val.kind === 'number') {
        return {
          raw,
          display: formatComputedNumber(val.value),
          numeric: val.value,
          isFormula: true,
          error: null,
        }
      }
      return {
        raw,
        display: toText(val),
        numeric: null,
        isFormula: true,
        error: null,
      }
    }),
  )
}

/** Alias of {@link evaluateSheetGrid} for convenience. */
export const evaluateSheet = evaluateSheetGrid

/**
 * Strict allowlist of spreadsheet functions permitted to be emitted as live
 * Excel `<f>` formulas during `.xlsx` export. Blocks dangerous functions such
 * as `WEBSERVICE`, `HYPERLINK`, `IMPORTXML`, `CALL`, and DDE invocations.
 */
export const SAFE_EXCEL_FORMULA_FUNCTIONS: ReadonlySet<string> = new Set([
  'SUM',
  'AVERAGE',
  'AVG',
  'MEDIAN',
  'MIN',
  'MAX',
  'COUNT',
  'COUNTA',
  'ABS',
  'ROUND',
  'IF',
  'CONCAT',
  'CONCATENATE',
  'LEN',
  'UPPER',
  'LOWER',
])

/**
 * Validate whether a formula body (without the leading `=`) is safe to emit as
 * a live Excel `<f>` element. Walks the full tokenized grammar across ALL
 * branches (including untaken `IF(...)` branches) and permits ONLY:
 * - Numeric, string, and boolean literals;
 * - Single-sheet A1 cell references and `A1:B2` ranges;
 * - Standard arithmetic/comparison operators;
 * - Calls to functions in {@link SAFE_EXCEL_FORMULA_FUNCTIONS}.
 *
 * Returns `false` for unparsed syntax, external workbook references, pipes/DDE
 * syntax, or any non-allowlisted function.
 */
export function isSafeExcelFormula(expr: string): boolean {
  const trimmed = expr.trim()
  if (trimmed.length === 0) return false
  const rawTokens = tokenizeFormula(trimmed)
  if (!rawTokens || rawTokens.length === 0) return false
  const tokens = rawTokens
  let pos = 0

  const peek = (offset = 0): Token | undefined => tokens[pos + offset]
  const consume = (): Token => tokens[pos++]!

  function checkComparison(depth: number): boolean {
    if (depth > MAX_PARSE_DEPTH) return false
    if (!checkAdditive(depth + 1)) return false
    const t = peek()
    if (t && t.type === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(t.value)) {
      consume()
      if (!checkAdditive(depth + 1)) return false
    }
    return true
  }

  function checkAdditive(depth: number): boolean {
    if (depth > MAX_PARSE_DEPTH) return false
    if (!checkMultiplicative(depth + 1)) return false
    while (true) {
      const t = peek()
      if (!t || t.type !== 'op' || (t.value !== '+' && t.value !== '-')) break
      consume()
      if (!checkMultiplicative(depth + 1)) return false
    }
    return true
  }

  function checkMultiplicative(depth: number): boolean {
    if (depth > MAX_PARSE_DEPTH) return false
    if (!checkPower(depth + 1)) return false
    while (true) {
      const t = peek()
      if (!t || t.type !== 'op' || (t.value !== '*' && t.value !== '/')) break
      consume()
      if (!checkPower(depth + 1)) return false
    }
    return true
  }

  function checkPower(depth: number): boolean {
    if (depth > MAX_PARSE_DEPTH) return false
    if (!checkUnary(depth + 1)) return false
    const t = peek()
    if (t && t.type === 'op' && t.value === '^') {
      consume()
      if (!checkPower(depth + 1)) return false
    }
    return true
  }

  function checkUnary(depth: number): boolean {
    if (depth > MAX_PARSE_DEPTH) return false
    const t = peek()
    if (t && t.type === 'op' && (t.value === '+' || t.value === '-')) {
      consume()
      return checkUnary(depth + 1)
    }
    return checkPrimary(depth + 1)
  }

  function checkArgList(depth: number): boolean {
    const next = peek()
    if (next && next.type === 'paren' && next.value === ')') {
      consume()
      return true
    }
    while (pos < tokens.length) {
      const a = peek()
      const b = peek(1)
      const c = peek(2)
      if (a && a.type === 'ident' && b && b.type === 'colon' && c && c.type === 'ident') {
        const startCoord = parseCellRef(a.value)
        const endCoord = parseCellRef(c.value)
        if (!startCoord || !endCoord || startCoord.col >= 16_384 || endCoord.col >= 16_384) {
          return false
        }
        consume()
        consume()
        consume()
      } else if (!checkComparison(depth + 1)) {
        return false
      }
      const sep = peek()
      if (sep && sep.type === 'comma') {
        consume()
        continue
      }
      if (sep && sep.type === 'paren' && sep.value === ')') {
        consume()
        return true
      }
      return false
    }
    return false
  }

  function checkPrimary(depth: number): boolean {
    if (depth > MAX_PARSE_DEPTH) return false
    const t = peek()
    if (!t) return false
    if (t.type === 'number' || t.type === 'string') {
      consume()
      return true
    }
    if (t.type === 'paren' && t.value === '(') {
      consume()
      if (!checkComparison(depth + 1)) return false
      const closing = peek()
      if (!closing || closing.type !== 'paren' || closing.value !== ')') return false
      consume()
      return true
    }
    if (t.type === 'ident') {
      consume()
      const after = peek()
      if (after && after.type === 'paren' && after.value === '(') {
        if (!SAFE_EXCEL_FORMULA_FUNCTIONS.has(t.value.toUpperCase())) return false
        consume()
        return checkArgList(depth + 1)
      }
      const upper = t.value.toUpperCase()
      if (upper === 'TRUE' || upper === 'FALSE') return true
      const coord = parseCellRef(t.value)
      return coord !== null && coord.col < 16_384
    }
    return false
  }

  return checkComparison(0) && pos === tokens.length
}
