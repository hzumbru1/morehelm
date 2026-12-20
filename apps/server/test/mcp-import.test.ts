/**
 * `.mcpb` manifest & `mcpServers` JSON per-entry import tests (Slice 44).
 */
import { describe, expect, it } from 'vitest'
import { parseMcpServersJson, parseMcpbManifest } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('parseMcpServersJson', () => {
  it('parses valid entries even when another entry is broken and redacts secret warnings', () => {
    const raw = JSON.stringify({
      mcpServers: {
        github: {
          command: 'npx',
          args: ['@modelcontextprotocol/server-github@latest'],
          env: { GITHUB_TOKEN: 'ghp_super_secret_should_not_echo' },
        },
        broken: { args: ['oops'] },
        badUrl: { url: 'http://user:pass@example.com/mcp' },
        docs: { url: 'https://docs.example.com/mcp' },
      },
    })
    const res = parseMcpServersJson(raw)
    expect(res.entries.map((e) => e.name)).toEqual(['github', 'docs'])
    expect(res.errors.map((e) => e.name)).toEqual(['broken', 'badUrl'])
    expect(JSON.stringify(res)).not.toContain('ghp_super_secret_should_not_echo')
    const gh = res.entries[0]!
    expect(gh.warnings.some((w) => w.code === 'local-execution')).toBe(true)
    expect(gh.warnings.some((w) => w.code === 'unpinned-package')).toBe(true)
    expect(gh.warnings.some((w) => w.code === 'secret-redacted')).toBe(true)
  })
})

describe('parseMcpbManifest', () => {
  it('accepts a safe relative-path bundle and flags local execution + sensitive user_config', () => {
    const res = parseMcpbManifest(
      JSON.stringify({
        manifest_version: '0.1',
        name: 'my-bundle',
        version: '1.2.3',
        display_name: 'My Bundle',
        server: {
          type: 'node',
          entry_point: 'dist/index.js',
          mcp_config: { command: 'node', args: ['dist/index.js'] },
        },
        user_config: {
          api_key: { title: 'API Key', sensitive: true, required: true },
        },
      }),
    )
    expect(res.errors).toEqual([])
    expect(res.manifest?.name).toBe('my-bundle')
    expect(res.manifest?.userConfigKeys).toEqual([{ key: 'api_key', sensitive: true, required: true }])
    expect(res.entries[0]?.warnings.some((w) => w.code === 'secret-redacted')).toBe(true)
  })

  it('rejects path traversal and absolute entry points', () => {
    for (const badPath of ['../escape.js', '/etc/passwd', 'dist/../../evil.js']) {
      const res = parseMcpbManifest(
        JSON.stringify({
          name: 'evil-bundle',
          version: '1.0.0',
          server: { type: 'node', entry_point: badPath },
        }),
      )
      expect(res.entries).toEqual([])
      expect(res.errors.length).toBeGreaterThan(0)
    }
  })
})

describe('POST /api/mcp/import/preview', () => {
  it('is admin-only (401 anonymous, 403 member, 200 admin)', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    const db = await createTestDb()
    const app = await buildApp(db)

    try {
      expect(
        (await app.inject({ method: 'POST', url: '/api/mcp/import/preview', payload: {} })).statusCode,
      ).toBe(401)

      const adminReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'mi-admin@example.com', password: 'password123456', name: 'Admin' },
      })
      const adminCookie = cookieOf(adminReg)
      await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { email: 'mi-member@example.com', password: 'password123456', name: 'Member', role: 'member' },
      })
      const memLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'mi-member@example.com', password: 'password123456' },
      })
      const memCookie = cookieOf(memLogin)

      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/mcp/import/preview',
            headers: { cookie: memCookie, 'content-type': 'application/json' },
            payload: { format: 'mcpServers', content: '{"mcpServers":{}}' },
          })
        ).statusCode,
      ).toBe(403)

      const ok = await app.inject({
        method: 'POST',
        url: '/api/mcp/import/preview',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: {
          format: 'mcpb',
          content: JSON.stringify({
            name: 'demo-mcpb',
            version: '0.1.0',
            server: { type: 'python', entry_point: 'server/main.py' },
          }),
        },
      })
      expect(ok.statusCode).toBe(200)
      expect((ok.json() as { manifest: { name: string } }).manifest.name).toBe('demo-mcpb')
    } finally {
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    }
  })
})
