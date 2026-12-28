/** Where parts sit while the person edits or plays a model. Millimetres, in the model's own axes. */
import * as THREE from 'three'
import type { Model3dEdit, Model3dJoint } from '@morehelm/shared'

export interface PoseMesh {
  geometry: THREE.BufferGeometry
  /** Where the mesh sits in the saved model. */
  world: THREE.Matrix4
}

export function poseBox(meshes: ReadonlyArray<PoseMesh>, matrix: THREE.Matrix4): THREE.Box3 {
  const box = new THREE.Box3()
  const point = new THREE.Vector3()
  const full = new THREE.Matrix4()
  for (const { geometry, world } of meshes) {
    const position = geometry.getAttribute('position')
    full.multiplyMatrices(matrix, world)
    for (let i = 0; i < position.count; i += 1) box.expandByPoint(point.fromBufferAttribute(position, i).applyMatrix4(full))
  }
  return box
}

/** `inner` applied about the point `at` instead of about the origin. */
function about(at: THREE.Vector3, inner: THREE.Matrix4): THREE.Matrix4 {
  return new THREE.Matrix4()
    .makeTranslation(at.x, at.y, at.z)
    .multiply(inner)
    .multiply(new THREE.Matrix4().makeTranslation(-at.x, -at.y, -at.z))
}

export function jointMatrix(joint: Model3dJoint, value: number): THREE.Matrix4 {
  const axis = new THREE.Vector3(...joint.axis).normalize()
  if (joint.type === 'slide') return new THREE.Matrix4().makeTranslation(axis.multiplyScalar(value))
  return about(new THREE.Vector3(...joint.origin), new THREE.Matrix4().makeRotationAxis(axis, THREE.MathUtils.degToRad(value)))
}

/** The same steps as the script that saving writes (apps/server/src/cad-edits.ts). Holes are only drawn. */
export function editPose(edits: ReadonlyArray<Model3dEdit>, parts: ReadonlyMap<string, ReadonlyArray<PoseMesh>>) {
  const meshes = new Map(parts)
  const added = new Map<string, PoseMesh[]>()
  const matrices = new Map<string, THREE.Matrix4>()
  for (const edit of edits) {
    if (edit.op === 'add') {
      const [x, y, z] = edit.size
      const geometry =
        edit.shape === 'box' ? new THREE.BoxGeometry(x, y, z) : new THREE.CylinderGeometry(x / 2, x / 2, z, 48).rotateX(Math.PI / 2)
      const made = [{ geometry, world: new THREE.Matrix4().makeTranslation(...edit.at) }]
      meshes.set(edit.name, made)
      added.set(edit.name, made)
      continue
    }
    const found = meshes.get(edit.part)
    if (!found || edit.op === 'hole') continue
    const before = matrices.get(edit.part) ?? new THREE.Matrix4()
    const box = poseBox(found, before)
    const centre = box.getCenter(new THREE.Vector3())
    let step: THREE.Matrix4
    if (edit.op === 'move') {
      step = new THREE.Matrix4().makeTranslation(...edit.by)
    } else if (edit.op === 'rotate') {
      // 'ZYX' turns about X first, then Y, then Z.
      const [x, y, z] = edit.deg.map(THREE.MathUtils.degToRad) as [number, number, number]
      step = about(centre, new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(x, y, z, 'ZYX')))
    } else {
      const size = box.getSize(new THREE.Vector3())
      const factor = edit.size.map((target, i) => (size.getComponent(i) > 1e-6 ? target / size.getComponent(i) : 1))
      step = about(centre, new THREE.Matrix4().makeScale(factor[0]!, factor[1]!, factor[2]!))
    }
    matrices.set(edit.part, step.multiply(before))
  }
  return { matrices, added }
}
