import { useEffect, useState } from 'react'
import { MAX_MODEL3D_EDITS, type Model3dEdit, type Model3dJoint } from '@morehelm/shared'
import '../styles/artifacts-studio.css'
import { Banner, Button, ButtonGroup, Field, Input, Select } from '../ui/index.js'

export interface EditTarget {
  id: string
  label: string
  /** Current size and middle, with the unsaved changes applied. */
  size: [number, number, number]
  centre: [number, number, number]
}

const AXES = ['X', 'Y', 'Z'] as const
const round = (n: number) => String(Math.round(n * 100) / 100 || 0)

/** The typed numbers, or null while any of them is not a number in range. */
function read(values: string[], min: number, max: number): [number, number, number] | null {
  const numbers = values.map((v) => (v.trim() === '' ? NaN : Number(v)))
  return numbers.every((n) => n >= min && n <= max) ? (numbers as [number, number, number]) : null
}

function Numbers({ label, values, onChange }: { label: string; values: string[]; onChange: (next: string[]) => void }) {
  return (
    <div className="model3d-numbers" role="group" aria-label={label}>
      <span className="muted small">{label}</span>
      {values.map((value, i) => (
        <label key={AXES[i]} className="model3d-number">
          <span className="muted small">{AXES[i]}</span>
          <Input
            type="number"
            step="any"
            aria-label={`${label} ${AXES[i]}`}
            value={value}
            onChange={(e) => onChange(values.map((old, j) => (j === i ? e.target.value : old)))}
          />
        </label>
      ))}
    </div>
  )
}

export function describeEdit(edit: Model3dEdit, name: (id: string) => string): string {
  if (edit.op === 'add') return `Add ${edit.shape} ${edit.name}`
  if (edit.op === 'move') return `Move ${name(edit.part)} by ${edit.by.join(', ')} mm`
  if (edit.op === 'rotate') return `Turn ${name(edit.part)} by ${edit.deg.join(', ')}°`
  if (edit.op === 'resize') return `Size ${name(edit.part)} to ${edit.size.join(' × ')} mm`
  return `Hole ${edit.diameter} mm wide in ${name(edit.part)}`
}

interface EditPanelProps {
  targets: EditTarget[]
  target: string
  onTarget: (id: string) => void
  edits: Model3dEdit[]
  onChange: (edits: Model3dEdit[]) => void
  onSave: () => void
  saving: boolean
  error: string
}

/** Move, turn, resize, add and drill by number. Nothing is saved until Save. */
export function Model3dEditPanel({ targets, target, onTarget, edits, onChange, onSave, saving, error }: EditPanelProps) {
  const part = targets.find((t) => t.id === target)
  const sizeKey = part?.size.map(round).join() ?? ''
  const centreKey = part?.centre.map(round).join() ?? ''

  const [move, setMove] = useState(['0', '0', '0'])
  const [turn, setTurn] = useState(['0', '0', '0'])
  const [size, setSize] = useState(['', '', ''])
  const [holeAt, setHoleAt] = useState(['0', '0', '0'])
  const [holeWidth, setHoleWidth] = useState('5')
  const [holeAxis, setHoleAxis] = useState<'x' | 'y' | 'z'>('z')
  const [holeDepth, setHoleDepth] = useState('')
  const [shape, setShape] = useState<'box' | 'cylinder'>('box')
  const [newSize, setNewSize] = useState(['20', '20', '20'])
  const [typedAt, setNewAt] = useState<string[] | null>(null)
  // Beside the model until the person says otherwise, so a new shape is not hidden inside it.
  const right = Math.max(0, ...targets.map((t) => t.centre[0] + t.size[0] / 2))
  const newAt = typedAt ?? [String(Math.ceil(right) + 20), '0', '0']

  useEffect(() => setSize(sizeKey ? sizeKey.split(',') : ['', '', '']), [target, sizeKey])
  useEffect(() => setHoleAt(centreKey ? centreKey.split(',') : ['0', '0', '0']), [target, centreKey])

  const full = edits.length >= MAX_MODEL3D_EDITS
  const add = (edit: Model3dEdit) => onChange([...edits, edit])
  const moveBy = read(move, -100_000, 100_000)
  const turnBy = read(turn, -360, 360)
  const sizeTo = read(size, 0.1, 10_000)
  const holeCentre = read(holeAt, -100_000, 100_000)
  const width = Number(holeWidth)
  const depth = holeDepth.trim() === '' ? 0 : Number(holeDepth)
  const holeReady = holeCentre && width >= 0.1 && width <= 10_000 && depth >= 0 && depth <= 10_000
  // A cylinder is one width and one height; the script stores the width twice.
  const made = read(shape === 'box' ? newSize : [newSize[0]!, newSize[0]!, newSize[2]!], 0.1, 10_000)
  const at = read(newAt, -100_000, 100_000)
  const nextName = () => {
    const taken = new Set([...targets.map((t) => t.id), ...edits.flatMap((e) => (e.op === 'add' ? [e.name] : []))])
    let n = 1
    while (taken.has(`${shape}_${n}`)) n += 1
    return `${shape}_${n}`
  }
  const label = (id: string) => targets.find((t) => t.id === id)?.label ?? id

  return (
    <div className="model3d-edit" role="group" aria-label="Edit model">
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {edits.length > 0 ? (
        <>
          <ol className="small model3d-edit-list" aria-label="Unsaved changes">
            {edits.map((edit, i) => (
              <li key={i}>{describeEdit(edit, label)}</li>
            ))}
          </ol>
          <ButtonGroup>
            <Button variant="primary" size="sm" disabled={saving} onClick={onSave}>
              {saving ? 'Saving…' : 'Save as new version'}
            </Button>
            <Button variant="secondary" size="sm" disabled={saving} onClick={() => onChange(edits.slice(0, -1))}>
              Undo last
            </Button>
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => onChange([])}>
              Discard
            </Button>
          </ButtonGroup>
        </>
      ) : (
        <span className="muted small">Changes show here first. Saving makes a new version the AI can read.</span>
      )}
      {full ? <Banner tone="warn">Save these changes before making more.</Banner> : null}

      <Field label="Part" htmlFor="model3d-edit-part">
        <Select id="model3d-edit-part" value={target} onChange={(e) => onTarget(e.target.value)}>
          <option value="">Choose a part…</option>
          {targets.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </Select>
      </Field>

      {part ? (
        <>
          <Numbers label="Move by (mm)" values={move} onChange={setMove} />
          <div className="model3d-edit-nudge" role="group" aria-label="Quick move step">
            {([-10, -1, 1, 10] as const).map((delta) => (
              <Button
                key={delta}
                variant="ghost"
                size="sm"
                onClick={() => {
                  const currentZ = Number(move[2]) || 0
                  setMove([move[0]!, move[1]!, round(currentZ + delta)])
                }}
                title={`Adjust Z move by ${delta > 0 ? `+${delta}` : delta} mm`}
              >
                Z {delta > 0 ? `+${delta}` : delta}
              </Button>
            ))}
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={full || !moveBy?.some(Boolean)}
            onClick={() => {
              add({ op: 'move', part: part.id, by: moveBy! })
              setMove(['0', '0', '0'])
            }}
          >
            Move
          </Button>
          <Numbers label="Turn (degrees)" values={turn} onChange={setTurn} />
          <div className="model3d-edit-nudge" role="group" aria-label="Quick rotation presets">
            {([-90, 45, 90, 180] as const).map((deg) => (
              <Button
                key={deg}
                variant="ghost"
                size="sm"
                onClick={() => setTurn(['0', '0', String(deg)])}
                title={`Set Z rotation to ${deg}°`}
              >
                Z {deg}°
              </Button>
            ))}
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={full || !turnBy?.some(Boolean)}
            onClick={() => {
              add({ op: 'rotate', part: part.id, deg: turnBy! })
              setTurn(['0', '0', '0'])
            }}
          >
            Turn
          </Button>
          <Numbers label="Size (mm)" values={size} onChange={setSize} />
          <div className="model3d-edit-nudge" role="group" aria-label="Quick uniform scale">
            {([0.5, 0.75, 1.25, 1.5, 2] as const).map((factor) => (
              <Button
                key={factor}
                variant="ghost"
                size="sm"
                onClick={() =>
                  setSize(part.size.map((dim) => round(Math.max(0.1, dim * factor))))
                }
                title={`Scale part uniformly by ×${factor}`}
              >
                ×{factor}
              </Button>
            ))}
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={full || !sizeTo || size.join() === sizeKey}
            onClick={() => add({ op: 'resize', part: part.id, size: sizeTo! })}
          >
            Resize
          </Button>
          <span className="muted small">Resizing stretches the whole part, holes too.</span>

          <strong className="small">Hole in this part</strong>
          <div className="model3d-numbers">
            <label className="model3d-number">
              <span className="muted small">Width (mm)</span>
              <Input type="number" step="any" min={0.1} value={holeWidth} onChange={(e) => setHoleWidth(e.target.value)} />
            </label>
            <label className="model3d-number">
              <span className="muted small">Along</span>
              <Select value={holeAxis} onChange={(e) => setHoleAxis(e.target.value as 'x' | 'y' | 'z')}>
                <option value="x">X</option>
                <option value="y">Y</option>
                <option value="z">Z</option>
              </Select>
            </label>
            <label className="model3d-number">
              <span className="muted small">Depth (mm)</span>
              <Input type="number" step="any" min={0} placeholder="Through" value={holeDepth} onChange={(e) => setHoleDepth(e.target.value)} />
            </label>
          </div>
          <Numbers label="Hole position (mm)" values={holeAt} onChange={setHoleAt} />
          <Button
            variant="secondary"
            size="sm"
            disabled={full || !holeReady}
            onClick={() => add({ op: 'hole', part: part.id, axis: holeAxis, diameter: width, at: holeCentre!, depth })}
          >
            Add hole
          </Button>
          <span className="muted small">Holes show as a see-through rod. They are cut when you save. A depth starts from the + side.</span>
        </>
      ) : null}

      <strong className="small">New shape</strong>
      <Select aria-label="Shape" value={shape} onChange={(e) => setShape(e.target.value as 'box' | 'cylinder')}>
        <option value="box">Box</option>
        <option value="cylinder">Cylinder</option>
      </Select>
      {shape === 'box' ? (
        <Numbers label="Box size (mm)" values={newSize} onChange={setNewSize} />
      ) : (
        <div className="model3d-numbers">
          {([['Width (mm)', 0], ['Height (mm)', 2]] as const).map(([text, i]) => (
            <label key={text} className="model3d-number">
              <span className="muted small">{text}</span>
              <Input type="number" step="any" min={0.1} value={newSize[i]} onChange={(e) => setNewSize(newSize.map((v, j) => (j === i ? e.target.value : v)))} />
            </label>
          ))}
        </div>
      )}
      <Numbers label="Centre at (mm)" values={newAt} onChange={setNewAt} />
      <Button
        variant="secondary"
        size="sm"
        disabled={full || !made || !at}
        onClick={() => {
          const name = nextName()
          add({ op: 'add', shape, name, size: made!, at: at! })
          onTarget(name)
        }}
      >
        Add shape
      </Button>
    </div>
  )
}

interface MovementPanelProps {
  joints: Model3dJoint[]
  values: Record<string, number>
  playing: string
  onValue: (name: string, value: number) => void
  onPlay: (name: string) => void
}

/** The hinges and slides the model's script declares. */
export function Model3dMovementPanel({ joints, values, playing, onValue, onPlay }: MovementPanelProps) {
  return (
    <div className="model3d-edit" role="group" aria-label="Movement">
      {joints.map((joint, i) => {
        const unit = joint.type === 'hinge' ? '°' : ' mm'
        const key = String(i)
        const value = values[key] ?? 0
        return (
          <div key={key} className="model3d-joint">
            <span className="small">
              {joint.name} <span className="muted">({joint.type})</span>
            </span>
            <div className="model3d-control-group">
              <Button variant={playing === key ? 'tonal' : 'secondary'} size="sm" aria-label={`${playing === key ? 'Stop' : 'Play'} ${joint.name}`} onClick={() => onPlay(key)}>
                {playing === key ? 'Stop' : 'Play'}
              </Button>
              <input
                type="range"
                className="model3d-range"
                aria-label={`${joint.name} position`}
                min={joint.min}
                max={joint.max}
                step={(joint.max - joint.min) / 200}
                value={value}
                onChange={(e) => onValue(key, Number(e.target.value))}
              />
              <span className="muted small model3d-joint-value">
                {Math.round(value * 10) / 10}
                {unit}
              </span>
            </div>
          </div>
        )
      })}
      <span className="muted small">This shows the movement only. It does not check whether parts hit each other or how strong the joint is.</span>
    </div>
  )
}
