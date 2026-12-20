/**
 * Concurrent device-config deliveries (C6).
 *
 * Every delivery surface (provider credentials, MCP servers, local
 * providers) updates a device's opencode.json by read → merge →
 * write over separate Open Terminal calls. Two deliveries to the
 * same device that overlap merge from the same snapshot, and the
 * second write silently drops the first delivery's entry — while
 * both report "merged". These tests drive the real delivery
 * functions against a fake Open Terminal whose reads are held at a
 * barrier, forcing exactly that overlap; the per-device delivery
 * lock must serialize the deliveries so nothing is lost.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { deliverProviderCredentialToDevice } from '../src/device/credentials.js'
import { deliverMcpServerToDevice } from '../src/device/mcp.js'
import type { OpenTerminalConfig } from '../src/device/open-terminal.js'

interface FakeOpenTerminal {
  config: OpenTerminalConfig
  /** The device's current opencode.json text (null = no file yet). */
  stored: () => string | null
  close: () => Promise<void>
}

/**
 * A minimal Open Terminal stand-in holding one config file.
 *
 * `/files/read` answers are held at a barrier: a read completes only
 * once two reads are in flight (the overlap the race needs) or a
 * short timeout passes (so correctly serialized deliveries, whose
 * reads never overlap, still complete — just a little slower).
 */
async function startFakeOpenTerminal(initial: string | null): Promise<FakeOpenTerminal> {
  let stored = initial
  let inFlightReads = 0
  const waiters: Array<() => void> = []

  function releaseReads(): void {
    const pending = waiters.splice(0)
    for (const resolve of pending) resolve()
  }

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && url.pathname === '/files/list') {
      sendJson(200, { dir: '/home/fake', writable: true, entries: [] })
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/read') {
      inFlightReads += 1
      let settled = false
      const timer = setTimeout(() => finish(), 300)
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        inFlightReads -= 1
        if (stored === null) {
          sendJson(404, { detail: 'not found' })
        } else {
          sendJson(200, { path: url.searchParams.get('path') ?? '', content: stored })
        }
      }
      waiters.push(finish)
      if (inFlightReads >= 2) releaseReads()
      return
    }
    if (req.method === 'POST' && url.pathname === '/files/write') {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => {
        const parsed = JSON.parse(body) as { content: string }
        stored = parsed.content
        sendJson(200, { ok: true })
      })
      return
    }
    sendJson(404, { detail: 'unknown route' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  return {
    config: { baseUrl: `http://127.0.0.1:${address.port}`, token: 'fake-token' },
    stored: () => stored,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

const fakes: FakeOpenTerminal[] = []
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()))
})

function storedConfig(fake: FakeOpenTerminal): {
  provider?: Record<string, { apiKey?: string; options?: { apiKey?: string } }>
  mcp?: Record<string, unknown>
} {
  const text = fake.stored()
  expect(text).not.toBeNull()
  return JSON.parse(text!) as {
    provider?: Record<string, { apiKey?: string; options?: { apiKey?: string } }>
    mcp?: Record<string, unknown>
  }
}

describe('concurrent deliveries to one device (C6)', () => {
  it('two concurrent credential deliveries both land in opencode.json', async () => {
    const fake = await startFakeOpenTerminal(
      JSON.stringify({ provider: { preexisting: { options: { apiKey: 'sk-pre' } } } }),
    )
    fakes.push(fake)

    const [openai, anthropic] = await Promise.all([
      deliverProviderCredentialToDevice(fake.config, 'openai', 'sk-openai-key', null),
      deliverProviderCredentialToDevice(fake.config, 'anthropic', 'sk-anthropic-key', null),
    ])
    expect(openai.status).toBe('merged')
    expect(anthropic.status).toBe('merged')

    const config = storedConfig(fake)
    expect(config.provider?.preexisting?.options?.apiKey).toBe('sk-pre')
    expect(config.provider?.openai?.apiKey).toBe('sk-openai-key')
    expect(config.provider?.anthropic?.apiKey).toBe('sk-anthropic-key')
  })

  it('a credential delivery and an MCP delivery racing each other both land', async () => {
    const fake = await startFakeOpenTerminal(JSON.stringify({}))
    fakes.push(fake)

    const [credential, mcp] = await Promise.all([
      deliverProviderCredentialToDevice(fake.config, 'openai', 'sk-openai-key', null),
      deliverMcpServerToDevice(
        fake.config,
        'example-server',
        { type: 'local', command: ['npx', '-y', 'example-mcp'] },
        null,
      ),
    ])
    expect(credential.status).toBe('merged')
    expect(mcp.status).toBe('merged')

    const config = storedConfig(fake)
    expect(config.provider?.openai?.apiKey).toBe('sk-openai-key')
    expect(config.mcp).toHaveProperty('servers.example-server')
  })
})
