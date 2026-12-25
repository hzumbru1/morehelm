/** What MoreHelm still has to read from when it was called Overseeker. */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { parseModel3dManifest } from '@morehelm/shared'
import { validateBackup } from '../src/backup.js'
import { ensureDeviceWorkspaceDir } from '../src/default-workspace.js'
import { adoptLegacyEnv } from '../src/legacy-names.js'
import { mcpServerTargetHash } from '../src/mcp.js'
import { createTestDb } from './helpers/db.js'

describe('names from before the rename', () => {
  it('uses old settings, unless the new name is set', () => {
    const env: NodeJS.ProcessEnv = {
      OVERSEEKER_SETUP_TOKEN: 'keep-me',
      OVERSEEKER_UPDATES_DIR: '/old',
      MOREHELM_UPDATES_DIR: '',
      PORT: '8787',
    }
    expect(adoptLegacyEnv(env)).toEqual(['OVERSEEKER_SETUP_TOKEN'])
    expect(env.MOREHELM_SETUP_TOKEN).toBe('keep-me')
    expect(env.MOREHELM_UPDATES_DIR).toBe('')
  })

  it('accepts the format name of an old backup, and no other', async () => {
    const db = await createTestDb()
    try {
      const problem = (format: string) =>
        validateBackup(db, { format, formatVersion: 1 }).then(
          () => '',
          (err: Error) => err.message,
        )
      expect(await problem('overseeker-backup')).toContain('manifest is missing')
      expect(await problem('morehelm-backup')).toContain('manifest is missing')
      expect(await problem('other-backup')).toContain('format')
    } finally {
      await db.close()
    }
  })

  it('reads 3D models stored under the old schema name', () => {
    const read = (schema: string) =>
      parseModel3dManifest(
        JSON.stringify({ schema, title: 'Bracket', source: { engine: 'build123d' }, geometry: { glbBlobId: 'blob-1' } }),
      )
    expect(read('overseeker.model3d.v1')).toMatchObject({ schema: 'morehelm.model3d.v1', title: 'Bracket' })
    expect(read('overseeker.model3d.v1')).toEqual(read('morehelm.model3d.v1'))
    expect(read('other.model3d.v1')).toBeNull()
  })

  it('keeps the hash behind consents that were already given', () => {
    expect(
      mcpServerTargetHash({ type: 'remote', command: null, url: 'https://example.com/mcp', environment: {}, headers: {} }, {}),
    ).toBe('b2d9926949d066f8edc958ab3a27044c71b7bbb053d74cc106bc2fafea9703e3')
  })

  it('keeps using a device’s old default folder when it has one', async () => {
    const folders = new Set(['/home/alice', '/home/alice/.overseeker/workspace'])
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const dir = url.searchParams.get('directory') ?? url.searchParams.get('path') ?? '.'
      const path = dir === '.' ? '/home/alice' : dir
      if (req.method !== 'GET' || !folders.has(path)) return void res.writeHead(404).end('{}')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ dir: path, entries: [] }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const config = { baseUrl, token: 'test' }
      expect(await ensureDeviceWorkspaceDir(config)).toBe('/home/alice/.overseeker/workspace')
      folders.add('/home/alice/.morehelm/workspace')
      expect(await ensureDeviceWorkspaceDir(config)).toBe('/home/alice/.morehelm/workspace')
    } finally {
      server.close()
    }
  })
})
