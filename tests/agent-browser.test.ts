import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  mapControlStateBadge,
  normalizeAgentBrowserUrlInput,
  normalizeViewportPoint,
} from '../apps/web/src/agent-browser-api.ts'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))

test('normalizeViewportPoint maps desktop and mobile/Safari pointer coordinates accurately into CDP pixels', () => {
  const rect = { left: 100, top: 50, width: 640, height: 400 }
  const viewport = { width: 1280, height: 800 }

  assert.deepEqual(normalizeViewportPoint(100, 50, rect, viewport), { x: 0, y: 0 })
  assert.deepEqual(normalizeViewportPoint(420, 250, rect, viewport), { x: 640, y: 400 })
  assert.deepEqual(normalizeViewportPoint(740, 450, rect, viewport), { x: 1280, y: 800 })
  // Clamps out-of-bounds drag coordinates cleanly.
  assert.deepEqual(normalizeViewportPoint(0, 9999, rect, viewport), { x: 0, y: 800 })
  // Degenerate zero-sized rect returns origin safely.
  assert.deepEqual(normalizeViewportPoint(200, 200, { left: 0, top: 0, width: 0, height: 0 }, viewport), {
    x: 0,
    y: 0,
  })
})

test('mapControlStateBadge maps all Agent Browser states to clear Wave 1 StatusDot tones and labels', () => {
  assert.deepEqual(mapControlStateBadge('agent'), {
    dotState: 'working',
    label: 'Agent controlling',
    tone: 'accent',
  })
  assert.deepEqual(mapControlStateBadge('needs_human'), {
    dotState: 'waiting',
    label: 'Needs you',
    tone: 'warn',
  })
  assert.deepEqual(mapControlStateBadge('human'), {
    dotState: 'ready',
    label: 'You have control',
    tone: 'ok',
  })
  assert.deepEqual(mapControlStateBadge('idle'), {
    dotState: 'idle',
    label: 'Ready',
    tone: 'neutral',
  })
})

test('normalizeAgentBrowserUrlInput normalizes http(s) URLs and rejects unsafe schemes', () => {
  assert.equal(normalizeAgentBrowserUrlInput('example.com/docs'), 'https://example.com/docs')
  assert.equal(normalizeAgentBrowserUrlInput('localhost:5173/app'), 'http://localhost:5173/app')
  assert.equal(normalizeAgentBrowserUrlInput('https://docs.example.com'), 'https://docs.example.com/')
  assert.equal(normalizeAgentBrowserUrlInput('file:///etc/passwd'), null)
  assert.equal(normalizeAgentBrowserUrlInput('javascript:alert(1)'), null)
  assert.equal(normalizeAgentBrowserUrlInput('chrome://settings'), null)
  assert.equal(normalizeAgentBrowserUrlInput('   '), null)
})

test('Browser.tsx uses Wave 1 primitives, defaults to Agent Browser with takeover/hand-back, and keeps Remote iframe fallback', () => {
  const browserTsx = readFileSync(join(PROJECT_ROOT, 'apps/web/src/components/Browser.tsx'), 'utf8')
  assert.match(browserTsx, /StatusDot/)
  assert.match(browserTsx, /Icon/)
  assert.match(browserTsx, /Take over/)
  assert.match(browserTsx, /Hand back to agent/)
  assert.match(browserTsx, /Remote iframe/)
  assert.match(browserTsx, /openAgentBrowserStream/)
  assert.match(browserTsx, /agent-browser-api/)
})

test('agent-browser backend remains strictly ephemeral with zero DB/audit writes of frames or typed input', () => {
  const routeSrc = readFileSync(join(PROJECT_ROOT, 'apps/server/src/routes/agent-browser.ts'), 'utf8')
  const managerSrc = readFileSync(
    join(PROJECT_ROOT, 'apps/server/src/agent-browser/session-manager.ts'),
    'utf8',
  )
  assert.doesNotMatch(routeSrc, /\bINSERT\s+INTO\s+(?:messages|audit_events)\b/i)
  assert.doesNotMatch(managerSrc, /\bINSERT\s+INTO\s+(?:messages|audit_events)\b/i)
  assert.doesNotMatch(routeSrc, /\bwriteAudit\b/)
  assert.doesNotMatch(managerSrc, /\bwriteAudit\b/)
})
