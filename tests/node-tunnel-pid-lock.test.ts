import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquireTunnelPidLock, resolvePidLockPath } from '../scripts/install/node-tunnel.mjs'

test('resolvePidLockPath prefers explicit env override and falls back beside tunnelKeyFile', () => {
  assert.equal(resolvePidLockPath({ MOREHELM_TUNNEL_PID_FILE: '/tmp/custom.pid' }, '/etc/tunnel.key'), '/tmp/custom.pid')
  assert.equal(resolvePidLockPath({}, '/var/morehelm/tunnel.key'), path.join('/var/morehelm', 'node-tunnel.pid'))
  assert.equal(resolvePidLockPath({}, ''), '')
})

test('acquireTunnelPidLock writes PID lock, replaces live stale PID, and guards release against newer owner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'morehelm-pid-lock-'))
  const lockPath = path.join(dir, 'node-tunnel.pid')
  try {
    // 1. Acquire initial lock
    const first = await acquireTunnelPidLock(lockPath, {
      currentPid: 11111,
      deviceId: 'dev-1',
      log: () => {},
    })
    assert.equal(first.replacedPid, null)
    const written = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    assert.equal(written.pid, 11111)
    assert.equal(written.deviceId, 'dev-1')

    // 2. Second instance sees live PID 11111 -> sends SIGTERM -> exits cleanly
    let alive = true
    const signals: Array<[number, string | number]> = []
    const fakeKill = (pid: number, sig: string | number) => {
      signals.push([pid, sig])
      if (sig === 0) {
        if (!alive) {
          const err = new Error('ESRCH') as NodeJS.ErrnoException
          err.code = 'ESRCH'
          throw err
        }
        return true
      }
      if (sig === 'SIGTERM') {
        alive = false
        return true
      }
      return true
    }

    const second = await acquireTunnelPidLock(lockPath, {
      currentPid: 22222,
      deviceId: 'dev-1',
      kill: fakeKill as typeof process.kill,
      isTunnel: () => true,
      waitMs: 200,
      pollMs: 10,
      log: () => {},
    })
    assert.equal(second.replacedPid, 11111)
    assert.ok(signals.some(([pid, sig]) => pid === 11111 && sig === 'SIGTERM'))
    assert.ok(!signals.some(([, sig]) => sig === 'SIGKILL'))
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, 22222)

    // 3. Old instance releasing must NOT delete the newer instance's lockfile
    first.release()
    assert.equal(fs.existsSync(lockPath), true)
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, 22222)

    // 4. Current instance releasing removes the lockfile
    second.release()
    assert.equal(fs.existsSync(lockPath), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('acquireTunnelPidLock escalates to SIGKILL when stale PID ignores SIGTERM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'morehelm-pid-kill-'))
  const lockPath = path.join(dir, 'node-tunnel.pid')
  try {
    fs.writeFileSync(lockPath, '33333\n', 'utf8')
    const signals: Array<[number, string | number]> = []
    let alive = true
    const stubbornKill = (pid: number, sig: string | number) => {
      signals.push([pid, sig])
      if (sig === 0) {
        if (!alive) {
          const err = new Error('ESRCH') as NodeJS.ErrnoException
          err.code = 'ESRCH'
          throw err
        }
        return true
      }
      if (sig === 'SIGKILL') alive = false
      return true
    }

    const lock = await acquireTunnelPidLock(lockPath, {
      currentPid: 44444,
      kill: stubbornKill as typeof process.kill,
      isTunnel: () => true,
      waitMs: 25,
      pollMs: 5,
      log: () => {},
    })
    assert.equal(lock.replacedPid, 33333)
    assert.ok(signals.some(([pid, sig]) => pid === 33333 && sig === 'SIGTERM'))
    assert.ok(signals.some(([pid, sig]) => pid === 33333 && sig === 'SIGKILL'))
    lock.release()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
