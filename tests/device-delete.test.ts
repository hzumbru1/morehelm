import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

test('a disconnected device can still be deleted by its owner', () => {
  const source = readFileSync(join(import.meta.dirname, '../apps/web/src/components/Devices.tsx'), 'utf8')
  const button = source.indexOf('title="Delete this device from the workspace (asks for confirmation)"')
  assert.ok(button > 0)
  // The condition that opens the block holding the Delete button.
  const condition = source.slice(0, button).match(/\{mine[^\n]*\? \($/gm)?.at(-1)
  assert.equal(condition, '{mine ? (')
})
