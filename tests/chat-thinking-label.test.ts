import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { formatThinkingStepLabel } from '../apps/web/src/ux-wave2.ts'

describe('ReplyTimeline thinking duration labels (#208)', () => {
  it('shows active Thinking… tone while live', () => {
    const line = formatThinkingStepLabel('running', 1500)
    assert.equal(line.label, 'Thinking…')
    assert.equal(line.tone, 'active')
  })

  it('formats completed thinking duration as Thought for Xs', () => {
    const line = formatThinkingStepLabel(undefined, 4200)
    assert.equal(line.label, 'Thought for 4.2s')
    assert.equal(line.tone, 'plain')
  })

  it('falls back to Thought when elapsed duration is absent or sub-100ms', () => {
    assert.equal(formatThinkingStepLabel(undefined, null).label, 'Thought')
    assert.equal(formatThinkingStepLabel(undefined, 40).label, 'Thought')
  })
})
