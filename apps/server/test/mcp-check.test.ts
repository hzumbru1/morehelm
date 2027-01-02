/** "Check" on an MCP server: it really connects, from the computer that would run it. */
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkMcpServer } from '../src/mcp-check.js'
import type { McpServerDefinition } from '../src/mcp.js'

const stdioServer = `
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  const result = m.method === 'initialize' ? {} : { tools: [{ name: 'echo', description: 'Says it back' }] }
  console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }))
})`

const local = (command: string[], environment: Record<string, string> = {}): McpServerDefinition => ({
  name: 'demo', type: 'local', command, url: null, environment, headers: {}, enabled: true,
})
const remote = (url: string, headers: Record<string, string> = {}): McpServerDefinition => ({
  name: 'demo', type: 'remote', command: null, url, environment: {}, headers, enabled: true,
})
const hub = { hub: true as const, allowPrivate: true }

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
}

describe('checking a command server on the hub', () => {
  it('lists the tools the command offers', async () => {
    const result = await checkMcpServer(local([process.execPath, '-e', stdioServer]), hub)
    expect(result).toEqual({ ok: true, tools: [{ name: 'echo', description: 'Says it back' }] })
  })

  it('says why the command failed, with stored secrets blanked out', async () => {
    const script = `console.error('bad token ' + process.env.TOKEN); process.exit(1)`
    const result = await checkMcpServer(local([process.execPath, '-e', script], { TOKEN: 'sekret-value' }), hub)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('bad token •••')
    expect(result.error).not.toContain('sekret-value')
  })

  it('blanks a secret that the error message cuts in half', async () => {
    const script = `console.error(process.env.TOKEN + 'x'.repeat(394)); process.exit(1)`
    const result = await checkMcpServer(local([process.execPath, '-e', script], { TOKEN: 'sekret-value' }), hub)
    expect(result.error).not.toContain('value')
  })

  it('reads a reply when a log line arrives in the middle of it', async () => {
    const script = `
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  const out = JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [] } })
  process.stdout.write(out.slice(0, 10))
  setTimeout(() => process.stderr.write('still working\\n'), 30)
  setTimeout(() => process.stdout.write(out.slice(10) + '\\n'), 60)
})`
    const result = await checkMcpServer(local([process.execPath, '-e', script]), hub, 3000)
    expect(result).toEqual({ ok: true, tools: [] })
  })

  it('says when the command does not exist', async () => {
    const result = await checkMcpServer(local(['no-such-mcp-binary']), hub)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('no-such-mcp-binary')
  })

  it('gives up on a silent command', async () => {
    const result = await checkMcpServer(local([process.execPath, '-e', 'setInterval(() => {}, 1000)']), hub, 300)
    expect(result.error).toContain('No answer in time')
  })
})

describe('checking a web server from the hub', () => {
  let server: Server
  let url: string
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        if (req.headers.authorization !== 'Bearer right') return void res.writeHead(401).end()
        const m = JSON.parse(body) as { id?: number; method: string }
        if (m.id === undefined) return void res.writeHead(202).end()
        if (m.method !== 'initialize' && req.headers['mcp-session-id'] !== 's1') return void res.writeHead(400).end()
        const result = m.method === 'initialize' ? {} : { tools: [{ name: 'search' }] }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' })
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`)
      })
    })
    url = await listen(server)
  })
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

  it('keeps the session and lists the tools', async () => {
    const result = await checkMcpServer(remote(url, { authorization: 'Bearer right' }), hub)
    expect(result).toEqual({ ok: true, tools: [{ name: 'search' }] })
  })

  it('explains a refused sign-in', async () => {
    const result = await checkMcpServer(remote(url), hub)
    expect(result.error).toContain('refused the sign-in')
  })
})

describe('checking from a connected computer', () => {
  let server: Server
  let device: { baseUrl: string; token: string }
  const calls: string[] = []
  const commands: Array<{ command: string; env: Record<string, string> }> = []
  beforeAll(async () => {
    let output: string[] = []
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        const at = new URL(req.url ?? '/', 'http://x')
        calls.push(`${req.method} ${at.pathname}`)
        const send = (data: string[], status: string) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'p1', status, output: data.map((d) => ({ type: 'output', data: d })), next_offset: 0 }))
        }
        if (at.pathname === '/files/list') {
          res.writeHead(200, { 'content-type': 'application/json' })
          return void res.end(JSON.stringify({ dir: '/home/user', entries: [] }))
        }
        if (req.method === 'DELETE') return void res.writeHead(200).end('{}')
        if (at.pathname === '/execute/p1/input') {
          const { input } = JSON.parse(body) as { input: string }
          const m = JSON.parse(input) as { id?: number; method: string }
          output = [input.replace('\n', '\r\n')] // the terminal echo
          if (m.id !== undefined) {
            const result = m.method === 'initialize' ? {} : { tools: [{ name: 'on_device' }] }
            output.push(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\r\n`)
          }
          return void res.writeHead(200).end('{}')
        }
        if (at.pathname === '/execute/p1/status') return void send(output.splice(0), 'running')
        const started = JSON.parse(body) as { command: string; env: Record<string, string> }
        commands.push(started)
        if (!started.command.includes('curl')) return void send([], 'running')
        const m = JSON.parse(started.env.MOREHELM_BODY!) as { id?: number; method: string }
        const result = m.method === 'initialize' ? {} : { tools: [{ name: 'via_curl' }] }
        const reply = m.id === undefined ? '' : JSON.stringify({ jsonrpc: '2.0', id: m.id, result })
        send([`HTTP/1.1 200 OK\r\nMcp-Session-Id: s9\r\n\r\n${reply}`], 'done')
      })
    })
    device = { baseUrl: await listen(server), token: 't' }
  })
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

  it('runs the command there, quoted, and stops it afterwards', async () => {
    const result = await checkMcpServer(local(['npx', "it's", '; rm'], { KEY: 'v' }), { device })
    expect(result).toEqual({ ok: true, tools: [{ name: 'on_device' }] })
    expect(commands.at(-1)).toEqual({ command: `'npx' 'it'\\''s' '; rm'`, env: { KEY: 'v' } })
    expect(calls.at(-1)).toBe('DELETE /execute/p1')
  })

  it('reaches a web server with curl, keeping headers off the command line', async () => {
    commands.length = 0
    const result = await checkMcpServer(remote('https://mcp.example.com/mcp', { authorization: 'Bearer hush' }), { device })
    expect(result).toEqual({ ok: true, tools: [{ name: 'via_curl' }] })
    expect(commands.every((c) => !c.command.includes('hush'))).toBe(true)
    expect(commands.at(-1)!.env.MOREHELM_HEADERS).toContain('mcp-session-id: s9')
  })
})
