/**
 * Making a model: 3D printing checks, a woodworking cut list, a sheet layout and a build order.
 *
 * Everything is worked out from the triangles of the stored GLB (millimetres, one node per part),
 * so the screen and the agent get the same numbers, old models included. No imports on purpose:
 * `node --test` loads this file on its own.
 */

type V = [number, number, number]

export interface Model3dMesh {
  /** The part id (GLB node name). */
  name: string
  /** xyz, welded: each position appears once. */
  positions: number[]
  /** Three vertex numbers per triangle, wound so the normal points out. */
  triangles: number[]
}

export const MAX_MODEL3D_CHECK_TRIANGLES = 150_000
const BED_TOLERANCE_MM = 0.1
const OVERHANG_DEG = 45

const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const vertex = (mesh: Model3dMesh, i: number): V => [
  mesh.positions[i * 3]!,
  mesh.positions[i * 3 + 1]!,
  mesh.positions[i * 3 + 2]!,
]
const round1 = (v: number) => Math.round(v * 10) / 10

/* ------------------------------------------------------------------ reading */

/** Weld positions, drop empty triangles and make the normals point out. */
export function weldModel3dMesh(name: string, points: ArrayLike<number>, indices: ArrayLike<number>): Model3dMesh {
  const positions: number[] = []
  const seen = new Map<string, number>()
  const map: number[] = []
  for (let i = 0; i < points.length / 3; i += 1) {
    const p = [points[i * 3]!, points[i * 3 + 1]!, points[i * 3 + 2]!]
    const key = p.map((v) => Math.round(v * 1000)).join(',')
    let at = seen.get(key)
    if (at === undefined) {
      at = positions.length / 3
      positions.push(...p)
      seen.set(key, at)
    }
    map.push(at)
  }
  const triangles: number[] = []
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const [a, b, c] = [map[indices[i]!]!, map[indices[i + 1]!]!, map[indices[i + 2]!]!]
    if (a !== b && b !== c && c !== a) triangles.push(a, b, c)
  }
  const mesh = { name, positions, triangles }
  if (volumeOf(mesh, triangles.keys()) < 0) flip(mesh, triangles.keys())
  // A closed shell that is inside out and not inside another is a solid wound the wrong way, not a void.
  const all = shells(mesh)
  if (all.length > 1) {
    for (const shell of all) {
      if (shell.volume < 0 && !containerOf(shell, all) && !isOpen(mesh, shell.triangles)) flip(mesh, shell.triangles)
    }
  }
  return mesh
}

/** Reverse the triangles whose first index positions are listed (or all, three at a time). */
function flip(mesh: Model3dMesh, starts: Iterable<number>): void {
  const t = mesh.triangles
  for (const i of starts) if (i % 3 === 0) [t[i + 1], t[i + 2]] = [t[i + 2]!, t[i + 1]!]
}

/** Signed volume of the triangles whose first index positions are listed (or all, three at a time). */
function volumeOf(mesh: Model3dMesh, starts: Iterable<number>): number {
  let six = 0
  for (const i of starts) {
    if (i % 3 !== 0) continue
    const [a, b, c] = [0, 1, 2].map((k) => vertex(mesh, mesh.triangles[i + k]!)) as [V, V, V]
    six += dot(a, cross(b, c))
  }
  return six / 6
}

interface GltfJson {
  scene?: number
  scenes?: { nodes?: number[] }[]
  nodes?: {
    name?: string
    mesh?: number
    children?: number[]
    matrix?: number[]
    translation?: number[]
    rotation?: number[]
    scale?: number[]
  }[]
  meshes?: { name?: string; primitives: { attributes: Record<string, number>; indices?: number; mode?: number }[] }[]
  accessors?: { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string }[]
  bufferViews?: { byteOffset?: number; byteStride?: number }[]
}

/** Column-major 4x4 product. */
function mul(a: number[], b: number[]): number[] {
  const out = new Array<number>(16).fill(0)
  for (let c = 0; c < 4; c += 1)
    for (let r = 0; r < 4; r += 1)
      for (let k = 0; k < 4; k += 1) out[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!
  return out
}

function localMatrix(node: NonNullable<GltfJson['nodes']>[number]): number[] {
  if (node.matrix) return node.matrix
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1]
  const [sx, sy, sz] = node.scale ?? [1, 1, 1]
  const [tx, ty, tz] = node.translation ?? [0, 0, 0]
  return [
    (1 - 2 * (y! * y! + z! * z!)) * sx!, 2 * (x! * y! + z! * w!) * sx!, 2 * (x! * z! - y! * w!) * sx!, 0,
    2 * (x! * y! - z! * w!) * sy!, (1 - 2 * (x! * x! + z! * z!)) * sy!, 2 * (y! * z! + x! * w!) * sy!, 0,
    2 * (x! * z! + y! * w!) * sz!, 2 * (y! * z! - x! * w!) * sz!, (1 - 2 * (x! * x! + y! * y!)) * sz!, 0,
    tx!, ty!, tz!, 1,
  ]
}

/** The triangle meshes of a binary glTF, one per node, in world coordinates. */
export function readGlbMeshes(data: Uint8Array): Model3dMesh[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (data.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) throw new Error('Not a GLB file')
  const jsonLength = view.getUint32(12, true)
  const json = JSON.parse(new TextDecoder().decode(data.subarray(20, 20 + jsonLength))) as GltfJson
  const binStart = 20 + jsonLength + 8
  const widths: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }

  function read(index: number): number[] {
    const acc = json.accessors![index]!
    const bv = json.bufferViews![acc.bufferView!]!
    const size = widths[acc.componentType]!
    const count = acc.type === 'VEC3' ? 3 : 1
    const stride = bv.byteStride || size * count
    const start = binStart + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    const out: number[] = []
    for (let i = 0; i < acc.count; i += 1) {
      for (let k = 0; k < count; k += 1) {
        const at = start + i * stride + k * size
        out.push(
          acc.componentType === 5126 ? view.getFloat32(at, true)
          : acc.componentType === 5125 ? view.getUint32(at, true)
          : acc.componentType === 5123 ? view.getUint16(at, true)
          : view.getUint8(at),
        )
      }
    }
    return out
  }

  const meshes: Model3dMesh[] = []
  function walk(index: number, parent: number[], depth: number, inherited: string): void {
    const node = json.nodes![index]!
    if (depth > 32) return
    const m = mul(parent, localMatrix(node))
    const name = node.name && node.name !== 'world' ? node.name : inherited
    if (node.mesh !== undefined) {
      const points: number[] = []
      const indices: number[] = []
      for (const primitive of json.meshes![node.mesh]!.primitives) {
        if ((primitive.mode ?? 4) !== 4 || primitive.attributes.POSITION === undefined) continue
        const raw = read(primitive.attributes.POSITION)
        const base = points.length / 3
        for (let i = 0; i < raw.length; i += 3) {
          for (let r = 0; r < 3; r += 1) {
            points.push(m[r]! * raw[i]! + m[4 + r]! * raw[i + 1]! + m[8 + r]! * raw[i + 2]! + m[12 + r]!)
          }
        }
        const order = primitive.indices !== undefined ? read(primitive.indices) : [...Array(raw.length / 3).keys()]
        for (const i of order) indices.push(base + i)
      }
      const mesh = weldModel3dMesh(name || json.meshes![node.mesh]!.name || `part_${meshes.length + 1}`, points, indices)
      if (mesh.triangles.length > 0) meshes.push(mesh)
    }
    for (const child of node.children ?? []) walk(child, m, depth + 1, name)
  }
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  const roots = json.scenes?.[json.scene ?? 0]?.nodes ?? []
  for (const root of roots) walk(root, identity, 0, '')
  return meshes
}

/* ------------------------------------------------------------------- pieces */

interface Piece {
  mesh: Model3dMesh
  /** First index of each triangle. */
  triangles: number[]
  volume: number
}

/** The triangles that use each edge. */
function edgeUsers(mesh: Model3dMesh): number[][] {
  const users = new Map<string, number[]>()
  const t = mesh.triangles
  for (let i = 0; i < t.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      const [a, b] = [t[i + k]!, t[i + ((k + 1) % 3)]!]
      const key = a < b ? `${a},${b}` : `${b},${a}`
      const list = users.get(key)
      if (list) list.push(i)
      else users.set(key, [i])
    }
  }
  return [...users.values()]
}

/**
 * The separate surfaces of a mesh: triangles joined across edges that exactly two of them share.
 * Bodies that only touch, at a corner or along an edge, stay apart.
 */
function shells(mesh: Model3dMesh): (Piece & { min: V; max: V })[] {
  const t = mesh.triangles
  const parent = [...Array(t.length / 3).keys()]
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!
    return i
  }
  for (const users of edgeUsers(mesh)) {
    if (users.length === 2) parent[find(users[0]! / 3)] = find(users[1]! / 3)
  }
  const groups = new Map<number, number[]>()
  for (let i = 0; i < t.length; i += 3) {
    const root = find(i / 3)
    const list = groups.get(root)
    if (list) list.push(i)
    else groups.set(root, [i])
  }
  return [...groups.values()].map((triangles) => {
    const min: V = [Infinity, Infinity, Infinity]
    const max: V = [-Infinity, -Infinity, -Infinity]
    for (const i of triangles) {
      for (let k = 0; k < 3; k += 1) {
        vertex(mesh, t[i + k]!).forEach((v, axis) => {
          if (v < min[axis]!) min[axis] = v
          if (v > max[axis]!) max[axis] = v
        })
      }
    }
    return { mesh, triangles, volume: volumeOf(mesh, triangles), min, max }
  })
}

type Shell = ReturnType<typeof shells>[number]

/** The smallest solid shell whose box holds this one. */
function containerOf(inner: Shell, all: Shell[]): Shell | undefined {
  return all
    .filter((o) => o.volume > 0 && o.min.every((v, k) => v < inner.min[k]! && o.max[k]! > inner.max[k]!))
    .sort((a, b) => a.volume - b.volume)[0]
}

/** The separate solids of a mesh. Inner shells (closed voids) are not pieces of their own. */
function solidPieces(mesh: Model3dMesh): Piece[] {
  const all = shells(mesh)
  const solids = all.filter((p) => p.volume > 0)
  if (solids.length === 0) return all
  // A piece's real volume is its outside less its voids.
  const voids = all.filter((p) => p.volume < 0).map((p) => [containerOf(p, all), p.volume] as const)
  for (const [container, volume] of voids) if (container) container.volume += volume
  return solids
}

/** A surface with a hole or a fold: some edge of it is not shared by exactly two of its triangles. */
function isOpen(mesh: Model3dMesh, starts: number[]): boolean {
  return edgeUsers({ ...mesh, triangles: starts.flatMap((i) => mesh.triangles.slice(i, i + 3)) }).some((u) => u.length !== 2)
}

/* ---------------------------------------------------------------- ray casts */

interface Tri {
  a: V
  ab: V
  ac: V
  n: V
  area: number
}

interface Node {
  min: V
  max: V
  tris?: number[]
  left?: Node
  right?: Node
}

function triangleList(mesh: Model3dMesh): Tri[] {
  const out: Tri[] = []
  const t = mesh.triangles
  for (let i = 0; i < t.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => vertex(mesh, t[i + k]!)) as [V, V, V]
    const ab = sub(b, a)
    const ac = sub(c, a)
    const n = cross(ab, ac)
    const length = Math.hypot(...n)
    out.push({ a, ab, ac, n: length ? [n[0] / length, n[1] / length, n[2] / length] : [0, 0, 0], area: length / 2 })
  }
  return out
}

function buildTree(tris: Tri[], ids: number[]): Node {
  const min: V = [Infinity, Infinity, Infinity]
  const max: V = [-Infinity, -Infinity, -Infinity]
  for (const id of ids) {
    const { a, ab, ac } = tris[id]!
    for (let k = 0; k < 3; k += 1) {
      for (const v of [a[k]!, a[k]! + ab[k]!, a[k]! + ac[k]!]) {
        if (v < min[k]!) min[k] = v
        if (v > max[k]!) max[k] = v
      }
    }
  }
  if (ids.length <= 8) return { min, max, tris: ids }
  const spread = sub(max, min)
  const axis = spread.indexOf(Math.max(...spread))
  const centre = (id: number) => 3 * tris[id]!.a[axis]! + tris[id]!.ab[axis]! + tris[id]!.ac[axis]!
  ids.sort((i, j) => centre(i) - centre(j))
  const half = ids.length >> 1
  return { min, max, left: buildTree(tris, ids.slice(0, half)), right: buildTree(tris, ids.slice(half)) }
}

/** The first triangle hit within `reach` along the ray, not counting `skip`. */
function firstHit(tris: Tri[], root: Node, from: V, dir: V, reach: number, skip: number): { t: number; id: number } | null {
  let best: { t: number; id: number } | null = null
  const stack = [root]
  while (stack.length) {
    const node = stack.pop()!
    const limit: number = best ? best.t : reach
    let near = 0
    let far = limit
    for (let k = 0; k < 3 && near <= far; k += 1) {
      const lo = (node.min[k]! - 1e-6 - from[k]!) / dir[k]!
      const hi = (node.max[k]! + 1e-6 - from[k]!) / dir[k]!
      if (dir[k] === 0) {
        if (from[k]! < node.min[k]! - 1e-6 || from[k]! > node.max[k]! + 1e-6) far = -1
        continue
      }
      near = Math.max(near, Math.min(lo, hi))
      far = Math.min(far, Math.max(lo, hi))
    }
    if (near > far) continue
    if (!node.tris) {
      stack.push(node.left!, node.right!)
      continue
    }
    for (const id of node.tris) {
      if (id === skip) continue
      const { a, ab, ac } = tris[id]!
      const p = cross(dir, ac)
      const det = dot(ab, p)
      if (Math.abs(det) < 1e-12) continue
      const s = sub(from, a)
      const u = dot(s, p) / det
      if (u < -1e-6 || u > 1 + 1e-6) continue
      const q = cross(s, ab)
      const v = dot(dir, q) / det
      if (v < -1e-6 || u + v > 1 + 1e-6) continue
      const t = dot(ac, q) / det
      if (t > 1e-6 && t < (best ? best.t : reach)) best = { t, id }
    }
  }
  return best
}

/** Points spread over a triangle, no further apart than about `spacing`. */
function samplePoints(a: V, b: V, c: V, spacing: number, out: V[], depth = 0): void {
  const edges = [Math.hypot(...sub(a, b)), Math.hypot(...sub(b, c)), Math.hypot(...sub(c, a))]
  const longest = Math.max(...edges)
  if (longest <= spacing || depth > 24) {
    out.push([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3])
    return
  }
  const mid = (p: V, q: V): V => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2]
  if (longest === edges[0]) {
    const m = mid(a, b)
    samplePoints(a, m, c, spacing, out, depth + 1)
    samplePoints(m, b, c, spacing, out, depth + 1)
  } else if (longest === edges[1]) {
    const m = mid(b, c)
    samplePoints(a, b, m, spacing, out, depth + 1)
    samplePoints(a, m, c, spacing, out, depth + 1)
  } else {
    const m = mid(c, a)
    samplePoints(a, b, m, spacing, out, depth + 1)
    samplePoints(m, b, c, spacing, out, depth + 1)
  }
}

/* ----------------------------------------------------------------- printing */

export interface Model3dPrintOptions {
  /** Which GLB axis points up. */
  up: 'y' | 'z'
  /** Width, depth and height of the printer. Left out: fit is not checked. */
  printerMm?: V
  minWallMm: number
}

export interface Model3dPrintReport {
  sizeMm: V
  fit: 'yes' | 'turned' | 'no' | null
  partsTooBig: string[]
  bedContactMm2: number
  floating: { part: string; aboveMm: number }[]
  overhangs: { part: string; areaMm2: number }[]
  thin: { part: string; thinnestMm: number }[]
  minWallMm: number
  sampleSpacingMm: number
  openParts: string[]
  /** Where each finding is, in GLB coordinates: triangle corners, and points for thin walls. */
  marks: { overhang: number[]; floating: number[]; thin: number[] }
}

/** Y-up models are turned so that Z is up, and marks are turned back. */
const toZUp = (mesh: Model3dMesh): Model3dMesh => ({
  ...mesh,
  positions: mesh.positions.map((v, i) => (i % 3 === 0 ? v : i % 3 === 1 ? -mesh.positions[i + 1]! : mesh.positions[i - 1]!)),
})

export function checkModel3dPrint(input: Model3dMesh[], options: Model3dPrintOptions): Model3dPrintReport {
  const meshes = options.up === 'y' ? input.map(toZUp) : input
  const marks: Model3dPrintReport['marks'] = { overhang: [], floating: [], thin: [] }
  const mark = (into: number[], p: V) => {
    if (options.up === 'y') into.push(p[0], p[2], -p[1])
    else into.push(...p)
  }
  const boxOf = (list: Model3dMesh[]) => {
    const min: V = [Infinity, Infinity, Infinity]
    const max: V = [-Infinity, -Infinity, -Infinity]
    for (const mesh of list) {
      mesh.positions.forEach((v, i) => {
        if (v < min[i % 3]!) min[i % 3] = v
        if (v > max[i % 3]!) max[i % 3] = v
      })
    }
    return { min, max, size: (min[0] <= max[0] ? sub(max, min) : [0, 0, 0]) as V }
  }
  const whole = boxOf(meshes)
  const bed = whole.min[2]
  const printer = options.printerMm
  const fits = (size: V): 'yes' | 'turned' | 'no' => {
    const [w, d, h] = printer!
    const ok = (a: number, b: number) => a <= w + 0.001 && b <= d + 0.001
    if (size[2] > h + 0.001) return 'no'
    return ok(size[0], size[1]) ? 'yes' : ok(size[1], size[0]) ? 'turned' : 'no'
  }

  let surface = 0
  const lists = meshes.map((mesh) => triangleList(mesh))
  for (const list of lists) for (const tri of list) surface += tri.area
  // Never closer than the wall asked about needs, and coarser on big models to stay quick.
  const sampleSpacingMm = Math.max(0.5, Math.sqrt(surface / 20_000))

  const floating: Model3dPrintReport['floating'] = []
  const overhangs: Model3dPrintReport['overhangs'] = []
  const thin: Model3dPrintReport['thin'] = []
  const openParts: string[] = []
  const steepest = -Math.sin(((OVERHANG_DEG + 0.5) * Math.PI) / 180)
  let bedContactMm2 = 0

  meshes.forEach((mesh, m) => {
    const tris = lists[m]!
    if (shells(mesh).some((shell) => isOpen(mesh, shell.triangles))) openParts.push(mesh.name)
    for (const piece of solidPieces(mesh)) {
      let low = Infinity
      for (const i of piece.triangles) {
        for (let k = 0; k < 3; k += 1) low = Math.min(low, mesh.positions[mesh.triangles[i + k]! * 3 + 2]!)
      }
      if (low - bed <= BED_TOLERANCE_MM) continue
      const above = round1(low - bed)
      const known = floating.find((f) => f.part === mesh.name)
      if (known) known.aboveMm = Math.min(known.aboveMm, above)
      else floating.push({ part: mesh.name, aboveMm: above })
      for (const i of piece.triangles) {
        for (let k = 0; k < 3; k += 1) mark(marks.floating, vertex(mesh, mesh.triangles[i + k]!))
      }
    }

    let hanging = 0
    tris.forEach((tri, i) => {
      const corners = [0, 1, 2].map((k) => vertex(mesh, mesh.triangles[i * 3 + k]!))
      if (corners.every((c) => c[2] - bed <= BED_TOLERANCE_MM)) {
        if (tri.n[2] < -0.99) bedContactMm2 += tri.area
        return
      }
      if (tri.n[2] >= steepest) return
      hanging += tri.area
      for (const c of corners) mark(marks.overhang, c)
    })
    if (hanging >= 1) overhangs.push({ part: mesh.name, areaMm2: Math.round(hanging) })

    const tree = buildTree(tris, [...tris.keys()])
    let thinnest = Infinity
    tris.forEach((tri, i) => {
      if (tri.area <= 0) return
      const [a, b, c] = [0, 1, 2].map((k) => vertex(mesh, mesh.triangles[i * 3 + k]!)) as [V, V, V]
      const points: V[] = []
      samplePoints(a, b, c, sampleSpacingMm, points)
      const inward: V = [-tri.n[0], -tri.n[1], -tri.n[2]]
      for (const point of points) {
        const hit = firstHit(tris, tree, point, inward, options.minWallMm - 0.005, i)
        // A wall is two faces back to back (within 30 degrees); a nearby corner or chamfer is not.
        if (!hit || dot(tris[hit.id]!.n, tri.n) > -0.866) continue
        thinnest = Math.min(thinnest, hit.t)
        mark(marks.thin, point)
      }
    })
    if (thinnest < Infinity) thin.push({ part: mesh.name, thinnestMm: Math.round(thinnest * 100) / 100 })
  })

  return {
    sizeMm: whole.size.map(round1) as V,
    fit: printer && meshes.length > 0 ? fits(whole.size) : null,
    partsTooBig: printer ? meshes.filter((mesh) => fits(boxOf([mesh]).size) === 'no').map((mesh) => mesh.name) : [],
    bedContactMm2: Math.round(bedContactMm2),
    floating,
    overhangs,
    thin,
    minWallMm: options.minWallMm,
    sampleSpacingMm: round1(sampleSpacingMm),
    openParts,
    marks,
  }
}

/** The findings as plain sentences, the same on screen and for the agent. */
export function describeModel3dPrint(
  report: Model3dPrintReport,
  printerMm: V | undefined,
  label: (part: string) => string = (part) => part,
): string[] {
  const lines: string[] = []
  const size = report.sizeMm.join(' × ')
  if (printerMm && report.fit) {
    const printer = printerMm.join(' × ')
    lines.push(
      report.fit === 'yes' ? `Fits the ${printer} mm printer (model is ${size} mm).`
      : report.fit === 'turned' ? `Fits the ${printer} mm printer when turned 90° (model is ${size} mm).`
      : `Too big for the ${printer} mm printer as modelled (model is ${size} mm).`,
    )
    if (report.fit === 'no') {
      lines.push(
        report.partsTooBig.length
          ? `Too big even alone, as modelled: ${report.partsTooBig.map(label).join(', ')}.`
          : 'Each part fits on its own, so print them separately.',
      )
    }
  } else {
    lines.push(`Model is ${size} mm. Printer size not checked.`)
  }
  for (const f of report.floating) lines.push(`${label(f.part)} is not on the bed: it starts ${f.aboveMm} mm above it.`)
  if (report.floating.length === 0) {
    lines.push(
      report.bedContactMm2 > 0
        ? `All pieces reach the bed (${report.bedContactMm2} mm² of flat contact).`
        : 'All pieces reach the bed, but only along a point or line: it may not stick.',
    )
  }
  for (const o of report.overhangs) lines.push(`${label(o.part)}: ${o.areaMm2} mm² of overhang over 45° needs support.`)
  if (report.overhangs.length === 0) lines.push('No overhang over 45°.')
  for (const t of report.thin) lines.push(`${label(t.part)}: thin wall, ${t.thinnestMm} mm (limit ${report.minWallMm} mm).`)
  if (report.thin.length === 0) lines.push(`No wall thinner than ${report.minWallMm} mm found.`)
  if (report.openParts.length) {
    lines.push(`Surface has holes in ${report.openParts.map(label).join(', ')}: these results may be wrong.`)
  }
  return lines
}

export const MODEL3D_PRINT_LIMITS = [
  'Checked as modelled, with parts where they are. Turning a part can change the result.',
  'A face resting on another part still counts as overhang, and that part as off the bed.',
  'Short bridges are counted as overhang, though many printers manage them.',
  'Thin walls are found by sampling the surface, so a very small thin spot can be missed. Curves are flat facets (about 0.1 mm).',
  'Not checked: strength, gaps between moving parts, warping, or small holes closing up.',
]

/* -------------------------------------------------------------- woodworking */

/** The smallest box around a piece, at any angle, found from its face directions: [long, wide, thick]. */
function smallestBox(piece: Piece): V {
  const { mesh } = piece
  const used = new Set<number>()
  const directions = new Map<string, { n: V; area: number }>()
  for (const i of piece.triangles) {
    const ids = [0, 1, 2].map((k) => mesh.triangles[i + k]!)
    for (const id of ids) used.add(id)
    const [a, b, c] = ids.map((id) => vertex(mesh, id)) as [V, V, V]
    let n = cross(sub(b, a), sub(c, a))
    const length = Math.hypot(...n)
    if (!length) continue
    n = [n[0] / length, n[1] / length, n[2] / length]
    const first = n.find((v) => Math.abs(v) > 1e-3)!
    if (first < 0) n = [-n[0], -n[1], -n[2]]
    const key = n.map((v) => Math.round(v * 500)).join(',')
    const known = directions.get(key)
    if (known) known.area += length / 2
    else directions.set(key, { n, area: length / 2 })
  }
  const points = [...used].map((id) => vertex(mesh, id))
  let best: V = [0, 0, 0]
  let bestVolume = Infinity
  for (const { n } of [...directions.values()].sort((a, b) => b.area - a.area).slice(0, 48)) {
    const seed: V = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
    let u = cross(n, seed)
    const length = Math.hypot(...u)
    u = [u[0] / length, u[1] / length, u[2] / length]
    const v = cross(n, u)
    let low = Infinity
    let high = -Infinity
    const flat = points.map((p): [number, number] => {
      const h = dot(p, n)
      low = Math.min(low, h)
      high = Math.max(high, h)
      return [dot(p, u), dot(p, v)]
    })
    const hull = convexHull(flat)
    for (let i = 0; i < hull.length; i += 1) {
      const [ax, ay] = hull[i]!
      const [bx, by] = hull[(i + 1) % hull.length]!
      const edge = Math.hypot(bx - ax, by - ay)
      if (edge < 1e-9) continue
      const [ex, ey] = [(bx - ax) / edge, (by - ay) / edge]
      let x0 = Infinity
      let x1 = -Infinity
      let y0 = Infinity
      let y1 = -Infinity
      for (const [x, y] of hull) {
        const along = x * ex + y * ey
        const across = y * ex - x * ey
        x0 = Math.min(x0, along)
        x1 = Math.max(x1, along)
        y0 = Math.min(y0, across)
        y1 = Math.max(y1, across)
      }
      const volume = (x1 - x0) * (y1 - y0) * (high - low)
      if (volume < bestVolume - 1e-6) {
        bestVolume = volume
        best = [x1 - x0, y1 - y0, high - low]
      }
    }
  }
  return best.sort((a, b) => b - a)
}

function convexHull(points: [number, number][]): [number, number][] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const turn = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const half = (list: [number, number][]) => {
    const out: [number, number][] = []
    for (const p of list) {
      while (out.length > 1 && turn(out[out.length - 2]!, out[out.length - 1]!, p) <= 0) out.pop()
      out.push(p)
    }
    out.pop()
    return out
  }
  return [...half(sorted), ...half(sorted.reverse())]
}

export interface Model3dCutRow {
  qty: number
  lengthMm: number
  widthMm: number
  thicknessMm: number
  parts: string[]
  /** Flat stock cut from a sheet, rather than a board cut to length. */
  sheet: boolean
  /** False when the piece has cuts, holes or curves: the size is then the blank. */
  rectangle: boolean
}

/** Every solid piece as the smallest rectangular blank it can be cut from; equal sizes are counted together. */
export function model3dCutList(meshes: Model3dMesh[]): Model3dCutRow[] {
  const rows = new Map<string, Model3dCutRow>()
  for (const mesh of meshes) {
    for (const piece of solidPieces(mesh)) {
      const exact = smallestBox(piece)
      const [length, width, thickness] = exact.map(round1) as V
      // Anything missing from the box (a hole, a notch, a round edge) makes it a blank, not the part.
      // Allow only for rounding in the stored vertices, spread over the faces.
      const [x, y, z] = exact
      const rectangle = piece.volume >= x * y * z - 2 * (x * y + x * z + y * z) * 5e-5
      const key = [length, width, thickness, rectangle].join('×')
      let row = rows.get(key)
      if (!row) {
        const sheet = thickness <= 40 && width >= thickness * 4
        row = { qty: 0, lengthMm: length, widthMm: width, thicknessMm: thickness, parts: [], sheet, rectangle }
        rows.set(key, row)
      }
      row.qty += 1
      row.parts.push(mesh.name)
    }
  }
  return [...rows.values()].sort((a, b) => b.thicknessMm - a.thicknessMm || b.lengthMm * b.widthMm - a.lengthMm * a.widthMm)
}

export interface Model3dPlacedPiece {
  part: string
  x: number
  y: number
  w: number
  h: number
}

export interface Model3dSheetLayout {
  thicknessMm: number
  sheets: Model3dPlacedPiece[][]
  tooBig: string[]
}

export interface Model3dSheetOptions {
  lengthMm: number
  widthMm: number
  kerfMm: number
  /** Pieces may be turned 90°. Off keeps every piece's length along the sheet's length (grain). */
  turn: boolean
}

/**
 * Sheet stock of each thickness onto sheets: biggest first, into the tightest free rectangle,
 * with straight cuts right across (guillotine). A simple layout, not the best possible.
 */
export function layoutModel3dSheets(rows: Model3dCutRow[], options: Model3dSheetOptions): Model3dSheetLayout[] {
  const kerf = Math.max(0, options.kerfMm)
  const byThickness = new Map<number, { part: string; w: number; h: number }[]>()
  for (const row of rows) {
    if (!row.sheet) continue
    const list = byThickness.get(row.thicknessMm) ?? []
    byThickness.set(row.thicknessMm, list)
    for (const part of row.parts) list.push({ part, w: row.lengthMm, h: row.widthMm })
  }
  return [...byThickness].map(([thicknessMm, pieces]) => {
    const sheets: Model3dPlacedPiece[][] = []
    const free: { sheet: number; x: number; y: number; w: number; h: number }[] = []
    const tooBig: string[] = []
    pieces.sort((a, b) => b.w * b.h - a.w * a.h)
    for (const piece of pieces) {
      // Each piece and the sheet carry one extra kerf, so neighbours are a blade apart and edges need none.
      const turns = [[piece.w, piece.h], ...(options.turn ? [[piece.h, piece.w]] : [])] as [number, number][]
      const fitting = turns.filter(([w, h]) => w <= options.lengthMm + 0.001 && h <= options.widthMm + 0.001)
      if (fitting.length === 0) {
        tooBig.push(piece.part)
        continue
      }
      let best: { rect: number; w: number; h: number; score: number } | null = null
      const search = () => {
        free.forEach((rect, i) => {
          for (const [w, h] of fitting) {
            const spare = Math.min(rect.w - w - kerf, rect.h - h - kerf)
            if (spare >= -0.001 && (!best || spare < best.score)) best = { rect: i, w, h, score: spare }
          }
        })
      }
      search()
      if (!best) {
        free.push({ sheet: sheets.length, x: 0, y: 0, w: options.lengthMm + kerf, h: options.widthMm + kerf })
        sheets.push([])
        search()
      }
      const chosen = best as unknown as { rect: number; w: number; h: number }
      const [rect] = free.splice(chosen.rect, 1) as [(typeof free)[number]]
      sheets[rect.sheet]!.push({ part: piece.part, x: rect.x, y: rect.y, w: chosen.w, h: chosen.h })
      const [w, h] = [chosen.w + kerf, chosen.h + kerf]
      const [restW, restH] = [rect.w - w, rect.h - h]
      // Cut along the longer leftover first, so the bigger offcut stays whole.
      const wide = restW > restH
      if (restW > 0.001) free.push({ sheet: rect.sheet, x: rect.x + w, y: rect.y, w: restW, h: wide ? rect.h : h })
      if (restH > 0.001) free.push({ sheet: rect.sheet, x: rect.x, y: rect.y + h, w: wide ? w : rect.w, h: restH })
    }
    return { thicknessMm, sheets, tooBig }
  })
}

export const MODEL3D_CUT_LIMITS = [
  'Sizes are the smallest box around each piece. Cuts, holes, angles and curves are not listed.',
  'Every part is listed, including screws or hardware if the model has them.',
  'Not checked: joints, grain, wood movement, real lumber sizes or strength.',
  'The sheet layout trims nothing off the sheet edges and may not be the fewest sheets.',
]

export interface Model3dBuildStep {
  name: string
  /** Part ids added in this step. */
  parts: string[]
}

/** Without steps from the script: lowest parts first, parts starting at the same height together. */
export function model3dBuildOrder(meshes: Model3dMesh[], up: 'y' | 'z'): Model3dBuildStep[] {
  const axis = up === 'z' ? 2 : 1
  const levels = new Map<number, string[]>()
  for (const mesh of meshes) {
    let low = Infinity
    for (let i = axis; i < mesh.positions.length; i += 3) low = Math.min(low, mesh.positions[i]!)
    const level = Math.round(low)
    const list = levels.get(level) ?? []
    levels.set(level, list)
    if (!list.includes(mesh.name)) list.push(mesh.name)
  }
  return [...levels]
    .sort(([a], [b]) => a - b)
    .map(([, parts], i) => ({ name: `Step ${i + 1}`, parts }))
}

/** One line of a cut list. */
export function describeModel3dCutRow(row: Model3dCutRow, label: (part: string) => string = (part) => part): string {
  const size = `${row.lengthMm} × ${row.widthMm} × ${row.thicknessMm} mm`
  const kind = `${row.sheet ? 'sheet stock' : 'board'}${row.rectangle ? '' : ', blank to cut the shape from'}`
  return `${row.qty} × ${size}, ${kind} (${row.parts.map(label).join(', ')})`
}

/** What the agent is told about a stored model. Never throws: a check that cannot run says so. */
export function model3dAgentReport(
  glb: Uint8Array,
  up: 'y' | 'z',
  printerMm?: V,
  minWallMm = 0.8,
): { printCheck: string[]; cutList: string[]; limits: string } {
  const none = (why: string) => ({ printCheck: [why], cutList: [why], limits: '' })
  try {
    const meshes = readGlbMeshes(glb)
    const triangles = meshes.reduce((sum, mesh) => sum + mesh.triangles.length / 3, 0)
    if (triangles === 0) return none('Not checked: no triangle mesh found.')
    if (triangles > MAX_MODEL3D_CHECK_TRIANGLES) return none('Not checked: the model is too detailed.')
    return {
      printCheck: describeModel3dPrint(checkModel3dPrint(meshes, { up, printerMm, minWallMm }), printerMm),
      cutList: model3dCutList(meshes).map((row) => describeModel3dCutRow(row)),
      limits: [...MODEL3D_PRINT_LIMITS, ...MODEL3D_CUT_LIMITS].join(' '),
    }
  } catch {
    return none('Not checked: the mesh could not be read.')
  }
}
