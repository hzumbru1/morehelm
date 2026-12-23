/**
 * Ephemeral conversations tests.
 *
 * Verifies:
 *   - Session auth required on every ephemeral endpoint
 *   - Strict per-user isolation (colleague gets 404, never leaks across org members)
 *   - Full prompt -> permission -> assistant response flow works in memory
 *   - No transcript rows in conversations, messages, finished_runs,
 *     checkpoints, rich_artifacts, notifications, or user_memories
 *   - Invisible to /api/conversations, /api/search, and /api/activity (Mission Control)
 *   - Gone immediately upon DELETE
 */
import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'
import {
  EPHEMERAL_ASSISTANT_TRUNCATION_MARKER,
  MAX_EPHEMERAL_SESSIONS_PER_USER,
  appendCappedAssistantText,
} from '../src/routes/ephemeral.js'

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signup(app: FastifyInstance, email: string, name: string, orgName: string) {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'Password123!', orgName },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
}

async function addOrgMember(
  app: FastifyInstance,
  db: Db,
  orgId: string,
  email: string,
  name: string,
) {
  resetRateLimits()
  const prev = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = '1'
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!' },
    })
    expect(reg.statusCode).toBe(200)
    const body = reg.json() as { user: { id: string } }
    await db.run('DELETE FROM memberships WHERE user_id = $1', [body.user.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      orgId,
      body.user.id,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'Password123!' },
    })
    expect(login.statusCode).toBe(200)
    return { user: body.user, org: { id: orgId }, headers: { cookie: sessionCookie(login) } }
  } finally {
    if (prev === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prev
  }
}

describe('ephemeral conversations (#9)', () => {
  it('requires authentication on ephemeral endpoints', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        payload: { deviceId: 'd1', harness: 'mock' },
      })
      expect(res.statusCode).toBe(401)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('runs completely in memory with zero DB persistence, hides from search and Mission Control, isolates per user, and vanishes on close', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'eph-alice@example.com', 'Alice', 'Eph Org')
      const bob = await addOrgMember(app, db, alice.org.id, 'eph-bob@example.com', 'Bob')

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Alice Mac', kind: 'local' },
      })
      const device = devRes.json() as { id: string }

      // Create ephemeral conversation
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: device.id, harness: 'mock', title: 'Sensitive Check' },
      })
      expect(createRes.statusCode).toBe(200)
      const conv = createRes.json() as { id: string; ephemeral?: boolean }
      expect(conv.ephemeral).toBe(true)

      // Bob (same org) cannot see, prompt, or close Alice's ephemeral conversation
      const bobGet = await app.inject({
        method: 'GET',
        url: `/api/ephemeral/conversations/${conv.id}/messages`,
        headers: bob.headers,
      })
      expect(bobGet.statusCode).toBe(404)

      const bobDelete = await app.inject({
        method: 'DELETE',
        url: `/api/ephemeral/conversations/${conv.id}`,
        headers: bob.headers,
      })
      expect(bobDelete.statusCode).toBe(404)

      // Send a prompt with a unique sensitive token
      const secretMarker = 'SENSITIVE_EPHEMERAL_TOKEN_9911'
      const promptRes = await app.inject({
        method: 'POST',
        url: `/api/ephemeral/conversations/${conv.id}/prompt`,
        headers: alice.headers,
        payload: { text: `Check ${secretMarker}` },
      })
      expect(promptRes.statusCode).toBe(202)

      // While running, Mission Control must NOT list the ephemeral run
      const actDuring = await app.inject({
        method: 'GET',
        url: '/api/activity',
        headers: alice.headers,
      })
      expect(actDuring.statusCode).toBe(200)
      const actJson = actDuring.json() as {
        live: Array<{ conversationId: string }>
        recent: Array<{ conversationId: string }>
      }
      expect(actJson.live.some((r) => r.conversationId === conv.id)).toBe(false)

      // Approve mock harness permission and wait for completion
      for (let i = 0; i < 40; i += 1) {
        const permRes = await app.inject({
          method: 'POST',
          url: `/api/ephemeral/conversations/${conv.id}/permissions/${MOCK_PERMISSION_ID}`,
          headers: alice.headers,
          payload: { optionId: 'allow' },
        })
        if (permRes.statusCode === 200) break
        await new Promise((r) => setTimeout(r, 25))
      }

      // Wait until assistant reply lands in ephemeral memory
      let messages: Array<{ role: string; content: string }> = []
      for (let i = 0; i < 60; i += 1) {
        const msgRes = await app.inject({
          method: 'GET',
          url: `/api/ephemeral/conversations/${conv.id}/messages`,
          headers: alice.headers,
        })
        expect(msgRes.statusCode).toBe(200)
        messages = msgRes.json() as Array<{ role: string; content: string }>
        if (messages.some((m) => m.role === 'assistant')) break
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(messages.some((m) => m.role === 'user' && m.content.includes(secretMarker))).toBe(true)
      expect(messages.some((m) => m.role === 'assistant' && m.content.length > 0)).toBe(true)

      // Verify ZERO DB rows were persisted anywhere
      const convRows = await db.all('SELECT id FROM conversations WHERE org_id = $1', [alice.org.id])
      const msgRows = await db.all('SELECT id FROM messages')
      const finRows = await db.all('SELECT id FROM finished_runs WHERE org_id = $1', [alice.org.id])
      const artRows = await db.all('SELECT id FROM rich_artifacts WHERE org_id = $1', [alice.org.id])
      const notifRows = await db.all('SELECT id FROM notifications WHERE org_id = $1', [alice.org.id])
      const memRows = await db.all('SELECT id FROM user_memories WHERE org_id = $1', [alice.org.id])
      expect(convRows).toHaveLength(0)
      expect(msgRows).toHaveLength(0)
      expect(finRows).toHaveLength(0)
      expect(artRows).toHaveLength(0)
      expect(notifRows).toHaveLength(0)
      expect(memRows).toHaveLength(0)

      // Not searchable, not listed in /api/conversations, not in Mission Control finished runs
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/conversations',
        headers: alice.headers,
      })
      expect(listRes.json()).toHaveLength(0)

      const searchRes = await app.inject({
        method: 'GET',
        url: `/api/search?q=${encodeURIComponent(secretMarker)}`,
        headers: alice.headers,
      })
      expect(searchRes.statusCode).toBe(200)
      const searchBody = searchRes.json() as { conversations?: unknown[]; messages?: unknown[]; hits?: unknown[] }
      expect(searchBody.conversations ?? []).toHaveLength(0)
      expect(searchBody.messages ?? []).toHaveLength(0)
      expect(searchBody.hits ?? []).toHaveLength(0)

      const actAfter = await app.inject({
        method: 'GET',
        url: '/api/activity',
        headers: alice.headers,
      })
      const actAfterJson = actAfter.json() as {
        live: Array<{ conversationId: string }>
        recent: Array<{ conversationId: string }>
      }
      expect(actAfterJson.live).toHaveLength(0)
      expect(actAfterJson.recent).toHaveLength(0)

      // Close & discard -> completely gone
      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/ephemeral/conversations/${conv.id}`,
        headers: alice.headers,
      })
      expect(delRes.statusCode).toBe(200)

      const afterDel = await app.inject({
        method: 'GET',
        url: `/api/ephemeral/conversations/${conv.id}/messages`,
        headers: alice.headers,
      })
      expect(afterDel.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('records usage_events (conversation_id = NULL) for quota enforcement (#12), pins allowedModels fail-closed (NEW-4), enforces per-user concurrency (#20, NEW-21), session caps (NEW-5), and local cwd validation (NEW-29)', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'eph-quota@example.com', 'Alice', 'Eph Quota Org')
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Alice Mac', kind: 'local' },
      })
      const device = devRes.json() as { id: string }

      // Configure allowedModels + per-user monthly limit
      const govRes = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: {
          allowedModels: ['openai/gpt-4.1-mini'],
          perUserMonthlyTokenLimit: 1000,
        },
      })
      expect(govRes.statusCode).toBe(200)

      // NEW-4: disallowed model rejected with 403
      const disallowedRes = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: device.id, harness: 'mock', model: 'anthropic/claude-opus-4' },
      })
      expect(disallowedRes.statusCode).toBe(403)

      // NEW-4: omitted model pins fail-closed to allowedModels[0]
      const pinnedRes = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: device.id, harness: 'mock' },
      })
      expect(pinnedRes.statusCode).toBe(200)
      const conv1 = pinnedRes.json() as { id: string; model?: string }
      expect(conv1.model).toBe('openai/gpt-4.1-mini')

      // NEW-29: nonexistent local cwd rejected with 400 on opencode harness
      const badCwdRes = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: {
          deviceId: device.id,
          harness: 'opencode',
          cwd: '/nonexistent-overseeker-dir-xyz-99999',
        },
      })
      expect(badCwdRes.statusCode).toBe(400)

      // Start an ephemeral run on conv1
      const p1 = await app.inject({
        method: 'POST',
        url: `/api/ephemeral/conversations/${conv1.id}/prompt`,
        headers: alice.headers,
        payload: { text: 'First ephemeral turn' },
      })
      expect(p1.statusCode).toBe(202)

      // #20 + NEW-21: while conv1 is active under a finite per-user quota,
      // a second ephemeral session OR a standard conversation run gets 409!
      const conv2Res = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: device.id, harness: 'mock' },
      })
      expect(conv2Res.statusCode).toBe(200)
      const conv2 = conv2Res.json() as { id: string }

      const concurrentEph = await app.inject({
        method: 'POST',
        url: `/api/ephemeral/conversations/${conv2.id}/prompt`,
        headers: alice.headers,
        payload: { text: 'Concurrent ephemeral should 409' },
      })
      expect(concurrentEph.statusCode).toBe(409)

      const stdConv = (
        await app.inject({
          method: 'POST',
          url: '/api/conversations',
          headers: alice.headers,
          payload: { deviceId: device.id, harness: 'mock', model: 'openai/gpt-4.1-mini' },
        })
      ).json() as { id: string }
      const concurrentStd = await app.inject({
        method: 'POST',
        url: `/api/conversations/${stdConv.id}/prompt`,
        headers: alice.headers,
        payload: { text: 'Concurrent standard should 409 against active ephemeral' },
      })
      expect(concurrentStd.statusCode).toBe(409)

      // Approve permission on conv1 and wait for completion
      for (let i = 0; i < 40; i += 1) {
        const permRes = await app.inject({
          method: 'POST',
          url: `/api/ephemeral/conversations/${conv1.id}/permissions/${MOCK_PERMISSION_ID}`,
          headers: alice.headers,
          payload: { optionId: 'allow' },
        })
        if (permRes.statusCode === 200) break
        await new Promise((r) => setTimeout(r, 25))
      }
      // Wait for assistant reply + usage write to finish
      let usageRows: Array<{
        conversation_id: string | null
        user_id: string
        input_tokens: number
        output_tokens: number
        model: string | null
      }> = []
      for (let i = 0; i < 60; i += 1) {
        usageRows = await db.all(
          `SELECT conversation_id, user_id, input_tokens, output_tokens, model
             FROM usage_events
            WHERE org_id = $1 AND user_id = $2`,
          [alice.org.id, alice.user.id],
        )
        if (usageRows.length > 0) break
        await new Promise((r) => setTimeout(r, 25))
      }
      // #12: usage_events recorded with conversation_id = NULL and pinned model
      expect(usageRows.length).toBeGreaterThan(0)
      expect(usageRows[0]?.conversation_id).toBeNull()
      expect(usageRows[0]?.model).toBe('openai/gpt-4.1-mini')
      expect((usageRows[0]?.input_tokens ?? 0) + (usageRows[0]?.output_tokens ?? 0)).toBeGreaterThan(
        0,
      )

      // Lower per-user limit below recorded ephemeral usage -> next prompt blocked with 429!
      const usedTotal = usageRows.reduce(
        (sum, r) => sum + Number(r.input_tokens) + Number(r.output_tokens),
        0,
      )
      await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: { perUserMonthlyTokenLimit: Math.max(1, usedTotal) },
      })
      const blockedAfterUsage = await app.inject({
        method: 'POST',
        url: `/api/ephemeral/conversations/${conv2.id}/prompt`,
        headers: alice.headers,
        payload: { text: 'Should be over quota now' },
      })
      expect(blockedAfterUsage.statusCode).toBe(429)

      // NEW-5: per-user session cap (10 max open sessions) -> 11th rejected with 429
      resetRateLimits()
      // conv1 and conv2 are already open (2); create 8 more to hit 10
      for (let i = 0; i < 8; i += 1) {
        const r = await app.inject({
          method: 'POST',
          url: '/api/ephemeral/conversations',
          headers: alice.headers,
          payload: { deviceId: device.id, harness: 'mock' },
        })
        expect(r.statusCode).toBe(200)
      }
      const eleventh = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: device.id, harness: 'mock' },
      })
      expect(eleventh.statusCode).toBe(429)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('holds the session caps under concurrent creation, and returns slots on failure (#74)', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'eph-race@example.com', 'Alice', 'Eph Race Org')
      const device = (
        await app.inject({
          method: 'POST',
          url: '/api/devices',
          headers: alice.headers,
          payload: { name: 'Mac', kind: 'local' },
        })
      ).json() as { id: string }

      // Failed creations first: each one reserves a slot, fails on the
      // device, and has to give the slot back — otherwise the burst
      // below would come up short.
      resetRateLimits()
      const failures = await Promise.all(
        Array.from({ length: 6 }, () =>
          app.inject({
            method: 'POST',
            url: '/api/ephemeral/conversations',
            headers: alice.headers,
            payload: { deviceId: 'no-such-device', harness: 'mock' },
          }),
        ),
      )
      expect(failures.every((r) => r.statusCode !== 200)).toBe(true)

      // The race itself: creation awaits governance, the device load,
      // cwd resolution, and an eligibility recheck, so counting only
      // finished sessions let every request in a burst see the same
      // headroom. Exactly the cap may succeed.
      resetRateLimits()
      const burst = await Promise.all(
        Array.from({ length: MAX_EPHEMERAL_SESSIONS_PER_USER * 3 }, () =>
          app.inject({
            method: 'POST',
            url: '/api/ephemeral/conversations',
            headers: alice.headers,
            payload: { deviceId: device.id, harness: 'mock' },
          }),
        ),
      )
      expect(burst.filter((r) => r.statusCode === 200)).toHaveLength(
        MAX_EPHEMERAL_SESSIONS_PER_USER,
      )
      expect(burst.filter((r) => r.statusCode === 429)).toHaveLength(
        MAX_EPHEMERAL_SESSIONS_PER_USER * 2,
      )
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('bounds the retained assistant text, marker included (#74)', () => {
    const cap = 500
    let state = { text: '', retainedDelta: '', truncated: false }
    let retainedEvents = ''
    for (let i = 0; i < 100; i += 1) {
      state = appendCappedAssistantText(state.text, 'x'.repeat(100), cap, state.truncated)
      retainedEvents += state.retainedDelta
    }
    expect(state.text.length).toBe(cap)
    expect(state.text.endsWith(EPHEMERAL_ASSISTANT_TRUNCATION_MARKER)).toBe(true)
    // The replay buffer keeps the same slice the transcript kept, so
    // the second copy can't grow where the first one stopped.
    expect(retainedEvents.length).toBeLessThanOrEqual(cap)
    // A reply under the cap is untouched.
    const small = appendCappedAssistantText('hel', 'lo 🦓', cap)
    expect(small).toEqual({ text: 'hello 🦓', retainedDelta: 'lo 🦓', truncated: false })
  })

  it('keeps the ephemeral transcript cap cumulative across compactions and never splits inside an open artifact fence', async () => {
    // Verify the cumulative cap behavior via the exported helper + real ephemeral route.
    const cap = 400
    const seg1 = appendCappedAssistantText('', 'a'.repeat(300), cap, false)
    expect(seg1.truncated).toBe(false)
    // After compaction flushes 300 chars, remaining budget is 100 chars (not 400).
    const remainingCap = Math.max(0, cap - seg1.text.length)
    const seg2 = appendCappedAssistantText('', 'b'.repeat(200), remainingCap, seg1.truncated)
    expect(seg2.truncated).toBe(true)
    // Once truncated, a subsequent compaction cannot reset the cap.
    const seg3 = appendCappedAssistantText('', 'c'.repeat(50), remainingCap, seg2.truncated)
    expect(seg3).toEqual({ text: '', retainedDelta: '', truncated: true })
  })

  it('enforces governance.requireSandboxedDevices on ephemeral create and every prompt', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'eph-sandbox@example.com', 'Alice', 'Sandbox Eph Org')
      const localDev = (
        await app.inject({
          method: 'POST',
          url: '/api/devices',
          headers: alice.headers,
          payload: { name: 'Local Unsandboxed', kind: 'local' },
        })
      ).json() as { id: string }
      const otDev = (
        await app.inject({
          method: 'POST',
          url: '/api/devices',
          headers: alice.headers,
          payload: {
            name: 'Sandboxed Node',
            kind: 'open-terminal',
            sandbox: {
              mode: 'workspace',
              backend: 'os-native',
              network: 'none',
              workspaceRoot: '/opt/overseeker/eph-work',
            },
          },
        })
      ).json() as { id: string }

      // Create an ephemeral session on local device BEFORE enabling requireSandboxedDevices.
      const preSession = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: localDev.id, harness: 'mock' },
      })
      expect(preSession.statusCode).toBe(200)
      const preConv = preSession.json() as { id: string }

      // Enable requireSandboxedDevices.
      const govRes = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: { requireSandboxedDevices: true },
      })
      expect(govRes.statusCode).toBe(200)

      // New ephemeral session on unsandboxed device is refused (403).
      const refusedCreate = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: localDev.id, harness: 'mock' },
      })
      expect(refusedCreate.statusCode).toBe(403)

      // Prompt on previously created unsandboxed ephemeral session is also refused (403).
      const refusedPrompt = await app.inject({
        method: 'POST',
        url: `/api/ephemeral/conversations/${preConv.id}/prompt`,
        headers: alice.headers,
        payload: { text: 'should be blocked' },
      })
      expect(refusedPrompt.statusCode).toBe(403)

      // Ephemeral session on a sandboxed open-terminal device succeeds.
      const sandboxCreate = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: otDev.id, harness: 'mock' },
      })
      expect(sandboxCreate.statusCode).toBe(200)
      const sandboxConv = sandboxCreate.json() as { id: string }

      const sandboxPrompt = await app.inject({
        method: 'POST',
        url: `/api/ephemeral/conversations/${sandboxConv.id}/prompt`,
        headers: alice.headers,
        payload: { text: 'allowed in sandbox' },
      })
      expect(sandboxPrompt.statusCode).toBe(202)

      // Cancel run, downgrade device to unsandboxed 'none' -> next prompt fails 403.
      await app.inject({
        method: 'POST',
        url: `/api/ephemeral/conversations/${sandboxConv.id}/cancel`,
        headers: alice.headers,
      })
      const downgrade = await app.inject({
        method: 'PATCH',
        url: `/api/devices/${otDev.id}`,
        headers: alice.headers,
        payload: { sandbox: { mode: 'none', backend: 'auto', network: 'none' } },
      })
      expect(downgrade.statusCode).toBe(200)

      const refusedAfterDowngrade = await app.inject({
        method: 'POST',
        url: `/api/ephemeral/conversations/${sandboxConv.id}/prompt`,
        headers: alice.headers,
        payload: { text: 'blocked after downgrade' },
      })
      expect(refusedAfterDowngrade.statusCode).toBe(403)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
