import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, '..', 'apps/desktop/src-tauri', rel), 'utf8')

describe('native screen capture and input', () => {
  it('is granted to no web page until it has its own approval step', () => {
    // Capture plus typing and clicking is full control of the computer.
    for (const file of ['src/local_agent.rs', 'capabilities/default.json']) {
      assert.doesNotMatch(read(file), /native[-_]desktop/, file)
    }
  })
})
