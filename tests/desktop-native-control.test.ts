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

describe('Windows screen capture', () => {
  it('reads the bitmap only after it is deselected, as GetDIBits requires', () => {
    const source = read('src/native_desktop.rs')
    const windows = source.slice(source.indexOf('#[cfg(target_os = "windows")]\nmod platform'))
    const blit = windows.indexOf('let ok = BitBlt(')
    const readPixels = windows.indexOf('let scanlines = GetDIBits(')
    assert.ok(blit > 0 && readPixels > blit)
    assert.match(windows.slice(blit, readPixels), /SelectObject\(mem_dc\.0, prev\);\s*if ok == 0/)
  })
})
