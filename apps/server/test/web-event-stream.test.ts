/**
 * Web SSE client tests (C11).
 *
 * `subscribeEvents` (apps/web/src/api.ts) must settle a run whose stream
 * ends without a terminal event: the adjudicated probe delivered the
 * final delta, then a clean EOF, and the chat hung in "running" forever
 * because no `done`/`error` ever arrived. A clean EOF after deltas now
 * reports one error through `onError`; a real terminal event and an
 * explicit unsubscribe stay silent.
 *
 * The module under test is the web client's api.ts (type-only imports,
 * no browser globals at module scope); `fetch` is stubbed per test.
 *
 * Run from `apps/server`:
 *   npx vitest run test/web-event-stream.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { subscribeEvents } from '../../web/src/api.js'

const frame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`

function sseResponse(frames: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const f of frames) controller.enqueue(encoder.encode(f))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function flush(): Promise<void> {
  // Let the subscription's async read loop run to completion.
  await new Promise((resolve) => setTimeout(resolve, 25))
}

describe('subscribeEvents terminal-state handling (C11)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('a clean EOF after deltas but no terminal event reports an error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => sseResponse([frame({ type: 'delta', text: 'partial' })])),
    )
    const events: unknown[] = []
    const errors: Error[] = []
    subscribeEvents('conv-1', (e) => events.push(e), (e) => errors.push(e))
    await flush()
    expect(events).toHaveLength(1)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('ended before the run finished')
  })

  it('a terminal done event followed by EOF stays silent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse([frame({ type: 'delta', text: 'full' }), frame({ type: 'done' })]),
      ),
    )
    const errors: Error[] = []
    subscribeEvents('conv-1', () => {}, (e) => errors.push(e))
    await flush()
    expect(errors).toHaveLength(0)
  })

  it('unsubscribing before EOF is not an error', async () => {
    let release: (() => void) | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame({ type: 'delta', text: 'x' })))
        release = () => controller.close()
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })))
    const errors: Error[] = []
    const unsubscribe = subscribeEvents('conv-1', () => {}, (e) => errors.push(e))
    await flush()
    unsubscribe()
    release?.()
    await flush()
    expect(errors).toHaveLength(0)
  })
})
