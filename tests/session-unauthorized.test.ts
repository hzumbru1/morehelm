import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldEmitSessionUnauthorized } from '../apps/web/src/session-events.ts'

test('shouldEmitSessionUnauthorized fires only on revoked-session 401 unauthorized outside /api/auth/*', () => {
  assert.equal(
    shouldEmitSessionUnauthorized('/api/devices/dev-1/enable-tunnel', 401, 'unauthorized'),
    true,
  )
  assert.equal(shouldEmitSessionUnauthorized('/api/activity', 401, 'Unauthorized'), true)
  // Must NOT boot the user out when typing a wrong re-auth password/TOTP code in Settings.
  assert.equal(
    shouldEmitSessionUnauthorized('/api/admin/remote-access', 401, 'current password is incorrect'),
    false,
  )
  assert.equal(
    shouldEmitSessionUnauthorized('/api/admin/remote-access', 401, 'invalid two-factor code'),
    false,
  )
  // Auth endpoints themselves handle 401 inline.
  assert.equal(shouldEmitSessionUnauthorized('/api/auth/me', 401, 'unauthorized'), false)
  assert.equal(shouldEmitSessionUnauthorized('/api/auth/login', 401, 'unauthorized'), false)
  // Non-401 statuses never emit session-unauthorized.
  assert.equal(shouldEmitSessionUnauthorized('/api/devices', 403, 'unauthorized'), false)
})
