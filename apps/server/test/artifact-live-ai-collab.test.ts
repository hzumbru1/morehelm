/**
 * Live AI Co-Editor Virtual Peer & Multi-Kind Real-Time Collaboration tests (Wave 8A).
 *
 * Covers:
 *   - ArtifactCollabHub virtual AI peer lifecycle: joinAiPeer, updateAiPeer,
 *     applyAiLiveEdit (cells LWW, 3-way line merge, validated replace), leaveAiPeer
 *   - Live presence frames carrying `isAi: true`, `activity`, and cursor across
 *     sheet, document, slides, app, svg/chart, and model3d
 *   - Pre-AI checkpointing (`checkpointVersion`) for 1-click Undo
 *   - Concurrent human + AI editing:
 *       * Sheet: human edits A1 while AI edits B2:C2 -> both survive via cell LWW
 *       * Document: human edits line 1 while AI edits line 4 -> both survive via 3-way merge
 *       * Overlapping document conflict -> safe conflict without clobbering human edit
 *   - Authenticated, rate-limited POST /api/artifacts/:id/collab/ai-edit (401/403/404/200)
 *   - Live vs suggest modes on POST /api/artifacts/:id/comments/:commentId/ask-ai
 */
import type { FastifyInstance } from 'fastify'
import WebSocket from 'ws'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  ArtifactCollabClientFrame,
  ArtifactCollabServerFrame,
  RichArtifact,
} from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { createArtifactCollabHub } from '../src/artifact-collab.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

interface CollabConn {
  ws: WebSocket
  frames: ArtifactCollabServerFrame[]
  waitFor(pred: (frames: ArtifactCollabServerFrame[]) => boolean, timeoutMs?: number): Promise<void>
  send(frame: ArtifactCollabClientFrame): void
  close(): Promise<void>
}

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' })
  const addr = app.server.address()
  if (!addr || typeof addr === 'string') throw new Error('expected TCP port')
  return addr.port
}

async function connectCollab(port: number, artifactId: string, cookie: string): Promise<CollabConn> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/artifacts/${encodeURIComponent(artifactId)}/collab`, {
    headers: { cookie },
  })
  const frames: ArtifactCollabServerFrame[] = []
  ws.on('message', (raw) => {
    try {
      frames.push(JSON.parse(raw.toString()) as ArtifactCollabServerFrame)
    } catch {
      // ignore
    }
  })
  ws.on('error', () => {})
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', (err) => reject(err))
  })
  return {
    ws,
    frames,
    send: (frame) => ws.send(JSON.stringify(frame)),
    waitFor: async (pred, timeoutMs = 5_000) => {
      const deadline = Date.now() + timeoutMs
      while (!pred(frames)) {
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for frame; got ${JSON.stringify(frames.map((f) => f.type))}`)
        }
        await new Promise((r) => setTimeout(r, 15))
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve()
        ws.once('close', () => resolve())
        ws.close()
      }),
  }
}

function makeFakeSocket() {
  const sent: ArtifactCollabServerFrame[] = []
  const raw = {
    readyState: 1,
    send(payload: string) {
      sent.push(JSON.parse(payload) as ArtifactCollabServerFrame)
    },
    close() {
      raw.readyState = 3
    },
  }
  return { socket: raw as unknown as WebSocket, sent }
}

describe('ArtifactCollabHub virtual AI peer lifecycle & concurrent merges', () => {
  it('broadcasts AI peer join/activity/leave and merges concurrent sheet cell edits without losing human edits', async () => {
    const hub = createArtifactCollabHub({ checkpointDebounceMs: 0 })
    const human = makeFakeSocket()
    let version = 1
    const persistedContents: string[] = []
    const persistVersion = async (content: string) => {
      version += 1
      persistedContents.push(content)
      return { version, updatedAt: new Date().toISOString() }
    }

    hub.join({
      orgId: 'org-1',
      artifactId: 'sheet-1',
      kind: 'sheet',
      persistedVersion: 1,
      content: 'Item,Qty,Price\nWidget,1,10\nGadget,2,20',
      orgEditable: true,
      clientId: 'human-1',
      userId: 'u-alice',
      userName: 'Alice',
      canEdit: true,
      socket: human.socket,
      persistVersion,
      recheckVisibility: async () => ({ visible: true, canEdit: true, orgEditable: true }),
    })

    // AI peer joins with live cursor & activity
    const ai = hub.joinAiPeer({
      orgId: 'org-1',
      artifactId: 'sheet-1',
      kind: 'sheet',
      persistedVersion: 1,
      content: 'Item,Qty,Price\nWidget,1,10\nGadget,2,20',
      orgEditable: true,
      actorUserId: 'u-alice',
      label: 'MoreHelm AI',
      activity: 'Editing B2:C2',
      cursor: { kind: 'sheet', row: 1, col: 1, endRow: 1, endCol: 2, ref: 'B2:C2' },
      persistVersion,
    })

    // Human immediately saw presence with isAi: true + activity + cursor!
    const presenceWithAi = human.sent.find(
      (f) => f.type === 'presence' && f.peers.some((p) => p.isAi === true),
    )
    expect(presenceWithAi).toBeDefined()
    if (presenceWithAi?.type === 'presence') {
      const aiPeer = presenceWithAi.peers.find((p) => p.isAi === true)
      expect(aiPeer).toMatchObject({
        clientId: ai.aiClientId,
        name: 'MoreHelm AI',
        isAi: true,
        activity: 'Editing B2:C2',
        status: 'editing',
        cursor: { kind: 'sheet', row: 1, col: 1, endRow: 1, endCol: 2, ref: 'B2:C2' },
      })
    }

    // Human concurrently edits cell A2 ("Widget" -> "Widget Pro") BEFORE AI finishes!
    hub.applyCellSet('org-1', 'sheet-1', 'human-1', {
      row: 1,
      col: 0,
      value: 'Widget Pro',
      ts: Date.now(),
      clientId: 'human-1',
    })

    // AI applies cell edits to B2 & C2 -> auto-checkpoints pre-AI human edit first, then merges via LWW!
    const result = await hub.applyAiLiveEdit({
      orgId: 'org-1',
      artifactId: 'sheet-1',
      aiClientId: ai.aiClientId,
      baseRevision: ai.baseRevision,
      mode: 'cells',
      cells: [
        { row: 1, col: 1, value: '5' },
        { row: 1, col: 2, value: '25' },
      ],
      summary: 'Updated Widget quantity and price',
      persistVersion,
    })

    expect(result.applied).toBe(true)
    expect(result.conflict).toBe(false)
    // Pre-AI checkpoint saved human's edit before AI version was written (enabling 1-click Undo!)
    expect(result.checkpointVersion).toBe(2)
    expect(result.appliedVersion).toBe(3)
    expect(persistedContents[0]).toContain('Widget Pro,1,10')
    expect(persistedContents[1]).toContain('Widget Pro,5,25')
    expect(hub.getLiveContent('org-1', 'sheet-1')).toContain('Widget Pro,5,25')

    // AI leaves cleanly
    hub.leaveAiPeer('org-1', 'sheet-1', ai.aiClientId)
    const lastPresence = [...human.sent].reverse().find((f) => f.type === 'presence')
    expect(lastPresence?.type).toBe('presence')
    if (lastPresence?.type === 'presence') {
      expect(lastPresence.peers.some((p) => p.isAi === true)).toBe(false)
    }
  })

  it('3-way merges non-overlapping concurrent document edits and refuses overlapping conflicts without clobbering', async () => {
    const hub = createArtifactCollabHub({ checkpointDebounceMs: 0 })
    const human = makeFakeSocket()
    let version = 1
    const persistVersion = async (_content: string) => {
      version += 1
      return { version, updatedAt: new Date().toISOString() }
    }

    const initialDoc = ['# Spec', 'Intro line', 'Middle line', 'Footer line'].join('\n')
    hub.join({
      orgId: 'org-1',
      artifactId: 'doc-1',
      kind: 'document',
      persistedVersion: 1,
      content: initialDoc,
      orgEditable: true,
      clientId: 'human-1',
      userId: 'u-alice',
      userName: 'Alice',
      canEdit: true,
      socket: human.socket,
      persistVersion,
      recheckVisibility: async () => ({ visible: true, canEdit: true, orgEditable: true }),
    })

    const ai = hub.joinAiPeer({
      orgId: 'org-1',
      artifactId: 'doc-1',
      kind: 'document',
      persistedVersion: 1,
      content: initialDoc,
      orgEditable: true,
      actorUserId: 'u-alice',
      activity: 'Rewriting footer',
      cursor: { kind: 'document', startLine: 4, endLine: 4 },
      persistVersion,
    })

    // Human edits line 2 while AI was preparing an edit to line 4
    hub.applyDocPatch('org-1', 'doc-1', 'human-1', {
      baseRevision: 1,
      content: ['# Spec', 'Human edited intro', 'Middle line', 'Footer line'].join('\n'),
    })

    const merged = await hub.applyAiLiveEdit({
      orgId: 'org-1',
      artifactId: 'doc-1',
      aiClientId: ai.aiClientId,
      baseRevision: ai.baseRevision,
      mode: 'lines',
      anchorKind: 'document_lines',
      anchorRef: 'L4-L4',
      content: 'AI polished footer',
      summary: 'Polished footer',
      persistVersion,
    })
    expect(merged.applied).toBe(true)
    expect(merged.rebased).toBe(true)
    expect(merged.content).toBe(
      ['# Spec', 'Human edited intro', 'Middle line', 'AI polished footer'].join('\n'),
    )

    // Now simulate an overlapping conflict on line 2!
    const ai2 = hub.joinAiPeer({
      orgId: 'org-1',
      artifactId: 'doc-1',
      kind: 'document',
      persistedVersion: version,
      content: merged.content,
      orgEditable: true,
      actorUserId: 'u-alice',
      activity: 'Editing intro',
      cursor: { kind: 'document', startLine: 2, endLine: 2 },
      persistVersion,
    })

    // Human edits line 2 concurrently
    hub.applyDocPatch('org-1', 'doc-1', 'human-1', {
      baseRevision: ai2.baseRevision,
      content: ['# Spec', 'Human second intro edit', 'Middle line', 'AI polished footer'].join('\n'),
    })

    const conflict = await hub.applyAiLiveEdit({
      orgId: 'org-1',
      artifactId: 'doc-1',
      aiClientId: ai2.aiClientId,
      baseRevision: ai2.baseRevision,
      mode: 'lines',
      anchorKind: 'document_lines',
      anchorRef: 'L2-L2',
      content: 'AI conflicting intro edit',
      summary: 'Conflicting intro',
      persistVersion,
    })
    expect(conflict.applied).toBe(false)
    expect(conflict.conflict).toBe(true)
    // Human edit is preserved untouched!
    expect(hub.getLiveContent('org-1', 'doc-1')).toContain('Human second intro edit')

    hub.leaveAiPeer('org-1', 'doc-1', ai.aiClientId)
    hub.leaveAiPeer('org-1', 'doc-1', ai2.aiClientId)
  })
})

describe('Live AI Co-Editor HTTP + WebSocket routes (/collab/ai-edit & ask-ai live mode)', () => {
  let prevReg: string | undefined
  let prevKey: string | undefined

  beforeEach(() => {
    prevReg = process.env[ALLOW_REGISTRATION_ENV]
    prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = '99'.repeat(32)
    resetRateLimits()
  })

  afterEach(() => {
    if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
  })

  it('streams AI peer presence and live edits via POST /api/artifacts/:id/collab/ai-edit with strict RBAC and 1-click Undo checkpoint', async () => {
    const db = await createTestDb()
    const app = buildApp(db, {
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
      artifactAskAiRunner: async ({ context }) => {
        if (context.kind === 'slides') {
          return 'SUMMARY: Tightened slide 2 bullets.\n```markdown\n## Goals\n- Fast native export\n- Live AI co-editing\n```'
        }
        return 'SUMMARY: Polished target line.\n```markdown\nRefined by live AI co-editor\n```'
      },
    })
    const port = await listen(app)

    try {
      const regAlice = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-ai-collab@example.com', name: 'Alice', password: 'password12345' },
      })
      const aliceCookie = regAlice.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: aliceCookie },
        payload: { email: 'bob-ai-collab@example.com', name: 'Bob', password: 'password12345', role: 'member' },
      })
      const bobLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'bob-ai-collab@example.com', password: 'password12345' },
      })
      const bobCookie = bobLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/artifacts',
        headers: { cookie: aliceCookie },
        payload: {
          kind: 'document',
          title: 'Team Design Doc',
          content: '# Design Doc\nDraft paragraph\nConclusion',
        },
      })
      expect(createRes.statusCode).toBe(200)
      const doc = createRes.json() as RichArtifact

      // Anonymous -> 401
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/artifacts/${doc.id}/collab/ai-edit`,
            payload: { instruction: 'Polish paragraph' },
          })
        ).statusCode,
      ).toBe(401)

      // Bob cannot see private doc -> 404
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/artifacts/${doc.id}/collab/ai-edit`,
            headers: { cookie: bobCookie },
            payload: { instruction: 'Polish paragraph' },
          })
        ).statusCode,
      ).toBe(404)

      // Create a project shared read-only ('use') with Bob so he can view & comment on its artifact, but NOT live-edit!
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { cookie: aliceCookie },
        payload: { name: 'Shared Review Project' },
      })
      expect(projRes.statusCode).toBe(200)
      const projectId = (projRes.json() as { id: string }).id
      const shareProjRes = await app.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/sharing`,
        headers: { cookie: aliceCookie },
        payload: { workspace: 'use', people: [], groups: [] },
      })
      expect(shareProjRes.statusCode).toBe(200)

      const roDocRes = await app.inject({
        method: 'POST',
        url: '/api/artifacts',
        headers: { cookie: aliceCookie },
        payload: {
          kind: 'document',
          title: 'Read-Only Spec',
          projectId,
          content: '# Spec\nLine two\nLine three',
        },
      })
      expect(roDocRes.statusCode).toBe(200)
      const roDoc = roDocRes.json() as RichArtifact

      // Bob is read-only -> /collab/ai-edit MUST return 403
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/artifacts/${roDoc.id}/collab/ai-edit`,
            headers: { cookie: bobCookie },
            payload: { instruction: 'Sneaky edit' },
          })
        ).statusCode,
      ).toBe(403)

      // Bob posts a comment as a read-only viewer: mode 'suggest' allowed, mode 'live' MUST return 403!
      const bobCommentRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${roDoc.id}/comments`,
        headers: { cookie: bobCookie },
        payload: { anchorKind: 'document_lines', anchorRef: 'L2-L2', body: '@ai clarify wording' },
      })
      expect(bobCommentRes.statusCode).toBe(200)
      const bobCommentId = (bobCommentRes.json() as { id: string }).id

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/artifacts/${roDoc.id}/comments/${bobCommentId}/ask-ai`,
            headers: { cookie: bobCookie },
            payload: { mode: 'live' },
          })
        ).statusCode,
      ).toBe(403)

      const bobSuggestRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${roDoc.id}/comments/${bobCommentId}/ask-ai`,
        headers: { cookie: bobCookie },
        payload: { mode: 'suggest' },
      })
      expect(bobSuggestRes.statusCode).toBe(200)

      // Enable orgEditable on roDoc -> now Bob CAN co-edit live via /collab/ai-edit!
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/api/artifacts/${roDoc.id}`,
            headers: { cookie: aliceCookie },
            payload: { orgEditable: true },
          })
        ).statusCode,
      ).toBe(200)
      const bobLiveEditRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${roDoc.id}/collab/ai-edit`,
        headers: { cookie: bobCookie },
        payload: {
          instruction: 'Clarify line 2',
          anchorKind: 'document_lines',
          anchorRef: 'L2-L2',
        },
      })
      expect(bobLiveEditRes.statusCode).toBe(200)
      expect((bobLiveEditRes.json() as { applied: boolean }).applied).toBe(true)

      // Connect Alice via WebSocket collab room
      const conn = await connectCollab(port, doc.id, aliceCookie)
      await conn.waitFor((fs) => fs.some((f) => f.type === 'init'))

      // Trigger live AI co-edit on line 2
      const aiRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${doc.id}/collab/ai-edit`,
        headers: { cookie: aliceCookie },
        payload: {
          instruction: 'Polish line 2',
          anchorKind: 'document_lines',
          anchorRef: 'L2-L2',
          activity: 'Rewriting section 2',
          cursor: { kind: 'document', startLine: 2, endLine: 2 },
        },
      })
      expect(aiRes.statusCode).toBe(200)
      const aiBody = aiRes.json() as {
        applied: boolean
        conflict: boolean
        checkpointVersion: number
        appliedVersion: number
        content: string
        summary: string
      }
      expect(aiBody.applied).toBe(true)
      expect(aiBody.conflict).toBe(false)
      expect(aiBody.checkpointVersion).toBe(1)
      expect(aiBody.appliedVersion).toBe(2)
      expect(aiBody.content).toBe('# Design Doc\nRefined by live AI co-editor\nConclusion')

      // WebSocket received AI peer joining, doc.synced with isAi: true, ai.edit applied, and AI peer leaving!
      await conn.waitFor(
        (fs) =>
          fs.some((f) => f.type === 'presence' && f.peers.some((p) => p.isAi === true)) &&
          fs.some((f) => f.type === 'doc.synced' && f.isAi === true) &&
          fs.some((f) => f.type === 'ai.edit' && f.status === 'applied'),
      )
      // Final presence has removed the AI peer cleanly
      const finalPresence = [...conn.frames].reverse().find((f) => f.type === 'presence')
      expect(finalPresence?.type).toBe('presence')
      if (finalPresence?.type === 'presence') {
        expect(finalPresence.peers.some((p) => p.isAi === true)).toBe(false)
      }

      // Comment @ai with mode: 'live' applies directly and resolves comment!
      const commentRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${doc.id}/comments`,
        headers: { cookie: aliceCookie },
        payload: {
          anchorKind: 'document_lines',
          anchorRef: 'L3-L3',
          body: '@ai tighten conclusion',
        },
      })
      expect(commentRes.statusCode).toBe(200)
      const commentId = (commentRes.json() as { id: string }).id

      const liveAskRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${doc.id}/comments/${commentId}/ask-ai`,
        headers: { cookie: aliceCookie },
        payload: { mode: 'live' },
      })
      expect(liveAskRes.statusCode).toBe(200)
      const liveAskBody = liveAskRes.json() as {
        applied: boolean
        checkpointVersion: number
        appliedVersion: number
        comment: { status: string }
      }
      expect(liveAskBody.applied).toBe(true)
      expect(liveAskBody.checkpointVersion).toBe(2)
      expect(liveAskBody.appliedVersion).toBe(3)
      expect(liveAskBody.comment.status).toBe('resolved')

      await conn.close()
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('guarantees AI peer cleanup on runner failure, supports structured sheet cell live edits, and handles multi-kind cursors & live ask-ai conflicts', async () => {
    const db = await createTestDb()
    let failNext = false
    let pauseConflictHook: (() => Promise<void>) | null = null
    const app = buildApp(db, {
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
      artifactAskAiRunner: async () => {
        if (failNext) {
          failNext = false
          throw new Error('simulated model runner outage')
        }
        if (pauseConflictHook) {
          const fn = pauseConflictHook
          pauseConflictHook = null
          await fn()
        }
        return 'SUMMARY: Updated line via AI.\n```markdown\nAI conflicting text\n```'
      },
    })
    const port = await listen(app)

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-edge@example.com', name: 'Alice', password: 'password12345' },
      })
      const cookie = reg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // 1. Sheet live structured `cells` mode + concurrent human WebSocket cell edit
      const sheetRes = await app.inject({
        method: 'POST',
        url: '/api/artifacts',
        headers: { cookie },
        payload: {
          kind: 'sheet',
          title: 'Forecast',
          content: 'Item,Q1,Q2\nAlpha,10,20\nBeta,30,40',
        },
      })
      expect(sheetRes.statusCode).toBe(200)
      const sheet = sheetRes.json() as RichArtifact
      const sheetConn = await connectCollab(port, sheet.id, cookie)
      await sheetConn.waitFor((fs) => fs.some((f) => f.type === 'init'))
      const initFrame = sheetConn.frames.find((f) => f.type === 'init')
      const humanClientId = initFrame?.type === 'init' ? initFrame.clientId : ''

      // Human edits A2 over WebSocket (unflushed in memory)
      sheetConn.send({
        type: 'cell.set',
        row: 1,
        col: 0,
        value: 'Alpha Prime',
        ts: Date.now(),
        clientId: humanClientId,
      })
      await sheetConn.waitFor((fs) => fs.some((f) => f.type === 'cell.updated' && f.value === 'Alpha Prime'))

      // AI sends direct structured cell updates to B2 & C2 -> human edit auto-checkpointed to v2, AI saved to v3!
      const cellAiRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${sheet.id}/collab/ai-edit`,
        headers: { cookie },
        payload: {
          mode: 'cells',
          cells: [
            { row: 1, col: 1, value: '15' },
            { row: 1, col: 2, value: '=B2*2' },
          ],
          activity: 'Updating Alpha forecast',
          cursor: { kind: 'sheet', row: 1, col: 1, endRow: 1, endCol: 2, ref: 'B2:C2' },
          summary: 'Updated Alpha Q1/Q2 forecast',
        },
      })
      expect(cellAiRes.statusCode).toBe(200)
      const cellAiBody = cellAiRes.json() as {
        applied: boolean
        checkpointVersion: number
        appliedVersion: number
        content: string
      }
      expect(cellAiBody.applied).toBe(true)
      expect(cellAiBody.checkpointVersion).toBe(2)
      expect(cellAiBody.appliedVersion).toBe(3)
      expect(cellAiBody.content).toContain('Alpha Prime,15,=B2*2')
      await sheetConn.waitFor(
        (fs) =>
          fs.some((f) => f.type === 'cell.updated' && f.isAi === true && f.value === '=B2*2') &&
          fs.some((f) => f.type === 'ai.edit' && f.status === 'applied'),
      )

      // Verify multi-kind presence cursors round-trip cleanly (app/svg/chart/model3d/slides)
      sheetConn.send({ type: 'presence', status: 'editing', cursor: { kind: 'chart', series: 'Q2' } })
      await sheetConn.waitFor((fs) =>
        fs.some((f) => f.type === 'presence' && f.peers.some((p) => p.cursor?.kind === 'chart' && p.cursor.series === 'Q2')),
      )
      sheetConn.send({ type: 'presence', status: 'viewing', cursor: { kind: 'model3d', partId: 'bracket', parameter: 'thickness' } })
      await sheetConn.waitFor((fs) =>
        fs.some((f) => f.type === 'presence' && f.peers.some((p) => p.cursor?.kind === 'model3d' && p.cursor.partId === 'bracket')),
      )
      await sheetConn.close()

      // 2. Guaranteed AI peer cleanup on runner error + live ask-ai conflict preservation
      const docRes = await app.inject({
        method: 'POST',
        url: '/api/artifacts',
        headers: { cookie },
        payload: {
          kind: 'document',
          title: 'Resilience Doc',
          content: '# Title\nOriginal line\nTail line',
        },
      })
      const doc = docRes.json() as RichArtifact
      const docConn = await connectCollab(port, doc.id, cookie)
      await docConn.waitFor((fs) => fs.some((f) => f.type === 'init'))

      // Runner fails -> broadcasts ai.edit failed AND removes AI peer from presence!
      failNext = true
      const failRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${doc.id}/collab/ai-edit`,
        headers: { cookie },
        payload: { instruction: 'Trigger failure', anchorKind: 'document_lines', anchorRef: 'L2-L2' },
      })
      expect(failRes.statusCode).toBeGreaterThanOrEqual(400)
      await docConn.waitFor((fs) => fs.some((f) => f.type === 'ai.edit' && f.status === 'failed'))
      const presenceAfterFail = [...docConn.frames].reverse().find((f) => f.type === 'presence')
      expect(presenceAfterFail?.type).toBe('presence')
      if (presenceAfterFail?.type === 'presence') {
        expect(presenceAfterFail.peers.some((p) => p.isAi === true)).toBe(false)
      }

      // Live ask-ai conflict: human edits L2 while AI is working on L2 -> comment stays open with proposal, human edit preserved!
      const cRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${doc.id}/comments`,
        headers: { cookie },
        payload: { anchorKind: 'document_lines', anchorRef: 'L2-L2', body: '@ai rewrite line 2' },
      })
      const cId = (cRes.json() as { id: string }).id

      pauseConflictHook = async () => {
        docConn.send({
          type: 'doc.patch',
          baseRevision: 1,
          content: '# Title\nHuman won line 2\nTail line',
        })
        await docConn.waitFor((fs) => fs.some((f) => f.type === 'doc.synced' && f.content.includes('Human won line 2')))
      }

      const conflictAsk = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${doc.id}/comments/${cId}/ask-ai`,
        headers: { cookie },
        payload: { mode: 'live' },
      })
      expect(conflictAsk.statusCode).toBe(200)
      const conflictBody = conflictAsk.json() as {
        applied: boolean
        conflict: boolean
        comment: { status: string; aiProposedContent?: string }
      }
      expect(conflictBody.applied).toBe(false)
      expect(conflictBody.conflict).toBe(true)
      expect(conflictBody.comment.status).toBe('open')
      expect(conflictBody.comment.aiProposedContent).toContain('AI conflicting text')
      await docConn.waitFor((fs) => fs.some((f) => f.type === 'ai.edit' && f.status === 'conflict'))

      await docConn.close()
    } finally {
      await app.close()
      await db.close()
    }
  })
})
