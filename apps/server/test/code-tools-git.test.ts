/** Branch and commit diffs, and switching branches, on both kinds of device. */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitCompare, GitRefs } from '@morehelm/shared'
import { ALLOW_LOCAL_TERMINAL_ENV } from '../src/device/local.js'
import { codeToolsHub } from './helpers/code-tools.js'

describe.each(['open-terminal', 'local'] as const)('git tools on an %s device', (kind) => {
  let hub: Awaited<ReturnType<typeof codeToolsHub>>
  let previous: string | undefined

  beforeEach(async () => {
    previous = process.env[ALLOW_LOCAL_TERMINAL_ENV]
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'
    hub = await codeToolsHub()
    if (kind === 'local') {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: hub.alice,
        payload: { name: 'here', kind: 'local' },
      })
      hub.device.id = res.json().id
    }
    hub.git('init', '-q', '-b', 'main')
    hub.git('config', 'user.email', 'alice@example.com')
    hub.git('config', 'user.name', 'Alice')
    await writeFile(join(hub.dir, 'a.txt'), 'one\n')
    hub.git('add', '-A')
    hub.git('commit', '-qm', 'first')
    hub.git('switch', '-qc', 'feature')
    await writeFile(join(hub.dir, 'b.txt'), 'new on the branch\n')
    hub.git('add', '-A')
    hub.git('commit', '-qm', 'add b')
  })
  afterEach(async () => {
    await hub.close()
    if (previous === undefined) delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
    else process.env[ALLOW_LOCAL_TERMINAL_ENV] = previous
  })

  const at = () => `path=${encodeURIComponent(hub.dir)}`
  const compare = (query: string) => hub.call('GET', `/git/compare?${at()}&${query}`)

  it('lists branches and commits, and diffs the branch or one commit', async () => {
    const refs = (await hub.call('GET', `/git/refs?${at()}`)).json() as GitRefs
    expect(refs).toMatchObject({ current: 'feature', base: 'main', branches: ['feature', 'main'] })
    expect(refs.commits.map((c) => c.subject)).toEqual(['add b', 'first'])

    const branch = (await compare('base=main')).json() as GitCompare
    expect(branch.diff).toContain('+new on the branch')
    expect(branch.diff).not.toContain('a.txt')
    const first = (await compare(`commit=${refs.commits[1]!.sha}`)).json() as GitCompare
    expect(first.diff).toContain('+one')
    expect(first.diff).not.toContain('b.txt')
  })

  it('takes only refs that exist, never an option', async () => {
    for (const query of ['base=--output%3Dstolen', 'commit=--all', 'base=nope', '']) {
      expect((await compare(query)).statusCode, query).toBe(400)
    }
    await expect(readFile(join(hub.dir, 'stolen'))).rejects.toThrow()
    expect((await hub.call('GET', `/git/refs?${at()}`, undefined, hub.bob)).statusCode).toBe(404)
  })

  const branchTo = (name: string, create = false, user = hub.alice) =>
    hub.call('POST', '/git/branch', { path: hub.dir, name, create }, user)
  const text = (file: string) => readFile(join(hub.dir, file), 'utf8')

  it('switches and creates, carrying uncommitted work along', async () => {
    await writeFile(join(hub.dir, 'a.txt'), 'edited\n')
    expect((await branchTo('main')).statusCode).toBe(200)
    expect(hub.git('branch', '--show-current')).toBe('main')
    expect((await branchTo('next', true)).statusCode).toBe(200)
    expect(hub.git('branch', '--show-current')).toBe('next')
    expect(await text('a.txt')).toBe('edited\n')
  })

  it('refuses rather than lose a changed, untracked or ignored file', async () => {
    // main has no b.txt, and its own a.txt differs from the one on this branch.
    await writeFile(join(hub.dir, 'a.txt'), 'two\n')
    hub.git('commit', '-qam', 'change a')
    await writeFile(join(hub.dir, 'a.txt'), 'not committed\n')
    const dirty = await branchTo('main')
    expect(dirty.statusCode).toBe(400)
    expect(dirty.json().error).toContain('a.txt')
    expect(await text('a.txt')).toBe('not committed\n')
    hub.git('checkout', '-q', 'a.txt')

    expect((await branchTo('main')).statusCode).toBe(200)
    await writeFile(join(hub.dir, 'b.txt'), 'untracked\n')
    expect((await branchTo('feature')).statusCode).toBe(400)
    await writeFile(join(hub.dir, '.git/info/exclude'), 'b.txt\n')
    expect((await branchTo('feature')).statusCode).toBe(400)
    expect(await text('b.txt')).toBe('untracked\n')
  })

  it('refuses odd names, other users and read-only devices', async () => {
    for (const [name, create] of [['-f', false], ['--discard-changes', false], ['a b', true], ['', true], ['HEAD~1', false]] as const) {
      expect((await branchTo(name, create)).statusCode, name).toBe(400)
    }
    expect((await branchTo('main', false, hub.bob)).statusCode).toBe(404)
    await hub.db.run("UPDATE devices SET sandbox_mode = 'read-only' WHERE id = $1", [hub.device.id])
    // A local device is never sandboxed.
    if (kind === 'open-terminal') expect((await branchTo('main')).statusCode).toBe(403)
    expect(hub.git('branch', '--show-current')).toBe('feature')
  })
})
