import { useId, useMemo } from 'react'

/**
 * 100% offline SVG renderers for ```chart (JSON bar/line/pie) and ```mermaid
 * flowcharts inside Document, Slides, and App artifacts, plus standalone
 * offline HTML packaging for Install-as-App downloads.
 *
 * Security & theming:
 * - Zero external CDN fetches, zero runtime HTML injection, zero eval.
 * - Pure React SVG elements styled via CSS classes and theme tokens from
 *   `styles/tokens.css`, so dark, OLED, light, and every dynamic HCT accent
 *   automatically stay WCAG AA legible.
 */

/* ----------------------------------------------------- Offline Charts -- */

export type OfflineChartType = 'bar' | 'line' | 'pie'

export interface OfflineChartSeries {
  name: string
  values: number[]
}

export interface ParsedOfflineChart {
  type: OfflineChartType
  title?: string
  labels: string[]
  series: OfflineChartSeries[]
}

const MAX_CHART_POINTS = 64
const MAX_CHART_SERIES = 6
const SERIES_CLASSES = [
  'chart-series-0',
  'chart-series-1',
  'chart-series-2',
  'chart-series-3',
  'chart-series-4',
  'chart-series-5',
] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim().replace(/[$,%]/g, ''))
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** Parse a ```chart JSON payload into a normalized chart spec, or null if invalid. */
export function parseOfflineChartSpec(source: string): ParsedOfflineChart | null {
  let raw: unknown
  try {
    raw = JSON.parse(source)
  } catch {
    return null
  }
  if (!isPlainRecord(raw)) return null
  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : 'bar'
  const type: OfflineChartType =
    rawType === 'line' || rawType === 'pie' || rawType === 'bar' ? rawType : 'bar'
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 120) : undefined

  // Form 1: { labels: [...], series: [{ name, values }] }
  if (Array.isArray(raw.series) && raw.series.length > 0) {
    const rawLabels = Array.isArray(raw.labels)
      ? raw.labels.slice(0, MAX_CHART_POINTS).map((item, idx) => String(item ?? `#${idx + 1}`).slice(0, 28))
      : []
    const series: OfflineChartSeries[] = []
    for (const item of raw.series.slice(0, MAX_CHART_SERIES)) {
      if (!isPlainRecord(item) || !Array.isArray(item.values)) continue
      const values = item.values
        .slice(0, MAX_CHART_POINTS)
        .map((v) => toFiniteNumber(v) ?? 0)
      if (values.length === 0) continue
      const name =
        typeof item.name === 'string' && item.name.trim()
          ? item.name.trim().slice(0, 40)
          : `Series ${series.length + 1}`
      series.push({ name, values })
    }
    if (series.length === 0) return null
    const maxLen = Math.max(rawLabels.length, ...series.map((s) => s.values.length))
    if (maxLen === 0) return null
    const labels = Array.from({ length: maxLen }, (_, i) => rawLabels[i] ?? `${i + 1}`)
    const normalizedSeries = series.map((s) => ({
      name: s.name,
      values: Array.from({ length: maxLen }, (_, i) => s.values[i] ?? 0),
    }))
    return { type, title, labels, series: normalizedSeries }
  }

  // Form 2: { labels: [...], values: [...] }
  if (Array.isArray(raw.values) && raw.values.length > 0) {
    const values = raw.values.slice(0, MAX_CHART_POINTS).map((v) => toFiniteNumber(v) ?? 0)
    const rawLabels = Array.isArray(raw.labels)
      ? raw.labels.slice(0, values.length).map((item, idx) => String(item ?? `#${idx + 1}`).slice(0, 28))
      : []
    const labels = Array.from({ length: values.length }, (_, i) => rawLabels[i] ?? `${i + 1}`)
    return {
      type,
      title,
      labels,
      series: [{ name: title ?? 'Value', values }],
    }
  }

  // Form 3: { data: [{ label/name, value }] }
  if (Array.isArray(raw.data) && raw.data.length > 0) {
    const labels: string[] = []
    const values: number[] = []
    for (const item of raw.data.slice(0, MAX_CHART_POINTS)) {
      if (!isPlainRecord(item)) continue
      const label = String(item.label ?? item.name ?? item.x ?? `#${labels.length + 1}`).slice(0, 28)
      const val = toFiniteNumber(item.value ?? item.y)
      if (val === null) continue
      labels.push(label)
      values.push(val)
    }
    if (values.length === 0) return null
    return {
      type,
      title,
      labels,
      series: [{ name: title ?? 'Value', values }],
    }
  }

  return null
}

function formatAxisTick(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function polarToCartesian(cx: number, cy: number, r: number, angleRad: number): { x: number; y: number } {
  return { x: cx + r * Math.cos(angleRad), y: cy + r * Math.sin(angleRad) }
}

/** Crisp, offline, theme-aware SVG chart for ```chart JSON fences. */
export function OfflineChartView({ source }: { source: string }) {
  const spec = useMemo(() => parseOfflineChartSpec(source), [source])

  if (!spec) {
    return (
      <div className="offline-diagram-fallback">
        <div className="offline-diagram-head">
          <span className="muted small">chart (invalid JSON spec — showing raw source)</span>
        </div>
        <pre>
          <code>{source}</code>
        </pre>
      </div>
    )
  }

  return (
    <figure className="offline-diagram-card">
      <figcaption className="offline-diagram-head">
        <strong>{spec.title ?? `${spec.type.toUpperCase()} Chart`}</strong>
        <span className="muted small">Offline SVG · {spec.type}</span>
      </figcaption>
      {spec.type === 'pie' ? (
        <PieChartSvg spec={spec} />
      ) : spec.type === 'line' ? (
        <LineChartSvg spec={spec} />
      ) : (
        <BarChartSvg spec={spec} />
      )}
      {spec.series.length > 1 && spec.type !== 'pie' ? (
        <div className="offline-chart-legend" aria-label="Chart legend">
          {spec.series.map((s, idx) => (
            <span key={s.name} className="offline-chart-legend-item">
              <span
                className={`offline-chart-swatch ${SERIES_CLASSES[idx % SERIES_CLASSES.length]}`}
                aria-hidden="true"
              />
              <span className="small">{s.name}</span>
            </span>
          ))}
        </div>
      ) : null}
    </figure>
  )
}

function BarChartSvg({ spec }: { spec: ParsedOfflineChart }) {
  const width = 620
  const height = 260
  const padLeft = 56
  const padRight = 20
  const padTop = 24
  const padBottom = 42
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom

  const allValues = spec.series.flatMap((s) => s.values)
  const rawMax = Math.max(0, ...allValues)
  const rawMin = Math.min(0, ...allValues)
  const span = rawMax - rawMin || 1
  const yScale = (v: number) => padTop + plotH - ((v - rawMin) / span) * plotH
  const baselineY = yScale(0)
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => rawMin + t * span)

  const count = spec.labels.length
  const groupW = plotW / Math.max(count, 1)
  const barGap = 4
  const innerPad = Math.min(16, groupW * 0.16)
  const barW = Math.max(
    6,
    (groupW - innerPad * 2 - barGap * (spec.series.length - 1)) / Math.max(spec.series.length, 1),
  )

  return (
    <svg
      className="offline-chart-svg"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={spec.title ?? 'Bar chart'}
    >
      {ticks.map((tick, i) => {
        const y = yScale(tick)
        return (
          <g key={i}>
            <line x1={padLeft} y1={y} x2={width - padRight} y2={y} className="chart-grid-line" />
            <text x={padLeft - 8} y={y + 4} textAnchor="end" className="chart-axis-text">
              {formatAxisTick(tick)}
            </text>
          </g>
        )
      })}
      <line x1={padLeft} y1={baselineY} x2={width - padRight} y2={baselineY} className="chart-axis-line" />
      <line x1={padLeft} y1={padTop} x2={padLeft} y2={height - padBottom} className="chart-axis-line" />

      {spec.labels.map((label, i) => {
        const groupX = padLeft + i * groupW + innerPad
        return (
          <g key={`${label}-${i}`}>
            {spec.series.map((s, sIdx) => {
              const val = s.values[i] ?? 0
              const yVal = yScale(val)
              const rectY = Math.min(yVal, baselineY)
              const rectH = Math.max(1, Math.abs(baselineY - yVal))
              const rectX = groupX + sIdx * (barW + barGap)
              const cls = SERIES_CLASSES[sIdx % SERIES_CLASSES.length]
              return (
                <g key={s.name}>
                  <rect x={rectX} y={rectY} width={barW} height={rectH} className={`chart-bar ${cls}`}>
                    <title>{`${label} (${s.name}): ${val}`}</title>
                  </rect>
                  {spec.series.length === 1 && count <= 12 ? (
                    <text
                      x={rectX + barW / 2}
                      y={val >= 0 ? rectY - 5 : rectY + rectH + 12}
                      textAnchor="middle"
                      className="chart-value-text"
                    >
                      {formatAxisTick(val)}
                    </text>
                  ) : null}
                </g>
              )
            })}
            <text
              x={padLeft + i * groupW + groupW / 2}
              y={height - padBottom + 18}
              textAnchor="middle"
              className="chart-axis-text"
            >
              {label.length > 12 ? `${label.slice(0, 11)}…` : label}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

function LineChartSvg({ spec }: { spec: ParsedOfflineChart }) {
  const width = 620
  const height = 260
  const padLeft = 56
  const padRight = 24
  const padTop = 24
  const padBottom = 42
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom

  const allValues = spec.series.flatMap((s) => s.values)
  const rawMax = Math.max(...allValues)
  const rawMin = Math.min(0, ...allValues)
  const span = rawMax - rawMin || 1
  const yScale = (v: number) => padTop + plotH - ((v - rawMin) / span) * plotH
  const count = spec.labels.length
  const xScale = (i: number) =>
    count <= 1 ? padLeft + plotW / 2 : padLeft + (i / (count - 1)) * plotW
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => rawMin + t * span)

  return (
    <svg
      className="offline-chart-svg"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={spec.title ?? 'Line chart'}
    >
      {ticks.map((tick, i) => {
        const y = yScale(tick)
        return (
          <g key={i}>
            <line x1={padLeft} y1={y} x2={width - padRight} y2={y} className="chart-grid-line" />
            <text x={padLeft - 8} y={y + 4} textAnchor="end" className="chart-axis-text">
              {formatAxisTick(tick)}
            </text>
          </g>
        )
      })}
      <line x1={padLeft} y1={height - padBottom} x2={width - padRight} y2={height - padBottom} className="chart-axis-line" />
      <line x1={padLeft} y1={padTop} x2={padLeft} y2={height - padBottom} className="chart-axis-line" />

      {spec.series.map((s, sIdx) => {
        const cls = SERIES_CLASSES[sIdx % SERIES_CLASSES.length]
        const points = s.values.map((v, i) => `${xScale(i).toFixed(1)},${yScale(v).toFixed(1)}`).join(' ')
        return (
          <g key={s.name}>
            <polyline fill="none" points={points} className={`chart-line ${cls}`} />
            {s.values.map((v, i) => (
              <circle
                key={i}
                cx={xScale(i)}
                cy={yScale(v)}
                r={3.5}
                className={`chart-point ${cls}`}
              >
                <title>{`${spec.labels[i]} (${s.name}): ${v}`}</title>
              </circle>
            ))}
          </g>
        )
      })}

      {spec.labels.map((label, i) => {
        if (count > 12 && i % Math.ceil(count / 10) !== 0 && i !== count - 1) return null
        return (
          <text
            key={`${label}-${i}`}
            x={xScale(i)}
            y={height - padBottom + 18}
            textAnchor="middle"
            className="chart-axis-text"
          >
            {label.length > 10 ? `${label.slice(0, 9)}…` : label}
          </text>
        )
      })}
    </svg>
  )
}

function PieChartSvg({ spec }: { spec: ParsedOfflineChart }) {
  const width = 620
  const height = 240
  const cx = 140
  const cy = 120
  const radius = 88
  const values = spec.series[0]?.values.map((v) => Math.max(0, v)) ?? []
  const total = values.reduce((acc, n) => acc + n, 0)

  if (total <= 0) {
    return <p className="muted small">Pie chart has no positive values to plot.</p>
  }

  let angle = -Math.PI / 2
  const slices = values.map((val, idx) => {
    const frac = val / total
    const start = angle
    const end = angle + frac * Math.PI * 2
    angle = end
    const cls = SERIES_CLASSES[idx % SERIES_CLASSES.length]
    const p1 = polarToCartesian(cx, cy, radius, start)
    const p2 = polarToCartesian(cx, cy, radius, end)
    const largeArc = frac > 0.5 ? 1 : 0
    const path =
      frac >= 0.9999
        ? `M ${cx} ${cy - radius} A ${radius} ${radius} 0 1 1 ${cx - 0.01} ${cy - radius} Z`
        : `M ${cx} ${cy} L ${p1.x.toFixed(2)} ${p1.y.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)} Z`
    return {
      label: spec.labels[idx] ?? `#${idx + 1}`,
      val,
      pct: Math.round(frac * 100),
      path,
      cls,
    }
  })

  return (
    <svg
      className="offline-chart-svg"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={spec.title ?? 'Pie chart'}
    >
      {slices.map((s, idx) => (
        <path key={idx} d={s.path} className={`chart-pie-slice ${s.cls}`}>
          <title>{`${s.label}: ${s.val} (${s.pct}%)`}</title>
        </path>
      ))}
      {slices.slice(0, 10).map((s, idx) => {
        const rowY = 34 + idx * 20
        return (
          <g key={idx}>
            <rect x={274} y={rowY - 10} width={11} height={11} className={`chart-bar ${s.cls}`} />
            <text x={294} y={rowY} className="chart-axis-text">
              {s.label.slice(0, 26)} — {formatAxisTick(s.val)} ({s.pct}%)
            </text>
          </g>
        )
      })}
    </svg>
  )
}

/* --------------------------------------------------- Offline Mermaid -- */

export type MermaidDirection = 'TD' | 'LR' | 'RL'
export type MermaidNodeShape = 'rect' | 'round' | 'diamond' | 'circle'

export interface MermaidNode {
  id: string
  label: string
  shape: MermaidNodeShape
}

export interface MermaidEdge {
  from: string
  to: string
  label?: string
  dashed?: boolean
}

export interface ParsedMermaidFlowchart {
  direction: MermaidDirection
  nodes: MermaidNode[]
  edges: MermaidEdge[]
}

const MAX_MERMAID_NODES = 60
const MAX_MERMAID_EDGES = 120

function stripQuotes(text: string): string {
  const t = text.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1)
  }
  return t
}

function parseNodeToken(token: string): MermaidNode | null {
  const t = token.trim()
  if (!t) return null
  // Extract leading identifier (ASCII letters/digits/underscore/dash)
  let idEnd = 0
  while (idEnd < t.length && /[A-Za-z0-9_-]/.test(t[idEnd]!)) idEnd += 1
  if (idEnd === 0) return null
  const id = t.slice(0, idEnd)
  const rest = t.slice(idEnd).trim()
  if (!rest) return { id, label: id, shape: 'rect' }

  if (rest.startsWith('((') && rest.endsWith('))')) {
    return { id, label: stripQuotes(rest.slice(2, -2)) || id, shape: 'circle' }
  }
  if (rest.startsWith('([') && rest.endsWith('])')) {
    return { id, label: stripQuotes(rest.slice(2, -2)) || id, shape: 'round' }
  }
  if (rest.startsWith('[(') && rest.endsWith(')]')) {
    return { id, label: stripQuotes(rest.slice(2, -2)) || id, shape: 'round' }
  }
  if (rest.startsWith('[') && rest.endsWith(']')) {
    return { id, label: stripQuotes(rest.slice(1, -1)) || id, shape: 'rect' }
  }
  if (rest.startsWith('(') && rest.endsWith(')')) {
    return { id, label: stripQuotes(rest.slice(1, -1)) || id, shape: 'round' }
  }
  if (rest.startsWith('{') && rest.endsWith('}')) {
    return { id, label: stripQuotes(rest.slice(1, -1)) || id, shape: 'diamond' }
  }
  return { id, label: id, shape: 'rect' }
}

/**
 * Linear-time parser for Mermaid flowchart / graph syntax (`flowchart TD`,
 * `graph LR`, arrows `-->`, `-.->`, `==>`, labels `-->|yes|` or `-- yes -->`).
 */
export function parseMermaidFlowchart(source: string): ParsedMermaidFlowchart | null {
  const lines = source
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('%%'))
  if (lines.length === 0) return null

  const header = /^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/i.exec(lines[0]!)
  if (!header) return null
  const dirRaw = header[1]!.toUpperCase()
  const direction: MermaidDirection = dirRaw === 'LR' ? 'LR' : dirRaw === 'RL' ? 'RL' : 'TD'

  const nodeMap = new Map<string, MermaidNode>()
  const edges: MermaidEdge[] = []

  const upsertNode = (node: MermaidNode) => {
    const existing = nodeMap.get(node.id)
    if (!existing) {
      if (nodeMap.size < MAX_MERMAID_NODES) nodeMap.set(node.id, node)
    } else if (existing.label === existing.id && node.label !== node.id) {
      nodeMap.set(node.id, node)
    }
  }

  // Split chained edges in one line without polynomial backtracking.
  const arrowRe = /\s*(?:--\s*([^-\n][^>\n]*?)\s*-->|-\.\s*([^.\n][^>\n]*?)\s*\.->|==\s*([^=\n][^>\n]*?)\s*==>|(-->|-.->|==>)(?:\|([^|\n]{0,60})\|)?)\s*/g

  for (const rawLine of lines.slice(1)) {
    const line = rawLine.replace(/;+$/, '').trim()
    if (!line || /^(?:subgraph\b|end\b|classDef\b|class\b|style\b|linkStyle\b)/i.test(line)) {
      continue
    }
    arrowRe.lastIndex = 0
    const matches: Array<{
      index: number
      length: number
      label?: string
      dashed: boolean
    }> = []
    let m: RegExpExecArray | null
    while ((m = arrowRe.exec(line)) !== null) {
      const label = (m[1] ?? m[2] ?? m[3] ?? m[5] ?? '').trim() || undefined
      const dashed = Boolean(m[2] || m[4] === '-.->')
      matches.push({ index: m.index, length: m[0].length, label, dashed })
      if (matches.length > 20) break
    }
    if (matches.length === 0) {
      const single = parseNodeToken(line)
      if (single) upsertNode(single)
      continue
    }
    const segments: string[] = []
    let cursor = 0
    for (const hit of matches) {
      segments.push(line.slice(cursor, hit.index).trim())
      cursor = hit.index + hit.length
    }
    segments.push(line.slice(cursor).trim())

    for (let i = 0; i < matches.length; i += 1) {
      if (edges.length >= MAX_MERMAID_EDGES) break
      const left = parseNodeToken(segments[i] ?? '')
      const right = parseNodeToken(segments[i + 1] ?? '')
      if (!left || !right) continue
      upsertNode(left)
      upsertNode(right)
      edges.push({
        from: left.id,
        to: right.id,
        label: matches[i]!.label,
        dashed: matches[i]!.dashed,
      })
    }
  }

  if (nodeMap.size === 0) return null
  return { direction, nodes: [...nodeMap.values()], edges }
}

/** Crisp, offline layered SVG flowchart for ```mermaid fences. */
export function OfflineMermaidView({ source }: { source: string }) {
  const markerId = useId()
  const graph = useMemo(() => parseMermaidFlowchart(source), [source])

  if (!graph) {
    return (
      <div className="offline-diagram-fallback">
        <div className="offline-diagram-head">
          <span className="muted small">mermaid</span>
        </div>
        <pre>
          <code>{source}</code>
        </pre>
      </div>
    )
  }

  // Assign topological layers via BFS / longest-path with cycle guard.
  const incoming = new Map<string, number>()
  const outgoing = new Map<string, string[]>()
  for (const n of graph.nodes) {
    incoming.set(n.id, 0)
    outgoing.set(n.id, [])
  }
  for (const e of graph.edges) {
    if (e.from !== e.to) {
      outgoing.get(e.from)?.push(e.to)
      incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1)
    }
  }

  const layerOf = new Map<string, number>()
  const roots = graph.nodes.filter((n) => (incoming.get(n.id) ?? 0) === 0).map((n) => n.id)
  const queue = roots.length > 0 ? [...roots] : [graph.nodes[0]!.id]
  for (const r of queue) layerOf.set(r, 0)

  let guard = 0
  const maxSteps = graph.nodes.length * (graph.edges.length + 2)
  while (queue.length > 0 && guard < maxSteps) {
    guard += 1
    const curr = queue.shift()!
    const currLayer = layerOf.get(curr) ?? 0
    for (const next of outgoing.get(curr) ?? []) {
      const prevLayer = layerOf.get(next)
      const candidate = Math.min(currLayer + 1, graph.nodes.length - 1)
      if (prevLayer === undefined || (candidate > prevLayer && candidate < graph.nodes.length)) {
        layerOf.set(next, candidate)
        queue.push(next)
      }
    }
  }
  for (const n of graph.nodes) {
    if (!layerOf.has(n.id)) layerOf.set(n.id, 0)
  }

  const layers = new Map<number, MermaidNode[]>()
  for (const n of graph.nodes) {
    const l = layerOf.get(n.id) ?? 0
    const bucket = layers.get(l) ?? []
    bucket.push(n)
    layers.set(l, bucket)
  }

  const layerKeys = [...layers.keys()].sort((a, b) => a - b)
  const horizontal = graph.direction === 'LR' || graph.direction === 'RL'
  const nodeW = 148
  const nodeH = 44
  const gapX = horizontal ? 86 : 42
  const gapY = horizontal ? 36 : 64
  const pad = 28

  const maxPerLayer = Math.max(1, ...[...layers.values()].map((b) => b.length))
  const totalLayers = Math.max(1, layerKeys.length)

  const width = horizontal
    ? pad * 2 + totalLayers * nodeW + (totalLayers - 1) * gapX
    : Math.max(360, pad * 2 + maxPerLayer * nodeW + (maxPerLayer - 1) * gapX)
  const height = horizontal
    ? Math.max(180, pad * 2 + maxPerLayer * nodeH + (maxPerLayer - 1) * gapY)
    : pad * 2 + totalLayers * nodeH + (totalLayers - 1) * gapY

  const positions = new Map<string, { x: number; y: number; w: number; h: number }>()
  layerKeys.forEach((layerIdx, orderIdx) => {
    const bucket = layers.get(layerIdx) ?? []
    const effectiveOrder = graph.direction === 'RL' ? totalLayers - 1 - orderIdx : orderIdx
    bucket.forEach((node, slotIdx) => {
      if (horizontal) {
        const colH = bucket.length * nodeH + (bucket.length - 1) * gapY
        const startY = (height - colH) / 2
        const x = pad + effectiveOrder * (nodeW + gapX)
        const y = startY + slotIdx * (nodeH + gapY)
        positions.set(node.id, { x, y, w: nodeW, h: nodeH })
      } else {
        const rowW = bucket.length * nodeW + (bucket.length - 1) * gapX
        const startX = (width - rowW) / 2
        const x = startX + slotIdx * (nodeW + gapX)
        const y = pad + effectiveOrder * (nodeH + gapY)
        positions.set(node.id, { x, y, w: nodeW, h: nodeH })
      }
    })
  })

  return (
    <figure className="offline-diagram-card">
      <figcaption className="offline-diagram-head">
        <strong>Flowchart</strong>
        <span className="muted small">Offline SVG · {graph.direction}</span>
      </figcaption>
      <div className="offline-mermaid-scroll">
        <svg
          className="offline-mermaid-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label="Mermaid flowchart diagram"
        >
          <defs>
            <marker
              id={markerId}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 10 5 L 0 9 z" className="mermaid-arrowhead" />
            </marker>
          </defs>

          {graph.edges.map((edge, idx) => {
            const a = positions.get(edge.from)
            const b = positions.get(edge.to)
            if (!a || !b) return null
            const x1 = horizontal ? (graph.direction === 'RL' ? a.x : a.x + a.w) : a.x + a.w / 2
            const y1 = horizontal ? a.y + a.h / 2 : a.y + a.h
            const x2 = horizontal ? (graph.direction === 'RL' ? b.x + b.w : b.x) : b.x + b.w / 2
            const y2 = horizontal ? b.y + b.h / 2 : b.y
            const midX = (x1 + x2) / 2
            const midY = (y1 + y2) / 2
            const path = horizontal
              ? `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`
              : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`
            return (
              <g key={`${edge.from}-${edge.to}-${idx}`}>
                <path
                  d={path}
                  fill="none"
                  className={edge.dashed ? 'mermaid-edge mermaid-edge-dashed' : 'mermaid-edge'}
                  markerEnd={`url(#${markerId})`}
                />
                {edge.label ? (
                  <g>
                    <rect
                      x={midX - Math.min(60, edge.label.length * 3.6 + 8)}
                      y={midY - 9}
                      width={Math.min(120, edge.label.length * 7.2 + 16)}
                      height={18}
                      className="mermaid-edge-label-bg"
                    />
                    <text x={midX} y={midY + 4} textAnchor="middle" className="mermaid-edge-label">
                      {edge.label.slice(0, 22)}
                    </text>
                  </g>
                ) : null}
              </g>
            )
          })}

          {graph.nodes.map((node) => {
            const pos = positions.get(node.id)
            if (!pos) return null
            const cx = pos.x + pos.w / 2
            const cy = pos.y + pos.h / 2
            const label = node.label.length > 20 ? `${node.label.slice(0, 19)}…` : node.label
            return (
              <g key={node.id} className="mermaid-node-group">
                {node.shape === 'diamond' ? (
                  <polygon
                    points={`${cx},${pos.y - 4} ${pos.x + pos.w + 4},${cy} ${cx},${pos.y + pos.h + 4} ${pos.x - 4},${cy}`}
                    className="mermaid-node mermaid-node-decision"
                  />
                ) : node.shape === 'circle' ? (
                  <ellipse
                    cx={cx}
                    cy={cy}
                    rx={pos.w / 2}
                    ry={pos.h / 2}
                    className="mermaid-node"
                  />
                ) : (
                  <rect
                    x={pos.x}
                    y={pos.y}
                    width={pos.w}
                    height={pos.h}
                    rx={node.shape === 'round' ? 12 : 0}
                    className="mermaid-node"
                  />
                )}
                <text
                  x={cx}
                  y={cy + 4}
                  textAnchor="middle"
                  className={
                    node.shape === 'diamond'
                      ? 'mermaid-node-text mermaid-node-decision-text'
                      : 'mermaid-node-text'
                  }
                >
                  {label}
                </text>
              </g>
            )
          })}
        </svg>
      </div>
    </figure>
  )
}

/* ------------------------------------------- Standalone App Packager -- */

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Wrap an `app` artifact into a 100% offline, self-contained standalone `.html`
 * file with viewport metadata, title, and an embedded data-URI app icon &
 * web manifest so users can download and install it locally with zero CDN calls.
 */
export function buildStandaloneAppHtml(content: string, title = 'Interactive App'): string {
  const safeTitle = title.trim() || 'Interactive App'
  const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#161616"/><rect x="8" y="8" width="48" height="48" fill="none" stroke="#c6abff" stroke-width="4"/><path d="M22 32h20M32 22v20" stroke="#c6abff" stroke-width="4" stroke-linecap="square"/></svg>`
  const iconUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(iconSvg)}`
  const manifestJson = JSON.stringify({
    name: safeTitle,
    short_name: safeTitle.slice(0, 16),
    display: 'standalone',
    background_color: '#161616',
    theme_color: '#161616',
    icons: [{ src: iconUri, sizes: '64x64', type: 'image/svg+xml' }],
  })
  const manifestUri = `data:application/manifest+json;charset=utf-8,${encodeURIComponent(manifestJson)}`
  const metaBlock = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta name="application-name" content="${escapeHtmlAttr(safeTitle)}">`,
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    `<link rel="icon" type="image/svg+xml" href="${iconUri}">`,
    `<link rel="manifest" href="${manifestUri}">`,
  ].join('\n')

  const hasDoctype = /^\s*<!doctype\s+html>/i.test(content)
  if (/<head\b[^>]*>/i.test(content)) {
    const injected = content.replace(/<head\b[^>]*>/i, (tag) => `${tag}\n${metaBlock}\n`)
    return hasDoctype ? injected : `<!doctype html>\n${injected}`
  }
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    metaBlock,
    `<title>${escapeHtmlAttr(safeTitle)}</title>`,
    '</head>',
    '<body>',
    content,
    '</body>',
    '</html>',
  ].join('\n')
}

export function slugifyAppFilename(title = 'interactive-app'): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return `${slug || 'interactive-app'}.html`
}

/** Trigger a local file download of the standalone offline `.html` app. */
export function downloadStandaloneAppHtml(content: string, title?: string): void {
  const html = buildStandaloneAppHtml(content, title)
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = slugifyAppFilename(title)
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
