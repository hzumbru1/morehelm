import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as THREE from '../node_modules/three/build/three.module.js'
import { editPose, jointMatrix, poseBox } from '../apps/web/src/model3d-pose.ts'

const near = (v: { x: number; y: number; z: number }, want: number[]) =>
  [v.x, v.y, v.z].forEach((n, i) => assert.ok(Math.abs(n - want[i]!) < 1e-3, `${[v.x, v.y, v.z]} is not ${want}`))

const box = () => new Map([['lid', [{ geometry: new THREE.BoxGeometry(10, 20, 4), world: new THREE.Matrix4().makeTranslation(5, 0, 0) }]]])

test('move, turn about the middle and resize follow each other like the saved script', () => {
  const parts = box()
  const pose = editPose(
    [
      { op: 'move', part: 'lid', by: [0, 0, 10] },
      { op: 'rotate', part: 'lid', deg: [0, 0, 90] },
      { op: 'resize', part: 'lid', size: [40, 10, 4] },
    ],
    parts,
  )
  const result = poseBox(parts.get('lid')!, pose.matrices.get('lid')!)
  near(result.getSize(new THREE.Vector3()), [40, 10, 4])
  near(result.getCenter(new THREE.Vector3()), [5, 0, 10])
})

test('an added shape can be moved before it is saved', () => {
  const parts = box()
  const pose = editPose(
    [
      { op: 'add', shape: 'cylinder', name: 'cylinder_1', size: [6, 6, 30], at: [1, 2, 3] },
      { op: 'move', part: 'cylinder_1', by: [1, 0, 0] },
    ],
    parts,
  )
  const result = poseBox(pose.added.get('cylinder_1')!, pose.matrices.get('cylinder_1')!)
  near(result.getSize(new THREE.Vector3()), [6, 6, 30])
  near(result.getCenter(new THREE.Vector3()), [2, 2, 3])
})

test('a hinge turns about its own line and a slide moves along its axis', () => {
  const hinge = { name: 'h', type: 'hinge' as const, parts: ['lid'], origin: [0, 10, 0] as [number, number, number], axis: [2, 0, 0] as [number, number, number], min: 0, max: 90 }
  near(new THREE.Vector3(0, 0, 0).applyMatrix4(jointMatrix(hinge, 90)), [0, 10, -10])
  near(new THREE.Vector3(1, 1, 1).applyMatrix4(jointMatrix({ ...hinge, type: 'slide', axis: [0, 5, 0] }, 7)), [1, 8, 1])
})

test('the hinge the agent is shown as an example opens its lid upwards', () => {
  const guidance = readFileSync(new URL('../apps/server/src/cad-mcp.ts', import.meta.url), 'utf8')
  const [, axis] = guidance.match(/"origin": \(0, D\/2, H\), "axis": \(([^)]*)\)/)!
  const hinge = { name: 'Lid', type: 'hinge' as const, parts: ['lid'], origin: [0, 20, 10] as [number, number, number], axis: axis!.split(',').map(Number) as [number, number, number], min: 0, max: 110 }
  // The front edge of a lid that is centred on the origin, as build123d boxes are.
  const front = new THREE.Vector3(0, -20, 10).applyMatrix4(jointMatrix(hinge, 90))
  near(front, [0, 20, 50])
})
