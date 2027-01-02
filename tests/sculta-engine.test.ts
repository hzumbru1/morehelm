import test from 'node:test'
import assert from 'node:assert/strict'
import { formatEngineLabel } from '../apps/web/src/model3d-helpers.ts'

test('formatEngineLabel renders Sculta cleanly alongside build123d', () => {
  assert.equal(formatEngineLabel('build123d'), 'build123d')
  assert.equal(formatEngineLabel('sculta'), 'Sculta')
})
