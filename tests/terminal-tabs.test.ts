import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addTerminal, closeTerminal, MAX_TERMINALS } from '../apps/web/src/terminal-tabs.ts'

test('a new terminal gets the next free number and is shown', () => {
  assert.deepEqual(addTerminal({ ids: [1], active: 1 }), { ids: [1, 2], active: 2 })
  assert.deepEqual(addTerminal({ ids: [1, 3], active: 1 }), { ids: [1, 3, 4], active: 4 })
  const full = { ids: Array.from({ length: MAX_TERMINALS }, (_, i) => i + 1), active: 1 }
  assert.equal(addTerminal(full), full)
})

test('closing shows a neighbour and never leaves none', () => {
  assert.deepEqual(closeTerminal({ ids: [1, 2, 3], active: 2 }, 2), { ids: [1, 3], active: 3 })
  assert.deepEqual(closeTerminal({ ids: [1, 2], active: 2 }, 2), { ids: [1], active: 1 })
  assert.deepEqual(closeTerminal({ ids: [1, 2], active: 2 }, 1), { ids: [2], active: 2 })
  const one = { ids: [1], active: 1 }
  assert.equal(closeTerminal(one, 1), one)
})
