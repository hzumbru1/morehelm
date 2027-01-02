/**
 * Issue #229: Windows paired-device parity for Git, sandboxed file saves,
 * MCP checks, and project commands.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, Device, Project } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { buildDeviceGitCommand, deviceGit } from '../src/device/git-exec.js'
import { serializeOpenTerminalConfig } from '../src/device/open-terminal.js'
import type { DeviceAccessRow } from '../src/device-access.js'
import { fileVersion } from '../src/file-version.js'
import {
  buildDeviceMcpCommand,
  buildDeviceMcpPostCommand,
  checkMcpServer,
  resolveHubSpawn,
} from '../src/mcp-check.js'
import type { McpServerDefinition } from '../src/mcp.js'
import { terminalInput } from '../src/project-commands.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import {
  buildInsideWorkspaceCommand,
  isRealPathInsideSandbox,
} from '../src/routes/code-tools.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

function decodeEncodedPowerShell(commandLine: string): string {
  const match = /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(commandLine)
  expect(match, `expected encoded PowerShell command, got: ${commandLine}`).not.toBeNull()
  return Buffer.from(match![1]!, 'base64').toString('utf16le')
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return `http://127.0.0.1:${address.port}`
}

describe('deviceGit Windows & POSIX parity', () => {
  it('builds POSIX git commands with /dev/null hooksPath for reads and omits quiet flags for writes', () => {
    const read = buildDeviceGitCommand(['status', '--short'], '/repo/app', undefined, false)
    expect(read.command).toBe(
      'git --no-pager -c color.ui=false -c core.fsmonitor=false -c core.hooksPath=/dev/null -c diff.external= -C "$MH_ROOT" "$MH_A0" "$MH_A1"',
    )
    expect(read.env).toEqual({ MH_ROOT: '/repo/app', MH_A0: 'status', MH_A1: '--short' })

    const write = buildDeviceGitCommand(['switch', 'main'], '/repo/app', { write: true }, false)
    expect(write.command).toBe('git --no-pager -c color.ui=false -C "$MH_ROOT" "$MH_A0" "$MH_A1"')
    expect(write.command).not.toContain('core.hooksPath')
  })

  it('builds PowerShell-safe Windows git commands using core.hooksPath=NUL and env vars only', () => {
    const evilPath = `C:\\repo; calc.exe $(whoami) " & del *`
    const evilArg = `'; Remove-Item -Recurse C:\\; $(id)`
    const read = buildDeviceGitCommand(['diff', evilArg], evilPath, undefined, true)

    expect(read.env).toEqual({ MH_ROOT: evilPath, MH_A0: 'diff', MH_A1: evilArg })
    expect(read.command).not.toContain('calc.exe')
    expect(read.command).not.toContain('Remove-Item')

    const script = decodeEncodedPowerShell(read.command)
    expect(script).toContain('core.hooksPath=NUL')
    expect(script).toContain('core.fsmonitor=false')
    expect(script).toContain('diff.external=')
    expect(script).toContain('$env:MH_ROOT')
    expect(script).toContain('$env:MH_A0')
    expect(script).toContain('$env:MH_A1')
    expect(script).toContain('& git @gitArgs')
    expect(script).toContain('exit $LASTEXITCODE')
    expect(script).not.toContain('/dev/null')
    expect(script).not.toContain('calc.exe')
    expect(script).not.toContain('Remove-Item')

    const net = buildDeviceGitCommand(['pull'], 'C:\\repo', { network: true }, true)
    const netScript = decodeEncodedPowerShell(net.command)
    expect(netScript).not.toContain('core.hooksPath')
    expect(netScript).toContain('$env:MH_ROOT')
    expect(netScript).toContain('$env:MH_A0')
  })

  it('detects Windows Open Terminal once per deviceGit handle and normalizes CRLF output', async () => {
    let listCalls = 0
    const executed: Array<{ command: string; env: Record<string, string> }> = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        res.writeHead(200, { 'content-type': 'application/json' })
        if (url.pathname === '/files/list') {
          listCalls += 1
          res.end(JSON.stringify({ dir: 'C:\\Users\\alice', entries: [] }))
          return
        }
        if (url.pathname === '/execute') {
          const parsed = JSON.parse(body) as { command: string; env: Record<string, string> }
          executed.push(parsed)
          res.end(
            JSON.stringify({
              id: 'g1',
              status: 'done',
              exit_code: 0,
              output: [{ type: 'stdout', data: 'main\r\nfeature\r\n' }],
              next_offset: 0,
            }),
          )
          return
        }
        res.writeHead(404).end('{}')
      })
    })
    const baseUrl = await listen(server)
    try {
      process.env[INSTANCE_SECRET_KEY_ENV] = '44'.repeat(32)
      const row = {
        id: 'dev-win',
        org_id: 'org-1',
        owner_user_id: 'u-1',
        kind: 'open-terminal',
        config_json: serializeOpenTerminalConfig({ baseUrl, token: 'tok' }),
      } as DeviceAccessRow

      const git = deviceGit(row, 'C:\\Users\\alice\\repo', false)
      const first = await git(['branch', '--show-current'])
      const second = await git(['status', '--short'])
      expect(first).toEqual({ stdout: 'main\nfeature\n', stderr: 'main\nfeature\n', exitCode: 0 })
      expect(second.exitCode).toBe(0)
      expect(listCalls).toBe(1)
      expect(executed).toHaveLength(2)
      expect(decodeEncodedPowerShell(executed[0]!.command)).toContain('core.hooksPath=NUL')
      expect(executed[0]!.env.MH_ROOT).toBe('C:\\Users\\alice\\repo')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('code-tools insideWorkspace Windows & POSIX parity', () => {
  it('checks sandbox containment accurately for POSIX and Windows paths', () => {
    expect(isRealPathInsideSandbox('/work', '/work/a.txt', false)).toBe(true)
    expect(isRealPathInsideSandbox('/work/', '/work/sub/a.txt', false)).toBe(true)
    expect(isRealPathInsideSandbox('/work', '/work', false)).toBe(false)
    expect(isRealPathInsideSandbox('/work', '/work2/a.txt', false)).toBe(false)

    expect(isRealPathInsideSandbox('C:\\Work', 'c:\\work\\sub\\a.txt', true)).toBe(true)
    expect(isRealPathInsideSandbox('C:\\Work\\', 'C:/Work/a.txt', true)).toBe(true)
    expect(isRealPathInsideSandbox('C:\\', 'c:\\a.txt', true)).toBe(true)
    expect(isRealPathInsideSandbox('C:\\', 'D:\\a.txt', true)).toBe(false)
    expect(isRealPathInsideSandbox('C:\\Work', 'C:\\Work', true)).toBe(false)
    expect(isRealPathInsideSandbox('C:\\Work', 'C:\\Work2\\a.txt', true)).toBe(false)
    expect(isRealPathInsideSandbox('C:\\Work', 'C:\\Outside\\a.txt', true)).toBe(false)
  })

  it('builds PowerShell Resolve-Path + GetFullPath command for Windows and realpath for POSIX', () => {
    expect(buildInsideWorkspaceCommand(false)).toBe('realpath "$MH_ROOT" "$MH_FILE"')
    const winCmd = buildInsideWorkspaceCommand(true)
    const script = decodeEncodedPowerShell(winCmd)
    expect(script).toContain('Resolve-Path -LiteralPath')
    expect(script).toContain('[System.IO.Path]::GetFullPath')
    expect(script).toContain('$env:MH_ROOT')
    expect(script).toContain('$env:MH_FILE')
    expect(script).toContain('LinkType')
  })

  it('allows in-sandbox Windows saves and rejects out-of-sandbox / symlink-escaped saves', async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = '55'.repeat(32)
    resetRateLimits()
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()

    const files = new Map<string, string>([
      ['c:\\work\\notes.txt', 'hello\n'],
      ['c:\\outside\\secret.txt', 'topsecret\n'],
    ])
    const symlinks = new Map<string, string>([['c:\\work\\escape.txt', 'C:\\outside\\secret.txt']])
    const executed: Array<{ command: string; env: Record<string, string> }> = []

    const ot = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (code: number, body: unknown) => {
          res.writeHead(code, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        }
        if (url.pathname === '/files/list') {
          return send(200, { dir: 'C:\\Users\\alice', entries: [] })
        }
        if (url.pathname === '/files/read') {
          const p = (url.searchParams.get('path') ?? '').toLowerCase()
          const target = (symlinks.get(p) ?? p).toLowerCase()
          const content = files.get(target)
          if (content === undefined) return send(404, { detail: 'not found' })
          return send(200, { content })
        }
        if (url.pathname === '/files/write') {
          const body = JSON.parse(raw) as { path: string; content: string }
          files.set(body.path.toLowerCase(), body.content)
          return send(200, {})
        }
        if (url.pathname === '/execute') {
          const body = JSON.parse(raw) as { command: string; env: Record<string, string> }
          executed.push(body)
          const resolveFake = (p: string) => {
            const norm = p.replace(/\//g, '\\')
            return symlinks.get(norm.toLowerCase()) ?? norm
          }
          const realRoot = resolveFake(body.env.MH_ROOT ?? '')
          const realFile = resolveFake(body.env.MH_FILE ?? '')
          return send(200, {
            id: 'r1',
            status: 'done',
            exit_code: 0,
            output: [{ type: 'stdout', data: `${realRoot}\r\n${realFile}\r\n` }],
            next_offset: 0,
          })
        }
        return send(404, { detail: 'not found' })
      })
    })
    const baseUrl = await listen(ot)
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'win-save@example.com', name: 'Alice', password: 'password12345' },
      })
      const cookie = String(([] as unknown[]).concat(reg.headers['set-cookie'])[0]).split(';')[0]!
      const added = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie },
        payload: { name: 'winbox', kind: 'open-terminal', baseUrl, token: 't' },
      })
      const device = added.json() as Device
      await db.run(
        'UPDATE devices SET sandbox_mode = $1, sandbox_workspace_root = $2 WHERE id = $3',
        ['workspace', 'C:\\Work', device.id],
      )

      const save = (path: string, content: string, version: string) =>
        app.inject({
          method: 'PUT',
          url: `/api/devices/${device.id}/files/content`,
          headers: { cookie },
          payload: { path, content, version },
        })

      // In-sandbox save with different casing succeeds.
      const ok = await save('c:\\work\\notes.txt', 'updated\n', fileVersion('hello\n'))
      expect(ok.statusCode, ok.body).toBe(200)
      expect(files.get('c:\\work\\notes.txt')).toBe('updated\n')
      expect(decodeEncodedPowerShell(executed[0]!.command)).toContain('Resolve-Path -LiteralPath')

      // Symlink escape is refused with 403.
      const escaped = await save('C:\\Work\\escape.txt', 'pwned\n', fileVersion('topsecret\n'))
      expect(escaped.statusCode).toBe(403)
      expect(files.get('c:\\outside\\secret.txt')).toBe('topsecret\n')

      // Direct outside-sandbox path (with injection payload) is refused and never interpolated.
      const evil = 'C:\\outside\\$(calc.exe).txt'
      const outside = await save(evil, 'pwned\n', fileVersion('topsecret\n'))
      expect(outside.statusCode).toBe(403)
      expect(executed.at(-1)!.command).not.toContain('calc.exe')
      expect(executed.at(-1)!.env.MH_FILE).toBe(evil)
    } finally {
      await new Promise<void>((resolve) => ot.close(() => resolve()))
      await app.close()
      await db.close()
    }
  })
})

describe('mcp-check Windows & POSIX parity', () => {
  it('builds PowerShell env-var command for Windows remote stdio and POSIX single-quoted for POSIX', () => {
    const posix = buildDeviceMcpCommand(['npx', "it's", '; rm -rf /'], { API_KEY: 'secret' }, false)
    expect(posix).toEqual({
      command: `'npx' 'it'\\''s' '; rm -rf /'`,
      env: { API_KEY: 'secret' },
    })

    const win = buildDeviceMcpCommand(['npx', '$(whoami)', '"; calc.exe'], { API_KEY: 'secret' }, true)
    expect(win.command).not.toContain('whoami')
    expect(win.command).not.toContain('calc.exe')
    expect(win.env).toMatchObject({
      API_KEY: 'secret',
      MH_MCP_CMD: 'npx',
      MH_MCP_A0: '$(whoami)',
      MH_MCP_A1: '"; calc.exe',
    })
    const script = decodeEncodedPowerShell(win.command)
    expect(script).toContain('$env:MH_MCP_CMD')
    expect(script).toContain('$env:MH_MCP_A0')
    expect(script).toContain('$env:MH_MCP_A1')
    expect(script).not.toContain('whoami')
    expect(script).not.toContain('calc.exe')
  })

  it('builds PowerShell curl.exe command for Windows remote HTTP MCP checks without exposing headers', () => {
    const posix = buildDeviceMcpPostCommand(false)
    expect(posix).toContain('printf')
    expect(posix).toContain('curl -sS')

    const win = buildDeviceMcpPostCommand(true)
    const script = decodeEncodedPowerShell(win)
    expect(script).toContain('curl.exe')
    expect(script).toContain('$env:MOREHELM_HEADERS')
    expect(script).toContain('$env:MOREHELM_BODY')
    expect(script).toContain('$env:MOREHELM_URL')
    expect(script).toContain("'@-'")
  })

  it('wraps .cmd / bare wrappers via PowerShell on Windows hubs while spawning .exe and POSIX directly', () => {
    const posix = resolveHubSpawn(['npx', '-y', '@mcp/demo'], { A: '1' }, 'linux')
    expect(posix).toEqual({ bin: 'npx', args: ['-y', '@mcp/demo'], env: { A: '1' } })

    const winExe = resolveHubSpawn(['C:\\Program Files\\nodejs\\node.exe', 'server.js'], { A: '1' }, 'win32')
    expect(winExe).toEqual({
      bin: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['server.js'],
      env: { A: '1' },
    })

    const winCmd = resolveHubSpawn(['npx.cmd', '-y', '@mcp/demo; calc'], { A: '1' }, 'win32')
    expect(winCmd.bin).toBe('powershell.exe')
    expect(winCmd.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    expect(winCmd.env).toMatchObject({
      A: '1',
      MH_MCP_CMD: 'npx.cmd',
      MH_MCP_A0: '-y',
      MH_MCP_A1: '@mcp/demo; calc',
    })
    const decoded = Buffer.from(winCmd.args[3]!, 'base64').toString('utf16le')
    expect(decoded).not.toContain('calc')
    expect(decoded).toContain('$env:MH_MCP_CMD')
  })

  it('checks stdio and HTTP MCP servers on a Windows Open Terminal device end-to-end', async () => {
    const commands: Array<{ command: string; env: Record<string, string> }> = []
    let output: string[] = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const at = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (data: string[], status: string) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: 'w1',
              status,
              output: data.map((d) => ({ type: 'output', data: d })),
              next_offset: 0,
            }),
          )
        }
        if (at.pathname === '/files/list') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ dir: 'C:\\Users\\alice', entries: [] }))
          return
        }
        if (req.method === 'DELETE') return void res.writeHead(200).end('{}')
        if (at.pathname === '/execute/w1/input') {
          const { input } = JSON.parse(body) as { input: string }
          const m = JSON.parse(input) as { id?: number; method: string }
          output = [input.replace('\n', '\r\n')]
          if (m.id !== undefined) {
            const result = m.method === 'initialize' ? {} : { tools: [{ name: 'win_stdio' }] }
            output.push(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\r\n`)
          }
          return void res.writeHead(200).end('{}')
        }
        if (at.pathname === '/execute/w1/status') return void send(output.splice(0), 'running')
        const started = JSON.parse(body) as { command: string; env: Record<string, string> }
        commands.push(started)
        const script = decodeEncodedPowerShell(started.command)
        if (!script.includes('curl.exe')) return void send([], 'running')
        const m = JSON.parse(started.env.MOREHELM_BODY!) as { id?: number; method: string }
        const result = m.method === 'initialize' ? {} : { tools: [{ name: 'win_http' }] }
        const reply = m.id === undefined ? '' : JSON.stringify({ jsonrpc: '2.0', id: m.id, result })
        send([`HTTP/1.1 200 OK\r\nMcp-Session-Id: ws9\r\n\r\n${reply}`], 'done')
      })
    })
    const device = { baseUrl: await listen(server), token: 't' }
    try {
      const localDef: McpServerDefinition = {
        name: 'demo',
        type: 'local',
        command: ['npx', '-y', '@scope/pkg; calc'],
        url: null,
        environment: { TOKEN: 'shh' },
        headers: {},
        enabled: true,
      }
      const stdioRes = await checkMcpServer(localDef, { device })
      expect(stdioRes).toEqual({ ok: true, tools: [{ name: 'win_stdio' }] })
      expect(commands.at(-1)!.env.MH_MCP_CMD).toBe('npx')
      expect(commands.at(-1)!.env.MH_MCP_A1).toBe('@scope/pkg; calc')

      commands.length = 0
      const remoteDef: McpServerDefinition = {
        name: 'web',
        type: 'remote',
        command: null,
        url: 'https://mcp.example.com/mcp',
        environment: {},
        headers: { authorization: 'Bearer winsecret' },
        enabled: true,
      }
      const httpRes = await checkMcpServer(remoteDef, { device })
      expect(httpRes).toEqual({ ok: true, tools: [{ name: 'win_http' }] })
      expect(commands.every((c) => !c.command.includes('winsecret'))).toBe(true)
      expect(commands.at(-1)!.env.MOREHELM_HEADERS).toContain('mcp-session-id: ws9')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('project-commands terminalInput Windows PowerShell parity', () => {
  it('emits PowerShell 5.1-safe chaining without && when targeting Windows', () => {
    const basic = terminalInput('D:\\work\\my site', 'npm test', { isWindows: true })
    expect(basic).toBe("Set-Location -LiteralPath 'D:\\work\\my site'; if ($?) { npm test }\r")
    expect(basic).not.toContain('&&')

    const withQuote = terminalInput("D:\\work\\it's here", 'npm test', { isWindows: true })
    expect(withQuote).toBe("Set-Location -LiteralPath 'D:\\work\\it''s here'; if ($?) { npm test }\r")

    const withComment = terminalInput('D:\\work', 'npm test # all', { isWindows: true })
    expect(withComment).toBe("Set-Location -LiteralPath 'D:\\work'; if ($?) { npm test # all\r }\r")
  })

  it('rejects dangerous characters in Windows paths for PowerShell mode', () => {
    for (const bad of ['D:\\%TEMP%', 'D:\\$env:USER', 'D:\\foo`bar', 'D:\\a"b', 'D:\\a\nb', 'D:\\a\u202eb']) {
      expect(() => terminalInput(bad, 'npm test', { isWindows: true }), bad).toThrow()
    }
  })

  it('dispatches PowerShell-safe command via conversations route when device is Windows', async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = '66'.repeat(32)
    resetRateLimits()
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()

    const ot = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const rawDir = url.searchParams.get('directory') ?? '.'
        const dir = rawDir === '.' ? 'C:\\Users\\alice' : rawDir
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: true, dir, path: dir, entries: [] }))
      })
    })
    const baseUrl = await listen(ot)
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'win-pc@example.com', name: 'Alice', password: 'password12345' },
      })
      const cookie = String(([] as unknown[]).concat(reg.headers['set-cookie'])[0]).split(';')[0]!
      const call = (method: 'POST' | 'PATCH', url: string, payload: object) =>
        app.inject({ method, url, headers: { cookie }, payload })

      const dev = (
        await call('POST', '/api/devices', { name: 'win', kind: 'open-terminal', baseUrl, token: 't' })
      ).json() as Device
      const proj = (await call('POST', '/api/projects', { name: 'WinProj' })).json() as Project
      const saved = (
        await call('PATCH', `/api/projects/${proj.id}`, {
          commands: [{ name: 'Test', command: 'npm test' }],
        })
      ).json() as Project
      const cmdId = saved.commands![0]!.id
      const chat = (
        await call('POST', '/api/conversations', {
          deviceId: dev.id,
          harness: 'mock',
          cwd: 'D:\\work\\site',
          projectId: proj.id,
        })
      ).json() as Conversation

      const res = await call('POST', `/api/conversations/${chat.id}/commands/${cmdId}`, {})
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json()).toEqual({
        input: "Set-Location -LiteralPath 'D:\\work\\site'; if ($?) { npm test }\r",
      })
    } finally {
      await new Promise<void>((resolve) => ot.close(() => resolve()))
      await app.close()
      await db.close()
    }
  })
})
