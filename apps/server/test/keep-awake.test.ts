/** Sleep is held off while a run is live, by holds that expire on their own. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../src/app.js'
import { createKeepAwake, localHoldCommand, deviceHoldCommands } from '../src/keep-awake.js'
import { createTestDb } from './helpers/db.js'

afterEach(() => vi.useRealTimers())

describe('keep awake', () => {
  it('every platform hold ends by itself, so a dead hub cannot leave a computer awake', () => {
    expect(localHoldCommand('darwin')).toEqual(['caffeinate', ['-i', '-t', '120']])
    expect(localHoldCommand('linux')?.[1].join(' ')).toMatch(/systemd-inhibit .* sleep 120/)
    const [, args] = localHoldCommand('win32')!
    const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
    expect(script).toMatch(/SetThreadExecutionState.*Start-Sleep 120/s)
    expect(localHoldCommand('freebsd')).toBeNull()
    expect(deviceHoldCommands()[0]).toMatch(/caffeinate -i -t 120.*systemd-inhibit/s)
  })

  it('shares one hold between runs, renews it, and releases it with the last one', () => {
    vi.useFakeTimers()
    const stopped: number[] = []
    let holds = 0
    const keepAwake = createKeepAwake(() => {
      const n = holds++
      return () => stopped.push(n)
    })
    const first = keepAwake(null)
    const second = keepAwake(null)
    expect(holds).toBe(1)
    vi.advanceTimersByTime(60_000)
    expect(holds).toBe(2)
    first()
    first() // releasing twice must not release the other run
    expect(stopped).toEqual([])
    second()
    expect(stopped.sort()).toEqual([0, 1])
    vi.advanceTimersByTime(300_000)
    expect(holds).toBe(2)
  })

  it('holds the paired computer as well as the hub', () => {
    const targets: (string | null)[] = []
    const keepAwake = createKeepAwake((config) => {
      targets.push(config?.baseUrl ?? null)
      return () => undefined
    })
    keepAwake({ baseUrl: 'http://device.test', token: 't' } as never)()
    expect(targets).toEqual([null, 'http://device.test'])
  })

  it('holds while a reply is being written and releases when it is stopped', async () => {
    let held = 0
    const db = await createTestDb()
    const app = buildApp(db, {
      keepAwake: () => {
        held += 1
        return () => (held -= 1)
      },
    })
    await app.ready()
    try {
      const registered = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'a@example.com', password: 'password12345', name: 'A' },
      })
      const headers = { cookie: String([registered.headers['set-cookie']].flat()[0]).split(';')[0]! }
      const post = async (url: string, payload?: object) =>
        (await app.inject({ method: 'POST', url, headers, payload })).json() as { id: string }
      const device = await post('/api/devices', { name: 'laptop', kind: 'local' })
      const chat = await post('/api/conversations', { deviceId: device.id, harness: 'mock' })
      // The mock run parks on its permission request, so it stays live.
      await post(`/api/conversations/${chat.id}/prompt`, { text: 'hello' })
      expect(held).toBe(1)
      await post(`/api/conversations/${chat.id}/cancel`)
      await vi.waitFor(() => expect(held).toBe(0))
    } finally {
      await app.close()
      await db.close()
    }
  })
})
