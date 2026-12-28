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
