/**
 * Deterministic in-process harness used by tests and by the default UI flow.
 *
 * Event order (matches docs/mvp-spec.md "Chat / ACP"):
 *   thinking.delta → tool.call → permission.request (waits) → tool.result
 *   → message.delta ×N → usage → done
 *
 * `respondPermission` unblocks the run; `cancel` ends it with `done`. No timers
 * or randomness are involved, so tests can drive it synchronously.
 */
import type { StreamEvent, Usage } from '@overseeker/shared'
import type { HarnessRun, HarnessStartInput } from '../harness.js'

/** Usage numbers are fixed so tests can assert on them. */
export const MOCK_USAGE: Usage = {
  inputTokens: 42,
  outputTokens: 12,
  cacheReadTokens: 5,
  cacheWriteTokens: 2,
  contextUsed: 2048,
  durationMs: 15,
  ttftMs: 3,
}

export const MOCK_PERMISSION_ID = 'perm-1'
export const MOCK_TOOL_CALL_ID = 'tool-1'
export const MOCK_PERMISSION_OPTIONS: { id: string; label: string }[] = [
  { id: 'allow', label: 'Allow once' },
  { id: 'deny', label: 'Deny' },
]

/** Chunk text into small pieces so `message.delta` is exercised. */
export function chunkText(text: string, size = 16): string[] {
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size))
  return chunks.length > 0 ? chunks : ['']
}

export class MockHarness implements HarnessRun {
  private emit: ((event: StreamEvent) => void) | null = null
  private pendingPermission: { requestId: string; resolve: (optionId: string) => void } | null = null
  private cancelled = false
  private finished = false
  private started = false

  get isCancelled(): boolean {
    return this.cancelled
  }

  async start(input: HarnessStartInput, emit: (event: StreamEvent) => void): Promise<void> {
    if (this.started) throw new Error('MockHarness is single-use')
    this.started = true
    this.emit = emit

    const send = (event: StreamEvent) => {
      if (this.cancelled || this.finished) return
      emit(event)
    }
    const done = () => {
      if (this.finished) return
      this.finished = true
      emit({ type: 'done' })
    }

    send({ type: 'thinking.delta', text: `Reading the request: ${input.text.slice(0, 60)}` })
    send({
      type: 'tool.call',
      id: MOCK_TOOL_CALL_ID,
      name: 'read_file',
      args: { path: 'README.md' },
    })
    send({
      type: 'permission.request',
      id: MOCK_PERMISSION_ID,
      tool: 'read_file',
      options: MOCK_PERMISSION_OPTIONS,
      toolNameVerified: true,
    })

    const optionId = await new Promise<string | null>((resolve) => {
      this.pendingPermission = { requestId: MOCK_PERMISSION_ID, resolve }
    })
    this.pendingPermission = null

    // Cancelled while waiting for the permission answer: cancel() already
    // emitted `done`, so just stop here.
    if (this.cancelled) return

    const allowed = optionId !== 'deny'
    send({
      type: 'tool.result',
      id: MOCK_TOOL_CALL_ID,
      ok: allowed,
      result: allowed ? { path: 'README.md', bytes: 1024 } : { denied: true },
    })

    const reply = allowed
      ? `You said: "${input.text}". (mock harness)`
      : 'The tool call was denied, so I cannot read the file. (mock harness)'
    for (const chunk of chunkText(reply)) {
      if (this.cancelled) return
      send({ type: 'message.delta', text: chunk })
    }

    if (this.cancelled) return
    send({ type: 'usage', usage: { ...MOCK_USAGE } })
    done()
  }

  respondPermission(requestId: string, optionId: string): void {
    const pending = this.pendingPermission
    if (!pending || pending.requestId !== requestId) return
    this.pendingPermission = null
    pending.resolve(optionId)
  }

  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    const pending = this.pendingPermission
    this.pendingPermission = null
    if (this.emit && !this.finished) {
      this.finished = true
      this.emit({ type: 'done' })
    }
    pending?.resolve('deny')
  }
}
