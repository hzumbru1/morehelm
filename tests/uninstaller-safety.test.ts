/**
 * What the uninstaller must never do. Every run uses a throwaway HOME and fake
 * system commands, and only the `node` scope: the app scope removes real paths.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO = resolve(import.meta.dirname, '..')
const SH = join(REPO, 'scripts/install/uninstall.sh')
const skip = process.platform === 'win32'

function sandbox(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), 'morehelm-uninstall-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fake = join(home, 'fake-bin')
  mkdirSync(fake)
  for (const name of ['launchctl', 'systemctl', 'pkill', 'osascript']) {
    writeFileSync(join(fake, name), `#!/bin/sh\necho "${name} $*" >> "${home}/commands"\n`)
    chmodSync(join(fake, name), 0o755)
  }
  const prefix = join(home, '.morehelm')
  for (const dir of ['etc', 'bin', 'data']) mkdirSync(join(prefix, dir), { recursive: true })
  const run = (...args: string[]) =>
    spawnSync('bash', [SH, '--scope', 'node', ...args], {
      encoding: 'utf8',
      input: '',
      env: { HOME: home, PATH: `${fake}:/usr/bin:/bin` },
    })
  const commands = () => (existsSync(join(home, 'commands')) ? readFileSync(join(home, 'commands'), 'utf8') : '')
  return { home, prefix, run, commands }
}

describe('uninstaller safety', () => {
  it('stops only this install’s own processes', { skip }, (t) => {
    const box = sandbox(t)
    assert.equal(box.run('--yes').status, 0)
    const kills = box.commands().split('\n').filter((line) => line.startsWith('pkill'))
    assert.ok(kills.length > 0)
    for (const line of kills) assert.ok(line.includes('-u ') && line.includes('.morehelm/'), line)
  })

  it('will not purge a hub’s database unless the hub is being removed too', { skip }, (t) => {
    const box = sandbox(t)
    writeFileSync(join(box.prefix, 'etc/hub.env'), 'x')
    const res = box.run('--purge', '--yes')
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /--include-hub/)
    assert.ok(existsSync(join(box.prefix, 'data')))
    assert.equal(box.commands(), '', 'nothing may be touched before refusing')
    assert.equal(box.run('--purge', '--include-hub', '--yes').status, 0)
  })

  it('will not purge a folder that is not a MoreHelm install', { skip }, (t) => {
    const box = sandbox(t)
    mkdirSync(join(box.home, 'Documents'))
    const res = box.run('--purge', '--yes', '--prefix', join(box.home, 'Documents'))
    assert.notEqual(res.status, 0)
    assert.ok(existsSync(join(box.home, 'Documents')))
  })

  it('does nothing without --yes when it cannot ask', { skip }, (t) => {
    const box = sandbox(t)
    assert.notEqual(box.run('--purge').status, 0)
    assert.ok(existsSync(box.prefix))
    assert.equal(box.commands(), '')
  })

  it('never matches processes by bare name in any of the three versions', () => {
    for (const file of ['scripts/install/uninstall.sh', 'scripts/install/uninstall.ps1', 'apps/desktop/src-tauri/src/uninstall.rs']) {
      const source = readFileSync(join(REPO, file), 'utf8')
      assert.doesNotMatch(source, /pkill -f "open-terminal"|"-f", "open-terminal"|-match 'node-tunnel\\\.mjs\|open-terminal'/, file)
    }
  })
})
