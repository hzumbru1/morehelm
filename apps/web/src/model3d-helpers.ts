/**
 * Pure math, formatting, anchor, clipping, camera, and export helpers for the
 * offline Three.js 3D model viewer (`Model3dViewer.tsx`).
 *
 * Kept free of React, DOM, and Three.js runtime imports so Node unit tests can
 * directly import and verify every calculation without a browser or bundler.
 */

export interface Model3dVec3 {
  x: number
  y: number
  z: number
}

export interface Model3dBoundsMm {
  x: number
  y: number
  z: number
}

export interface Model3dParameterDef {
  name: string
  label: string
  value: number
  min: number
  max: number
  step: number
  unit?: string
}

import type { Model3dJoint } from '@morehelm/shared'

export interface Model3dPartDef {
  id: string
  name: string
  boundsMm?: Model3dBoundsMm
}

export type Model3dEngine = 'build123d' | 'openscad' | 'solidworks' | 'autodesk' | 'sculta' | 'external'

export interface Model3dManifestLike {
  schema: 'morehelm.model3d.v1'
  title: string
  source: {
    engine: Model3dEngine
    script?: string
    sourcePath?: string
    parameters?: Model3dParameterDef[]
  }
  geometry: {
    glbBlobId: string
    stepBlobId?: string
    stlBlobId?: string
    threemfBlobId?: string
    boundsMm?: Model3dBoundsMm
    parts?: Model3dPartDef[]
    triangleCount?: number
    joints?: Model3dJoint[]
    steps?: { name: string; parts: string[] }[]
  }
  previewPngBlobIds?: string[]
}

export interface Model3dPointAnchor {
  anchorKind: 'model3d_point'
  anchorRef: string
  anchorQuote: string
}

export interface ParsedModel3dPointAnchor {
  partName: string
  point: Model3dVec3
}

export type Model3dExportFormat = 'glb' | 'step' | 'stl' | '3mf' | 'py'

export type Model3dCameraPreset = 'iso' | 'front' | 'top' | 'right' | 'fit'

export type Model3dRenderMode = 'shaded' | 'wireframe' | 'xray'

export type Model3dClipAxis = 'off' | 'x' | 'y' | 'z'

export interface Model3dExportOption {
  format: Model3dExportFormat
  label: string
  ext: string
}

export interface Model3dClipPlaneParams {
  axis: 'x' | 'y' | 'z'
  normal: Model3dVec3
  constant: number
  cutCoordMm: number
}

export interface Model3dCameraPose {
  position: Model3dVec3
  target: Model3dVec3
  near: number
  far: number
  minDistance: number
  maxDistance: number
}

export interface ViewportThemePalette {
  background: string | number
  gridPrimary: string | number
  gridSecondary: string | number
  accent: string | number
  xrayTint: string | number
  ambientIntensity: number
  keyIntensity: number
  fillIntensity: number
}

const DEFAULT_DARK_BG = 0x1b1b1f
const DEFAULT_LIGHT_BG = 0xf4f4f6
const DEFAULT_DARK_GRID_PRIMARY = 0x4b4d58
const DEFAULT_DARK_GRID_SECONDARY = 0x2e2e35
const DEFAULT_LIGHT_GRID_PRIMARY = 0xb8b8c2
const DEFAULT_LIGHT_GRID_SECONDARY = 0xdcdce0
const DEFAULT_ACCENT_DARK = 0xc6abff
const DEFAULT_ACCENT_LIGHT = 0x6b4bad

/** Normalize a coordinate to 1 decimal mm, turning -0.0 and non-finite inputs into 0.0. */
export function formatCoordMm(value: number): string {
  if (!Number.isFinite(value)) return '0.0'
  const rounded = Math.round(value * 10) / 10
  const normalized = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded
  return normalized.toFixed(1)
}

/** Sanitize a mesh/part identifier for stable `part:<name>@x,y,z` comment anchors. */
export function sanitizeModel3dPartName(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return 'model'
  const cleaned = trimmed
    .replace(/[\s@]+/g, '_')
    .replace(/[^a-zA-Z0-9._:-]/g, '')
    .replace(/^_+|_+$/g, '')
  return cleaned.slice(0, 64) || 'model'
}

/** Format a 3D raycast hit point into a structured `model3d_point` comment anchor. */
export function formatModel3dPointAnchor(input: {
  partName?: string | null
  point: Model3dVec3
  title?: string
}): Model3dPointAnchor {
  const safePart = sanitizeModel3dPartName(input.partName)
  const displayPart = (input.partName ?? '').trim() || safePart
  const fx = formatCoordMm(input.point.x)
  const fy = formatCoordMm(input.point.y)
  const fz = formatCoordMm(input.point.z)
  const anchorRef = `part:${safePart}@${fx},${fy},${fz}`
  const prefix = input.title?.trim() ? `${input.title.trim()} — ` : ''
  const anchorQuote = `${prefix}Part "${displayPart}" at (${fx}, ${fy}, ${fz}) mm`.slice(0, 400)
  return {
    anchorKind: 'model3d_point',
    anchorRef,
    anchorQuote,
  }
}

/** Parse a `part:<name>@x,y,z` `model3d_point` comment anchor back into part name and mm coordinates. */
export function parseModel3dPointAnchor(
  anchorRef: string | null | undefined,
): ParsedModel3dPointAnchor | null {
  const trimmed = (anchorRef ?? '').trim()
  if (!trimmed) return null
  const match = /^part:([^@]+)@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(trimmed)
  if (!match) return null
  const partName = match[1]!.trim()
  const x = Number(match[2])
  const y = Number(match[3])
  const z = Number(match[4])
  if (!partName || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null
  return { partName, point: { x, y, z } }
}

/**
 * Only `blob:` (internal GLB binary bufferView object URLs) and `data:` URIs
 * are allowed inside Three.js `GLTFLoader` so crafted `.glb` files can never
 * trigger external or same-origin network requests.
 */
export function isAllowedGltfResourceUri(url: string): boolean {
  const trimmed = url.trim().toLowerCase()
  return trimmed.startsWith('blob:') || trimmed.startsWith('data:')
}

function formatDimensionValue(value: number): string {
  const abs = Math.abs(value)
  if (!Number.isFinite(abs)) return '0'
  const rounded = Math.round(abs * 10) / 10
  if (Math.abs(rounded - Math.round(rounded)) < 0.05) {
    return String(Math.round(rounded))
  }
  return rounded.toFixed(1)
}

/** Format bounding box dimensions as `X × Y × Z mm`, or null when invalid. */
export function formatModel3dBoundsMm(bounds?: Model3dBoundsMm | null): string | null {
  if (!bounds) return null
  if (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y) || !Number.isFinite(bounds.z)) {
    return null
  }
  return `${formatDimensionValue(bounds.x)} × ${formatDimensionValue(bounds.y)} × ${formatDimensionValue(bounds.z)} mm`
}

/** Format triangle counts compactly (e.g. `420 tris`, `14.2k tris`, `1.25M tris`). */
export function formatTriangleCount(count?: number | null): string | null {
  if (count === null || count === undefined || !Number.isFinite(count) || count < 0) return null
  if (count < 1000) return `${Math.round(count)} tris`
  if (count < 1_000_000) {
    const k = (count / 1000).toFixed(1).replace(/\.0$/, '')
    return `${k}k tris`
  }
  const m = (count / 1_000_000).toFixed(2).replace(/\.?0+$/, '')
  return `${m}M tris`
}

/** Map manifest CAD engine identifier to a user-facing label. */
export function formatEngineLabel(engine: Model3dEngine): string {
  switch (engine) {
    case 'build123d':
      return 'build123d'
    case 'openscad':
      return 'OpenSCAD'
    case 'solidworks':
      return 'SolidWorks'
    case 'autodesk':
      return 'Autodesk'
    case 'sculta':
      return 'Sculta'
    case 'external':
      return 'External CAD'
  }
}

/**
 * Compute radial explosion translation offset for a child mesh relative to the
 * assembly centroid.
 *
 * - Returns exact `(0, 0, 0)` when `explodeRatio <= 0` or for a single-part model.
 * - Moves offset parts radially away from `modelCentroid` with distance scaled
 *   by both the part's offset from center and `modelRadius` so outer shells
 *   separate cleanly past inner components.
 * - Uses a deterministic golden-angle radial fallback for concentric parts whose
 *   bounding centers coincide with `modelCentroid`.
 */
export function computeExplodeOffset(input: {
  meshCenter: Model3dVec3
  modelCentroid: Model3dVec3
  modelRadius: number
  explodeRatio: number
  partIndex: number
  partCount: number
}): Model3dVec3 {
  const ratio = Math.max(0, Math.min(1, Number.isFinite(input.explodeRatio) ? input.explodeRatio : 0))
  const safeRadius = Number.isFinite(input.modelRadius) && input.modelRadius > 0 ? input.modelRadius : 1
  if (ratio === 0 || input.partCount <= 1) {
    return { x: 0, y: 0, z: 0 }
  }

  const dx = input.meshCenter.x - input.modelCentroid.x
  const dy = input.meshCenter.y - input.modelCentroid.y
  const dz = input.meshCenter.z - input.modelCentroid.z
  const dist = Math.hypot(dx, dy, dz)

  if (dist > 1e-4) {
    const nx = dx / dist
    const ny = dy / dist
    const nz = dz / dist
    const magnitude = ratio * (dist * 0.85 + safeRadius * 0.45)
    return {
      x: nx * magnitude,
      y: ny * magnitude,
      z: nz * magnitude,
    }
  }

  // Concentric part fallback: keep index 0 anchored at center and fan out others deterministically.
  if (input.partIndex <= 0) {
    return { x: 0, y: 0, z: 0 }
  }
  const goldenAngle = 2.399963229728653 // pi * (3 - sqrt(5))
  const theta = input.partIndex * goldenAngle
  const ring = Math.ceil(input.partIndex / 6)
  const elevation = ((input.partIndex % 3) - 1) * 0.45
  const dirLen = Math.hypot(Math.cos(theta), elevation, Math.sin(theta)) || 1
  const magnitude = ratio * safeRadius * (0.45 + ring * 0.25)
  return {
    x: (Math.cos(theta) / dirLen) * magnitude,
    y: (elevation / dirLen) * magnitude,
    z: (Math.sin(theta) / dirLen) * magnitude,
  }
}

/**
 * Compute Three.js clipping plane parameters (`normal · p + constant >= 0` kept)
 * for a given axis, normalized slider position in `[0, 1]`, and optional `invert`
 * toggle to inspect the opposite cutaway half.
 */
export function computeClipPlaneParams(input: {
  axis: Model3dClipAxis
  normalizedPosition: number
  boundsMin: Model3dVec3
  boundsMax: Model3dVec3
  invert?: boolean
}): Model3dClipPlaneParams | null {
  if (input.axis === 'off') return null
  const t = Math.max(0, Math.min(1, Number.isFinite(input.normalizedPosition) ? input.normalizedPosition : 0.5))
  const minVal = input.boundsMin[input.axis]
  const maxVal = input.boundsMax[input.axis]
  const span = Math.max(maxVal - minVal, 1e-3)
  const pad = span * 0.02
  const cutCoordMm = minVal - pad + t * (span + pad * 2)
  const sign = input.invert ? 1 : -1

  const normal: Model3dVec3 =
    input.axis === 'x'
      ? { x: sign, y: 0, z: 0 }
      : input.axis === 'y'
        ? { x: 0, y: sign, z: 0 }
        : { x: 0, y: 0, z: sign }

  return {
    axis: input.axis,
    normal,
    constant: input.invert ? -cutCoordMm : cutCoordMm,
    cutCoordMm,
  }
}

/** Compute perspective camera pose & clipping distances for standard CAD presets. */
export function computeCameraPresetPose(input: {
  preset: Model3dCameraPreset
  center: Model3dVec3
  size: Model3dVec3
  fovDeg?: number
  aspect?: number
  /** The model's up axis. CAD uses Z, glTF uses Y. */
  up?: 'y' | 'z'
}): Model3dCameraPose {
  const fovDeg = Number.isFinite(input.fovDeg) && (input.fovDeg ?? 0) > 1 ? input.fovDeg! : 45
  const aspect = Number.isFinite(input.aspect) && (input.aspect ?? 0) > 0.1 ? input.aspect! : 1.5
  const radius = Math.max(Math.hypot(input.size.x, input.size.y, input.size.z) * 0.5, 0.5)

  const vFovRad = (fovDeg * Math.PI) / 180
  const hFovRad = 2 * Math.atan(Math.tan(vFovRad / 2) * aspect)
  const limitingFov = Math.min(vFovRad, hFovRad)
  const dist = (radius / Math.sin(limitingFov / 2)) * 1.25

  let dir: Model3dVec3
  switch (input.preset) {
    case 'front':
      dir = { x: 0, y: 0, z: 1 }
      break
    case 'top':
      // Tiny Z bias avoids OrbitControls pole gimbal lock when camera.up is +Y.
      dir = { x: 0, y: 1, z: 0.001 }
      break
    case 'right':
      dir = { x: 1, y: 0, z: 0 }
      break
    case 'iso':
    case 'fit':
    default:
      dir = { x: 1, y: 0.8, z: 1 }
      break
  }

  // Same views for a Z-up model: what was up becomes Z, what faced the viewer -Y.
  if (input.up === 'z') dir = { x: dir.x, y: -dir.z, z: dir.y }

  const len = Math.hypot(dir.x, dir.y, dir.z) || 1
  const nx = dir.x / len
  const ny = dir.y / len
  const nz = dir.z / len

  return {
    position: {
      x: input.center.x + nx * dist,
      y: input.center.y + ny * dist,
      z: input.center.z + nz * dist,
    },
    target: { x: input.center.x, y: input.center.y, z: input.center.z },
    near: Math.max(radius / 1000, 0.01),
    far: Math.max(dist * 24, radius * 60, 1000),
    minDistance: Math.max(radius * 0.12, 0.05),
    maxDistance: Math.max(dist * 8, radius * 24),
  }
}

/** Return only the export formats actually present on a model3d manifest. */
export function getAvailableModel3dExports(manifest: Model3dManifestLike): Model3dExportOption[] {
  const out: Model3dExportOption[] = []
  if (manifest.geometry.stepBlobId?.trim()) {
    out.push({ format: 'step', label: 'STEP (.step)', ext: '.step' })
  }
  if (manifest.geometry.stlBlobId?.trim()) {
    out.push({ format: 'stl', label: 'STL (.stl)', ext: '.stl' })
  }
  if (manifest.geometry.threemfBlobId?.trim()) {
    out.push({ format: '3mf', label: '3MF (.3mf)', ext: '.3mf' })
  }
  if (manifest.geometry.glbBlobId?.trim()) {
    out.push({ format: 'glb', label: 'GLB (.glb)', ext: '.glb' })
  }
  if (manifest.source.script?.trim()) {
    out.push({ format: 'py', label: 'Python script (.py)', ext: '.py' })
  }
  return out
}

/** Clamp a raw parameter value into its valid `[min, max]` range safely. */
export function clampParameterValue(param: Model3dParameterDef, raw: number): number {
  const lo = Math.min(param.min, param.max)
  const hi = Math.max(param.min, param.max)
  if (!Number.isFinite(raw)) {
    const fallback = Number.isFinite(param.value) ? param.value : lo
    return Math.max(lo, Math.min(hi, fallback))
  }
  return Math.max(lo, Math.min(hi, raw))
}

/** What a typed size becomes once the person has finished typing it. */
export function commitParameterDraft(param: Model3dParameterDef, text: string, current: number): number {
  const parsed = Number(text)
  return text.trim() && Number.isFinite(parsed) ? clampParameterValue(param, parsed) : current
}

/**
 * CAD models (built here, or converted from STEP, STL or 3MF) have Z up.
 * A GLB file brought in as it is has Y up, as the glTF format says.
 */
export function model3dUpAxis(manifest: Model3dManifestLike): 'y' | 'z' {
  const { stepBlobId, stlBlobId, threemfBlobId } = manifest.geometry
  return manifest.source.engine === 'build123d' || stepBlobId || stlBlobId || threemfBlobId ? 'z' : 'y'
}

/** Build the initial parameter map from manifest parameter definitions. */
export function initParameterValues(params?: Model3dParameterDef[]): Record<string, number> {
  const out: Record<string, number> = {}
  if (!params) return out
  for (const param of params) {
    out[param.name] = clampParameterValue(param, param.value)
  }
  return out
}

/** Check whether any current parameter value differs from the manifest baseline. */
export function areParametersDirty(
  params: Model3dParameterDef[] | undefined,
  values: Record<string, number>,
): boolean {
  if (!params || params.length === 0) return false
  for (const param of params) {
    const current = values[param.name]
    if (current === undefined) continue
    if (Math.abs(current - param.value) > 1e-6) return true
  }
  return false
}

/** Resolve Three.js scene colors from live CSS custom properties with safe numeric fallbacks. */
export function resolveViewportThemePalette(input: {
  bg?: string
  border?: string
  borderStrong?: string
  accent?: string
  isLight: boolean
}): ViewportThemePalette {
  const bg = input.bg?.trim()
  const border = input.border?.trim()
  const borderStrong = input.borderStrong?.trim()
  const accent = input.accent?.trim()
  const isLight = input.isLight

  return {
    background: bg || (isLight ? DEFAULT_LIGHT_BG : DEFAULT_DARK_BG),
    gridPrimary: borderStrong || (isLight ? DEFAULT_LIGHT_GRID_PRIMARY : DEFAULT_DARK_GRID_PRIMARY),
    gridSecondary: border || (isLight ? DEFAULT_LIGHT_GRID_SECONDARY : DEFAULT_DARK_GRID_SECONDARY),
    accent: accent || (isLight ? DEFAULT_ACCENT_LIGHT : DEFAULT_ACCENT_DARK),
    xrayTint: accent || (isLight ? DEFAULT_ACCENT_LIGHT : DEFAULT_ACCENT_DARK),
    ambientIntensity: isLight ? 0.55 : 0.35,
    keyIntensity: isLight ? 1.25 : 1.4,
    fillIntensity: isLight ? 0.6 : 0.7,
  }
}

/** Straight-line distance between two picked points, with the difference along each axis. */
export function measureModel3dLabel(a: Model3dVec3, b: Model3dVec3): string {
  const d = { x: Math.abs(b.x - a.x), y: Math.abs(b.y - a.y), z: Math.abs(b.z - a.z) }
  return `${formatCoordMm(Math.hypot(d.x, d.y, d.z))} mm (X ${formatCoordMm(d.x)} · Y ${formatCoordMm(d.y)} · Z ${formatCoordMm(d.z)})`
}

const MODEL3D_PART_COLORS = [0x6f9ceb, 0xe8a04c, 0x5cbf8a, 0xd9747c, 0xa98be0, 0x4fb8c4, 0xc9b458, 0xb3886a]

export function model3dPartColor(index: number): number {
  return MODEL3D_PART_COLORS[index % MODEL3D_PART_COLORS.length]!
}

/** True for the plain default material a GLB loader gives a mesh that had none. */
export function isUncolouredGltfMaterial(material: object): boolean {
  const m = material as {
    name?: string
    color?: { getHex(): number }
    metalness?: number
    roughness?: number
    map?: unknown
    vertexColors?: boolean
  }
  return !m.name && !m.map && !m.vertexColors && m.color?.getHex() === 0xffffff && m.metalness === 1 && m.roughness === 1
}

/** Plain lines saying what changed between two versions; empty when nothing measured differs. */
export function compareModel3dManifests(before: Model3dManifestLike, after: Model3dManifestLike): string[] {
  const out: string[] = []
  const size = (bounds?: Model3dBoundsMm) => formatModel3dBoundsMm(bounds) ?? 'unknown'
  const changed = (label: string, a: string, b: string) => {
    if (a !== b) out.push(`${label}: ${a} → ${b}`)
  }
  changed('Size', size(before.geometry.boundsMm), size(after.geometry.boundsMm))

  const oldParams = new Map((before.source.parameters ?? []).map((p) => [p.name, p]))
  for (const p of after.source.parameters ?? []) {
    const prev = oldParams.get(p.name)
    const unit = p.unit ? ` ${p.unit}` : ''
    if (prev) changed(p.label, `${prev.value}${unit}`, `${p.value}${unit}`)
  }

  const oldParts = new Map((before.geometry.parts ?? []).map((p) => [p.id, p]))
  for (const part of after.geometry.parts ?? []) {
    const prev = oldParts.get(part.id)
    if (!prev) out.push(`${part.name}: added`)
    else changed(part.name, size(prev.boundsMm), size(part.boundsMm))
    oldParts.delete(part.id)
  }
  for (const part of oldParts.values()) out.push(`${part.name}: removed`)
  return out
}

/** The part the person has selected in the full-screen view. */
export interface Model3dSelection {
  artifactId: string
  title: string
  version: number
  part: string
  size: string | null
}

/** Sent ahead of the person's message, so the agent knows what "this" is. */
export function describeModel3dSelection(s: Model3dSelection): string {
  const size = s.size ? ` (${s.size})` : ''
  return `About the part "${s.part}"${size} of the 3D model "${s.title}" (artifactId ${s.artifactId}, version ${s.version}):`
}

/** Build a clear agent prompt summarizing current & edited CAD parameters for refinement. */
export function buildModel3dRefinePrompt(input: {
  title: string
  parameters?: readonly Model3dParameterDef[]
  values?: Readonly<Record<string, number>>
  selectedPart?: string | null
  boundsLabel?: string | null
}): string {
  const safeTitle = input.title.trim() || '3D Model'
  const lines: string[] = [`Refine the 3D model "${safeTitle}":`]
  if (input.boundsLabel?.trim()) {
    lines.push(`- Current bounds: ${input.boundsLabel.trim()}`)
  }
  if (input.selectedPart?.trim()) {
    lines.push(`- Focus part: ${input.selectedPart.trim()}`)
  }
  const params = input.parameters ?? []
  if (params.length > 0) {
    lines.push('- Parameters:')
    for (const p of params) {
      const current = input.values?.[p.name] ?? p.value
      const unit = p.unit ? ` ${p.unit}` : ''
      const changed = Math.abs(current - p.value) > 1e-6
      lines.push(
        changed
          ? `  - ${p.label}: ${current}${unit} (was ${p.value}${unit})`
          : `  - ${p.label}: ${current}${unit}`,
      )
    }
  }
  lines.push('Update the CAD script cleanly and regenerate the model.')
  return lines.join('\n')
}
