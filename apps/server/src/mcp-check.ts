/**
 * "Check" on an MCP server: connect from the computer that would run it,
 * list its tools, and hang up. Nothing is stored or switched on.
 */
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import type { McpCheckResult, McpCheckTool } from '@morehelm/shared'
import { buildLocalTerminalEnv } from './device/local.js'
import {
  killOpenTerminalCommand,
  readOpenTerminalCommand,
  runOpenTerminalCommand,
  sendOpenTerminalInput,
  type OpenTerminalConfig,
} from './device/open-terminal.js'
import { INVOKE_NATIVE_PS, powerShellCommandArgs, powerShellCommandLine } from './device/powershell.js'
import { detectOpenTerminalIsWindows } from './device/remote-scan.js'
import type { McpServerDefinition } from './mcp.js'
import { ssrfSafeFetch, type DnsLookupFn } from './ssrf.js'

/** The first run of an `npx` server downloads it, so this is generous. */
const CHECK_TIMEOUT_MS = 60_000
const HTTP_SECONDS = 15
const MAX_TOOLS = 500
const MAX_RESPONSE_BYTES = 1_000_000

type Reply = { result?: Record<string, unknown>; error?: { message?: string } }

/** One open connection to a server, whichever way it is reached. */
interface Connection {
  send(message: Record<string, unknown>): Promise<void>
  reply(id: number): Promise<Reply>
  close(): Promise<void>
}

/** A reason the person can read, plus what was printed. Both are redacted before anyone sees them. */
class CheckFailed extends Error {
  constructor(message: string, readonly output = '') {
    super(message)
  }
}

function parseReply(line: string, id: number): Reply | null {
  try {
    const value = JSON.parse(line.replace(/^data:/, '').trim()) as Reply & { id?: unknown }
    // A terminal echoes what we type, so a request with the same id must not count.
    return value && value.id === id && (value.result || value.error) ? value : null
  } catch {
    return null
  }
}

/** The last lines the server printed that were not protocol, which is where it says what broke. */
function lastOutput(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim())
    .filter((line) => line && !line.includes('"jsonrpc"'))
    .slice(-4)
    .join(' ')
    // Only ever cut after redacting: half a secret no longer matches.
    .slice(-400)
}

/** A line-based (stdio) connection over whatever can write a line and read new output. */
function lineConnection(io: {
  write(line: string): Promise<void>
  read(): Promise<{ text: string; running: boolean }>
  close(): Promise<void>
}, deadline: number): Connection {
  let output = ''
  const stopped = () => new CheckFailed('The command stopped.', output)
  return {
    async send(message) {
      try {
        await io.write(`${JSON.stringify(message)}\n`)
      } catch {
        output += (await io.read()).text
        throw stopped()
      }
    },
    async reply(id) {
      for (;;) {
        const chunk = await io.read()
        output += chunk.text
        if (output.length > MAX_RESPONSE_BYTES) throw new CheckFailed('The server sent too much to read.')
        for (const line of output.replace(/\r/g, '').split('\n')) {
          const found = parseReply(line, id)
          if (found) return found
        }
        if (!chunk.running) throw stopped()
        if (Date.now() > deadline) {
          throw new CheckFailed('No answer in time.', output)
        }
      }
    },
    close: io.close,
  }
}

function shellCommand(argv: readonly string[]): string {
  return argv.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(' ')
}

function buildWindowsMcpLauncher(
  argv: readonly string[],
  env: Record<string, string>,
): { script: string; env: Record<string, string> } {
  const [cmd = '', ...rest] = argv
  const argVars = rest.map((arg, i) => [`MH_MCP_A${i}`, arg] as const)
  const argRefs = rest.map((_, i) => `[string]$env:MH_MCP_A${i}`).join(', ')
  const cleanups = [
    'Remove-Item Env:MH_MCP_CMD -ErrorAction SilentlyContinue',
    ...rest.map((_, i) => `Remove-Item Env:MH_MCP_A${i} -ErrorAction SilentlyContinue`),
  ]
  const script = [
    "$ErrorActionPreference = 'Stop'",
    INVOKE_NATIVE_PS,
    '$c = [string]$env:MH_MCP_CMD',
    `$a = @(${argRefs})`,
    ...cleanups,
    '$escaped = [System.Management.Automation.WildcardPattern]::Escape($c)',
    '$candidates = @(Get-Command -Name $escaped -CommandType Application -ErrorAction SilentlyContinue)',
    '$exe = $candidates | Where-Object { $_.Source -match "\\.(exe|com)$" } | Select-Object -First 1',
    'if ($exe) { exit (Invoke-Native $exe.Source $a) }',
    '$batch = $candidates | Where-Object { $_.Source -match "\\.(cmd|bat)$" } | Select-Object -First 1',
    'if ($batch) {',
    `  foreach ($arg in $a) { if ($arg -match '[\\r\\n&|<>^%"\`!]') { throw "Unsupported shell metacharacter in Windows .cmd/.bat MCP argument" } }`,
    '  exit (Invoke-Native $batch.Source $a)',
    '}',
    '& $c @a',
    'exit $LASTEXITCODE',
  ].join('\n')
  return {
    script,
    env: {
      ...env,
      MH_MCP_CMD: cmd,
      ...Object.fromEntries(argVars),
    },
  }
}

export function buildDeviceMcpCommand(
  argv: readonly string[],
  env: Record<string, string>,
  isWindows: boolean,
): { command: string; env: Record<string, string> } {
  if (!isWindows) {
    return { command: shellCommand(argv), env }
  }
  const launcher = buildWindowsMcpLauncher(argv, env)
  return { command: powerShellCommandLine(launcher.script), env: launcher.env }
}

export function buildDeviceMcpPostCommand(isWindows: boolean): string {
  if (!isWindows) {
    return `printf '%s' "$MOREHELM_HEADERS" | curl -sS -g -i -m ${HTTP_SECONDS} -H @- --data-binary "$MOREHELM_BODY" "$MOREHELM_URL"`
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    INVOKE_NATIVE_PS,
    `exit (Invoke-Native 'curl.exe' @('-sS', '-g', '-i', '-m', '${HTTP_SECONDS}', '-H', '@-', '--data-binary', [string]$env:MOREHELM_BODY, [string]$env:MOREHELM_URL) -InputText ([string]$env:MOREHELM_HEADERS))`,
  ].join('\n')
  return powerShellCommandLine(script)
}

export function resolveHubSpawn(
  command: readonly string[],
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): { bin: string; args: string[]; env: Record<string, string> } {
  const [bin = '', ...args] = command
  if (platform !== 'win32' || /\.(?:exe|com)$/i.test(bin)) {
    return { bin, args, env }
  }
  const launcher = buildWindowsMcpLauncher(command, env)
  return {
    bin: 'powershell.exe',
    args: powerShellCommandArgs(launcher.script),
    env: launcher.env,
  }
}

async function deviceCommand(
  config: OpenTerminalConfig,
  command: readonly string[],
  env: Record<string, string>,
  deadline: number,
  isWindows: boolean,
): Promise<Connection> {
  if (command.length === 0) throw new CheckFailed('No command configured.')
  const built = buildDeviceMcpCommand(command, env, isWindows)
  const started = await runOpenTerminalCommand(config, built.command, built.env, 0)
  let offset = started.nextOffset
  let early = started.output
  return lineConnection(
    {
      write: (line) => sendOpenTerminalInput(config, started.id, line),
      async read() {
        const next = await readOpenTerminalCommand(config, started.id, offset, 1)
        offset = next.nextOffset
        const text = early + next.output
        early = ''
        return { text, running: next.running }
      },
      close: () => killOpenTerminalCommand(config, started.id),
    },
    deadline,
  )
}

function hubCommand(
  command: readonly string[],
  env: Record<string, string>,
  deadline: number,
): Connection {
  if (command.length === 0) throw new CheckFailed('No command configured.')
  // The allowlisted environment keeps the hub's own secrets out of the child.
  const target = resolveHubSpawn(command, env)
  const child = spawn(target.bin, target.args, {
    cwd: tmpdir(),
    env: { ...buildLocalTerminalEnv(), ...target.env },
    detached: process.platform !== 'win32',
    shell: false,
    stdio: 'pipe',
  })
  let pending = ''
  let running = true
  let wake: (() => void) | null = null
  const take = (chunk: string) => {
    if (pending.length <= MAX_RESPONSE_BYTES) pending += chunk
    wake?.()
  }
  const ended = () => {
    running = false
    wake?.()
  }
  // Whole lines only, so a log line on stderr can't land inside a reply on stdout.
  for (const stream of [child.stdout, child.stderr]) {
    let partial = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      partial += chunk
      const end = partial.length > MAX_RESPONSE_BYTES ? partial.length : partial.lastIndexOf('\n') + 1
      if (!end) return
      take(partial.slice(0, end))
      partial = partial.slice(end)
    })
    stream.on('end', () => {
      if (partial) take(`${partial}\n`)
    })
  }
  child.stdin.on('error', () => {})
  child.on('error', (err) => {
    take(`${err.message}\n`)
    ended()
  })
  child.on('close', ended)
  return lineConnection(
    {
      async write(line) {
        child.stdin.write(line)
      },
      async read() {
        if (!pending && running) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 500)
            wake = () => {
              clearTimeout(timer)
              resolve()
            }
          })
        }
        const text = pending
        pending = ''
        return { text, running: running || text.length > 0 }
      },
      async close() {
        try {
          // The whole group: `npx` starts the server as a child of its own.
          if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      },
    },
    deadline,
  )
}

interface HttpAnswer {
  status: number
  sessionId: string | null
  body: string
}
type Post = (body: string, headers: Record<string, string>) => Promise<HttpAnswer>

/** Streamable HTTP: each message is one POST, and the answer comes back in it. */
function httpConnection(post: Post, headers: Record<string, string>): Connection {
  let sessionId: string | null = null
  let last = ''
  return {
    async send(message) {
      const answer = await post(JSON.stringify(message), {
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      })
      if (answer.status === 401 || answer.status === 403) {
        throw new CheckFailed(
          `The server refused the sign-in (HTTP ${answer.status}). It needs a key or token: add it with Your key or Edit.`,
        )
      }
      if (answer.status === 405 || answer.status === 404) {
        throw new CheckFailed(
          `HTTP ${answer.status}. Check the address. Older servers that only speak SSE can't be checked.`,
        )
      }
      if (answer.status < 200 || answer.status >= 300) {
        throw new CheckFailed(`The server answered HTTP ${answer.status}.`)
      }
      sessionId = answer.sessionId ?? sessionId
      last = answer.body
    },
    async reply(id) {
      const found =
        parseReply(last, id) ??
        last.split('\n').map((line) => parseReply(line.trim(), id)).find(Boolean)
      if (!found) throw new CheckFailed('That address did not answer like an MCP server.')
      return found
    },
    async close() {},
  }
}

function hubPost(url: string, allowPrivate: boolean, lookup?: DnsLookupFn): Post {
  return async (body, headers) => {
    const res = await ssrfSafeFetch(url, {
      method: 'POST',
      headers,
      body,
      allowPrivate,
      label: 'remote MCP server url',
      timeoutMs: HTTP_SECONDS * 1000,
      maxResponseBytes: MAX_RESPONSE_BYTES,
      ...(lookup ? { lookup } : {}),
    })
    return { status: res.status, sessionId: res.headers.get('mcp-session-id'), body: await res.text() }
  }
}

/** `curl` on the device. Headers go in on stdin so a token is never in the process list. */
function devicePost(config: OpenTerminalConfig, url: string, isWindows: boolean): Post {
  return async (body, headers) => {
    const result = await runOpenTerminalCommand(
      config,
      buildDeviceMcpPostCommand(isWindows),
      {
        MOREHELM_URL: url,
        MOREHELM_BODY: body,
        MOREHELM_HEADERS: Object.entries(headers).map(([k, v]) => `${k}: ${v}\n`).join(''),
      },
      HTTP_SECONDS + 1,
    )
    if (result.running) await killOpenTerminalCommand(config, result.id)
    let rest = result.output.replace(/\r/g, '')
    let head = ''
    while (rest.startsWith('HTTP/')) {
      const end = rest.indexOf('\n\n')
      head = end < 0 ? rest : rest.slice(0, end)
      rest = end < 0 ? '' : rest.slice(end + 2)
    }
    const status = Number(/^HTTP\/\S+ (\d{3})/.exec(head)?.[1])
    if (!status) throw new CheckFailed('The computer could not reach it.', rest || result.output)
    return { status, sessionId: /^mcp-session-id:\s*(\S+)/im.exec(head)?.[1] ?? null, body: rest }
  }
}

async function listTools(connection: Connection): Promise<McpCheckTool[]> {
  const call = async (id: number, method: string, params: Record<string, unknown>) => {
    await connection.send({ jsonrpc: '2.0', id, method, params })
    const reply = await connection.reply(id)
    if (reply.error) throw new CheckFailed(`The server said: ${reply.error.message ?? 'error'}`)
    return reply.result ?? {}
  }
  await call(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'morehelm', version: '1' },
  })
  await connection.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const tools: McpCheckTool[] = []
  let cursor: unknown
  for (let id = 2; id < 12 && tools.length < MAX_TOOLS; id += 1) {
    const result = await call(id, 'tools/list', typeof cursor === 'string' ? { cursor } : {})
    for (const tool of Array.isArray(result.tools) ? result.tools : []) {
      const { name, description } = (tool ?? {}) as { name?: unknown; description?: unknown }
      if (typeof name !== 'string' || !name) continue
      tools.push({
        name: name.slice(0, 128),
        ...(typeof description === 'string' && description ? { description: description.slice(0, 280) } : {}),
      })
    }
    cursor = result.nextCursor
    if (typeof cursor !== 'string') break
  }
  return tools.slice(0, MAX_TOOLS)
}

/** Members can't read org secrets, so a server that prints one in its error must not pass it on. */
function redact(text: string, definition: McpServerDefinition): string {
  const secrets = [...Object.values(definition.environment), ...Object.values(definition.headers)]
    .flatMap((value) => [value, ...value.split(/\s+/)])
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length)
  return secrets.reduce((out, secret) => out.replaceAll(secret, '•••'), text)
}

export async function checkMcpServer(
  definition: McpServerDefinition,
  where: { device: OpenTerminalConfig } | { hub: true; allowPrivate: boolean; lookup?: DnsLookupFn },
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<McpCheckResult> {
  const deadline = Date.now() + timeoutMs
  let connection: Connection | null = null
  try {
    const isWindows = 'device' in where ? await detectOpenTerminalIsWindows(where.device) : false
    if (definition.type === 'remote') {
      const url = definition.url ?? ''
      connection = httpConnection(
        'device' in where ? devicePost(where.device, url, isWindows) : hubPost(url, where.allowPrivate, where.lookup),
        definition.headers,
      )
    } else {
      const command = definition.command ?? []
      connection =
        'device' in where
          ? await deviceCommand(where.device, command, definition.environment, deadline, isWindows)
          : hubCommand(command, definition.environment, deadline)
    }
    return { ok: true, tools: await listTools(connection) }
  } catch (err) {
    const message = redact(err instanceof Error ? err.message : 'The check failed.', definition)
    const output = err instanceof CheckFailed ? lastOutput(redact(err.output, definition)) : ''
    return { ok: false, tools: [], error: `${message} ${output}`.trim() }
  } finally {
    await connection?.close().catch(() => {})
  }
}
