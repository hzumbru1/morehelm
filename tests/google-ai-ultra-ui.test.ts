import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'

import { resolveBrandIconKey } from '../apps/web/src/brand-icons.ts'
import { modelSources } from '../apps/web/src/computer-models.ts'
import {
  consumePendingTerminalLaunch,
  parseOpenDeviceTerminalDetail,
  queuePendingTerminalLaunch,
} from '../apps/web/src/device-terminal-event.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

describe('Google AI Ultra brand icon, display name, and terminal handoff', () => {
  it('resolves google-ai-plan and Google AI Ultra labels to the Gemini brand icon', () => {
    assert.equal(resolveBrandIconKey('google-ai-plan'), 'gemini')
    assert.equal(resolveBrandIconKey('Google AI Ultra'), 'gemini')
    assert.equal(resolveBrandIconKey('Google AI Ultra (via OpenCode)'), 'gemini')
    assert.equal(resolveBrandIconKey('google-ai-plan/gemini-4-neon'), 'gemini')
  })

  it('labels google-ai-plan models as Google AI Ultra in computer model sources', () => {
    const sources = modelSources(
      true,
      {
        deviceId: 'dev-1',
        defaultModel: null,
        providers: [
          {
            id: 'opencode',
            name: 'OpenCode',
            available: true,
            models: [{ id: 'google-ai-plan/gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
        ],
      },
      [],
      [],
    )
    const ultra = sources.find((source) => source.id === 'google-ai-plan')
    assert.ok(ultra, 'google-ai-plan source must be grouped')
    assert.equal(ultra.name, 'Google AI Ultra')
    assert.match(ultra.from, /Google AI Ultra/)
  })

  it('strictly allowlists only opencode for device terminal launch events', () => {
    assert.deepEqual(parseOpenDeviceTerminalDetail({ deviceId: 'dev-1', command: 'opencode' }), {
      deviceId: 'dev-1',
      command: 'opencode',
    })
    assert.equal(parseOpenDeviceTerminalDetail({ deviceId: 'dev-1', command: 'rm -rf /' }), null)
    assert.equal(parseOpenDeviceTerminalDetail({ deviceId: '', command: 'opencode' }), null)
    assert.equal(parseOpenDeviceTerminalDetail(null), null)

    queuePendingTerminalLaunch({ deviceId: 'dev-1', command: 'opencode' })
    assert.equal(consumePendingTerminalLaunch('dev-2'), null)
    assert.deepEqual(consumePendingTerminalLaunch('dev-1'), {
      deviceId: 'dev-1',
      command: 'opencode',
    })
    assert.equal(consumePendingTerminalLaunch('dev-1'), null)
  })

  it('renders Google AI Ultra (via OpenCode) card with eligibility note, steps, and Terminal button', () => {
    const src = readFileSync(
      resolve(REPO_ROOT, 'apps/web/src/components/GoogleAiUltraCard.tsx'),
      'utf8',
    )
    assert.match(src, /Google AI Ultra \(via OpenCode\)/)
    assert.match(src, /Jan 9, 2027/)
    assert.match(src, /\/connect/)
    assert.match(src, /Open Terminal/)
    assert.match(src, /dispatchOpenDeviceTerminal/)
  })
})
