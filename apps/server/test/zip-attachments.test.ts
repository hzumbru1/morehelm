import { Buffer } from 'node:buffer'
import { deflateRawSync } from 'node:zlib'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildZipArchive } from '@morehelm/shared'
import { buildPromptBlocks } from '../src/acp/acp.js'
import { buildApp } from '../src/app.js'
import { extractArchive } from '../src/archive-extract.js'
import { nowIso, type Db } from '../src/db.js'
import { retrieveProjectRagContext } from '../src/project-rag.js'
import { toPromptAttachment } from '../src/prompt-attachments.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'
import { makePdf } from './helpers/pdf-fixture.js'

function zip(files: Record<string, string | Buffer>): Buffer {
  const entries = Object.entries(files).map(([name, content]) => ({ name, content: Buffer.from(content) }))
  return Buffer.from(buildZipArchive(entries, (data) => deflateRawSync(data)))
}

/** Change a field of the first entry's central directory record. */
function patchCentral(archive: Buffer, offset: number, value: number, bytes: 2 | 4): Buffer {
  const at = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + offset
  archive.writeUIntLE(value, at, bytes)
  return archive
}

function row(bytes: Buffer, filename = 'project.zip') {
  return {
    id: 'a',
    org_id: 'o',
    conversation_id: 'c',
    project_id: null,
    filename,
    mime_type: 'application/zip',
    size_bytes: bytes.length,
    data_base64: bytes.toString('base64'),
    created_at: nowIso(),
  }
}

describe('extractArchive', () => {
  it('lists every file and gives the contents of the readable ones', async () => {
    const { text, truncated } = await extractArchive(
      zip({
        'src/main.py': 'print("hi")\n',
        'README.md': '# Héllo',
        'photo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]),
        'report.pdf': makePdf([['Quarterly total 42']]),
      }),
    )
    expect(text).toContain('ZIP archive with 4 files')
    expect(text).toContain('- photo.png (7 B, no readable text)')
    expect(text).toContain('[README.md]\n# Héllo')
    expect(text).toContain('[src/main.py]\nprint("hi")')
    expect(text).toContain('Quarterly total 42')
    expect(truncated).toBe(false)
  })

  it('leaves out system files and does not read dependencies', async () => {
    const { text } = await extractArchive(
      zip({ '__MACOSX/._a.txt': 'x', '.DS_Store': 'x', 'a.txt': 'kept', 'node_modules/dep/index.js': 'VENDORED' }),
    )
    expect(text).toContain('ZIP archive with 2 files')
    expect(text).toContain('node_modules/dep/index.js (8 B, not read)')
    expect(text).not.toContain('VENDORED')
    expect(text).not.toContain('MACOSX')
  })

  it('names a file that is too large and still reads the rest', async () => {
    const { text } = await extractArchive(zip({ 'a-video.mov': Buffer.alloc(11 * 1024 * 1024), 'notes.txt': 'still here' }))
    expect(text).toContain('a-video.mov (11.0 MB, too large to read)')
    expect(text).toContain('still here')
  })

  it('keeps one long file from crowding out the others, and stays within the limit', async () => {
    const long = await extractArchive(zip({ 'a.log': 'x'.repeat(300_000), 'b.txt': 'second file' }))
    expect(long.text).toContain('second file')
    expect(long.truncated).toBe(true)
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}.txt`, 'y'.repeat(40_000)]))
    const capped = await extractArchive(zip(many))
    expect(capped.text.length).toBeLessThan(205_000)
    expect(capped.text).toContain('left out for length')
  })

  it('does not inflate a file past the size it declares', async () => {
    const bomb = patchCentral(zip({ 'bomb.txt': 'A'.repeat(1_000_000) }), 24, 10, 4)
    const { text } = await extractArchive(bomb)
    expect(text).toContain('bomb.txt (10 B, no readable text)')
    expect(text).not.toContain('AAAA')
  })

  it('refuses an archive that is encrypted, broken or unsafe', async () => {
    await expect(extractArchive(patchCentral(zip({ 'a.txt': 'x' }), 8, 1, 2))).rejects.toThrow('encrypted')
    await expect(extractArchive(Buffer.alloc(100, 'PK'))).rejects.toThrow('not a valid')
    await expect(extractArchive(zip({ '../../etc/passwd': 'x' }))).rejects.toThrow('path traversal')
  })
})

describe('a ZIP attached to a prompt', () => {
  it('reaches the agent as text, with or without embedded context', async () => {
    const attachment = await toPromptAttachment(row(zip({ 'app.ts': 'export const answer = 42' })))
    const embedded = JSON.stringify(buildPromptBlocks('look', [attachment], { image: true, audio: false, embeddedContext: true }))
    const inline = JSON.stringify(buildPromptBlocks('look', [attachment], { image: false, audio: false, embeddedContext: false }))
    for (const blocks of [embedded, inline]) {
      expect(blocks).toContain('answer = 42')
      expect(blocks).not.toContain('cannot be passed')
      expect(blocks).not.toContain(attachment.dataBase64)
    }
  })

  it('is still sent when the hub cannot open it, with the reason', async () => {
    const attachment = await toPromptAttachment(row(patchCentral(zip({ 'a.txt': 'x' }), 8, 1, 2)))
    expect(attachment.extractedText).toMatch(/could not be listed.*encrypted/)
  })
})

describe('uploading a ZIP', () => {
  let db: Db
  let app: FastifyInstance
  let cookie: string

  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: { cookie }, payload })

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'zip@example.com', name: 'Zip', password: 'Password123!', orgName: 'Zip Org' },
    })
    cookie = String([res.headers['set-cookie']].flat()[0]).split(';')[0]!
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  const upload = (bytes: Buffer) => ({ filename: 'p.zip', mimeType: 'application/zip', dataBase64: bytes.toString('base64') })

  it('keeps its type in a chat, and anything else called .zip is just a file', async () => {
    const device = (await post('/api/devices', { name: 'Mac', kind: 'local' })).json() as { id: string }
    const chat = (await post('/api/conversations', { deviceId: device.id, harness: 'mock', title: 'Zip' })).json() as { id: string }
    const ok = await post(`/api/conversations/${chat.id}/attachments`, upload(zip({ 'a.txt': 'x' })))
    expect(ok.json().attachment.mimeType).toBe('application/zip')
    const other = await post(`/api/conversations/${chat.id}/attachments`, upload(Buffer.from([0, 1, 2])))
    expect(other.json().attachment.mimeType).toBe('application/octet-stream')
  })

  it('makes its contents searchable in a project', async () => {
    const created = (await post('/api/projects', { name: 'Zipped' })).json() as { id?: string; project?: { id: string } }
    const projectId = created.project?.id ?? created.id!
    const res = await post(`/api/projects/${projectId}/attachments`, upload(zip({ 'docs/plan.md': 'The launch codename is Bluebird.' })))
    expect(res.statusCode).toBe(200)
    const org = await db.get<{ org_id: string }>('SELECT org_id FROM projects WHERE id = $1', [projectId])
    const rag = await retrieveProjectRagContext(db, { orgId: org!.org_id, projectId, query: 'launch codename' })
    expect(rag.promptBlock).toContain('Bluebird')
    expect(rag.promptBlock).toContain('docs/plan.md')
  })
})
