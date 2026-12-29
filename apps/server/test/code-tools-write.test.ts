/** Saving a file from the Files pane. */
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { codeToolsHub } from './helpers/code-tools.js'

describe('saving a file from the Files pane', () => {
  let hub: Awaited<ReturnType<typeof codeToolsHub>>
  let file: string

  beforeEach(async () => {
    hub = await codeToolsHub()
    file = join(hub.dir, 'notes.txt')
    await writeFile(file, 'one\n')
  })
  afterEach(() => hub.close())

  const open = async (path: string) =>
    (await hub.call('GET', `/files/content?path=${encodeURIComponent(path)}`)).json() as {
      content: string
      version: string
    }
  const save = (path: string, content: string, version: string, user = hub.alice) =>
    hub.call('PUT', '/files/content', { path, content, version }, user)
  const sandbox = (mode: string, root: string | null) =>
    hub.db.run('UPDATE devices SET sandbox_mode = $1, sandbox_workspace_root = $2 WHERE id = $3', [
      mode,
      root,
      hub.device.id,
    ])

  it('saves, hands back the new version, and audits the path but not the text', async () => {
    const res = await save(file, 'two\n', (await open(file)).version)
    expect(res.statusCode).toBe(200)
    expect(await readFile(file, 'utf8')).toBe('two\n')
    expect(res.json().version).toBe((await open(file)).version)
    const audit = await hub.db.all<{ metadata_json: string }>(
      "SELECT * FROM audit_events WHERE action = 'device.file_write'",
    )
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit[0])).toContain('notes.txt')
    expect(JSON.stringify(audit[0])).not.toContain('two')
  })

  it('refuses a file that changed since it was opened', async () => {
    const { version } = await open(file)
    await writeFile(file, 'someone else\n')
    const res = await save(file, 'mine\n', version)
    expect(res.statusCode).toBe(409)
    expect(await readFile(file, 'utf8')).toBe('someone else\n')
  })

  it("is closed to another user's session", async () => {
    const res = await save(file, 'bob\n', (await open(file)).version, hub.bob)
    expect(res.statusCode).toBe(404)
    expect(await readFile(file, 'utf8')).toBe('one\n')
  })

  it('refuses read-only devices, .git, and missing files', async () => {
    const { version } = await open(file)
    await mkdir(join(hub.dir, '.git'))
    await writeFile(join(hub.dir, '.git/config'), 'one\n')
    expect((await save(join(hub.dir, '.git/config'), 'x', version)).statusCode).toBe(403)
    expect((await save(join(hub.dir, 'gone.txt'), 'x', version)).statusCode).toBe(404)
    await sandbox('read-only', hub.dir)
    expect((await save(file, 'x', version)).statusCode).toBe(403)
    expect(await readFile(file, 'utf8')).toBe('one\n')
  })

  it('keeps a workspace sandbox inside its folder, through symlinks too', async () => {
    const root = join(hub.dir, 'work')
    await mkdir(root)
    await writeFile(join(root, 'in.txt'), 'one\n')
    await symlink(file, join(root, 'out.txt'))
    await sandbox('workspace', root)
    const { version } = await open(file)

    for (const path of [file, join(root, 'out.txt'), `${root}/../notes.txt`]) {
      expect((await save(path, 'x', version)).statusCode, path).toBe(403)
    }
    expect(await readFile(file, 'utf8')).toBe('one\n')
    expect((await save(join(root, 'in.txt'), 'two\n', version)).statusCode).toBe(200)
  })
})
