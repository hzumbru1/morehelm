import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  EFFORT_LEVELS,
  EFFORT_LEVEL_META,
  EFFORT_PROMPT_GUIDANCE,
  PROMPT_EFFORTS,
  defaultEffortFor,
  effortRank,
  isPromptEffort,
  nearestSupportedEffort,
  normalizeEffortLevel,
  normalizeEffortLevels,
  pickAdvertisedEffort,
  resolveComposerEffortState,
  resolveSupportedEffort,
  supportedEffortLevels,
} from '../packages/shared/src/effort.ts'

test('levels are ordered none < minimal < low < medium < high < xhigh < max', () => {
  assert.deepEqual([...EFFORT_LEVELS], ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  for (let i = 1; i < EFFORT_LEVELS.length; i += 1) {
    assert.ok(effortRank(EFFORT_LEVELS[i]!) > effortRank(EFFORT_LEVELS[i - 1]!))
  }
  for (const level of EFFORT_LEVELS) {
    assert.ok(EFFORT_LEVEL_META[level].label.length > 0)
    assert.ok(EFFORT_LEVEL_META[level].description.length > 0)
    assert.match(EFFORT_PROMPT_GUIDANCE[level], /^Reasoning effort: /)
  }
  assert.equal(EFFORT_LEVEL_META.xhigh.label, 'Extra high')
})

test('old low|medium|high values still parse; unknown spellings do not', () => {
  for (const legacy of ['low', 'medium', 'high']) assert.equal(isPromptEffort(legacy), true)
  for (const level of EFFORT_LEVELS) assert.equal(isPromptEffort(level), true)
  assert.deepEqual([...PROMPT_EFFORTS], [...EFFORT_LEVELS])
  for (const bad of ['HIGH', 'Extra high', 'ultra', '', null, undefined, 3]) {
    assert.equal(isPromptEffort(bad), false)
  }
})

test('labels and agent spellings normalise to canonical levels', () => {
  assert.equal(normalizeEffortLevel('Extra high'), 'xhigh')
  assert.equal(normalizeEffortLevel('x-high'), 'xhigh')
  assert.equal(normalizeEffortLevel('XHIGH'), 'xhigh')
  assert.equal(normalizeEffortLevel('extra_high'), 'xhigh')
  assert.equal(normalizeEffortLevel(' Medium '), 'medium')
  assert.equal(normalizeEffortLevel('off'), 'none')
  assert.equal(normalizeEffortLevel('Maximum'), 'max')
  assert.equal(normalizeEffortLevel('turbo'), null)
  assert.equal(normalizeEffortLevel(7), null)
  assert.deepEqual(normalizeEffortLevels(['High', 'low', 'off', 'high', 'bogus']), ['none', 'low', 'high'])
})

test('nearest supported level: closest by rank, ties go to the lower level', () => {
  assert.equal(nearestSupportedEffort('high', ['low', 'high']), 'high')
  assert.equal(nearestSupportedEffort('max', ['low', 'medium', 'high']), 'high')
  assert.equal(nearestSupportedEffort('none', ['low', 'medium', 'high']), 'low')
  assert.equal(nearestSupportedEffort('xhigh', ['low', 'medium', 'high', 'max']), 'high')
  assert.equal(nearestSupportedEffort('medium', ['low', 'high']), 'low')
  assert.equal(nearestSupportedEffort('minimal', ['none', 'low']), 'none')
  assert.equal(nearestSupportedEffort('medium', []), null)
})

test('supported levels prefer the live agent, then model facts, then the harness', () => {
  assert.deepEqual(
    resolveSupportedEffort({ harness: 'claude', advertised: ['Low', 'Medium', 'High', 'Extra high', 'Max'] }),
    { levels: ['low', 'medium', 'high', 'xhigh', 'max'], source: 'agent' },
  )
  assert.deepEqual(
    resolveSupportedEffort({ harness: 'opencode', model: { reasoning: { effortLevels: ['off', 'low', 'high'] } } }),
    { levels: ['none', 'low', 'high'], source: 'model' },
  )
  assert.deepEqual(supportedEffortLevels({ harness: 'claude' }), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(supportedEffortLevels({ harness: 'codex' }), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(supportedEffortLevels({ harness: 'opencode', model: { reasoning: {} } }), ['low', 'medium', 'high'])
  assert.deepEqual(supportedEffortLevels({ harness: 'unknown-agent' }), ['low', 'medium', 'high'])
  assert.deepEqual(supportedEffortLevels({ harness: 'gemini', advertised: ['turbo'] }), ['low', 'medium', 'high'])
  assert.equal(defaultEffortFor('codex'), 'medium')
  assert.equal(defaultEffortFor(undefined), 'medium')
})

test('picks the agent value (not the canonical name) for the nearest advertised level', () => {
  const advertised = [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'x_high', name: 'Extra high' },
  ]
  assert.deepEqual(pickAdvertisedEffort('max', advertised), { value: 'x_high', level: 'xhigh' })
  assert.deepEqual(pickAdvertisedEffort('high', advertised), { value: 'medium', level: 'medium' })
  assert.deepEqual(pickAdvertisedEffort('none', advertised), { value: 'low', level: 'low' })
  assert.deepEqual(pickAdvertisedEffort('medium', [{ value: 'opt-2', name: 'MEDIUM' }]), {
    value: 'opt-2',
    level: 'medium',
  })
  assert.equal(pickAdvertisedEffort('high', [{ value: 'fast' }, { value: 'smart' }]), null)
})

test('composer effort model-switch fallback resolves nearest and explains subtly', () => {
  // Switching from Claude (max) to OpenCode default (low/medium/high) maps to High with subtle note
  const mapped = resolveComposerEffortState({
    harness: 'opencode',
    model: null,
    requested: 'max',
  })
  assert.deepEqual(mapped.supported, ['low', 'medium', 'high'])
  assert.equal(mapped.effective, 'high')
  assert.equal(mapped.fallbackFrom, 'max')
  assert.match(mapped.fallbackNote ?? '', /Using High.*Max/)

  // When model supports the requested level, no fallback note is shown
  const exact = resolveComposerEffortState({
    harness: 'claude',
    model: null,
    requested: 'xhigh',
  })
  assert.deepEqual(exact.supported, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(exact.effective, 'xhigh')
  assert.equal(exact.fallbackNote, null)
})
