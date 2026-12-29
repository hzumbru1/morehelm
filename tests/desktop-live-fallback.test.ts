import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function readWeb(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, 'apps/web/src', relPath), 'utf8')
}

describe('DesktopLive timeout, error handling, and Screenshots fallback', () => {
  it('enforces a first-frame watchdog and never resets retries on onopen before a frame arrives', () => {
    const src = readWeb('components/DesktopLive.tsx')

    assert.match(src, /FIRST_FRAME_TIMEOUT_MS/, 'DesktopLive must define FIRST_FRAME_TIMEOUT_MS')
    assert.match(src, /terminalErrorRef/, 'DesktopLive must track terminal server/timeout errors so onclose does not clobber them')
    assert.match(src, /receivedFrameRef/, 'DesktopLive must track whether a binary frame was actually received')

    // Regression guard: onopen must NOT reset retriesRef.current = 0 before a frame arrives
    const onOpenMatch = src.match(/created\.onopen\s*=\s*\(\)\s*=>\s*\{([\s\S]*?)\n\s*\}/)
    assert.ok(onOpenMatch, 'created.onopen handler must exist')
    assert.doesNotMatch(
      onOpenMatch[1] ?? '',
      /retriesRef\.current\s*=\s*0/,
      'onopen must not reset retriesRef before first binary frame (causes infinite reconnect loop)',
    )

    assert.match(src, /Retry live stream/, 'DesktopLive error state must offer Retry live stream CTA')
    assert.match(src, /Switch to Screenshots/, 'DesktopLive error state must offer Switch to Screenshots CTA')
  })

  it('DesktopPanel captures status even if screenshot fails, surfaces unavailable/liveStream:false immediately, and omits unknown size', () => {
    const src = readWeb('components/Desktop.tsx')

    assert.match(src, /Promise\.allSettled/, 'DesktopPanel must use Promise.allSettled so status is retained when screenshot fails')
    assert.match(src, /liveStream\s*===\s*false/, 'DesktopPanel must guard against entering live mode when status reports liveStream: false')
    assert.doesNotMatch(src, /'unknown size'/, 'DesktopPanel header must not show noisy unknown size text')
    assert.match(src, /Screen Recording/, 'DesktopPanel must surface plain-English macOS/Windows desktop capture guidance')
    assert.match(src, /interactive desktop/, 'DesktopPanel must surface Windows interactive desktop guidance')
  })
})
