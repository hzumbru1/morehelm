import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { pollDeviceFlow } from '../apps/web/src/device-flow-poll.ts'

const json = (body: unknown, status = 200) => async () => Response.json(body, { status })

describe('GitHub device sign-in polling', () => {
  it('keeps waiting through outages that say nothing about the sign-in', async () => {
    for (const send of [
      async () => { throw new TypeError('Failed to fetch') },
      async () => new Response('<html>Bad gateway</html>', { status: 502 }),
      async () => new Response('', { status: 503 }),
      json({ error: 'too many requests' }, 429),
    ]) {
      assert.deepEqual(await pollDeviceFlow(send), { status: 'pending' })
    }
  })

  it('stops with the hub\'s own message once the hub gives a definite answer', async () => {
    await assert.rejects(pollDeviceFlow(json({ error: 'session not found; start again' }, 404)), /start again/)
    await assert.rejects(pollDeviceFlow(json({ error: 'token exchange failed' }, 502)), /token exchange failed/)
    await assert.rejects(pollDeviceFlow(async () => new Response('', { status: 403 })), /403/)
  })

  it('passes the hub\'s status through', async () => {
    assert.deepEqual(await pollDeviceFlow(json({ status: 'connected' })), { status: 'connected' })
    assert.deepEqual(await pollDeviceFlow(json({ status: 'pending', interval: 10 })), { status: 'pending', interval: 10 })
  })
})
