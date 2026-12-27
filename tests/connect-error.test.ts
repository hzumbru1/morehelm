import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { plainConnectError } from '../apps/web/src/connect-error.ts'

const rust = ['local_agent.rs', 'sandbox.rs']
  .map((file) =>
    readFileSync(new URL(`../apps/desktop/src-tauri/src/${file}`, import.meta.url), 'utf8'),
  )
  .join('\n')

// Real wording from the desktop app, so a change there shows up here.
const cases: Array<[string, RegExp]> = [
  ['An Open Terminal service is already listening at {base_url}. Stop it before launching in sandboxed mode so sandbox isolation is enforced.', /^Another program/],
  ['An Open Terminal service is already running at {base_url} with a different token.', /^Another program/],
  ['Open Terminal is not installed on this computer yet.', /^This computer needs one more part/],
  ['Open Terminal exited early (status: {status}): {detail}', /did not start/],
  ["Container sandbox does not support network 'none'", /only works on a Mac/],
  ['Refusing to mount filesystem root as sandbox workspace; choose a dedicated project directory.', /cannot use that folder/],
  ['Sandbox workspace root must be a directory.', /cannot use that folder/],
  ['No sandbox backend is available on Windows', /needs Docker Desktop or Podman/],
]

test('desktop app errors are shown in plain words', () => {
  for (const [raw, expected] of cases) {
    assert.ok(rust.includes(raw), `the desktop app no longer says: ${raw}`)
    const plain = plainConnectError(raw)
    assert.match(plain, expected)
    assert.doesNotMatch(plain, /sandbox|seatbelt|bwrap|loopback|container/i)
  }
})

test('server folder errors are plain, and unknown errors are kept', () => {
  assert.match(
    plainConnectError('sandbox workspaceRoot must be an absolute path'),
    /cannot use that folder/,
  )
  assert.equal(plainConnectError('Too many devices.'), 'Too many devices.')
})
