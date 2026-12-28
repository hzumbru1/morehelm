/** "Write commit message": the chat's model reads the diff and proposes a message. */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CommitMessageRunner } from '../src/routes/commit-message.js'
import { codeToolsHub } from './helpers/code-tools.js'

describe('writing a commit message with the chat model', () => {
  let hub: Awaited<ReturnType<typeof codeToolsHub>>
  let asked: Parameters<CommitMessageRunner>[0][]
  let chat: string

  beforeEach(async () => {
    asked = []
    hub = await codeToolsHub({
      commitMessageRunner: async (input) => {
        asked.push(input)
        return '```\nAdd a greeting\n\nIt says hello.\n```\n'
      },
    })
    hub.git('init', '-q', '-b', 'main')
    hub.git('config', 'user.email', 'alice@example.com')
    hub.git('config', 'user.name', 'Alice')
    const res = await hub.app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: hub.alice,
      payload: { deviceId: hub.device.id, harness: 'opencode', cwd: hub.dir, model: 'local/some-model' },
    })
    expect(res.statusCode, res.body).toBe(200)
    chat = res.json().id
  })
  afterEach(() => hub.close())

  const write = (stageAll: boolean, user = hub.alice) =>
    hub.app.inject({
      method: 'POST',
      url: `/api/conversations/${chat}/commit-message`,
      headers: user,
      payload: { stageAll },
    })

  it('sends what would be committed to the chat model and tidies the reply', async () => {
    await writeFile(join(hub.dir, 'staged.txt'), 'hello staged\n')
    hub.git('add', 'staged.txt')
    await writeFile(join(hub.dir, 'loose.txt'), 'not staged\n')

    const res = await write(false)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ message: 'Add a greeting\n\nIt says hello.' })
    expect(asked[0]!.model).toBe('local/some-model')
    expect(asked[0]!.prompt).toContain('hello staged')
    expect(asked[0]!.prompt).not.toContain('loose.txt')

    await write(true)
    expect(asked[1]!.prompt).toContain('loose.txt')
    expect(hub.git('status', '--porcelain')).toBe('A  staged.txt\n?? loose.txt')
  })

  it('asks no model when there is nothing to commit, or the chat is not yours', async () => {
    expect((await write(true)).statusCode).toBe(400)
    await writeFile(join(hub.dir, 'a.txt'), 'a\n')
    expect((await write(true, hub.bob)).statusCode).toBe(404)
    expect(asked).toHaveLength(0)
  })
})

describe('writing a commit message through the agent', () => {
  it('runs one plan-mode turn and leaves the chat history alone', async () => {
    const previous = process.env.MOREHELM_ALLOW_MOCK_HARNESS
    process.env.MOREHELM_ALLOW_MOCK_HARNESS = '1'
    const hub = await codeToolsHub()
    try {
      hub.git('init', '-q')
      await writeFile(join(hub.dir, 'a.txt'), 'a\n')
      const made = await hub.app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: hub.alice,
        payload: { deviceId: hub.device.id, harness: 'mock', cwd: hub.dir },
      })
      const res = await hub.app.inject({
        method: 'POST',
        url: `/api/conversations/${made.json().id}/commit-message`,
        headers: hub.alice,
        payload: { stageAll: true },
      })
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json().message).toBeTruthy()
      expect(await hub.db.all('SELECT * FROM messages')).toHaveLength(0)
    } finally {
      await hub.close()
      if (previous === undefined) delete process.env.MOREHELM_ALLOW_MOCK_HARNESS
      else process.env.MOREHELM_ALLOW_MOCK_HARNESS = previous
    }
  })
})
