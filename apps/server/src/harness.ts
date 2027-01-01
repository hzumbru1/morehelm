/**
 * Harness abstraction for the MoreHelm MVP.
 *
 * Contract: docs/mvp-spec.md "Chat / ACP". A conversation runs on exactly one
 * harness at a time; `createHarness` returns a single-use run object. The mock
 * harness is deterministic and is limited to tests or explicitly enabled
 * development; the ACP harness is the real agent bridge and stays optional.
 */
import type { HarnessId, PromptEffort, StreamEvent, QuestionAnswers } from '@morehelm/shared'
import { OWNER_AGENTS, isOwnerAgent } from '@morehelm/shared'
import type { McpServer } from '@agentclientprotocol/sdk'
import {
  AcpHarness,
  AcpSession,
  DEFAULT_ACP_COMMAND,
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_CLOSE_TIMEOUT_MS,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  parseCommandLine,
  resolveAcpCommand,
  type AcpCommandSource,
  type AcpDiagnostics,
  type AcpHarnessOptions,
  type ResolvedAcpCommand,
} from './acp/acp.js'
import {
  AcpSessionPool,
  computeAcpConfigFingerprint,
  computeEnvSignature,
  computeMcpSignature,
  createAcpSessionPool,
  type AcpConfigFingerprintInput,
  type AcpSessionPoolKey,
  type AcpSessionPoolOptions,
  type AcpSessionPoolStats,
  type PoolableAcpSession,
} from './acp/session-pool.js'
import { MockHarness } from './acp/mock.js'
import {
  createRemoteAcpProcessFactory,
  type RemoteAcpOptions,
} from './acp/remote.js'

export const ALLOW_MOCK_HARNESS_ENV = 'MOREHELM_ALLOW_MOCK_HARNESS'
export const MOCK_HARNESS_DISABLED =
  'mock harness is unavailable; use opencode (mock is allowed only in tests or with MOREHELM_ALLOW_MOCK_HARNESS=1 during development)'

/** Tests may use mock automatically; development requires an exact opt-in. */
export function isMockHarnessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.NODE_ENV === 'test' ||
    (env.NODE_ENV !== 'production' && env[ALLOW_MOCK_HARNESS_ENV] === '1')
  )
}

/**
 * One attachment handed to the agent run, with its bytes (base64). The ACP
 * harness turns these into content blocks (see `buildPromptBlocks` in
 * `src/acp/acp.ts`); the mock harness ignores them.
 */
export interface PromptAttachment {
  /** Attachment id, which names its folder when the file is saved for the agent. */
  id?: string
  /** Where the file is saved on the agent's computer (see `src/attachment-files.ts`). */
  devicePath?: string
  /** Original filename, for the prompt reference lines and resource URIs. */
  filename: string
  /** Declared MIME type (allowlisted at upload; see routes/attachments.ts). */
  mimeType: string
  /** File bytes, base64-encoded. */
  dataBase64: string
  /**
   * Text extracted from a PDF, Office file or ZIP (see `src/prompt-attachments.ts`).
   * The prompt route extracts it before the run starts and fails the
   * prompt with a clear error when the PDF cannot be read; `undefined`
   * means the agent gets the file as it is. Empty string means the PDF yielded no text (e.g.
   * scanned images only) — the prompt builder says so in a reference line
   * rather than sending nothing.
   */
  extractedText?: string
}

export interface HarnessStartInput {
  conversationId: string
  text: string
  /** Attachments for this turn (see {@link PromptAttachment}). */
  attachments?: PromptAttachment[]
  cwd?: string
  /**
   * Model to start the turn on, as the ACP model config-option value
   * (`<provider>/<model>`). Absent means the agent's default. The ACP
   * harness applies it with `session/set_config_option` right after
   * `session/new`; the mock harness ignores it.
   */
  model?: string
  /**
   * Plan mode: the agent plans only and must not edit files or run terminal
   * commands. The ACP harness applies the agent's `plan` mode config
   * option and enforces it server-side; the mock harness ignores it.
   */
  planMode?: boolean
  /**
   * Additional MCP servers to attach to the ACP session (for example,
   * MoreHelm's run-scoped desktop computer-use MCP server). Ignored by
   * the mock harness.
   */
  mcpServers?: McpServer[]
  /**
   * Optional per-turn thinking / reasoning effort (`low` | `medium` | `high`).
   * Applied best-effort via ACP `thought_level` / `effort` session config
   * option when advertised by the agent; ignored by the mock harness.
   */
  effort?: PromptEffort
  /** Earlier messages of the chat, sent only to a session that has had none of them. */
  history?: string
  /** Compact delta of turns from other agents, sent to a warm session on A -> B -> A switches. */
  deltaHistory?: string
}

export interface HarnessRun {
  start(input: HarnessStartInput, emit: (event: StreamEvent) => void): Promise<void>
  respondPermission(requestId: string, optionId: string): void
  /** Answer a `question.request`; null skips it. */
  respondQuestion?(requestId: string, answers: QuestionAnswers | null): 'ok' | 'invalid' | 'gone'
  prepare?(input: HarnessStartInput, emit: (event: StreamEvent) => void): Promise<void>
  dispose?(): Promise<void>
  cancel(): void
}

export interface CreateHarnessOptions extends AcpHarnessOptions {
  /**
   * Run the agent on an Open Terminal device instead of the hub. When set,
   * the ACP transport is the device's agent session (`src/acp/remote.ts`);
   * the protocol flow, events, permissions and usage are identical.
   */
  remote?: RemoteAcpOptions
}

/**
 * Create a single-use run for `harness`. 'mock' never touches the network or a
 * child process; every other id goes through the ACP bridge (spawned lazily on
 * `start`, so constructing one is side-effect free). With `options.remote`
 * the bridge runs on the selected Open Terminal device instead of the hub.
 */
/** `MOREHELM_RUN_STALL_TIMEOUT_MS`: operator override for the ACP
 * no-output deadline (0 disables the watchdog). Invalid values are
 * ignored in favour of the built-in default. */
function envStallTimeoutMs(): number | undefined {
  const raw = process.env.MOREHELM_RUN_STALL_TIMEOUT_MS
  if (!raw) return undefined
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : undefined
}

export function createHarness(
  harness: HarnessId | string,
  options: CreateHarnessOptions = {},
): HarnessRun {
  switch (harness) {
    case 'mock':
      if (!isMockHarnessEnabled()) throw new Error(MOCK_HARNESS_DISABLED)
      return new MockHarness()
    case 'opencode':
    case 'claude':
    case 'codex':
    case 'gemini': {
      const { remote: target, ...acpOptions } = options
      let remote = target
      if (isOwnerAgent(harness)) {
        // Without a device the bridge would fall back to the hub's own agent command.
        if (!target) throw new Error(`${OWNER_AGENTS[harness].name} runs only on a paired computer`)
        remote = { ...target, provider: OWNER_AGENTS[harness].provider }
      }
      return new AcpHarness({
        ...acpOptions,
        ...(acpOptions.stallTimeoutMs === undefined
          ? { stallTimeoutMs: envStallTimeoutMs() }
          : {}),
        harness,
        ...(remote ? { processFactory: createRemoteAcpProcessFactory(remote) } : {}),
      })
    }
    default:
      throw new Error(`unsupported harness: ${harness}`)
  }
}

export {
  AcpHarness,
  AcpSession,
  AcpSessionPool,
  MockHarness,
  DEFAULT_ACP_COMMAND,
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_CLOSE_TIMEOUT_MS,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  computeAcpConfigFingerprint,
  computeEnvSignature,
  computeMcpSignature,
  createAcpSessionPool,
  parseCommandLine,
  resolveAcpCommand,
}
export type {
  AcpCommandSource,
  AcpConfigFingerprintInput,
  AcpDiagnostics,
  AcpHarnessOptions,
  AcpSessionPoolKey,
  AcpSessionPoolOptions,
  AcpSessionPoolStats,
  PoolableAcpSession,
  ResolvedAcpCommand,
  RemoteAcpOptions,
}
