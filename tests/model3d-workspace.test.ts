import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  compareModel3dManifests,
  describeModel3dSelection,
  isUncolouredGltfMaterial,
  measureModel3dLabel,
  model3dPartColor,
  type Model3dManifestLike,
} from '../apps/web/src/model3d-helpers.ts'

test('measure reports the straight distance and each axis in mm', () => {
  assert.equal(measureModel3dLabel({ x: 0, y: 0, z: 0 }, { x: 3, y: -4, z: 0 }), '5.0 mm (X 3.0 · Y 4.0 · Z 0.0)')
  assert.equal(measureModel3dLabel({ x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1 }), '0.0 mm (X 0.0 · Y 0.0 · Z 0.0)')
})

test('parts without a colour of their own get different colours', () => {
  const plain = { name: '', color: { getHex: () => 0xffffff }, metalness: 1, roughness: 1 }
  assert.equal(isUncolouredGltfMaterial(plain), true)
  assert.equal(isUncolouredGltfMaterial({ ...plain, color: { getHex: () => 0xff0000 } }), false)
  assert.equal(isUncolouredGltfMaterial({ ...plain, name: 'white paint' }), false)
  assert.equal(isUncolouredGltfMaterial({ ...plain, map: {} }), false)
  assert.equal(isUncolouredGltfMaterial({ ...plain, vertexColors: true }), false)
  const first = new Set([0, 1, 2, 3, 4, 5].map(model3dPartColor))
  assert.equal(first.size, 6)
  assert.equal(model3dPartColor(8), model3dPartColor(0))
})

function manifest(
  x: number,
  parts: Array<[string, number]>,
  width = 10,
): Model3dManifestLike {
  return {
    schema: 'morehelm.model3d.v1',
    title: 'Box',
    source: {
      engine: 'build123d',
      parameters: [{ name: 'w', label: 'Width', value: width, min: 1, max: 99, step: 1, unit: 'mm' }],
    },
    geometry: {
      glbBlobId: 'g',
      boundsMm: { x, y: 5, z: 2 },
      parts: parts.map(([name, size]) => ({ id: name, name, boundsMm: { x: size, y: 1, z: 1 } })),
    },
  }
}

test('comparing two versions lists only what changed', () => {
  assert.deepEqual(compareModel3dManifests(manifest(10, [['a', 1]]), manifest(10, [['a', 1]])), [])
  assert.deepEqual(
    compareModel3dManifests(manifest(10, [['lid', 3], ['old', 1]]), manifest(12, [['lid', 4], ['new', 1]], 12)),
    [
      'Size: 10 × 5 × 2 mm → 12 × 5 × 2 mm',
      'Width: 10 mm → 12 mm',
      'lid: 3 × 1 × 1 mm → 4 × 1 × 1 mm',
      'new: added',
      'old: removed',
    ],
  )
})

test('a selected part is described so "make this thicker" names it', () => {
  const line = describeModel3dSelection({
    artifactId: 'abc',
    title: 'Box',
    version: 2,
    part: 'Lid',
    size: '60 × 40 × 3 mm',
  })
  assert.equal(line, 'About the part "Lid" (60 × 40 × 3 mm) of the 3D model "Box" (artifactId abc, version 2):')
})
