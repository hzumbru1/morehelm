import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deviceState, missingPrograms, modelListNote, onlyThisComputer } from '../apps/web/src/device-state.ts'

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
    ['agent "opencode" is not installed on this device', true, /not installed/, 'setup'],
    ['No models are available', true, /no AI models.*Admins can also share/, 'models'],
    ['this device does not support agent discovery (older Open Terminal?)', true, /too old/, undefined],
    ['spawn EACCES', true, /not working.*Details/, undefined],
    // Neither are these: an error answer is still an answer.
    ['open-terminal agent discovery failed (HTTP 500)', false, /not working/, undefined],
    ['open-terminal agent discovery failed: bad request', false, /not working/, undefined],
    ['open-terminal answered with a redirect (HTTP 302), which the hub does not follow', false, /not working/, undefined],
    ['open-terminal response exceeded 2097152 byte limit', false, /not working/, undefined],
    ['open-terminal returned a non-JSON response', false, /not working/, undefined],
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

test('what only the owner can do is not asked of people a computer is shared with', () => {
  const shared = { ...device, accessLevel: 'full' } as const
  const disconnected = { disconnectedAt: '2026-01-01T00:00:00Z' }
  assert.equal(deviceState({ ...device, ...disconnected }).next, 'Reconnect it to use it again.')
  assert.match(deviceState({ ...shared, ...disconnected }).next, /until its owner reconnects it/)
  for (const error of ['open-terminal rejected the device token (HTTP 401)', 'agent "opencode" is not installed on this device']) {
    assert.doesNotMatch(failed(error).next, /owner/)
    assert.match(deviceState(shared, { agentAvailable: false, error }).next, /Ask its owner/)
  }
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
      dot: 'unknown',
    })
  }
  assert.deepEqual(modelListNote(laptop, { providers: [], error: 'connection timed out.' }), {
    text: 'Laptop is offline. MoreHelm can’t reach it. Check that it is on, connected, and that its firewall lets the hub in.',
    fix: 'device',
    dot: 'offline',
  })
  // A reason we have no words for is shown as it is, because Devices may not have it.
  for (const listed of [
    { providers: [provider({ available: false, error: 'agent exited with code 1: bad config' })] },
    { providers: [], error: 'agent exited with code 1: bad config' },
  ]) {
    assert.deepEqual(modelListNote({ name: 'Hub', kind: 'local' }, listed), {
      text: 'Hub needs attention. It is online, but its agent is not working: agent exited with code 1: bad config',
      fix: 'device',
      dot: 'unknown',
    })
  }
  assert.match(
    modelListNote(laptop, { providers: [], error: 'open-terminal agent discovery failed (HTTP 500)' })!.text,
    /needs attention.*HTTP 500/,
  )
  // The agent works but has nothing to run.
  assert.deepEqual(modelListNote(laptop, { providers: [provider({})] }), {
    text: 'Laptop has no models yet. Sign in to a provider on it. Admins can also share models from another computer in Settings.',
    fix: 'models',
    dot: 'unknown',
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

test('the setup command is offered only to the person who owns the computer', () => {
  const error = 'OpenCode is not installed in this environment'
  assert.equal(deviceState({ ...device, accessLevel: 'full' }, { agentAvailable: false, error }).action, undefined)
})

test('setup does not claim success while a program is missing', () => {
  const tool = (installed: boolean) => ({ installed })
  const status = { openTerminal: tool(true), opencode: tool(false) }
  assert.deepEqual(missingPrograms(status, true), ['OpenCode'])
  // A container brings its own agent.
  assert.deepEqual(missingPrograms(status, false), [])
  assert.deepEqual(missingPrograms({ openTerminal: tool(false), opencode: tool(false) }, false), [])
  assert.deepEqual(missingPrograms({ openTerminal: tool(false), opencode: tool(false) }, true), [
    'Open Terminal',
    'OpenCode',
  ])
})

test('a Claude or Codex list that offers nothing says why', () => {
  const laptop = { name: 'Laptop', kind: 'open-terminal' } as const
  const row = { id: 'claude', name: 'Claude', available: false, error: 'Run "claude" there and sign in.', models: [] }
  assert.equal(
    modelListNote(laptop, { providers: [row] })?.text,
    'Claude is not working on Laptop. Run "claude" there and sign in.',
  )
  assert.equal(modelListNote(laptop, { providers: [{ ...row, available: true, error: undefined, models: [{}] }] }), null)
})
