import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  checkModel3dPrint,
  layoutModel3dSheets,
  model3dBuildOrder,
  model3dCutList,
  readGlbMeshes,
  weldModel3dMesh,
  type Model3dCutRow,
} from '../packages/shared/src/model3d-make.ts'

type V = [number, number, number]

/** A box as 12 outward triangles; `turn` rotates it about Z (degrees) and `inside` turns it inside out. */
function boxPoints(min: V, max: V, turn = 0, inside = false): number[] {
  const c = (i: number): V => [i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]]
  const faces = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]]
  const out: number[] = []
  const rad = (turn * Math.PI) / 180
  for (const [a, b, d, e] of faces) {
    for (const tri of [[a!, b!, d!], [a!, d!, e!]]) {
      for (const i of inside ? [...tri].reverse() : tri) {
        const [x, y, z] = c(i)
        out.push(x * Math.cos(rad) - y * Math.sin(rad), x * Math.sin(rad) + y * Math.cos(rad), z)
      }
    }
  }
  return out
}
const meshOf = (name: string, ...boxes: number[][]) => {
  const points = boxes.flat()
  return weldModel3dMesh(name, points, [...Array(points.length / 3).keys()])
}
const box = (name: string, min: V, max: V, turn = 0) => meshOf(name, boxPoints(min, max, turn))
const options = { up: 'z' as const, printerMm: [200, 100, 150] as V, minWallMm: 0.8 }

test('a plain block on the bed has nothing to report, and fit allows a quarter turn', () => {
  const report = checkModel3dPrint([box('a', [0, 0, 0], [90, 180, 20])], options)
  assert.deepEqual(report.sizeMm, [90, 180, 20])
  assert.equal(report.fit, 'turned')
  assert.equal(report.bedContactMm2, 90 * 180)
  assert.deepEqual([report.floating, report.overhangs, report.thin, report.openParts], [[], [], [], []])
  assert.equal(checkModel3dPrint([box('a', [0, 0, 0], [201, 20, 20])], options).fit, 'no')
  assert.equal(checkModel3dPrint([box('a', [0, 0, 0], [20, 20, 151])], options).fit, 'no')
})

test('a thin wall is found with its thickness; one exactly at the limit is not', () => {
  const report = checkModel3dPrint([box('wall', [0, 0, 0], [30, 0.5, 20])], options)
  assert.deepEqual(report.thin, [{ part: 'wall', thinnestMm: 0.5 }])
  assert.ok(report.marks.thin.length > 0)
  assert.deepEqual(checkModel3dPrint([box('wall', [0, 0, 0], [30, 0.8, 20])], options).thin, [])
  // A hollow box: the outside shell and the inside one, 0.6 mm apart.
  const hollow = meshOf('cup', boxPoints([0, 0, 0], [20, 20, 20]), boxPoints([0.6, 0.6, 0.6], [19.4, 19.4, 19.4], 0, true))
  const inside = checkModel3dPrint([hollow], options)
  assert.deepEqual(inside.thin, [{ part: 'cup', thinnestMm: 0.6 }])
  // The closed void is not a piece floating in the air.
  assert.deepEqual(inside.floating, [])
  // Its ceiling (18.8 x 18.8) hangs.
  assert.deepEqual(inside.overhangs, [{ part: 'cup', areaMm2: Math.round(18.8 * 18.8) }])
})

test('a part in the air is reported with its height, and its underside as overhang', () => {
  const report = checkModel3dPrint([box('base', [0, 0, 0], [40, 40, 5]), box('lid', [0, 0, 12], [10, 30, 15])], options)
  assert.deepEqual(report.floating, [{ part: 'lid', aboveMm: 12 }])
  assert.deepEqual(report.overhangs, [{ part: 'lid', areaMm2: 300 }])
  assert.equal(report.marks.overhang.length, 2 * 9)
})

test('a slope steeper than 45 degrees from upright needs support, 45 degrees does not', () => {
  // A wedge standing on a narrow foot, leaning out by `lean` mm over 10 mm of height.
  const wedge = (lean: number) => {
    const p = [[0, 0, 0], [5, 0, 0], [5 + lean, 0, 10], [0, 0, 10], [0, 10, 0], [5, 10, 0], [5 + lean, 10, 10], [0, 10, 10]]
    const faces = [[0, 1, 2, 3], [4, 7, 6, 5], [0, 4, 5, 1], [3, 2, 6, 7], [0, 3, 7, 4], [1, 5, 6, 2]]
    return weldModel3dMesh('w', p.flat(), faces.flatMap(([a, b, c, d]) => [a!, b!, c!, a!, c!, d!]))
  }
  assert.deepEqual(checkModel3dPrint([wedge(10)], options).overhangs, [])
  assert.deepEqual(checkModel3dPrint([wedge(20)], options).overhangs, [{ part: 'w', areaMm2: Math.round(10 * Math.hypot(20, 10)) }])
})

test('a surface with a hole is called out', () => {
  const points = boxPoints([0, 0, 0], [10, 10, 10]).slice(9)
  const open = weldModel3dMesh('o', points, [...Array(points.length / 3).keys()])
  assert.deepEqual(checkModel3dPrint([open], options).openParts, ['o'])
})

test('a y-up model is checked with y as height', () => {
  const report = checkModel3dPrint([box('a', [0, 0, 0], [10, 30, 20])], { ...options, up: 'y' })
  assert.deepEqual(report.sizeMm, [10, 20, 30])
})

test('cut list: sizes survive turning, equal pieces are counted, cuts are flagged', () => {
  const rows = model3dCutList([
    box('side_a', [0, 0, 0], [600, 300, 18]),
    box('side_b', [0, 0, 0], [18, 600, 300], 30),
    box('rail', [0, 0, 0], [500, 40, 30], 45),
    // Two legs in one part, and an L made of one solid's worth of notched box.
    meshOf('legs', boxPoints([0, 0, 0], [40, 40, 400]), boxPoints([100, 0, 0], [140, 40, 400])),
  ])
  const plain = rows.map((r) => [r.qty, r.lengthMm, r.widthMm, r.thicknessMm, r.sheet, r.rectangle])
  assert.deepEqual(plain, [
    [2, 400, 40, 40, false, true],
    [1, 500, 40, 30, false, true],
    [2, 600, 300, 18, true, true],
  ])
  const notched = meshOf('n', boxPoints([0, 0, 0], [100, 50, 10]), boxPoints([10, 10, 2], [90, 40, 8], 0, true))
  assert.equal(model3dCutList([notched])[0]!.rectangle, false)
})

test('sheet layout leaves a blade width between pieces', () => {
  const rows: Model3dCutRow[] = [
    { qty: 4, lengthMm: 498.5, widthMm: 248.5, thicknessMm: 18, parts: ['a', 'b', 'c', 'd'], sheet: true, rectangle: true },
  ]
  const sheet = { lengthMm: 1000, widthMm: 500, turn: false }
  // 498.5 + 3 + 498.5 = 1000 exactly; one millimetre more blade and neither pair fits, across or down.
  assert.equal(layoutModel3dSheets(rows, { ...sheet, kerfMm: 3 })[0]!.sheets.length, 1)
  const wider = layoutModel3dSheets(rows, { ...sheet, kerfMm: 4 })[0]!
  assert.equal(wider.sheets.length, 4)
  for (const placed of wider.sheets) {
    for (const [i, a] of placed.entries()) {
      for (const b of placed.slice(i + 1)) {
        const gap = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w), b.y - (a.y + a.h), a.y - (b.y + b.h))
        assert.ok(gap >= 4 - 1e-6, `${a.part} and ${b.part} are ${gap} apart`)
      }
      assert.ok(a.x + a.w <= 1000 && a.y + a.h <= 500)
    }
  }
})

test('sheet layout turns a piece only when allowed, and names what does not fit', () => {
  const rows: Model3dCutRow[] = [
    { qty: 1, lengthMm: 900, widthMm: 400, thicknessMm: 12, parts: ['long'], sheet: true, rectangle: true },
  ]
  const narrow = { lengthMm: 500, widthMm: 1000, kerfMm: 3 }
  assert.deepEqual(layoutModel3dSheets(rows, { ...narrow, turn: false })[0]!.tooBig, ['long'])
  assert.deepEqual(layoutModel3dSheets(rows, { ...narrow, turn: true })[0]!.sheets, [[{ part: 'long', x: 0, y: 0, w: 400, h: 900 }]])
})

test('suggested build order goes from the bottom up', () => {
  const steps = model3dBuildOrder(
    [box('top', [0, 0, 50], [10, 10, 55]), box('leg_1', [0, 0, 0], [2, 2, 50]), box('leg_2', [8, 0, 0], [10, 2, 50])],
    'z',
  )
  assert.deepEqual(steps.map((s) => s.parts), [['leg_1', 'leg_2'], ['top']])
})

test('a GLB is read with its node names and transforms', () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const json = Buffer.from(
    JSON.stringify({
      scenes: [{ nodes: [0] }],
      nodes: [{ name: 'world', children: [1], scale: [1000, 1000, 1000] }, { name: 'lid', mesh: 0, translation: [0, 0, 2] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      bufferViews: [{}],
    }).padEnd(600, ' '),
  )
  const head = Buffer.alloc(20)
  head.write('glTF')
  head.writeUInt32LE(json.length, 12)
  const glb = Buffer.concat([head, json, Buffer.alloc(8), Buffer.from(positions.buffer)])
  const [mesh] = readGlbMeshes(glb)
  assert.equal(mesh!.name, 'lid')
  assert.deepEqual(mesh!.positions, [0, 0, 2000, 1000, 0, 2000, 0, 1000, 2000])
})

test('two pieces share a sheet with exactly one blade width between them', () => {
  const rows: Model3dCutRow[] = [
    { qty: 2, lengthMm: 498, widthMm: 200, thicknessMm: 18, parts: ['a', 'b'], sheet: true, rectangle: true },
  ]
  const { sheets } = layoutModel3dSheets(rows, { lengthMm: 1000, widthMm: 500, kerfMm: 4, turn: false })[0]!
  assert.equal(sheets.length, 1)
  const [a, b] = sheets[0]!
  assert.ok(Math.max(b!.x - (a!.x + a!.w), b!.y - (a!.y + a!.h)) >= 4)
})

test('a shell wound the wrong way beside another solid is still a piece: listed, and its thin wall found', () => {
  const mesh = meshOf('two', boxPoints([0, 0, 0], [100, 100, 20]), boxPoints([200, 0, 0], [230, 0.5, 20], 0, true))
  assert.equal(model3dCutList([mesh]).length, 2)
  assert.deepEqual(checkModel3dPrint([mesh], options).thin, [{ part: 'two', thinnestMm: 0.5 }])
})

test('a closed void makes its piece a blank even when the mesh holds other pieces', () => {
  const mesh = meshOf(
    'two',
    boxPoints([0, 0, 0], [100, 100, 100]),
    boxPoints([10, 10, 10], [90, 90, 90], 0, true),
    boxPoints([200, 0, 0], [240, 40, 400]),
  )
  assert.deepEqual(model3dCutList([mesh]).map((r) => [r.lengthMm, r.rectangle]), [[100, false], [400, true]])
})

test('a small hole in a big panel is not called a plain rectangle', () => {
  // A 600 x 300 x 18 panel with 2 x 2 x 16 mm missing from it.
  const panel = meshOf('p', boxPoints([0, 0, 0], [600, 300, 18]), boxPoints([10, 10, 1], [12, 12, 17], 0, true))
  assert.equal(model3dCutList([panel])[0]!.rectangle, false)
  assert.equal(model3dCutList([box('q', [2000, 2000, 2000], [2600, 2300, 2003], 37)])[0]!.rectangle, true)
})

test('boards that touch along an edge in one mesh stay separate boards, with no false holes', () => {
  // A shelf as an uploaded STL gives it: one mesh, the sides standing on the base, corners shared.
  const shelf = meshOf(
    's',
    boxPoints([0, 0, 0], [600, 300, 18]),
    boxPoints([0, 0, 18], [18, 300, 418]),
    boxPoints([582, 0, 18], [600, 300, 418]),
  )
  assert.deepEqual(model3dCutList([shelf]).map((r) => [r.qty, r.lengthMm, r.widthMm, r.thicknessMm, r.rectangle]), [
    [1, 600, 300, 18, true],
    [2, 400, 300, 18, true],
  ])
  const report = checkModel3dPrint([shelf], options)
  assert.deepEqual(report.openParts, [])
  // One line per part, not one per loose piece.
  assert.deepEqual(report.floating, [{ part: 's', aboveMm: 18 }])
})
