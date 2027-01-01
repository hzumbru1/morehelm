import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO = resolve(import.meta.dirname, '..')
const SH = resolve(REPO, 'scripts/install/install.sh')
const KEY = `mhe_${'k'.repeat(43)}`
const GOOD = { version: 1, hubUrl: 'https://hub.example.com', enrollmentKey: KEY }

function run(t: { after(fn: () => void): void }, file: unknown, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-join-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'morehelm-join.json')
  writeFileSync(path, typeof file === 'string' ? file : JSON.stringify(file, null, 2))
  const res = spawnSync('bash', [SH, '--mode', 'node', '--join-file', path, '--dry-run', ...extra], {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  })
  return { status: res.status, out: `${res.stdout}${res.stderr}` }
}

describe('installers join a hub from morehelm-join.json', () => {
  const skip = process.platform === 'win32'

  it('install.sh takes the hub and key from the file without printing the key', { skip }, (t) => {
    const { status, out } = run(t, GOOD)
    assert.equal(status, 0, out)
    assert.match(out, /https:\/\/hub\.example\.com\/api\/pair\/claim/)
    assert.equal(out.includes(KEY), false, 'the key must never be printed')
  })

  it('install.sh refuses a file it should not trust', { skip }, (t) => {
    const bad: Array<[RegExp, string, unknown, string[]?]> = [
      [/must use https/, 'plain http to a public host', { ...GOOD, hubUrl: 'http://hub.example.com' }],
      [/no valid hub address/, 'credentials in the hub URL', { ...GOOD, hubUrl: 'https://a:b@hub.example.com' }],
      [/no valid hub address/, 'shell text in the hub URL', { ...GOOD, hubUrl: 'https://hub.example.com/$(id)' }],
      [/no valid enrollment key/, 'malformed key', { ...GOOD, enrollmentKey: 'nope' }],
      [/not a MoreHelm join file/, 'unknown version', { ...GOOD, version: 2 }],
      [/not a MoreHelm join file/, 'not a join file', 'hello'],
      [/not both/, 'also given a pairing code', GOOD, ['--pair-code', 'AAAA-BBBB-CCCC']],
      [/differs from the hub/, 'a different --hub', GOOD, ['--hub', 'https://other.example.com']],
    ]
    for (const [why, label, file, extra] of bad) {
      const { status, out } = run(t, file, extra)
      assert.notEqual(status, 0, label)
      assert.match(out, why, label)
      assert.equal(out.includes(KEY), false, label)
    }
  })

  it('install.sh allows plain http on a tailnet address', { skip }, (t) => {
    const { status, out } = run(t, { ...GOOD, hubUrl: 'http://100.64.0.1:8787' })
    assert.equal(status, 0, out)
  })

  it('install.sh claims with enrollmentKey when the credential came from a file', () => {
    const sh = readFileSync(SH, 'utf8')
    assert.match(sh, /CLAIM_FIELD="enrollmentKey"/)
    assert.equal(sh.match(/payload="\{\\"\$CLAIM_FIELD\\":/g)?.length, 2)
  })

  it('install.ps1 has the same option and checks', () => {
    const ps1 = readFileSync(resolve(REPO, 'scripts/install/install.ps1'), 'utf8')
    assert.match(ps1, /\[string\]\$JoinFile = ''/)
    assert.match(ps1, /\$claimField = 'enrollmentKey'/)
    assert.equal(ps1.match(/\$claimField = \$PairCode/g)?.length, 2)
    assert.match(ps1, /Join this computer to/)
  })
})
