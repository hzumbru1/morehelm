/**
 * ACP harness tests: command parsing, the full v1 lifecycle against a fake
 * stdio agent (initialize → session/new → prompt → streamed updates →
 * permission request → usage → stop → session/close), cancellation, and every
 * failure path (missing binary, crash, protocol error, handshake timeout,
 * agent-reported auth failure). No network, credentials or real agent needed.
 */
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { StreamEvent } from '@overseeker/shared'
import {
  AcpHarness,
  DEFAULT_ACP_COMMAND,
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_CLOSE_TIMEOUT_MS,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  MAX_INLINE_TEXT_ATTACHMENT_CHARS,
  buildAcpChildEnv,
  buildPromptBlocks,
  parseCommandLine,
  resolveAcpCommand,
  type AcpHarnessOptions,
  type PromptCapabilities,
} from '../src/acp/acp.js'
import { MockHarness } from '../src/acp/mock.js'
import { createHarness } from '../src/harness.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))

/** Quote one argv element so `parseCommandLine` round-trips it. */
function quoteArg(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/** Command line that runs the fake agent (optionally in a given scenario). */
function fixtureCommand(scenario?: string): string {
  const base = `${quoteArg(process.execPath)} ${quoteArg(FIXTURE)}`
  return scenario ? `${base} --scenario=${scenario}` : base
}

type PermissionEvent = Extract<StreamEvent, { type: 'permission.request' }>
type ToolCallEvent = Extract<StreamEvent, { type: 'tool.call' }>
type ToolResultEvent = Extract<StreamEvent, { type: 'tool.result' }>
type UsageEvent = Extract<StreamEvent, { type: 'usage' }>
type ErrorEvent = Extract<StreamEvent, { type: 'error' }>

function eventsOfType<T extends StreamEvent['type']>(
  events: StreamEvent[],
  type: T,
): Extract<StreamEvent, { type: T }>[] {
  return events.filter((event): event is Extract<StreamEvent, { type: T }> => event.type === type)
}

interface RunOptions extends AcpHarnessOptions {
  /** Permission answer used for every permission request; 'cancel' stops the run. */
  answer?: 'allow_once' | 'reject_once' | 'cancel'
  /** Model the run starts on (`<provider>/<model>`); absent means the default. */
  model?: string
}

/** Run one prompt turn to completion and collect every stream event. */
async function runHarness(
  options: RunOptions,
  text = 'hello acp',
): Promise<{ events: StreamEvent[]; harness: AcpHarness }> {
  const { answer, model, ...harnessOptions } = options
  const events: StreamEvent[] = []
  const harness = new AcpHarness(harnessOptions)
  await harness.start({ conversationId: 'conv-1', text, model }, (event) => {
    events.push(event)
    if (event.type !== 'permission.request') return
    if (answer === 'cancel') harness.cancel()
    else harness.respondPermission(event.id, answer ?? 'allow_once')
  })
  return { events, harness }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Poll until the child pid is gone; returns false on timeout. */
async function waitUntilGone(pid: number | null, timeoutMs = 3_000): Promise<boolean> {
  if (pid === null) return true
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!isAlive(pid)) return true
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('parseCommandLine', () => {
  it('splits whitespace and preserves ordering', () => {
    expect(parseCommandLine('')).toEqual([])
    expect(parseCommandLine('   \t ')).toEqual([])
    expect(parseCommandLine('opencode --profile acp')).toEqual(['opencode', '--profile', 'acp'])
    expect(parseCommandLine('  opencode   --profile\tacp  ')).toEqual(['opencode', '--profile', 'acp'])
  })

  it('honours single quotes, double quotes and empty arguments', () => {
    expect(parseCommandLine(`node 'a b' "" --x="y z"`)).toEqual([
      'node',
      'a b',
      '',
      '--x=y z',
    ])
    expect(parseCommandLine(`'/Applications/Deep Seek/bin/agent' --flag`)).toEqual([
      '/Applications/Deep Seek/bin/agent',
      '--flag',
    ])
  })

  it('handles backslash escapes like a POSIX shell', () => {
    expect(parseCommandLine(String.raw`node /tmp/a\ b/agent`)).toEqual(['node', '/tmp/a b/agent'])
    expect(parseCommandLine(String.raw`node "a\"b" 'c\d'`)).toEqual(['node', 'a"b', 'c\\d'])
    expect(parseCommandLine(String.raw`node a\\b`)).toEqual(['node', 'a\\b'])
  })

  it('round-trips a fully quoted command', () => {
    expect(parseCommandLine(fixtureCommand())).toEqual([process.execPath, FIXTURE])
  })
})

describe('resolveAcpCommand', () => {
  it('prefers the explicit command option', () => {
    const resolved = resolveAcpCommand({ command: 'opt-agent --x' }, { ACP_COMMAND: 'env-agent' })
    expect(resolved).toEqual({ line: 'opt-agent --x', argv: ['opt-agent', '--x'], source: 'option' })
  })

  it('falls back to ACP_COMMAND from the environment', () => {
    const resolved = resolveAcpCommand({}, { ACP_COMMAND: 'env-agent -x' })
    expect(resolved).toEqual({ line: 'env-agent -x', argv: ['env-agent', '-x'], source: 'env' })
    expect(resolveAcpCommand({ command: '   ' }, { ACP_COMMAND: 'env-agent' }).source).toBe('env')
  })

  it('falls back to the default opencode command', () => {
    const resolved = resolveAcpCommand({}, {})
    expect(resolved.source).toBe('default')
    expect(resolved.line).toBe(DEFAULT_ACP_COMMAND)
    expect(resolved.argv).toEqual(['opencode', 'acp'])
  })

  it('scrubs hub and provider secrets while retaining OpenCode paths and config locations', () => {
    const childEnv = buildAcpChildEnv(
      {
        PATH: '/home/alice/.opencode/bin:/usr/bin',
        HOME: '/home/alice',
        SHELL: '/bin/bash',
        LANG: 'C.UTF-8',
        TERM: 'xterm-256color',
        XDG_CONFIG_HOME: '/home/alice/.config',
        XDG_DATA_HOME: '/home/alice/.local/share',
        OPENCODE_CONFIG: '/home/alice/.config/opencode/opencode.json',
        DATABASE_URL: 'postgres://secret-user:secret-password@db/hub',
        INSTANCE_SECRET_KEY: 'instance-secret-canary',
        OIDC_CLIENT_SECRET: 'oidc-secret-canary',
        OPENAI_API_KEY: 'provider-key-canary',
        ANTHROPIC_API_KEY: 'anthropic-key-canary',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-canary',
        ACP_COMMAND: 'must-not-be-inherited',
      },
      'linux',
    )

    expect(childEnv).toEqual({
      PATH: '/home/alice/.opencode/bin:/usr/bin',
      HOME: '/home/alice',
      SHELL: '/bin/bash',
      LANG: 'C.UTF-8',
      TERM: 'xterm-256color',
      XDG_CONFIG_HOME: '/home/alice/.config',
      XDG_DATA_HOME: '/home/alice/.local/share',
      OPENCODE_CONFIG: '/home/alice/.config/opencode/opencode.json',
    })
    expect(childEnv).not.toHaveProperty('DATABASE_URL')
    expect(childEnv).not.toHaveProperty('INSTANCE_SECRET_KEY')
    expect(childEnv).not.toHaveProperty('OIDC_CLIENT_SECRET')
    expect(childEnv).not.toHaveProperty('OPENAI_API_KEY')
    expect(childEnv).not.toHaveProperty('ACP_COMMAND')
  })

  it('exposes sane defaults for lifecycle timings', () => {
    expect(DEFAULT_HANDSHAKE_TIMEOUT_MS).toBeGreaterThan(0)
    expect(DEFAULT_CLOSE_TIMEOUT_MS).toBeGreaterThan(0)
    expect(DEFAULT_CANCEL_GRACE_MS).toBeGreaterThan(0)
    expect(DEFAULT_SHUTDOWN_GRACE_MS).toBeGreaterThan(0)
  })
})

describe('AcpHarness lifecycle (fake ACP agent over stdio)', () => {
  it('runs a full turn and maps updates, permission, usage and close', async () => {
    const { events, harness } = await runHarness({
      command: fixtureCommand(),
      handshakeTimeoutMs: 10_000,
    })
    const types = events.map((event) => event.type)

    // Ordering of the core protocol events.
    expect(types[0]).toBe('thinking.delta')
    expect(types).toContain('tool.call')
    expect(types).toContain('permission.request')
    expect(types).toContain('tool.result')
    expect(types).toContain('message.delta')
    expect(types).toContain('usage')
    expect(types.at(-1)).toBe('done')
    expect(types.filter((type) => type === 'done')).toHaveLength(1)
    expect(types.indexOf('tool.call')).toBeLessThan(types.indexOf('permission.request'))
    expect(types.indexOf('permission.request')).toBeLessThan(types.indexOf('tool.result'))

    const call = eventsOfType(events, 'tool.call')[0] as ToolCallEvent
    expect(call.name).toBe('read_file')
    expect(call.args).toEqual({ path: 'README.md' })

    const permission = eventsOfType(events, 'permission.request')[0] as PermissionEvent
    expect(permission.tool).toBe('read_file')
    expect(permission.options).toEqual([
      { id: 'allow_once', label: 'Allow once' },
      { id: 'reject_once', label: 'Reject' },
    ])

    const result = eventsOfType(events, 'tool.result')[0] as ToolResultEvent
    expect(result.ok).toBe(true)
    expect(result.result).toEqual({ path: 'README.md', bytes: 1024 })

    // Streamed message chunks reassemble into the agent's reply.
    const reply = eventsOfType(events, 'message.delta')
      .map((event) => event.text)
      .join('')
    expect(reply).toContain('Here is the file')
    expect(reply).toContain('You said: "hello acp"')
    expect(reply).toContain('(fake acp agent)')

    const usage = eventsOfType(events, 'usage')[0] as UsageEvent
    expect(usage.usage.contextUsed).toBe(1234)
    expect(usage.usage.inputTokens).toBe(11)
    expect(usage.usage.outputTokens).toBe(22)
    expect(usage.usage.cacheReadTokens).toBe(3)
    expect(usage.usage.cacheWriteTokens).toBe(4)
    expect(usage.usage.durationMs).toBeGreaterThanOrEqual(0)
    expect(usage.usage.ttftMs).toBeGreaterThanOrEqual(0)

    // Handshake + close diagnostics.
    expect(harness.info.protocolVersion).toBe(1)
    expect(harness.info.agentInfo?.name).toBe('fake-acp-agent')
    expect(harness.info.sessionId).toBe('fake-session-1')
    expect(harness.info.sessionCapabilities.close).toBe(true)
    expect(harness.info.stopReason).toBe('end_turn')
    expect(harness.info.contextWindowSize).toBe(200_000)
    expect(harness.info.permissionRequests).toBe(1)
    expect(harness.info.command?.source).toBe('option')

    expect(harness.isFinished).toBe(true)
    expect(await waitUntilGone(harness.info.pid)).toBe(true)
  })

  it('passes the scrubbed environment to the actual spawned agent', async () => {
    const names = [
      'DATABASE_URL',
      'INSTANCE_SECRET_KEY',
      'OIDC_CLIENT_SECRET',
      'OPENAI_API_KEY',
      'OPENCODE_CONFIG',
    ] as const
    const saved = new Map<string, string | undefined>(names.map((name) => [name, process.env[name]]))
    process.env.DATABASE_URL = 'postgres://secret-user:secret-password@db/hub'
    process.env.INSTANCE_SECRET_KEY = 'spawned-instance-secret-canary'
    process.env.OIDC_CLIENT_SECRET = 'spawned-oidc-secret-canary'
    process.env.OPENAI_API_KEY = 'spawned-provider-secret-canary'
    process.env.OPENCODE_CONFIG = '/safe/opencode.json'

    // Probe the real child, then dynamically load the normal fake ACP agent.
    // This needs no test backdoor in the production harness or fixture.
    const probe = [
      "process.stderr.write('ACP_ENV_DATABASE_URL='+(process.env.DATABASE_URL || 'unset')+'\\n')",
      "process.stderr.write('ACP_ENV_INSTANCE_SECRET='+(process.env.INSTANCE_SECRET_KEY || 'unset')+'\\n')",
      "process.stderr.write('ACP_ENV_OIDC_SECRET='+(process.env.OIDC_CLIENT_SECRET || 'unset')+'\\n')",
      "process.stderr.write('ACP_ENV_PROVIDER_KEY='+(process.env.OPENAI_API_KEY || 'unset')+'\\n')",
      "process.stderr.write('ACP_ENV_OPENCODE_CONFIG='+(process.env.OPENCODE_CONFIG || 'unset')+'\\n')",
      "process.stderr.write('ACP_ENV_PATH='+(process.env.PATH ? 'present' : 'missing')+'\\n')",
      "process.stderr.write('ACP_ENV_HOME='+(process.env.HOME ? 'present' : 'missing')+'\\n')",
      `import(${JSON.stringify(pathToFileURL(FIXTURE).href)})`,
    ].join(';')

    try {
      const { events, harness } = await runHarness({
        command: `${quoteArg(process.execPath)} --eval ${quoteArg(probe)}`,
        handshakeTimeoutMs: 10_000,
      })
      expect(eventsOfType(events, 'error')).toHaveLength(0)
      expect(events.at(-1)).toEqual({ type: 'done' })
      expect(harness.info.stderr).toContain('ACP_ENV_DATABASE_URL=unset')
      expect(harness.info.stderr).toContain('ACP_ENV_INSTANCE_SECRET=unset')
      expect(harness.info.stderr).toContain('ACP_ENV_OIDC_SECRET=unset')
      expect(harness.info.stderr).toContain('ACP_ENV_PROVIDER_KEY=unset')
      expect(harness.info.stderr).toContain('ACP_ENV_OPENCODE_CONFIG=/safe/opencode.json')
      expect(harness.info.stderr).toContain('ACP_ENV_PATH=present')
      expect(harness.info.stderr).toContain('ACP_ENV_HOME=present')
      expect(harness.info.stderr).not.toContain('spawned-instance-secret-canary')
      expect(harness.info.stderr).not.toContain('spawned-oidc-secret-canary')
      expect(harness.info.stderr).not.toContain('spawned-provider-secret-canary')
    } finally {
      for (const name of names) {
        const value = saved.get(name)
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  it('surfaces tool-call arguments that only arrive in a later update (OpenCode wire shape)', async () => {
    const { events } = await runHarness({
      command: fixtureCommand('late-args'),
      handshakeTimeoutMs: 10_000,
    })
    const calls = eventsOfType(events, 'tool.call')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.name).toBe('write')
    expect(calls[0]?.args).toEqual({ path: 'hello.txt', content: 'alpha version one' })
    const types = events.map((event) => event.type)
    expect(types.indexOf('tool.call')).toBeLessThan(types.indexOf('tool.result'))
    const result = eventsOfType(events, 'tool.result')[0] as ToolResultEvent
    expect(result.ok).toBe(true)
  })

  it('reports the command and output of an OpenCode 2 shell call', async () => {
    const { events } = await runHarness({
      command: fixtureCommand('opencode-shell'),
      handshakeTimeoutMs: 10_000,
    })
    const calls = eventsOfType(events, 'tool.call')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ name: 'shell', args: { command: 'echo hi; exit 3' } })
    const result = eventsOfType(events, 'tool.result')[0] as ToolResultEvent
    expect(result.result).toEqual({
      metadata: { status: 'completed', truncated: false, exit: 3 },
      output: 'hi\nExit code: 3',
    })
  })

  it('reports a denied tool call as failed and still finishes the turn', async () => {
    const { events, harness } = await runHarness({
      command: fixtureCommand(),
      answer: 'reject_once',
    })
    const result = eventsOfType(events, 'tool.result')[0] as ToolResultEvent
    expect(result.ok).toBe(false)
    expect(result.result).toEqual({ denied: true })
    const reply = eventsOfType(events, 'message.delta')
      .map((event) => event.text)
      .join('')
    expect(reply).toContain('rejected')
    expect(harness.info.stopReason).toBe('end_turn')
    expect(events.at(-1)).toEqual({ type: 'done' })
  })

  it('cancels a run while a permission request is pending', async () => {
    const { events, harness } = await runHarness({
      command: fixtureCommand(),
      answer: 'cancel',
      cancelGraceMs: 2_000,
    })
    expect(eventsAtDoneOnce(events)).toBe(true)
    expect(eventsOfType(events, 'permission.request')).toHaveLength(1)
    // Cancelled runs emit no further assistant text.
    expect(eventsOfType(events, 'message.delta')).toHaveLength(0)
    expect(events.at(-1)).toEqual({ type: 'done' })
    expect(harness.info.stopReason).toBe('cancelled')
    expect(await waitUntilGone(harness.info.pid)).toBe(true)
  })

  it('cancels a streaming turn through session/cancel and keeps the stop reason', async () => {
    const events: StreamEvent[] = []
    const harness = new AcpHarness({
      command: fixtureCommand('cancel'),
      cancelGraceMs: 2_000,
    })
    const started = harness.start({ conversationId: 'conv-1', text: 'stream then cancel' }, (event) => {
      events.push(event)
    })

    await waitFor(() => eventsOfType(events, 'message.delta').length > 0)
    harness.cancel()
    await started

    expect(events.at(-1)).toEqual({ type: 'done' })
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1)
    expect(harness.info.stopReason).toBe('cancelled')
    expect(await waitUntilGone(harness.info.pid)).toBe(true)
  })

  it('force-terminates an agent that ignores session/cancel', async () => {
    const events: StreamEvent[] = []
    const harness = new AcpHarness({
      command: fixtureCommand('hang-prompt'),
      cancelGraceMs: 250,
      shutdownGraceMs: 300,
    })
    const started = harness.start({ conversationId: 'conv-1', text: 'hang' }, (event) => {
      events.push(event)
    })

    await waitFor(() => harness.info.sessionId !== null)
    const cancelledAt = Date.now()
    harness.cancel()
    await started

    expect(Date.now() - cancelledAt).toBeLessThan(3_000)
    expect(events.filter((event) => event.type === 'done')).toHaveLength(1)
    expect(events.at(-1)).toEqual({ type: 'done' })
    expect(harness.info.stopReason).toBeNull()
    expect(await waitUntilGone(harness.info.pid)).toBe(true)
  })

  it('fails a run whose agent goes silent instead of hanging forever', async () => {
    const events: StreamEvent[] = []
    const harness = new AcpHarness({
      command: fixtureCommand('hang-prompt'),
      stallTimeoutMs: 300,
      handshakeTimeoutMs: 10_000,
    })
    const startedAt = Date.now()
    await harness.start({ conversationId: 'conv-1', text: 'hang' }, (event) => {
      events.push(event)
    })
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    const errors = eventsOfType(events, 'error') as ErrorEvent[]
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toMatch(/produced no output/)
    expect(events.at(-1)).toEqual({ type: 'done' })
  })

  it('emits error + done when the agent binary is missing', async () => {
    const { events } = await runHarness({ command: '/nonexistent/overseeker-agent --acp' })
    const errors = eventsOfType(events, 'error') as ErrorEvent[]
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toMatch(/ENOENT|not found/i)
    expect(events.at(-1)).toEqual({ type: 'done' })
  })

  it('emits error + done when the agent crashes and includes stderr', async () => {
    const { events, harness } = await runHarness({ command: fixtureCommand('crash') })
    const errors = eventsOfType(events, 'error') as ErrorEvent[]
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message.length).toBeGreaterThan(0)
    expect(events.at(-1)).toEqual({ type: 'done' })
    await waitFor(() => harness.info.stderr.includes('crashing on purpose'))
    expect(harness.info.stderr).toContain('fake-acp-agent: crashing on purpose')
    expect(await waitUntilGone(harness.info.pid)).toBe(true)
  })

  it('emits error + done when the connection drops mid-turn', async () => {
    const { events } = await runHarness({ command: fixtureCommand('crash-midturn') })
    const errors = eventsOfType(events, 'error') as ErrorEvent[]
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toMatch(/closed|exited/i)
    expect(events.at(-1)).toEqual({ type: 'done' })
  })

  it('emits error + done when initialize fails', async () => {
    const { events } = await runHarness({ command: fixtureCommand('error-init') })
    const errors = eventsOfType(events, 'error') as ErrorEvent[]
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('fake agent initialize failure')
    expect(events.at(-1)).toEqual({ type: 'done' })
  })

  it('emits error + done when the agent reports an auth failure on prompt', async () => {
    const { events, harness } = await runHarness({ command: fixtureCommand('prompt-error') })
    const errors = eventsOfType(events, 'error') as ErrorEvent[]
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('no API key')
    expect(events.filter((event) => event.type === 'message.delta')).toHaveLength(0)
    expect(events.at(-1)).toEqual({ type: 'done' })
    expect(harness.info.sessionId).toBe('fake-session-1')
    expect(await waitUntilGone(harness.info.pid)).toBe(true)
  })

  it('times out a silent agent during the handshake and closes it', async () => {
    const { events, harness } = await runHarness({
      command: fixtureCommand('silent'),
      handshakeTimeoutMs: 300,
    })
    const errors = eventsOfType(events, 'error') as ErrorEvent[]
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('initialize timed out after 300ms')
    expect(events.at(-1)).toEqual({ type: 'done' })
    expect(await waitUntilGone(harness.info.pid)).toBe(true)
  })

  it('honours ACP_COMMAND from the environment', async () => {
    const previous = process.env.ACP_COMMAND
    process.env.ACP_COMMAND = fixtureCommand()
    try {
      const { events, harness } = await runHarness({})
      expect(harness.info.command?.source).toBe('env')
      expect(harness.info.command?.argv).toEqual([process.execPath, FIXTURE])
      expect(events.at(-1)).toEqual({ type: 'done' })
    } finally {
      if (previous === undefined) delete process.env.ACP_COMMAND
      else process.env.ACP_COMMAND = previous
    }
  })

  it('refuses a second start on the same harness', async () => {
    const { harness } = await runHarness({ command: fixtureCommand() })
    await expect(
      harness.start({ conversationId: 'conv-1', text: 'again' }, () => undefined),
    ).rejects.toThrow(/single-use/)
  })
})

describe('createHarness', () => {
  it('allows the mock harness in the test environment', () => {
    expect(createHarness('mock')).toBeInstanceOf(MockHarness)
    expect(() => createHarness('nope')).toThrow(/unsupported harness/)
  })

  it('rejects mock creation in production even with the development opt-in', () => {
    const savedNodeEnv = process.env.NODE_ENV
    const savedAllowMock = process.env.OVERSEEKER_ALLOW_MOCK_HARNESS
    try {
      process.env.NODE_ENV = 'production'
      for (const value of [undefined, '1']) {
        if (value === undefined) delete process.env.OVERSEEKER_ALLOW_MOCK_HARNESS
        else process.env.OVERSEEKER_ALLOW_MOCK_HARNESS = value
        expect(() => createHarness('mock')).toThrow(/mock harness is unavailable/)
      }
      expect(createHarness('opencode', { command: fixtureCommand() })).toBeInstanceOf(AcpHarness)
    } finally {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = savedNodeEnv
      if (savedAllowMock === undefined) delete process.env.OVERSEEKER_ALLOW_MOCK_HARNESS
      else process.env.OVERSEEKER_ALLOW_MOCK_HARNESS = savedAllowMock
    }
  })

  it('requires the exact mock opt-in outside test and production', () => {
    const savedNodeEnv = process.env.NODE_ENV
    const savedAllowMock = process.env.OVERSEEKER_ALLOW_MOCK_HARNESS
    try {
      process.env.NODE_ENV = 'development'
      for (const value of [undefined, 'true', '01', ' 1']) {
        if (value === undefined) delete process.env.OVERSEEKER_ALLOW_MOCK_HARNESS
        else process.env.OVERSEEKER_ALLOW_MOCK_HARNESS = value
        expect(() => createHarness('mock')).toThrow(/mock harness is unavailable/)
      }
      process.env.OVERSEEKER_ALLOW_MOCK_HARNESS = '1'
      expect(createHarness('mock')).toBeInstanceOf(MockHarness)
    } finally {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = savedNodeEnv
      if (savedAllowMock === undefined) delete process.env.OVERSEEKER_ALLOW_MOCK_HARNESS
      else process.env.OVERSEEKER_ALLOW_MOCK_HARNESS = savedAllowMock
    }
  })

  it('builds an ACP harness for real harness ids and runs it', async () => {
    const run = createHarness('opencode', { command: fixtureCommand(), handshakeTimeoutMs: 10_000 })
    expect(run).toBeInstanceOf(AcpHarness)
    const events: StreamEvent[] = []
    await run.start({ conversationId: 'conv-2', text: 'via factory' }, (event) => {
      events.push(event)
      if (event.type === 'permission.request') run.respondPermission(event.id, 'allow_once')
    })
    expect(events.at(-1)).toEqual({ type: 'done' })
    expect(eventsOfType(events, 'message.delta').length).toBeGreaterThan(0)
  })
})

describe('AcpHarness model selection (session/set_config_option)', () => {
  it('starts the turn on the requested model', async () => {
    const { events, harness } = await runHarness({
      command: fixtureCommand(),
      handshakeTimeoutMs: 10_000,
      model: 'openai/gpt-test',
    })
    expect(events.at(-1)).toEqual({ type: 'done' })
    // The fake agent echoes the model it is running on in its reply.
    const reply = eventsOfType(events, 'message.delta')
      .map((event) => event.text)
      .join('')
    expect(reply).toContain('[model openai/gpt-test]')
    expect(harness.info.model).toBe('openai/gpt-test')
  })

  it('runs the default model when none is requested', async () => {
    const { events, harness } = await runHarness({
      command: fixtureCommand(),
      handshakeTimeoutMs: 10_000,
    })
    expect(events.at(-1)).toEqual({ type: 'done' })
    const reply = eventsOfType(events, 'message.delta')
      .map((event) => event.text)
      .join('')
    expect(reply).toContain('[model anthropic/claude-test]')
    expect(harness.info.model).toBeNull()
  })

  it('fails fast with an error event for a model the agent does not offer', async () => {
    const { events, harness } = await runHarness({
      command: fixtureCommand(),
      handshakeTimeoutMs: 10_000,
      model: 'anthropic/no-such-model',
    })
    const errors = eventsOfType(events, 'error') as ErrorEvent[]
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('model "anthropic/no-such-model" is not available')
    expect(events.at(-1)).toEqual({ type: 'done' })
    expect(harness.info.model).toBeNull()
  })
})

/** True when exactly one `done` arrived last and no event follows it. */
function eventsAtDoneOnce(events: StreamEvent[]): boolean {
  const doneIndexes = events.flatMap((event, index) => (event.type === 'done' ? [index] : []))
  return doneIndexes.length === 1 && doneIndexes[0] === events.length - 1
}

/* ------------------------------------------------------------------------- */
/* buildPromptBlocks (attachments → ACP content blocks)                      */
/* ------------------------------------------------------------------------- */

const ALL_CAPABILITIES: PromptCapabilities = { image: true, audio: false, embeddedContext: true }
const NO_CAPABILITIES: PromptCapabilities = { image: false, audio: false, embeddedContext: false }

describe('buildPromptBlocks', () => {
  it('returns the plain text unchanged with no attachments', () => {
    expect(buildPromptBlocks('hello', undefined, NO_CAPABILITIES)).toBe('hello')
    expect(buildPromptBlocks('hello', [], NO_CAPABILITIES)).toBe('hello')
  })

  it('sends a PDF as an embedded resource block when the agent advertises embedded context', () => {
    const blocks = buildPromptBlocks(
      'read this',
      [
        {
          filename: 'doc.pdf',
          mimeType: 'application/pdf',
          dataBase64: 'JVBERi0xLjQK',
          extractedText: 'The quick brown fox.',
        },
      ],
      ALL_CAPABILITIES,
    )
    expect(Array.isArray(blocks)).toBe(true)
    const resource = (blocks as unknown[]).find(
      (block) =>
        typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'resource',
    ) as { resource?: { uri?: string; mimeType?: string; text?: string } } | undefined
    expect(resource?.resource?.mimeType).toBe('application/pdf')
    expect(resource?.resource?.text).toBe('The quick brown fox.')
    expect(resource?.resource?.uri).toBe('overseeker://attachments/doc.pdf')
  })

  it('inlines PDF text into the text block without embedded context', () => {
    const blocks = buildPromptBlocks(
      'read this',
      [
        {
          filename: 'doc.pdf',
          mimeType: 'application/pdf',
          dataBase64: 'JVBERi0xLjQK',
          extractedText: 'The quick brown fox.',
        },
      ],
      NO_CAPABILITIES,
    )
    expect(Array.isArray(blocks)).toBe(true)
    const text = (blocks as Array<{ type?: string; text?: string }>)[0]?.text ?? ''
    expect(text).toContain('read this')
    expect(text).toContain('The quick brown fox.')
    expect(text).toContain('Attached PDF "doc.pdf"')
  })

  it('truncates long inlined PDF text with a note', () => {
    const long = 'y'.repeat(MAX_INLINE_TEXT_ATTACHMENT_CHARS + 100)
    const blocks = buildPromptBlocks(
      'read this',
      [{ filename: 'doc.pdf', mimeType: 'application/pdf', dataBase64: 'JVBERi0xLjQK', extractedText: long }],
      NO_CAPABILITIES,
    )
    const text = (blocks as Array<{ type?: string; text?: string }>)[0]?.text ?? ''
    expect(text).toContain('truncated')
    expect(text).not.toContain(long)
  })

  it('names a PDF with no extractable text in a reference line', () => {
    const blocks = buildPromptBlocks(
      'read this',
      [{ filename: 'scan.pdf', mimeType: 'application/pdf', dataBase64: 'JVBERi0xLjQK', extractedText: '' }],
      ALL_CAPABILITIES,
    )
    const text = (blocks as Array<{ type?: string; text?: string }>)[0]?.text ?? ''
    expect(text).toContain('Attached PDF "scan.pdf"')
    expect(text).toContain('no text could be extracted')
    expect(blocks).toHaveLength(1)
  })

  it('degrades to a reference line when a PDF has no extracted text at all', () => {
    const blocks = buildPromptBlocks(
      'read this',
      [{ filename: 'doc.pdf', mimeType: 'application/pdf', dataBase64: 'JVBERi0xLjQK' }],
      ALL_CAPABILITIES,
    )
    const text = (blocks as Array<{ type?: string; text?: string }>)[0]?.text ?? ''
    expect(text).toContain('Attached PDF "doc.pdf"')
    expect(blocks).toHaveLength(1)
  })

  it('keeps images and text files working as before', () => {
    const blocks = buildPromptBlocks(
      'look',
      [
        { filename: 'shot.png', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' },
        { filename: 'notes.txt', mimeType: 'text/plain', dataBase64: Buffer.from('hi\n').toString('base64') },
      ],
      ALL_CAPABILITIES,
    )
    const types = (blocks as Array<{ type?: string }>).map((block) => block.type)
    expect(types).toEqual(['text', 'image', 'resource'])
  })
})
