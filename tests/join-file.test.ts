import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildJoinFile, joinHubProblem, keyState } from '../apps/web/src/join-file.ts'

const KEY = `mhe_${'k'.repeat(43)}`
const base = { hubUrl: 'https://hub.example.com/', enrollmentKey: KEY, expiresAt: '2030-01-01T00:00:00.000Z' }

describe('join file built by the Devices screen', () => {
  it('carries the Cloudflare token only when both halves are given', () => {
    const plain = JSON.parse(buildJoinFile({ ...base, cfAccessClientId: 'only-the-id' }))
    assert.deepEqual(plain, { version: 1, hubUrl: 'https://hub.example.com', enrollmentKey: KEY, expiresAt: base.expiresAt })
    const cf = JSON.parse(buildJoinFile({ ...base, cfAccessClientId: ' a.access ', cfAccessClientSecret: ' s ' }))
    assert.equal(cf.cfAccessClientId, 'a.access')
    assert.equal(cf.cfAccessClientSecret, 's')
  })

  it('is accepted by install.sh as written', { skip: process.platform === 'win32' }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'morehelm-join-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'morehelm-join.json')
    writeFileSync(path, buildJoinFile(base))
    const res = spawnSync(
      'bash',
      [resolve(import.meta.dirname, '../scripts/install/install.sh'), '--mode', 'node', '--join-file', path, '--dry-run'],
      { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } },
    )
    assert.equal(res.status, 0, res.stderr)
  })

  it('names hub addresses the installers would refuse', () => {
    for (const ok of ['https://hub.example.com', 'https://hub.example.com:8443', 'http://127.0.0.1:8787', 'http://100.64.0.1:8787']) {
      assert.equal(joinHubProblem(ok), null, ok)
    }
    for (const bad of ['http://hub.example.com', 'https://hub.example.com/path', 'https://a:b@hub.example.com', 'hub.example.com', '']) {
      assert.ok(joinHubProblem(bad), bad)
    }
  })

  it('describes a key by what still limits it', () => {
    const now = Date.parse('2029-01-01T00:00:00.000Z')
    const key = { expiresAt: base.expiresAt, uses: 0, maxUses: 2 }
    assert.equal(keyState(key, now), 'active')
    assert.equal(keyState({ ...key, uses: 2 }, now), 'used up')
    assert.equal(keyState(key, Date.parse(base.expiresAt)), 'expired')
    assert.equal(keyState({ ...key, revokedAt: base.expiresAt }, now), 'revoked')
  })
})
