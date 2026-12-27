/**
 * Context Inspector & Steering Note tests (Slices 35 & 36).
 */
import { describe, expect, it } from 'vitest'
import {
  assemblePromptContext,
  diffContextSnapshots,
  estimateTokens,
  type ContextSnapshot,
} from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('assemblePromptContext (Slices 35 & 36)', () => {
  it('orders system → preamble → body → end and matches the prompt text with zero drift', () => {
    const result = assemblePromptContext([
      {
        id: 'steering-note',
        label: 'Steering note',
        kind: 'steering',
        placement: 'end',
        order: 10,
        content: 'Keep answers concise.',
      },
      {
        id: 'user-message',
        label: 'Message',
        kind: 'message',
        placement: 'body',
        order: 20,
        content: 'Explain this diff.',
        required: true,
      },
      {
        id: 'memory',
        label: 'Saved memory',
        kind: 'memory',
        placement: 'preamble',
        order: 40,
        content: 'User prefers TypeScript.',
      },
      {
        id: 'rich-artifact-guidance',
        label: 'Rich artifact guidance',
        kind: 'guidance',
        placement: 'system',
        order: 10,
        content: 'System guidance here.',
        required: true,
      },
    ])

    expect(result.promptText).toBe(
      [
        'System guidance here.',
        'User prefers TypeScript.',
        'Explain this diff.',
        'Keep answers concise.',
      ].join('\n\n'),
    )
    expect(result.blocks.map((b) => b.id)).toEqual([
      'rich-artifact-guidance',
      'memory',
      'user-message',
      'steering-note',
    ])
    expect(result.dropped).toEqual([])
    expect(result.totalEstimatedTokens).toBe(
      estimateTokens('System guidance here.') +
        estimateTokens('User prefers TypeScript.') +
        estimateTokens('Explain this diff.') +
        estimateTokens('Keep answers concise.'),
    )
    expect(result.blocks.every((b) => b.tokenSource === 'estimate')).toBe(true)
  })

  it('drops optional blocks that exceed promptBudgetTokens while preserving required blocks', () => {
    const result = assemblePromptContext(
      [
        {
          id: 'sys',
          label: 'System',
          kind: 'guidance',
          placement: 'system',
          order: 1,
          content: '12345678', // 2 est tokens
          required: true,
        },
        {
          id: 'mem',
          label: 'Memory',
          kind: 'memory',
          placement: 'preamble',
          order: 1,
          content: 'A'.repeat(400), // 100 est tokens
        },
        {
          id: 'msg',
          label: 'Message',
          kind: 'message',
          placement: 'body',
          order: 1,
          content: '12345678', // 2 est tokens
          required: true,
        },
      ],
      { promptBudgetTokens: 20 },
    )

    expect(result.promptText).toBe('12345678\n\n12345678')
    expect(result.dropped).toHaveLength(1)
    expect(result.dropped[0]?.id).toBe('mem')
    expect(result.dropped[0]?.status).toBe('dropped')
    expect(result.dropped[0]?.reason).toContain('exceeded prompt budget')
  })

  it('truncates steering note to its block budget and records the original token count', () => {
    const note = 'S'.repeat(400) // 100 est tokens
    const result = assemblePromptContext([
      {
        id: 'msg',
        label: 'Message',
        kind: 'message',
        placement: 'body',
        order: 1,
        content: 'Hello',
        required: true,
      },
      {
        id: 'steering-note',
        label: 'Steering note',
        kind: 'steering',
        placement: 'end',
        order: 1,
        content: note,
        budgetTokens: 25,
      },
    ])

    const steering = result.blocks.find((b) => b.id === 'steering-note')
    expect(steering?.status).toBe('truncated')
    expect(steering?.originalEstimatedTokens).toBe(100)
    expect(steering?.estimatedTokens).toBe(25)
    expect(steering?.reason).toContain('trimmed to block budget')
    expect(result.promptText.endsWith('S'.repeat(100))).toBe(true)
  })

  it('diffs snapshots across added, removed, and changed blocks', () => {
    const base: ContextSnapshot = {
      id: 's1',
      conversationId: 'c1',
      runId: 'r1',
      model: 'mock',
      promptBudgetTokens: null,
      totalEstimatedTokens: 20,
      blocks: [
        {
          id: 'a',
          label: 'A',
          kind: 'guidance',
          placement: 'system',
          order: 1,
          status: 'included',
          chars: 40,
          estimatedTokens: 10,
          originalEstimatedTokens: 10,
          tokenSource: 'estimate',
        },
        {
          id: 'b',
          label: 'B',
          kind: 'memory',
          placement: 'preamble',
          order: 1,
          status: 'included',
          chars: 40,
          estimatedTokens: 10,
          originalEstimatedTokens: 10,
          tokenSource: 'estimate',
        },
      ],
      dropped: [],
      createdAt: '2026-12-19T00:00:00.000Z',
    }
    const next: ContextSnapshot = {
      ...base,
      id: 's2',
      totalEstimatedTokens: 25,
      blocks: [
        { ...base.blocks[0]!, estimatedTokens: 15, chars: 60 },
        {
          id: 'c',
          label: 'Steering note',
          kind: 'steering',
          placement: 'end',
          order: 1,
          status: 'included',
          chars: 40,
          estimatedTokens: 10,
          originalEstimatedTokens: 10,
          tokenSource: 'estimate',
        },
      ],
    }

    const diff = diffContextSnapshots(base, next)
    expect(diff.totalDeltaTokens).toBe(5)
    expect(diff.items.map((i) => [i.id, i.change, i.deltaTokens])).toEqual([
      ['a', 'changed', 5],
      ['b', 'removed', -10],
      ['c', 'added', 10],
    ])
  })
})

describe('context inspector & steering note routes (Slices 35 & 36)', () => {
  it('enforces auth, creator/sharee boundaries, preview, steering-note persistence, and snapshot diffing', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    const db = await createTestDb()
    const app = await buildApp(db)

    try {
      const ownerReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'ctx-owner@example.com', password: 'password123456', name: 'Owner' },
      })
      expect(ownerReg.statusCode).toBe(200)
      const ownerCookie = cookieOf(ownerReg)
      const ownerBody = ownerReg.json() as { user: { id: string }; org: { id: string } }

      const addSharee = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { email: 'ctx-sharee@example.com', password: 'password123456', name: 'Sharee', role: 'member' },
      })
      expect(addSharee.statusCode).toBe(200)
      const shareeLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'ctx-sharee@example.com', password: 'password123456' },
      })
      expect(shareeLogin.statusCode).toBe(200)
      const shareeCookie = cookieOf(shareeLogin)
      const shareeId = (shareeLogin.json() as { user: { id: string } }).user.id

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { name: 'Mock Box', kind: 'local' },
      })
      expect(devRes.statusCode).toBe(200)
      const deviceId = (devRes.json() as { id: string }).id

      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { deviceId, harness: 'mock', title: 'Ctx Test' },
      })
      expect(convRes.statusCode).toBe(200)
      const convId = (convRes.json() as { id: string }).id

      // Anonymous -> 401
      expect(
        (await app.inject({ method: 'GET', url: `/api/conversations/${convId}/context/inspector` }))
          .statusCode,
      ).toBe(401)

      // Foreign member -> 404
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/conversations/${convId}/context/inspector`,
            headers: { cookie: shareeCookie },
          })
        ).statusCode,
      ).toBe(404)

      // Owner sets steering note
      const noteRes = await app.inject({
        method: 'PUT',
        url: `/api/conversations/${convId}/steering-note`,
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { steeringNote: 'Always cite file paths.', budgetTokens: 200 },
      })
      expect(noteRes.statusCode).toBe(200)
      expect(noteRes.json()).toEqual({
        conversationId: convId,
        steeringNote: 'Always cite file paths.',
        steeringNoteBudgetTokens: 200,
      })

      // Invalid steering note budget -> 400
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/conversations/${convId}/steering-note`,
            headers: { cookie: ownerCookie, 'content-type': 'application/json' },
            payload: { steeringNote: 'x', budgetTokens: 10 },
          })
        ).statusCode,
      ).toBe(400)

      // Preview includes steering-note at placement 'end' without creating a snapshot
      const prevRes = await app.inject({
        method: 'POST',
        url: `/api/conversations/${convId}/context/preview`,
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { text: 'Check this file.' },
      })
      expect(prevRes.statusCode).toBe(200)
      const prevBody = prevRes.json() as { blocks: { id: string; placement: string }[] }
      const steeringBlock = prevBody.blocks.find((b) => b.id === 'steering-note')
      expect(steeringBlock?.placement).toBe('end')
      expect(prevBody.blocks.map((b) => b.id)).toContain('memory-auto-extract-guidance')

      // No snapshot saved by preview alone
      const beforeRun = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/context/inspector`,
        headers: { cookie: ownerCookie },
      })
      expect(beforeRun.statusCode).toBe(200)
      expect((beforeRun.json() as { latest: unknown }).latest).toBeNull()

      // Share conversation with sharee (view-only): sharee can inspect, cannot edit steering note or preview
      await db.run(
        `INSERT INTO conversation_shares (org_id, conversation_id, shared_with_user_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [ownerBody.org.id, convId, shareeId, ownerBody.user.id, new Date().toISOString()],
      )
      const shareeInspect = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/context/inspector`,
        headers: { cookie: shareeCookie },
      })
      expect(shareeInspect.statusCode).toBe(200)
      const shareeInspectBody = shareeInspect.json() as {
        steeringNote: string | null
        steeringNoteBudgetTokens: number | null
      }
      expect(shareeInspectBody.steeringNote).toBeNull()
      expect(shareeInspectBody.steeringNoteBudgetTokens).toBeNull()
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/conversations/${convId}/steering-note`,
            headers: { cookie: shareeCookie, 'content-type': 'application/json' },
            payload: { steeringNote: 'hijack' },
          })
        ).statusCode,
      ).toBe(404)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/conversations/${convId}/context/preview`,
            headers: { cookie: shareeCookie, 'content-type': 'application/json' },
            payload: { text: 'hijack' },
          })
        ).statusCode,
      ).toBe(404)
    } finally {
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    }
  })
})
