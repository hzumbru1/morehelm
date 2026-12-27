/** Skills and plugins from a GitHub link or a chat reply. A fake GitHub answers; the network is never used. */
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { parseSkillMarkdown, type OrgImportContentPreview } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { parseGithubLink } from '../src/github-import.js'
import { createTestDb } from './helpers/db.js'

const COMMIT_1 = '1'.repeat(40)
const COMMIT_2 = '2'.repeat(40)
const skill = (name: string, body = 'Do it.') =>
  `---\nname: ${name}\ndescription: About ${name}\n---\n\n# ${name}\n\n${body}\n`

type Files = Record<string, string | { symlink: string }>
/** repo -> commit -> files */
let repos: Record<string, Record<string, Files>>
/** repo -> branch -> commit; HEAD is a branch here */
let refs: Record<string, Record<string, string>>
let redirects: Record<string, string>
let asked: string[]

const fakeGithub = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input))
  asked.push(url.href)
  expect(new Headers(init?.headers).has('authorization')).toBe(false)
  const not = (status: number) => new Response('nope', { status })
  const redirect = redirects[url.href]
  if (redirect) return new Response(null, { status: 302, headers: { location: redirect } })
  if (url.hostname === 'release-assets.githubusercontent.com') return new Response('bundle-bytes')
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  if (url.hostname === 'raw.githubusercontent.com') {
    const [owner, repo, commit, ...path] = parts
    const file = repos[`${owner}/${repo}`]?.[commit!]?.[path.join('/')]
    return typeof file === 'string' ? new Response(file) : not(404)
  }
  if (url.hostname !== 'api.github.com') throw new Error(`unexpected host ${url.hostname}`)
  const repo = `${parts[1]}/${parts[2]}`
  if (!repos[repo]) return not(404)
  if (parts[3] === 'commits') {
    const commit = refs[repo]![parts[4]!]
    return commit ? new Response(commit) : not(422)
  }
  const files = repos[repo]![parts[5]!]
  if (!files) return not(404)
  return Response.json({
    truncated: false,
    tree: Object.entries(files).map(([path, file]) => ({
      path,
      type: 'blob',
      mode: typeof file === 'string' ? '100644' : '120000',
      size: typeof file === 'string' ? file.length : 5,
    })),
  })
}) as typeof fetch

describe('adding skills and plugins from a link', () => {
  let db: Db
  let app: FastifyInstance
  let owner: { cookie: string }
  let member: { cookie: string }

  const cookieOf = (res: { headers: Record<string, unknown> }) => {
    const raw = res.headers['set-cookie']
    return { cookie: String(Array.isArray(raw) ? raw[0] : raw).split(';')[0]! }
  }
  const post = (url: string, payload: object, headers = owner) =>
    app.inject({ method: 'POST', url, headers, payload })
  const preview = async (url: string) => {
    const res = await post('/api/org/import/preview', { url })
    expect(res.statusCode, res.body).toBe(200)
    return res.json() as OrgImportContentPreview
  }
  const add = (seen: OrgImportContentPreview, replace: string[] = []) =>
    post('/api/org/import', { url: seen.source!.link, replace })
  const skills = async () =>
    (await app.inject({ method: 'GET', url: '/api/org/skills', headers: owner })).json() as Array<
      Record<string, unknown>
    >
  const plugins = async () =>
    (await app.inject({ method: 'GET', url: '/api/org/plugins', headers: owner })).json() as Array<
      Record<string, unknown>
    >

  beforeAll(async () => {
    process.env.ALLOW_REGISTRATION = '1'
    db = await createTestDb()
    app = buildApp(db, { githubFetchFn: fakeGithub })
    await app.ready()
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'alice@example.com', name: 'Alice', password: 'Password123!' },
    })
    owner = cookieOf(reg)
    const bob = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'bob@example.com', name: 'Bob', password: 'Password123!' },
    })
    await db.run('UPDATE memberships SET org_id = $1, role = $2 WHERE user_id = $3', [
      reg.json().org.id,
      'member',
      bob.json().user.id,
    ])
    member = cookieOf(
      await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'bob@example.com', password: 'Password123!' },
      }),
    )
  })

  afterAll(async () => {
    delete process.env.ALLOW_REGISTRATION
    await app.close()
    await db.close()
  })

  beforeEach(async () => {
    await db.run('DELETE FROM org_skills')
    await db.run('DELETE FROM org_plugins')
    asked = []
    redirects = {}
    refs = { 'acme/skills': { HEAD: COMMIT_1, main: COMMIT_1, 'feature/new': COMMIT_1 } }
    repos = {
      'acme/skills': {
        [COMMIT_1]: {
          'README.md': 'hi',
          'review/SKILL.md': skill('review'),
          'review/scripts/run.py': 'print(1)',
          'review/notes.md': 'notes',
          'write/SKILL.md': skill('write'),
          'linked/SKILL.md': { symlink: '/etc/passwd' },
        },
        [COMMIT_2]: { 'review/SKILL.md': skill('review', 'Do it better.'), 'write/SKILL.md': skill('write') },
      },
    }
  })

  it('is for owners and admins only, and asks GitHub nothing for anyone else', async () => {
    const url = 'https://github.com/acme/skills'
    for (const path of ['/api/org/import/preview', '/api/org/import']) {
      expect((await post(path, { url }, member)).statusCode).toBe(403)
      expect((await post(path, { url }, { cookie: '' })).statusCode).toBe(401)
    }
    expect(asked).toEqual([])
  })

  it('previews every skill in a repository without saving, then saves that exact commit', async () => {
    const seen = await preview('https://github.com/acme/skills')
    expect(seen.source).toMatchObject({ repo: 'acme/skills', commit: COMMIT_1 })
    expect(seen.skills.map((s) => [s.slug, s.description, s.state])).toEqual([
      ['review', 'About review', 'new'],
      ['write', 'About write', 'new'],
    ])
    expect(seen.skills[0]!.content).toBe(skill('review'))
    expect(seen.notTaken).toEqual([
      { label: 'Scripts and programs', items: ['review/scripts/run.py'], total: 1 },
      { label: 'Other files that came with a skill', items: ['review/notes.md'], total: 1 },
    ])
    expect(await skills()).toEqual([])

    refs['acme/skills']!.HEAD = COMMIT_2
    expect((await add(seen)).json()).toEqual({
      skills: ['review', 'write'],
      plugin: null,
      newMcpServers: [],
    })
    const saved = await skills()
    expect(saved[0]).toMatchObject({ slug: 'review', content: skill('review'), enabled: true })
    expect(saved[0]!.sourceRepo).toBe(
      `https://github.com/acme/skills/blob/HEAD/review/SKILL.md#commit=${COMMIT_1}`,
    )

    // The saved link finds the newer version, and says so when there is none.
    const update = await preview(String(saved[0]!.sourceRepo))
    expect(update).toMatchObject({ upToDate: false, replaces: ['skill:review'] })
    expect((await add(update)).statusCode).toBe(409)
    expect((await skills())[0]).toMatchObject({ version: 1 })
    expect((await add(update, update.replaces)).statusCode).toBe(200)
    expect((await skills())[0]).toMatchObject({ version: 2, content: skill('review', 'Do it better.') })
    expect((await preview(String(saved[0]!.sourceRepo))).upToDate).toBe(true)
  })

  it('refuses to add a link that was not checked first', async () => {
    expect((await post('/api/org/import', { url: 'https://github.com/acme/skills' })).statusCode).toBe(400)
    const twice = `https://github.com/acme/skills#commit=x&commit=${COMMIT_1}`
    expect((await post('/api/org/import', { url: twice })).statusCode).toBe(400)
    expect(asked).toEqual([])
  })

  it('adds nothing when one of the names is taken and was not confirmed', async () => {
    await app.inject({
      method: 'PUT',
      url: '/api/org/skills/write',
      headers: owner,
      payload: { name: 'Write', content: 'ours' },
    })
    const seen = await preview('https://github.com/acme/skills')
    expect(seen.replaces).toEqual(['skill:write'])
    expect((await add(seen, ['skill:other'])).statusCode).toBe(409)
    expect((await skills()).map((s) => [s.slug, s.content])).toEqual([['write', 'ours']])
  })

  it('reads one file, one folder and a branch with a slash in its name', async () => {
    const one = await preview('https://github.com/acme/skills/blob/main/review/SKILL.md')
    expect(one.skills.map((s) => s.slug)).toEqual(['review'])
    const folder = await preview('https://github.com/acme/skills/tree/feature/new/write')
    expect(folder.skills.map((s) => s.slug)).toEqual(['write'])
    expect((await add(folder)).statusCode).toBe(200)
    expect((await preview(String((await skills())[0]!.sourceRepo))).upToDate).toBe(true)
    for (const [url, status] of [
      ['https://github.com/acme/skills/tree/main/nowhere', 404],
      ['https://github.com/acme/skills/blob/main/linked/SKILL.md', 404],
      ['https://github.com/acme/private', 404],
      ['https://github.com/acme/skills/blob/main/README.md', 400],
    ] as const) {
      expect((await post('/api/org/import/preview', { url })).statusCode, url).toBe(status)
    }
  })

  it('takes skills, commands and MCP servers from a plugin and says what it leaves out', async () => {
    repos['acme/kit'] = {
      [COMMIT_1]: {
        '.claude-plugin/plugin.json': JSON.stringify({ name: 'Acme Kit', version: '2.0.0', description: 'Kit' }),
        '.mcp.json': JSON.stringify({
          mcpServers: {
            Docs: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer hidden-value' } },
            tools: { command: 'npx', args: ['-y', 'tools@1.0.0'] },
            own: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] },
          },
        }),
        'skills/review/SKILL.md': skill('review'),
        'commands/ship.md': '---\ndescription: Ship it\n---\nShip.',
        'agents/helper.md': 'agent',
        'hooks/hooks.json': '{}',
        'server.js': 'run()',
        'examples/other/SKILL.md': skill('other'),
      },
    }
    refs['acme/kit'] = { HEAD: COMMIT_1 }
    const seen = await preview('https://github.com/acme/kit')
    expect(seen.plugin).toMatchObject({ slug: 'acme-kit', version: '2.0.0', state: 'new' })
    expect(seen.skills.map((s) => [s.slug, s.description])).toEqual([
      ['review', 'About review'],
      ['ship', 'Ship it'],
    ])
    expect(seen.mcpServers.map((s) => [s.slug, s.type, s.command ?? s.url, s.exists])).toEqual([
      ['docs', 'remote', 'https://mcp.example.com/mcp', false],
      ['tools', 'local', 'npx', false],
    ])
    expect(JSON.stringify(seen)).not.toContain('hidden-value')
    expect(Object.fromEntries(seen.notTaken.map((g) => [g.label, g.items]))).toEqual({
      "MCP servers that need the plugin's own program files": ['own'],
      Agents: ['agents/helper.md'],
      Hooks: ['hooks/hooks.json'],
      'Scripts and programs': ['server.js'],
    })

    expect((await add(seen)).json()).toEqual({
      skills: ['review', 'ship'],
      plugin: 'acme-kit',
      newMcpServers: ['docs', 'tools'],
    })
    expect(await plugins()).toMatchObject([
      { slug: 'acme-kit', mcpServers: ['docs', 'tools'], skillSlugs: ['review', 'ship'], enabled: true },
    ])
    // The link names the plugin it belongs to, so another plugin that uses the same skill does not claim it.
    expect((await skills())[0]!.sourceRepo).toContain('slug=acme-kit')
    // The servers themselves only come through the MCP route.
    expect((await app.inject({ method: 'GET', url: '/api/mcp/servers', headers: owner })).json()).toEqual([])
    expect((await preview('https://github.com/acme/kit')).upToDate).toBe(false)
  })

  it('offers the plugins of a list one by one and never reads another repository', async () => {
    repos['acme/market'] = {
      [COMMIT_1]: {
        '.claude-plugin/marketplace.json': JSON.stringify({
          name: 'Acme Market',
          plugins: [
            { name: 'one', description: 'First', source: './', strict: false, skills: ['./skills/a'] },
            { name: 'two', source: './plugins/two' },
            { name: 'far', source: { source: 'github', repo: 'other/place' } },
            { name: 'out', source: '../../elsewhere' },
          ],
        }),
        'skills/a/SKILL.md': skill('a'),
        'skills/b/SKILL.md': skill('b'),
        'skills/b/run.sh': 'x',
        'plugins/two/skills/c/SKILL.md': skill('c'),
      },
    }
    refs['acme/market'] = { HEAD: COMMIT_1 }
    const list = (await post('/api/org/import/preview', { url: 'https://github.com/acme/market' })).json()
    expect(list).toMatchObject({ kind: 'choose', name: 'Acme Market' })
    expect(list.plugins.map((p: { name: string; link?: string; elsewhere?: string }) => [p.name, Boolean(p.link), p.elsewhere])).toEqual([
      ['one', true, undefined],
      ['two', true, undefined],
      ['far', false, 'other/place'],
      ['out', true, undefined],
    ])
    const one = await preview(list.plugins[0].link)
    expect(one.plugin!.slug).toBe('one')
    expect(one.skills.map((s) => s.slug)).toEqual(['a'])
    expect(one.notTaken).toEqual([])
    expect((await add(one)).statusCode).toBe(200)
    expect((await preview(String((await skills())[0]!.sourceRepo))).upToDate).toBe(true)
    expect((await preview(list.plugins[1].link)).skills.map((s) => s.slug)).toEqual(['c'])
    expect(asked.every((url) => url.includes('/acme/market/'))).toBe(true)
  })

  it('follows redirects only while they stay on GitHub', async () => {
    const url = 'https://github.com/acme/app/releases/download/v1/app.mcpb'
    redirects[url] = 'https://release-assets.githubusercontent.com/file?sig=1'
    const res = await post('/api/org/import/preview', { url })
    expect(res.json()).toEqual({
      kind: 'mcpb',
      filename: 'app.mcpb',
      archiveBase64: Buffer.from('bundle-bytes').toString('base64'),
    })
    for (const away of ['https://evil.example.com/x', 'http://github.com/x', 'https://github.com:8443/x']) {
      redirects[url] = away
      expect((await post('/api/org/import/preview', { url })).statusCode).toBe(502)
      expect(asked).not.toContain(away)
    }
    redirects[url] = url
    expect((await post('/api/org/import/preview', { url })).statusCode).toBe(502)
  })

  it('reviews and adds a skill written in a chat', async () => {
    const text = skill('from-chat', 'Nice\u200B and hidden')
    const res = await post('/api/org/import/preview', { skill: text })
    expect(res.json()).toMatchObject({
      source: null,
      skills: [{ slug: 'from-chat', state: 'new', hiddenText: true }],
    })
    expect(await skills()).toEqual([])
    expect((await post('/api/org/import', { skill: text })).statusCode).toBe(200)
    expect(await skills()).toMatchObject([{ slug: 'from-chat', content: text }])
    expect((await post('/api/org/import/preview', { skill: ' ' })).statusCode).toBe(400)
  })

  it('is not held up by a repository built to be slow to read', async () => {
    const skills = Object.fromEntries(
      Array.from({ length: 12_000 }, (_, i) => [`examples/${i}/SKILL.md`, 'x'] as const),
    )
    repos['acme/slow'] = {
      [COMMIT_1]: {
        ...skills,
        '.claude-plugin/plugin.json': JSON.stringify({ name: 'Slow', commands: Object.keys(skills).map((f) => `./${f}`) }),
        'skills/dashes/SKILL.md': `---\nname: a${'-'.repeat(60_000)}b\n---\n`,
        '.mcp.json': JSON.stringify({ mcpServers: { slow: { url: `https://example.com${'/'.repeat(120_000)}x` } } }),
      },
    }
    refs['acme/slow'] = { HEAD: COMMIT_1 }
    const start = Date.now()
    const seen = await preview('https://github.com/acme/slow')
    expect(Date.now() - start).toBeLessThan(1500)
    expect(seen.skills.map((s) => s.slug)).toEqual(['a'])
    expect(seen.mcpServers).toEqual([])
  })

  it('reads each MCP file once and refuses a plugin with too many servers', async () => {
    const many = (n: number) =>
      JSON.stringify({ mcpServers: Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, { command: 'x' }])) })
    const manifest = JSON.stringify({ name: 'Many', mcpServers: Array(500).fill('./a.json') })
    repos['acme/many'] = {
      [COMMIT_1]: { '.claude-plugin/plugin.json': manifest, 'a.json': many(2) },
      [COMMIT_2]: { '.claude-plugin/plugin.json': manifest, 'a.json': many(51) },
    }
    refs['acme/many'] = { HEAD: COMMIT_1 }
    expect((await preview('https://github.com/acme/many')).mcpServers).toHaveLength(2)
    expect(asked.filter((url) => url.endsWith('/a.json'))).toHaveLength(1)
    refs['acme/many'] = { HEAD: COMMIT_2 }
    expect((await post('/api/org/import/preview', { url: 'https://github.com/acme/many' })).statusCode).toBe(400)
  })

  it('names only the servers that are still missing when Add runs, so none is overwritten', async () => {
    repos['acme/servers'] = {
      [COMMIT_1]: {
        '.claude-plugin/plugin.json': JSON.stringify({
          name: 'Servers',
          mcpServers: { one: { command: 'npx' }, two: { command: 'npx' }, odd: { command: 'npx', args: ['a\u202Eb'] } },
        }),
      },
    }
    refs['acme/servers'] = { HEAD: COMMIT_1 }
    const seen = await preview('https://github.com/acme/servers')
    expect(seen.mcpServers.map((s) => [s.slug, s.exists])).toEqual([['one', false], ['two', false]])
    expect(seen.notTaken).toEqual([{ label: 'MCP servers with hidden characters', items: ['odd'], total: 1 }])
    const made = await app.inject({
      method: 'PUT',
      url: '/api/mcp/servers/one',
      headers: owner,
      payload: { type: 'local', command: ['ours'] },
    })
    expect(made.statusCode, made.body).toBeLessThan(300)
    expect((await add(seen)).json()).toEqual({ skills: [], plugin: 'servers', newMcpServers: ['two'] })
    await app.inject({ method: 'DELETE', url: '/api/mcp/servers/one', headers: owner })
  })

  it('warns when a link names a commit that anyone could have written', async () => {
    refs['acme/skills']![COMMIT_2] = COMMIT_2
    refs['acme/skills']!['refs/pull/7/head'] = COMMIT_2
    for (const [ref, anyAuthor] of [['main', false], ['feature/new', false], [COMMIT_2, true], ['refs/pull/7/head', true]] as const) {
      const seen = await preview(`https://github.com/acme/skills/tree/${ref}`)
      expect(seen.source!.anyAuthor, ref).toBe(anyAuthor)
    }
  })

  it.each([
    ['plain text, accents \u00E9 and emoji \u2764\uFE0F\u200D\u{1F525}', false],
    ['variation selectors \u{E0101}\u{E0102}', true],
    ['filler \u3164', true],
    ['arabic letter mark \u061C', true],
    ['terminal codes \u001B[8m', true],
    ['joiner run \u200D\uFE0F\u200D\uFE0F', true],
  ])('hidden characters: %j is %s', async (body, hiddenText) => {
    const res = await post('/api/org/import/preview', { skill: skill('hidden', body) })
    expect(res.json().skills[0].hiddenText).toBe(hiddenText)
  })

  it('accepts only GitHub links', () => {
    for (const bad of [
      'http://github.com/a/b',
      'https://github.com.evil.example/a/b',
      'https://user@' + 'github.com/a/b',
      'https://github.com:444/a/b',
      'https://127.0.0.1/a/b',
      'https://github.com/a',
      'https://github.com/a/..%2Fb',
      'https://github.com/a/b/issues/1',
      'https://github.com/a/b/releases/tag/v1',
      'file:///etc/passwd',
      '',
    ]) {
      expect(() => parseGithubLink(bad), bad).toThrow()
    }
    expect(parseGithubLink('github.com/a/b.git')).toMatchObject({ owner: 'a', repo: 'b', rest: ['HEAD'] })
  })
})

describe('parseSkillMarkdown', () => {
  it('reads quoted and folded header values and falls back to the file name', () => {
    expect(parseSkillMarkdown('x.md', '---\nname: "My Skill"\ndescription: >-\n  Two\n  lines\nother: 1\n---\n')).toMatchObject({
      slug: 'my-skill',
      name: 'My Skill',
      description: 'Two lines',
    })
    expect(parseSkillMarkdown('Ship It.md', 'Go.')).toMatchObject({ slug: 'ship-it', name: 'Ship It', description: '' })
  })
})
