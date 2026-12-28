import { useEffect, useId, useMemo, useState } from 'react'
import {
  checkModel3dPrint,
  describeModel3dCutRow,
  describeModel3dPrint,
  layoutModel3dSheets,
  MAX_MODEL3D_CHECK_TRIANGLES,
  model3dBuildOrder,
  model3dCutList,
  MODEL3D_CUT_LIMITS,
  MODEL3D_PRINT_LIMITS,
  readGlbMeshes,
  type Model3dBuildStep,
  type Model3dMesh,
  type Model3dPrintReport,
} from '@morehelm/shared'
import type { Model3dExportFormat } from '../model3d-helpers.js'
import { Banner, Button, ButtonGroup, Field, FieldGrid, Input, Switch } from '../ui/index.js'

/** What the panel asks the 3D view to show. */
export interface Model3dStepView {
  shown: string[]
  current: string[]
}

/** The meshes of the stored GLB, read once per version. */
function useMeshes(glbUrl: string) {
  const [state, setState] = useState<{ url: string; meshes?: Model3dMesh[]; error?: string }>({ url: '' })
  useEffect(() => {
    const abort = new AbortController()
    fetch(glbUrl, { credentials: 'same-origin', signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Could not load the model (HTTP ${res.status}).`)
        const meshes = readGlbMeshes(new Uint8Array(await res.arrayBuffer()))
        const triangles = meshes.reduce((sum, mesh) => sum + mesh.triangles.length / 3, 0)
        if (triangles === 0) throw new Error('This model has no solid surface to check.')
        if (triangles > MAX_MODEL3D_CHECK_TRIANGLES) throw new Error('This model is too detailed to check here.')
        setState({ url: glbUrl, meshes })
      })
      .catch((err: unknown) => {
        if (!abort.signal.aborted) setState({ url: glbUrl, error: err instanceof Error ? err.message : 'Could not read the model.' })
      })
    return () => abort.abort()
  }, [glbUrl])
  return state.url === glbUrl ? state : { url: glbUrl }
}

/** Numbers the person typed, remembered in this browser. */
function useStored<T extends Record<string, string | boolean>>(key: string, initial: T): [T, (patch: Partial<T>) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      return { ...initial, ...(JSON.parse(localStorage.getItem(key) ?? '{}') as Partial<T>) }
    } catch {
      return initial
    }
  })
  return [
    value,
    (patch) => {
      const next = { ...value, ...patch }
      setValue(next)
      try {
        localStorage.setItem(key, JSON.stringify(next))
      } catch {
        /* private mode: the choice lasts until the page closes */
      }
    },
  ]
}

const positive = (text: string) => (Number(text) > 0 && Number.isFinite(Number(text)) ? Number(text) : 0)

function NumberField({ label, value, onChange, zero }: { label: string; value: string; onChange: (value: string) => void; zero?: boolean }) {
  const id = useId()
  const valid = positive(value) || (zero && value !== '' && Number(value) === 0)
  return (
    <Field label={label} htmlFor={id} error={valid ? undefined : zero ? 'Enter 0 or more.' : 'Enter a number above 0.'}>
      <Input id={id} type="number" inputMode="decimal" min={0} value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  )
}

function Limits({ lines }: { lines: string[] }) {
  return (
    <ul className="muted small model3d-edit-list">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  )
}

interface PrintPanelProps {
  glbUrl: string
  up: 'y' | 'z'
  label: (part: string) => string
  formats: Model3dExportFormat[]
  onExport?: (format: Model3dExportFormat) => void
  onMarks: (marks: Model3dPrintReport['marks'] | null) => void
  onAsk?: (text: string) => void
}

export function Model3dPrintPanel({ glbUrl, up, label, formats, onExport, onMarks, onAsk }: PrintPanelProps) {
  const { meshes, error } = useMeshes(glbUrl)
  const [printer, setPrinter] = useStored('morehelm.printer.v1', { width: '220', depth: '220', height: '250', wall: '0.8' })
  const size = [positive(printer.width), positive(printer.depth), positive(printer.height)] as [number, number, number]
  const wall = positive(printer.wall)
  const complete = size.every(Boolean)
  const report = useMemo(
    () => (meshes && wall ? checkModel3dPrint(meshes, { up, printerMm: complete ? size : undefined, minWallMm: wall }) : null),
    [meshes, up, printer.width, printer.depth, printer.height, printer.wall],
  )
  useEffect(() => {
    onMarks(report?.marks ?? null)
    return () => onMarks(null)
  }, [report, onMarks])
  const lines = report ? describeModel3dPrint(report, complete ? size : undefined, label) : []
  const printFiles = formats.filter((f) => f === 'stl' || f === '3mf')

  return (
    <div className="model3d-edit" role="group" aria-label="3D print check">
      <strong className="small">Your printer (mm)</strong>
      <div className="model3d-numbers">
        <NumberField label="Width" value={printer.width} onChange={(width) => setPrinter({ width })} />
        <NumberField label="Depth" value={printer.depth} onChange={(depth) => setPrinter({ depth })} />
        <NumberField label="Height" value={printer.height} onChange={(height) => setPrinter({ height })} />
      </div>
      <NumberField label="Thinnest wall allowed" value={printer.wall} onChange={(next) => setPrinter({ wall: next })} />
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {!meshes && !error ? <p className="muted small" role="status">Checking…</p> : null}
      {report ? (
        <>
          <ul className="small model3d-edit-list" aria-label="Findings">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="model3d-legend small">
            <span><span className="model3d-swatch model3d-mark-overhang" aria-hidden="true" /> Overhang</span>
            <span><span className="model3d-swatch model3d-mark-thin" aria-hidden="true" /> Thin wall (dots)</span>
            <span><span className="model3d-swatch model3d-mark-floating" aria-hidden="true" /> Not on the bed</span>
          </div>
          <ButtonGroup>
            {onExport
              ? printFiles.map((format) => (
                  <Button key={format} variant="secondary" size="sm" onClick={() => onExport(format)}>
                    Download {format.toUpperCase()}
                  </Button>
                ))
              : null}
            {onAsk ? (
              <Button variant="secondary" size="sm" onClick={() => onAsk(`3D print check:\n${lines.join('\n')}`)}>
                Add to message
              </Button>
            ) : null}
          </ButtonGroup>
          {printFiles.length === 0 ? <p className="muted small">This model has no STL or 3MF file.</p> : null}
          <Limits lines={MODEL3D_PRINT_LIMITS} />
        </>
      ) : null}
    </div>
  )
}

interface WoodPanelProps {
  glbUrl: string
  up: 'y' | 'z'
  label: (part: string) => string
  /** Steps the model's script declares. */
  steps?: Model3dBuildStep[]
  onStep: (view: Model3dStepView | null) => void
  onAsk?: (text: string) => void
}

export function Model3dWoodPanel({ glbUrl, up, label, steps: declared, onStep, onAsk }: WoodPanelProps) {
  const { meshes, error } = useMeshes(glbUrl)
  const [sheet, setSheet] = useStored('morehelm.woodsheet.v1', { length: '2440', width: '1220', kerf: '3', turn: false as boolean })
  const [step, setStep] = useState(-1)
  const rows = useMemo(() => (meshes ? model3dCutList(meshes) : []), [meshes])
  const length = positive(sheet.length)
  const width = positive(sheet.width)
  const kerf = Number(sheet.kerf) >= 0 && sheet.kerf !== '' ? Number(sheet.kerf) : -1
  const layouts = useMemo(
    () => (length && width && kerf >= 0 ? layoutModel3dSheets(rows, { lengthMm: length, widthMm: width, kerfMm: kerf, turn: sheet.turn }) : []),
    [rows, length, width, kerf, sheet.turn],
  )
  const steps = useMemo(() => {
    if (!meshes) return []
    if (!declared?.length) return model3dBuildOrder(meshes, up)
    // Parts the script's steps leave out still belong to the finished build.
    const listed = new Set(declared.flatMap((s) => s.parts))
    const rest = [...new Set(meshes.map((m) => m.name))].filter((name) => !listed.has(name))
    return rest.length ? [...declared, { name: 'Parts not in any step', parts: rest }] : declared
  }, [declared, meshes, up])
  const current = steps[step]
  useEffect(() => setStep(-1), [glbUrl])
  useEffect(() => {
    onStep(current ? { shown: steps.slice(0, step + 1).flatMap((s) => s.parts), current: current.parts } : null)
    return () => onStep(null)
  }, [current, steps, step, onStep])

  if (error) return <Banner tone="danger">{error}</Banner>
  if (!meshes) return <p className="muted small" role="status">Measuring…</p>

  return (
    <div className="model3d-edit" role="group" aria-label="Woodwork">
      <strong className="small">Cut list</strong>
      <ul className="small model3d-edit-list" aria-label="Cut list">
        {rows.map((row, i) => (
          <li key={i}>{describeModel3dCutRow(row, label)}</li>
        ))}
      </ul>
      {onAsk ? (
        <ButtonGroup>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onAsk(`Cut list:\n${rows.map((row) => describeModel3dCutRow(row, label)).join('\n')}`)}
          >
            Add to message
          </Button>
        </ButtonGroup>
      ) : null}
      <Limits lines={MODEL3D_CUT_LIMITS} />

      {steps.length > 1 ? (
        <>
          <strong className="small">Build steps</strong>
          <span className="muted small">
            {declared?.length ? 'From the model’s script.' : 'A guess: lowest parts first. Check that it makes sense.'}
          </span>
          <ButtonGroup>
            <Button variant="secondary" size="sm" disabled={step < 0} onClick={() => setStep(step - 1)}>
              Back
            </Button>
            <Button variant="secondary" size="sm" disabled={step >= steps.length - 1} onClick={() => setStep(step + 1)}>
              {step < 0 ? 'Start' : 'Next'}
            </Button>
            {step >= 0 ? (
              <Button variant="ghost" size="sm" onClick={() => setStep(-1)}>
                Show all
              </Button>
            ) : null}
          </ButtonGroup>
          {current ? (
            <p className="small" role="status">
              {step + 1} of {steps.length}: {current.name}. Add {current.parts.map(label).join(', ')}.
            </p>
          ) : null}
        </>
      ) : null}

      <strong className="small">Sheet layout (mm)</strong>
      <span className="muted small">For flat pieces: up to 40 mm thick and at least 4 times as wide.</span>
      <FieldGrid minColWidth={88}>
        <NumberField label="Sheet length" value={sheet.length} onChange={(next) => setSheet({ length: next })} />
        <NumberField label="Sheet width" value={sheet.width} onChange={(next) => setSheet({ width: next })} />
        <NumberField label="Blade width" zero value={sheet.kerf} onChange={(next) => setSheet({ kerf: next })} />
      </FieldGrid>
      <Switch
        label="Pieces may turn"
        description="Off keeps each length along the sheet’s length, for grain."
        checked={sheet.turn}
        onCheckedChange={(turn) => setSheet({ turn })}
      />
      {layouts.length === 0 && !rows.some((row) => row.sheet) ? <span className="muted small">No flat pieces.</span> : null}
      {layouts.map((layout) => (
        <div key={layout.thicknessMm} className="model3d-edit">
          <strong className="small">
            {layout.thicknessMm} mm: {layout.sheets.length} {layout.sheets.length === 1 ? 'sheet' : 'sheets'}
          </strong>
          {layout.tooBig.length > 0 ? (
            <Banner tone="warn">Bigger than the sheet: {layout.tooBig.map(label).join(', ')}.</Banner>
          ) : null}
          {layout.sheets.map((placed, i) => (
            <figure key={i} className="model3d-sheet">
              <svg viewBox={`0 0 ${length} ${width}`} role="img" aria-label={`Sheet ${i + 1}`}>
                <rect className="model3d-sheet-stock" x={0} y={0} width={length} height={width} />
                {placed.map((piece, n) => (
                  <g key={`${piece.part} ${n}`}>
                    <rect className="model3d-sheet-piece" x={piece.x} y={piece.y} width={piece.w} height={piece.h} />
                    <text className="model3d-sheet-label" x={piece.x + piece.w / 2} y={piece.y + piece.h / 2} fontSize={length / 34}>
                      {n + 1}
                    </text>
                  </g>
                ))}
              </svg>
              <figcaption className="muted small">
                Sheet {i + 1}: {placed.map((piece, n) => `${n + 1} ${label(piece.part)} (${piece.w} × ${piece.h})`).join(', ')}
              </figcaption>
            </figure>
          ))}
        </div>
      ))}
    </div>
  )
}
