/** A process number gets reused, so the lock must check who holds it before killing. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireTunnelPidLock } from '../scripts/install/node-tunnel.mjs'

async function holder(script: string) {
  const dir = mkdtempSync(join(tmpdir(), 'morehelm-pid-reuse-'))
  const file = join(dir, script)
  writeFileSync(file, "process.stdout.write('up'); setInterval(() => {}, 1000)\n")
  const child = spawn(process.execPath, [file])
  await new Promise((done) => child.stdout.once('data', done))
  const exited = new Promise<boolean>((done) => child.once('exit', () => done(true)))
  const lockPath = join(dir, 'node-tunnel.pid')
  writeFileSync(lockPath, `${child.pid}\n`)
  return { dir, child, exited, lockPath }
}

const settle = () => new Promise<boolean>((done) => setTimeout(() => done(false), 400))

test('an unrelated process that reused the number is left alone', async () => {
  const other = await holder('unrelated.mjs')
  try {
    const lock = await acquireTunnelPidLock(other.lockPath, { log: () => {} })
    assert.equal(lock.replacedPid, null)
    assert.equal(await Promise.race([other.exited, settle()]), false)
  } finally {
    other.child.kill('SIGKILL')
    rmSync(other.dir, { recursive: true, force: true })
  }
})

test('an earlier tunnel is still replaced', async () => {
  const old = await holder('node-tunnel.mjs')
  try {
    const lock = await acquireTunnelPidLock(old.lockPath, { log: () => {} })
    assert.equal(lock.replacedPid, old.child.pid)
    assert.equal(await Promise.race([old.exited, settle()]), true)
  } finally {
    old.child.kill('SIGKILL')
    rmSync(old.dir, { recursive: true, force: true })
  }
})
