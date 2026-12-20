/**
 * Org Skills (SKILL.md) and Plugin Bundles tests (schema v34).
 *
 * Covers:
 *   - Role gating (owners/admins CRUD; members read & self-sync to own devices)
 *   - Skill versioning, SHA-256 hash tracking, bulk import (`import-bundle`),
 *     and device delivery with drift protection & `?force=true`
 *   - Plugin bundles grouping MCP server names, skill slugs, and org rules
 *   - Prompt injection block (null when empty; includes enabled skills & plugin rules)
 *   - Org isolation (foreign org sees nothing) and audit hygiene
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { buildOrgSkillsAndPluginsPromptBlock } from '../src/org-skills.js'

interface FakeOtFiles {
  baseUrl: string
  files: Map<string, string>
  close(): Promise<void>
}

async function startFakeOtFiles(expectedToken: string): Promise<FakeOtFiles> {
  const files = new Map<string, string>()
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401)
      res.end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/files/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ dir: '/home/dev', entries: [] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/read') {
      const p = url.searchParams.get('path') ?? ''
      const content = files.get(p)
      if (content === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(content)
      return
    }
    if (req.method === 'POST' && url.pathname === '/files/write') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          path: string
          content: string
        }
        files.set(body.path, body.content)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: body.path }))
      })
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/files/delete') {
      const p = url.searchParams.get('path') ?? ''
      if (!files.has(p)) {
        res.writeHead(404)
        res.end()
        return
      }
      files.delete(p)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    files,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signup(app: FastifyInstance, email: string, name: string, orgName: string) {
  resetRateLimits()
  const prev = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = '1'
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!', orgName },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { user: { id: string }; org: { id: string } }
    return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
  } finally {
    if (prev === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prev
  }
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

describe('org skills and plugin bundles (#14)', () => {
  let fake: FakeOtFiles

  beforeAll(async () => {
    fake = await startFakeOtFiles('skill-sync-tok')
  })

  afterAll(async () => {
    await fake.close()
  })

  it('supports org skill CRUD, bulk import, plugin bundles, member device sync with drift check, and prompt injection', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const anon = await app.inject({ method: 'GET', url: '/api/org/skills' })
      expect(anon.statusCode).toBe(401)

      const alice = await signup(app, 'sk-alice@example.com', 'Alice', 'Skill Org')
      const bob = await addMember(app, db, alice.org.id, 'sk-bob@example.com', 'Bob')
      const mallory = await signup(app, 'sk-mallory@example.com', 'Mallory', 'Other Org')

      // Empty org returns null prompt block (preserving default prompt contract)
      expect(await buildOrgSkillsAndPluginsPromptBlock(db, alice.org.id)).toBeNull()

      // Member cannot author org skills or plugins -> 403
      const memberPut = await app.inject({
        method: 'PUT',
        url: '/api/org/skills/release-check',
        headers: bob.headers,
        payload: { name: 'Release Check', content: '# Skill' },
      })
      expect(memberPut.statusCode).toBe(403)

      // Owner creates an org skill (v1 -> v2 on update)
      const put1 = await app.inject({
        method: 'PUT',
        url: '/api/org/skills/release-check',
        headers: alice.headers,
        payload: {
          name: 'Release Check',
          description: 'Verify changelog and tests before tagging',
          content: '# Release Check\n\nAlways run full test suite before releasing.',
        },
      })
      expect(put1.statusCode).toBe(200)
      expect(put1.json()).toMatchObject({ slug: 'release-check', version: 1, enabled: true })

      const put2 = await app.inject({
        method: 'PUT',
        url: '/api/org/skills/release-check',
        headers: alice.headers,
        payload: {
          name: 'Release Check',
          description: 'Verify changelog, tests, and SBOM before tagging',
          content: '# Release Check v2\n\nAlways run tests and generate SBOM.',
        },
      })
      expect(put2.statusCode).toBe(200)
      expect(put2.json().version).toBe(2)

      // Bulk import (e.g. from Git CI)
      const imp = await app.inject({
        method: 'POST',
        url: '/api/org/skills/import-bundle',
        headers: alice.headers,
        payload: {
          sourceRepo: 'https://github.com/acme/agent-skills',
          skills: [
            {
              slug: 'sql-review',
              name: 'SQL Review',
              description: 'Check migrations for locking',
              content: '# SQL Review\n\nAvoid full-table locks on production tables.',
            },
          ],
        },
      })
      expect(imp.statusCode).toBe(200)
      expect(imp.json().imported).toEqual(['sql-review'])

      // Foreign org sees 0 skills
      const malloryList = await app.inject({
        method: 'GET',
        url: '/api/org/skills',
        headers: mallory.headers,
      })
      expect(malloryList.json()).toEqual([])

      // Owner creates a Plugin Bundle grouping MCP + skills + rules
      const putPlugin = await app.inject({
        method: 'PUT',
        url: '/api/org/plugins/release-eng',
        headers: alice.headers,
        payload: {
          name: 'Release Engineering',
          description: 'Standard release workflow pack',
          version: '1.2.0',
          mcpServers: ['github'],
          skillSlugs: ['release-check', 'sql-review'],
          rulesMarkdown: 'Never force-push to main or bypass branch protection.',
        },
      })
      expect(putPlugin.statusCode).toBe(200)
      expect(putPlugin.json()).toMatchObject({
        slug: 'release-eng',
        version: '1.2.0',
        mcpServers: ['github'],
        skillSlugs: ['release-check', 'sql-review'],
      })

      // Prompt block now includes both skills and plugin rules
      const block = await buildOrgSkillsAndPluginsPromptBlock(db, alice.org.id)
      expect(block).toContain('Release Check')
      expect(block).toContain('SQL Review')
      expect(block).toContain('Never force-push to main')

      // Bob registers his own open-terminal device and syncs org skills
      await app.inject({
        method: 'PUT',
        url: '/api/org/device-registration',
        headers: alice.headers,
        payload: { allowedRoles: ['owner', 'admin', 'member'] },
      })
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: bob.headers,
        payload: {
          name: 'Bob Dev',
          kind: 'open-terminal',
          baseUrl: fake.baseUrl,
          token: 'skill-sync-tok',
        },
      })
      const bobDev = devRes.json() as { id: string }

      fake.files.clear()
      const sync1 = await app.inject({
        method: 'POST',
        url: `/api/devices/${bobDev.id}/skills/sync`,
        headers: bob.headers,
      })
      expect(sync1.statusCode).toBe(200)
      expect((sync1.json() as { synced: string[] }).synced.sort()).toEqual([
        'release-check',
        'sql-review',
      ])
      const skillPath = '/home/dev/.config/opencode/skills/release-check/SKILL.md'
      expect(fake.files.get(skillPath)).toContain('Release Check v2')

      // Drift protection: if user edits the file locally on device, sync skips it unless ?force=true
      fake.files.set(skillPath, '# Locally customized skill')
      const syncDrifted = await app.inject({
        method: 'POST',
        url: `/api/devices/${bobDev.id}/skills/sync`,
        headers: bob.headers,
      })
      expect(syncDrifted.statusCode).toBe(200)
      expect(
        (syncDrifted.json() as { skipped: Array<{ slug: string }> }).skipped.map((s) => s.slug),
      ).toContain('release-check')
      expect(fake.files.get(skillPath)).toBe('# Locally customized skill')

      const syncForced = await app.inject({
        method: 'POST',
        url: `/api/devices/${bobDev.id}/skills/sync?force=true`,
        headers: bob.headers,
      })
      expect(syncForced.statusCode).toBe(200)
      expect(fake.files.get(skillPath)).toContain('Release Check v2')

      // Delete skill & plugin
      const delSkill = await app.inject({
        method: 'DELETE',
        url: '/api/org/skills/sql-review',
        headers: alice.headers,
      })
      expect(delSkill.statusCode).toBe(200)

      const delPlugin = await app.inject({
        method: 'DELETE',
        url: '/api/org/plugins/release-eng',
        headers: alice.headers,
      })
      expect(delPlugin.statusCode).toBe(200)

      // NEW-27: re-sync prunes deleted skill file on device and cleans device_org_skills row
      const sqlReviewPath = '/home/dev/.config/opencode/skills/sql-review/SKILL.md'
      expect(fake.files.has(sqlReviewPath)).toBe(true)
      const syncAfterDel = await app.inject({
        method: 'POST',
        url: `/api/devices/${bobDev.id}/skills/sync`,
        headers: bob.headers,
      })
      expect(syncAfterDel.statusCode).toBe(200)
      expect((syncAfterDel.json() as { removed?: string[] }).removed).toContain('sql-review')
      expect(fake.files.has(sqlReviewPath)).toBe(false)
      const staleRow = await db.get(
        'SELECT slug FROM device_org_skills WHERE org_id = $1 AND device_id = $2 AND slug = $3',
        [alice.org.id, bobDev.id, 'sql-review'],
      )
      expect(staleRow).toBeUndefined()
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('supports member opt-out & per-slug disabling (#11), transactional import-bundle rollback, and fair budget truncation (NEW-27)', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'opt-alice@example.com', 'Alice', 'Opt Org')
      const bob = await addMember(app, db, alice.org.id, 'opt-bob@example.com', 'Bob')

      // NEW-27: import-bundle with 1 valid item + 1 invalid item rolls back completely (zero rows written)
      const badBundle = await app.inject({
        method: 'POST',
        url: '/api/org/skills/import-bundle',
        headers: alice.headers,
        payload: {
          skills: [
            { slug: 'good-skill', name: 'Good Skill', content: '# Good' },
            { slug: 'INVALID SLUG!!', name: 'Bad', content: '# Bad' },
          ],
        },
      })
      expect(badBundle.statusCode).toBe(400)
      expect(
        await db.all('SELECT slug FROM org_skills WHERE org_id = $1', [alice.org.id]),
      ).toHaveLength(0)

      // Seed 2 skills and 2 plugins (first plugin very large, second plugin small)
      await app.inject({
        method: 'PUT',
        url: '/api/org/skills/alpha-skill',
        headers: alice.headers,
        payload: { name: 'Alpha Skill', content: 'Alpha guidance' },
      })
      await app.inject({
        method: 'PUT',
        url: '/api/org/skills/beta-skill',
        headers: alice.headers,
        payload: { name: 'Beta Skill', content: 'Beta guidance' },
      })
      await app.inject({
        method: 'PUT',
        url: '/api/org/plugins/aaa-huge',
        headers: alice.headers,
        payload: {
          name: 'Huge Plugin',
          rulesMarkdown: 'A'.repeat(14_000),
        },
      })
      await app.inject({
        method: 'PUT',
        url: '/api/org/plugins/zzz-small',
        headers: alice.headers,
        payload: {
          name: 'Small Plugin',
          rulesMarkdown: 'ALWAYS_INCLUDE_SECOND_PLUGIN_RULE',
        },
      })

      // NEW-27: Huge first plugin is truncated to budget so second plugin is NOT dropped
      const fullBlock = await buildOrgSkillsAndPluginsPromptBlock(db, alice.org.id, bob.user.id)
      expect(fullBlock).toContain('Huge Plugin')
      expect(fullBlock).toContain('ALWAYS_INCLUDE_SECOND_PLUGIN_RULE')
      expect(fullBlock).toContain('Alpha Skill')
      expect(fullBlock).toContain('Beta Skill')

      // #11: Default member settings are enabled: true, disabledSlugs: []
      const defSettings = await app.inject({
        method: 'GET',
        url: '/api/account/org-skills-settings',
        headers: bob.headers,
      })
      expect(defSettings.statusCode).toBe(200)
      expect(defSettings.json()).toEqual({ enabled: true, disabledSlugs: [] })

      // #11: Bob disables a single skill & plugin slug
      const partialOpt = await app.inject({
        method: 'PUT',
        url: '/api/account/org-skills-settings',
        headers: bob.headers,
        payload: { disabledSlugs: ['alpha-skill', 'aaa-huge'] },
      })
      expect(partialOpt.statusCode).toBe(200)
      expect(partialOpt.json()).toEqual({
        enabled: true,
        disabledSlugs: ['alpha-skill', 'aaa-huge'],
      })
      const bobPartialBlock = await buildOrgSkillsAndPluginsPromptBlock(db, alice.org.id, bob.user.id)
      expect(bobPartialBlock).not.toContain('Alpha Skill')
      expect(bobPartialBlock).not.toContain('Huge Plugin')
      expect(bobPartialBlock).toContain('Beta Skill')
      expect(bobPartialBlock).toContain('ALWAYS_INCLUDE_SECOND_PLUGIN_RULE')

      // Alice is unaffected by Bob's opt-out
      const aliceBlock = await buildOrgSkillsAndPluginsPromptBlock(db, alice.org.id, alice.user.id)
      expect(aliceBlock).toContain('Alpha Skill')

      // #11: Bob disables all org skills/plugins -> prompt block returns null
      const fullOptOut = await app.inject({
        method: 'PUT',
        url: '/api/account/org-skills-settings',
        headers: bob.headers,
        payload: { enabled: false },
      })
      expect(fullOptOut.statusCode).toBe(200)
      expect(fullOptOut.json().enabled).toBe(false)
      expect(await buildOrgSkillsAndPluginsPromptBlock(db, alice.org.id, bob.user.id)).toBeNull()
    } finally {
      await app.close()
      await db.close()
    }
  })
})
