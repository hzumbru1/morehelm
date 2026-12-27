import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { DeviceProviders } from '@morehelm/shared'
import { chatDefaultSource, listingFor, modelChoices, skippedDefaultNote } from '../apps/web/src/default-models.ts'

const listing = (deviceId: string, ids: string[], error?: string): DeviceProviders => ({
  deviceId,
  defaultModel: null,
  providers: [
    { id: 'p', name: 'Provider', available: true, models: ids.map((id) => ({ id, name: id.toUpperCase() })) },
  ],
  ...(error ? { error } : {}),
})

test('a model is offered once, saying where only when some computers lack it', () => {
  const choices = modelChoices([listing('1', ['p/a', 'p/b']), listing('2', ['p/a']), listing('3', [], 'off')], [])
  assert.deepEqual(
    choices.map(({ id, name, where }) => [id, name, where]),
    [
      ['p/a', 'P/A', ''],
      ['p/b', 'P/B', 'on 1 of 2 computers'],
    ],
  )
})

test('shared models are offered without a computer, and work on all of them', () => {
  const shared = listing('', ['shared-t/m']).providers
  assert.deepEqual(modelChoices([], shared).map(({ id, where }) => [id, where]), [['shared-t/m', '']])
  const choices = modelChoices([listing('1', ['p/a']), listing('2', ['p/b'], 'off')], shared)
  assert.deepEqual(
    choices.map(({ id, where }) => [id, where]),
    [
      ['shared-t/m', ''],
      ['p/a', ''],
    ],
  )
})

test('a listing counts only for the computer it came from', () => {
  const mini = listing('1', ['p/a'])
  assert.equal(listingFor(mini, '1'), mini)
  assert.equal(listingFor(mini, '2'), null)
  assert.equal(listingFor(mini, undefined), null)
  assert.equal(listingFor(null, '1'), null)
})

test('a skipped default is named with what is used instead', () => {
  const missing = [{ model: 'p/x', source: 'user' as const, reason: 'unavailable' as const }]
  assert.equal(
    skippedDefaultNote({ model: 'p/a', source: 'org', missing }, 'mini'),
    'Your default model (p/x) isn’t available on mini, so the workspace default is used instead.',
  )
  assert.match(skippedDefaultNote({ model: null, source: 'computer', missing }, 'mini'), /computer’s own default/)
  const forbidden = [{ model: 'p/x', source: 'org' as const, reason: 'not-allowed' as const }]
  assert.equal(
    skippedDefaultNote({ model: 'p/ok', source: 'rules', missing: forbidden }, 'mini'),
    'The workspace default model (p/x) isn’t allowed by the workspace rules, so the first allowed model (p/ok) is used instead.',
  )
  assert.equal(skippedDefaultNote({ model: 'p/a', source: 'user', missing: [] }, 'mini'), '')
  assert.equal(skippedDefaultNote(undefined, 'mini'), '')
  assert.equal(chatDefaultSource({ model: 'p/a', source: 'user', missing: [] }), 'Your default')
})
