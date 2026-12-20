/**
 * Unit tests for the signed one-time hand-off tokens (src/handoff-tokens.ts)
 * behind `GET /api/workspaces/:id/open`: mint/verify round-trip, signature
 * tampering, expiry, the workspace/user/session bindings, and single-use
 * consumption against an in-memory PGlite database. Route-level behaviour
 * (the SPA mint → navigate flow, cross-site refusal, rate limiting) is
 * covered in test/open.test.ts.
 */
import { describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import {
  HANDOFF_TOKEN_TTL_MS,
  consumeHandoffToken,
  mintHandoffToken,
  verifyHandoffToken,
} from '../src/handoff-tokens.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET_KEY_HEX =
  'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'
const OTHER_SECRET_KEY_HEX =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function testEnv(keyHex: string = TEST_SECRET_KEY_HEX): NodeJS.ProcessEnv {
  return { ...process.env, [INSTANCE_SECRET_KEY_ENV]: keyHex }
}

const BINDING = { workspaceId: 'ws-1', userId: 'user-1', sessionHash: 'a'.repeat(64) }
const NOW = 1_700_000_000_000

describe('handoff token mint/verify', () => {
  it('round-trips a token bound to workspace, user and session', () => {
    const env = testEnv()
    const { token, expiresAt } = mintHandoffToken(BINDING, env, NOW)
    expect(expiresAt).toBe(new Date(NOW + HANDOFF_TOKEN_TTL_MS).toISOString())

    const result = verifyHandoffToken(token, BINDING, env, NOW + 1_000)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.claims.workspaceId).toBe('ws-1')
      expect(result.claims.userId).toBe('user-1')
      expect(result.claims.sessionHash).toBe(BINDING.sessionHash)
      expect(result.claims.expiresAt - result.claims.issuedAt).toBe(HANDOFF_TOKEN_TTL_MS)
      expect(result.claims.jti).not.toBe('')
    }
  })

  it('rejects a tampered payload and a token signed under another key', () => {
    const env = testEnv()
    const { token } = mintHandoffToken(BINDING, env, NOW)
    const [version, payload, signature] = token.split('.')

    // Flip the payload's first character: the signature no longer matches.
    const flipped = (payload?.startsWith('A') ? 'B' : 'A') + (payload?.slice(1) ?? '')
    const tampered = verifyHandoffToken(`${version}.${flipped}.${signature}`, BINDING, env, NOW)
    expect(tampered).toEqual({ ok: false, reason: 'bad_signature' })

    // Same token, verified with a different INSTANCE_SECRET_KEY.
    const otherKey = verifyHandoffToken(token, BINDING, testEnv(OTHER_SECRET_KEY_HEX), NOW)
    expect(otherKey).toEqual({ ok: false, reason: 'bad_signature' })
  })

  it('rejects an expired token', () => {
    const env = testEnv()
    const { token } = mintHandoffToken(BINDING, env, NOW)
    expect(verifyHandoffToken(token, BINDING, env, NOW + HANDOFF_TOKEN_TTL_MS)).toEqual({
      ok: false,
      reason: 'expired',
    })
  })

  it('rejects binding mismatches per field', () => {
    const env = testEnv()
    const { token } = mintHandoffToken(BINDING, env, NOW)
    expect(verifyHandoffToken(token, { ...BINDING, workspaceId: 'ws-2' }, env, NOW)).toEqual({
      ok: false,
      reason: 'binding_mismatch',
    })
    expect(verifyHandoffToken(token, { ...BINDING, userId: 'user-2' }, env, NOW)).toEqual({
      ok: false,
      reason: 'binding_mismatch',
    })
    expect(
      verifyHandoffToken(token, { ...BINDING, sessionHash: 'b'.repeat(64) }, env, NOW),
    ).toEqual({ ok: false, reason: 'binding_mismatch' })
  })

  it('rejects malformed tokens', () => {
    const env = testEnv()
    for (const bad of ['', 'nope', 'h1.only-two', 'h2.a.b', 'h1..']) {
      expect(verifyHandoffToken(bad, BINDING, env, NOW).ok).toBe(false)
    }
  })
})

describe('handoff token consumption', () => {
  it('consumes a token exactly once; the second consume is a replay', async () => {
    const db: Db = await createTestDb()
    try {
      const env = testEnv()
      const { token } = mintHandoffToken(BINDING, env, NOW)
      const verified = verifyHandoffToken(token, BINDING, env, NOW)
      expect(verified.ok).toBe(true)
      if (!verified.ok) throw new Error('unreachable')

      expect(await consumeHandoffToken(db, verified.claims, NOW)).toBe(true)
      expect(await consumeHandoffToken(db, verified.claims, NOW)).toBe(false)

      // A different token (different jti) still consumes fine.
      const second = verifyHandoffToken(
        mintHandoffToken(BINDING, env, NOW).token,
        BINDING,
        env,
        NOW,
      )
      expect(second.ok).toBe(true)
      if (second.ok) {
        expect(await consumeHandoffToken(db, second.claims, NOW)).toBe(true)
      }
    } finally {
      await db.close()
    }
  })
})
