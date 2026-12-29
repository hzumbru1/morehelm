/**
 * Regression tests for ACP error surfacing (`RequestError.data` + bounded
 * secret-redacted `stderr` + owner-agent sign-in guidance) and Windows `cwd`
 * separator normalization before `session/new`.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { RequestError } from '@agentclientprotocol/sdk'
import type { StreamEvent } from '@morehelm/shared'
import {
  AcpHarness,
  extractRequestErrorDetail,
  formatAcpError,
  redactAcpErrorText,
  type AcpProcess,
} from '../src/acp/acp.js'

/** Create an in-memory fake ACP JSON-RPC process for deterministic protocol tests. */
function createInMemoryAcpProcess(options: {
  resolvedCwd?: string | null
  stderr?: string
  onSessionNew?: (params: Record<string, unknown>) => {
    error?: { code: number; message: string; data?: unknown }
  } | void
  onPrompt?: (params: Record<string, unknown>) => {
    error?: { code: number; message: string; data?: unknown }
    reply?: string
  } | void
}): {
  processFactory: () => Promise<AcpProcess>
  seenSessionNewCwds: string[]
} {
  const seenSessionNewCwds: string[] = []
  const processFactory = async (): Promise<AcpProcess> => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>()
    const stderrListeners = new Set<(text: string) => void>()
    const stderr = options.stderr ?? ''
    let closed = false
    let buf = ''

    const send = (msg: Record<string, unknown>): void => {
      if (!closed && !stdout.writableEnded) stdout.write(`${JSON.stringify(msg)}\n`)
    }

    stdin.setEncoding('utf8')
    stdin.on('data', (chunk: string) => {
      buf += chunk
      for (;;) {
        const idx = buf.indexOf('\n')
        if (idx === -1) break
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const msg = JSON.parse(line) as {
          id?: number | string
          method?: string
          params?: Record<string, unknown>
        }
        if (msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'fake-claude-acp', version: '0.120.1' },
              agentCapabilities: { sessionCapabilities: { close: {} } },
              authMethods: [],
            },
          })
        } else if (msg.method === 'session/new') {
          const params = msg.params ?? {}
          if (typeof params.cwd === 'string') seenSessionNewCwds.push(params.cwd)
          const outcome = options.onSessionNew?.(params)
          if (outcome?.error) {
            send({ jsonrpc: '2.0', id: msg.id, error: outcome.error })
          } else {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'sess-1',
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    type: 'select',
                    currentValue: 'sonnet',
                    options: [{ value: 'sonnet', name: 'Sonnet' }],
                  },
                  {
                    id: 'mode',
                    name: 'Mode',
                    category: 'mode',
                    type: 'select',
                    currentValue: 'default',
                    options: [
                      { value: 'default', name: 'Default' },
                      { value: 'plan', name: 'Plan' },
                    ],
                  },
                ],
              },
            })
          }
        } else if (msg.method === 'session/prompt') {
          const outcome = options.onPrompt?.(msg.params ?? {})
          if (outcome?.error) {
            send({ jsonrpc: '2.0', id: msg.id, error: outcome.error })
          } else {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: outcome?.reply ?? 'ok' },
                },
              },
            })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          }
        } else if (msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        }
      }
    })

    return {
      stdin,
      stdout,
      pid: null,
      resolvedCwd: options.resolvedCwd ?? null,
      onError() {},
      onExit(listener) {
        exitListeners.add(listener)
      },
      onStderr(listener) {
        stderrListeners.add(listener)
      },
      kill() {
        if (closed) return
        closed = true
        stdout.end()
        for (const listener of exitListeners) listener(0, null)
      },
      async waitForExit() {
        return true
      },
      stderrText() {
        return stderr
      },
      exitInfo() {
        return closed ? { code: 0, signal: null } : null
      },
    }
  }

  return { processFactory, seenSessionNewCwds }
}

describe('ACP error formatting and redaction', () => {
  it('extracts details, message, error, stderr, and string payloads from RequestError.data', () => {
    expect(extractRequestErrorDetail('spawn EINVAL')).toBe('spawn EINVAL')
    expect(extractRequestErrorDetail({ details: 'spawn EINVAL C:\\npm\\claude.cmd' })).toBe(
      'spawn EINVAL C:\\npm\\claude.cmd',
    )
    expect(extractRequestErrorDetail({ message: 'Claude CLI exited with code 1' })).toBe(
      'Claude CLI exited with code 1',
    )
    expect(extractRequestErrorDetail({ error: { message: '401 Unauthorized' } })).toBe(
      '401 Unauthorized',
    )
    expect(
      extractRequestErrorDetail({
        details: 'Process exited with code 1',
        stderr: 'Error: Not logged in',
      }),
    ).toBe('Process exited with code 1; Error: Not logged in')
    expect(extractRequestErrorDetail({ code: 'EINVAL', syscall: 'spawn' })).toContain('EINVAL')
  })

  it('redacts Bearer tokens, API keys, and credential pairs from error text', () => {
    const fakeBearer = ['tok', 'example', 'secretpayload123'].join('_')
    const fakeAnthropic = ['sk', 'ant', 'api03', 'verysecretvalue123456'].join('-')
    const fakeOpenAi = ['sk', 'proj', 'anothersecretvalue12345678'].join('-')
    const raw =
      `Authorization: Bearer ${fakeBearer} failed; ` +
      `ANTHROPIC_API_KEY=${fakeAnthropic} ` +
      `OPENAI_API_KEY=${fakeOpenAi} ` +
      'password="super-secret-password"'
    const redacted = redactAcpErrorText(raw)
    expect(redacted).not.toContain('secretpayload123')
    expect(redacted).not.toContain('verysecretvalue123456')
    expect(redacted).not.toContain('anothersecretvalue12345678')
    expect(redacted).not.toContain('super-secret-password')
    expect(redacted).toContain('Bearer [redacted]')
    expect(redacted).toContain('[redacted]')
  })

  it('bounds overly long RequestError.data and stderr snippets', () => {
    const longDetail = 'x'.repeat(1_000)
    const err = new RequestError(-32603, 'Internal error', { details: longDetail })
    const formatted = formatAcpError(err, { harness: 'claude', stderr: 'y'.repeat(1_000) })
    expect(formatted.length).toBeLessThan(950)
    expect(formatted).toContain('...')
  })

  it('surfaces RequestError.data and triggers owner-agent sign-in guidance for Claude, Codex, and Gemini', () => {
    const claudeErr = new RequestError(-32603, 'Internal error', {
      details: 'Invalid API key or not logged in (401)',
    })
    const claudeMsg = formatAcpError(claudeErr, { harness: 'claude' })
    expect(claudeMsg).toContain('Internal error')
    expect(claudeMsg).toContain('not logged in (401)')
    expect(claudeMsg).toContain('Run "claude" in a terminal on that computer and sign in.')

    const codexErr = new RequestError(-32603, 'Internal error')
    const codexMsg = formatAcpError(codexErr, {
      harness: 'codex',
      stderr: 'Error: authentication required (401 Unauthorized)',
    })
    expect(codexMsg).toContain('agent stderr: Error: authentication required (401 Unauthorized)')
    expect(codexMsg).toContain('Run "codex login" in a terminal on that computer and sign in.')

    const geminiErr = new RequestError(-32603, 'Internal error', {
      error: 'Please authenticate before running gemini --acp',
    })
    const geminiMsg = formatAcpError(geminiErr, { harness: 'gemini' })
    expect(geminiMsg).toContain('Please authenticate')
    expect(geminiMsg).toContain('Run "gemini" in a terminal on that computer and sign in.')
  })

  it('appends redacted stderr when RequestError has a generic message even without data', () => {
    const err = new RequestError(-32603, 'Internal error')
    const msg = formatAcpError(err, {
      harness: 'claude',
      stderr: 'spawn EINVAL with Bearer secret-token-value-123456',
    })
    expect(msg).toContain('spawn EINVAL')
    expect(msg).toContain('Bearer [redacted]')
    expect(msg).not.toContain('secret-token-value-123456')
  })
})

describe('AcpHarness RequestError details and Windows cwd normalization', () => {
  it('surfaces RequestError.data details and redacted stderr on prompt failure', async () => {
    const { processFactory } = createInMemoryAcpProcess({
      stderr: 'Claude Code subprocess failed: Not logged in (Authorization: Bearer supersecretvalue12345)',
      onPrompt: () => ({
        error: {
          code: -32603,
          message: 'Internal error',
          data: { details: 'Claude Code process exited with code 1: Please sign in first' },
        },
      }),
    })
    const events: StreamEvent[] = []
    const harness = new AcpHarness({ harness: 'claude', processFactory })
    await harness.start({ conversationId: 'conv-1', text: 'hello' }, (event) => {
      events.push(event)
    })
    const errEvent = events.find((e) => e.type === 'error')
    expect(errEvent?.type).toBe('error')
    if (errEvent?.type === 'error') {
      expect(errEvent.message).toContain('Claude Code process exited with code 1: Please sign in first')
      expect(errEvent.message).toContain('Run "claude" in a terminal on that computer and sign in.')
      expect(errEvent.message).not.toContain('supersecretvalue12345')
    }
  })

  it('normalizes mixed-slash Windows cwd before sending session/new', async () => {
    const { processFactory, seenSessionNewCwds } = createInMemoryAcpProcess({
      resolvedCwd: 'C:\\Users\\alice/.morehelm/workspace',
      onPrompt: () => ({ reply: 'hi from windows' }),
    })
    const events: StreamEvent[] = []
    const harness = new AcpHarness({ harness: 'claude', processFactory })
    await harness.start(
      { conversationId: 'conv-win', text: 'hello', cwd: 'C:\\Users\\alice/.morehelm/workspace' },
      (event) => {
        events.push(event)
      },
    )
    expect(seenSessionNewCwds).toEqual(['C:\\Users\\alice\\.morehelm\\workspace'])
    expect(events.some((e) => e.type === 'message.delta' && e.text === 'hi from windows')).toBe(true)
    expect(events.some((e) => e.type === 'error')).toBe(false)
  })
})
