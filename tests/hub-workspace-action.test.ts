import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { runWorkspaceAction } from '../apps/web/src/hub-workspace-action.ts'

// Stop and reset answer only `{ ok: true }`; the card must not take that as its status.
describe('hub workspace actions', () => {
  it('reports the status read back from the hub after every action', async () => {
    const calls: string[] = []
    const ok = (name: string) => async () => (calls.push(name), { ok: true })
    const status = { enabled: true, active: false, workspace: null }
    const api = { start: ok('start'), stop: ok('stop'), reset: ok('reset'), status: async () => (calls.push('status'), status) }
    for (const kind of ['start', 'stop', 'reset'] as const) {
      assert.deepEqual(await runWorkspaceAction(kind, api), status)
    }
    assert.deepEqual(calls, ['start', 'status', 'stop', 'status', 'reset', 'status'])
  })
})
