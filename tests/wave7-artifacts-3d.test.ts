import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildFixArtifactErrorPrompt,
  buildSandboxErrorBridgeScript,
  buildSandboxedSvgPopoutDocument,
  buildVisualPinAgentPrompt,
  computeVersionDiffLines,
  formatVisualPinAnchor,
  isValidErrorChannelToken,
  parseArtifactRuntimeErrorMessage,
  parseVisualPinAnchor,
  resolveViewportFrameWidth,
  shouldAutoOpenArtifact,
} from '../apps/web/src/artifact-studio.ts'

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
import {
  ARTIFACT_SANDBOX_CSP,
  ARTIFACT_WRAPPER_CSP,
  buildSandboxedArtifactDocument,
} from '../apps/web/src/sandboxed-html.ts'
import {
  buildModel3dRefinePrompt,
  computeClipPlaneParams,
} from '../apps/web/src/model3d-helpers.ts'

test('shouldAutoOpenArtifact opens new renderable artifacts and respects seen/dismissed state', () => {
  const htmlArt = { id: 'a1', kind: 'html' as const, content: '<div>Hello interactive app</div>' }
  assert.equal(
    shouldAutoOpenArtifact({ artifact: htmlArt, previousArtifactIds: [] }),
    true,
  )
  assert.equal(
    shouldAutoOpenArtifact({ artifact: htmlArt, previousArtifactIds: ['a1'] }),
    false,
  )
  assert.equal(
    shouldAutoOpenArtifact({
      artifact: htmlArt,
      previousArtifactIds: [],
      userDismissedIds: ['a1'],
    }),
    false,
  )
  assert.equal(
    shouldAutoOpenArtifact({
      artifact: { id: 'a2', kind: 'html', content: '   ' },
      previousArtifactIds: [],
    }),
    false,
  )
  // Tiny streaming snippet waits until enough payload has arrived
  assert.equal(
    shouldAutoOpenArtifact({
      artifact: { id: 'a3', kind: 'app', content: '<div>' },
      previousArtifactIds: [],
      streaming: true,
    }),
    false,
  )
  assert.equal(
    shouldAutoOpenArtifact({
      artifact: { id: 'a3', kind: 'app', content: '<div><h1>Dashboard</h1></div>' },
      previousArtifactIds: [],
      streaming: true,
    }),
    true,
  )
  // Short code snippet stays inline; substantial code block (>= 12 lines) auto-opens
  assert.equal(
    shouldAutoOpenArtifact({
      artifact: { id: 'c1', kind: 'code', content: 'const x = 1\nconst y = 2' },
      previousArtifactIds: [],
    }),
    false,
  )
  assert.equal(
    shouldAutoOpenArtifact({
      artifact: {
        id: 'c2',
        kind: 'code',
        content: Array.from({ length: 14 }, (_, i) => `const line${i} = ${i}`).join('\n'),
      },
      previousArtifactIds: [],
    }),
    true,
  )
})

test('resolveViewportFrameWidth maps desktop, tablet, and phone presets accurately', () => {
  assert.deepEqual(resolveViewportFrameWidth('desktop'), {
    preset: 'desktop',
    width: '100%',
    label: 'Desktop',
    widthLabel: 'Full',
  })
  assert.deepEqual(resolveViewportFrameWidth('tablet'), {
    preset: 'tablet',
    width: '768px',
    label: 'Tablet',
    widthLabel: '768px',
  })
  assert.deepEqual(resolveViewportFrameWidth('phone'), {
    preset: 'phone',
    width: '390px',
    label: 'Phone',
    widthLabel: '390px',
  })
})

test('computeVersionDiffLines summarizes additions, removals, and context lines', () => {
  const before = ['<h1>v1</h1>', '<p>Original copy</p>', '<button>Save</button>'].join('\n')
  const after = ['<h1>v2</h1>', '<p>Original copy</p>', '<button>Publish</button>', '<footer>Done</footer>'].join('\n')
  const diff = computeVersionDiffLines(before, after)

  assert.equal(diff.addedCount, 3)
  assert.equal(diff.removedCount, 2)
  assert.ok(diff.lines.some((l) => l.kind === 'remove' && l.text === '<h1>v1</h1>'))
  assert.ok(diff.lines.some((l) => l.kind === 'add' && l.text === '<h1>v2</h1>'))
  assert.ok(diff.lines.some((l) => l.kind === 'context' && l.text === '<p>Original copy</p>'))
  assert.ok(diff.lines.some((l) => l.kind === 'add' && l.text === '<footer>Done</footer>'))

  const same = computeVersionDiffLines('line 1\nline 2', 'line 1\nline 2')
  assert.equal(same.addedCount, 0)
  assert.equal(same.removedCount, 0)
})

test('parseArtifactRuntimeErrorMessage validates token strictly and formats fix prompts', () => {
  const token = 'mh_ab12CD34ef56GH78'
  assert.equal(isValidErrorChannelToken(token), true)
  assert.equal(isValidErrorChannelToken('bad token; alert(1)'), false)
  assert.equal(isValidErrorChannelToken('short'), false)

  // Reject mismatched token
  assert.equal(
    parseArtifactRuntimeErrorMessage(
      { type: 'morehelm:artifact-error', token: 'mh_wrongtoken1234', message: 'Boom' },
      token,
    ),
    null,
  )

  // Reject wrong message type or empty message
  assert.equal(
    parseArtifactRuntimeErrorMessage(
      { type: 'other:event', token, message: 'Boom' },
      token,
    ),
    null,
  )
  assert.equal(
    parseArtifactRuntimeErrorMessage(
      { type: 'morehelm:artifact-error', token, message: '   ' },
      token,
    ),
    null,
  )

  // Accept valid structured payload
  const parsed = parseArtifactRuntimeErrorMessage(
    {
      type: 'morehelm:artifact-error',
      token,
      source: 'error',
      message: 'ReferenceError: chartData is not defined',
      line: 42,
      col: 13,
      stack: 'ReferenceError: chartData is not defined\n    at renderChart (about:srcdoc:42:13)',
    },
    token,
  )
  assert.ok(parsed)
  assert.equal(parsed.source, 'error')
  assert.equal(parsed.message, 'ReferenceError: chartData is not defined')
  assert.equal(parsed.line, 42)
  assert.equal(parsed.col, 13)

  const prompt = buildFixArtifactErrorPrompt({
    title: 'Revenue Dashboard',
    kind: 'app',
    errors: [parsed],
  })
  assert.match(prompt, /Revenue Dashboard/)
  assert.match(prompt, /ReferenceError: chartData is not defined/)
  assert.match(prompt, /line 42, col 13/)
})

test('visual pin anchor helpers clamp coordinates, round-trip, and build agent prompts', () => {
  const pin = formatVisualPinAnchor({
    xPercent: 142.37,
    yPercent: -8.2,
    viewport: 'tablet',
    title: 'Pricing Calculator',
  })
  assert.equal(pin.anchorRef, 'pin:100.0%,0.0%')
  assert.match(pin.anchorQuote, /Pricing Calculator/)
  assert.match(pin.anchorQuote, /Tablet/)

  const parsed = parseVisualPinAnchor('pin:42.5%,68.2%')
  assert.deepEqual(parsed, { xPercent: 42.5, yPercent: 68.2 })
  assert.equal(parseVisualPinAnchor('L10-L15'), null)
  assert.equal(parseVisualPinAnchor('part:lid@1.0,2.0,3.0'), null)
  assert.equal(parseVisualPinAnchor('pin:105%,50%'), null)

  const prompt = buildVisualPinAgentPrompt({
    title: 'Pricing Calculator',
    anchorRef: 'pin:42.5%,68.2%',
    viewport: 'phone',
    note: 'Make the total card larger and increase button contrast.',
  })
  assert.match(prompt, /Pricing Calculator/)
  assert.match(prompt, /42\.5%, 68\.2%/)
  assert.match(prompt, /Phone \(390px\)/)
  assert.match(prompt, /Make the total card larger/)
})

test('buildSandboxedArtifactDocument optional error bridge preserves CSP and guard invariants', () => {
  const html = '<!doctype html><html><body><button>Hi</button></body></html>'
  const baseline = buildSandboxedArtifactDocument(html)
  const invalidOpt = buildSandboxedArtifactDocument(html, { errorChannelToken: 'bad;token' })
  assert.equal(invalidOpt, baseline, 'invalid tokens must be ignored completely')

  const token = 'mh_1234567890abcdef'
  const withBridge = buildSandboxedArtifactDocument(html, { errorChannelToken: token })
  assert.ok(withBridge.includes(ARTIFACT_WRAPPER_CSP), 'wrapper CSP remains intact')
  assert.ok(
    withBridge.includes(ARTIFACT_SANDBOX_CSP.replaceAll('"', '&quot;')),
    'inner sandbox CSP meta remains intact',
  )
  assert.ok(withBridge.includes('morehelm:artifact-error'), 'error bridge script is embedded')
  assert.ok(withBridge.includes(token), 'validated nonce token is embedded')

  // Guard script still runs before error bridge and both stay inside the inner srcdoc
  const bridge = buildSandboxErrorBridgeScript(token)
  assert.ok(bridge.includes('unhandledrejection'))
  assert.ok(bridge.includes('console'))
  assert.ok(!bridge.includes('http://') && !bridge.includes('https://'))
})

test('computeClipPlaneParams supports invert toggle while preserving default orientation', () => {
  const base = computeClipPlaneParams({
    axis: 'x',
    normalizedPosition: 0.5,
    boundsMin: { x: -20, y: 0, z: -10 },
    boundsMax: { x: 20, y: 40, z: 10 },
  })
  const flipped = computeClipPlaneParams({
    axis: 'x',
    normalizedPosition: 0.5,
    boundsMin: { x: -20, y: 0, z: -10 },
    boundsMax: { x: 20, y: 40, z: 10 },
    invert: true,
  })
  assert.ok(base && flipped)
  assert.deepEqual(base.normal, { x: -1, y: 0, z: 0 })
  assert.deepEqual(flipped.normal, { x: 1, y: 0, z: 0 })
  assert.equal(flipped.cutCoordMm, base.cutCoordMm)
  assert.equal(flipped.constant, -base.cutCoordMm)

  const yFlipped = computeClipPlaneParams({
    axis: 'y',
    normalizedPosition: 0.75,
    boundsMin: { x: 0, y: 0, z: 0 },
    boundsMax: { x: 10, y: 100, z: 10 },
    invert: true,
  })
  assert.ok(yFlipped)
  assert.deepEqual(yFlipped.normal, { x: 0, y: 1, z: 0 })
  assert.equal(yFlipped.constant, -yFlipped.cutCoordMm)
})

test('buildModel3dRefinePrompt formats changed CAD parameters and selected part clearly', () => {
  const prompt = buildModel3dRefinePrompt({
    title: 'Desk Organizer',
    parameters: [
      { name: 'width', label: 'Width', value: 120, min: 40, max: 240, step: 5, unit: 'mm' },
      { name: 'wall', label: 'Wall thickness', value: 2.5, min: 1, max: 6, step: 0.5, unit: 'mm' },
    ],
    values: { width: 150, wall: 2.5 },
    selectedPart: 'tray_base',
    boundsLabel: '120 × 80 × 45 mm',
  })
  assert.match(prompt, /Desk Organizer/)
  assert.match(prompt, /Width: 150 mm \(was 120 mm\)/)
  assert.match(prompt, /Wall thickness: 2\.5 mm/)
  assert.match(prompt, /tray_base/)
  assert.match(prompt, /120 × 80 × 45 mm/)
})

test('pop-out previews enforce strict sandboxing and never open raw HTML or SVG on hub blob origin', () => {
  const maliciousSvg = '<svg xmlns="http://www.w3.org/2000/svg" onload="fetch(\'/api/me\')"><circle r="5"/></svg>'
  const svgDoc = buildSandboxedSvgPopoutDocument(maliciousSvg, '<img src=x onerror=alert(1)>')
  assert.ok(svgDoc.includes("default-src 'none'; script-src 'none';"), 'SVG pop-out must enforce script-src none CSP')
  assert.ok(svgDoc.includes('img-src data:;'), 'SVG pop-out must allow only data: images')
  assert.ok(svgDoc.includes('src="data:image/svg+xml;base64,'), 'SVG pop-out must embed base64 image inside <img>')
  assert.ok(!svgDoc.includes('<svg'), 'raw SVG markup must never appear inline in the pop-out HTML document')
  assert.ok(!svgDoc.includes('<img src=x'), 'title must be HTML-escaped')

  // Static regression guards on InteractiveAppView and SvgArtifactView handlePopOut
  const richViewsSrc = readFileSync(
    join(REPO_ROOT, 'apps/web/src/components/RichArtifactViews.tsx'),
    'utf8',
  )
  const appPopoutBlock = richViewsSrc.slice(
    richViewsSrc.indexOf('function handlePopOut()'),
    richViewsSrc.indexOf('async function handleCopyStandalone()'),
  )
  assert.ok(appPopoutBlock.includes('buildSandboxedArtifactDocument(content)'), 'InteractiveAppView pop-out must wrap via buildSandboxedArtifactDocument')
  assert.ok(!appPopoutBlock.includes('buildStandaloneAppHtml'), 'InteractiveAppView pop-out must NOT open unsandboxed buildStandaloneAppHtml on a blob: URL')

  const artifactsSrc = readFileSync(
    join(REPO_ROOT, 'apps/web/src/components/Artifacts.tsx'),
    'utf8',
  )
  const svgPopoutBlock = artifactsSrc.slice(
    artifactsSrc.indexOf('function handlePopOut()'),
    artifactsSrc.indexOf('function handleCanvasPin('),
  )
  assert.ok(svgPopoutBlock.includes('buildSandboxedSvgPopoutDocument(content, title)'), 'SvgArtifactView pop-out must wrap via buildSandboxedSvgPopoutDocument')
  assert.ok(!svgPopoutBlock.includes('window.open(blobUrl'), 'SvgArtifactView pop-out must NEVER call window.open directly on raw image/svg+xml blobUrl')
})
