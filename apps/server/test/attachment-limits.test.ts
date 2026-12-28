import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { exportBackup, validateBackup } from '../src/backup.js'
import { resolveMaxAttachmentBytes, resolveMaxAttachmentsPerPrompt } from '../src/routes/attachments.js'
import { createTestDb } from './helpers/db.js'

const MB = 1024 * 1024

describe('attachment limits', () => {
  it('reads the limits from the environment, within bounds', () => {
    expect(resolveMaxAttachmentBytes({})).toBe(20 * MB)
    expect(resolveMaxAttachmentBytes({ MOREHELM_MAX_ATTACHMENT_MB: '50' })).toBe(50 * MB)
    expect(resolveMaxAttachmentBytes({ MOREHELM_MAX_ATTACHMENT_MB: '5000' })).toBe(100 * MB)
    expect(resolveMaxAttachmentBytes({ MOREHELM_MAX_ATTACHMENT_MB: 'lots' })).toBe(20 * MB)
    expect(resolveMaxAttachmentsPerPrompt({})).toBe(10)
    expect(resolveMaxAttachmentsPerPrompt({ MOREHELM_MAX_ATTACHMENTS_PER_PROMPT: '3' })).toBe(3)
  })

  it('a backup holding a large attachment can be restored', async () => {
    const db = await createTestDb()
    try {
      await db.run(
        `INSERT INTO chat_attachments (id, org_id, conversation_id, filename, mime_type, size_bytes, data_base64, created_at)
         VALUES ('a', 'o', 'c', 'big.txt', 'text/plain', $1, $2, '2026-01-01T00:00:00.000Z')`,
        [6 * MB, Buffer.alloc(6 * MB, 'a').toString('base64')],
      )
      const archive = await exportBackup(db)
      await expect(validateBackup(db, JSON.parse(JSON.stringify(archive)))).resolves.toBeTruthy()
    } finally {
      await db.close()
    }
  })
})
