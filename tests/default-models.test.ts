import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { DeviceProviders } from '@morehelm/shared'
import { chatDefaultSource, modelChoices, skippedDefaultNote } from '../apps/web/src/default-models.ts'

const listing = (deviceId: string, ids: string[], error?: string): DeviceProviders => ({
  deviceId,
  defaultModel: null,
  providers: [
    { id: 'p', name: 'Provider', available: true, models: ids.map((id) => ({ id, name: id.toUpperCase() })) },
  ],
  ...(error ? { error } : {}),
})

test('a model is offered once, saying where only when some computers lack it', () => {
  const choices = modelChoices([listing('1', ['p/a', 'p/b']), listing('2', ['p/a']), listing('3', [], 'off')])
  assert.deepEqual(
    choices.map(({ id, name, where }) => [id, name, where]),
    [
      ['p/a', 'P/A', ''],
      ['p/b', 'P/B', 'on 1 of 2 computers'],
    ],
  )
})

test('a skipped default is named with what is used instead', () => {
  const missing = [{ model: 'p/x', source: 'user' as const }]
  assert.equal(
    skippedDefaultNote({ model: 'p/a', source: 'org', missing }, 'mini'),
    'Your default model (p/x) isn’t on mini, so the workspace default is used instead.',
  )
  assert.match(skippedDefaultNote({ model: null, source: 'computer', missing }, 'mini'), /computer’s own default/)
  assert.equal(skippedDefaultNote({ model: 'p/a', source: 'user', missing: [] }, 'mini'), '')
  assert.equal(skippedDefaultNote(undefined, 'mini'), '')
  assert.equal(chatDefaultSource({ model: 'p/a', source: 'user', missing: [] }), 'Your default')
})
