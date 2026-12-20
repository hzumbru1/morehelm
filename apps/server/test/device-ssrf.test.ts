/**
 * Device base-URL SSRF tests.
 *
 * Two directions matter equally here, so both get proved against real
 * sockets rather than mocks: a member-chosen device URL can't make the
 * hub dial cloud metadata, follow a redirect inward, or rebind a name
 * between the check and the connection -- and the places a device
 * actually lives (loopback, `localhost`, LAN, a tailnet in both
 * families, unique-local, public HTTPS) keep working. DNS is injected
 * throughout, because that's the only seam; the fetch and the sockets
 * are the production ones.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect, createServer as createTcpServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecureContext } from 'node:tls'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type TestContext } from 'vitest'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import {
  MAX_FILE_CONTENT_BYTES,
  OpenTerminalRequestError,
  captureOpenTerminalDesktopScreenshot,
  connectOpenTerminalAgentSession,
  connectOpenTerminalDesktopStream,
  listOpenTerminalFiles,
  openOpenTerminalTerminal,
  readOpenTerminalFile,
  validateOpenTerminalBaseUrl,
  writeOpenTerminalFile,
  type OpenTerminalConfig,
} from '../src/device/open-terminal.js'
import {
  SsrfBlockedError,
  isOutboundConnectFailure,
  outboundConnectAttemptMs,
  ssrfSafeFetch,
  type DnsLookupFn,
  type ResolvedAddress,
} from '../src/ssrf.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { PAIRING_CLAIM_PATH, registerDeviceRoutes } from '../src/routes/devices.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import type { Db } from '../src/db.js'

const v4 = (address: string): ResolvedAddress => ({ address, family: 4 })
const v6 = (address: string): ResolvedAddress => ({ address, family: 6 })
const answers =
  (...addresses: ResolvedAddress[]): DnsLookupFn =>
  async () =>
    addresses
const nxdomain: DnsLookupFn = async () => {
  throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
}

/**
 * The shape a real Mac's own `.local` name answers with, checked
 * against its resolver in this order: fifteen entries, loopback in
 * both families, two LAN addresses twice each, five link-local, and
 * two unique-local twice each. The addresses here are illustrative;
 * the shape is the point, because it's what made an ordinary LAN
 * device unsaveable. Six of the fifteen are usable, and the device in
 * these tests listens on 127.0.0.1, which sits second once the rest
 * are gone.
 */
const MDNS_ANSWER: ResolvedAddress[] = [
  v6('::1'),
  v6('fe80::1'),
  v4('127.0.0.1'),
  v4('192.168.1.50'),
  v4('192.168.1.52'),
  v4('192.168.1.50'),
  v4('192.168.1.52'),
  v6('fe80::1c2d:3e4f:5061:7283'),
  v6('fe80::aabb:ccdd:eeff:0011'),
  v6('fe80::1c2d:3e4f:5061:7283'),
  v6('fe80::aabb:ccdd:eeff:0011'),
  v6('fd12:3456:789a::50'),
  v6('fd12:3456:789a::52'),
  v6('fd12:3456:789a::50'),
  v6('fd12:3456:789a::52'),
]
const MDNS_USABLE: ResolvedAddress[] = [
  v6('::1'),
  v4('127.0.0.1'),
  v4('192.168.1.50'),
  v4('192.168.1.52'),
  v6('fd12:3456:789a::50'),
  v6('fd12:3456:789a::52'),
]
const mdns: DnsLookupFn = async () => MDNS_ANSWER

describe('the device address policy', () => {
  it('refuses metadata, link-local and every spelling of somewhere else', async () => {
    const blocked = [
      'http://169.254.169.254:18080',
      'http://169.254.170.2:18080', // ECS task credentials
      'http://169.254.169.254.:18080',
      'http://2852039166:18080', // 169.254.169.254 as one integer
      'http://metadata.google.internal:18080',
      'http://metadata.google.internal.:18080',
      'http://metadata.goog:18080',
      'http://instance-data:18080',
      'http://instance-data.ec2.internal:18080',
      'http://100.100.100.200:18080', // Alibaba, inside CGNAT space
      'http://[fd00:ec2::254]:18080', // AWS IPv6, inside unique-local space
      'http://[::ffff:169.254.169.254]:18080',
      'http://[::ffff:100.100.100.200]:18080',
      'http://[::ffff:a9fe:a9fe]:18080',
      'http://[64:ff9b::169.254.169.254]:18080',
      'http://[64:ff9b::100.100.100.200]:18080',
      'http://[64:ff9b:1::a9fe:a9fe]:18080', // local-use NAT64: nothing trustworthy to classify
      'http://[2002:a9fe:a9fe::1]:18080', // 6to4 wearing a different hat
      'http://[2001::1]:18080', // Teredo: a server in plain sight, the client obscured
      'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]:18080',
      'http://0.0.0.0:18080', // Linux connects this to localhost
      'http://0:18080',
      'http://0.1.2.3:18080',
      'http://[::]:18080',
      'http://[::127.0.0.1]:18080', // deprecated IPv4-compatible
      'http://224.0.0.1:18080',
      'http://240.0.0.1:18080',
      'http://255.255.255.255:18080',
      'http://[fe80::1]:18080',
      'http://[febf::1]:18080',
      'http://[ff02::1]:18080',
      'http://[100::1]:18080',
    ]
    for (const url of blocked) {
      await expect(
        validateOpenTerminalBaseUrl(url, { lookup: answers(v4('93.184.216.34')) }),
        `expected blocked: ${url}`,
      ).rejects.toThrow(SsrfBlockedError)
    }
  })

  it('allows everywhere a device actually lives', async () => {
    const literals = [
      'http://127.0.0.1:18080',
      'http://127.5.0.1:18080',
      'http://[::1]:18080',
      'http://10.0.0.5:18080',
      'http://172.16.0.5:18080',
      'http://172.31.255.5:18080',
      'http://192.168.1.50:18080',
      'http://100.64.0.2:18080', // a tailnet
      'http://100.127.255.254:18080',
      'http://[fd7a:115c:a1e0::1]:18080', // the same tailnet, other family
      'http://[fc00::1]:18080',
      'https://93.184.216.34',
      'https://[2606:2800:220:1:248:1893:25c8:1946]',
      'http://[::ffff:127.0.0.1]:18080',
      'http://[64:ff9b::93.184.216.34]:18080',
      // Fake-IP DNS in some VPN and proxy setups hands this range out
      // for ordinary names, and it carries no special local semantics.
      'http://198.18.0.7:18080',
      // Documentation space stays allowed too, and only 2001::/32 is
      // Teredo -- the neighbours aren't caught with it.
      'http://[2001:db8::1]:18080',
      'http://[2001:4860:4860::8888]:18080',
    ]
    for (const url of literals) {
      const validated = await validateOpenTerminalBaseUrl(url, { lookup: nxdomain })
      expect(validated.addresses.length, `expected allowed: ${url}`).toBe(1)
    }

    const named: Array<[string, DnsLookupFn]> = [
      ['http://localhost:18080', answers(v6('::1'), v4('127.0.0.1'))],
      ['http://workstation.tailnet.example:18080', answers(v4('100.101.102.103'), v6('fd7a:115c:a1e0::2'))],
      ['http://nas.lan.example:18080', answers(v4('192.168.1.50'))],
      ['https://device.example.com', answers(v4('93.184.216.34'), v6('2606:2800:220:1:248:1893:25c8:1946'))],
    ]
    for (const [url, lookup] of named) {
      await expect(validateOpenTerminalBaseUrl(url, { lookup }), url).resolves.toBeTruthy()
    }
  })

  it('drops the blocked entries from a name instead of refusing the name', async () => {
    // This test used to assert the opposite, and the assertion was the
    // bug as much as the code was. Pinning means the socket can only
    // reach what the check approved, so a link-local entry nobody was
    // going to dial isn't a reason to refuse a LAN device -- it's dead
    // weight to drop. Metadata gets dropped exactly as firmly: it
    // isn't in the answer the transports dial from, so it isn't a
    // candidate they could pick by accident or under fallback.
    const mixed = await validateOpenTerminalBaseUrl('http://device.example.com:18080', {
      lookup: answers(v4('169.254.169.254'), v4('192.168.1.50'), v6('fd00:ec2::254')),
    })
    expect(mixed.addresses).toEqual([v4('192.168.1.50')])

    // The real shape, at save time and at connect time. Fifteen entries
    // become six, in resolver order, with the repeats gone -- a repeat
    // isn't a second chance, it's the same black hole dialled again out
    // of a budget the alternatives needed.
    for (const failOnDnsError of [false, true]) {
      const local = await validateOpenTerminalBaseUrl('http://dev-host.local:18080', {
        lookup: mdns,
        failOnDnsError,
      })
      expect(local.addresses).toEqual(MDNS_USABLE)
    }

    // Spellings of one address are one address.
    const spellings = await validateOpenTerminalBaseUrl('http://device.example.com:18080', {
      lookup: answers(v6('::ffff:127.0.0.1'), v6('::FFFF:7f00:1'), v4('192.168.1.50'), v4('192.168.1.50')),
    })
    expect(spellings.addresses).toEqual([v6('::ffff:127.0.0.1'), v4('192.168.1.50')])
  })

  it('still refuses a name with nothing usable in it, at save and at connect', async () => {
    const nothingUsable = answers(v6('fe80::1'), v4('169.254.169.254'), v6('fd00:ec2::254'))
    // `failOnDnsError: false` tolerates a missing answer, never an
    // unusable one, so this can't be saved in advance either.
    for (const failOnDnsError of [false, true]) {
      await expect(
        validateOpenTerminalBaseUrl('http://device.example.com:18080', {
          lookup: nothingUsable,
          failOnDnsError,
        }),
      ).rejects.toThrow(/resolves to blocked/)
    }
    await expect(
      validateOpenTerminalBaseUrl('http://device.example.com:18080', {
        lookup: answers(v4('169.254.169.254')),
      }),
    ).rejects.toThrow(/metadata/)
    // And a literal stays a hard refusal however the name beside it
    // would have fared, because someone who typed it meant it.
    await expect(validateOpenTerminalBaseUrl('http://169.254.169.254:18080', { lookup: mdns })).rejects.toThrow(
      /cannot target cloud metadata/,
    )
  })

  it('lets an unresolvable name be saved, and fails it closed at connect time', async () => {
    const saved = await validateOpenTerminalBaseUrl('http://about-to-come-up.example:18080', {
      lookup: nxdomain,
      failOnDnsError: false,
    })
    expect(saved.addresses).toEqual([])
    await expect(
      validateOpenTerminalBaseUrl('http://about-to-come-up.example:18080', { lookup: nxdomain }),
    ).rejects.toMatchObject({ code: 'dns_failure' })
  })
})

/* ------------------------------------------------------------------ */
/* A fake device, plus an "internal" server nothing should ever reach  */
/* ------------------------------------------------------------------ */

interface FakeDevice {
  server: Server
  port: number
  requests: Array<{ method: string; url: string; host?: string; authorization?: string }>
  upgrades: Array<{ url: string; host?: string; headers: IncomingMessage['headers'] }>
  authFrames: Array<Record<string, unknown>>
  mode: {
    redirectRestTo?: string
    redirectWsTo?: string
    screenshotBytes?: number
    listStatus?: number
    listBodyBytes?: number
    writeBodyBytes?: number
    fileContent?: string
  }
}

let device: FakeDevice
let internal: { server: Server; port: number; hits: string[] }

function pattern(bytes: number): Buffer {
  const buf = Buffer.alloc(bytes)
  for (let i = 0; i < bytes; i += 4096) buf[i] = i % 251
  buf[bytes - 1] = 0x5a
  return buf
}

beforeAll(async () => {
  const hits: string[] = []
  const internalServer = createServer((req, res) => {
    hits.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"secret":true}')
  })
  await new Promise<void>((r) => internalServer.listen(0, '127.0.0.1', r))
  internal = { server: internalServer, port: (internalServer.address() as AddressInfo).port, hits }

  const fake: FakeDevice = {
    server: null as unknown as Server,
    port: 0,
    requests: [],
    upgrades: [],
    authFrames: [],
    mode: {},
  }
  const wss = new WebSocketServer({ noServer: true })
  wss.on('connection', (socket: WsSocket, req: IncomingMessage) => {
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        socket.send(Buffer.from(`echo:${data.toString()}`))
        return
      }
      const frame = JSON.parse(data.toString()) as Record<string, unknown>
      if (frame.type === 'auth') {
        fake.authFrames.push({ ...frame, url: req.url })
        if (req.url?.startsWith('/api/terminals/')) socket.send(Buffer.from('shell ready\r\n'))
        else socket.send(JSON.stringify({ type: 'ready' }))
      }
    })
  })

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    fake.requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      host: req.headers.host,
      authorization: req.headers.authorization,
    })
    req.resume()
    const url = new URL(req.url ?? '/', 'http://device')
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/files/list') {
      if (fake.mode.redirectRestTo) {
        res.writeHead(302, { location: fake.mode.redirectRestTo })
        res.end()
      } else if (fake.mode.listBodyBytes) {
        res.writeHead(fake.mode.listStatus ?? 200, { 'content-type': 'application/json' })
        res.end(pattern(fake.mode.listBodyBytes))
      } else {
        json(200, { dir: '.', entries: [{ name: 'notes.txt', type: 'file', size: 3 }] })
      }
    } else if (url.pathname === '/files/read') {
      json(200, { path: 'notes.txt', content: fake.mode.fileContent ?? 'hi\n' })
    } else if (url.pathname === '/files/write') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(pattern(fake.mode.writeBodyBytes ?? 2))
    } else if (url.pathname === '/desktop/screenshot') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(pattern(fake.mode.screenshotBytes ?? 128))
    } else if (url.pathname === '/api/terminals' && req.method === 'POST') {
      json(200, { id: 'term-1' })
    } else if (req.method === 'DELETE') {
      json(200, { ok: true })
    } else {
      json(404, { detail: 'nope' })
    }
  })
  server.on('upgrade', (req, socket, head) => {
    fake.upgrades.push({ url: req.url ?? '', host: req.headers.host, headers: req.headers })
    if (fake.mode.redirectWsTo) {
      socket.write(`HTTP/1.1 302 Found\r\nLocation: ${fake.mode.redirectWsTo}\r\nConnection: close\r\n\r\n`)
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  fake.server = server
  fake.port = (server.address() as AddressInfo).port
  device = fake
})

afterAll(async () => {
  device.server.closeAllConnections?.()
  internal.server.closeAllConnections?.()
  await Promise.all([
    new Promise<void>((r) => device.server.close(() => r())),
    new Promise<void>((r) => internal.server.close(() => r())),
  ])
})

beforeEach(() => {
  device.requests = []
  device.upgrades = []
  device.authFrames = []
  device.mode = {}
  internal.hits = []
})

const configFor = (baseUrl: string, dnsLookup?: DnsLookupFn): OpenTerminalConfig => ({
  baseUrl,
  token: 'device-secret-token',
  dnsLookup,
})
const loopback = () => configFor(`http://127.0.0.1:${device.port}`)

describe('device REST over the pinned fetch', () => {
  it('still talks to a loopback device', async () => {
    const listing = await listOpenTerminalFiles(loopback(), '.')
    expect(listing.entries.map((e) => e.name)).toEqual(['notes.txt'])
    expect(device.requests[0]?.authorization).toBe('Bearer device-secret-token')
  })

  it('resolves a name once and pins to that answer, so rebinding has no window', async () => {
    let calls = 0
    const lookup: DnsLookupFn = async () => {
      calls += 1
      // A second answer would be the metadata endpoint. Nothing may ask.
      return calls === 1 ? [v4('127.0.0.1')] : [v4('169.254.169.254')]
    }
    const listing = await listOpenTerminalFiles(
      configFor(`http://workstation.tailnet.example:${device.port}`, lookup),
      '.',
    )
    expect(listing.entries).toHaveLength(1)
    expect(calls).toBe(1)
    // The name the user entered still does its job as Host.
    expect(device.requests[0]?.host).toBe(`workstation.tailnet.example:${device.port}`)
  })

  it('falls back across validated addresses when localhost answers ::1 first', async () => {
    const listing = await listOpenTerminalFiles(
      configFor(`http://localhost:${device.port}`, answers(v6('::1'), v4('127.0.0.1'))),
      '.',
    )
    expect(listing.entries).toHaveLength(1)
  })

  it('talks to a .local device whose answer is mostly link-local and repeats', async () => {
    // The regression itself, over a real socket: this used to fail
    // every connect, and the same check meant the device couldn't be
    // saved or have its token edited either. ::1 refuses quickly
    // because the fake device listens on IPv4 alone, and 127.0.0.1 is
    // next once the unusable entries are gone.
    const listing = await listOpenTerminalFiles(configFor(`http://dev-host.local:${device.port}`, mdns), '.')
    expect(listing.entries.map((e) => e.name)).toEqual(['notes.txt'])
    expect(device.requests[0]?.host).toBe(`dev-host.local:${device.port}`)
    expect(device.requests[0]?.authorization).toBe('Bearer device-secret-token')
  })

  it('refuses at connect time a name whose every address is blocked', async () => {
    await expect(
      listOpenTerminalFiles(
        configFor(
          `http://device.example.com:${device.port}`,
          answers(v6('fe80::1'), v4('169.254.169.254'), v6('fd00:ec2::254')),
        ),
        '.',
      ),
    ).rejects.toThrow(/resolves to blocked/)
    expect(device.requests).toHaveLength(0)
  })

  it('refuses a stored metadata address and a name that resolves to one', async () => {
    await expect(listOpenTerminalFiles(configFor('http://169.254.169.254:18080'), '.')).rejects.toThrow(
      /device baseUrl cannot target cloud metadata/,
    )
    await expect(
      listOpenTerminalFiles(
        configFor(`http://device.example.com:${device.port}`, answers(v4('169.254.169.254'))),
        '.',
      ),
    ).rejects.toThrow(/resolves to blocked/)
    expect(device.requests).toHaveLength(0)
  })

  it('says unreachable, not blocked, when the name simply does not resolve', async () => {
    await expect(
      listOpenTerminalFiles(configFor('http://gone.example:18080', nxdomain), '.'),
    ).rejects.toThrow(/unreachable: its hostname could not be resolved/)
  })

  it('never follows a redirect inward, and the token never travels', async () => {
    device.mode.redirectRestTo = `http://127.0.0.1:${internal.port}/latest/meta-data/`
    await expect(listOpenTerminalFiles(loopback(), '.')).rejects.toThrow(
      /redirect \(HTTP 302\), which the hub does not follow/,
    )
    expect(internal.hits).toEqual([])
  })

  it('delivers a screenshot past the old 2 MiB ceiling whole, and refuses a huge one as too_large', async () => {
    device.mode.screenshotBytes = 3 * 1024 * 1024 + 123
    const image = await captureOpenTerminalDesktopScreenshot(loopback())
    expect(image.length).toBe(3 * 1024 * 1024 + 123)
    expect(image[image.length - 1]).toBe(0x5a)

    device.mode.screenshotBytes = 20 * 1024 * 1024 + 1
    const err = await captureOpenTerminalDesktopScreenshot(loopback()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(OpenTerminalRequestError)
    expect((err as OpenTerminalRequestError).kind).toBe('too_large')
  })

  it('keeps each call to the cap its reader accepts', async () => {
    // JSON escaping inflates control characters sixfold, so a within-cap
    // file legitimately arrives several times larger on the wire.
    device.mode.fileContent = '\u0001'.repeat(500_000)
    const file = await readOpenTerminalFile(loopback(), 'notes.txt')
    expect(file.content.length).toBe(500_000)

    // Ordinary JSON stays at 2 MiB, and oversize isn't "unreachable".
    device.mode.listBodyBytes = 2 * 1024 * 1024 + 1
    const err = await listOpenTerminalFiles(loopback(), '.').catch((e: unknown) => e)
    expect((err as OpenTerminalRequestError).kind).toBe('too_large')
  })

  it('keeps the status when an error page is enormous, and lets a write discard its patch', async () => {
    device.mode.listStatus = 401
    device.mode.listBodyBytes = 3 * 1024 * 1024
    const err = await listOpenTerminalFiles(loopback(), '.').catch((e: unknown) => e)
    expect((err as OpenTerminalRequestError).upstreamStatus).toBe(401)
    expect((err as Error).message).toMatch(/rejected the device token/)

    // A file write answers with a patch of what was there before; the
    // hub throws it away unread, so its size can't fail the write.
    device.mode = { writeBodyBytes: 3 * 1024 * 1024 }
    await expect(writeOpenTerminalFile(loopback(), 'a.txt', 'x')).resolves.toEqual({ path: 'a.txt' })
  })
})

describe('the three device WebSockets', () => {
  it('pins the desktop stream to one DNS answer, keeping Host and the auth frame', async () => {
    let calls = 0
    const lookup: DnsLookupFn = async () => {
      calls += 1
      return calls === 1 ? [v4('127.0.0.1')] : [v4('169.254.169.254')]
    }
    const socket = await connectOpenTerminalDesktopStream(
      configFor(`http://workstation.tailnet.example:${device.port}`, lookup),
    )
    await new Promise((r) => setTimeout(r, 50))
    expect(calls).toBe(1)
    expect(device.upgrades[0]?.url).toBe('/desktop/stream')
    expect(device.upgrades[0]?.host).toBe(`workstation.tailnet.example:${device.port}`)
    expect(device.authFrames[0]).toMatchObject({ type: 'auth', token: 'device-secret-token' })
    socket.terminate()
  })

  it('carries the agent session scope headers and replay cursor', async () => {
    const socket = await connectOpenTerminalAgentSession(
      configFor(`http://localhost:${device.port}`, answers(v6('::1'), v4('127.0.0.1'))),
      'sess-1',
      { owner: 'org-1', chat: 'chat-1', cursor: 42 },
    )
    await new Promise((r) => setTimeout(r, 50))
    expect(device.upgrades[0]?.url).toBe('/agents/sessions/sess-1/connect')
    expect(device.upgrades[0]?.headers['x-user-id']).toBe('org-1')
    expect(device.upgrades[0]?.headers['x-session-id']).toBe('chat-1')
    expect(device.authFrames[0]).toMatchObject({ type: 'auth', cursor: 42 })
    socket.terminate()
  })

  it('opens a terminal whose IPv4-only device answers ::1 first, and moves output both ways', async () => {
    const handle = await openOpenTerminalTerminal({
      config: configFor(`http://localhost:${device.port}`, answers(v6('::1'), v4('127.0.0.1'))),
    })
    const output: string[] = []
    handle.onData((data) => output.push(data))
    handle.write('ls\n')
    await new Promise((r) => setTimeout(r, 100))
    expect(device.upgrades[0]?.url).toBe('/api/terminals/term-1')
    expect(device.upgrades[0]?.headers.authorization).toBe('Bearer device-secret-token')
    expect(output.join('')).toContain('echo:ls')
    handle.kill()
  })

  it('opens a socket to the same .local device, and refuses an all-blocked name', async () => {
    const socket = await connectOpenTerminalDesktopStream(
      configFor(`http://dev-host.local:${device.port}`, mdns),
    )
    await new Promise((r) => setTimeout(r, 50))
    expect(device.upgrades[0]?.url).toBe('/desktop/stream')
    expect(device.upgrades[0]?.host).toBe(`dev-host.local:${device.port}`)
    expect(device.authFrames[0]).toMatchObject({ type: 'auth', token: 'device-secret-token' })
    socket.terminate()

    await expect(
      connectOpenTerminalDesktopStream(
        configFor(
          `http://device.example.com:${device.port}`,
          answers(v6('fe80::1'), v4('169.254.169.254')),
        ),
      ),
    ).rejects.toThrow(/resolves to blocked/)
    expect(device.upgrades).toHaveLength(1)
  })

  it('gives up on a black-holed first address instead of spending the whole budget', async () => {
    const started = Date.now()
    const socket = await connectOpenTerminalDesktopStream(
      configFor(`http://device.example.com:${device.port}`, answers(v4('10.255.255.1'), v4('127.0.0.1'))),
      { timeoutMs: 2_000 },
    )
    expect(Date.now() - started).toBeLessThan(2_000)
    socket.terminate()
  })

  it('refuses a name that rebinds to metadata between the terminal create and its socket', async () => {
    let calls = 0
    const lookup: DnsLookupFn = async () => {
      calls += 1
      return calls === 1 ? [v4('127.0.0.1')] : [v4('169.254.169.254')]
    }
    await expect(
      openOpenTerminalTerminal({ config: configFor(`http://device.example.com:${device.port}`, lookup) }),
    ).rejects.toThrow(/resolves to blocked/)
    expect(device.upgrades).toHaveLength(0)
  })

  it('refuses metadata outright and never follows a handshake redirect inward', async () => {
    await expect(connectOpenTerminalDesktopStream(configFor('http://169.254.169.254:18080'))).rejects.toThrow(
      /cannot target cloud metadata/,
    )
    device.mode.redirectWsTo = `http://127.0.0.1:${internal.port}/latest/meta-data/`
    await expect(connectOpenTerminalDesktopStream(loopback())).rejects.toThrow(
      /redirect \(HTTP 302\), which the hub does not follow/,
    )
    expect(internal.hits).toEqual([])
  })

  it('sends the entered name as TLS SNI while dialling the pinned address', async (ctx: TestContext) => {
    try {
      execFileSync('openssl', ['version'], { stdio: 'ignore' })
    } catch {
      ctx.skip()
      return
    }
    const dir = mkdtempSync(join(tmpdir(), 'overseeker-device-sni-'))
    const sni: string[] = []
    let server: Server | undefined
    try {
      execFileSync(
        'openssl',
        [
          'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
          '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
          '-days', '2', '-subj', '/CN=device.example.test',
        ],
        { stdio: 'ignore' },
      )
      const key = readFileSync(join(dir, 'key.pem'))
      const cert = readFileSync(join(dir, 'cert.pem'))
      server = createHttpsServer(
        {
          key,
          cert,
          SNICallback: (servername, cb) => {
            sni.push(servername)
            cb(null, createSecureContext({ key, cert }))
          },
        },
        (_req, res) => res.end('{}'),
      )
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
      const port = (server.address() as AddressInfo).port
      const config = configFor(`https://device.example.test:${port}`, answers(v4('127.0.0.1')))
      // The certificate is self-signed, so both transports must refuse
      // it -- pinning never relaxes verification -- but the server has
      // already seen which name each one asked for.
      await expect(connectOpenTerminalDesktopStream(config)).rejects.toThrow(/unreachable/)
      await expect(listOpenTerminalFiles(config, '.')).rejects.toThrow(/unreachable/)
      expect(sni).toEqual(['device.example.test', 'device.example.test'])
    } finally {
      server?.closeAllConnections?.()
      await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/* ------------------------------------------------------------------ */
/* The connect budget, and when another address may be tried          */
/* ------------------------------------------------------------------ */

describe('the connect budget', () => {
  /**
   * Whether this machine black-holes 10.255.255.1 rather than answering
   * with an unreachable. A network that refuses quickly can't show how
   * long an attempt was allowed, so the timing tests skip there instead
   * of failing for a reason that has nothing to do with the budget.
   */
  async function blackHoled(ctx: TestContext): Promise<boolean> {
    const pending = await new Promise<boolean>((resolve) => {
      const sock = netConnect({ host: '10.255.255.1', port: 18080, family: 4 })
      const timer = setTimeout(() => {
        sock.destroy()
        resolve(true)
      }, 400)
      sock.once('error', () => {
        clearTimeout(timer)
        resolve(false)
      })
      sock.once('connect', () => {
        clearTimeout(timer)
        sock.destroy()
        resolve(false)
      })
    })
    if (!pending) ctx.skip()
    return pending
  }

  it('gives the last address everything left, and earlier ones a real share', () => {
    // The call that was broken: ten seconds, a tailnet name answering
    // in both families. REST used to allow 1.5s each and then report
    // the device unreachable with seven seconds unspent, which isn't
    // long enough for a cold relayed handshake on either address.
    expect(outboundConnectAttemptMs(10_000, 2)).toBe(5_000)
    expect(outboundConnectAttemptMs(10_000, 1)).toBeNull()
    // A terminal socket's fifteen seconds, and a desktop call's sixty,
    // where the ceiling stops a black hole from taking thirty.
    expect(outboundConnectAttemptMs(15_000, 2)).toBe(7_500)
    expect(outboundConnectAttemptMs(60_000, 2)).toBe(8_000)
    // The fifteen-entry `.local` answer is six addresses by the time
    // it gets here, and its loopback entries refuse instantly, so the
    // LAN addresses behind them inherit most of the call rather than
    // the 666ms the raw answer left each.
    expect(outboundConnectAttemptMs(10_000, MDNS_USABLE.length)).toBe(1_666)
    expect(outboundConnectAttemptMs(10_000, MDNS_ANSWER.length)).toBe(666)
    // Shares come from what's left when the attempt starts, so time an
    // earlier refusal didn't use is still in the pool.
    expect(outboundConnectAttemptMs(9_990, 2)).toBe(4_995)
    expect(outboundConnectAttemptMs(5_000, 2)).toBe(2_500)
  })

  it('counts a connect-phase timeout or reset as a connection that never happened', () => {
    for (const code of ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'EAFNOSUPPORT']) {
      expect(isOutboundConnectFailure(Object.assign(new Error(code), { code })), code).toBe(true)
    }
    // A certificate the hub won't accept is an answer from a peer, and
    // trying the next address would be shopping for a friendlier one.
    for (const code of ['DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
      expect(isOutboundConnectFailure(Object.assign(new Error(code), { code })), code).toBe(false)
    }
    expect(isOutboundConnectFailure(new Error('request timed out after 10000ms'))).toBe(false)
  })

  it('spends the whole call on two black holes instead of 1.5s each', async (ctx: TestContext) => {
    if (!(await blackHoled(ctx))) return
    // Neither address answers, so the elapsed time is the budget made
    // visible. Under the old timers this finished in three seconds --
    // the final address was cut off at 1.5s like the first -- while now
    // the first gets half and the last gets the rest of the call.
    const started = Date.now()
    await expect(
      ssrfSafeFetch('http://device.example.com:18080/files/list', {
        policy: 'device',
        label: 'device baseUrl',
        lookup: answers(v4('10.255.255.1'), v4('10.255.255.2')),
        timeoutMs: 3_600,
      }),
    ).rejects.toThrow(/timed out after 3600ms/)
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(3_400)
    // And one deadline still bounds the call: it doesn't restart per
    // attempt and let a slow call overrun what the caller asked for.
    expect(elapsed).toBeLessThan(5_000)
  })

  it('returns an instant refusal\'s share to the pool, then reaches the device', async (ctx: TestContext) => {
    if (!(await blackHoled(ctx))) return
    // ::1 refuses at once, so the black hole behind it should inherit
    // half of nearly the whole call rather than the third it would
    // have been assigned before anyone dialled -- and that half is
    // itself well past the old 1.5s ceiling. The device still answers
    // afterwards, inside the one deadline.
    const started = Date.now()
    const response = await ssrfSafeFetch(`http://device.example.com:${device.port}/files/list`, {
      policy: 'device',
      label: 'device baseUrl',
      lookup: answers(v6('::1'), v4('10.255.255.1'), v4('127.0.0.1')),
      timeoutMs: 4_000,
    })
    expect(response.status).toBe(200)
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(1_800)
    expect(elapsed).toBeLessThan(4_000)
    expect(device.requests).toHaveLength(1)
  })

  /** A server on ::1, or a skip where IPv6 loopback isn't available. */
  async function v6ServerOrSkip(ctx: TestContext, makeV6: () => Server | ReturnType<typeof createTcpServer>) {
    const v6Server = makeV6()
    try {
      await new Promise<void>((resolve, reject) => {
        v6Server.once('error', reject)
        v6Server.listen(0, '::1', resolve)
      })
    } catch {
      ctx.skip()
      return null
    }
    return v6Server
  }

  it('never redelivers a POST that a peer read before resetting', async (ctx: TestContext) => {
    // The safety half of letting ECONNRESET count as a connect failure.
    // This peer accepts, reads the whole request and resets, which is
    // indistinguishable by code from a firewall rejecting the SYN. The
    // socket having connected is what tells them apart, so the working
    // address behind it must stay untouched.
    const read: string[] = []
    const resetting = await v6ServerOrSkip(ctx, () =>
      createTcpServer((sock) => {
        sock.on('data', (chunk) => {
          read.push(chunk.toString())
          // Headers and body may arrive apart; reset only once the
          // peer demonstrably has the whole POST.
          if (read.join('').includes('once')) sock.resetAndDestroy()
        })
      }),
    )
    if (!resetting) return
    const port = (resetting.address() as AddressInfo).port
    let delivered = 0
    const working = createServer((req, res) => {
      delivered += 1
      req.resume()
      res.end('{}')
    })
    await new Promise<void>((r) => working.listen(port, '127.0.0.1', r))
    try {
      await expect(
        ssrfSafeFetch(`http://device.example.com:${port}/files/write`, {
          method: 'POST',
          body: JSON.stringify({ path: 'a.txt', content: 'once' }),
          policy: 'device',
          lookup: answers(v6('::1'), v4('127.0.0.1')),
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow()
      expect(read.join('')).toContain('once')
      expect(delivered).toBe(0)
    } finally {
      resetting.close()
      working.closeAllConnections?.()
      await new Promise<void>((r) => working.close(() => r()))
    }
  })

  it('dials the address this call validated, not one pooled from the last', async (ctx: TestContext) => {
    // Node's global agent pools keep-alive sockets by hostname and
    // port, knowing nothing about the lookup behind them. Without a
    // fresh socket per attempt the second call here rides the first
    // call's socket to the IPv4 server, whatever its own DNS answer
    // said -- pinning in name only, and across policies as easily as
    // across addresses.
    const v6Server = await v6ServerOrSkip(ctx, () => createServer((_req, res) => res.end('v6')))
    if (!v6Server) return
    const port = (v6Server.address() as AddressInfo).port
    const v4Server = createServer((_req, res) => res.end('v4'))
    await new Promise<void>((r) => v4Server.listen(port, '127.0.0.1', r))
    try {
      const call = async (lookup: DnsLookupFn) =>
        (await ssrfSafeFetch(`http://pooled.example.com:${port}/`, { policy: 'device', lookup })).text()
      expect(await call(answers(v4('127.0.0.1')))).toBe('v4')
      expect(await call(answers(v6('::1')))).toBe('v6')
      expect(await call(answers(v4('127.0.0.1')))).toBe('v4')
    } finally {
      ;(v6Server as Server).closeAllConnections?.()
      v4Server.closeAllConnections?.()
      await Promise.all([
        new Promise<void>((r) => v6Server.close(() => r())),
        new Promise<void>((r) => v4Server.close(() => r())),
      ])
    }
  })
})

/* ------------------------------------------------------------------ */
/* The three write paths                                               */
/* ------------------------------------------------------------------ */

describe('device write paths', () => {
  let savedKey: string | undefined
  let savedRegistration: string | undefined

  beforeEach(() => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    savedRegistration = process.env[ALLOW_REGISTRATION_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = '42'.repeat(32)
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    resetRateLimits()
  })
  afterEach(() => {
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
    if (savedRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = savedRegistration
  })

  async function setup(): Promise<{ app: FastifyInstance; db: Db; cookieHeader: string }> {
    const db = await createTestDb()
    const app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerDeviceRoutes(app, db)
    await app.ready()
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'owner@example.com', password: 'password1234', name: 'Owner' },
    })
    expect(res.statusCode).toBe(200)
    const raw = res.headers['set-cookie']
    const first = Array.isArray(raw) ? raw[0] : raw
    return { app, db, cookieHeader: typeof first === 'string' ? (first.split(';')[0] ?? '') : '' }
  }

  const create = (app: FastifyInstance, cookieHeader: string, baseUrl: string) =>
    app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: cookieHeader },
      payload: { name: 'Box', kind: 'open-terminal', baseUrl, token: 'ot-token' },
    })

  it('refuses blocked addresses on create, and keeps registration open for a machine that is not up yet', async () => {
    const { app, cookieHeader } = await setup()
    for (const baseUrl of [
      'http://169.254.169.254:18080',
      'http://metadata.google.internal:18080',
      'http://100.100.100.200:18080',
      'http://[fd00:ec2::254]:18080',
      'http://0.0.0.0:18080',
    ]) {
      const res = await create(app, cookieHeader, baseUrl)
      expect(res.statusCode, baseUrl).toBe(400)
      expect(res.body).not.toContain('ot-token')
    }
    for (const baseUrl of [
      'http://127.0.0.1:18080',
      'http://localhost:18080',
      'http://192.168.1.50:18080',
      'http://100.64.0.2:18080',
      'http://about-to-come-up.invalid:18080',
    ]) {
      expect((await create(app, cookieHeader, baseUrl)).statusCode, baseUrl).toBe(200)
    }
    await app.close()
  })

  it('checks the resulting URL on PATCH, without trapping a legacy row', async () => {
    const { app, db, cookieHeader } = await setup()
    const created = await create(app, cookieHeader, 'http://100.64.0.2:18080')
    const id = (created.json() as { id: string }).id
    const patch = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/api/devices/${id}`, headers: { cookie: cookieHeader }, payload })

    expect((await patch({ baseUrl: 'http://169.254.169.254:18080' })).statusCode).toBe(400)
    expect((await patch({ baseUrl: 'http://192.168.1.60:18080' })).statusCode).toBe(200)

    // A row written before this check existed: a rename still works, so
    // nobody is trapped with it, but a token-only edit won't re-arm it.
    await db.run('UPDATE devices SET config_json = $1 WHERE id = $2', [
      JSON.stringify({ baseUrl: 'http://169.254.169.254:18080', token: 'legacy' }),
      id,
    ])
    expect((await patch({ name: 'Renamed' })).statusCode).toBe(200)
    expect((await patch({ token: 'fresh-token' })).statusCode).toBe(400)
    expect((await patch({ baseUrl: 'http://127.0.0.1:18080', token: 'fresh-token' })).statusCode).toBe(200)
    await app.close()
  })

  it('refuses a blocked pairing claim without burning the code or answering strangers', async () => {
    const { app, cookieHeader } = await setup()
    // An unknown code gets the generic answer whatever the URL says.
    const unknown = await app.inject({
      method: 'POST',
      url: PAIRING_CLAIM_PATH,
      payload: { code: 'ZZZZ-ZZZZ-ZZZZ', name: 'X', baseUrl: 'http://169.254.169.254:18080', token: 't' },
    })
    expect(unknown.statusCode).toBe(400)
    expect(unknown.body).toContain('invalid or expired pairing code')
    expect(unknown.body).not.toContain('metadata')

    const minted = await app.inject({
      method: 'POST',
      url: '/api/devices/pairing-codes',
      headers: { cookie: cookieHeader },
      payload: {},
    })
    const { code } = minted.json() as { code: string }
    const claim = (baseUrl: string) =>
      app.inject({
        method: 'POST',
        url: PAIRING_CLAIM_PATH,
        payload: { code, name: 'Studio PC', baseUrl, token: 'ot-secret' },
      })

    const blocked = await claim('http://169.254.169.254:18080')
    expect(blocked.statusCode).toBe(400)
    expect(blocked.body).toContain('metadata')
    // The code survived the refusal, so the installer can retry it with
    // the machine's real tailnet address.
    expect((await claim('http://100.64.0.2:18080')).statusCode).toBe(200)
    await app.close()
  })
})

describe('early cancellation follows the shape that arrived', () => {
  // The pinned fetch buffers, so its cap is the cancellation point a
  // streaming reader used to be. A cap chosen before the headers can't
  // know the shape, and the first version of this fix proved it: a file
  // read asked for the 8 MiB JSON budget, so an endless text stream got
  // drained to 8 MiB instead of cut at 1 MiB. These stream forever and
  // report how much the device managed to write.
  async function endless(contentType: string, status = 200) {
    const state = { written: 0 }
    const server = createServer((req, res) => {
      req.resume()
      res.writeHead(status, { 'content-type': contentType })
      const chunk = Buffer.alloc(64 * 1024, 'a')
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer)
          return
        }
        state.written += chunk.length
        res.write(chunk)
      }, 5)
      res.on('close', () => clearInterval(timer))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    return {
      state,
      config: configFor(`http://127.0.0.1:${port}`),
      close: async () => {
        server.closeAllConnections?.()
        await new Promise<void>((r) => server.close(() => r()))
      },
    }
  }

  it('cuts an endless text file at the text cap, not the JSON one', async () => {
    const { state, config, close } = await endless('text/plain')
    try {
      await expect(readOpenTerminalFile(config, '/big.txt')).rejects.toMatchObject({ kind: 'too_large' })
      expect(state.written).toBeLessThan(MAX_FILE_CONTENT_BYTES + 512 * 1024)
    } finally {
      await close()
    }
  })

  it('refuses binary files and non-images at the headers, in the reader\'s own words', async () => {
    const binary = await endless('image/png')
    try {
      // Not too_large: the body was never wanted, so the reader still
      // gets to say what's actually wrong with it.
      await expect(readOpenTerminalFile(binary.config, '/bin')).rejects.toMatchObject({
        kind: 'bad_request',
      })
      expect(binary.state.written).toBeLessThan(512 * 1024)
    } finally {
      await binary.close()
    }

    const notImage = await endless('text/html')
    try {
      await expect(captureOpenTerminalDesktopScreenshot(notImage.config)).rejects.toThrow(
        /did not return an image/,
      )
      expect(notImage.state.written).toBeLessThan(512 * 1024)
    } finally {
      await notImage.close()
    }
  })

  it('gives an error page the error reader\'s budget, whatever the success was allowed', async () => {
    // A 401 answering a screenshot request shouldn't get to stream the
    // 20 MiB a real screenshot may use -- and it still reads as a
    // rejected token, because the status survives the refusal.
    const { state, config, close } = await endless('text/html', 401)
    try {
      const err = await captureOpenTerminalDesktopScreenshot(config).catch((e: unknown) => e)
      expect((err as OpenTerminalRequestError).upstreamStatus).toBe(401)
      expect((err as Error).message).toMatch(/rejected the device token/)
      expect(state.written).toBeLessThan(512 * 1024)
    } finally {
      await close()
    }
  })
})
