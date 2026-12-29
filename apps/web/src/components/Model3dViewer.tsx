import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import {
  areParametersDirty,
  buildModel3dRefinePrompt,
  clampParameterValue,
  commitParameterDraft,
  model3dUpAxis,
  computeCameraPresetPose,
  computeClipPlaneParams,
  computeExplodeOffset,
  formatCoordMm,
  formatEngineLabel,
  formatModel3dBoundsMm,
  formatModel3dPointAnchor,
  formatTriangleCount,
  getAvailableModel3dExports,
  initParameterValues,
  isAllowedGltfResourceUri,
  isUncolouredGltfMaterial,
  measureModel3dLabel,
  model3dPartColor,
  parseModel3dPointAnchor,
  resolveViewportThemePalette,
  sanitizeModel3dPartName,
  type Model3dBoundsMm,
  type Model3dCameraPreset,
  type Model3dClipAxis,
  type Model3dExportFormat,
  type Model3dManifestLike,
  type Model3dParameterDef,
  type Model3dPartDef,
  type Model3dPointAnchor,
  type Model3dRenderMode,
} from '../model3d-helpers.js'
import { dispatchArtifactAskAgent } from '../artifact-studio.js'
import '../styles/artifacts-studio.css'
import type { Model3dEdit, Model3dPrintReport } from '@morehelm/shared'
import { editPose, jointMatrix, poseBox, type PoseMesh } from '../model3d-pose.js'
import { Model3dPrintPanel, Model3dWoodPanel, type Model3dStepView } from './Model3dMakePanel.js'
import { Model3dEditPanel, Model3dMovementPanel, type EditTarget } from './Model3dEditPanel.js'
import { subscribeThemeChange } from '../theme/themeEngine.js'
import {
  Banner,
  Button,
  ButtonGroup,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  EmptyState,
  Field,
  FieldGrid,
  Icon,
  Input,
  ListRow,
  SectionCard,
  Select,
  StatusDot,
  Tag,
} from '../ui/index.js'

export type {
  Model3dBoundsMm,
  Model3dCameraPreset,
  Model3dClipAxis,
  Model3dExportFormat,
  Model3dManifestLike,
  Model3dParameterDef,
  Model3dPartDef,
  Model3dPointAnchor,
  Model3dRenderMode,
}

export interface Model3dViewerProps {
  manifest: Model3dManifestLike
  glbUrl: string
  previewImageUrl?: string | null
  editable?: boolean
  rebuilding?: boolean
  highlightAnchor?: string | null
  highlightAnchorNonce?: number
  onRebuild?: (params: Record<string, number>) => Promise<void>
  onRequestComment?: (anchor: Model3dPointAnchor) => void
  onExportFormat?: (format: Model3dExportFormat) => void
  /** Full-screen workspace: the model fills the space and the controls open on demand. */
  immersive?: boolean
  /** The same key across rebuilds keeps the camera and part choices. */
  viewKey?: string
  /** Another version drawn see-through over this one. */
  compare?: { glbUrl: string; label: string; changes: string[] } | null
  onSelectPart?: (part: { label: string; size: string | null } | null) => void
  /** Saves hand edits as a new version. Left out when the model has no script to add them to. */
  onSaveEdits?: (edits: Model3dEdit[]) => Promise<void>
  onUnsavedChange?: (unsaved: boolean) => void
  /** Puts text into the chat message being written. */
  onAsk?: (text: string) => void
}

interface LoadedPart {
  name: string
  label: string
  color: string
  boundsLabel: string | null
}

interface PickedPoint {
  point: THREE.Vector3
  mesh: THREE.Mesh | null
}

interface OriginalMaterialSnapshot {
  material: THREE.Material
  wireframe: boolean
  transparent: boolean
  opacity: number
  depthWrite: boolean
  side: THREE.Side
  emissive: number
}

interface MeshRecord {
  mesh: THREE.Mesh
  partName: string
  isArrayMaterial: boolean
  shadedMaterials: OriginalMaterialSnapshot[]
  initialLocalPosition: THREE.Vector3
  initialWorldPosition: THREE.Vector3
  initialWorldCenter: THREE.Vector3
  parentWorldMatrixInv: THREE.Matrix4
  isExplodeTarget: boolean
  explodeIndex: number
  explodeCarrier?: MeshRecord
  currentWorldDelta: THREE.Vector3
  home: THREE.Matrix4
}

interface ActivePinState {
  anchor: Model3dPointAnchor
  mesh: THREE.Mesh | null
  unexplodedWorldPoint: THREE.Vector3
  markerWorldPoint: THREE.Vector3
}

interface SceneController {
  renderer: THREE.WebGLRenderer
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  controls: OrbitControls
  ambientLight: THREE.AmbientLight
  hemiLight: THREE.HemisphereLight
  keyLight: THREE.DirectionalLight
  fillLight: THREE.DirectionalLight
  rimLight: THREE.DirectionalLight
  gridHelper: THREE.GridHelper | null
  boundsHelper: THREE.Box3Helper | null
  modelRoot: THREE.Group | null
  meshRecords: MeshRecord[]
  xrayMaterial: THREE.MeshStandardMaterial
  wireMaterial: THREE.MeshBasicMaterial
  pinMarker: THREE.Mesh
  pinHalo: THREE.Mesh
  pinGroup: THREE.Group
  clipPlane: THREE.Plane
  boundsMin: THREE.Vector3
  boundsMax: THREE.Vector3
  modelCenter: THREE.Vector3
  modelSize: THREE.Vector3
  modelRadius: number
  explodeTargetCount: number
  activePin: ActivePinState | null
  selectedPart: string | null
  /** Parts the current build step adds. */
  stepParts: Set<string>
  /** Where the print check found something. */
  markGroup: THREE.Group
  highlightColor: THREE.Color
  measurePoints: PickedPoint[]
  measureGroup: THREE.Group
  compareRoot: THREE.Group | null
  /** Unsaved edits and movement: a matrix per part, and drawings of new shapes and holes. */
  pose: Map<string, THREE.Matrix4>
  editGroup: THREE.Group
  ghostMaterial: THREE.MeshBasicMaterial
  framedKey: string | null
  rafId: number
  disposed: boolean
}

const CAMERA_PRESETS: ReadonlyArray<{ id: Model3dCameraPreset; label: string }> = [
  { id: 'iso', label: 'Iso' },
  { id: 'front', label: 'Front' },
  { id: 'top', label: 'Top' },
  { id: 'right', label: 'Right' },
  { id: 'fit', label: 'Fit' },
]

const RENDER_MODES: ReadonlyArray<{ id: Model3dRenderMode; label: string }> = [
  { id: 'shaded', label: 'Shaded' },
  { id: 'wireframe', label: 'Wireframe' },
  { id: 'xray', label: 'X-Ray' },
]

const TEXTURE_SLOTS = [
  'map',
  'alphaMap',
  'aoMap',
  'bumpMap',
  'emissiveMap',
  'envMap',
  'lightMap',
  'metalnessMap',
  'normalMap',
  'roughnessMap',
  'specularMap',
] as const

function setThreeColorSafe(target: THREE.Color, value: string | number, fallback: number): void {
  try {
    target.set(value as THREE.ColorRepresentation)
  } catch {
    target.setHex(fallback)
  }
}

function disposeMaterialWithTextures(mat: THREE.Material): void {
  const record = mat as unknown as Record<string, unknown>
  for (const slot of TEXTURE_SLOTS) {
    const candidate = record[slot]
    if (candidate instanceof THREE.Texture) {
      candidate.dispose()
    }
  }
  mat.dispose()
}

function disposeObjectSubtree(
  root: THREE.Object3D,
  skipMaterials?: ReadonlySet<THREE.Material>,
): void {
  const geometries = new Set<THREE.BufferGeometry>()
  const materials = new Set<THREE.Material>()

  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points) {
      if (obj.geometry) geometries.add(obj.geometry)
      const mats = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : []
      for (const m of mats) {
        if (m && !skipMaterials?.has(m)) materials.add(m)
      }
    }
  })

  for (const geom of geometries) geom.dispose()
  for (const mat of materials) disposeMaterialWithTextures(mat)
}

function resolveMeshPartName(
  mesh: THREE.Mesh,
  sceneRoot: THREE.Object3D,
  fallbackIndex: number,
  manifestParts?: Model3dPartDef[],
): string {
  let cursor: THREE.Object3D | null = mesh
  while (cursor && cursor !== sceneRoot) {
    const candidate = cursor.name.trim()
    if (candidate && candidate.toLowerCase() !== 'scene' && candidate.toLowerCase() !== 'root') {
      return candidate
    }
    cursor = cursor.parent
  }
  const fromManifest = manifestParts?.[fallbackIndex]?.name?.trim()
  if (fromManifest) return fromManifest
  return `part_${fallbackIndex + 1}`
}

function hasMeshAncestor(mesh: THREE.Mesh, stopAt: THREE.Object3D): boolean {
  let parent = mesh.parent
  while (parent && parent !== stopAt) {
    if (parent instanceof THREE.Mesh) return true
    parent = parent.parent
  }
  return false
}

function findExplodeCarrier(
  mesh: THREE.Mesh,
  stopAt: THREE.Object3D,
  recordByMesh: ReadonlyMap<THREE.Mesh, MeshRecord>,
): MeshRecord | undefined {
  let parent = mesh.parent
  while (parent && parent !== stopAt) {
    if (parent instanceof THREE.Mesh) {
      const rec = recordByMesh.get(parent)
      if (rec?.isExplodeTarget) return rec
    }
    parent = parent.parent
  }
  return undefined
}

function clearLoadedModel(sceneCtrl: SceneController): void {
  if (sceneCtrl.modelRoot) {
    const sharedSkip = new Set<THREE.Material>([sceneCtrl.xrayMaterial, sceneCtrl.wireMaterial])
    sceneCtrl.scene.remove(sceneCtrl.modelRoot)
    disposeObjectSubtree(sceneCtrl.modelRoot, sharedSkip)
    const disposedMats = new Set<THREE.Material>()
    for (const prev of sceneCtrl.meshRecords) {
      for (const snap of prev.shadedMaterials) {
        if (!disposedMats.has(snap.material)) {
          disposedMats.add(snap.material)
          disposeMaterialWithTextures(snap.material)
        }
      }
    }
    sceneCtrl.meshRecords = []
    sceneCtrl.explodeTargetCount = 0
    sceneCtrl.modelRoot = null
  }
  if (sceneCtrl.boundsHelper) {
    sceneCtrl.scene.remove(sceneCtrl.boundsHelper)
    disposeObjectSubtree(sceneCtrl.boundsHelper)
    sceneCtrl.boundsHelper = null
  }
  sceneCtrl.activePin = null
  sceneCtrl.pinGroup.visible = false
  sceneCtrl.measurePoints = []
  drawMeasure(sceneCtrl)
}

function countGeometryTriangles(geom: THREE.BufferGeometry): number {
  if (geom.index) {
    return Math.floor(geom.index.count / 3)
  }
  const pos = geom.getAttribute('position')
  return pos ? Math.floor(pos.count / 3) : 0
}

function readViewportTheme(container: HTMLElement | null) {
  const docEl = typeof document !== 'undefined' ? document.documentElement : null
  const isLight = docEl?.dataset?.theme === 'light'
  let bg = ''
  let border = ''
  let borderStrong = ''
  let accent = ''

  try {
    const target = container ?? docEl
    if (target && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const cs = window.getComputedStyle(target)
      bg = cs.getPropertyValue('--code-bg').trim()
      border = cs.getPropertyValue('--border').trim()
      borderStrong = cs.getPropertyValue('--border-strong').trim()
      accent = cs.getPropertyValue('--accent').trim()
    }
  } catch {
    /* ignore style read failures in headless or detached environments */
  }

  return {
    isLight,
    palette: resolveViewportThemePalette({ bg, border, borderStrong, accent, isLight }),
  }
}

/** Fetch a GLB with the session cookie and parse it without any further network access. */
async function fetchGltf(url: string, signal: AbortSignal): Promise<GLTF> {
  const res = await fetch(url, { credentials: 'same-origin', signal })
  if (!res.ok) {
    throw new Error(`Failed to fetch 3D model (HTTP ${res.status}).`)
  }
  const buffer = await res.arrayBuffer()
  signal.throwIfAborted()
  if (buffer.byteLength < 12) {
    throw new Error('3D model payload is empty or corrupt.')
  }

  // Enforce 100% offline parsing: reject any external or same-origin URI referenced inside a GLB.
  const loadingManager = new THREE.LoadingManager()
  loadingManager.setURLModifier((uri) => {
    if (!isAllowedGltfResourceUri(uri)) {
      throw new Error('Blocked external or same-origin URI inside 3D GLB asset.')
    }
    return uri
  })
  const loader = new GLTFLoader(loadingManager)
  return new Promise<GLTF>((resolve, reject) => {
    loader.parse(buffer, '', resolve, (err) => {
      const message =
        err instanceof Error
          ? err.message
          : err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
            ? err.message
            : 'Failed to parse 3D GLB model.'
      reject(new Error(message))
    })
  })
}

/** Where a picked point sits now, following its part when the model is exploded. */
function explodedPosition(ctrl: SceneController, picked: PickedPoint): THREE.Vector3 {
  const rec = picked.mesh ? ctrl.meshRecords.find((r) => r.mesh === picked.mesh) : undefined
  const out = picked.point.clone()
  if (rec) out.add((rec.explodeCarrier ?? rec).currentWorldDelta)
  return out
}

/** Redraw the measuring dots and line over the model. */
function drawMeasure(ctrl: SceneController): void {
  disposeObjectSubtree(ctrl.measureGroup)
  ctrl.measureGroup.clear()
  const color = ctrl.highlightColor
  const overlay = { color, depthTest: false }
  const points = ctrl.measurePoints.map((picked) => explodedPosition(ctrl, picked))
  for (const point of points) {
    const dot = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial(overlay))
    dot.position.copy(point)
    dot.scale.setScalar(Math.max(ctrl.modelRadius * 0.016, 0.25))
    dot.renderOrder = 10
    ctrl.measureGroup.add(dot)
  }
  if (points.length === 2) {
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(points),
      new THREE.LineBasicMaterial(overlay),
    )
    line.renderOrder = 10
    ctrl.measureGroup.add(line)
  }
}

/** Put each part where the unsaved edits or the played movement have it. */
function applyPose(ctrl: SceneController): void {
  for (const rec of ctrl.meshRecords) {
    const pose = ctrl.pose.get(rec.partName)
    if (!pose) {
      if (!rec.mesh.matrixAutoUpdate) {
        rec.mesh.matrixAutoUpdate = true
        rec.mesh.updateMatrixWorld(true)
      }
      continue
    }
    const delta = (rec.explodeCarrier ?? rec).currentWorldDelta
    rec.mesh.matrixAutoUpdate = false
    rec.mesh.matrix
      .copy(rec.parentWorldMatrixInv)
      .multiply(new THREE.Matrix4().makeTranslation(delta.x, delta.y, delta.z))
      .multiply(pose)
      .multiply(rec.home)
    rec.mesh.matrixWorldNeedsUpdate = true
    rec.mesh.updateMatrixWorld(true)
  }
}

function createThemedGrid(
  size: number,
  center: THREE.Vector3,
  floor: number,
  palette: ReturnType<typeof resolveViewportThemePalette>,
  isLight: boolean,
  up: 'y' | 'z',
): THREE.GridHelper {
  const gridSpan = Math.max(size * 2.4, 20)
  const primary = new THREE.Color()
  const secondary = new THREE.Color()
  setThreeColorSafe(primary, palette.gridPrimary, isLight ? 0xb8b8c2 : 0x4b4d58)
  setThreeColorSafe(secondary, palette.gridSecondary, isLight ? 0xdcdce0 : 0x2e2e35)
  const grid = new THREE.GridHelper(gridSpan, 16, primary, secondary)
  const yOffset = Math.max(size * 0.005, 0.02)
  if (up === 'z') {
    grid.rotation.x = Math.PI / 2
    grid.position.set(center.x, center.y, floor - yOffset)
  } else {
    grid.position.set(center.x, floor - yOffset, center.z)
  }
  const mats = Array.isArray(grid.material) ? grid.material : [grid.material]
  for (const m of mats) {
    m.transparent = true
    m.opacity = isLight ? 0.55 : 0.4
    m.depthWrite = false
  }
  return grid
}

export function Model3dViewer({
  manifest,
  glbUrl,
  previewImageUrl,
  editable = false,
  rebuilding = false,
  highlightAnchor = null,
  highlightAnchorNonce = 0,
  onRebuild,
  onRequestComment,
  onExportFormat,
  immersive = false,
  viewKey,
  compare = null,
  onSelectPart,
  onSaveEdits,
  onUnsavedChange,
  onAsk,
}: Model3dViewerProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const upAxis = model3dUpAxis(manifest)
  const controllerRef = useRef<SceneController | null>(null)
  const instanceId = useId()

  const [renderMode, setRenderMode] = useState<Model3dRenderMode>('shaded')
  const [activePreset, setActivePreset] = useState<Model3dCameraPreset>('iso')
  const [clipAxis, setClipAxis] = useState<Model3dClipAxis>('off')
  const [clipPercent, setClipPercent] = useState<number>(50)
  const [clipInvert, setClipInvert] = useState<boolean>(false)
  const [showBounds, setShowBounds] = useState<boolean>(false)
  const [explodePercent, setExplodePercent] = useState<number>(0)
  const [pinMode, setPinMode] = useState<boolean>(false)
  const [pinnedAnchor, setPinnedAnchor] = useState<Model3dPointAnchor | null>(null)
  const [refineNotice, setRefineNotice] = useState<string>('')

  const [measureMode, setMeasureMode] = useState(false)
  const [measureLabel, setMeasureLabel] = useState('')
  const [loadedParts, setLoadedParts] = useState<LoadedPart[]>([])
  const [hiddenParts, setHiddenParts] = useState<ReadonlySet<string>>(new Set())
  const [selectedPart, setSelectedPart] = useState<string | null>(null)
  const [panel, setPanel] = useState<'parts' | 'view' | 'edit' | 'move' | 'print' | 'wood' | null>(null)
  const [marks, setMarks] = useState<Model3dPrintReport['marks'] | null>(null)
  const [stepView, setStepView] = useState<Model3dStepView | null>(null)
  const [edits, setEdits] = useState<Model3dEdit[]>([])
  const [addedTarget, setAddedTarget] = useState('')
  const [editTargets, setEditTargets] = useState<EditTarget[]>([])
  const [editBase, setEditBase] = useState('')
  const [savingEdits, setSavingEdits] = useState(false)
  const [editError, setEditError] = useState('')
  const [jointValues, setJointValues] = useState<Record<string, number>>({})
  const [playing, setPlaying] = useState('')
  const [compareError, setCompareError] = useState('')

  const [loadingModel, setLoadingModel] = useState<boolean>(false)
  const [loadError, setLoadError] = useState<string>('')
  const [loadNonce, setLoadNonce] = useState<number>(0)
  const [webglFallbackReason, setWebglFallbackReason] = useState<string | null>(null)
  const [webglRetryNonce, setWebglRetryNonce] = useState<number>(0)

  const [computedBounds, setComputedBounds] = useState<Model3dBoundsMm | null>(null)
  const [computedTriangles, setComputedTriangles] = useState<number | null>(null)
  const [loadedPartCount, setLoadedPartCount] = useState<number>(0)
  const [clipCutReadout, setClipCutReadout] = useState<string>('')

  const parameters = manifest.source.parameters
  const [paramValues, setParamValues] = useState<Record<string, number>>(() =>
    initParameterValues(parameters),
  )
  const [rebuildError, setRebuildError] = useState<string>('')
  const [submittingRebuild, setSubmittingRebuild] = useState<boolean>(false)

  // Keep refs of current interactive states for imperative event handlers (pointer click / load completion).
  const pinModeRef = useRef(pinMode)
  pinModeRef.current = pinMode
  const renderModeRef = useRef(renderMode)
  renderModeRef.current = renderMode
  const clipAxisRef = useRef(clipAxis)
  clipAxisRef.current = clipAxis
  const clipPercentRef = useRef(clipPercent)
  clipPercentRef.current = clipPercent
  const clipInvertRef = useRef(clipInvert)
  clipInvertRef.current = clipInvert
  const showBoundsRef = useRef(showBounds)
  showBoundsRef.current = showBounds
  const explodePercentRef = useRef(explodePercent)
  explodePercentRef.current = explodePercent
  const manifestRef = useRef(manifest)
  manifestRef.current = manifest
  const measureModeRef = useRef(measureMode)
  measureModeRef.current = measureMode
  const viewKeyRef = useRef(viewKey)
  viewKeyRef.current = viewKey

  // Part choices belong to one model; they carry over to its next version by part name.
  useEffect(() => {
    setHiddenParts(new Set())
    setSelectedPart(null)
    setEdits([])
  }, [viewKey])

  // A new version has its own movements.
  useEffect(() => {
    setJointValues({})
    setPlaying('')
    setEditError('')
  }, [glbUrl])

  // Reset parameter slider state when the manifest's parameter definitions change (e.g. new version).
  const parameterSignature = useMemo(
    () =>
      JSON.stringify(
        (parameters ?? []).map((p) => [p.name, p.label, p.value, p.min, p.max, p.step, p.unit ?? '']),
      ),
    [parameters],
  )

  useEffect(() => {
    setParamValues(initParameterValues(parameters))
    setDrafts({})
    setRebuildError('')
  }, [parameterSignature])

  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const availableExports = useMemo(() => getAvailableModel3dExports(manifest), [manifest])
  const effectiveBounds = manifest.geometry.boundsMm ?? computedBounds
  const boundsLabel = useMemo(() => formatModel3dBoundsMm(effectiveBounds), [effectiveBounds])
  const effectiveTriangles = manifest.geometry.triangleCount ?? computedTriangles
  const trianglesLabel = useMemo(() => formatTriangleCount(effectiveTriangles), [effectiveTriangles])
  const engineLabel = useMemo(() => formatEngineLabel(manifest.source.engine), [manifest.source.engine])
  const paramsDirty = useMemo(
    () => areParametersDirty(parameters, paramValues),
    [parameters, paramValues],
  )
  const isRebuilding = rebuilding || submittingRebuild

  const applyThemeToScene = useCallback((ctrl: SceneController) => {
    const { isLight, palette } = readViewportTheme(viewportRef.current)
    const bgColor = new THREE.Color()
    setThreeColorSafe(bgColor, palette.background, isLight ? 0xf4f4f6 : 0x1b1b1f)
    ctrl.scene.background = bgColor

    ctrl.ambientLight.intensity = palette.ambientIntensity
    ctrl.keyLight.intensity = palette.keyIntensity
    ctrl.fillLight.intensity = palette.fillIntensity

    setThreeColorSafe(ctrl.xrayMaterial.color, palette.xrayTint, isLight ? 0x6b4bad : 0xc6abff)
    setThreeColorSafe(ctrl.wireMaterial.color, palette.accent, isLight ? 0x6b4bad : 0xc6abff)
    const pinMat = ctrl.pinMarker.material
    if (pinMat instanceof THREE.MeshStandardMaterial) {
      setThreeColorSafe(pinMat.color, palette.accent, isLight ? 0x6b4bad : 0xc6abff)
      setThreeColorSafe(pinMat.emissive, palette.accent, isLight ? 0x6b4bad : 0xc6abff)
    }
    const haloMat = ctrl.pinHalo.material
    if (haloMat instanceof THREE.MeshBasicMaterial) {
      setThreeColorSafe(haloMat.color, palette.accent, isLight ? 0x6b4bad : 0xc6abff)
    }

    if (ctrl.gridHelper) {
      ctrl.scene.remove(ctrl.gridHelper)
      disposeObjectSubtree(ctrl.gridHelper)
      const maxDim = Math.max(ctrl.modelSize.x, ctrl.modelSize.y, ctrl.modelSize.z, 10)
      const up = ctrl.camera.up.z === 1 ? 'z' : 'y'
      ctrl.gridHelper = createThemedGrid(maxDim, ctrl.modelCenter, ctrl.boundsMin[up], palette, isLight, up)
      ctrl.scene.add(ctrl.gridHelper)
    }
    if (ctrl.boundsHelper) {
      ctrl.scene.remove(ctrl.boundsHelper)
      disposeObjectSubtree(ctrl.boundsHelper)
      const boxColor = new THREE.Color()
      setThreeColorSafe(boxColor, palette.accent, isLight ? 0x6b4bad : 0xc6abff)
      ctrl.boundsHelper = new THREE.Box3Helper(
        new THREE.Box3(ctrl.boundsMin.clone(), ctrl.boundsMax.clone()),
        boxColor,
      )
      ctrl.scene.add(ctrl.boundsHelper)
    }
  }, [])

  const applyBoundsHelper = useCallback((ctrl: SceneController, visible: boolean) => {
    if (ctrl.boundsHelper) {
      ctrl.scene.remove(ctrl.boundsHelper)
      disposeObjectSubtree(ctrl.boundsHelper)
      ctrl.boundsHelper = null
    }
    if (!visible || !ctrl.modelRoot) return
    const { isLight, palette } = readViewportTheme(viewportRef.current)
    const boxColor = new THREE.Color()
    setThreeColorSafe(boxColor, palette.accent, isLight ? 0x6b4bad : 0xc6abff)
    ctrl.boundsHelper = new THREE.Box3Helper(
      new THREE.Box3(ctrl.boundsMin.clone(), ctrl.boundsMax.clone()),
      boxColor,
    )
    ctrl.scene.add(ctrl.boundsHelper)
  }, [])

  const applyRenderAndClipping = useCallback(
    (
      ctrl: SceneController,
      mode: Model3dRenderMode,
      axis: Model3dClipAxis,
      percent: number,
      invert = false,
    ) => {
      const params = computeClipPlaneParams({
        axis,
        normalizedPosition: percent / 100,
        boundsMin: { x: ctrl.boundsMin.x, y: ctrl.boundsMin.y, z: ctrl.boundsMin.z },
        boundsMax: { x: ctrl.boundsMax.x, y: ctrl.boundsMax.y, z: ctrl.boundsMax.z },
        invert,
      })

      const clipActive = params !== null
      if (params) {
        ctrl.clipPlane.set(
          new THREE.Vector3(params.normal.x, params.normal.y, params.normal.z),
          params.constant,
        )
        setClipCutReadout(
          `${params.axis.toUpperCase()} ${formatCoordMm(params.cutCoordMm)} mm${invert ? ' (flipped)' : ''}`,
        )
      } else {
        setClipCutReadout('')
      }

      const activePlanes = clipActive ? [ctrl.clipPlane] : []
      ctrl.xrayMaterial.clippingPlanes = activePlanes
      ctrl.xrayMaterial.needsUpdate = true
      ctrl.wireMaterial.clippingPlanes = activePlanes
      ctrl.wireMaterial.needsUpdate = true
      ctrl.ghostMaterial.clippingPlanes = activePlanes
      ctrl.ghostMaterial.needsUpdate = true

      for (const rec of ctrl.meshRecords) {
        const selected = rec.partName === ctrl.selectedPart || ctrl.stepParts.has(rec.partName)
        // The selected part stays solid, so it also stands out in wireframe and X-ray.
        if (mode === 'xray' && !selected) {
          rec.mesh.material = ctrl.xrayMaterial
        } else if (mode === 'wireframe' && !selected) {
          // Lit model materials draw near-black lines on a mesh without normals.
          rec.mesh.material = ctrl.wireMaterial
        } else {
          for (const snap of rec.shadedMaterials) {
            const mat = snap.material
            mat.transparent = snap.transparent
            mat.opacity = snap.opacity
            mat.depthWrite = snap.depthWrite
            mat.side = clipActive ? THREE.DoubleSide : snap.side
            mat.clippingPlanes = activePlanes
            if (mat instanceof THREE.MeshStandardMaterial) {
              if (selected) mat.emissive.copy(ctrl.highlightColor).multiplyScalar(0.45)
              else mat.emissive.setHex(snap.emissive)
            }
            mat.needsUpdate = true
          }
          rec.mesh.material = rec.isArrayMaterial
            ? rec.shadedMaterials.map((s) => s.material)
            : rec.shadedMaterials[0]!.material
        }
      }
    },
    [],
  )

  const applyExplode = useCallback((ctrl: SceneController, percent: number) => {
    const ratio = Math.max(0, Math.min(1, percent / 100))
    const centroid = { x: ctrl.modelCenter.x, y: ctrl.modelCenter.y, z: ctrl.modelCenter.z }

    for (const rec of ctrl.meshRecords) {
      if (!rec.isExplodeTarget) continue
      const delta = computeExplodeOffset({
        meshCenter: {
          x: rec.initialWorldCenter.x,
          y: rec.initialWorldCenter.y,
          z: rec.initialWorldCenter.z,
        },
        modelCentroid: centroid,
        modelRadius: ctrl.modelRadius,
        explodeRatio: ratio,
        partIndex: rec.explodeIndex,
        partCount: ctrl.explodeTargetCount,
      })
      rec.currentWorldDelta.set(delta.x, delta.y, delta.z)

      if (ratio === 0) {
        rec.mesh.position.copy(rec.initialLocalPosition)
      } else {
        const targetWorldPos = rec.initialWorldPosition.clone().add(rec.currentWorldDelta)
        targetWorldPos.applyMatrix4(rec.parentWorldMatrixInv)
        rec.mesh.position.copy(targetWorldPos)
      }
      rec.mesh.updateMatrixWorld(true)
    }
    if (ctrl.compareRoot) ctrl.compareRoot.visible = ratio === 0
    applyPose(ctrl)
    drawMeasure(ctrl)

    // Keep 3D pin glued to its pinned part when exploding/collapsing.
    if (ctrl.activePin) {
      const matched = ctrl.activePin.mesh
        ? ctrl.meshRecords.find((r) => r.mesh === ctrl.activePin?.mesh)
        : undefined
      const worldPos = ctrl.activePin.unexplodedWorldPoint.clone()
      if (matched) {
        worldPos.add((matched.explodeCarrier ?? matched).currentWorldDelta)
      }
      ctrl.activePin.markerWorldPoint.copy(worldPos)
      ctrl.pinGroup.position.copy(worldPos)
    }
  }, [])

  const applyCameraPreset = useCallback((ctrl: SceneController, preset: Model3dCameraPreset) => {
    const dom = ctrl.renderer.domElement
    const width = Math.max(dom.clientWidth || viewportRef.current?.clientWidth || 640, 1)
    const height = Math.max(dom.clientHeight || viewportRef.current?.clientHeight || 420, 1)
    const pose = computeCameraPresetPose({
      preset,
      center: { x: ctrl.modelCenter.x, y: ctrl.modelCenter.y, z: ctrl.modelCenter.z },
      size: { x: ctrl.modelSize.x, y: ctrl.modelSize.y, z: ctrl.modelSize.z },
      fovDeg: ctrl.camera.fov,
      aspect: width / height,
      up: ctrl.camera.up.z === 1 ? 'z' : 'y',
    })

    ctrl.camera.aspect = width / height
    ctrl.camera.near = pose.near
    ctrl.camera.far = pose.far
    ctrl.camera.position.set(pose.position.x, pose.position.y, pose.position.z)
    ctrl.camera.updateProjectionMatrix()

    ctrl.controls.target.set(pose.target.x, pose.target.y, pose.target.z)
    ctrl.controls.minDistance = pose.minDistance
    ctrl.controls.maxDistance = pose.maxDistance
    ctrl.controls.update()
  }, [])

  const clearPin = useCallback(() => {
    setPinnedAnchor(null)
    const ctrl = controllerRef.current
    if (ctrl) {
      ctrl.activePin = null
      ctrl.pinGroup.visible = false
    }
  }, [])

  const isWebglFallback = webglFallbackReason !== null

  // Mount & manage the Three.js WebGLRenderer, scene, controls, ResizeObserver, and theme sync.
  useEffect(() => {
    if (isWebglFallback) return
    const container = viewportRef.current
    if (!container) return
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      setWebglFallbackReason('3D WebGL rendering is unavailable in this environment.')
      return
    }

    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: false,
        powerPreference: 'default',
      })
      const gl = renderer.getContext()
      if (!gl || gl.isContextLost()) {
        renderer.dispose()
        throw new Error('WebGL context could not be initialized.')
      }
    } catch (err) {
      setWebglFallbackReason(
        err instanceof Error && err.message
          ? `WebGL unavailable: ${err.message}`
          : 'WebGL is unavailable on this browser or GPU.',
      )
      return
    }

    setWebglFallbackReason(null)

    renderer.localClippingEnabled = true
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.05
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))

    const initWidth = Math.max(container.clientWidth || 640, 1)
    const initHeight = Math.max(container.clientHeight || 420, 1)
    renderer.setSize(initWidth, initHeight, false)
    renderer.domElement.style.display = 'block'
    renderer.domElement.style.width = '100%'
    renderer.domElement.style.height = '100%'
    container.innerHTML = ''
    container.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(45, initWidth / initHeight, 0.1, 2000)
    camera.position.set(120, 96, 120)

    // OrbitControls reads the up axis when it is made, so set it first.
    camera.up.set(0, upAxis === 'z' ? 0 : 1, upAxis === 'z' ? 1 : 0)
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.screenSpacePanning = true
    controls.target.set(0, 0, 0)
    controls.update()

    // Studio CAD 3-point + hemisphere light rig
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.35)
    const hemiLight = new THREE.HemisphereLight(0xf6f8ff, 0x3b3d46, 0.55)
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.4)
    keyLight.position.set(120, 180, 150)
    const fillLight = new THREE.DirectionalLight(0xeef2ff, 0.7)
    fillLight.position.set(-140, 90, -100)
    const rimLight = new THREE.DirectionalLight(0xffffff, 0.35)
    rimLight.position.set(20, -120, -140)
    scene.add(ambientLight, hemiLight, keyLight, fillLight, rimLight)

    const { isLight, palette } = readViewportTheme(container)
    const xrayColor = new THREE.Color()
    setThreeColorSafe(xrayColor, palette.xrayTint, isLight ? 0x6b4bad : 0xc6abff)
    const xrayMaterial = new THREE.MeshStandardMaterial({
      color: xrayColor,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      side: THREE.DoubleSide,
      roughness: 0.4,
      metalness: 0.1,
    })

    // 3D Pin marker sphere + halo ring
    const pinColor = new THREE.Color()
    setThreeColorSafe(pinColor, palette.accent, isLight ? 0x6b4bad : 0xc6abff)
    const pinMarker = new THREE.Mesh(
      new THREE.SphereGeometry(1, 20, 16),
      new THREE.MeshStandardMaterial({
        color: pinColor,
        emissive: pinColor,
        emissiveIntensity: 0.35,
        roughness: 0.25,
        metalness: 0.1,
      }),
    )
    const pinHalo = new THREE.Mesh(
      new THREE.SphereGeometry(1.55, 16, 12),
      new THREE.MeshBasicMaterial({
        color: pinColor,
        transparent: true,
        opacity: 0.25,
        depthWrite: false,
      }),
    )
    const pinGroup = new THREE.Group()
    pinGroup.visible = false
    pinGroup.add(pinMarker, pinHalo)
    scene.add(pinGroup)

    const measureGroup = new THREE.Group()
    scene.add(measureGroup)
    const ghostMaterial = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
      side: THREE.DoubleSide,
      // Faces both versions share would otherwise flicker in stripes.
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    })

    const gridHelper = createThemedGrid(100, new THREE.Vector3(0, 0, 0), 0, palette, isLight, upAxis)
    scene.add(gridHelper)

    const wireMaterial = new THREE.MeshBasicMaterial({ wireframe: true })

    const ctrl: SceneController = {
      renderer,
      scene,
      camera,
      controls,
      ambientLight,
      hemiLight,
      keyLight,
      fillLight,
      rimLight,
      gridHelper,
      boundsHelper: null,
      modelRoot: null,
      meshRecords: [],
      xrayMaterial,
      wireMaterial,
      pinMarker,
      pinHalo,
      pinGroup,
      clipPlane: new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0),
      boundsMin: new THREE.Vector3(-50, 0, -50),
      boundsMax: new THREE.Vector3(50, 100, 50),
      modelCenter: new THREE.Vector3(0, 50, 0),
      modelSize: new THREE.Vector3(100, 100, 100),
      modelRadius: 86.6,
      explodeTargetCount: 0,
      activePin: null,
      selectedPart: null,
      stepParts: new Set(),
      markGroup: new THREE.Group(),
      highlightColor: pinColor.clone(),
      measurePoints: [],
      measureGroup,
      compareRoot: null,
      pose: new Map(),
      editGroup: new THREE.Group(),
      ghostMaterial,
      framedKey: null,
      rafId: 0,
      disposed: false,
    }
    scene.add(ctrl.editGroup, ctrl.markGroup)
    controllerRef.current = ctrl
    applyThemeToScene(ctrl)

    // Pointer click-to-pin (distinguish clean clicks from orbit drags)
    const raycaster = new THREE.Raycaster()
    const pointerNdc = new THREE.Vector2()
    let downX = 0
    let downY = 0
    let pointerActive = false

    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return
      pointerActive = true
      downX = event.clientX
      downY = event.clientY
    }

    const handlePointerUp = (event: PointerEvent) => {
      if (!pointerActive || event.button !== 0) return
      pointerActive = false
      if (ctrl.meshRecords.length === 0) return

      const moved = Math.hypot(event.clientX - downX, event.clientY - downY)
      const moveThreshold = event.pointerType === 'touch' ? 10 : 5
      if (moved > moveThreshold) return

      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      pointerNdc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1
      pointerNdc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1

      raycaster.setFromCamera(pointerNdc, camera)
      const targets = ctrl.meshRecords.map((r) => r.mesh)
      const hits = raycaster.intersectObjects(targets, false)

      const isClipping = clipAxisRef.current !== 'off'
      const validHit = hits.find((hit) => {
        if (!isClipping) return true
        return ctrl.clipPlane.distanceToPoint(hit.point) >= -1e-4
      })
      const matched = validHit ? ctrl.meshRecords.find((r) => r.mesh === validHit.object) : undefined
      if (!pinModeRef.current && !measureModeRef.current) {
        setSelectedPart(matched?.partName ?? null)
        return
      }
      if (!validHit) return
      const partName = matched?.partName ?? 'model'
      const unexplodedPoint = validHit.point.clone()
      if (matched) {
        unexplodedPoint.sub((matched.explodeCarrier ?? matched).currentWorldDelta)
      }

      if (measureModeRef.current) {
        const picked = { point: unexplodedPoint, mesh: matched?.mesh ?? null }
        // A third tap starts a new measurement.
        ctrl.measurePoints = ctrl.measurePoints.length === 1 ? [ctrl.measurePoints[0]!, picked] : [picked]
        drawMeasure(ctrl)
        const [a, b] = ctrl.measurePoints
        setMeasureLabel(a && b ? measureModel3dLabel(a.point, b.point) : '')
        return
      }

      const anchor = formatModel3dPointAnchor({
        partName,
        point: { x: unexplodedPoint.x, y: unexplodedPoint.y, z: unexplodedPoint.z },
        title: manifestRef.current.title,
      })

      const markerScale = Math.max(ctrl.modelRadius * 0.024, 0.35)
      ctrl.pinGroup.scale.setScalar(markerScale)
      ctrl.pinGroup.position.copy(validHit.point)
      ctrl.pinGroup.visible = true
      ctrl.activePin = {
        anchor,
        mesh: matched?.mesh ?? null,
        unexplodedWorldPoint: unexplodedPoint,
        markerWorldPoint: validHit.point.clone(),
      }
      setPinnedAnchor(anchor)
    }

    const handleContextLost = (event: Event) => {
      event.preventDefault()
      if (ctrl.rafId) {
        cancelAnimationFrame(ctrl.rafId)
        ctrl.rafId = 0
      }
      setWebglFallbackReason('WebGL rendering context was lost. Use the fallback view or retry below.')
    }

    renderer.domElement.addEventListener('pointerdown', handlePointerDown)
    renderer.domElement.addEventListener('pointerup', handlePointerUp)
    renderer.domElement.addEventListener('webglcontextlost', handleContextLost)

    // ResizeObserver for crisp layout transitions & pane resizing
    const handleResize = () => {
      if (ctrl.disposed) return
      const w = Math.max(container.clientWidth, 1)
      const h = Math.max(container.clientHeight, 1)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      renderer.setSize(w, h, false)
    }

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(handleResize) : null
    resizeObserver?.observe(container)

    const unsubscribeTheme = subscribeThemeChange(() => {
      if (!ctrl.disposed) applyThemeToScene(ctrl)
    })

    const renderLoop = () => {
      if (ctrl.disposed) return
      ctrl.rafId = requestAnimationFrame(renderLoop)
      if (typeof document !== 'undefined' && document.hidden) return
      controls.update()
      renderer.render(scene, camera)
    }
    ctrl.rafId = requestAnimationFrame(renderLoop)

    return () => {
      ctrl.disposed = true
      if (ctrl.rafId) cancelAnimationFrame(ctrl.rafId)
      unsubscribeTheme()
      resizeObserver?.disconnect()
      renderer.domElement.removeEventListener('pointerdown', handlePointerDown)
      renderer.domElement.removeEventListener('pointerup', handlePointerUp)
      renderer.domElement.removeEventListener('webglcontextlost', handleContextLost)
      controls.dispose()

      clearLoadedModel(ctrl)
      if (ctrl.gridHelper) {
        scene.remove(ctrl.gridHelper)
        disposeObjectSubtree(ctrl.gridHelper)
      }
      scene.remove(ctrl.pinGroup)
      disposeObjectSubtree(ctrl.pinGroup)
      disposeObjectSubtree(ctrl.measureGroup)
      disposeObjectSubtree(ctrl.editGroup)
      disposeObjectSubtree(ctrl.markGroup)
      ctrl.ghostMaterial.dispose()
      ctrl.xrayMaterial.dispose()
      ctrl.wireMaterial.dispose()

      renderer.dispose()
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement)
      }
      if (controllerRef.current === ctrl) {
        controllerRef.current = null
      }
    }
  }, [applyThemeToScene, isWebglFallback, webglRetryNonce, upAxis])

  // Fetch & parse `.glb` via authenticated same-origin fetch + offline GLTFLoader.parse
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || isWebglFallback) return
    if (!glbUrl?.trim()) {
      clearLoadedModel(ctrl)
      setComputedBounds(null)
      setComputedTriangles(null)
      setLoadedPartCount(0)
      setPinnedAnchor(null)
      setLoadError('No 3D geometry URL is available for this artifact.')
      setLoadingModel(false)
      return
    }

    const activeCtrl: SceneController = ctrl
    const abortController = new AbortController()
    setLoadingModel(true)
    setLoadError('')
    setMeasureLabel('')
    clearPin()

    async function loadGlb(sceneCtrl: SceneController) {
      try {
        const gltf = await fetchGltf(glbUrl, abortController.signal)

        if (abortController.signal.aborted || sceneCtrl.disposed) {
          disposeObjectSubtree(gltf.scene)
          return
        }

        // Clean up any previous loaded model without disposing shared xrayMaterial
        clearLoadedModel(sceneCtrl)

        const modelRoot = new THREE.Group()
        modelRoot.add(gltf.scene)
        sceneCtrl.scene.add(modelRoot)
        modelRoot.updateMatrixWorld(true)

        const rawBox = new THREE.Box3().setFromObject(modelRoot)
        if (rawBox.isEmpty()) {
          rawBox.set(new THREE.Vector3(-10, -10, -10), new THREE.Vector3(10, 10, 10))
        }
        const size = rawBox.getSize(new THREE.Vector3())
        const center = rawBox.getCenter(new THREE.Vector3())
        const radius = Math.max(size.length() * 0.5, 0.5)

        sceneCtrl.modelRoot = modelRoot
        sceneCtrl.boundsMin.copy(rawBox.min)
        sceneCtrl.boundsMax.copy(rawBox.max)
        sceneCtrl.modelCenter.copy(center)
        sceneCtrl.modelSize.copy(size)
        sceneCtrl.modelRadius = radius

        // Snapshot meshes, cloned shaded materials, initial positions, and triangle counts
        const records: MeshRecord[] = []
        const recordByMesh = new Map<THREE.Mesh, MeshRecord>()
        let totalTriangles = 0
        let explodeIndexCounter = 0
        const parts = new Map<string, { color: string; box: THREE.Box3 }>()

        gltf.scene.traverse((obj) => {
          if (!(obj instanceof THREE.Mesh)) return
          totalTriangles += countGeometryTriangles(obj.geometry)

          const isArrayMat = Array.isArray(obj.material)
          const rawMats = isArrayMat
            ? (obj.material as THREE.Material[])
            : obj.material
              ? [obj.material]
              : [new THREE.MeshStandardMaterial({ color: 0xb4b8c4, roughness: 0.45, metalness: 0.15 })]

          const partName = resolveMeshPartName(
            obj,
            gltf.scene,
            records.length,
            manifestRef.current.geometry.parts,
          )
          const known = parts.get(partName)
          const partIndex = known ? [...parts.keys()].indexOf(partName) : parts.size
          let swatch = ''

          const shadedMaterials: OriginalMaterialSnapshot[] = rawMats.map((orig) => {
            const cloned = orig.clone()
            if (cloned instanceof THREE.MeshStandardMaterial) {
              if (isUncolouredGltfMaterial(cloned)) {
                cloned.color.setHex(model3dPartColor(partIndex))
                cloned.metalness = 0.1
                cloned.roughness = 0.6
              }
              swatch ||= `#${cloned.color.getHexString()}`
            }
            const wireframe = 'wireframe' in cloned ? Boolean((cloned as THREE.MeshStandardMaterial).wireframe) : false
            return {
              material: cloned,
              wireframe,
              transparent: cloned.transparent,
              opacity: cloned.opacity,
              depthWrite: cloned.depthWrite,
              side: cloned.side,
              emissive: cloned instanceof THREE.MeshStandardMaterial ? cloned.emissive.getHex() : 0,
            }
          })

          // Replace mesh's original material references with our owned clones (dispose originals cleanly)
          obj.material = isArrayMat ? shadedMaterials.map((s) => s.material) : shadedMaterials[0]!.material
          for (const orig of rawMats) {
            orig.dispose()
          }

          const meshBox = new THREE.Box3().setFromObject(obj)
          const meshWorldCenter = meshBox.isEmpty()
            ? obj.getWorldPosition(new THREE.Vector3())
            : meshBox.getCenter(new THREE.Vector3())
          const initialWorldPosition = obj.getWorldPosition(new THREE.Vector3())
          const parentWorldMatrixInv = obj.parent
            ? obj.parent.matrixWorld.clone().invert()
            : new THREE.Matrix4()

          const explodeTarget = !hasMeshAncestor(obj, gltf.scene)
          const explodeIdx = explodeTarget ? explodeIndexCounter++ : -1
          const explodeCarrier = explodeTarget
            ? undefined
            : findExplodeCarrier(obj, gltf.scene, recordByMesh)

          const part = known ?? { color: swatch, box: new THREE.Box3() }
          part.box.union(meshBox)
          parts.set(partName, part)

          const record: MeshRecord = {
            mesh: obj,
            partName,
            isArrayMaterial: isArrayMat,
            shadedMaterials,
            initialLocalPosition: obj.position.clone(),
            initialWorldPosition,
            initialWorldCenter: meshWorldCenter,
            parentWorldMatrixInv,
            isExplodeTarget: explodeTarget,
            explodeIndex: explodeIdx,
            explodeCarrier,
            currentWorldDelta: new THREE.Vector3(),
            home: obj.matrixWorld.clone(),
          }
          records.push(record)
          recordByMesh.set(obj, record)
        })

        sceneCtrl.meshRecords = records
        sceneCtrl.explodeTargetCount = explodeIndexCounter

        // Reposition studio lights proportionally to model scale so lighting works from 5mm to 5m
        const lightScale = Math.max(radius * 2.5, 20)
        sceneCtrl.keyLight.position.set(
          center.x + lightScale * 0.9,
          center.y + lightScale * 1.35,
          center.z + lightScale * 1.1,
        )
        sceneCtrl.fillLight.position.set(
          center.x - lightScale * 1.1,
          center.y + lightScale * 0.7,
          center.z - lightScale * 0.8,
        )
        sceneCtrl.rimLight.position.set(
          center.x + lightScale * 0.2,
          center.y - lightScale * 0.9,
          center.z - lightScale * 1.0,
        )

        // Rebuild reference grid for the loaded model footprint
        applyThemeToScene(sceneCtrl)

        // Apply active view controls and frame camera cleanly
        applyExplode(sceneCtrl, explodePercentRef.current)
        applyRenderAndClipping(
          sceneCtrl,
          renderModeRef.current,
          clipAxisRef.current,
          clipPercentRef.current,
          clipInvertRef.current,
        )
        applyBoundsHelper(sceneCtrl, showBoundsRef.current)
        const key = viewKeyRef.current
        if (key && sceneCtrl.framedKey === key) {
          // A new version of the same model: keep the view, only widen the depth and zoom limits.
          const pose = computeCameraPresetPose({
            preset: 'iso',
            center,
            size,
            fovDeg: sceneCtrl.camera.fov,
            aspect: sceneCtrl.camera.aspect,
          })
          sceneCtrl.camera.near = pose.near
          sceneCtrl.camera.far = pose.far
          sceneCtrl.camera.updateProjectionMatrix()
          sceneCtrl.controls.minDistance = pose.minDistance
          sceneCtrl.controls.maxDistance = pose.maxDistance
        } else {
          applyCameraPreset(sceneCtrl, 'iso')
          setActivePreset('iso')
          sceneCtrl.framedKey = key ?? null
        }

        // Node names lose characters such as dots. The declared sizes are exact; the drawn mesh is not.
        const declared = new Map(
          (manifestRef.current.geometry.parts ?? []).map((p) => [THREE.PropertyBinding.sanitizeNodeName(p.id), p]),
        )
        setLoadedParts(
          [...parts].map(([name, part]) => {
            const extent = part.box.getSize(new THREE.Vector3())
            return {
              name,
              label: declared.get(name)?.name ?? name,
              color: part.color,
              boundsLabel: formatModel3dBoundsMm(declared.get(name)?.boundsMm ?? { x: extent.x, y: extent.y, z: extent.z }),
            }
          }),
        )

        setComputedBounds({ x: size.x, y: size.y, z: size.z })
        setComputedTriangles(totalTriangles)
        setLoadedPartCount(records.length)
        setLoadingModel(false)
      } catch (err) {
        if (abortController.signal.aborted) return
        clearLoadedModel(sceneCtrl)
        setComputedBounds(null)
        setComputedTriangles(null)
        setLoadedPartCount(0)
        setLoadedParts([])
        setPinnedAnchor(null)
        setLoadError(err instanceof Error ? err.message : 'Failed to load 3D model.')
        setLoadingModel(false)
      }
    }

    void loadGlb(activeCtrl)
    return () => {
      abortController.abort()
    }
  }, [
    glbUrl,
    loadNonce,
    isWebglFallback,
    webglRetryNonce,
    applyCameraPreset,
    applyExplode,
    applyRenderAndClipping,
    applyBoundsHelper,
    applyThemeToScene,
    clearPin,
  ])

  // Synchronize render mode & clipping plane updates immediately
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || ctrl.disposed) return
    applyRenderAndClipping(ctrl, renderMode, clipAxis, clipPercent, clipInvert)
  }, [renderMode, clipAxis, clipPercent, clipInvert, applyRenderAndClipping])

  // Synchronize 3D bounding box wireframe helper immediately
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || ctrl.disposed) return
    applyBoundsHelper(ctrl, showBounds)
  }, [showBounds, loadedPartCount, applyBoundsHelper])

  // Highlight the selected part and leave hidden parts out of drawing and picking.
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || ctrl.disposed) return
    ctrl.selectedPart = selectedPart
    const names = (ids: string[]) => new Set(ids.map((id) => THREE.PropertyBinding.sanitizeNodeName(id)))
    const shown = stepView && names(stepView.shown)
    ctrl.stepParts = names(stepView?.current ?? [])
    // Layers, unlike `visible`, do not take child meshes with them and are skipped by the raycaster.
    for (const rec of ctrl.meshRecords) {
      const hidden = hiddenParts.has(rec.partName) || (shown ? !shown.has(rec.partName) : false)
      rec.mesh.layers.set(hidden ? 1 : 0)
    }
    applyRenderAndClipping(
      ctrl,
      renderModeRef.current,
      clipAxisRef.current,
      clipPercentRef.current,
      clipInvertRef.current,
    )
  }, [selectedPart, hiddenParts, stepView, loadedParts, applyRenderAndClipping])

  // Draw where the print check found something, over the model as it was modelled.
  const shownMarks = panel === 'print' && edits.length === 0 && explodePercent === 0 ? marks : null
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || ctrl.disposed || !shownMarks) return
    const css = getComputedStyle(document.documentElement)
    const colour = (token: string, fallback: number) => {
      const out = new THREE.Color()
      setThreeColorSafe(out, css.getPropertyValue(token).trim(), fallback)
      return out
    }
    const shape = (points: number[]) =>
      new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(points, 3))
    const surface = (points: number[], color: THREE.Color) => {
      if (points.length === 0) return
      // Lit, so a marked piece keeps its shape.
      const geometry = shape(points)
      geometry.computeVertexNormals()
      const material = new THREE.MeshStandardMaterial({
        color,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      })
      ctrl.markGroup.add(new THREE.Mesh(geometry, material))
    }
    surface(shownMarks.floating, ctrl.highlightColor)
    surface(shownMarks.overhang, colour('--warn', 0xf5c14d))
    if (shownMarks.thin.length > 0) {
      const dots = new THREE.PointsMaterial({
        color: colour('--danger', 0xff6b6b),
        size: 5 * ctrl.renderer.getPixelRatio(),
        sizeAttenuation: false,
        depthTest: false,
      })
      ctrl.markGroup.add(new THREE.Points(shape(shownMarks.thin), dots))
    }
    return () => {
      disposeObjectSubtree(ctrl.markGroup)
      ctrl.markGroup.clear()
    }
  }, [shownMarks, webglRetryNonce, upAxis])

  // The checks describe the model as it was modelled, so put it back that way.
  function openMakePanel(next: 'print' | 'wood') {
    setPanel((prev) => (prev === next ? null : next))
    setExplodePercent(0)
    setPlaying('')
    setJointValues({})
  }
  const partLabel = useCallback(
    (id: string) => manifest.geometry.parts?.find((p) => p.id === id)?.name ?? id,
    [manifest.geometry.parts],
  )

  // Draw the compared version see-through over the current one.
  const compareUrl = compare?.glbUrl ?? ''
  useEffect(() => {
    const ctrl = controllerRef.current
    setCompareError('')
    if (!ctrl || !compareUrl) return
    const abort = new AbortController()
    let added: THREE.Group | null = null
    fetchGltf(compareUrl, abort.signal)
      .then((gltf) => {
        if (abort.signal.aborted || ctrl.disposed) {
          disposeObjectSubtree(gltf.scene)
          return
        }
        setThreeColorSafe(
          ctrl.ghostMaterial.color,
          getComputedStyle(document.documentElement).getPropertyValue('--warn').trim(),
          0xf5c14d,
        )
        gltf.scene.traverse((obj) => {
          if (!(obj instanceof THREE.Mesh)) return
          for (const mat of [obj.material].flat()) mat.dispose()
          obj.material = ctrl.ghostMaterial
        })
        added = gltf.scene
        added.visible = explodePercentRef.current === 0
        ctrl.compareRoot = added
        ctrl.scene.add(added)
      })
      .catch((err: unknown) => {
        if (!abort.signal.aborted) {
          setCompareError(err instanceof Error ? err.message : 'Failed to load the other version.')
        }
      })
    return () => {
      abort.abort()
      if (!added) return
      ctrl.scene.remove(added)
      disposeObjectSubtree(added, new Set([ctrl.ghostMaterial]))
      if (ctrl.compareRoot === added) ctrl.compareRoot = null
    }
  }, [compareUrl, upAxis, webglRetryNonce, isWebglFallback])

  // Synchronize exploded assembly slider immediately
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || ctrl.disposed) return
    applyExplode(ctrl, explodePercent)
  }, [explodePercent, applyExplode])

  const joints = manifest.geometry.joints
  // Unsaved edits can move a joint, so movement waits until they are saved or dropped.
  const playable = edits.length === 0 ? joints : undefined

  // Preview the unsaved edits, or the movement being played.
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || ctrl.disposed) return
    const declared = manifestRef.current.geometry.parts ?? []
    const viewerName = (id: string) =>
      ctrl.meshRecords.find((r) => r.partName === id || r.partName === THREE.PropertyBinding.sanitizeNodeName(id))?.partName
    const meshes = new Map<string, PoseMesh[]>()
    for (const part of declared) {
      const name = viewerName(part.id)
      const found = ctrl.meshRecords.filter((r) => r.partName === name).map((r) => ({ geometry: r.mesh.geometry, world: r.home }))
      if (found.length > 0) meshes.set(part.id, found)
    }
    const { matrices, added } = editPose(edits, meshes)

    ctrl.pose = new Map()
    for (const [id, matrix] of matrices) {
      const name = viewerName(id)
      if (name && !added.has(id)) ctrl.pose.set(name, matrix)
    }
    playable?.forEach((joint, i) => {
      const value = jointValues[String(i)]
      if (!value) return
      const moved = jointMatrix(joint, value)
      for (const id of joint.parts) {
        const name = viewerName(id)
        if (name) ctrl.pose.set(name, moved.clone().multiply(ctrl.pose.get(name) ?? new THREE.Matrix4()))
      }
    })
    applyPose(ctrl)

    disposeObjectSubtree(ctrl.editGroup)
    ctrl.editGroup.clear()
    const draw = (geometry: THREE.BufferGeometry, matrix: THREE.Matrix4, color: THREE.ColorRepresentation, opacity: number) => {
      const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, transparent: opacity < 1, opacity, depthTest: opacity === 1 }))
      mesh.matrixAutoUpdate = false
      mesh.matrix.copy(matrix)
      ctrl.editGroup.add(mesh)
    }
    for (const [id, made] of added) {
      for (const { geometry, world } of made) {
        draw(geometry, (matrices.get(id) ?? new THREE.Matrix4()).clone().multiply(world), ctrl.highlightColor, 1)
      }
    }
    const all = new Map([...meshes, ...added])
    const targets: EditTarget[] = [...all].map(([id, found]) => {
      const box = poseBox(found, matrices.get(id) ?? new THREE.Matrix4())
      const part = declared.find((p) => p.id === id)
      const reshaped = edits.some((e) => (e.op === 'rotate' || e.op === 'resize') && e.part === id)
      const exact = reshaped ? undefined : part?.boundsMm
      return {
        id,
        label: part?.name ?? id,
        size: exact ? [exact.x, exact.y, exact.z] : box.getSize(new THREE.Vector3()).toArray(),
        centre: box.getCenter(new THREE.Vector3()).toArray(),
      }
    })
    setEditTargets(targets)
    for (const edit of edits) {
      if (edit.op !== 'hole') continue
      const size = targets.find((t) => t.id === edit.part)?.size
      if (!size) continue
      const i = 'xyz'.indexOf(edit.axis)
      const at = new THREE.Vector3(...edit.at)
      const length = edit.depth || Math.hypot(...size) * 1.2
      if (edit.depth) {
        const part = targets.find((t) => t.id === edit.part)!
        at.setComponent(i, part.centre[i]! + size[i]! / 2 - edit.depth / 2)
      }
      // A cylinder is made along Y.
      const geometry = new THREE.CylinderGeometry(edit.diameter / 2, edit.diameter / 2, length, 32)
      if (edit.axis === 'x') geometry.rotateZ(Math.PI / 2)
      if (edit.axis === 'z') geometry.rotateX(Math.PI / 2)
      const danger = getComputedStyle(document.documentElement).getPropertyValue('--warn').trim()
      draw(geometry, new THREE.Matrix4().setPosition(at), danger || 0xf5c14d, 0.55)
    }
  }, [edits, jointValues, playable, loadedParts])

  // Sweep the played movement from one end to the other and back.
  useEffect(() => {
    const joint = playing ? playable?.[Number(playing)] : undefined
    if (!joint) return
    const span = joint.max - joint.min
    let frame = 0
    let start: number | null = null
    const tick = (now: number) => {
      start ??= now
      // 0 is the modelled pose, so start there.
      const phase = ((now - start) / 2500 + -joint.min / span) % 2
      setJointValues({ [playing]: joint.min + span * (phase > 1 ? 2 - phase : phase) })
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, playable])

  // Measured points belong to the pose they were picked in.
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl) return
    ctrl.measurePoints = []
    drawMeasure(ctrl)
    setMeasureLabel('')
  }, [jointValues])

  const unsaved = edits.length > 0
  useEffect(() => {
    onUnsavedChange?.(unsaved)
  }, [unsaved, onUnsavedChange])
  useEffect(() => () => onUnsavedChange?.(false), [onUnsavedChange])

  function changeEdits(next: Model3dEdit[]) {
    if (edits.length === 0) setEditBase(glbUrl)
    setEdits(next)
    setEditError('')
    setJointValues({})
    setPlaying('')
    setExplodePercent(0)
    clearMeasure()
  }

  async function saveEdits() {
    if (!onSaveEdits || savingEdits) return
    setSavingEdits(true)
    setEditError('')
    try {
      await onSaveEdits(edits)
      setEdits([])
      setAddedTarget('')
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Could not save the changes.')
    } finally {
      setSavingEdits(false)
    }
  }

  const canPin3d = Boolean(onRequestComment || onAsk)

  // Clear pin mode if commenting/asking is unavailable (e.g. read-only share link)
  useEffect(() => {
    if (!canPin3d && pinMode) {
      setPinMode(false)
    }
  }, [canPin3d, pinMode])

  // Focus & highlight a comment's `part:<name>@x,y,z` pin when requested by parent
  const lastAppliedHighlightRef = useRef<string>('')
  useEffect(() => {
    if (!highlightAnchor) {
      lastAppliedHighlightRef.current = ''
      return
    }
    const ctrl = controllerRef.current
    if (!ctrl || ctrl.disposed || loadedPartCount === 0) return
    const key = `${highlightAnchor}#${highlightAnchorNonce}`
    if (lastAppliedHighlightRef.current === key) return
    const parsed = parseModel3dPointAnchor(highlightAnchor)
    if (!parsed) return
    lastAppliedHighlightRef.current = key

    const matched = ctrl.meshRecords.find(
      (r) =>
        sanitizeModel3dPartName(r.partName) === parsed.partName ||
        r.partName === parsed.partName,
    )
    const unexplodedPoint = new THREE.Vector3(parsed.point.x, parsed.point.y, parsed.point.z)
    const worldPos = unexplodedPoint.clone()
    if (matched) {
      worldPos.add((matched.explodeCarrier ?? matched).currentWorldDelta)
    }

    const anchor = formatModel3dPointAnchor({
      partName: matched?.partName ?? parsed.partName,
      point: parsed.point,
      title: manifestRef.current.title,
    })

    const markerScale = Math.max(ctrl.modelRadius * 0.024, 0.35)
    ctrl.pinGroup.scale.setScalar(markerScale)
    ctrl.pinGroup.position.copy(worldPos)
    ctrl.pinGroup.visible = true
    ctrl.activePin = {
      anchor,
      mesh: matched?.mesh ?? null,
      unexplodedWorldPoint: unexplodedPoint,
      markerWorldPoint: worldPos.clone(),
    }
    ctrl.controls.target.copy(worldPos)
    ctrl.controls.update()
    setPinnedAnchor(anchor)
  }, [highlightAnchor, highlightAnchorNonce, loadedPartCount])

  function handleCameraPreset(preset: Model3dCameraPreset) {
    setActivePreset(preset)
    const ctrl = controllerRef.current
    if (ctrl && !ctrl.disposed) {
      applyCameraPreset(ctrl, preset)
    }
  }

  function handleClipAxisChange(nextAxis: Model3dClipAxis) {
    setClipAxis(nextAxis)
    if (nextAxis !== 'off' && clipAxis === 'off') {
      setClipPercent(50)
    }
  }

  function commitDraft(param: Model3dParameterDef, current: number) {
    const text = drafts[param.name]
    if (text === undefined) return
    updateParameter(param, commitParameterDraft(param, text, current))
  }

  function updateParameter(param: Model3dParameterDef, rawValue: number) {
    setDrafts(({ [param.name]: _done, ...rest }) => rest)
    const clamped = clampParameterValue(param, rawValue)
    setParamValues((prev) => ({ ...prev, [param.name]: clamped }))
    setRebuildError('')
  }

  async function handleRebuildSubmit() {
    if (!onRebuild || !editable || isRebuilding) return
    setSubmittingRebuild(true)
    setRebuildError('')
    try {
      await onRebuild({ ...paramValues })
    } catch (err) {
      setRebuildError(err instanceof Error ? err.message : 'Failed to rebuild 3D model.')
    } finally {
      setSubmittingRebuild(false)
    }
  }

  async function handleAskRefineModel() {
    const prompt = buildModel3dRefinePrompt({
      title: manifest.title || '3D Model',
      parameters,
      values: paramValues,
      selectedPart: selectedRow?.label ?? null,
      boundsLabel,
    })
    const status = await dispatchArtifactAskAgent(prompt, onAsk)
    setRefineNotice(
      status === 'sent'
        ? 'Refinement prompt added to chat.'
        : status === 'copied'
          ? 'Refinement prompt copied — paste into chat.'
          : 'Refinement prompt ready for chat.',
    )
  }

  async function handleAskAboutPin() {
    if (!pinnedAnchor) return
    const prompt = `Refine the 3D model "${manifest.title || '3D Model'}" at ${pinnedAnchor.anchorRef} (${pinnedAnchor.anchorQuote}): `
    const status = await dispatchArtifactAskAgent(prompt, onAsk)
    setRefineNotice(
      status === 'sent'
        ? 'Pinned 3D coordinate added to chat.'
        : status === 'copied'
          ? 'Pinned 3D coordinate copied — paste into chat.'
          : 'Pinned 3D coordinate ready.',
    )
  }

  const exportDropdown =
    onExportFormat && availableExports.length > 0 ? (
      <DropdownMenu
        align="end"
        ariaLabel="Export 3D model formats"
        trigger={
          <Button variant="secondary" size="sm">
            <Icon name="download" size={14} />
            Export ▾
          </Button>
        }
      >
        <DropdownMenuLabel>Download format</DropdownMenuLabel>
        {availableExports.map((opt) => (
          <DropdownMenuItem key={opt.format} onClick={() => onExportFormat(opt.format)}>
            {opt.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenu>
    ) : null

  const partsList = manifest.geometry.parts ?? []
  const displayPartCount = Math.max(partsList.length, loadedPartCount)

  const partRows = loadedParts.length
    ? loadedParts
    : (manifest.geometry.parts ?? []).map((part) => ({
        name: part.id,
        label: part.name,
        color: '',
        boundsLabel: formatModel3dBoundsMm(part.boundsMm),
      }))
  const selectedRow = loadedParts.find((part) => part.name === selectedPart)

  const selectedLabel = selectedRow?.label
  const selectedSize = selectedRow?.boundsLabel ?? null
  useEffect(() => {
    if (selectedPart) setAddedTarget('')
  }, [selectedPart])
  useEffect(() => {
    onSelectPart?.(selectedLabel ? { label: selectedLabel, size: selectedSize } : null)
  }, [selectedLabel, selectedSize, onSelectPart])

  function toggleHidden(name: string) {
    setHiddenParts((prev) => {
      const next = new Set(prev)
      if (!next.delete(name)) next.add(name)
      return next
    })
  }

  function clearMeasure() {
    const ctrl = controllerRef.current
    if (ctrl) {
      ctrl.measurePoints = []
      drawMeasure(ctrl)
    }
    setMeasureLabel('')
  }

  function toggleMeasure() {
    if (measureMode) clearMeasure()
    setMeasureMode((prev) => !prev)
    setPinMode(false)
  }

  const toolButtons = (
    <>
      {!webglFallbackReason ? (
        <>
          <Button
            variant={showBounds ? 'tonal' : 'secondary'}
            size="sm"
            aria-pressed={showBounds}
            onClick={() => setShowBounds((prev) => !prev)}
            title="Show 3D bounding box wireframe and dimensions"
          >
            <Icon name="grid" size={14} />
            Bounds
          </Button>
          <Button variant={measureMode ? 'tonal' : 'secondary'} size="sm" aria-pressed={measureMode} onClick={toggleMeasure}>
            <Icon name="sliders" size={14} />
            Measure
          </Button>
        </>
      ) : null}
      {!webglFallbackReason && canPin3d ? (
        <Button
          variant={pinMode ? 'tonal' : 'secondary'}
          size="sm"
          aria-pressed={pinMode}
          onClick={() => {
            setPinMode((prev) => !prev)
            setMeasureMode(false)
          }}
          title="Click any surface on the 3D model to pin a coordinate for comments or agent refinement"
        >
          <Icon name="message" size={14} />
          {pinMode ? 'Pin comment (Active)' : 'Pin comment'}
        </Button>
      ) : null}
      {exportDropdown}
    </>
  )

  const cameraRow = !webglFallbackReason ? (
        <div className="interactive-app-toolbar">
          <ButtonGroup aria-label="Camera presets">
            {CAMERA_PRESETS.map((preset) => (
              <Button
                key={preset.id}
                variant={activePreset === preset.id && preset.id !== 'fit' ? 'tonal' : 'secondary'}
                size="sm"
                onClick={() => handleCameraPreset(preset.id)}
              >
                {preset.label}
              </Button>
            ))}
          </ButtonGroup>

          <ButtonGroup aria-label="Render mode" style={{ marginLeft: 'auto' }}>
            {RENDER_MODES.map((mode) => (
              <Button
                key={mode.id}
                variant={renderMode === mode.id ? 'tonal' : 'secondary'}
                size="sm"
                aria-pressed={renderMode === mode.id}
                onClick={() => setRenderMode(mode.id)}
              >
                {mode.label}
              </Button>
            ))}
          </ButtonGroup>
        </div>
      ) : null
  const sliderStrip = !webglFallbackReason ? (
        <div className="model3d-controls-strip">
          <div className="model3d-control-group">
            <label htmlFor={`${instanceId}-clip-axis`} className="muted small" style={{ flex: 'none' }}>
              Section
            </label>
            <Select
              id={`${instanceId}-clip-axis`}
              aria-label="Cross-section axis"
              value={clipAxis}
              onChange={(e) => handleClipAxisChange(e.target.value as Model3dClipAxis)}
              style={{
                width: 'auto',
                minWidth: '84px',
                paddingTop: '5px',
                paddingBottom: '5px',
                fontSize: '13px',
              }}
            >
              <option value="off">Off</option>
              <option value="x">X axis</option>
              <option value="y">Y axis</option>
              <option value="z">Z axis</option>
            </Select>
            {clipAxis !== 'off' ? (
              <>
                <input
                  type="range"
                  className="model3d-range"
                  aria-label="Cross-section plane position"
                  min={0}
                  max={100}
                  step={1}
                  value={clipPercent}
                  onChange={(e) => setClipPercent(Number(e.target.value))}
                />
                <Button
                  variant={clipInvert ? 'tonal' : 'ghost'}
                  size="sm"
                  aria-pressed={clipInvert}
                  onClick={() => setClipInvert((prev) => !prev)}
                  title="Flip cutaway side"
                >
                  Flip
                </Button>
                {clipCutReadout ? <Tag tone="neutral">{clipCutReadout}</Tag> : null}
              </>
            ) : null}
          </div>

          <div className="model3d-control-group">
            <label htmlFor={`${instanceId}-explode-range`} className="muted small" style={{ flex: 'none' }}>
              Explode
            </label>
            <input
              id={`${instanceId}-explode-range`}
              type="range"
              className="model3d-range"
              aria-label="Exploded assembly view percentage"
              min={0}
              max={100}
              step={1}
              value={explodePercent}
              onChange={(e) => setExplodePercent(Number(e.target.value))}
            />
            <Tag tone="neutral">{explodePercent}%</Tag>
          </div>
        </div>
      ) : null
  const parameterCard = parameters && parameters.length > 0 ? (
        <SectionCard
          title="Parameters"
          description={
            editable
              ? 'Adjust dimensions and click Rebuild to generate an updated 3D version.'
              : 'Read-only parameter values for this model version.'
          }
          layer="02"
          actions={
            <ButtonGroup>
              {paramsDirty && editable ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isRebuilding}
                  onClick={() => {
                    setParamValues(initParameterValues(parameters))
                    setRebuildError('')
                  }}
                >
                  Reset
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                disabled={isRebuilding}
                onClick={() => void handleAskRefineModel()}
              >
                <Icon name="sparkles" size={14} />
                Ask agent to refine
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!editable || isRebuilding || !onRebuild}
                onClick={() => void handleRebuildSubmit()}
              >
                {isRebuilding ? 'Rebuilding…' : 'Rebuild'}
              </Button>
            </ButtonGroup>
          }
        >
          {rebuildError ? <Banner tone="danger">{rebuildError}</Banner> : null}

          <FieldGrid minColWidth={220}>
            {parameters.map((param) => {
              const currentValue = paramValues[param.name] ?? param.value
              const inputId = `${instanceId}-param-${param.name}`
              const unitSuffix = param.unit ? ` ${param.unit}` : ''
              return (
                <Field
                  key={param.name}
                  htmlFor={inputId}
                  label={`${param.label} (${param.min}–${param.max}${unitSuffix})`}
                >
                  <div className="row" style={{ alignItems: 'center' }}>
                    <input
                      id={inputId}
                      type="range"
                      className="model3d-range"
                      min={param.min}
                      max={param.max}
                      step={param.step > 0 ? param.step : 1}
                      value={currentValue}
                      disabled={!editable || isRebuilding}
                      onChange={(e) => updateParameter(param, Number(e.target.value))}
                      style={editable && !isRebuilding ? undefined : { cursor: 'not-allowed' }}
                    />
                    <Input
                      type="number"
                      className="model3d-param-number"
                      aria-label={`${param.label} value`}
                      min={param.min}
                      max={param.max}
                      step={param.step > 0 ? param.step : 1}
                      value={drafts[param.name] ?? currentValue}
                      disabled={!editable || isRebuilding}
                      onChange={(e) => setDrafts((all) => ({ ...all, [param.name]: e.target.value }))}
                      onBlur={() => commitDraft(param, currentValue)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitDraft(param, currentValue)
                      }}
                    />
                    {param.unit ? (
                      <span className="muted small" style={{ flex: 'none' }}>
                        {param.unit}
                      </span>
                    ) : null}
                  </div>
                </Field>
              )
            })}
          </FieldGrid>
        </SectionCard>
      ) : null

  const partsPanel =
    !webglFallbackReason && partRows.length > 0 ? (
      <div className="model3d-parts" role="group" aria-label="Parts">
        <div className="model3d-parts-head">
          <span className="muted small">
            Parts ({partRows.length}){hiddenParts.size > 0 ? `, ${hiddenParts.size} hidden` : ''}
          </span>
          {hiddenParts.size > 0 ? (
            <Button variant="ghost" size="sm" onClick={() => setHiddenParts(new Set())}>
              Show all
            </Button>
          ) : null}
        </div>
        {partRows.map((part) => {
          const hidden = hiddenParts.has(part.name)
          return (
            <ListRow
              key={part.name}
              active={selectedPart === part.name}
              ariaCurrent={selectedPart === part.name ? 'true' : undefined}
              onClick={() => setSelectedPart((prev) => (prev === part.name ? null : part.name))}
              trailing={
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`${hidden ? 'Show' : 'Hide'} ${part.label}`}
                  onClick={() => toggleHidden(part.name)}
                >
                  {hidden ? 'Show' : 'Hide'}
                </Button>
              }
            >
              <span className="model3d-part">
                {part.color ? (
                  <span className="model3d-swatch" style={{ background: part.color }} aria-hidden="true" />
                ) : null}
                <span className="model3d-part-text">
                  <span className={hidden ? 'muted' : undefined}>{part.label}</span>
                  {part.boundsLabel ? <span className="muted small">{part.boundsLabel}</span> : null}
                </span>
              </span>
            </ListRow>
          )
        })}
      </div>
    ) : null

  const selectedId = (manifest.geometry.parts ?? []).find(
    (p) => selectedPart !== null && (p.id === selectedPart || THREE.PropertyBinding.sanitizeNodeName(p.id) === selectedPart),
  )?.id
  const editTarget = addedTarget || selectedId || ''

  function chooseTarget(id: string) {
    const isNew = !(manifest.geometry.parts ?? []).some((p) => p.id === id)
    setAddedTarget(id && isNew ? id : '')
    setSelectedPart(!id || isNew ? null : THREE.PropertyBinding.sanitizeNodeName(id))
  }

  const controls = immersive ? null : (
    <>
      {partsPanel}
      {parameterCard}
    </>
  )

  const readouts = webglFallbackReason ? null : (
    <>
      {measureMode ? (
        <Banner
          tone="accent"
          role="status"
          action={
            measureLabel ? (
              <Button variant="ghost" size="sm" onClick={clearMeasure}>
                Clear
              </Button>
            ) : undefined
          }
        >
          {measureLabel ? `Distance ${measureLabel}` : 'Tap two points on the model to measure between them.'}
        </Banner>
      ) : null}
      {selectedRow ? (
        <div className="document-selection-bar" role="status">
          <Tag tone="accent">{selectedRow.label}</Tag>
          {selectedRow.boundsLabel ? <span className="muted small">{selectedRow.boundsLabel}</span> : null}
          <ButtonGroup align="end" style={{ marginLeft: 'auto' }}>
            <Button variant="ghost" size="sm" onClick={() => toggleHidden(selectedRow.name)}>
              {hiddenParts.has(selectedRow.name) ? 'Show' : 'Hide'}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setSelectedPart(null)}>
              Clear
            </Button>
          </ButtonGroup>
        </div>
      ) : null}
      {compare ? (
        <div className="model3d-compare" role="region" aria-label={`Compared with ${compare.label}`}>
          <span className="small">The see-through shape is {compare.label}.</span>
          {compare.changes.length > 0 ? (
            <ul className="small">
              {compare.changes.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : (
            <span className="muted small">No change in size, parts or settings.</span>
          )}
          {compareError ? <Banner tone="danger">{compareError}</Banner> : null}
        </div>
      ) : null}
    </>
  )

  return (
    <div className={immersive ? 'interactive-app-view model3d-immersive' : 'interactive-app-view'} aria-label={`3D model viewer: ${manifest.title}`}>
      {immersive ? (
        <div className="interactive-app-toolbar">
          {!webglFallbackReason && partRows.length > 0 ? (
            <Button
              variant={panel === 'parts' ? 'tonal' : 'secondary'}
              size="sm"
              aria-expanded={panel === 'parts'}
              onClick={() => setPanel((prev) => (prev === 'parts' ? null : 'parts'))}
            >
              Parts ({partRows.length})
            </Button>
          ) : null}
          {!webglFallbackReason ? (
            <Button
              variant={panel === 'view' ? 'tonal' : 'secondary'}
              size="sm"
              aria-expanded={panel === 'view'}
              onClick={() => setPanel((prev) => (prev === 'view' ? null : 'view'))}
            >
              {parameters?.length ? 'View and sizes' : 'View'}
            </Button>
          ) : null}
          {!webglFallbackReason && onSaveEdits ? (
            <Button
              variant={panel === 'edit' ? 'tonal' : 'secondary'}
              size="sm"
              aria-expanded={panel === 'edit'}
              onClick={() => setPanel((prev) => (prev === 'edit' ? null : 'edit'))}
            >
              {unsaved ? `Edit (${edits.length} unsaved)` : 'Edit'}
            </Button>
          ) : null}
          {!webglFallbackReason && joints?.length ? (
            <Button
              variant={panel === 'move' ? 'tonal' : 'secondary'}
              size="sm"
              aria-expanded={panel === 'move'}
              onClick={() => setPanel((prev) => (prev === 'move' ? null : 'move'))}
            >
              Movement ({joints.length})
            </Button>
          ) : null}
          {!webglFallbackReason ? (
            <>
              <Button variant={panel === 'print' ? 'tonal' : 'secondary'} size="sm" aria-expanded={panel === 'print'} onClick={() => openMakePanel('print')}>
                3D print
              </Button>
              <Button variant={panel === 'wood' ? 'tonal' : 'secondary'} size="sm" aria-expanded={panel === 'wood'} onClick={() => openMakePanel('wood')}>
                Woodwork
              </Button>
            </>
          ) : null}
          {toolButtons}
        </div>
      ) : (
        <>
          <div className="interactive-app-toolbar">
            <Tag tone="accent">{engineLabel}</Tag>
            {boundsLabel ? <Tag tone="neutral" title="Bounding box dimensions (X × Y × Z)">{boundsLabel}</Tag> : null}
            {trianglesLabel ? <Tag tone="neutral">{trianglesLabel}</Tag> : null}
            {displayPartCount > 1 ? <Tag tone="neutral">{displayPartCount} parts</Tag> : null}
            <ButtonGroup align="end" style={{ marginLeft: 'auto' }}>
              {toolButtons}
            </ButtonGroup>
          </div>
          {cameraRow}
          {sliderStrip}
        </>
      )}

      {/* Active 3D pin anchor bar (same pattern as DocumentView) */}
      {pinnedAnchor ? (
        <div className="document-selection-bar" role="region" aria-label="Pinned 3D model point">
          <Tag tone="accent">{pinnedAnchor.anchorRef}</Tag>
          <span className="muted small document-selection-quote">{pinnedAnchor.anchorQuote}</span>
          <ButtonGroup align="end" style={{ marginLeft: 'auto' }}>
            {onRequestComment ? (
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  onRequestComment(pinnedAnchor)
                }}
              >
                Comment on pin
              </Button>
            ) : null}
            {onAsk ? (
              <Button
                variant={onRequestComment ? 'secondary' : 'primary'}
                size="sm"
                onClick={() => void handleAskAboutPin()}
              >
                <Icon name="sparkles" size={14} />
                Ask agent about pin
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" onClick={clearPin}>
              Clear
            </Button>
          </ButtonGroup>
        </div>
      ) : pinMode && canPin3d && !webglFallbackReason ? (
        <Banner tone="accent">
          Click any face on the 3D model to place a coordinate pin. Drag to orbit normally.
        </Banner>
      ) : null}

      {refineNotice ? (
        <Banner tone="ok" role="status">
          {refineNotice}
        </Banner>
      ) : null}

      {readouts}
      {unsaved && editBase !== glbUrl ? (
        <Banner tone="warn">The model changed while you were editing. Check your changes before saving.</Banner>
      ) : null}

      {/* Load error callout */}
      {loadError && !webglFallbackReason ? (
        <Banner
          tone="danger"
          action={
            <Button variant="secondary" size="sm" onClick={() => setLoadNonce((n) => n + 1)}>
              Retry
            </Button>
          }
        >
          {loadError}
        </Banner>
      ) : null}

      {/* Interactive WebGL viewport OR graceful WebGL fallback card */}
      {webglFallbackReason ? (
        <SectionCard
          title={manifest.title || '3D Model'}
          description="Interactive 3D rendering is unavailable on this device. Summary metadata, preview, and CAD downloads remain available."
          layer="02"
          actions={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setWebglFallbackReason(null)
                setWebglRetryNonce((n) => n + 1)
              }}
            >
              Retry 3D view
            </Button>
          }
        >
          <Banner tone="warn">{webglFallbackReason}</Banner>

          {previewImageUrl ? (
            <div className="model3d-fallback-preview">
              <img
                src={previewImageUrl}
                alt={`Preview of ${manifest.title}`}
                className="artifacts-svg-img"
                style={{ maxHeight: '296px' }}
              />
            </div>
          ) : (
            <EmptyState
              title="No preview image attached"
              description="Export the CAD file below or open this artifact in a WebGL-capable browser to inspect the interactive 3D mesh."
            />
          )}

          {partsList.length > 0 ? (
            <div className="stack">
              <span className="muted small">Parts ({partsList.length})</span>
              <div style={{ border: '1px solid var(--border)', background: 'var(--layer-01)' }}>
                {partsList.map((part) => {
                  const partDim = formatModel3dBoundsMm(part.boundsMm)
                  return (
                    <ListRow
                      key={part.id}
                      trailing={partDim ? <Tag tone="neutral">{partDim}</Tag> : undefined}
                    >
                      <span>{part.name}</span>
                    </ListRow>
                  )
                })}
              </div>
            </div>
          ) : null}

          {onExportFormat && availableExports.length > 0 ? (
            <ButtonGroup>
              {availableExports.map((opt) => (
                <Button
                  key={opt.format}
                  variant="secondary"
                  size="sm"
                  onClick={() => onExportFormat(opt.format)}
                >
                  Download {opt.label}
                </Button>
              ))}
            </ButtonGroup>
          ) : null}
        </SectionCard>
      ) : (
        <div className="model3d-stage">
        <div
          className="model3d-viewport"
          style={{
            cursor: pinMode || measureMode ? 'crosshair' : 'grab',
            touchAction: 'none',
          }}
        >
          <div
            ref={viewportRef}
            style={{ width: '100%', height: '100%' }}
            aria-label="Interactive 3D canvas"
          />
          {!loadingModel && !loadError ? (
            <>
              <div className="model3d-hud-top" aria-hidden="true">
                <span className="model3d-hud-chip">
                  {RENDER_MODES.find((m) => m.id === renderMode)?.label ?? 'Shaded'}
                </span>
                {clipCutReadout ? (
                  <span className="model3d-hud-chip model3d-hud-chip-accent">
                    Cut {clipCutReadout}
                  </span>
                ) : null}
                {explodePercent > 0 ? (
                  <span className="model3d-hud-chip model3d-hud-chip-accent">
                    Explode {explodePercent}%
                  </span>
                ) : null}
              </div>
              {(showBounds || immersive) && boundsLabel ? (
                <div className="model3d-hud-bottom" aria-hidden="true">
                  <span className="model3d-hud-chip model3d-hud-chip-accent">
                    {boundsLabel}
                  </span>
                  {selectedRow?.boundsLabel ? (
                    <span className="model3d-hud-chip">
                      {selectedRow.label}: {selectedRow.boundsLabel}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
          {loadingModel ? (
            <div role="status" className="model3d-studio-loading">
              <StatusDot state="working" pulse size="sm" />
              Loading 3D geometry…
            </div>
          ) : null}
        </div>
        {immersive && panel ? (
          <div className="model3d-drawer">
            {panel === 'parts' ? (
              partsPanel
            ) : (panel === 'print' || panel === 'wood') && edits.length > 0 ? (
              <Banner tone="warn">Save your changes first. The checks read the saved model.</Banner>
            ) : panel === 'print' ? (
              <Model3dPrintPanel
                glbUrl={glbUrl}
                up={upAxis}
                label={partLabel}
                formats={availableExports.map((o) => o.format)}
                onExport={onExportFormat}
                onMarks={setMarks}
                onAsk={onAsk}
              />
            ) : panel === 'wood' ? (
              <Model3dWoodPanel
                glbUrl={glbUrl}
                up={upAxis}
                label={partLabel}
                steps={manifest.geometry.steps}
                onStep={setStepView}
                onAsk={onAsk}
              />
            ) : panel === 'edit' && onSaveEdits ? (
              <Model3dEditPanel
                targets={editTargets}
                target={editTarget}
                onTarget={chooseTarget}
                edits={edits}
                onChange={changeEdits}
                onSave={() => void saveEdits()}
                saving={savingEdits}
                error={editError}
              />
            ) : panel === 'move' ? (
              playable ? (
                <Model3dMovementPanel
                  joints={playable}
                  values={jointValues}
                  playing={playing}
                  onValue={(name, value) => {
                    setPlaying('')
                    setJointValues((prev) => ({ ...prev, [name]: value }))
                  }}
                  onPlay={(name) => {
                    // Stop leaves the part where it is; Play starts from the modelled pose.
                    if (playing !== name) setJointValues({})
                    setPlaying(playing === name ? '' : name)
                  }}
                />
              ) : (
                <span className="muted small">Save or discard your changes to play the movement.</span>
              )
            ) : (
              <>
                <div className="interactive-app-toolbar">
                  <Tag tone="accent">{engineLabel}</Tag>
                  {boundsLabel ? <Tag tone="neutral">{boundsLabel}</Tag> : null}
                  {trianglesLabel ? <Tag tone="neutral">{trianglesLabel}</Tag> : null}
                </div>
                {cameraRow}
                {sliderStrip}
                {parameterCard}
              </>
            )}
          </div>
        ) : null}
        </div>
      )}

      {controls}
    </div>
  )
}

export default Model3dViewer
