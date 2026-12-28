import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js'
import {
  areParametersDirty,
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
  Input,
  ListRow,
  SectionCard,
  Select,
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
}

interface OriginalMaterialSnapshot {
  material: THREE.Material
  wireframe: boolean
  transparent: boolean
  opacity: number
  depthWrite: boolean
  side: THREE.Side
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
  sceneCtrl.activePin = null
  sceneCtrl.pinGroup.visible = false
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
}: Model3dViewerProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const upAxis = model3dUpAxis(manifest)
  const controllerRef = useRef<SceneController | null>(null)
  const instanceId = useId()

  const [renderMode, setRenderMode] = useState<Model3dRenderMode>('shaded')
  const [activePreset, setActivePreset] = useState<Model3dCameraPreset>('iso')
  const [clipAxis, setClipAxis] = useState<Model3dClipAxis>('off')
  const [clipPercent, setClipPercent] = useState<number>(50)
  const [explodePercent, setExplodePercent] = useState<number>(0)
  const [pinMode, setPinMode] = useState<boolean>(false)
  const [pinnedAnchor, setPinnedAnchor] = useState<Model3dPointAnchor | null>(null)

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
  const explodePercentRef = useRef(explodePercent)
  explodePercentRef.current = explodePercent
  const manifestRef = useRef(manifest)
  manifestRef.current = manifest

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
  }, [])

  const applyRenderAndClipping = useCallback(
    (ctrl: SceneController, mode: Model3dRenderMode, axis: Model3dClipAxis, percent: number) => {
      const params = computeClipPlaneParams({
        axis,
        normalizedPosition: percent / 100,
        boundsMin: { x: ctrl.boundsMin.x, y: ctrl.boundsMin.y, z: ctrl.boundsMin.z },
        boundsMax: { x: ctrl.boundsMax.x, y: ctrl.boundsMax.y, z: ctrl.boundsMax.z },
      })

      const clipActive = params !== null
      if (params) {
        ctrl.clipPlane.set(
          new THREE.Vector3(params.normal.x, params.normal.y, params.normal.z),
          params.constant,
        )
        setClipCutReadout(`${params.axis.toUpperCase()} ${formatCoordMm(params.cutCoordMm)} mm`)
      } else {
        setClipCutReadout('')
      }

      const activePlanes = clipActive ? [ctrl.clipPlane] : []
      ctrl.xrayMaterial.clippingPlanes = activePlanes
      ctrl.xrayMaterial.needsUpdate = true
      ctrl.wireMaterial.clippingPlanes = activePlanes
      ctrl.wireMaterial.needsUpdate = true

      for (const rec of ctrl.meshRecords) {
        if (mode === 'xray') {
          rec.mesh.material = ctrl.xrayMaterial
        } else if (mode === 'wireframe') {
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
      rafId: 0,
      disposed: false,
    }
    controllerRef.current = ctrl
    applyThemeToScene(ctrl)

    // Pointer click-to-pin (distinguish clean clicks from orbit drags)
    const raycaster = new THREE.Raycaster()
    const pointerNdc = new THREE.Vector2()
    let downX = 0
    let downY = 0
    let pointerActive = false

    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || !pinModeRef.current) return
      pointerActive = true
      downX = event.clientX
      downY = event.clientY
    }

    const handlePointerUp = (event: PointerEvent) => {
      if (!pointerActive || event.button !== 0) return
      pointerActive = false
      if (!pinModeRef.current || ctrl.meshRecords.length === 0) return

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
      if (!validHit) return

      const matched = ctrl.meshRecords.find((r) => r.mesh === validHit.object)
      const partName = matched?.partName ?? 'model'
      const unexplodedPoint = validHit.point.clone()
      if (matched) {
        unexplodedPoint.sub((matched.explodeCarrier ?? matched).currentWorldDelta)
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
    clearPin()

    async function loadGlb(sceneCtrl: SceneController) {
      try {
        const res = await fetch(glbUrl, {
          credentials: 'same-origin',
          signal: abortController.signal,
        })
        if (!res.ok) {
          throw new Error(`Failed to fetch 3D model (HTTP ${res.status}).`)
        }
        const buffer = await res.arrayBuffer()
        if (abortController.signal.aborted) return
        if (buffer.byteLength < 12) {
          throw new Error('3D model payload is empty or corrupt.')
        }

        // Enforce 100% offline parsing: reject any external or same-origin URI referenced inside a GLB.
        const loadingManager = new THREE.LoadingManager()
        loadingManager.setURLModifier((url) => {
          if (!isAllowedGltfResourceUri(url)) {
            throw new Error('Blocked external or same-origin URI inside 3D GLB asset.')
          }
          return url
        })
        const loader = new GLTFLoader(loadingManager)
        const gltf = await new Promise<GLTF>((resolve, reject) => {
          loader.parse(
            buffer,
            '',
            resolve,
            (err) => {
              const message =
                err instanceof Error
                  ? err.message
                  : err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
                    ? err.message
                    : 'Failed to parse 3D GLB model.'
              reject(new Error(message))
            },
          )
        })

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

        gltf.scene.traverse((obj) => {
          if (!(obj instanceof THREE.Mesh)) return
          totalTriangles += countGeometryTriangles(obj.geometry)

          const isArrayMat = Array.isArray(obj.material)
          const rawMats = isArrayMat
            ? (obj.material as THREE.Material[])
            : obj.material
              ? [obj.material]
              : [new THREE.MeshStandardMaterial({ color: 0xb4b8c4, roughness: 0.45, metalness: 0.15 })]

          const shadedMaterials: OriginalMaterialSnapshot[] = rawMats.map((orig) => {
            const cloned = orig.clone()
            const wireframe = 'wireframe' in cloned ? Boolean((cloned as THREE.MeshStandardMaterial).wireframe) : false
            return {
              material: cloned,
              wireframe,
              transparent: cloned.transparent,
              opacity: cloned.opacity,
              depthWrite: cloned.depthWrite,
              side: cloned.side,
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

          const record: MeshRecord = {
            mesh: obj,
            partName: resolveMeshPartName(
              obj,
              gltf.scene,
              records.length,
              manifestRef.current.geometry.parts,
            ),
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
        applyRenderAndClipping(sceneCtrl, renderModeRef.current, clipAxisRef.current, clipPercentRef.current)
        applyCameraPreset(sceneCtrl, 'iso')
        setActivePreset('iso')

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
    applyThemeToScene,
    clearPin,
  ])

  // Synchronize render mode & clipping plane updates immediately
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || ctrl.disposed) return
    applyRenderAndClipping(ctrl, renderMode, clipAxis, clipPercent)
  }, [renderMode, clipAxis, clipPercent, applyRenderAndClipping])

  // Synchronize exploded assembly slider immediately
  useEffect(() => {
    const ctrl = controllerRef.current
    if (!ctrl || ctrl.disposed) return
    applyExplode(ctrl, explodePercent)
  }, [explodePercent, applyExplode])

  // Clear pin mode if commenting is disabled (e.g. read-only share link)
  useEffect(() => {
    if (!onRequestComment && pinMode) {
      setPinMode(false)
    }
  }, [onRequestComment, pinMode])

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

  const exportDropdown =
    onExportFormat && availableExports.length > 0 ? (
      <DropdownMenu
        align="end"
        ariaLabel="Export 3D model formats"
        trigger={
          <Button variant="secondary" size="sm">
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

  return (
    <div className="interactive-app-view" aria-label={`3D model viewer: ${manifest.title}`}>
      {/* Primary metadata & action toolbar */}
      <div className="interactive-app-toolbar">
        <Tag tone="accent">{engineLabel}</Tag>
        {boundsLabel ? <Tag tone="neutral" title="Bounding box dimensions (X × Y × Z)">{boundsLabel}</Tag> : null}
        {trianglesLabel ? <Tag tone="neutral">{trianglesLabel}</Tag> : null}
        {displayPartCount > 1 ? <Tag tone="neutral">{displayPartCount} parts</Tag> : null}

        <ButtonGroup align="end" style={{ marginLeft: 'auto' }}>
          {!webglFallbackReason && onRequestComment ? (
            <Button
              variant={pinMode ? 'tonal' : 'secondary'}
              size="sm"
              aria-pressed={pinMode}
              onClick={() => setPinMode((prev) => !prev)}
              title="Click any surface on the 3D model to pin a coordinate for comments"
            >
              {pinMode ? 'Pin comment (Active)' : 'Pin comment'}
            </Button>
          ) : null}
          {exportDropdown}
        </ButtonGroup>
      </div>

      {/* Camera presets & render mode toolbar (hidden in WebGL fallback) */}
      {!webglFallbackReason ? (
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
      ) : null}

      {/* Cross-section & exploded assembly sliders */}
      {!webglFallbackReason ? (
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
      ) : null}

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
            <Button variant="ghost" size="sm" onClick={clearPin}>
              Clear
            </Button>
          </ButtonGroup>
        </div>
      ) : pinMode && onRequestComment && !webglFallbackReason ? (
        <Banner tone="accent">
          Click any face on the 3D model to place a coordinate pin for a comment. Drag to orbit normally.
        </Banner>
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
        <div
          className="model3d-viewport"
          style={{
            cursor: pinMode ? 'crosshair' : 'grab',
            touchAction: 'none',
          }}
        >
          <div
            ref={viewportRef}
            style={{ width: '100%', height: '100%' }}
            aria-label="Interactive 3D canvas"
          />
          {loadingModel ? (
            <div
              role="status"
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'var(--code-bg)',
                color: 'var(--muted)',
                fontSize: '13px',
                pointerEvents: 'none',
              }}
            >
              Loading 3D geometry…
            </div>
          ) : null}
        </div>
      )}

      {/* Parametric controls drawer / section */}
      {parameters && parameters.length > 0 ? (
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
      ) : null}
    </div>
  )
}

export default Model3dViewer
