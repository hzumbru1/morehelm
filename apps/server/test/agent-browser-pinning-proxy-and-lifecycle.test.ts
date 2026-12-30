/**
 * Adversarial PoC regression tests for Agent Browser security & lifecycle (#733):
 *   #1  [P1] Hub-owned SSRF-pinning proxy blocks ws://127.0.0.1 (Upgrade + CONNECT), IMDS, LAN, self-loop
 *   #2  [P1] Hub-owned proxy pins validated IP (single DNS lookup, zero DNS rebinding TOCTOU)
 *   #3  [P1] Chrome 159 headless Target.createTarget omits width/height & passes proxy/loopback flags
 *   #12 [P2] Human takeover ('human') blocks ALL agent reads/screenshots/console/actions and resists downgrade
 *   #13 [P2] Strict per-conversation session isolation (no cross-chat fallback or cross-chat sessionId hijack)
 *   #14 [P2] Atomic session limit reservation (30 concurrent launches strictly capped at maxSessionsPerUser=2)
 *   #15 [P2] closeAllSessions() closes active sessions without stopping the idle reaper timer
 *   #16 [P2] SSE stream backpressure drops frames when socket buffer exceeds high-water mark
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  AGENT_BROWSER_MCP_PATH,
  CdpBrowserDriver,
  buildChromiumLaunchArgs,
  createAgentBrowserMcpRegistry,
  createAgentBrowserService,
  startAgentBrowserEgressProxy,
  type AgentBrowserDriver,
  type AgentBrowserDriverCallbacks,
  type AgentBrowserEgressProxy,
  type BrowserViewport,
} from '../src/agent-browser/index.js'
import {
  AGENT_BROWSER_SSE_MAX_BUFFERED_BYTES,
  registerAgentBrowserRoutes,
} from '../src/routes/agent-browser.js'

const publicLookup = async (host: string) => {
  if (host === 'example.com' || host === 'docs.example.com') {
    return [{ address: '93.184.216.34', family: 4 as const }]
  }
  if (host === 'rebind.example') {
    return [{ address: '127.0.0.1', family: 4 as const }]
  }
  return [{ address: '93.184.216.34', family: 4 as const }]
}

/** Send a raw HTTP/1.1 request to a loopback proxy socket and collect the raw response bytes. */
async function sendRawHttp(port: number, rawRequest: string, timeoutMs = 2_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let data = ''
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(data)
    }, timeoutMs)
    socket.on('connect', () => {
      socket.write(rawRequest)
    })
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8')
    })
    socket.on('end', () => {
      clearTimeout(timer)
      resolve(data)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      resolve(data)
    })
    socket.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

class ControllableFakeDriver implements AgentBrowserDriver {
  readonly viewport: BrowserViewport
  readonly callbacks: AgentBrowserDriverCallbacks
  closed = false
  readCalls = 0
  screenshotCalls = 0
  consoleCalls = 0
  humanInputs = 0
  currentUrl = 'about:blank'

  constructor(viewport: BrowserViewport, callbacks: AgentBrowserDriverCallbacks) {
    this.viewport = viewport
    this.callbacks = callbacks
  }

  async navigate(url: string) {
    this.currentUrl = url
    return { url, title: 'Page', canGoBack: false, canGoForward: false }
  }
  async goBack() {
    return { url: this.currentUrl, title: 'Page', canGoBack: false, canGoForward: false }
  }
  async goForward() {
    return { url: this.currentUrl, title: 'Page', canGoBack: false, canGoForward: false }
  }
  async reload() {
    return { url: this.currentUrl, title: 'Page', canGoBack: false, canGoForward: false }
  }
  async readPage() {
    this.readCalls += 1
    return {
      url: this.currentUrl,
      title: 'Page',
      text: 'Secret OTP 123456',
      elements: [],
      formatted: `URL: ${this.currentUrl}\nTitle: Page`,
      blocker: { blockerDetected: false, kind: null, reason: null },
    }
  }
  async click() {
    return { x: 10, y: 10 }
  }
  async type() {
    return { x: 10, y: 10 }
  }
  async scroll() {
    return { x: 10, y: 10 }
  }
  async select(_el: string, value: string) {
    return { selected: value }
  }
  getConsoleLogs() {
    this.consoleCalls += 1
    return [{ level: 'info' as const, text: 'console-secret', timestamp: Date.now() }]
  }
  async captureScreenshot() {
    this.screenshotCalls += 1
    return { dataBase64: 'AAAA', mimeType: 'image/jpeg' as const, width: 1280, height: 800 }
  }
  async dispatchHumanInput() {
    this.humanInputs += 1
  }
  async close() {
    this.closed = true
  }
}

describe('[P1 #1 & #2] Hub-owned SSRF-pinning forward/CONNECT/WebSocket proxy', () => {
  const servers: Server[] = []
  const proxies: AgentBrowserEgressProxy[] = []

  afterEach(async () => {
    while (proxies.length > 0) await proxies.pop()!.close()
    while (servers.length > 0) {
      const s = servers.pop()!
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
  })

  it('blocks ws://127.0.0.1 (Upgrade and CONNECT), plain http://127.0.0.1, IMDS, and private LANs when allowLocalhostPreview is false', async () => {
    let targetHits = 0
    const targetServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
      targetHits += 1
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('INTERNAL_SECRET')
    })
    targetServer.on('upgrade', (_req, socket) => {
      targetHits += 1
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      socket.end()
    })
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve))
    servers.push(targetServer)
    const targetPort = (targetServer.address() as AddressInfo).port

    const blocked: string[] = []
    const proxy = await startAgentBrowserEgressProxy({
      allowLocalhostPreview: false,
      lookup: publicLookup,
      onBlocked: (target) => blocked.push(target),
    })
    proxies.push(proxy)

    // 1. Plain HTTP forward to loopback -> 403, 0 hits.
    const httpRes = await sendRawHttp(
      proxy.port,
      `GET http://127.0.0.1:${targetPort}/secret HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`,
    )
    expect(httpRes).toMatch(/^HTTP\/1\.1 403 /)
    expect(httpRes).not.toContain('INTERNAL_SECRET')

    // 2. HTTP Upgrade (ws://127.0.0.1) -> 403, 0 hits.
    const upgradeRes = await sendRawHttp(
      proxy.port,
      `GET http://127.0.0.1:${targetPort}/ws HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    )
    expect(upgradeRes).toMatch(/^HTTP\/1\.1 403 /)

    // 3. CONNECT 127.0.0.1:<port> (how Chrome tunnels ws:// and https://) -> 403, 0 hits.
    const connectLoopback = await sendRawHttp(
      proxy.port,
      `CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`,
    )
    expect(connectLoopback).toMatch(/^HTTP\/1\.1 403 /)

    // 4. CONNECT IMDS & RFC1918 & IPv6 loopback -> 403.
    const connectImds = await sendRawHttp(
      proxy.port,
      `CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n`,
    )
    expect(connectImds).toMatch(/^HTTP\/1\.1 403 /)

    const connectLan = await sendRawHttp(
      proxy.port,
      `CONNECT 10.0.0.1:443 HTTP/1.1\r\nHost: 10.0.0.1:443\r\n\r\n`,
    )
    expect(connectLan).toMatch(/^HTTP\/1\.1 403 /)

    const connectV6Loop = await sendRawHttp(
      proxy.port,
      `CONNECT [::1]:8787 HTTP/1.1\r\nHost: [::1]:8787\r\n\r\n`,
    )
    expect(connectV6Loop).toMatch(/^HTTP\/1\.1 403 /)

    expect(targetHits).toBe(0)
    expect(blocked.length).toBeGreaterThanOrEqual(6)
  })

  it('allows literal localhost HTTP/Upgrade/CONNECT only when allowLocalhostPreview is true, while blocking IMDS, DNS rebind, and proxy self-loop', async () => {
    const targetServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/redirect-imds') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
        res.end()
        return
      }
      if (req.method === 'POST' && req.url === '/echo') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end(`ECHO:${Buffer.concat(chunks).toString('utf8')}`)
        })
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('LOCAL_DEV_OK')
    })
    targetServer.on('upgrade', (_req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nHELLO_WS')
      socket.end()
    })
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve))
    servers.push(targetServer)
    const targetPort = (targetServer.address() as AddressInfo).port

    const proxy = await startAgentBrowserEgressProxy({
      allowLocalhostPreview: true,
      lookup: publicLookup,
    })
    proxies.push(proxy)

    // Literal 127.0.0.1 HTTP forward succeeds.
    const okHttp = await sendRawHttp(
      proxy.port,
      `GET http://127.0.0.1:${targetPort}/app HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`,
    )
    expect(okHttp).toMatch(/^HTTP\/1\.1 200 /)
    expect(okHttp).toContain('LOCAL_DEV_OK')

    // POST body survives async validation + pinned connect intact.
    const body = '{"hello":"world"}'
    const okPost = await sendRawHttp(
      proxy.port,
      `POST http://127.0.0.1:${targetPort}/echo HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    )
    expect(okPost).toMatch(/^HTTP\/1\.1 200 /)
    expect(okPost).toContain(`ECHO:${body}`)

    // 302 redirect to IMDS is returned raw (NOT followed by proxy).
    const redir = await sendRawHttp(
      proxy.port,
      `GET http://127.0.0.1:${targetPort}/redirect-imds HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`,
    )
    expect(redir).toMatch(/^HTTP\/1\.1 302 /)

    // Literal 127.0.0.1 Upgrade succeeds.
    const okUpgrade = await sendRawHttp(
      proxy.port,
      `GET http://127.0.0.1:${targetPort}/ws HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    )
    expect(okUpgrade).toMatch(/^HTTP\/1\.1 101 /)
    expect(okUpgrade).toContain('HELLO_WS')

    // Self-loop to proxy's own loopback port MUST be blocked!
    const selfLoop = await sendRawHttp(
      proxy.port,
      `CONNECT 127.0.0.1:${proxy.port} HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n\r\n`,
    )
    expect(selfLoop).toMatch(/^HTTP\/1\.1 403 /)

    // External hostname DNS-rebinding to 127.0.0.1 MUST STILL be blocked!
    const rebindConnect = await sendRawHttp(
      proxy.port,
      `CONNECT rebind.example:${targetPort} HTTP/1.1\r\nHost: rebind.example:${targetPort}\r\n\r\n`,
    )
    expect(rebindConnect).toMatch(/^HTTP\/1\.1 403 /)

    // IMDS MUST STILL be blocked!
    const imdsConnect = await sendRawHttp(
      proxy.port,
      `CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n`,
    )
    expect(imdsConnect).toMatch(/^HTTP\/1\.1 403 /)
  })

  it('resolves DNS exactly once and dials the pinned IP directly (immune to DNS rebinding on 2nd lookup)', async () => {
    const targetServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('PINNED_OK')
    })
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve))
    servers.push(targetServer)
    const targetPort = (targetServer.address() as AddressInfo).port

    let dnsCalls = 0
    const dialedTargets: Array<{ address: string; port: number; family: 4 | 6 }> = []

    const flappingLookup = async (_host: string) => {
      dnsCalls += 1
      // First lookup returns a public IP; a 2nd lookup would rebind to loopback!
      if (dnsCalls === 1) return [{ address: '93.184.216.34', family: 4 as const }]
      return [{ address: '127.0.0.1', family: 4 as const }]
    }

    const proxy = await startAgentBrowserEgressProxy({
      allowLocalhostPreview: false,
      lookup: flappingLookup,
      dial: (address, port, family) => {
        dialedTargets.push({ address, port, family })
        // Redirect ONLY inside test harness to our local echo server so test stays offline while verifying the pinned IP arg!
        return net.connect({ host: '127.0.0.1', port: targetPort })
      },
    })
    proxies.push(proxy)

    // Request #1: resolves once to 93.184.216.34 and dials that exact pinned IP directly (no 2nd DNS call!).
    const res1 = await sendRawHttp(
      proxy.port,
      `GET http://flap.example:80/hello HTTP/1.1\r\nHost: flap.example\r\nConnection: close\r\n\r\n`,
    )
    expect(res1).toMatch(/^HTTP\/1\.1 200 /)
    expect(res1).toContain('PINNED_OK')
    expect(dnsCalls).toBe(1)
    expect(dialedTargets).toEqual([{ address: '93.184.216.34', port: 80, family: 4 }])

    // Request #2: DNS has now rebound to 127.0.0.1 -> immediately blocked with 403 and NEVER dialed!
    const res2 = await sendRawHttp(
      proxy.port,
      `GET http://flap.example:80/secret HTTP/1.1\r\nHost: flap.example\r\nConnection: close\r\n\r\n`,
    )
    expect(res2).toMatch(/^HTTP\/1\.1 403 /)
    expect(dnsCalls).toBe(2)
    expect(dialedTargets).toHaveLength(1)

    // CONNECT tunnel also pins validated IP on 1st lookup and blocks DNS rebind on 2nd lookup!
    let connectDnsCalls = 0
    const connectDialed: Array<{ address: string; port: number; family: 4 | 6 }> = []
    const connectProxy = await startAgentBrowserEgressProxy({
      allowLocalhostPreview: false,
      lookup: async () => {
        connectDnsCalls += 1
        if (connectDnsCalls === 1) return [{ address: '93.184.216.34', family: 4 as const }]
        return [{ address: '127.0.0.1', family: 4 as const }]
      },
      dial: (address, port, family) => {
        connectDialed.push({ address, port, family })
        return net.connect({ host: '127.0.0.1', port: targetPort })
      },
    })
    proxies.push(connectProxy)

    const tunnelOk = await sendRawHttp(
      connectProxy.port,
      `CONNECT tunnel.example:443 HTTP/1.1\r\nHost: tunnel.example:443\r\n\r\nGET / HTTP/1.1\r\nHost: tunnel.example\r\nConnection: close\r\n\r\n`,
    )
    expect(tunnelOk).toMatch(/^HTTP\/1\.1 200 Connection Established/)
    expect(tunnelOk).toContain('PINNED_OK')
    expect(connectDnsCalls).toBe(1)
    expect(connectDialed).toEqual([{ address: '93.184.216.34', port: 443, family: 4 }])

    const tunnelRebind = await sendRawHttp(
      connectProxy.port,
      `CONNECT tunnel.example:443 HTTP/1.1\r\nHost: tunnel.example:443\r\n\r\n`,
    )
    expect(tunnelRebind).toMatch(/^HTTP\/1\.1 403 /)
    expect(connectDnsCalls).toBe(2)
    expect(connectDialed).toHaveLength(1)
  })
})

describe('[P1 #3] Chrome 159 headless Target.createTarget and proxy launch flags', () => {
  it('omits width/height from Target.createTarget (Chrome 159 --headless=new compatibility) and includes proxy/bypass flags in launch args', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
    const port = (wss.address() as AddressInfo).port
    const sockets = new Set<WebSocket>()
    const seenCommands: Array<{ method: string; params: Record<string, unknown> }> = []

    wss.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as {
          id: number
          method: string
          params: Record<string, unknown>
        }
        seenCommands.push({ method: msg.method, params: msg.params })
        if (msg.method === 'Target.createTarget') {
          // Reproduce exact Chrome 159 --headless=new rejection when width/height are passed without newWindow!
          if ('width' in msg.params || 'height' in msg.params) {
            socket.send(
              JSON.stringify({
                id: msg.id,
                error: { code: -32602, message: 'width and height require newWindow' },
              }),
            )
            return
          }
          socket.send(JSON.stringify({ id: msg.id, result: { targetId: 't-1' } }))
          return
        }
        if (msg.method === 'Target.attachToTarget') {
          socket.send(JSON.stringify({ id: msg.id, result: { sessionId: 's-1' } }))
          return
        }
        socket.send(JSON.stringify({ id: msg.id, result: {} }))
      })
    })

    let driver: CdpBrowserDriver | null = null
    try {
      driver = await CdpBrowserDriver.connect(
        `ws://127.0.0.1:${port}/devtools/browser/chrome159`,
        { width: 1280, height: 800 },
        { onFrame: () => {}, onNavigation: () => {}, onClosed: () => {} },
        { allowLocalhostPreview: false, lookup: publicLookup },
      )
      const createCmd = seenCommands.find((c) => c.method === 'Target.createTarget')
      expect(createCmd?.params).toEqual({ url: 'about:blank' })
      const metricsCmd = seenCommands.find((c) => c.method === 'Emulation.setDeviceMetricsOverride')
      expect(metricsCmd?.params).toMatchObject({ width: 1280, height: 800 })
    } finally {
      await driver?.close()
      for (const s of sockets) s.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }

    const args = buildChromiumLaunchArgs({
      userDataDir: '/tmp/profile',
      viewport: { width: 1280, height: 800 },
      proxyUrl: 'http://127.0.0.1:43210',
    })
    expect(args).toContain('--proxy-server=http://127.0.0.1:43210')
    expect(args).toContain('--proxy-bypass-list=<-loopback>')
    expect(args).toContain('--disable-quic')
    expect(args.some((a) => a.startsWith('--host-resolver-rules='))).toBe(true)
  })
})

describe('[P2 #12, #13, #14, #15] Agent Browser takeover, isolation, atomic quota, and reaper lifecycle', () => {
  afterEach(() => {
    resetRateLimits()
  })

  it('#12 refuses agent readPage, screenshot, console logs, and preserves human control against requestTakeover downgrade', async () => {
    const drivers: ControllableFakeDriver[] = []
    const service = createAgentBrowserService({
      lookup: publicLookup,
      takeoverTimeoutMs: 5_000,
      driverFactory: async (viewport, callbacks) => {
        const d = new ControllableFakeDriver(viewport, callbacks)
        drivers.push(d)
        return d
      },
    })
    try {
      const s = await service.createSession({
        orgId: 'org-1',
        userId: 'user-1',
        conversationId: 'conv-1',
        url: 'https://example.com/',
      })

      service.takeOver('org-1', 'user-1', s.sessionId)
      expect(service.getSession('org-1', 'user-1', s.sessionId).controlState).toBe('human')

      // ALL agent reads/captures/actions must fail while human holds manual control!
      await expect(service.agentReadPage('org-1', 'user-1', s.sessionId)).rejects.toThrow(
        /manual control/i,
      )
      await expect(
        service.captureScreenshot('org-1', 'user-1', s.sessionId, 'agent'),
      ).rejects.toThrow(/manual control/i)
      expect(() => service.getConsoleLogs('org-1', 'user-1', s.sessionId, 'agent')).toThrow(
        /manual control/i,
      )
      await expect(
        service.navigate('org-1', 'user-1', s.sessionId, 'https://docs.example.com/', 'agent'),
      ).rejects.toThrow(/manual control/i)
      expect(drivers[0]!.readCalls).toBe(0)
      expect(drivers[0]!.screenshotCalls).toBe(0)
      expect(drivers[0]!.consoleCalls).toBe(0)

      // Human console read still works while human holds control.
      expect(service.getConsoleLogs('org-1', 'user-1', s.sessionId, 'human')).toHaveLength(1)

      // Agent calling requestTakeover while human is already in control MUST NOT downgrade to 'needs_human'!
      const waiter = service.requestTakeover('org-1', 'user-1', s.sessionId, 'Waiting for login')
      expect(service.getSession('org-1', 'user-1', s.sessionId).controlState).toBe('human')

      // Human input MUST continue working uninterrupted!
      await service.dispatchHumanInput('org-1', 'user-1', s.sessionId, {
        kind: 'mouse',
        action: 'click',
        x: 50,
        y: 50,
      })
      expect(drivers[0]!.humanInputs).toBe(1)

      // Only explicit handBack exits 'human' and unblocks the agent!
      service.handBack('org-1', 'user-1', s.sessionId)
      const res = await waiter
      expect(res.status).toBe('handed_back')
      expect(service.getSession('org-1', 'user-1', s.sessionId).controlState).toBe('agent')

      // Agent readPage now succeeds.
      const snap = await service.agentReadPage('org-1', 'user-1', s.sessionId)
      expect(snap.url).toBe('https://example.com/')
    } finally {
      await service.disposeAll()
    }
  })

  it('#13 enforces strict per-conversation session isolation across findOrLatestSession and MCP tools', async () => {
    const db: Db = await createDb(':memory:')
    const orgId = `org_${newId()}`
    const userId = `u_${newId()}`
    const deviceId = `dev_${newId()}`
    const convA = `conv_a_${newId()}`
    const convB = `conv_b_${newId()}`
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
      orgId,
      'Acme',
      `acme-${orgId.slice(-6)}`,
      nowIso(),
    ])
    await db.run(
      `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [userId, 'alice-iso@example.com', 'Alice', hashPassword('Password123!'), nowIso()],
    )
    await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, [
      orgId,
      userId,
      'owner',
    ])
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
       VALUES ($1, $2, $3, 'Hub', 'local', 'online', '{}', $4)`,
      [deviceId, orgId, userId, nowIso()],
    )
    for (const [cid, title] of [
      [convA, 'Chat A'],
      [convB, 'Chat B'],
    ] as const) {
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, plan_mode, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'mock', 0, $5, $6, $6)`,
        [cid, orgId, userId, deviceId, title, nowIso()],
      )
    }

    const service = createAgentBrowserService({
      lookup: publicLookup,
      driverFactory: async (viewport, callbacks) => new ControllableFakeDriver(viewport, callbacks),
    })
    const mcp = createAgentBrowserMcpRegistry()
    const app: FastifyInstance = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    registerAgentBrowserRoutes(app, db, service, mcp, { enforceLegalAcceptance: false })
    await app.ready()

    try {
      const sessA = await service.createSession({
        orgId,
        userId,
        conversationId: convA,
        url: 'https://example.com/chat-a',
      })

      // Chat B MUST NOT find Chat A's session!
      expect(service.findOrLatestSession(orgId, userId, convB)).toBeNull()
      expect(service.findOrLatestSession(orgId, userId, convA)?.sessionId).toBe(sessA.sessionId)

      const grantB = mcp.issueGrant({
        orgId,
        userId,
        conversationId: convB,
        runId: 'run-b',
        planMode: false,
      })

      // Chat B passing Chat A's explicit sessionId MUST be rejected!
      const crossRef = await app.inject({
        method: 'POST',
        url: AGENT_BROWSER_MCP_PATH,
        headers: { authorization: `Bearer ${grantB.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'browser_read_page', arguments: { sessionId: sessA.sessionId } },
        },
      })
      expect(crossRef.json().result.isError).toBe(true)

      // Chat B opening a URL without sessionId MUST create a new session bound to convB (leaving convA untouched)!
      const openB = await app.inject({
        method: 'POST',
        url: AGENT_BROWSER_MCP_PATH,
        headers: { authorization: `Bearer ${grantB.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'browser_open_url', arguments: { url: 'https://docs.example.com/chat-b' } },
        },
      })
      expect(openB.json().result.isError).toBeUndefined()
      const parsedB = JSON.parse(openB.json().result.content[0].text) as { sessionId: string }
      expect(parsedB.sessionId).not.toBe(sessA.sessionId)
      expect(service.getSession(orgId, userId, sessA.sessionId).url).toBe('https://example.com/chat-a')
      expect(service.getSession(orgId, userId, parsedB.sessionId).conversationId).toBe(convB)

      // Also verify MCP route rejects browser_read_page, browser_screenshot, and browser_console_logs during human takeover!
      service.takeOver(orgId, userId, parsedB.sessionId)
      for (const toolName of ['browser_read_page', 'browser_screenshot', 'browser_console_logs'] as const) {
        const res = await app.inject({
          method: 'POST',
          url: AGENT_BROWSER_MCP_PATH,
          headers: { authorization: `Bearer ${grantB.token}` },
          payload: {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: toolName, arguments: { sessionId: parsedB.sessionId } },
          },
        })
        expect(res.json().result.isError).toBe(true)
        expect(res.json().result.content[0].text).toMatch(/manual control/i)
      }
    } finally {
      await service.disposeAll()
      await app.close()
      await db.close()
    }
  })

  it('#14 atomically reserves session slots so 30 concurrent launches never exceed maxSessionsPerUser (2) and failed launches release slots', async () => {
    let launchCalls = 0
    let failFirst = false
    const service = createAgentBrowserService({
      lookup: publicLookup,
      maxSessionsPerUser: 2,
      maxSessionsGlobal: 4,
      driverFactory: async (viewport, callbacks) => {
        launchCalls += 1
        await new Promise((r) => setTimeout(r, 40))
        if (failFirst) {
          failFirst = false
          throw new Error('simulated launch failure')
        }
        return new ControllableFakeDriver(viewport, callbacks)
      },
    })

    try {
      const results = await Promise.allSettled(
        Array.from({ length: 30 }, (_, i) =>
          service.createSession({
            orgId: 'org-1',
            userId: 'user-race',
            conversationId: `conv-${i}`,
          }),
        ),
      )
      const succeeded = results.filter((r) => r.status === 'fulfilled')
      const failed = results.filter((r) => r.status === 'rejected')
      expect(succeeded).toHaveLength(2)
      expect(failed).toHaveLength(28)
      expect(launchCalls).toBe(2)

      // Release slots by closing all, then verify a failed launch does not leak its reservation.
      await service.closeAllSessions()
      failFirst = true
      await expect(
        service.createSession({ orgId: 'org-1', userId: 'user-race' }),
      ).rejects.toThrow(/simulated launch failure/)
      // Both slots must still be available!
      const [s1, s2] = await Promise.all([
        service.createSession({ orgId: 'org-1', userId: 'user-race' }),
        service.createSession({ orgId: 'org-1', userId: 'user-race' }),
      ])
      expect(s1.sessionId).not.toBe(s2.sessionId)
    } finally {
      await service.disposeAll()
    }
  })

  it('#15 closeAllSessions() closes active sessions without stopping the idle reaper timer', async () => {
    const drivers: ControllableFakeDriver[] = []
    const service = createAgentBrowserService({
      lookup: publicLookup,
      idleTimeoutMs: 60,
      reapIntervalMs: 25,
      driverFactory: async (viewport, callbacks) => {
        const d = new ControllableFakeDriver(viewport, callbacks)
        drivers.push(d)
        return d
      },
    })

    try {
      const s1 = await service.createSession({ orgId: 'org-1', userId: 'user-1' })
      expect(service.listSessions('org-1', 'user-1')).toHaveLength(1)

      // Simulate backup restore draining sessions via closeAllSessions().
      const closedCount = await service.closeAllSessions('backup restore')
      expect(closedCount).toBe(1)
      expect(drivers[0]!.closed).toBe(true)
      expect(service.listSessions('org-1', 'user-1')).toHaveLength(0)

      // Create a new session after backup restore; the live background reaper MUST still reap it!
      await service.createSession({ orgId: 'org-1', userId: 'user-1' })
      expect(service.listSessions('org-1', 'user-1')).toHaveLength(1)

      const deadline = Date.now() + 800
      while (Date.now() < deadline && service.listSessions('org-1', 'user-1').length > 0) {
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(service.listSessions('org-1', 'user-1')).toHaveLength(0)
      expect(drivers[1]!.closed).toBe(true)
      expect(s1.sessionId).toMatch(/^ab_/)
    } finally {
      await service.disposeAll()
    }
  })
})

describe('[P2 #16] Agent Browser SSE stream backpressure', () => {
  it('drops screencast frames when the viewer socket buffer exceeds the high-water mark', async () => {
    expect(AGENT_BROWSER_SSE_MAX_BUFFERED_BYTES).toBeGreaterThanOrEqual(256 * 1024)
    expect(AGENT_BROWSER_SSE_MAX_BUFFERED_BYTES).toBeLessThanOrEqual(1024 * 1024)

    const db: Db = await createDb(':memory:')
    const orgId = `org_${newId()}`
    const userId = `u_${newId()}`
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
      orgId,
      'Acme',
      `acme-${orgId.slice(-6)}`,
      nowIso(),
    ])
    await db.run(
      `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [userId, 'alice-sse@example.com', 'Alice', hashPassword('Password123!'), nowIso()],
    )
    await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, [
      orgId,
      userId,
      'owner',
    ])
    const token = await createSession(db, userId, 'password')
    const csrf = randomBytes(32).toString('base64url')
    const cookieHeader = `wb_session=${token}; morehelm_csrf=${csrf}`

    let driverCallbacks: AgentBrowserDriverCallbacks | null = null
    const service = createAgentBrowserService({
      lookup: publicLookup,
      driverFactory: async (viewport, callbacks) => {
        driverCallbacks = callbacks
        return new ControllableFakeDriver(viewport, callbacks)
      },
    })
    const mcp = createAgentBrowserMcpRegistry()
    const app: FastifyInstance = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    registerAgentBrowserRoutes(app, db, service, mcp, {
      enforceLegalAcceptance: false,
      maxSseBufferedBytes: 1_024,
    })
    const address = await app.listen({ host: '127.0.0.1', port: 0 })
    const port = Number(new URL(address).port)

    try {
      const created = await service.createSession({ orgId, userId })

      const socket = net.connect({ host: '127.0.0.1', port })
      let received = ''
      let sawInitialStatus = false

      await new Promise<void>((resolve, reject) => {
        socket.on('error', reject)
        socket.on('connect', () => {
          socket.write(
            `GET /api/agent-browser/sessions/${created.sessionId}/stream HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookieHeader}\r\n\r\n`,
          )
        })
        socket.on('data', (chunk) => {
          received += chunk.toString('utf8')
          if (!sawInitialStatus && received.includes('event: status')) {
            sawInitialStatus = true
            // Freeze the client TCP reader to trigger server-side backpressure!
            socket.pause()
            resolve()
          }
        })
      })

      // Flood 120 large frames (128 KiB each = ~15 MiB) synchronously while client is paused.
      const bigFrame = 'A'.repeat(128 * 1024)
      for (let i = 0; i < 120; i += 1) {
        driverCallbacks!.onFrame({
          dataBase64: bigFrame,
          width: 1280,
          height: 800,
          timestamp: Date.now() + i,
        })
      }

      // Close session and resume reading.
      await service.closeSession(orgId, userId, created.sessionId)
      socket.resume()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          socket.destroy()
          resolve()
        }, 2_000)
        socket.on('end', () => {
          clearTimeout(timer)
          resolve()
        })
        socket.on('close', () => {
          clearTimeout(timer)
          resolve()
        })
      })

      const frameCount = (received.match(/event: frame\n/g) ?? []).length
      expect(frameCount).toBeLessThan(60)
      expect(received).toContain('event: status')
    } finally {
      await service.disposeAll()
      await app.close()
      await db.close()
    }
  })
})
