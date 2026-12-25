import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  autoNeedsConfirm,
  composerModeSettings,
  composerModeState,
  type ComposerModeInput,
} from '../apps/web/src/composer-mode.ts'

const state = (input: Partial<ComposerModeInput>) =>
  composerModeState({ planMode: false, approvalMode: 'ask', sandbox: 'none', allowUnsandboxed: true, ...input })

test('the mode shown is what the next run will do', () => {
  assert.equal(state({}).mode, 'ask')
  assert.equal(state({ approvalMode: 'auto_edits' }).mode, 'edits')
  assert.equal(state({ approvalMode: 'auto_all' }).mode, 'auto')
  assert.equal(state({ approvalMode: 'auto_sandbox', sandbox: 'workspace' }).mode, 'auto')
  assert.equal(state({ approvalMode: 'auto_all', planMode: true }).mode, 'plan')
})

test('a stored mode the hub will not honour shows as Ask first, with the reason', () => {
  for (const blocked of [
    state({ approvalMode: 'auto_sandbox' }),
    state({ approvalMode: 'auto_all', allowUnsandboxed: false }),
    state({ approvalMode: 'auto_edits', allowUnsandboxed: false }),
    state({ approvalMode: 'auto_all', sandbox: 'read-only' }),
  ]) {
    assert.equal(blocked.mode, 'ask')
    assert.match(blocked.note ?? '', /is off here/)
  }
  assert.equal(state({ approvalMode: 'auto_all', allowUnsandboxed: false, sandbox: 'workspace' }).mode, 'auto')
  assert.ok(state({ allowUnsandboxed: false }).autoBlocked)
  assert.equal(state({}).autoBlocked, null)
})

test('choosing a mode stores both settings, and shows as that mode afterwards', () => {
  for (const sandbox of ['none', 'workspace'] as const) {
    for (const mode of ['ask', 'edits', 'plan', 'auto'] as const) {
      const settings = composerModeSettings(mode, sandbox)
      assert.deepEqual(Object.keys(settings).sort(), ['approvalMode', 'planMode'])
      assert.equal(state({ ...settings, sandbox }).mode, mode)
    }
  }
  // Leaving Plan must never fall back into an older, wider setting.
  assert.equal(composerModeSettings('plan', 'none').approvalMode, 'ask')
  assert.equal(composerModeSettings('auto', 'workspace').approvalMode, 'auto_sandbox')
  assert.equal(autoNeedsConfirm('none'), true)
  assert.equal(autoNeedsConfirm('workspace'), false)
})
