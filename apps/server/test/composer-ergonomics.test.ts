/**
 * Composer ergonomics backend tests:
 *   - Message truncate for Edit & Resend / Regenerate
 *   - Interactive folder picker directory listing (`GET /api/devices/:id/dirs`)
 */
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { insertMessage } from '../src/routes/conversations.js'
import { newId, nowIso } from '../src/db.js'
import { createRichArtifact } from '../src/rich-artifacts.js'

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

async function addMember(app: FastifyInstance, db: Db, orgId: string, email: string, name: string) {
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
    return { user: body.user, headers: { cookie: sessionCookie(login) } }
  } finally {
    if (prev === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prev
  }
}

describe('composer ergonomics (#15): message truncate & folder picker dirs', () => {
  it('truncates messages from a target point for edit/regenerate and enforces creator-only access', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'erg-alice@example.com', 'Alice', 'Erg Org')
      const bob = await addMember(app, db, alice.org.id, 'erg-bob@example.com', 'Bob')

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Local Mac', kind: 'local' },
      })
      const device = devRes.json() as { id: string }
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: { deviceId: device.id, harness: 'mock', title: 'Edit Test' },
      })
      const conv = convRes.json() as { id: string }

      const m1 = await insertMessage(db, {
        conversationId: conv.id,
        role: 'user',
        content: 'First prompt',
        createdAt: '2026-12-16T10:00:00.000Z',
      })
      await insertMessage(db, {
        conversationId: conv.id,
        role: 'assistant',
        content: 'First answer',
        createdAt: '2026-12-16T10:00:05.000Z',
      })
      const m3 = await insertMessage(db, {
        conversationId: conv.id,
        role: 'user',
        content: 'Second prompt with typo',
        createdAt: '2026-12-16T10:01:00.000Z',
      })
      await insertMessage(db, {
        conversationId: conv.id,
        role: 'assistant',
        content: 'Second answer',
        createdAt: '2026-12-16T10:01:05.000Z',
      })

      // Share with Bob -> Bob gets 403 on truncate
      await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/share`,
        headers: alice.headers,
        payload: { userId: bob.user.id },
      })
      const bobTrunc = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/messages/${m3.id}/truncate`,
        headers: bob.headers,
      })
      expect(bobTrunc.statusCode).toBe(403)

      // Alice truncates from m3 -> removes m3 + m4, keeps m1 + m2
      const truncRes = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/messages/${m3.id}/truncate`,
        headers: alice.headers,
      })
      expect(truncRes.statusCode).toBe(200)
      expect(truncRes.json()).toEqual({
        ok: true,
        removedCount: 2,
        restoredText: 'Second prompt with typo',
      })

      const remaining = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conv.id}/messages`,
        headers: alice.headers,
      })
      const msgs = remaining.json() as Array<{ id: string; content: string }>
      expect(msgs).toHaveLength(2)
      expect(msgs[0]?.id).toBe(m1.id)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('restores attachments on truncate, cleans up checkpoints/rich_artifacts, and does not carry MCP consent through a fork (#42)', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'erg-att-alice@example.com', 'Alice', 'Erg Org 2')
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Local Mac', kind: 'local' },
      })
      const device = devRes.json() as { id: string }
      const mcpRes = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/github-mcp',
        headers: alice.headers,
        payload: { type: 'local', command: ['npx', '-y', 'github-mcp'] },
      })
      expect(mcpRes.statusCode).toBe(200)

      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: {
          deviceId: device.id,
          harness: 'opencode',
          title: 'Attachment Truncate Test',
          enabledMcpServers: ['github-mcp'],
        },
      })
      const conv = convRes.json() as { id: string }

      expect(convRes.statusCode).toBe(200)
      // Forks never inherit MCP consent (#42), even your own chat's.

      const forkRes = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/fork`,
        headers: alice.headers,
        payload: { deviceId: device.id },
      })
      expect(forkRes.statusCode).toBe(200)
      expect((forkRes.json() as { enabledMcpServers?: string[] }).enabledMcpServers).toBeUndefined()

      // Upload an attachment and attach it to a user message
      const upRes = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/attachments`,
        headers: alice.headers,
        payload: {
          filename: 'spec.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.from('important spec').toString('base64'),
        },
      })
      expect(upRes.statusCode).toBe(200)
      const { attachment } = upRes.json() as {
        attachment: { id: string; filename: string; mimeType: string; sizeBytes: number; createdAt: string }
      }

      const uMsg = await insertMessage(db, {
        conversationId: conv.id,
        role: 'user',
        content: 'Review this spec',
        attachments: [attachment],
        createdAt: '2026-12-16T11:00:00.000Z',
      })
      const aMsg = await insertMessage(db, {
        conversationId: conv.id,
        role: 'assistant',
        content: 'Initial review',
        createdAt: '2026-12-16T11:00:05.000Z',
      })

      // Seed a checkpoint + file and a rich_artifact tied to the truncated turn
      const cpId = newId()
      await db.run(
        `INSERT INTO checkpoints (id, org_id, conversation_id, device_id, user_message_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [cpId, alice.org.id, conv.id, device.id, uMsg.id, nowIso()],
      )
      await db.run(
        `INSERT INTO checkpoint_files (id, checkpoint_id, position, path, kind, existed_before, preimage_base64, captured, capture, size_bytes)
         VALUES ($1, $2, 0, 'a.txt', 'created', 0, NULL, 1, 'pre', 0)`,
        [newId(), cpId],
      )
      const art = await createRichArtifact(db, {
        orgId: alice.org.id,
        kind: 'document',
        title: 'Spec Review',
        content: '# Review',
        origin: 'run',
        createdBy: alice.user.id,
        conversationId: conv.id,
        sourceMessageId: aMsg.id,
      })

      const truncRes = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/messages/${uMsg.id}/truncate`,
        headers: alice.headers,
      })
      expect(truncRes.statusCode).toBe(200)
      const truncBody = truncRes.json() as {
        ok: boolean
        removedCount: number
        restoredText: string
        restoredAttachments?: Array<{ id: string; filename: string }>
      }
      expect(truncBody.restoredText).toBe('Review this spec')
      expect(truncBody.restoredAttachments).toHaveLength(1)
      expect(truncBody.restoredAttachments?.[0]?.id).toBe(attachment.id)

      // Checkpoints + checkpoint_files deleted; rich_artifact source_message_id nulled
      expect(await db.get('SELECT id FROM checkpoints WHERE id = $1', [cpId])).toBeUndefined()
      expect(
        await db.get('SELECT id FROM checkpoint_files WHERE checkpoint_id = $1', [cpId]),
      ).toBeUndefined()
      const artRow = await db.get<{ source_message_id: string | null }>(
        'SELECT source_message_id FROM rich_artifacts WHERE id = $1',
        [art!.id],
      )
      expect(artRow?.source_message_id).toBeNull()
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('lists subdirectories on a local device for the folder picker and isolates per owner', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    const tempRoot = await mkdtemp(join(tmpdir(), 'overseeker-dirs-'))
    try {
      await mkdir(join(tempRoot, 'alpha'))
      await mkdir(join(tempRoot, 'beta'))

      const alice = await signup(app, 'dir-alice@example.com', 'Alice', 'Dir Org')
      const bob = await addMember(app, db, alice.org.id, 'dir-bob@example.com', 'Bob')

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Local Mac', kind: 'local' },
      })
      const device = devRes.json() as { id: string }

      // Bob cannot browse Alice's device -> 404
      const bobDirs = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/dirs?path=${encodeURIComponent(tempRoot)}`,
        headers: bob.headers,
      })
      expect(bobDirs.statusCode).toBe(404)

      // Alice lists subdirectories cleanly
      const aliceDirs = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/dirs?path=${encodeURIComponent(tempRoot)}`,
        headers: alice.headers,
      })
      expect(aliceDirs.statusCode).toBe(200)
      const body = aliceDirs.json() as {
        path: string
        parent: string | null
        directories: Array<{ name: string; path: string }>
      }
      expect(body.directories.map((d) => d.name)).toEqual(['alpha', 'beta'])
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
      await app.close()
      await db.close()
    }
  })
})
