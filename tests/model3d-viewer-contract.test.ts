import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
  type Model3dManifestLike,
  type Model3dParameterDef,
} from '../apps/web/src/model3d-helpers.ts'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))
const VIEWER_PATH = join(PROJECT_ROOT, 'apps/web/src/components/Model3dViewer.tsx')
const HELPERS_PATH = join(PROJECT_ROOT, 'apps/web/src/model3d-helpers.ts')
const RICH_VIEWS_PATH = join(PROJECT_ROOT, 'apps/web/src/components/RichArtifactViews.tsx')
const API_PATH = join(PROJECT_ROOT, 'apps/web/src/api.ts')
const WEB_PKG_PATH = join(PROJECT_ROOT, 'apps/web/package.json')

test('formatModel3dPointAnchor formats part:<partName>@x,y,z rounded to 1 decimal mm', () => {
  const anchor = formatModel3dPointAnchor({
    partName: 'Top Flange @ Main',
    point: { x: 12.34, y: -0.04, z: 45.678 },
    title: 'Mounting Bracket',
  })

  assert.equal(anchor.anchorKind, 'model3d_point')
  assert.equal(anchor.anchorRef, 'part:Top_Flange_Main@12.3,0.0,45.7')
  assert.match(anchor.anchorQuote, /Mounting Bracket/)
  assert.match(anchor.anchorQuote, /\(12\.3, 0\.0, 45\.7\) mm/)

  // Blank/punctuation-only part names fall back cleanly to "model"
  const fallback = formatModel3dPointAnchor({
    partName: '   @@@  ',
    point: { x: -3.26, y: Number.NaN, z: 0 },
  })
  assert.equal(fallback.anchorRef, 'part:model@-3.3,0.0,0.0')
  assert.equal(sanitizeModel3dPartName(''), 'model')
  assert.equal(formatCoordMm(-0), '0.0')

  // Round-trip parsing for comment jump-to-pin
  assert.deepEqual(parseModel3dPointAnchor(anchor.anchorRef), {
    partName: 'Top_Flange_Main',
    point: { x: 12.3, y: 0, z: 45.7 },
  })
  assert.deepEqual(parseModel3dPointAnchor(fallback.anchorRef), {
    partName: 'model',
    point: { x: -3.3, y: 0, z: 0 },
  })
  assert.equal(parseModel3dPointAnchor(''), null)
  assert.equal(parseModel3dPointAnchor('B2:D4'), null)
  assert.equal(parseModel3dPointAnchor('part:cube@1,2'), null)
  assert.equal(parseModel3dPointAnchor('part:@1,2,3'), null)
})

test('isAllowedGltfResourceUri permits only blob: and data: URIs (offline security guard)', () => {
  assert.equal(isAllowedGltfResourceUri('blob:http://localhost:8787/abc-123'), true)
  assert.equal(isAllowedGltfResourceUri('data:image/png;base64,AAAA'), true)
  assert.equal(isAllowedGltfResourceUri('  DATA:application/octet-stream;base64,AA== '), true)

  assert.equal(isAllowedGltfResourceUri('https://attacker.tld/beacon.png'), false)
  assert.equal(isAllowedGltfResourceUri('http://127.0.0.1:8787/api/secrets'), false)
  assert.equal(isAllowedGltfResourceUri('//attacker.tld/img.png'), false)
  assert.equal(isAllowedGltfResourceUri('/api/artifacts/123/blobs/456'), false)
  assert.equal(isAllowedGltfResourceUri('textures/diffuse.png'), false)
  assert.equal(isAllowedGltfResourceUri('file:///etc/passwd'), false)
  assert.equal(isAllowedGltfResourceUri(''), false)
})

test('computeExplodeOffset returns zero at 0% and expands radially outward monotonically', () => {
  const centroid = { x: 10, y: 20, z: 30 }
  const meshCenter = { x: 20, y: 20, z: 30 }

  // Zero ratio -> exact zero offset
  assert.deepEqual(
    computeExplodeOffset({
      meshCenter,
      modelCentroid: centroid,
      modelRadius: 50,
      explodeRatio: 0,
      partIndex: 1,
      partCount: 3,
    }),
    { x: 0, y: 0, z: 0 },
  )

  // Single-part assembly does not shift off center
  assert.deepEqual(
    computeExplodeOffset({
      meshCenter,
      modelCentroid: centroid,
      modelRadius: 50,
      explodeRatio: 1,
      partIndex: 0,
      partCount: 1,
    }),
    { x: 0, y: 0, z: 0 },
  )

  // Radial direction (+X) grows monotonically from 50% to 100%
  const half = computeExplodeOffset({
    meshCenter,
    modelCentroid: centroid,
    modelRadius: 50,
    explodeRatio: 0.5,
    partIndex: 1,
    partCount: 4,
  })
  const full = computeExplodeOffset({
    meshCenter,
    modelCentroid: centroid,
    modelRadius: 50,
    explodeRatio: 1,
    partIndex: 1,
    partCount: 4,
  })
  assert.ok(half.x > 0 && Math.abs(half.y) < 1e-9 && Math.abs(half.z) < 1e-9)
  assert.ok(Math.abs(full.x - half.x * 2) < 1e-6)

  // Concentric parts (meshCenter === modelCentroid) anchor index 0 and separate index >= 1
  const core = computeExplodeOffset({
    meshCenter: centroid,
    modelCentroid: centroid,
    modelRadius: 40,
    explodeRatio: 1,
    partIndex: 0,
    partCount: 3,
  })
  const shell = computeExplodeOffset({
    meshCenter: centroid,
    modelCentroid: centroid,
    modelRadius: 40,
    explodeRatio: 1,
    partIndex: 1,
    partCount: 3,
  })
  assert.deepEqual(core, { x: 0, y: 0, z: 0 })
  assert.ok(Math.hypot(shell.x, shell.y, shell.z) > 10)
})

test('computeClipPlaneParams handles Off and X/Y/Z axes accurately', () => {
  const boundsMin = { x: -20, y: 0, z: 10 }
  const boundsMax = { x: 80, y: 50, z: 110 }

  assert.equal(
    computeClipPlaneParams({ axis: 'off', normalizedPosition: 0.5, boundsMin, boundsMax }),
    null,
  )

  const midX = computeClipPlaneParams({ axis: 'x', normalizedPosition: 0.5, boundsMin, boundsMax })
  assert.ok(midX)
  assert.deepEqual(midX.normal, { x: -1, y: 0, z: 0 })
  assert.ok(Math.abs(midX.cutCoordMm - 30) < 1e-6)
  assert.equal(midX.constant, midX.cutCoordMm)

  const minY = computeClipPlaneParams({ axis: 'y', normalizedPosition: 0, boundsMin, boundsMax })
  const maxY = computeClipPlaneParams({ axis: 'y', normalizedPosition: 1, boundsMin, boundsMax })
  assert.ok(minY && maxY)
  assert.deepEqual(minY.normal, { x: 0, y: -1, z: 0 })
  assert.ok(minY.cutCoordMm < boundsMin.y)
  assert.ok(maxY.cutCoordMm > boundsMax.y)
})

test('computeCameraPresetPose frames iso, front, top, right, and fit views cleanly', () => {
  const center = { x: 0, y: 25, z: 0 }
  const size = { x: 100, y: 50, z: 80 }

  const iso = computeCameraPresetPose({ preset: 'iso', center, size, fovDeg: 45, aspect: 1.5 })
  const front = computeCameraPresetPose({ preset: 'front', center, size, fovDeg: 45, aspect: 1.5 })
  const top = computeCameraPresetPose({ preset: 'top', center, size, fovDeg: 45, aspect: 1.5 })
  const right = computeCameraPresetPose({ preset: 'right', center, size, fovDeg: 45, aspect: 1.5 })

  assert.deepEqual(iso.target, center)
  assert.ok(iso.position.x > 0 && iso.position.y > center.y && iso.position.z > 0)
  assert.ok(Math.abs(front.position.x) < 1e-6 && front.position.z > 0)
  assert.ok(top.position.y > center.y && top.position.z > 0) // tiny Z bias avoids OrbitControls pole lock
  assert.ok(right.position.x > 0 && Math.abs(right.position.z) < 1e-6)
  assert.ok(iso.near > 0 && iso.far > iso.maxDistance && iso.minDistance < iso.maxDistance)
})

test('bounds, triangle count, engine labels, exports, and parameter helpers behave cleanly', () => {
  assert.equal(formatModel3dBoundsMm({ x: 120, y: 80.04, z: 45.26 }), '120 × 80 × 45.3 mm')
  assert.equal(formatModel3dBoundsMm(null), null)
  assert.equal(formatModel3dBoundsMm({ x: Number.NaN, y: 10, z: 10 }), null)

  assert.equal(formatTriangleCount(420), '420 tris')
  assert.equal(formatTriangleCount(14250), '14.3k tris')
  assert.equal(formatTriangleCount(1_250_000), '1.25M tris')
  assert.equal(formatTriangleCount(-5), null)

  assert.equal(formatEngineLabel('build123d'), 'build123d')
  assert.equal(formatEngineLabel('solidworks'), 'SolidWorks')
  assert.equal(formatEngineLabel('autodesk'), 'Autodesk')
  assert.equal(formatEngineLabel('openscad'), 'OpenSCAD')
  assert.equal(formatEngineLabel('external'), 'External CAD')

  const manifest: Model3dManifestLike = {
    schema: 'morehelm.model3d.v1',
    title: 'Gearbox Housing',
    source: {
      engine: 'build123d',
      script: 'result = Box(10, 10, 10)',
    },
    geometry: {
      glbBlobId: 'blob-glb',
      stepBlobId: 'blob-step',
      stlBlobId: 'blob-stl',
    },
  }
  assert.deepEqual(
    getAvailableModel3dExports(manifest).map((e) => e.format),
    ['step', 'stl', 'glb', 'py'],
  )

  const swManifest: Model3dManifestLike = {
    schema: 'morehelm.model3d.v1',
    title: 'Imported Flange',
    source: { engine: 'solidworks' },
    geometry: { glbBlobId: 'blob-glb', threemfBlobId: 'blob-3mf' },
  }
  assert.deepEqual(
    getAvailableModel3dExports(swManifest).map((e) => e.format),
    ['3mf', 'glb'],
  )

  const params: Model3dParameterDef[] = [
    { name: 'width', label: 'Width', value: 50, min: 10, max: 200, step: 1, unit: 'mm' },
    { name: 'wall', label: 'Wall', value: 3, min: 1, max: 10, step: 0.5, unit: 'mm' },
  ]
  const initial = initParameterValues(params)
  assert.deepEqual(initial, { width: 50, wall: 3 })
  assert.equal(areParametersDirty(params, initial), false)
  assert.equal(areParametersDirty(params, { width: 60, wall: 3 }), true)
  assert.equal(clampParameterValue(params[0]!, 999), 200)
  assert.equal(clampParameterValue(params[0]!, -5), 10)
  assert.equal(clampParameterValue(params[0]!, Number.NaN), 50)

  const darkPalette = resolveViewportThemePalette({ isLight: false })
  const lightPalette = resolveViewportThemePalette({ isLight: true, bg: '#ffffff', accent: '#6b4bad' })
  assert.equal(typeof darkPalette.background, 'number')
  assert.equal(lightPalette.background, '#ffffff')
  assert.equal(lightPalette.accent, '#6b4bad')
})

test('Model3dViewer is 100% offline-bundled, lazy-exportable, and implements WebGL fallback & disposal', () => {
  const viewerSrc = readFileSync(VIEWER_PATH, 'utf8')
  const helpersSrc = readFileSync(HELPERS_PATH, 'utf8')
  const pkgJson = JSON.parse(readFileSync(WEB_PKG_PATH, 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }

  assert.ok(pkgJson.dependencies?.three, 'apps/web/package.json must depend on bundled three')
  assert.ok(pkgJson.devDependencies?.['@types/three'], 'apps/web/package.json must include @types/three')

  // Zero external CDN URLs or remote imports
  const externalUrlRe = /(?:https?:\/\/|cdn\.jsdelivr\.net|unpkg\.com|esm\.sh|fonts\.googleapis\.com|fonts\.gstatic\.com)/i
  assert.doesNotMatch(viewerSrc, externalUrlRe, 'Model3dViewer.tsx must contain zero external URLs')
  assert.doesNotMatch(helpersSrc, externalUrlRe, 'model3d-helpers.ts must contain zero external URLs')

  // Uses bundled three + JSM controls/loaders + same-origin authenticated fetch + default export for React.lazy
  assert.match(viewerSrc, /from 'three'/)
  assert.match(viewerSrc, /from 'three\/examples\/jsm\/controls\/OrbitControls\.js'/)
  assert.match(viewerSrc, /from 'three\/examples\/jsm\/loaders\/GLTFLoader\.js'/)
  assert.match(viewerSrc, /credentials:\s*'same-origin'/)
  assert.match(viewerSrc, /new THREE\.LoadingManager\(\)/)
  assert.match(viewerSrc, /setURLModifier\(/)
  assert.match(viewerSrc, /isAllowedGltfResourceUri\(/)
  assert.match(viewerSrc, /new GLTFLoader\(loadingManager\)/)
  assert.match(viewerSrc, /loader\.parse\(/)
  assert.match(viewerSrc, /explodeCarrier/)
  assert.match(viewerSrc, /clearLoadedModel\(/)
  assert.match(viewerSrc, /highlightAnchor/)
  assert.match(viewerSrc, /export default Model3dViewer/)

  // Org-shared model3d blob URL helper is exported and wired into Model3dView
  const apiSrc = readFileSync(API_PATH, 'utf8')
  const richViewsSrc = readFileSync(RICH_VIEWS_PATH, 'utf8')
  assert.match(apiSrc, /export function sharedArtifactBlobUrl\(/)
  assert.match(richViewsSrc, /sharedArtifactBlobUrl\(/)
  assert.match(richViewsSrc, /!artifactId && !shareToken/)

  // Graceful WebGL fallback + context loss listener + disposal
  assert.match(viewerSrc, /new THREE\.WebGLRenderer\(/)
  assert.match(viewerSrc, /webglcontextlost/)
  assert.match(viewerSrc, /localClippingEnabled\s*=\s*true/)
  assert.match(viewerSrc, /renderer\.dispose\(\)/)
  assert.match(viewerSrc, /controls\.dispose\(\)/)
  assert.match(viewerSrc, /resizeObserver\?\.disconnect\(\)/)

  // Uses the responsive .model3d-* CSS classes defined in styles/chat-workspace.css
  for (const cls of [
    'model3d-viewport',
    'model3d-controls-strip',
    'model3d-control-group',
    'model3d-range',
    'model3d-param-number',
    'model3d-fallback-preview',
  ]) {
    assert.match(
      viewerSrc,
      new RegExp(`className="[^"]*\\b${cls}\\b[^"]*"`),
      `Model3dViewer.tsx must apply .${cls}`,
    )
  }
})

test('a typed size is limited when the box is left, not after every key', () => {
  const width = { name: 'w', label: 'Width', value: 80, min: 40, max: 200, step: 1 }
  assert.equal(commitParameterDraft(width, '120', 80), 120)
  assert.equal(commitParameterDraft(width, '1', 80), 40)
  assert.equal(commitParameterDraft(width, '', 80), 80)
  assert.equal(commitParameterDraft(width, 'abc', 80), 80)
  // The viewer keeps the typed text while the person types.
  assert.doesNotMatch(readFileSync(VIEWER_PATH, 'utf8'), /if \(Number\.isFinite\(parsed\)\) updateParameter/)
})

test('CAD models stand on Z and glTF models on Y', () => {
  const manifest = (engine: string, extra: Record<string, string> = {}) =>
    ({ source: { engine }, geometry: { glbBlobId: 'g', ...extra } }) as unknown as Model3dManifestLike
  assert.equal(model3dUpAxis(manifest('build123d')), 'z')
  assert.equal(model3dUpAxis(manifest('external', { stlBlobId: 's' })), 'z')
  assert.equal(model3dUpAxis(manifest('external')), 'y')

  const center = { x: 0, y: 0, z: 25 }
  const size = { x: 100, y: 80, z: 50 }
  const front = computeCameraPresetPose({ preset: 'front', center, size, up: 'z' })
  const top = computeCameraPresetPose({ preset: 'top', center, size, up: 'z' })
  const iso = computeCameraPresetPose({ preset: 'iso', center, size, up: 'z' })
  assert.ok(front.position.y < 0 && Math.abs(front.position.z - center.z) < 1e-6)
  assert.ok(top.position.z > center.z && Math.abs(top.position.x) < 1e-6)
  assert.ok(iso.position.x > 0 && iso.position.y < 0 && iso.position.z > center.z)
})

test('wireframe draws with its own plain material', () => {
  assert.match(readFileSync(VIEWER_PATH, 'utf8'), /wireMaterial = new THREE\.MeshBasicMaterial/)
})
