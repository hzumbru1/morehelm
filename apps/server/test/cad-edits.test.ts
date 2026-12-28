import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { parseModel3dManifest } from '@morehelm/shared'
import { appendHandEdits, parseHandEdits } from '../src/cad-edits.js'

const parts = ['lid', 'base']

describe('hand edits', () => {
  it('accepts the edits the viewer makes, including changes to a shape added just before', () => {
    const edits = parseHandEdits(
      [
        { op: 'move', part: 'lid', by: [1, 0, -2.5], extra: 'dropped' },
        { op: 'add', shape: 'cylinder', name: 'cylinder_1', size: [8, 8, 20], at: [0, 0, 0] },
        { op: 'rotate', part: 'cylinder_1', deg: [90, 0, 0] },
        { op: 'resize', part: 'base', size: [100, 60, 5] },
        { op: 'hole', part: 'base', axis: 'z', diameter: 4, at: [10, 10, 0], depth: 0 },
      ],
      parts,
    )
    expect(edits).toHaveLength(5)
    expect(edits[0]).toEqual({ op: 'move', part: 'lid', by: [1, 0, -2.5] })
  })

  it.each([
    [[]],
    ['move'],
    [[{ op: 'move', part: 'nope', by: [1, 1, 1] }]],
    [[{ op: 'move', part: 'lid', by: [1, 1] }]],
    [[{ op: 'move', part: 'lid', by: [1, 1, '2'] }]],
    [[{ op: 'move', part: 'lid', by: [1, 1, Infinity] }]],
    [[{ op: 'resize', part: 'lid', size: [0, 1, 1] }]],
    [[{ op: 'add', shape: 'sphere', name: 's', size: [1, 1, 1], at: [0, 0, 0] }]],
    [[{ op: 'add', shape: 'box', name: 'lid', size: [1, 1, 1], at: [0, 0, 0] }]],
    [[{ op: 'add', shape: 'box', name: 'a"); import os #', size: [1, 1, 1], at: [0, 0, 0] }]],
    [[{ op: 'hole', part: 'lid', axis: 'w', diameter: 4, at: [0, 0, 0], depth: 0 }]],
    [[{ op: 'hole', part: 'lid', axis: 'z', diameter: -4, at: [0, 0, 0], depth: 0 }]],
    [Array.from({ length: 51 }, () => ({ op: 'move', part: 'lid', by: [1, 0, 0] }))],
  ])('refuses %j', (raw) => {
    expect(() => parseHandEdits(raw, parts)).toThrow()
  })

  it('adds the edits to the end of the script so the agent can read and keep them', () => {
    const script = appendHandEdits('result = Box(1, 2, 3)', parseHandEdits([{ op: 'move', part: 'lid', by: [5, 0, 0] }], parts))
    expect(script.startsWith('result = Box(1, 2, 3)\n')).toBe(true)
    expect(script).toContain('# Hand edits')
    expect(script).toContain('{"op":"move","part":"lid","by":[5,0,0]}')
  })
})

// Just enough of build123d to run the appended script for a move, without the CAD image.
const BUILD123D_STUB = `
import sys, types
class Vector(tuple):
    def __new__(cls, x=0, y=0, z=0): return super().__new__(cls, (x, y, z))
    def __add__(self, o): return Vector(*[a + b for a, b in zip(self, o)])
    def __sub__(self, o): return Vector(*[a - b for a, b in zip(self, o)])
class Shape:
    label, children = "", ()
    def solids(self): return [self]
    def moved(self, at): return self
    def bounding_box(self):
        return types.SimpleNamespace(center=lambda: Vector(), size=None)
class Compound(Shape):
    def __init__(self, children=()): self.children = list(children)
b = types.ModuleType("build123d")
b.__dict__.update(Vector=Vector, Shape=Shape, Compound=Compound, Location=lambda v: v, Axis=None, Box=None, Cylinder=None, Pos=None, scale=None)
sys.modules["build123d"] = b
`

describe('a joint follows its main part when that part is moved by hand', () => {
  it.each([
    ['a list of parts and no origin', '{"parts": ["lid"]}'],
    ['one part given as text', '{"parts": "lid", "origin": (0, 0, 0)}'],
  ])('with %s', (_, joint) => {
    const script = appendHandEdits(
      `${BUILD123D_STUB}\nlid = Shape(); lid.label = "lid"\nJOINTS = [${joint}]\nresult = Compound([lid])`,
      parseHandEdits([{ op: 'move', part: 'lid', by: [5, 0, 1] }], parts),
    )
    const out = execFileSync('python3', ['-I', '-c', `${script}\nprint(list(JOINTS[0]["origin"]))`])
    expect(out.toString().trim()).toBe('[5, 0, 1]')
  })
})

describe('joints in a model manifest', () => {
  const manifest = (joints: unknown) =>
    JSON.stringify({
      schema: 'morehelm.model3d.v1',
      title: 'Box',
      source: { engine: 'build123d' },
      geometry: { glbBlobId: 'blob_1', parts: [{ id: 'lid', name: 'lid' }], joints },
    })

  it('keeps sound joints and drops the rest', () => {
    const hinge = { name: 'Lid', type: 'hinge', parts: ['lid'], origin: [0, 0, 10], axis: [1, 0, 0], min: 0, max: 100 }
    const parsed = parseModel3dManifest(
      manifest([
        hinge,
        { ...hinge, parts: ['ghost'] },
        { ...hinge, axis: [0, 0, 0] },
        { ...hinge, min: 10 },
        { ...hinge, type: 'spring' },
      ]),
    )
    expect(parsed?.geometry.joints).toEqual([hinge])
  })
})
