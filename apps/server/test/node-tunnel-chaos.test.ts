/**
 * Real standalone OS-process chaos tests for `scripts/install/node-tunnel.mjs`.
 *
 * Spawns `node scripts/install/node-tunnel.mjs` as a separate child process
 * (with env file + key files in a temp dir) against a real in-test WebSocket
 * hub at `/api/nodes/tunnel` so event-loop keepalive, reconnect timers,
 * paused backoff, 502 retries, mid-stream TCP resets, and 4003 permanent
 * revocation + marker file creation are verified across OSes (Linux & Windows).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'

const NODE_TUNNEL_SCRIPT = resolve(import.meta.dirname, '../../../scripts/install/node-tunnel.mjs')

interface HubController {
  port: number
  connections: WebSocket[]
  hellos: Array<Record<string, unknown>>
  upgradeCount: number
  setMode(mode: 'accept' | '502'): void
  stop(): Promise<void>
  restart(): Promise<void>
}

async function startTestHub(): Promise<HubController> {
  let mode: 'accept' | '502' = 'accept'
  let upgradeCount = 0
  const connections: WebSocket[] = []
  const hellos: Array<Record<string, unknown>> = []

  let server: http.Server | null = null
  let wss: WebSocketServer | null = null
  let boundPort = 0

  const bind = async (port: number) => {
    wss = new WebSocketServer({ noServer: true })
    wss.on('connection', (ws) => {
      connections.push(ws)
      ws.on('message', (raw) => {
        try {
          const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
          if (frame.type === 'hello') hellos.push(frame)
          else if (frame.type === 'ping') ws.send(JSON.stringify({ type: 'pong', ts: frame.ts }))
        } catch {
          // ignore
        }
      })
    })
    server = http.createServer((req, res) => {
      if (req.url === '/api/nodes/tunnel') {
        res.writeHead(mode === '502' ? 502 : 426, { 'content-type': 'text/plain' })
        res.end(mode === '502' ? 'bad gateway' : 'upgrade required')
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.on('upgrade', (req, socket, head) => {
      upgradeCount += 1
      if (req.url !== '/api/nodes/tunnel' || mode === '502') {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        socket.destroy()
        return
      }
      wss!.handleUpgrade(req, socket, head, (ws) => {
        wss!.emit('connection', ws, req)
      })
    })
    await new Promise<void>((res, rej) => {
      server!.once('error', rej)
      server!.listen(port, '127.0.0.1', () => {
        server!.off('error', rej)
        res()
      })
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('failed to bind test hub')
    boundPort = addr.port
  }

  const stop = async () => {
    for (const ws of connections) {
      try {
        ws.terminate()
      } catch {
        // already closed
      }
    }
    if (wss) {
      await new Promise<void>((res) => wss!.close(() => res()))
      wss = null
    }
    if (server) {
      server.closeAllConnections?.()
      await new Promise<void>((res) => server!.close(() => res()))
      server = null
    }
  }

  await bind(0)
  return {
    get port() {
      return boundPort
    },
    connections,
    hellos,
    get upgradeCount() {
      return upgradeCount
    },
    setMode(next) {
      mode = next
    },
    stop,
    async restart() {
      await stop()
      await bind(boundPort)
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`waitFor timed out after ${timeoutMs} ms`)
}

function createChildFixture(hubPort: number) {
  const dir = mkdtempSync(join(tmpdir(), 'mh-tunnel-chaos-'))
  const tunnelKeyFile = join(dir, 'tunnel.key')
  const otKeyFile = join(dir, 'open-terminal.key')
  const revokedFile = join(dir, 'tunnel.revoked')
  const envFile = join(dir, 'tunnel.env')

  writeFileSync(tunnelKeyFile, 'chaos-secret-tunnel-token-1234567890\n', 'utf8')
  writeFileSync(otKeyFile, 'local-ot-key-never-leak\n', 'utf8')
  writeFileSync(
    envFile,
    [
      `MOREHELM_HUB_URL=http://127.0.0.1:${hubPort}`,
      'MOREHELM_DEVICE_ID=dev-chaos-001',
      'MOREHELM_OPEN_TERMINAL_PORT=18080',
      `MOREHELM_TUNNEL_KEY_FILE=${tunnelKeyFile}`,
      `MOREHELM_OPEN_TERMINAL_KEY_FILE=${otKeyFile}`,
      `MOREHELM_TUNNEL_REVOKED_FILE=${revokedFile}`,
      'MOREHELM_ALLOW_INSECURE_TUNNEL_WS=1',
      'MOREHELM_TUNNEL_BACKOFF_MS=80,120,200',
      'MOREHELM_TUNNEL_PAUSED_BACKOFF_MS=150,200',
    ].join('\n') + '\n',
    'utf8',
  )

  return { dir, envFile, tunnelKeyFile, revokedFile }
}

function spawnTunnelChild(envFile: string): { child: ChildProcess; stderr: () => string } {
  let errBuf = ''
  const child = spawn(process.execPath, [NODE_TUNNEL_SCRIPT], {
    env: {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      MOREHELM_TUNNEL_ENV_FILE: envFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr?.on('data', (chunk) => {
    errBuf += chunk.toString('utf8')
  })
  return { child, stderr: () => errBuf }
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

describe('node-tunnel.mjs standalone child-process chaos suite', () => {
  it('(a) survives hub stop + restart on the same port and reconnects with the same PID', async () => {
    const hub = await startTestHub()
    cleanups.push(() => hub.stop())
    const fix = createChildFixture(hub.port)
    cleanups.push(() => rmSync(fix.dir, { recursive: true, force: true }))

    const { child } = spawnTunnelChild(fix.envFile)
    cleanups.push(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // already exited
      }
    })

    await waitFor(() => hub.hellos.length >= 1)
    expect(hub.hellos[0]?.version).toBe(2)
    expect(child.exitCode).toBeNull()

    // Stop the hub completely, wait briefly, then restart on the same port.
    await hub.stop()
    await new Promise((r) => setTimeout(r, 200))
    expect(child.exitCode).toBeNull()

    await hub.restart()
    await waitFor(() => hub.hellos.length >= 2)
    expect(child.exitCode).toBeNull()
  })

  it('(b) stays alive on close 4004 (paused) and reconnects after paused backoff', async () => {
    const hub = await startTestHub()
    cleanups.push(() => hub.stop())
    const fix = createChildFixture(hub.port)
    cleanups.push(() => rmSync(fix.dir, { recursive: true, force: true }))

    const { child } = spawnTunnelChild(fix.envFile)
    cleanups.push(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // already exited
      }
    })

    await waitFor(() => hub.hellos.length >= 1)
    hub.connections[0]!.close(4004, 'device disconnected')

    await waitFor(() => hub.hellos.length >= 2)
    expect(child.exitCode).toBeNull()
    expect(existsSync(fix.revokedFile)).toBe(false)
  })

  it('(c) keeps retrying when upgrade returns HTTP 502 and connects once hub recovers', async () => {
    const hub = await startTestHub()
    hub.setMode('502')
    cleanups.push(() => hub.stop())
    const fix = createChildFixture(hub.port)
    cleanups.push(() => rmSync(fix.dir, { recursive: true, force: true }))

    const { child } = spawnTunnelChild(fix.envFile)
    cleanups.push(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // already exited
      }
    })

    await waitFor(() => hub.upgradeCount >= 2)
    expect(child.exitCode).toBeNull()
    expect(hub.hellos.length).toBe(0)

    hub.setMode('accept')
    await waitFor(() => hub.hellos.length >= 1)
    expect(child.exitCode).toBeNull()
  })

  it('(d) survives a hard TCP socket drop mid-HTTP stream and reconnects', async () => {
    const hub = await startTestHub()
    cleanups.push(() => hub.stop())
    const fix = createChildFixture(hub.port)
    cleanups.push(() => rmSync(fix.dir, { recursive: true, force: true }))

    const { child } = spawnTunnelChild(fix.envFile)
    cleanups.push(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // already exited
      }
    })

    await waitFor(() => hub.hellos.length >= 1)
    const ws = hub.connections[0]!
    // Send an in-flight HTTP request head and immediately destroy the underlying TCP socket.
    ws.send(
      JSON.stringify({
        type: 'http_req_head',
        id: 'mid-stream-drop',
        method: 'GET',
        path: '/health',
        headers: {},
        hasBody: false,
      }),
    )
    ws.terminate()

    await waitFor(() => hub.hellos.length >= 2)
    expect(child.exitCode).toBeNull()
  })

  it('(e) writes tunnel.revoked and exits 0 on close 4003, and stays exited on re-spawn until key changes', async () => {
    const hub = await startTestHub()
    cleanups.push(() => hub.stop())
    const fix = createChildFixture(hub.port)
    cleanups.push(() => rmSync(fix.dir, { recursive: true, force: true }))

    const { child } = spawnTunnelChild(fix.envFile)
    cleanups.push(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // already exited
      }
    })

    await waitFor(() => hub.hellos.length >= 1)
    const exitPromise = new Promise<number | null>((resolveExit) => {
      child.once('exit', (code) => resolveExit(code))
    })
    hub.connections[0]!.close(4003, 'token rotated')

    const code = await exitPromise
    expect(code).toBe(0)
    expect(existsSync(fix.revokedFile)).toBe(true)
    const marker = JSON.parse(readFileSync(fix.revokedFile, 'utf8')) as {
      reason: string
      keyFingerprint: string
    }
    expect(marker.reason).toBe('close_4003')
    expect(marker.keyFingerprint.length).toBeGreaterThanOrEqual(8)

    // Re-spawning with the same revoked key must exit 0 immediately without reconnecting.
    const prevUpgrades = hub.upgradeCount
    const { child: child2 } = spawnTunnelChild(fix.envFile)
    const code2 = await new Promise<number | null>((resolveExit) => {
      child2.once('exit', (c) => resolveExit(c))
    })
    expect(code2).toBe(0)
    expect(hub.upgradeCount).toBe(prevUpgrades)
  })
})
