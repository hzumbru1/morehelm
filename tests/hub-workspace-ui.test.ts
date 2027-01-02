import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('HubWorkspaceCard uses typed UI primitives, exposes start/stop/reset controls, and wires into Devices.tsx', () => {
  const card = readFileSync(resolve(REPO_ROOT, 'apps/web/src/components/HubWorkspaceCard.tsx'), 'utf8')
  assert.match(card, /SectionCard/)
  assert.match(card, /Dialog/)
  assert.match(card, /startMyHubWorkspace/)
  assert.match(card, /stopMyHubWorkspace/)
  assert.match(card, /resetMyHubWorkspace/)
  assert.doesNotMatch(card, /modal-backdrop|role="dialog"/)

  const api = readFileSync(resolve(REPO_ROOT, 'apps/web/src/api.ts'), 'utf8')
  assert.match(api, /\/api\/hub-workspaces\/me\/start/)
  assert.match(api, /\/api\/hub-workspaces\/me\/stop/)

  const devices = readFileSync(resolve(REPO_ROOT, 'apps/web/src/components/Devices.tsx'), 'utf8')
  assert.match(devices, /<HubWorkspaceCard\s*\/>/)
})
