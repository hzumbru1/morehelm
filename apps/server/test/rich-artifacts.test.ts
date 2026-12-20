/**
 * Rich artifacts tests (see docs/artifacts.md, "Stored rich artifacts").
 *
 * Covers: the shared extractor's new kinds (document / sheet / slides
 * fences), the CSV parser + sheet validation, the slides splitter, the
 * stored-artifact API (create / list / detail / rename / delete),
 * versioning (append-only; history stays readable), tenancy (foreign
 * org = 404, anonymous = 401), the export endpoint (PDF / DOCX / CSV /
 * source, per-kind format gating), and run materialization (an
 * assistant message carrying rich fences becomes stored artifacts
 * exactly once).
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, Project, RichArtifact, RichArtifactSummary } from '@overseeker/shared'
import {
  MAX_RICH_ARTIFACT_CONTENT_LENGTH,
  MAX_SHEET_COLUMNS,
  MAX_SHEET_ROWS,
  extractArtifacts,
  parseCsv,
  richArtifactExceedsStorageCaps,
  sheetGridWindow,
  splitMarkdownTableRow,
  splitSlides,
  validateSheetContent,
} from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes, insertMessage } from '../src/routes/conversations.js'
import { registerProjectRoutes } from '../src/routes/projects.js'
import { registerArtifactRoutes } from '../src/routes/artifacts.js'
import {
  appendRichArtifactVersion,
  getRichArtifactDetail,
  materializeRichArtifacts,
  validateRichArtifactContent,
} from '../src/rich-artifacts.js'
import { parseMarkdownBlocks } from '../src/artifact-export.js'
import { resetRateLimits } from '../src/rate-limit.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

let db: Db
let app: FastifyInstance

async function buildApp(instance: Db): Promise<FastifyInstance> {
  const fastify = Fastify({ forceCloseConnections: true })
  await fastify.register(cookie)
  registerAuthRoutes(fastify, instance)
  registerDeviceRoutes(fastify, instance)
  registerConversationRoutes(fastify, instance)
  registerProjectRoutes(fastify, instance)
  registerArtifactRoutes(fastify, instance)
  await fastify.ready()
  return fastify
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function createConversation(
  user: TestUser,
  payload: Record<string, unknown> = {},
): Promise<Conversation> {
  const deviceRes = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name: 'laptop', kind: 'local' },
  })
  expect(deviceRes.statusCode).toBe(200)
  const device = deviceRes.json() as { id: string }
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId: device.id, harness: 'mock', ...payload },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

async function createProject(user: TestUser, name = 'Project'): Promise<Project> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie: user.cookie },
    payload: { name },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Project
}

async function createArtifact(
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<RichArtifact> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/artifacts',
    headers: { cookie: user.cookie },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as RichArtifact
}

beforeEach(async () => {
  resetRateLimits()
  db = await createTestDb()
  app = await buildApp(db)
})

afterEach(async () => {
  await app.close()
  await db.close()
})

describe('shared extraction for the rich kinds', () => {
  it('detects document, sheet, csv and slides fences with the new kinds', () => {
    const text = [
      'Here you go:',
      '```document',
      '# Quarterly plan',
      '',
      'Body text.',
      '```',
      '```csv',
      'name,score',
      'ada,10',
      '```',
      '```slides',
      '# Title slide',
      '---',
      '# Second slide',
      '```',
    ].join('\n')
    const found = extractArtifacts('m1', text)
    expect(found.map((a) => a.kind)).toEqual(['document', 'sheet', 'slides'])
    expect(found.map((a) => a.language)).toEqual(['document', 'sheet', 'slides'])
    expect(found[0]?.title).toBe('Quarterly plan')
    // A sheet's first line is its header row (data, not a name), so the
    // title is the language fallback rather than the header text.
    expect(found[1]?.title).toBe('Sheet 2')
  })

  it('keeps the existing kinds unchanged', () => {
    const found = extractArtifacts('m1', '```python\nprint(1)\n```\n```markdown\n# Hi\n```')
    expect(found.map((a) => a.kind)).toEqual(['code', 'markdown'])
  })
})

describe('CSV parsing and sheet validation', () => {
  it('parses quoted fields, embedded commas/newlines, CRLF and escaped quotes', () => {
    expect(parseCsv('a,b\r\n"1, one","say ""hi"""\r\n"x\ny",z')).toEqual([
      ['a', 'b'],
      ['1, one', 'say "hi"'],
      ['x\ny', 'z'],
    ])
  })

  it('throws on an unterminated quote', () => {
    expect(() => parseCsv('a,b\n"oops,2')).toThrow(/unterminated/i)
  })

  it('validates sheet shape and reports row/column counts', () => {
    expect(validateSheetContent('a,b,c\n1,2,3')).toEqual({ rows: 2, columns: 3 })
    expect(() => validateSheetContent('')).toThrow(/empty/i)
    expect(() => validateSheetContent('a,b\n"oops,2')).toThrow(/unterminated/i)
    const tooManyRows = Array.from({ length: MAX_SHEET_ROWS + 1 }, () => 'x').join('\n')
    expect(() => validateSheetContent(tooManyRows)).toThrow(/rows/i)
  })
})

describe('slides splitting', () => {
  it('splits on --- lines and ignores a leading separator', () => {
    expect(splitSlides('# One\n---\n# Two\n---\n# Three')).toEqual(['# One', '# Two', '# Three'])
    expect(splitSlides('---\n# One')).toEqual(['# One'])
    expect(splitSlides('# Only')).toEqual(['# Only'])
    expect(splitSlides('# A\n\n---\n\ntext --- more')).toEqual(['# A', 'text --- more'])
  })

  it('does not split on a --- inside a fenced code block (YAML front matter)', () => {
    const deck = [
      '# Intro',
      '',
      '```yaml',
      '---',
      'title: Demo',
      '---',
      '```',
      '',
      '---',
      '# Second',
    ].join('\n')
    expect(splitSlides(deck)).toEqual([
      '# Intro\n\n```yaml\n---\ntitle: Demo\n---\n```',
      '# Second',
    ])
  })

  it('does not split inside tilde fences or an unterminated fence', () => {
    expect(splitSlides('# A\n~~~\n---\n~~~\n---\n# B')).toEqual(['# A\n~~~\n---\n~~~', '# B'])
    expect(splitSlides('# A\n```\ncode\n---\nmore')).toEqual(['# A\n```\ncode\n---\nmore'])
  })

  it('only closes a fence on a same-char fence at least as long, with no info string', () => {
    const deck = ['# A', '````md', '```', '---', '````', '---', '# B'].join('\n')
    expect(splitSlides(deck)).toEqual(['# A\n````md\n```\n---\n````', '# B'])
    // A closing fence carrying an info string does not close, so the
    // --- after it is still inside the block.
    const withInfo = ['# A', '```', 'x', '``` js', '---', '```', '---', '# B'].join('\n')
    expect(splitSlides(withInfo)).toEqual(['# A\n```\nx\n``` js\n---\n```', '# B'])
  })
})

describe('storage-cap agreement (panel helper vs server validator)', () => {
  const sheetOf = (rows: number, cols = 1) =>
    Array.from({ length: rows }, () => Array.from({ length: cols }, () => 'x').join(',')).join('\n')

  it('agrees at the content-length boundary for document and slides', () => {
    for (const kind of ['document', 'slides'] as const) {
      const atCap = 'x'.repeat(MAX_RICH_ARTIFACT_CONTENT_LENGTH)
      expect(richArtifactExceedsStorageCaps(kind, atCap)).toBe(false)
      expect(validateRichArtifactContent(kind, atCap)).toBe(atCap)
      const overCap = 'x'.repeat(MAX_RICH_ARTIFACT_CONTENT_LENGTH + 1)
      expect(richArtifactExceedsStorageCaps(kind, overCap)).toBe(true)
      expect(() => validateRichArtifactContent(kind, overCap)).toThrow(/character limit/)
    }
  })

  it('agrees at the sheet row and column boundaries', () => {
    const atRows = sheetOf(MAX_SHEET_ROWS)
    expect(richArtifactExceedsStorageCaps('sheet', atRows)).toBe(false)
    expect(validateRichArtifactContent('sheet', atRows)).toBe(atRows)
    const overRows = sheetOf(MAX_SHEET_ROWS + 1)
    expect(richArtifactExceedsStorageCaps('sheet', overRows)).toBe(true)
    expect(() => validateRichArtifactContent('sheet', overRows)).toThrow(/rows/)

    const atCols = sheetOf(1, MAX_SHEET_COLUMNS)
    expect(richArtifactExceedsStorageCaps('sheet', atCols)).toBe(false)
    expect(validateRichArtifactContent('sheet', atCols)).toBe(atCols)
    const overCols = sheetOf(1, MAX_SHEET_COLUMNS + 1)
    expect(richArtifactExceedsStorageCaps('sheet', overCols)).toBe(true)
    expect(() => validateRichArtifactContent('sheet', overCols)).toThrow(/columns/)
  })

  it('does not flag malformed sheets (their parse error is the signal)', () => {
    expect(richArtifactExceedsStorageCaps('sheet', 'a,b\n"unterminated,2')).toBe(false)
    expect(() => validateRichArtifactContent('sheet', 'a,b\n"unterminated,2')).toThrow(
      /unterminated/,
    )
  })
})

describe('stored artifact API', () => {
  it('creates, lists (with filters), renames and deletes an artifact', async () => {
    const user = await registerUser('a@example.com', 'A')
    const created = await createArtifact(user, {
      kind: 'document',
      title: 'Launch plan',
      content: '# Launch plan\n\nShip it.',
    })
    expect(created.kind).toBe('document')
    expect(created.currentVersion).toBe(1)
    expect(created.content).toContain('Ship it.')
    expect(created.versions).toHaveLength(1)

    await createArtifact(user, { kind: 'sheet', title: 'Scores', content: 'name,score\nada,10' })
    await createArtifact(user, { kind: 'slides', title: 'Deck', content: '# One\n---\n# Two' })

    const all = await app.inject({ method: 'GET', url: '/api/artifacts', headers: { cookie: user.cookie } })
    expect(all.statusCode).toBe(200)
    expect((all.json() as RichArtifactSummary[]).map((a) => a.kind).sort()).toEqual([
      'document',
      'sheet',
      'slides',
    ])

    const filtered = await app.inject({
      method: 'GET',
      url: '/api/artifacts?kind=sheet',
      headers: { cookie: user.cookie },
    })
    expect((filtered.json() as RichArtifactSummary[]).map((a) => a.title)).toEqual(['Scores'])

    const searched = await app.inject({
      method: 'GET',
      url: '/api/artifacts?q=launch',
      headers: { cookie: user.cookie },
    })
    expect((searched.json() as RichArtifactSummary[]).map((a) => a.title)).toEqual(['Launch plan'])

    const renamed = await app.inject({
      method: 'PATCH',
      url: `/api/artifacts/${created.id}`,
      headers: { cookie: user.cookie },
      payload: { title: 'Launch plan v2' },
    })
    expect(renamed.statusCode).toBe(200)
    expect((renamed.json() as RichArtifactSummary).title).toBe('Launch plan v2')

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/artifacts/${created.id}`,
      headers: { cookie: user.cookie },
    })
    expect(removed.statusCode).toBe(200)
    const gone = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${created.id}`,
      headers: { cookie: user.cookie },
    })
    expect(gone.statusCode).toBe(404)
  })

  it('links an artifact to its conversation and project in the summary', async () => {
    const user = await registerUser('a@example.com', 'A')
    const project = await createProject(user, 'Apollo')
    const conversation = await createConversation(user, { projectId: project.id, title: 'Chat 1' })
    const created = await createArtifact(user, {
      kind: 'document',
      content: '# Notes',
      conversationId: conversation.id,
    })
    expect(created.conversationId).toBe(conversation.id)
    expect(created.projectId).toBe(project.id)
    const list = await app.inject({ method: 'GET', url: '/api/artifacts', headers: { cookie: user.cookie } })
    const summary = (list.json() as RichArtifactSummary[])[0]
    expect(summary?.conversationTitle).toBe('Chat 1')
    expect(summary?.projectName).toBe('Apollo')
  })

  it('rejects unknown kinds, malformed sheets and oversized content', async () => {
    const user = await registerUser('a@example.com', 'A')
    const badKind = await app.inject({
      method: 'POST',
      url: '/api/artifacts',
      headers: { cookie: user.cookie },
      payload: { kind: 'video', content: 'x' },
    })
    expect(badKind.statusCode).toBe(400)

    const badSheet = await app.inject({
      method: 'POST',
      url: '/api/artifacts',
      headers: { cookie: user.cookie },
      payload: { kind: 'sheet', content: 'a,b\n"unterminated,2' },
    })
    expect(badSheet.statusCode).toBe(400)

    const tooBig = await app.inject({
      method: 'POST',
      url: '/api/artifacts',
      headers: { cookie: user.cookie },
      payload: { kind: 'document', content: 'x'.repeat(MAX_RICH_ARTIFACT_CONTENT_LENGTH + 1) },
    })
    expect(tooBig.statusCode).toBe(400)

    const badConversation = await app.inject({
      method: 'POST',
      url: '/api/artifacts',
      headers: { cookie: user.cookie },
      payload: { kind: 'document', content: '# x', conversationId: 'nope' },
    })
    expect(badConversation.statusCode).toBe(404)
  })

  it('appends versions without rewriting history', async () => {
    const user = await registerUser('a@example.com', 'A')
    const created = await createArtifact(user, { kind: 'document', content: '# V1' })
    const v2 = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${created.id}/versions`,
      headers: { cookie: user.cookie },
      payload: { content: '# V2\n\nMore.' },
    })
    expect(v2.statusCode).toBe(200)
    const detail = v2.json() as RichArtifact
    expect(detail.currentVersion).toBe(2)
    expect(detail.content).toContain('More.')
    expect(detail.versions.map((v) => v.version)).toEqual([1, 2])

    const old = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${created.id}/versions/1`,
      headers: { cookie: user.cookie },
    })
    expect(old.statusCode).toBe(200)
    expect((old.json() as { content: string }).content).toBe('# V1')

    const missing = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${created.id}/versions/9`,
      headers: { cookie: user.cookie },
    })
    expect(missing.statusCode).toBe(404)

    // A malformed sheet edit is rejected and does not create a version.
    const sheet = await createArtifact(user, { kind: 'sheet', content: 'a,b\n1,2' })
    const badEdit = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${sheet.id}/versions`,
      headers: { cookie: user.cookie },
      payload: { content: 'a,b\n"broken,2' },
    })
    expect(badEdit.statusCode).toBe(400)
    const sheetDetail = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${sheet.id}`,
      headers: { cookie: user.cookie },
    })
    expect((sheetDetail.json() as RichArtifact).currentVersion).toBe(1)
  })

  it('hides artifacts from other orgs and anonymous callers', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const stranger = await registerUser('stranger@example.com', 'Stranger')
    const created = await createArtifact(owner, { kind: 'document', content: '# Secret plans' })

    for (const url of [`/api/artifacts/${created.id}`, `/api/artifacts/${created.id}/export?format=pdf`]) {
      const foreign = await app.inject({ method: 'GET', url, headers: { cookie: stranger.cookie } })
      expect(foreign.statusCode).toBe(404)
      const anon = await app.inject({ method: 'GET', url })
      expect(anon.statusCode).toBe(401)
    }
    const foreignEdit = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${created.id}/versions`,
      headers: { cookie: stranger.cookie },
      payload: { content: '# hijack' },
    })
    expect(foreignEdit.statusCode).toBe(404)
    const foreignList = await app.inject({
      method: 'GET',
      url: '/api/artifacts',
      headers: { cookie: stranger.cookie },
    })
    expect(foreignList.json() as RichArtifactSummary[]).toEqual([])
  })
})

describe('exports', () => {
  it('exports document PDF/DOCX/source, sheet CSV and slides PDF with per-kind gating', async () => {
    const user = await registerUser('a@example.com', 'A')
    const doc = await createArtifact(user, {
      kind: 'document',
      title: 'Report',
      content: '# Report\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nDone.',
    })
    const pdf = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${doc.id}/export?format=pdf`,
      headers: { cookie: user.cookie },
    })
    expect(pdf.statusCode).toBe(200)
    expect(pdf.headers['content-type']).toContain('application/pdf')
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
    expect(pdf.headers['content-disposition']).toContain('report.pdf')

    const docx = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${doc.id}/export?format=docx`,
      headers: { cookie: user.cookie },
    })
    expect(docx.statusCode).toBe(200)
    expect(docx.rawPayload.subarray(0, 2).toString()).toBe('PK')

    const source = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${doc.id}/export?format=source`,
      headers: { cookie: user.cookie },
    })
    expect(source.statusCode).toBe(200)
    expect(source.body).toContain('# Report')

    const docCsv = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${doc.id}/export?format=csv`,
      headers: { cookie: user.cookie },
    })
    expect(docCsv.statusCode).toBe(400)

    const sheet = await createArtifact(user, { kind: 'sheet', title: 'Data', content: 'a,b\n1,2' })
    const csv = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${sheet.id}/export?format=csv`,
      headers: { cookie: user.cookie },
    })
    expect(csv.statusCode).toBe(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.body).toBe('a,b\n1,2')
    const sheetPdf = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${sheet.id}/export?format=pdf`,
      headers: { cookie: user.cookie },
    })
    expect(sheetPdf.statusCode).toBe(400)

    const deck = await createArtifact(user, { kind: 'slides', title: 'Deck', content: '# One\n---\n# Two' })
    const deckPdf = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${deck.id}/export?format=pdf`,
      headers: { cookie: user.cookie },
    })
    expect(deckPdf.statusCode).toBe(200)
    expect(deckPdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
  })

  it('exports a specific older version when asked', async () => {
    const user = await registerUser('a@example.com', 'A')
    const doc = await createArtifact(user, { kind: 'document', content: '# First' })
    await app.inject({
      method: 'POST',
      url: `/api/artifacts/${doc.id}/versions`,
      headers: { cookie: user.cookie },
      payload: { content: '# Second' },
    })
    const old = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${doc.id}/export?format=source&version=1`,
      headers: { cookie: user.cookie },
    })
    expect(old.body).toBe('# First')
  })
})

describe('run materialization', () => {
  const RICH_REPLY = [
    'Done:',
    '```document',
    '# Spec',
    '',
    'Details.',
    '```',
    '```sheet',
    'name,score',
    'ada,10',
    '```',
    '```slides',
    '# Intro',
    '---',
    '# Body',
    '```',
    '```python',
    'print("not an artifact")',
    '```',
  ].join('\n')

  it('stores rich fences from an assistant message exactly once', async () => {
    const user = await registerUser('a@example.com', 'A')
    const conversation = await createConversation(user)
    const message = await insertMessage(db, {
      conversationId: conversation.id,
      role: 'assistant',
      content: RICH_REPLY,
    })
    // Re-running materialization for the same message must not duplicate.
    await materializeRichArtifacts(db, {
      conversationId: conversation.id,
      messageId: message.id,
      content: RICH_REPLY,
    })
    const list = await app.inject({
      method: 'GET',
      url: `/api/artifacts?conversationId=${conversation.id}`,
      headers: { cookie: user.cookie },
    })
    const summaries = list.json() as RichArtifactSummary[]
    expect(summaries.map((a) => a.kind).sort()).toEqual(['document', 'sheet', 'slides'])
    expect(summaries.every((a) => a.sourceMessageId === message.id)).toBe(true)
    expect(summaries.every((a) => a.origin === 'run')).toBe(true)

    const detail = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${summaries.find((a) => a.kind === 'sheet')?.id}`,
      headers: { cookie: user.cookie },
    })
    expect((detail.json() as RichArtifact).content).toBe('name,score\nada,10')
  })

  it('ignores user messages and non-rich fences', async () => {
    const user = await registerUser('a@example.com', 'A')
    const conversation = await createConversation(user)
    await insertMessage(db, {
      conversationId: conversation.id,
      role: 'user',
      content: '```document\n# Not stored\n```',
    })
    await insertMessage(db, {
      conversationId: conversation.id,
      role: 'assistant',
      content: '```python\nprint(1)\n```',
    })
    const rows = await db.all<{ n: number }>('SELECT COUNT(*) AS n FROM rich_artifacts')
    expect(Number(rows[0]?.n)).toBe(0)
  })

  it('stores a derived title longer than 60 characters intact', async () => {
    const user = await registerUser('a@example.com', 'A')
    const conversation = await createConversation(user)
    const heading = 'T'.repeat(100)
    await insertMessage(db, {
      conversationId: conversation.id,
      role: 'assistant',
      content: '```document\n# ' + heading + '\n\nBody.\n```',
    })
    const list = await app.inject({
      method: 'GET',
      url: '/api/artifacts',
      headers: { cookie: user.cookie },
    })
    const summaries = list.json() as RichArtifactSummary[]
    expect(summaries).toHaveLength(1)
    expect(summaries[0]?.title).toBe(heading)
  })

  it('carries the conversation project onto materialized artifacts', async () => {
    const user = await registerUser('a@example.com', 'A')
    const project = await createProject(user, 'Apollo')
    const conversation = await createConversation(user, { projectId: project.id })
    await insertMessage(db, {
      conversationId: conversation.id,
      role: 'assistant',
      content: '```document\n# In project\n```',
    })
    const rows = await db.all<{ project_id: string | null }>('SELECT project_id FROM rich_artifacts')
    expect(rows[0]?.project_id).toBe(project.id)
  })
})

describe('transaction integrity (review round 3)', () => {
  it('lands concurrent version appends as sequential versions, none lost (Q-A1)', async () => {
    const user = await registerUser('race@example.com', 'Race')
    const created = await createArtifact(user, { kind: 'document', content: '# V1' })
    const contents = ['# edit A', '# edit B', '# edit C', '# edit D']
    const results = await Promise.all(
      contents.map((content) =>
        app.inject({
          method: 'POST',
          url: `/api/artifacts/${created.id}/versions`,
          headers: { cookie: user.cookie },
          payload: { content },
        }),
      ),
    )
    // Before the fix this was 1×200 + 3×500 (the (artifact_id, version)
    // unique constraint) and three of the four edits were silently lost.
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200])
    const detail = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${created.id}`,
      headers: { cookie: user.cookie },
    })
    const body = detail.json() as RichArtifact
    expect(body.currentVersion).toBe(5)
    expect(body.versions.map((v) => v.version)).toEqual([1, 2, 3, 4, 5])
    const stored = await Promise.all(
      [2, 3, 4, 5].map(async (version) => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/artifacts/${created.id}/versions/${version}`,
          headers: { cookie: user.cookie },
        })
        return (res.json() as { content: string }).content
      }),
    )
    expect(stored.sort()).toEqual([...contents].sort())
  })

  it('serializes concurrent appendRichArtifactVersion calls (Q-A1)', async () => {
    const user = await registerUser('race2@example.com', 'Race2')
    const created = await createArtifact(user, { kind: 'document', content: '# V1' })
    const settled = await Promise.allSettled(
      ['a', 'b', 'c', 'd'].map((tag) =>
        appendRichArtifactVersion(db, user.orgId, created.id, `# ${tag}`, user.id),
      ),
    )
    expect(settled.map((s) => s.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
      'fulfilled',
    ])
    const detail = await getRichArtifactDetail(db, user.orgId, created.id)
    expect(detail?.currentVersion).toBe(5)
    expect(detail?.versions.map((v) => v.version)).toEqual([1, 2, 3, 4, 5])
  })

  it('rolls back the artifact row when the version-1 insert fails (Q-A2)', async () => {
    const user = await registerUser('atomic@example.com', 'Atomic')
    await db.exec(`
      CREATE OR REPLACE FUNCTION overseeker_fail_version_insert() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'injected version insert failure'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER overseeker_fail_version_insert
        BEFORE INSERT ON rich_artifact_versions
        FOR EACH ROW EXECUTE FUNCTION overseeker_fail_version_insert();
    `)
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/artifacts',
        headers: { cookie: user.cookie },
        payload: { kind: 'document', content: '# Doomed' },
      })
      expect(res.statusCode).toBe(500)
      // No content-less artifact row may survive the failed create: before
      // the fix the artifact insert committed on its own and the row was
      // left with current_version 1 and no version rows, unrepairable.
      const rows = await db.all<{ n: number }>('SELECT COUNT(*) AS n FROM rich_artifacts')
      expect(Number(rows[0]?.n)).toBe(0)
    } finally {
      await db.exec('DROP TRIGGER IF EXISTS overseeker_fail_version_insert ON rich_artifact_versions')
    }
    const ok = await createArtifact(user, { kind: 'document', content: '# Fine' })
    expect(ok.currentVersion).toBe(1)
    expect(ok.content).toBe('# Fine')
  })

  it('rejects a version row for a nonexistent artifact (Q-A3 foreign key)', async () => {
    await expect(
      db.run(
        `INSERT INTO rich_artifact_versions (id, artifact_id, version, content, created_by, created_at)
         VALUES ('orphan-version', 'no-such-artifact', 1, 'x', NULL, '2026-01-01T00:00:00.000Z')`,
      ),
    ).rejects.toThrow(/foreign key|violates/i)
  })

  it('rolls back the version delete when the artifact delete fails (Q-A3)', async () => {
    const user = await registerUser('del@example.com', 'Del')
    const created = await createArtifact(user, { kind: 'document', content: '# Keep me' })
    await db.exec(`
      CREATE OR REPLACE FUNCTION overseeker_fail_artifact_delete() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'injected artifact delete failure'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER overseeker_fail_artifact_delete
        BEFORE DELETE ON rich_artifacts
        FOR EACH ROW EXECUTE FUNCTION overseeker_fail_artifact_delete();
    `)
    try {
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/artifacts/${created.id}`,
        headers: { cookie: user.cookie },
      })
      expect(res.statusCode).toBe(500)
      // The versions must still be there: before the fix the two DELETEs
      // ran un-transacted, so this left a listed artifact with no content.
      const detail = await app.inject({
        method: 'GET',
        url: `/api/artifacts/${created.id}`,
        headers: { cookie: user.cookie },
      })
      expect(detail.statusCode).toBe(200)
      expect((detail.json() as RichArtifact).content).toBe('# Keep me')
    } finally {
      await db.exec('DROP TRIGGER IF EXISTS overseeker_fail_artifact_delete ON rich_artifacts')
    }
    const gone = await app.inject({
      method: 'DELETE',
      url: `/api/artifacts/${created.id}`,
      headers: { cookie: user.cookie },
    })
    expect(gone.statusCode).toBe(200)
  })

  it('leaves no orphan versions when an append races a delete (Q-A3)', async () => {
    const user = await registerUser('orphan@example.com', 'Orphan')
    const created = await createArtifact(user, { kind: 'document', content: '# V1' })
    await Promise.allSettled([
      app.inject({
        method: 'POST',
        url: `/api/artifacts/${created.id}/versions`,
        headers: { cookie: user.cookie },
        payload: { content: '# racing edit' },
      }),
      app.inject({
        method: 'DELETE',
        url: `/api/artifacts/${created.id}`,
        headers: { cookie: user.cookie },
      }),
    ])
    const orphans = await db.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM rich_artifact_versions v
       WHERE NOT EXISTS (SELECT 1 FROM rich_artifacts a WHERE a.id = v.artifact_id)`,
    )
    expect(Number(orphans[0]?.n)).toBe(0)
  })

  it('never 500s when a rename races a delete (Q-A9)', async () => {
    const user = await registerUser('patchrace@example.com', 'PatchRace')
    for (let i = 0; i < 5; i++) {
      const created = await createArtifact(user, { kind: 'document', content: `# Doc ${i}` })
      const [patch] = await Promise.all([
        app.inject({
          method: 'PATCH',
          url: `/api/artifacts/${created.id}`,
          headers: { cookie: user.cookie },
          payload: { title: 'Renamed' },
        }),
        app.inject({
          method: 'DELETE',
          url: `/api/artifacts/${created.id}`,
          headers: { cookie: user.cookie },
        }),
      ])
      // A rename that loses the race is a 404 (the artifact is gone), not
      // a 500 from dereferencing the vanished row.
      expect([200, 404]).toContain(patch.statusCode)
    }
  })
})

describe('artifact detail payload (Q-A8)', () => {
  it('reads only the current version content, not every version', async () => {
    const user = await registerUser('detail@example.com', 'Detail')
    const created = await createArtifact(user, { kind: 'document', content: '# One' })
    await appendRichArtifactVersion(db, user.orgId, created.id, '# Two', user.id)
    await appendRichArtifactVersion(db, user.orgId, created.id, '# Three', user.id)
    const seen: string[] = []
    const spyDb: Db = {
      ...db,
      all: async <T>(sql: string, params: readonly unknown[] = []) => {
        seen.push(sql)
        return db.all<T>(sql, params)
      },
      get: async <T>(sql: string, params: readonly unknown[] = []) => {
        seen.push(sql)
        return db.get<T>(sql, params)
      },
    }
    const detail = await getRichArtifactDetail(spyDb, user.orgId, created.id)
    expect(detail?.content).toBe('# Three')
    expect(detail?.versions.map((v) => v.version)).toEqual([1, 2, 3])
    // Every content read from the versions table must be pinned to one
    // version; before the fix the detail query selected the content of
    // EVERY version on each read.
    const contentQueries = seen.filter(
      (sql) => /rich_artifact_versions/.test(sql) && /\bcontent\b/.test(sql),
    )
    expect(contentQueries.length).toBeGreaterThan(0)
    for (const sql of contentQueries) expect(sql).toMatch(/version\s*=\s*\$/)
  })
})

describe('export markdown parsing (shared fence + table semantics)', () => {
  it('keeps a code block open across other-char, shorter, or info-carrying fence lines (Q-A7)', () => {
    const doc = [
      '# Tutorial',
      '',
      '````markdown',
      '```js',
      'const x = 1',
      '```',
      '~~~',
      '````',
      '',
      'After.',
    ].join('\n')
    const blocks = parseMarkdownBlocks(doc)
    const code = blocks.filter((b) => b.type === 'code')
    expect(code).toHaveLength(1)
    expect(code[0]).toEqual({ type: 'code', text: '```js\nconst x = 1\n```\n~~~' })
    expect(blocks[blocks.length - 1]).toEqual({ type: 'paragraph', text: 'After.' })
  })

  it('does not close a tilde fence on a backtick line (Q-A7)', () => {
    expect(parseMarkdownBlocks('~~~\n```\n~~~')).toEqual([{ type: 'code', text: '```' }])
  })

  it('treats an escaped pipe as a literal pipe inside one table cell (Q-W2)', () => {
    expect(splitMarkdownTableRow('| A | B \\| C |')).toEqual(['A', 'B | C'])
    const doc = ['| Name | Value |', '| --- | --- |', '| a \\| b | 2 |'].join('\n')
    expect(parseMarkdownBlocks(doc)).toEqual([
      { type: 'table', header: ['Name', 'Value'], rows: [['a | b', '2']] },
    ])
  })
})

describe('sheet grid window accounting (Q-W1)', () => {
  it('governs rendering and the truncation note by the widest row, not the header', () => {
    const header = ['a', 'b']
    const wide = Array.from({ length: 60 }, (_, i) => `c${i}`)
    // Before the fix the grid rendered 50 columns for this sheet with NO
    // truncation note (the note compared against header.length = 2).
    const window = sheetGridWindow([header, wide], 50)
    expect(window).toEqual({ columnCount: 50, totalColumns: 60, columnsTruncated: true })
    expect(sheetGridWindow([header, ['1', '2']], 50)).toEqual({
      columnCount: 2,
      totalColumns: 2,
      columnsTruncated: false,
    })
    expect(sheetGridWindow([], 50)).toEqual({
      columnCount: 0,
      totalColumns: 0,
      columnsTruncated: false,
    })
  })
})

describe('version append optimistic concurrency (C13)', () => {
  it('a save based on a stale version is a 409 naming the current version; a base-less append still appends', async () => {
    const alice = await registerUser('editor@example.com', 'Editor')
    const created = await createArtifact(alice, {
      kind: 'document',
      title: 'Shared doc',
      content: 'version one',
    })
    const id = created.id
    const post = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/api/artifacts/${id}/versions`,
        headers: { cookie: alice.cookie },
        payload,
      })

    // A save based on the current version lands.
    const second = await post({ content: 'version two', baseVersion: 1 })
    expect(second.statusCode).toBe(200)
    expect((second.json() as { currentVersion: number }).currentVersion).toBe(2)

    // A second save still based on version 1 — an editor that never
    // saw version two — used to return 200 and silently displace the
    // newer content. It is now a 409 naming the current version.
    const stale = await post({ content: 'stale overwrite', baseVersion: 1 })
    expect(stale.statusCode).toBe(409)
    expect((stale.json() as { error: string }).error).toContain('current version is 2')

    // Nothing was displaced.
    const detail = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${id}`,
      headers: { cookie: alice.cookie },
    })
    const body = detail.json() as {
      content: string
      currentVersion: number
      versions: Array<{ version: number }>
    }
    expect(body.content).toBe('version two')
    expect(body.currentVersion).toBe(2)
    expect(body.versions.map((v) => v.version).sort()).toEqual([1, 2])

    // A base-less append makes no claim and keeps the append-only
    // behaviour the concurrent-append contract (Q-A1) relies on.
    const third = await post({ content: 'version three' })
    expect(third.statusCode).toBe(200)
    expect((third.json() as { currentVersion: number }).currentVersion).toBe(3)

    // A malformed baseVersion is a 400, not a silent ignore.
    const bad = await post({ content: 'x', baseVersion: 'one' })
    expect(bad.statusCode).toBe(400)
  })
})
