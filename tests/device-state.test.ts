import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deviceState, modelListNote, onlyThisComputer } from '../apps/web/src/device-state.ts'

const device = { kind: 'open-terminal', status: 'online' } as const
const failed = (error: string, reachable?: boolean) =>
  deviceState(device, { agentAvailable: false, error, ...(reachable === undefined ? {} : { reachable }) })

test('a computer whose agent works is ready for a chat', () => {
  const state = deviceState({ ...device, status: 'unknown' }, { agentAvailable: true, reachable: true })
  assert.equal(state.label, 'Ready')
  assert.equal(state.action, 'chat')
})

test('a computer that does not answer is offline, and the raw error stays out of the text', () => {
  const state = failed('open-terminal is unreachable: connect ECONNREFUSED 127.0.0.1:61235', false)
  assert.equal(state.label, 'Offline')
  assert.equal(state.dot, 'offline')
  assert.doesNotMatch(state.next, /ECONNREFUSED|127\.0/)
})

test('a computer that answers but cannot run the agent says what it needs', () => {
  const cases: [string, boolean, RegExp, string | undefined][] = [
    // The hub reports a refused token as unreachable, though the computer answered.
    ['open-terminal rejected the device token (HTTP 401)', false, /new token/, 'token'],
    ['agent "opencode" is not installed on this device', true, /not installed/, undefined],
    ['No models are available', true, /no AI models/, 'models'],
    ['this device does not support agent discovery (older Open Terminal?)', true, /too old/, undefined],
    ['spawn EACCES', true, /could not start/, undefined],
  ]
  for (const [error, reachable, next, action] of cases) {
    const state = failed(error, reachable)
    assert.equal(state.label, 'Needs attention', error)
    assert.match(state.next, next)
    assert.equal(state.action, action, error)
  }
})

test('without a check, the saved status is shown and nothing is claimed about the agent', () => {
  assert.equal(deviceState(device).label, 'Online')
  assert.equal(deviceState({ ...device, status: 'offline' }).label, 'Offline')
  assert.equal(deviceState({ ...device, status: 'unknown' }).label, 'Not checked yet')
  assert.equal(deviceState({ kind: 'local', status: 'online' }).label, 'Ready')
})

test('a disconnected computer says so, whatever the last check found', () => {
  const state = deviceState(
    { ...device, disconnectedAt: '2026-01-01T00:00:00Z' },
    { agentAvailable: true, reachable: true },
  )
  assert.equal(state.label, 'Disconnected')
  assert.equal(state.action, undefined)
})

test('an empty model list says why, and what to do', () => {
  const provider = (over: object) => ({ id: 'opencode', available: true, models: [], ...over })
  const model = [{ id: 'm' }]
  const laptop = { name: 'Laptop', kind: 'open-terminal' } as const
  // Working agent with models: nothing to explain.
  assert.equal(modelListNote(laptop, { providers: [provider({ models: model })] }), null)
  assert.equal(modelListNote(laptop, null), null)
  // The agent is missing: say so even when models shared by another computer are listed.
  const missing = provider({ available: false, error: 'OpenCode is not installed in this environment' })
  const shared = provider({ id: 'shared-desktop', models: model })
  for (const providers of [[missing], [missing, shared]]) {
    assert.deepEqual(modelListNote(laptop, { providers }), {
      text: 'Laptop needs attention. It is online, but the agent is not installed. Run the setup command on it again.',
      fix: 'device',
    })
  }
  assert.deepEqual(modelListNote(laptop, { providers: [], error: 'connection timed out.' }), {
    text: 'Laptop is offline. Turn it on and check that it is connected to the network.',
    fix: 'device',
  })
  // The agent works but has nothing to run.
  assert.deepEqual(modelListNote(laptop, { providers: [provider({})] }), {
    text: 'Laptop has no models yet. Sign in to a provider on it, or share models from another computer in Settings.',
    fix: 'models',
  })
})

test('addresses only the hub computer can open are recognised', () => {
  for (const url of ['http://127.0.0.1:8787', 'http://localhost:8787/', 'https://hub.localhost', 'http://[::1]:8787', 'localhost']) {
    assert.equal(onlyThisComputer(url), true, url)
  }
  for (const url of ['http://100.64.0.1:8787', 'https://hub.example.com', 'https://localhost.example.com', 'https://hub.example.com/localhost', '']) {
    assert.equal(onlyThisComputer(url), false, url)
  }
})
