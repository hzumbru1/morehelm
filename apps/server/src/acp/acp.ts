/**
 * Optional ACP harness: spawns an Agent Client Protocol (v1) agent over stdio
 * and bridges its session updates to the shared `StreamEvent` shape.
 *
 * The agent command comes from the `command` option, then `ACP_COMMAND`, and
 * finally {@link DEFAULT_ACP_COMMAND}. Parsing is shell-like (quotes and
 * backslash escapes) so `ACP_COMMAND='opencode acp'` or a path with spaces
 * both work; nothing is expanded by a shell.
 *
 * Lifecycle, in order:
 *   spawn → `initialize` → `session/new` → (`session/set_config_option`
 *   when the run chose a model) → `session/prompt`
 *   → `session/update` notifications (chunks, tool calls, usage)
 *   → `session/request_permission` requests answered by `respondPermission`
 *   → prompt response (stop reason) → `session/close` best effort → child exit.
 *
 * `cancel()` sends `session/cancel`, answers pending permission requests as
 * cancelled and gives the agent a short grace period before the child is
 * terminated. Every failure (missing binary, crash, protocol error, timeout,
 * auth failure reported by the agent) is surfaced as a single `error` event
 * followed by `done`, so a chat run can never hang on a broken agent.
 *
 * The mock harness stays the default; this module only runs for real harness
 * id (`opencode`). ACP protocol reference:
 * @agentclientprotocol/sdk (stable v1 bindings).
 */
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import type { Readable, Writable } from 'node:stream'
import {
  CLIENT_METHODS,
  ClientApp,
  PROTOCOL_VERSION,
  RequestError,
  ndJsonStream,
  type ActiveSession,
  type ClientConnection,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type Implementation,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionOutcome,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionConfigSelectOption,
  type SessionUpdate,
  type ToolCallContent,
  type UsageUpdate,
} from '@agentclientprotocol/sdk'
import type {
  ConversationApprovalMode,
  DeviceSandboxMode,
  HarnessId,
  PromptEffort,
  QuestionAnswers,
  QuestionOutcome,
  StreamEvent,
  Usage,
} from '@morehelm/shared'
import {
  OWNER_AGENTS,
  hasModelPolicyRestrictions,
  pickAdvertisedEffort,
  isModelAllowedByPolicy,
  isOwnerAgent,
  reportedContextSize,
} from '@morehelm/shared'
import type { HarnessRun, HarnessStartInput, PromptAttachment } from '../harness.js'
import { normalizeDevicePath } from '../default-workspace.js'
import { ZIP_MIME_TYPE } from '../archive-extract.js'
import { savedFileNote } from '../attachment-files.js'
import { OFFICE_MIME_TYPES } from '../office-extract.js'
import { answerContent, parseQuestions, type ParsedQuestion } from './questions.js'
import { isEditInsideFolder, isHubGuiToolName, resolveEffectiveApprovalDecision } from '../sandbox-policy.js'
import type {
  AcpSessionCheckout,
  AcpSessionPool,
  AcpSessionPoolKey,
  PoolableAcpSession,
} from './session-pool.js'

export interface AcpHarnessOptions {
  /** Which shared HarnessId this run represents (informational). */
  harness?: HarnessId | string
  /** Agent command; defaults to `process.env.ACP_COMMAND` or {@link DEFAULT_ACP_COMMAND}. */
  command?: string
  /** Working directory for the spawned agent. */
  cwd?: string
  /**
   * Injected agent transport. Defaults to spawning the ACP command locally
   * (see {@link spawnLocalAcpProcess}); a remote device supplies a factory
   * that connects to the device's agent session instead (see
   * `src/acp/remote.ts`). Everything past this point only talks to the
   * {@link AcpProcess} interface, so the ACP protocol flow is identical.
   */
  processFactory?: () => Promise<AcpProcess>
  /**
   * Extra environment for a locally spawned child: the org's stored provider
   * API keys for this run (see {@link buildAcpChildEnv}). Ignored for remote
   * runs, whose agent never sees hub-stored credentials.
   */
  extraEnv?: Record<string, string>
  /** Deadline for `initialize` and `session/new` (default 30s). */
  handshakeTimeoutMs?: number
  /** Deadline for the best-effort `session/close` (default 2s). */
  closeTimeoutMs?: number
  /** Told each `quota/status_update` the agent sends: how much of its account's plan is used. */
  onPlanUsage?: (report: unknown) => void
  /** How long an agent gets to end the turn after `cancel()` (default 1s). */
  cancelGraceMs?: number
  /** How long the child gets to exit after SIGTERM before SIGKILL (default 1s). */
  shutdownGraceMs?: number
  /**
   * Fail the run when the agent emits no stream event for this long
   * (default {@link DEFAULT_STALL_TIMEOUT_MS}; 0 disables). Without it a
   * wedged agent — a stuck device, a model that never answers — leaves
   * the run "running" forever: no outcome, no finished-run record, no
   * notification.
   */
  stallTimeoutMs?: number
  /**
   * Optional workspace governance model allowlist (NEW-4). When non-empty,
   * the harness verifies the active session's resolved model is in this list
   * right before `session/prompt`, failing closed if the agent's default or
   * active model is unapproved or cannot be confirmed.
   */
  allowedModels?: readonly string[]
  /**
   * Optional workspace governance model blocklist (exact IDs or `<provider>/*`
   * wildcards). Takes precedence over `allowedModels`.
   */
  blockedModels?: readonly string[]
  /**
   * Context sizes the hub read from the model servers itself, by model value.
   * They outrank what the agent reports, which can be a stand-in.
   */
  contextSizes?: Readonly<Record<string, number>>
  /**
   * Optional warm ACP session pool. When supplied together with
   * `sessionPoolKey`, `AcpHarness` checks out an idle warm session before
   * spawning and returns clean, alive sessions to the pool after each turn.
   */
  sessionPool?: AcpSessionPool<AcpSession>
  /** Strict isolation key for `sessionPool` (org/user/conversation/device/configFingerprint). */
  sessionPoolKey?: AcpSessionPoolKey
  /**
   * Whether a cleanly completed session may be returned to `sessionPool`
   * (default `true` when `sessionPool` + `sessionPoolKey` are supplied). Set
   * `false` for runs carrying per-run revoked bearer grants that must not
   * persist inside a warm process.
   */
  allowPoolReturn?: boolean
  /**
   * Set when a person can answer the agent's questions: the hub then offers
   * ACP form elicitation and waits this long before the agent carries on
   * unanswered. Unset runs have nobody to ask.
   */
  questionTimeoutMs?: number
  /** Per-conversation tool approval mode (`ask` | `auto_sandbox` | `auto_all`). */
  approvalMode?: ConversationApprovalMode
  /** Sandbox mode of the target device (`none` | `read-only` | `workspace`). */
  deviceSandboxMode?: DeviceSandboxMode
  /** Org governance flag permitting `auto_all` on `none` devices (default `true`). */
  allowAutoApproveUnsandboxed?: boolean
  /**
   * Optional live governance check consulted before auto-approving on an
   * unsandboxed (`none`) device so tightening org governance takes effect
   * immediately even during in-flight turns.
   */
  isAutoApproveUnsandboxedAllowed?: () => Promise<boolean> | boolean
  /** Audit callback invoked whenever the harness auto-approves a tool permission request. */
  onAutoApprovedTool?: (info: {
    tool: string
    toolCallId: string
    mode: ConversationApprovalMode
    sandboxMode: DeviceSandboxMode
  }) => void
}

/**
 * One agent process behind an ACP run: either a child spawned on the hub or
 * a remote agent session (Open Terminal `/agents`) bridged over a WebSocket.
 * The harness only needs stdio-shaped streams plus lifecycle signals, so
 * both transports drive the same protocol code.
 */
export interface AcpProcess {
  /** Agent stdin (the hub writes JSON-RPC lines here). */
  stdin: Writable
  /** Agent stdout (the hub reads JSON-RPC lines here). */
  stdout: Readable
  /** Local child pid, or null when the agent runs elsewhere. */
  pid: number | null
  /**
   * Working directory resolved by the transport (the device-resolved cwd for
   * a remote session), or null to use the run's requested cwd instead.
   */
  resolvedCwd: string | null
  /** Subscribe to transport failures (spawn failure, socket error). */
  onError(listener: (err: Error) => void): void
  /** Subscribe to the agent ending (exit code, or null when remote/unknown). */
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void
  /** Subscribe to agent stderr text (local only; remote transports never call it). */
  onStderr(listener: (text: string) => void): void
  /** Terminate the agent; idempotent and safe to call after it already exited. */
  kill(signal: NodeJS.Signals): void
  /** Wait until the agent has exited (or the timeout expires). */
  waitForExit(timeoutMs?: number): Promise<boolean>
  /** Agent stderr tail ('' when the transport has no stderr channel). */
  stderrText(): string
  /** Exit code/signal once known, else null. */
  exitInfo(): { code: number | null; signal: NodeJS.Signals | null } | null
}

/** Local agent process: a child spawned on the hub (today's behaviour). */
export function spawnLocalAcpProcess(
  command: ResolvedAcpCommand,
  cwd: string,
  extraEnv: Record<string, string> = {},
): AcpProcess {
  const [bin, ...args] = command.argv
  if (!bin) throw new Error('ACP_COMMAND is empty')
  const child = spawn(bin, args, {
    cwd,
    env: buildAcpChildEnv(process.env, process.platform, extraEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null
  const errorListeners = new Set<(err: Error) => void>()
  const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>()
  const stderrListeners = new Set<(text: string) => void>()

  // A spawn failure (ENOENT/EPERM) is delivered as an 'error' event, not a
  // throw. Without these listeners it would crash the whole server.
  child.on('error', (err: Error) => {
    for (const listener of errorListeners) listener(err)
  })
  child.on('exit', (code, signal) => {
    exit = { code, signal }
    for (const listener of exitListeners) listener(code, signal)
  })
  child.stdin.on('error', () => {
    /* EPIPE when the agent closes stdin early; reported via exit/update errors */
  })
  child.stdout.on('error', () => undefined)
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS)
    for (const listener of stderrListeners) listener(stderr)
  })

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    pid: child.pid ?? null,
    resolvedCwd: null,
    onError(listener) {
      errorListeners.add(listener)
    },
    onExit(listener) {
      exitListeners.add(listener)
    },
    onStderr(listener) {
      stderrListeners.add(listener)
    },
    kill(signal) {
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        child.stdin.end()
      } catch {
        /* already closed */
      }
      try {
        child.kill(signal)
      } catch {
        /* already gone */
      }
    },
    async waitForExit(timeoutMs = 2_000) {
      if (child.exitCode !== null || child.signalCode !== null) return true
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref?.()
        child.once('exit', () => {
          clearTimeout(timer)
          resolve(true)
        })
      })
    },
    stderrText() {
      return stderr
    },
    exitInfo() {
      return exit
    },
  }
}

export const DEFAULT_ACP_COMMAND = 'opencode acp'
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000
export const DEFAULT_CLOSE_TIMEOUT_MS = 2_000
export const DEFAULT_CANCEL_GRACE_MS = 1_000
/** In-flight prompt gets longer: token counts only arrive in its response, and OpenCode often needs >1s to unwind. Cancel route already returned; only terminal event waits, bounded. */
export const PROMPT_CANCEL_DRAIN_MS = 10_000
export const DEFAULT_SHUTDOWN_GRACE_MS = 1_000
/** Default no-output deadline for a run (see `stallTimeoutMs`). */
export const DEFAULT_STALL_TIMEOUT_MS = 30 * 60_000

const MAX_STDERR_CHARS = 4000

/**
 * The ACP process runs with the hub's OS privileges, so it must not inherit
 * database credentials, INSTANCE_SECRET_KEY, OIDC secrets, or arbitrary API
 * keys from the service environment. OpenCode finds its executable through
 * PATH and its provider configuration/auth through HOME, the XDG locations,
 * or an explicitly configured OPENCODE_CONFIG path; provider credentials
 * should be stored with `opencode auth login`, not injected into this process.
 *
 * The one deliberate exception is `extraEnv` (see {@link buildAcpChildEnv}):
 * provider API keys the org stored sealed in Settings → Providers are
 * decrypted in memory and injected for the selected run only, so a local run
 * can use a model whose key the hub host never configured. Only the org's
 * own stored provider keys are ever passed this way, and only into a local
 * child — a remote run's agent never sees them.
 */
const ACP_ENV_KEYS = [
  'PATH',
  'HOME',
  'SHELL',
  'LANG',
  'TERM',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
] as const
const WINDOWS_ACP_ENV_KEYS = [
  'ComSpec',
  'COMSPEC',
  'SystemRoot',
  'SYSTEMROOT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
] as const

/**
 * Build the complete secret-free environment passed to an ACP child.
 *
 * `extraEnv` is the deliberate exception to the allowlist (see above): the
 * org's stored provider API keys, decrypted in memory for this run only.
 * Callers must only pass provider credential variables (`*_API_KEY` and the
 * like) here — never hub secrets — and only for a local child.
 */
export function buildAcpChildEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  extraEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const keys: readonly string[] = platform === 'win32' ? [...ACP_ENV_KEYS, ...WINDOWS_ACP_ENV_KEYS] : ACP_ENV_KEYS
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  if (!env.HOME) env.HOME = homedir()
  for (const [key, value] of Object.entries(extraEnv)) {
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  return env
}

/**
 * Instruction prepended to the prompt when the agent advertises no usable
 * `mode` config option, so plan mode still holds by instruction (plus the
 * server-side guard below). The agent's own `plan` mode is preferred
 * whenever it is offered — see `applyPlanMode`.
 */
export const PLAN_MODE_PROMPT_PREFIX =
  'Plan mode: research and propose a plan only. Do not edit, create or delete any file, do not run any terminal command, and do not use any MCP tool — only your own read and search tools are available in plan mode. Describe the proposed changes in your reply instead.\n\n'

/**
 * How much of a text attachment is inlined into the prompt text when the
 * agent does not advertise embedded resources. A long paste arrives as a
 * file, so this must hold what a person would paste.
 */
export const MAX_INLINE_TEXT_ATTACHMENT_CHARS = 200_000

/**
 * Build the `session/prompt` payload for a turn with attachments.
 *
 * With no attachments the prompt is the plain text string, exactly as
 * before (text-only prompts are unchanged). With attachments it is an array
 * of ACP content blocks: a leading `text` block, then one block per
 * attachment the agent can actually consume:
 *
 * - an image (`image/*`) becomes an `image` block (base64 `data` +
 *   `mimeType`) when the agent advertised `promptCapabilities.image`;
 * - a text file (`text/*`) becomes an embedded `resource` block (text
 *   contents under a `morehelm://attachments/…` URI) when the agent
 *   advertised `embeddedContext`, otherwise its content is inlined into the
 *   text block (truncated, with a note);
 * - a PDF (`application/pdf`) is treated the same way, but with the text
 *   extracted from it at prompt time (`PromptAttachment.extractedText`,
 *   capped at 20,000 characters by `src/pdf.ts`) instead of its raw bytes
 *   — the agent cannot read PDF bytes. A PDF that yielded no text (scanned
 *   images only) is named in a reference line instead, and the same
 *   reference line is used for an image the agent cannot display;
 * - anything else cannot be consumed by the agent at all — the bytes live
 *   in MoreHelm's database, which the agent cannot reach — so it is named
 *   in a reference line in the text block instead.
 *
 * A file saved on the agent's computer (`devicePath`) is named with its path.
 */
export function buildPromptBlocks(
  text: string,
  attachments: readonly PromptAttachment[] | undefined,
  capabilities: PromptCapabilities,
): string | ContentBlock[] {
  if (!attachments || attachments.length === 0) return text
  const blocks: ContentBlock[] = []
  const references: string[] = []
  for (const attachment of attachments) {
    const uri = `morehelm://attachments/${encodeURIComponent(attachment.filename)}`
    if (attachment.devicePath) references.push(savedFileNote(attachment))
    if (attachment.mimeType.startsWith('image/')) {
      if (capabilities.image) {
        blocks.push({
          type: 'image',
          data: attachment.dataBase64,
          mimeType: attachment.mimeType,
          uri,
        })
      } else {
        references.push(
          `[Attached image "${attachment.filename}" (${attachment.mimeType}, ${formatAttachmentBytes(attachment.dataBase64)}): the image was not sent to the agent because this agent does not advertise image support.]`,
        )
      }
    } else if (attachment.mimeType.startsWith('text/') || attachment.mimeType === 'application/json') {
      const content = Buffer.from(attachment.dataBase64, 'base64').toString('utf8')
      if (capabilities.embeddedContext) {
        blocks.push({
          type: 'resource',
          resource: { uri, mimeType: attachment.mimeType, text: content },
        })
      } else {
        const truncated =
          content.length > MAX_INLINE_TEXT_ATTACHMENT_CHARS
            ? `${content.slice(0, MAX_INLINE_TEXT_ATTACHMENT_CHARS)}\n… (truncated, ${content.length.toLocaleString('en-US')} characters total)`
            : content
        references.push(
          `[Attached file "${attachment.filename}" (${attachment.mimeType}):\n${truncated}\n]`,
        )
      }
    } else if (attachment.mimeType === 'application/pdf') {
      // The prompt route extracted the text before the run started (see
      // routes/chat.ts); an unreadable PDF fails the prompt there, so
      // `extractedText` is always present here — but a missing value degrades
      // to a reference line rather than crashing the run.
      const content = attachment.extractedText ?? ''
      if (content.trim().length === 0) {
        references.push(
          `[Attached PDF "${attachment.filename}" (${formatAttachmentBytes(attachment.dataBase64)}): no text could be extracted from this PDF — it may contain only scanned images — so ask the user for its contents as text if you need them.]`,
        )
      } else if (capabilities.embeddedContext) {
        blocks.push({
          type: 'resource',
          resource: { uri, mimeType: attachment.mimeType, text: content },
        })
      } else {
        const truncated =
          content.length > MAX_INLINE_TEXT_ATTACHMENT_CHARS
            ? `${content.slice(0, MAX_INLINE_TEXT_ATTACHMENT_CHARS)}\n… (truncated, ${content.length.toLocaleString('en-US')} characters total)`
            : content
        references.push(
          `[Attached PDF "${attachment.filename}" (${attachment.mimeType}):\n${truncated}\n]`,
        )
      }
    } else if (attachment.mimeType === ZIP_MIME_TYPE || OFFICE_MIME_TYPES.has(attachment.mimeType)) {
      const content = attachment.extractedText ?? ''
      if (content.trim().length === 0) {
        references.push(
          `[Attached document "${attachment.filename}" (${formatAttachmentBytes(attachment.dataBase64)}): no readable text was found inside it.]`,
        )
      } else if (capabilities.embeddedContext) {
        blocks.push({
          type: 'resource',
          resource: { uri, mimeType: 'text/plain', text: content },
        })
      } else {
        const truncated =
          content.length > MAX_INLINE_TEXT_ATTACHMENT_CHARS
            ? `${content.slice(0, MAX_INLINE_TEXT_ATTACHMENT_CHARS)}\n… (truncated, ${content.length.toLocaleString('en-US')} characters total)`
            : content
        references.push(
          `[Attached document "${attachment.filename}" (${attachment.mimeType}):\n${truncated}\n]`,
        )
      }
    } else if (!attachment.devicePath) {
      references.push(
        `[Attached file "${attachment.filename}" (${attachment.mimeType}, ${formatAttachmentBytes(attachment.dataBase64)}): the file content was not sent to the agent — this file type cannot be passed to the agent from the chat, so ask the user for its contents as text if you need them.]`,
      )
    }
  }
  const promptText =
    references.length > 0 ? `${text}\n\n${references.join('\n')}` : text
  return [{ type: 'text', text: promptText }, ...blocks]
}

/** Approximate decoded size of a base64 payload, for prompt reference lines. */
function formatAttachmentBytes(dataBase64: string): string {
  const bytes = Math.floor((dataBase64.length * 3) / 4)
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Tool names that can change files or run commands. In plan mode a tool
 * call with one of these names fails the run (see `handleUpdate`) and a
 * permission request for one is answered as cancelled without ever being
 * shown (see `onPermissionRequest`). OpenCode's own tools are `edit`,
 * `write`, `patch` and `bash`; the rest cover the generic names other ACP
 * agents use. Read/search tools (`read`, `grep`, `glob`, `todowrite`, …)
 * are deliberately not in this set.
 */
export const PLAN_MODE_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'patch',
  'bash',
  'shell',
  'exec',
  'execute',
  'run',
  'terminal',
  'delete',
  'move',
  'mkdir',
  'remove',
  'desktop_click',
  'desktop_type',
  'desktop_key',
  'desktop_scroll',
])

/** True when the tool name is one plan mode must never let run. */
export function isPlanModeMutatingTool(name: string): boolean {
  return PLAN_MODE_MUTATING_TOOLS.has(name.trim().toLowerCase())
}

/**
 * The tools plan mode lets run: the agent's own read and search tools,
 * by exact name (#50).
 *
 * This is an allowlist because the denylist above can't be the guard.
 * A hub-local run doesn't attach org MCP servers in plan mode at all,
 * but a remote run's OpenCode still loads whatever its own config
 * holds — servers this hub synced there, and servers the device user
 * added by hand — and those tools arrive namespaced by their server,
 * so `github_create_issue` matched no entry in a verb list and sailed
 * through a supposedly read-only run. There's no classifying them
 * either: the names belong to the server, and ACP hands the hub no
 * capability it could trust instead. So plan mode recognizes the
 * built-in tools it knows are read-only and refuses everything else,
 * which means a new read tool in a future OpenCode needs a line here
 * before plan mode will use it. That's the safe direction to be wrong
 * in, and the error names the tool, so the gap is visible rather than
 * silent.
 *
 * `task` isn't here on purpose: a subagent is a way to ask another
 * agent to do the thing plan mode just refused. `todowrite` is,
 * because the todo list is the plan.
 *
 * Only names OpenCode actually ships belong here. The list also held
 * plausible guesses -- `search`, `find`, `view`, `cat`, `read_file`,
 * `list_files`, `search_files`, `diagnostics`, `ls` -- and a guessed
 * name isn't a built-in, it's a free name: a custom tool file in a
 * device's OpenCode config can claim any of them and do whatever it
 * likes behind it. OpenCode is the only harness, so covering other
 * agents' vocabulary bought nothing and cost the guarantee.
 */
export const PLAN_MODE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'grep',
  'glob',
  'list',
  'lsp',
  'skill',
  'todoread',
  'todowrite',
  'webfetch',
  'websearch',
  'codesearch',
  'question',
  'invalid',
])

/** The hub's own desktop server, whose read-only tools plan mode keeps. */
const PLAN_MODE_DESKTOP_SERVER = 'morehelm-desktop'
const PLAN_MODE_DESKTOP_READ_TOOLS = ['desktop_status', 'desktop_screenshot']
const HUB_DESKTOP_TOOLS = [
  ...PLAN_MODE_DESKTOP_READ_TOOLS,
  'desktop_click',
  'desktop_type',
  'desktop_key',
  'desktop_scroll',
]
/**
 * The exact name OpenCode produces for a tool on the hub's own desktop
 * server: `<server>_<tool>`. Loose/invented separator spellings are
 * deliberately excluded — here a false positive would let an unrelated
 * tool bypass the permission card or plan mode, so only the real
 * `<server>_<tool>` spelling matches.
 */
function hubDesktopNames(tool: string): string[] {
  return [`${PLAN_MODE_DESKTOP_SERVER}_${tool}`]
}

/** The canonical hub desktop tool an exact namespaced name names, or null. */
export function hubDesktopTool(name: string): string | null {
  const tool = name.trim().toLowerCase()
  return HUB_DESKTOP_TOOLS.find((canonical) => hubDesktopNames(canonical).includes(tool)) ?? null
}

/**
 * The allow-once option to answer with when the harness asks permission
 * for one of the hub's own desktop tools, or null to show the card as
 * usual.
 *
 * Two cards for one click would be worse than either card alone, and
 * the hub's is the authoritative one: it sits in the call path, it shows
 * the first action, and it refuses to dispatch until the owner answers.
 * So when this run actually attached the hub's desktop server and the
 * harness asks about exactly one of its tools, the hub answers
 * allow-once on the owner's behalf and then asks properly itself. The
 * read-only tools ride along because looking already follows the
 * conversation toggle.
 *
 * Everything about the match stays strict, for the same reason plan
 * mode's does. Attachment is required, because a server in a device's
 * own config can call itself `morehelm-desktop` and name a shell tool
 * `desktop_click`; the name must be the tool's own name rather than a
 * title, since titles are prose an agent can shape; and only a genuine
 * allow-once option counts, so a harness offering nothing but "always"
 * gets its card shown instead of a standing grant nobody gave. Plan
 * mode is checked before this is ever reached, so its refusal stands.
 */
/**
 * Pick a genuine single-use allow option (`kind === 'allow_once'`, or untyped
 * `once` / `allow_once` option id). Never falls back to `allow_always`.
 */
export function findAllowOnceOption(
  options: readonly { optionId: string; name: string; kind?: string }[],
): string | null {
  const once = options.find(
    (option) =>
      option.kind === 'allow_once' ||
      (option.kind === undefined && (option.optionId === 'once' || option.optionId === 'allow_once')),
  )
  return once?.optionId ?? null
}

export function hubDesktopAllowOnceOption(
  name: string | null | undefined,
  options: readonly { optionId: string; name: string; kind?: string }[],
  input: { desktopMcpAttached?: boolean } = {},
): string | null {
  if (!input.desktopMcpAttached || !name) return null
  if (!hubDesktopTool(name)) return null
  return findAllowOnceOption(options)
}

/**
 * Whether plan mode may let this tool run (#50).
 *
 * `desktopMcpAttached` is true only when this run actually attached
 * the hub's desktop server. That server is the exception because the
 * hub implements it: the route serving it refuses the mutating tools
 * itself, so the read-only half is classified by code rather than by
 * a name somebody else chose. Gating on attachment matters — without
 * it, a server in a device's own config could call itself
 * `morehelm-desktop`, name a write tool `desktop_screenshot`, and
 * walk through the exception on a run where computer use was never on.
 * The separators cover how an agent may namespace a server's tools;
 * the server name and the tool name both have to match exactly.
 */
export function isPlanModeToolAllowed(
  name: string,
  options: { desktopMcpAttached?: boolean } = {},
): boolean {
  const tool = name.trim().toLowerCase()
  if (PLAN_MODE_READ_ONLY_TOOLS.has(tool)) return true
  if (!options.desktopMcpAttached) return false
  // Namespaced only. A bare `desktop_screenshot` is another free
  // name a custom tool file can claim, and the hub's own server
  // always arrives with its server name attached.
  return PLAN_MODE_DESKTOP_READ_TOOLS.some((read) => hubDesktopNames(read).includes(tool))
}

/** Sentinel option id used internally to answer a permission request as cancelled. */
const CANCEL_OPTION = '__cancelled__'

/** Where the effective agent command came from (useful in diagnostics). */
export type AcpCommandSource = 'option' | 'env' | 'default'

export interface ResolvedAcpCommand {
  /** Raw command line before parsing. */
  line: string
  /** Parsed argv (`argv[0]` is the executable). */
  argv: string[]
  source: AcpCommandSource
}

/**
 * Which `session/prompt` content types the agent advertised at `initialize`
 * (ACP `agentCapabilities.promptCapabilities`). Baseline agents support `text`
 * and `resource_link` only; anything else must be opted into here, and the
 * prompt builder (`buildPromptBlocks`) falls back to plain text when a type
 * is not advertised.
 */
export interface PromptCapabilities {
  /** Agent accepts `image` content blocks in `session/prompt`. */
  image: boolean
  /** Agent accepts `audio` content blocks in `session/prompt`. */
  audio: boolean
  /** Agent accepts embedded `resource` blocks in `session/prompt`. */
  embeddedContext: boolean
}

/** Observable state of one run, exposed for tests and troubleshooting. */
export interface AcpDiagnostics {
  command: ResolvedAcpCommand | null
  pid: number | null
  protocolVersion: number | null
  agentInfo: Implementation | null
  authMethods: number
  sessionId: string | null
  /** Model applied to this run (`<provider>/<model>`), or null for the default. */
  model: string | null
  /** Requested thinking effort, and the ACP option value actually applied (if any). */
  effort: PromptEffort | null
  appliedEffort: string | null
  /** Whether this run is in plan mode (no file edits, no terminal commands). */
  planMode: boolean
  /**
   * How plan mode is enforced for this run: the agent's `plan` mode config
   * option, or the prompt-prefix + server-side guard fallback when the
   * agent advertises no usable `mode` option. Null when not in plan mode.
   */
  planModeMechanism: 'config-option' | 'prompt+guard' | null
  /** Mutating tool calls / permission requests blocked while in plan mode. */
  planModeBlocked: number
  /** Capability flags advertised by the agent. */
  sessionCapabilities: { close: boolean }
  /**
   * Prompt content capabilities advertised by the agent at `initialize`
   * (see `PromptCapabilities` in the ACP schema): whether `session/prompt`
   * accepts `image` blocks, `audio` blocks and embedded `resource` blocks.
   * Text and `resource_link` are baseline and need no flag. Defaults to all
   * false until `initialize` answers.
   */
  promptCapabilities: PromptCapabilities
  /** Stop reason of the prompt response, when the agent reported one. */
  stopReason: string | null
  /** Context window size from the last `usage_update`, when reported. */
  contextWindowSize: number | null
  /** Number of permission requests the agent made. */
  permissionRequests: number
  /** Number of permission answers that did not match a pending request. */
  ignoredPermissionAnswers: number
  /** Agent stderr (tail), included in error messages. */
  stderr: string
  /** True when this turn reused an already-warm pooled ACP session. */
  sessionReused: boolean
}

export interface AcpSessionTurnHandlers {
  onError(err: Error): void
  onExit(code: number | null, signal: NodeJS.Signals | null): void
  onStderr(text: string): void
  onConnectionClosed(): void
  onPermissionRequest(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
  onElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse>
}

interface AcpSessionEventBridge {
  handlers: AcpSessionTurnHandlers | null
  onSessionDead?: () => void
}

export interface AcpSessionInit {
  process: AcpProcess
  /** The folder chosen for the session, or null when none was. */
  cwd: string | null
  connection: ClientConnection
  activeSession: ActiveSession
  bridge: AcpSessionEventBridge
  command: ResolvedAcpCommand | null
  protocolVersion: number | null
  agentInfo: Implementation | null
  authMethods: number
  model: string | null
  effort: PromptEffort | null
  appliedEffort?: string | null
  planMode: boolean
  planModeMechanism: 'config-option' | 'prompt+guard' | null
  sessionCapabilities: { close: boolean }
  promptCapabilities: PromptCapabilities
  desktopMcpAttached: boolean
  closeTimeoutMs: number
  shutdownGraceMs: number
}

/**
 * A live, initialized ACP process + connection + session that can serve
 * multiple sequential turns when held in {@link AcpSessionPool}.
 */
export class AcpSession implements PoolableAcpSession {
  readonly process: AcpProcess
  readonly cwd: string | null
  readonly connection: ClientConnection
  readonly activeSession: ActiveSession
  readonly sessionId: string
  readonly command: ResolvedAcpCommand | null
  readonly pid: number | null
  readonly protocolVersion: number | null
  readonly agentInfo: Implementation | null
  readonly authMethods: number
  readonly sessionCapabilities: { close: boolean }
  readonly promptCapabilities: PromptCapabilities
  readonly desktopMcpAttached: boolean
  readonly closeTimeoutMs: number
  readonly shutdownGraceMs: number
  model: string | null
  effort: PromptEffort | null
  appliedEffort: string | null
  planMode: boolean
  planModeMechanism: 'config-option' | 'prompt+guard' | null
  turns = 0

  private readonly bridge: AcpSessionEventBridge
  private dead = false
  private disposed = false
  private sessionClosed = false
  private disposePromise: Promise<void> | null = null
  private killTimer: ReturnType<typeof setTimeout> | null = null
  private readonly deadListeners = new Set<() => void>()

  constructor(init: AcpSessionInit) {
    this.process = init.process
    this.cwd = init.cwd
    this.connection = init.connection
    this.activeSession = init.activeSession
    this.sessionId = init.activeSession.sessionId
    this.command = init.command
    this.pid = init.process.pid
    this.protocolVersion = init.protocolVersion
    this.agentInfo = init.agentInfo
    this.authMethods = init.authMethods
    this.model = init.model
    this.effort = init.effort
    this.appliedEffort = init.appliedEffort ?? null
    this.planMode = init.planMode
    this.planModeMechanism = init.planModeMechanism
    this.sessionCapabilities = { close: init.sessionCapabilities.close }
    this.promptCapabilities = { ...init.promptCapabilities }
    this.desktopMcpAttached = init.desktopMcpAttached
    this.closeTimeoutMs = init.closeTimeoutMs
    this.shutdownGraceMs = init.shutdownGraceMs
    this.bridge = init.bridge
    this.bridge.onSessionDead = () => this.markDead()
    if (this.process.exitInfo() !== null) {
      this.markDead()
    }
  }

  isAlive(): boolean {
    return !this.dead && !this.disposed && this.process.exitInfo() === null
  }

  onDead(listener: () => void): () => void {
    if (!this.isAlive()) {
      try {
        listener()
      } catch {
        /* ignore listener failures */
      }
      return () => undefined
    }
    this.deadListeners.add(listener)
    return () => {
      this.deadListeners.delete(listener)
    }
  }

  attachTurn(handlers: AcpSessionTurnHandlers): () => void {
    this.bridge.handlers = handlers
    return () => {
      if (this.bridge.handlers === handlers) {
        this.bridge.handlers = null
      }
    }
  }

  stopChild(signal: NodeJS.Signals): void {
    try {
      this.process.kill(signal)
    } catch {
      /* already gone */
    }
    if (this.killTimer === null) {
      this.killTimer = setTimeout(() => {
        this.killTimer = null
        try {
          this.process.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      }, this.shutdownGraceMs)
      this.killTimer.unref?.()
    }
  }

  async dispose(options: { skipSessionClose?: boolean } = {}): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.markDead()
    this.bridge.handlers = null
    this.disposePromise = (async () => {
      if (!options.skipSessionClose && !this.sessionClosed && this.sessionCapabilities.close) {
        this.sessionClosed = true
        try {
          await withTimeout(
            this.connection.agent.request('session/close', { sessionId: this.sessionId }),
            this.closeTimeoutMs,
            'session/close',
          )
        } catch {
          /* the agent may already be gone; closing is best effort */
        }
      }
      try {
        this.connection.close()
      } catch {
        /* already closed */
      }
      try {
        this.activeSession.dispose()
      } catch {
        /* already disposed */
      }
      this.stopChild('SIGTERM')
    })()
    return this.disposePromise
  }

  private markDead(): void {
    if (this.dead) return
    this.dead = true
    for (const listener of [...this.deadListeners]) {
      try {
        listener()
      } catch {
        /* ignore listener failures */
      }
    }
    this.deadListeners.clear()
  }
}

interface PendingPermission {
  resolve: (optionId: string) => void
}

/** Resolve the command line the harness will spawn. */
export function resolveAcpCommand(
  options: Pick<AcpHarnessOptions, 'command'> = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedAcpCommand {
  const fromOption = options.command?.trim()
  if (fromOption) return { line: fromOption, argv: parseCommandLine(fromOption), source: 'option' }
  const fromEnv = env.ACP_COMMAND?.trim()
  if (fromEnv) return { line: fromEnv, argv: parseCommandLine(fromEnv), source: 'env' }
  return { line: DEFAULT_ACP_COMMAND, argv: parseCommandLine(DEFAULT_ACP_COMMAND), source: 'default' }
}

/**
 * Split a command line into argv the way a POSIX shell would split words:
 * whitespace separates arguments, `'…'` is literal, `"…"` allows backslash
 * escapes, a backslash outside quotes escapes the next character, and an empty
 * quoted argument (`""`) is preserved. No variable/glob expansion is performed.
 */
export function parseCommandLine(command: string): string[] {
  const argv: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false
  const input = command.trim()

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i] as string

    if (quote === "'") {
      if (char === "'") quote = null
      else current += char
      continue
    }

    if (char === '\\') {
      const next = input[i + 1]
      if (next === undefined) {
        current += char
      } else if (quote === '"' && next !== '"' && next !== '\\' && next !== '$' && next !== '`') {
        // Inside double quotes a backslash is literal unless it escapes one of
        // the shell-special characters.
        current += char
      } else {
        current += next
        i += 1
      }
      started = true
      continue
    }

    if (quote === '"') {
      if (char === '"') quote = null
      else current += char
      continue
    }

    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }

    if (/\s/.test(char)) {
      if (started) argv.push(current)
      current = ''
      started = false
      continue
    }

    current += char
    started = true
  }

  if (started) argv.push(current)
  return argv
}

export class AcpHarness implements HarnessRun {
  private readonly options: AcpHarnessOptions
  private process: AcpProcess | null = null
  private connection: ClientConnection | null = null
  private session: ActiveSession | null = null
  private emit: ((event: StreamEvent) => void) | null = null
  private readonly pending = new Map<string, PendingPermission>()
  private readonly questions = new Map<
    string,
    {
      parsed: ParsedQuestion[]
      timer: ReturnType<typeof setTimeout>
      resolve: (response: CreateElicitationResponse) => void
    }
  >()
  private questionSeq = 0
  private readonly toolTitles = new Map<string, string>()
  private readonly toolNames = new Map<string, string>()
  /** Only real `update.name` values (never `title`), used by plan-mode checks. */
  private readonly verifiedToolNames = new Map<string, string>()
  private readonly toolResults = new Set<string>()
  /** File changes an agent described only by their diffs, by tool call id. */
  private readonly changes = new Map<string, { name: string; args: Record<string, unknown> }>()
  /** Tool calls announced without arguments; their `tool.call` event is
   * held until a `tool_call_update` carries the real rawInput. */
  private readonly toolArgsPending = new Set<string>()
  private cancelled = false
  private promptInFlight = false
  private prepared: AcpSession | null = null
  private acpSession: AcpSession | null = null
  private poolCheckout: AcpSessionCheckout<AcpSession> | null = null
  private detachSessionTurn: (() => void) | null = null
  private emittedTurnOutput = false
  private cleanPromptCompletion = false
  private finished = false
  /**
   * Latest token counts this turn is known to have spent (#54), merged
   * from every source that reported any. Emitted once, just before
   * `done` or `error`, rather than per update — see
   * {@link AcpHarness.flushUsage}.
   */
  private knownUsage: KnownUsage | null = null
  private usageFlushed = false
  /** Window the agent measured its context against, when it reported one. */
  private contextSize: number | null = null
  /** Last context reading the agent gave; context is a level, so this goes down too. */
  private lastContextUsed: number | null = null
  /** Context reading from before each compaction started, by compaction id. */
  private readonly compactionBefore = new Map<string, number | undefined>()
  /** Compaction ids whose ending already went out; upserts must not repeat it. */
  private readonly compactionsEnded = new Set<string>()
  /**
   * A compaction that has ended but whose event is waiting one beat
   * for the context report that usually follows it. Numbers only
   * ride along when reports bracketed the compaction, and the event
   * flushes before any other transcript event so order never pays
   * for the wait.
   */
  private pendingCompaction: {
    id: string
    status: 'completed' | 'failed'
    before?: number
  } | null = null
  private started = false
  private permissionSeq = 0
  /** True when this run attached the hub's own desktop MCP server (#50). */
  private desktopMcpAttached = false
  private startedAt = 0
  private firstOutputAt: number | null = null
  private spawnFailure: unknown = null
  private sessionClosed = false
  private resolveStopSignal!: () => void
  private stopSignal: Promise<void>
  private cancelTimer: ReturnType<typeof setTimeout> | null = null
  private stallTimer: ReturnType<typeof setTimeout> | null = null
  private killTimer: ReturnType<typeof setTimeout> | null = null
  private readonly diagnostics: AcpDiagnostics

  constructor(options: AcpHarnessOptions = {}) {
    this.options = options
    this.stopSignal = new Promise<void>((resolve) => {
      this.resolveStopSignal = resolve
    })
    this.diagnostics = {
      command: null,
      pid: null,
      protocolVersion: null,
      agentInfo: null,
      authMethods: 0,
      sessionId: null,
      model: null,
      effort: null,
      appliedEffort: null,
      planMode: false,
      planModeMechanism: null,
      planModeBlocked: 0,
      sessionCapabilities: { close: false },
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      stopReason: null,
      contextWindowSize: null,
      permissionRequests: 0,
      ignoredPermissionAnswers: 0,
      stderr: '',
      sessionReused: false,
    }
  }

  /** Read-only run diagnostics (populated as the run progresses). */
  get info(): Readonly<AcpDiagnostics> {
    return this.diagnostics
  }

  /** Whether `done` has been emitted for this run. */
  get isFinished(): boolean {
    return this.finished
  }

  /** Child process id, when the agent is running. */
  get pid(): number | null {
    return this.diagnostics.pid
  }

  async start(input: HarnessStartInput, emit: (event: StreamEvent) => void): Promise<void> {
    if (this.started) throw new Error('AcpHarness is single-use')
    this.started = true
    // Known before the session exists, so a tool call that somehow
    // arrives during setup is judged by the same rule as one that
    // arrives mid-turn.
    this.diagnostics.planMode = input.planMode ?? false
    this.desktopMcpAttached = (input.mcpServers ?? []).some(
      (server) => server.name === PLAN_MODE_DESKTOP_SERVER,
    )
    this.emit = emit
    this.startedAt = Date.now()
    this.armStallTimer()

    try {
      await this.run(input)
    } catch (err) {
      if (this.cancelled) {
        // A cancelled turn reports no error to the user.
        this.finish()
      } else {
        // Usage first (#54): consumers treat `error` as terminal and
        // start persisting the turn, so a usage event behind it would
        // land after the write queue they'd already awaited.
        this.flushUsage()
        this.emitEvent({ type: 'error', message: this.describeError(err) })
        this.finish()
      }
    } finally {
      await this.shutdown()
    }
  }

  respondPermission(requestId: string, optionId: string): void {
    const pending = this.pending.get(requestId)
    if (!pending) {
      this.diagnostics.ignoredPermissionAnswers += 1
      return
    }
    this.pending.delete(requestId)
    pending.resolve(optionId)
  }

  respondQuestion(requestId: string, answers: QuestionAnswers | null): 'ok' | 'invalid' | 'gone' {
    const question = this.questions.get(requestId)
    if (!question) return 'gone'
    const content = answers === null ? {} : answerContent(question.parsed, answers)
    if (!content) return 'invalid'
    this.settleQuestion(requestId, answers === null ? 'skipped' : 'answered', { action: 'accept', content })
    return 'ok'
  }

  cancel(): void {
    if (this.finished || this.cancelled) return
    // Before `cancelled` flips, so the card is closed in the chat.
    this.cancelQuestions()
    this.cancelled = true
    this.resolvePending(CANCEL_OPTION)

    const sessionId = this.diagnostics.sessionId
    if (sessionId) {
      // Best effort: ask the agent to stop the turn. A cooperating agent ends
      // the prompt with stopReason "cancelled"; an unresponsive one is killed
      // when the grace period expires.
      void this.connection?.agent.notify('session/cancel', { sessionId }).catch(() => undefined)
    }

    this.cancelTimer = setTimeout(() => {
      this.finish()
      this.stopChild('SIGTERM')
    }, this.options.cancelGraceMs ?? (this.promptInFlight ? PROMPT_CANCEL_DRAIN_MS : DEFAULT_CANCEL_GRACE_MS))
    // Do not keep the process alive just for the grace timer.
    this.cancelTimer.unref?.()
  }

  /** Wait until the agent process has exited (or the timeout expires). */
  async waitForExit(timeoutMs = 2_000): Promise<boolean> {
    const proc = this.process
    if (!proc) return true
    return proc.waitForExit(timeoutMs)
  }

  // -- run lifecycle ------------------------------------------------------

  /** Spawn/handshake/session/model/allowed-model/plan-mode, without prompting.
   * Regenerate calls this before truncating history: only agent knows its
   * model list, so piecemeal prechecks couldn't catch deleted model. */
  async prepare(input: HarnessStartInput, emit: (event: StreamEvent) => void): Promise<void> {
    if (this.prepared) return
    this.diagnostics.planMode = input.planMode ?? false
    this.desktopMcpAttached = (input.mcpServers ?? []).some((x) => x.name === PLAN_MODE_DESKTOP_SERVER)
    this.emit = emit
    this.startedAt = Date.now()
    try {
      this.prepared = await this.createSession(input)
    } catch (err) {
      const msg = this.describeError(err)
      await this.shutdown().catch(() => undefined)
      throw new Error(msg)
    }
  }

  async dispose(): Promise<void> {
    this.cancelled = true
    this.signalStop()
    await this.shutdown().catch(() => undefined)
  }

  private makeTurnHandlers(): AcpSessionTurnHandlers {
    return {
      onError: (err: Error) => this.fail(err),
      onExit: (code, signal) => {
        if (!this.finished && !this.cancelled && !this.spawnFailure) {
          this.spawnFailure = new Error(
            `agent exited before finishing (code ${code ?? 'null'}, signal ${signal ?? 'none'})`,
          )
        }
        this.signalStop()
      },
      onStderr: (text) => {
        this.diagnostics.stderr = text
      },
      onConnectionClosed: () => {
        if (!this.finished && !this.cancelled && !this.spawnFailure) {
          this.spawnFailure = new Error('agent connection closed before finishing')
        }
        this.signalStop()
      },
      onPermissionRequest: (params) => this.onPermissionRequest(params),
      onElicitation: (params) => this.onElicitation(params),
    }
  }

  private bindSession(acpSession: AcpSession, options: { reused: boolean }): void {
    this.detachSessionTurn?.()
    this.acpSession = acpSession
    this.process = acpSession.process
    this.connection = acpSession.connection
    this.session = acpSession.activeSession
    this.diagnostics.command = acpSession.command
    this.diagnostics.pid = acpSession.pid
    this.diagnostics.protocolVersion = acpSession.protocolVersion
    this.diagnostics.agentInfo = acpSession.agentInfo
    this.diagnostics.authMethods = acpSession.authMethods
    this.diagnostics.sessionId = acpSession.sessionId
    this.diagnostics.model = acpSession.model
    this.diagnostics.effort = acpSession.effort
    this.diagnostics.appliedEffort = acpSession.appliedEffort
    this.diagnostics.planModeMechanism = acpSession.planModeMechanism
    this.diagnostics.sessionCapabilities = { close: acpSession.sessionCapabilities.close }
    this.diagnostics.promptCapabilities = { ...acpSession.promptCapabilities }
    this.diagnostics.stderr = acpSession.process.stderrText()
    this.diagnostics.sessionReused = options.reused
    this.detachSessionTurn = acpSession.attachTurn(this.makeTurnHandlers())
  }

  private resetForColdFallback(): void {
    this.detachSessionTurn?.()
    this.detachSessionTurn = null
    this.acpSession = null
    this.process = null
    this.connection = null
    this.session = null
    this.spawnFailure = null
    this.sessionClosed = false
    this.promptInFlight = false
    this.cleanPromptCompletion = false
    this.emittedTurnOutput = false
    this.pending.clear()
    this.toolTitles.clear()
    this.toolNames.clear()
    this.verifiedToolNames.clear()
    this.toolResults.clear()
    this.changes.clear()
    this.toolArgsPending.clear()
    this.knownUsage = null
    this.usageFlushed = false
    this.contextSize = null
    this.lastContextUsed = null
    this.compactionBefore.clear()
    this.compactionsEnded.clear()
    this.pendingCompaction = null
    this.stopSignal = new Promise<void>((resolve) => {
      this.resolveStopSignal = resolve
    })
    this.diagnostics.command = null
    this.diagnostics.pid = null
    this.diagnostics.protocolVersion = null
    this.diagnostics.agentInfo = null
    this.diagnostics.authMethods = 0
    this.diagnostics.sessionId = null
    this.diagnostics.model = null
    this.diagnostics.effort = null
    this.diagnostics.appliedEffort = null
    this.diagnostics.planModeMechanism = null
    this.diagnostics.sessionCapabilities = { close: false }
    this.diagnostics.promptCapabilities = { image: false, audio: false, embeddedContext: false }
    this.diagnostics.stopReason = null
    this.diagnostics.contextWindowSize = null
    this.diagnostics.stderr = ''
    this.diagnostics.sessionReused = false
  }

  private async createSession(input: HarnessStartInput): Promise<AcpSession> {
    // The agent process is local by default; an injected `processFactory`
    // connects to a remote device's agent session instead. A factory failure
    // (device unreachable, agent not installed) surfaces exactly like a
    // local spawn failure: an `error` event, never a hang.
    let proc: AcpProcess
    let command: ResolvedAcpCommand | null = null
    if (this.options.processFactory) {
      proc = await this.options.processFactory()
    } else {
      command = resolveAcpCommand(this.options)
      this.diagnostics.command = command
      proc = spawnLocalAcpProcess(
        command,
        normalizeDevicePath(input.cwd ?? this.options.cwd ?? process.cwd()),
        this.options.extraEnv ?? {},
      )
    }
    this.process = proc
    this.diagnostics.pid = proc.pid

    const bridge: AcpSessionEventBridge = { handlers: this.makeTurnHandlers() }
    proc.onError((err: Error) => {
      bridge.onSessionDead?.()
      bridge.handlers?.onError(err)
    })
    proc.onExit((code, signal) => {
      bridge.onSessionDead?.()
      bridge.handlers?.onExit(code, signal)
    })
    proc.onStderr((text) => {
      bridge.handlers?.onStderr(text)
    })

    // A remote transport resolves the working directory on the device; a
    // local child uses the requested cwd (or the hub's cwd as before).
    // Normalize mixed slashes on Windows paths before handing cwd to `session/new`.
    const cwd = normalizeDevicePath(
      proc.resolvedCwd ?? input.cwd ?? this.options.cwd ?? process.cwd(),
    )

    const clientApp = new ClientApp({ name: 'morehelm' })
    clientApp.onRequest(CLIENT_METHODS.session_request_permission, (context) =>
      bridge.handlers
        ? bridge.handlers.onPermissionRequest(context.params)
        : Promise.resolve({ outcome: { outcome: 'cancelled' } }),
    )

    clientApp.onRequest(CLIENT_METHODS.elicitation_create, (context) =>
      bridge.handlers ? bridge.handlers.onElicitation(context.params) : Promise.resolve({ action: 'cancel' }),
    )

    const onPlanUsage = this.options.onPlanUsage
    if (onPlanUsage) {
      clientApp.onNotification('quota/status_update', (params) => params, (context) => onPlanUsage(context.params))
    }

    const stream = ndJsonStream(toWritable(proc.stdin), toReadable(proc.stdout))
    const connection = clientApp.connect(stream)
    this.connection = connection
    void connection.closed.then(() => {
      bridge.onSessionDead?.()
      bridge.handlers?.onConnectionClosed()
    })

    const initialize = await this.handshake(
      connection.agent.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        // Only advertise what the harness actually implements; an agent that
        // needs client-side filesystem access gets an honest "unsupported".
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          // The hub does implement this one: a compaction shows live
          // in the chat and lands as a system note in the transcript.
          // Agents must not send the update without the advertisement,
          // so without this line a run could compact silently.
          session: { compaction: {} },
          // Only when someone can answer: without it the agent is told
          // the question couldn't be shown and carries on by itself.
          ...(this.options.questionTimeoutMs === undefined ? {} : { elicitation: { form: {} } }),
        },
        clientInfo: { name: 'morehelm', version: '0.0.0' },
      }),
      'initialize',
    )
    this.recordInitialize(initialize)

    const sessionBuilder =
      input.mcpServers && input.mcpServers.length > 0
        ? connection.agent.buildSession({ cwd, mcpServers: input.mcpServers })
        : connection.agent.buildSession(cwd)
    const session = await this.handshake(sessionBuilder.start(), 'session/new')
    this.session = session
    this.diagnostics.sessionId = session.sessionId

    // A conversation with an explicit model starts the turn on that model.
    // `session/set_model` never stabilised in ACP and OpenCode does not
    // implement it; the real mechanism is the `model` session config option
    // the agent advertises in its `session/new` response, set here with
    // `session/set_config_option` before the first prompt.
    if (input.model) {
      await this.applyModel(connection, session, input.model)
    }

    // Fail closed when workspace governance restricts allowed models (NEW-4):
    // confirm the active session model (explicitly selected or agent default)
    // is in the allowlist before sending any prompt to the agent.
    this.assertAllowedModel(session)

    // Plan mode is applied the same way, through the agent's `mode` config
    // option (`plan` — OpenCode's built-in read-only Plan agent), with a
    // prompt prefix + server-side guard as the fallback (see applyPlanMode).
    if (isOwnerAgent(this.options.harness ?? '')) {
      await this.applyOwnerMode(connection, session, Boolean(input.planMode))
    } else if (input.planMode) {
      await this.applyPlanMode(connection, session)
    }

    // Optional per-turn thinking / reasoning effort, applied best-effort via
    // ACP `thought_level` / `effort` session config option when advertised.
    if (input.effort) {
      await this.applyEffort(connection, session, input.effort)
    }

    const rawSessionCwd = proc.resolvedCwd ?? input.cwd ?? this.options.cwd ?? null
    const acpSession = new AcpSession({
      process: proc,
      // Not the hub's own directory, which nobody chose for this chat.
      cwd: rawSessionCwd ? normalizeDevicePath(rawSessionCwd) : null,
      connection,
      activeSession: session,
      bridge,
      command,
      protocolVersion: this.diagnostics.protocolVersion,
      agentInfo: this.diagnostics.agentInfo,
      authMethods: this.diagnostics.authMethods,
      model: this.diagnostics.model,
      effort: this.diagnostics.effort,
      appliedEffort: this.diagnostics.appliedEffort,
      planMode: this.diagnostics.planMode,
      planModeMechanism: this.diagnostics.planModeMechanism,
      sessionCapabilities: this.diagnostics.sessionCapabilities,
      promptCapabilities: this.diagnostics.promptCapabilities,
      desktopMcpAttached: this.desktopMcpAttached,
      closeTimeoutMs: this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS,
      shutdownGraceMs: this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
    })
    this.bindSession(acpSession, { reused: false })
    return acpSession
  }

  private async run(input: HarnessStartInput): Promise<void> {
    const pool = this.options.sessionPool
    const poolKey = this.options.sessionPoolKey

    if (this.prepared) {
      this.poolCheckout = pool && poolKey ? pool.snapshotEpochs(poolKey) : null
      this.bindSession(this.prepared, { reused: false })
      await this.executePrompt(this.prepared, input)
      return
    }

    if (pool && poolKey) {
      const checkout = pool.checkout(poolKey)
      this.poolCheckout = checkout
      if (checkout.session) {
        const warmSession = checkout.session
        this.bindSession(warmSession, { reused: true })
        // Re-check workspace governance model allowlist even on warm reuse in
        // case an admin restricted allowedModels while the session was idle.
        this.assertAllowedModel(warmSession.activeSession)
        try {
          await this.executePrompt(warmSession, input)
          return
        } catch (err) {
          // Transparent cold-spawn fallback when a warm session dies or errors
          // before emitting any turn output (and not due to cancel or plan-mode
          // policy refusal).
          if (
            !this.cancelled &&
            !this.finished &&
            !this.emittedTurnOutput &&
            this.diagnostics.planModeBlocked === 0
          ) {
            this.detachSessionTurn?.()
            this.detachSessionTurn = null
            pool.noteFallback()
            await pool.discard(warmSession, { skipSessionClose: true })
            this.resetForColdFallback()
            const coldSession = await this.createSession(input)
            this.poolCheckout = pool.snapshotEpochs(poolKey)
            await this.executePrompt(coldSession, input)
            return
          }
          throw err
        }
      }
    }

    const coldSession = await this.createSession(input)
    await this.executePrompt(coldSession, input)
  }

  private async executePrompt(acpSession: AcpSession, input: HarnessStartInput): Promise<void> {
    const session = acpSession.activeSession
    // Kick the prompt off, then drain updates until the turn stops. On the
    // prompt-prefix fallback the instruction travels with the prompt; on
    // the config-option path the prompt is sent verbatim. Attachments travel
    // as ACP content blocks (see `buildPromptBlocks`): images as `image`
    // blocks when the agent advertises them, text files as embedded
    // `resource` blocks (or inline text), PDFs as the extracted text in the
    // same two forms, anything else as a reference line in the text — the
    // agent has no other way to read those bytes.
    // A cold session (turns === 0) knows nothing of earlier turns, so it gets
    // the full bounded handover; a warm session returning after another agent
    // ran gets only the compact delta since its last seen message.
    const handoverPrefix = acpSession.turns === 0 ? input.history : input.deltaHistory
    const text = handoverPrefix ? `${handoverPrefix}\n\n${input.text}` : input.text
    const promptText =
      input.planMode && this.diagnostics.planModeMechanism === 'prompt+guard'
        ? `${PLAN_MODE_PROMPT_PREFIX}${text}`
        : text
    this.promptInFlight = true
    const prompt = session.prompt(
      buildPromptBlocks(promptText, input.attachments, this.diagnostics.promptCapabilities),
    )
    prompt.catch(() => {
      // The update loop reports the failure (a rejected prompt also rejects
      // the active-session update queue).
    })

    for (;;) {
      const message = await this.raceStop(session.nextUpdate())
      if (!message) break
      if (message.kind === 'stop') {
        this.diagnostics.stopReason = message.stopReason
        break
      }
      this.handleUpdate(message.update)
      if (this.finished) break
    }

    // The prompt response is authoritative for the stop reason. Race it against
    // cancellation/exit too: after a forced cancel the agent may never settle
    // the request, and `start()` must not hang on it.
    const settledPrompt = prompt.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    const promptResult = await this.raceStop(settledPrompt)
    if (promptResult === null) {
      // The run stopped before the prompt settled (transport lost, agent
      // exited, …). A recorded failure is the run's error event — without
      // this the turn would end with a silent `done` even though the agent
      // never answered. No recorded failure means the stop was a cancel,
      // which reports no error (`start()` checks `cancelled` first).
      if (this.spawnFailure) throw this.spawnFailure
      return
    }
    if (!promptResult.ok) throw promptResult.error
    this.diagnostics.stopReason = promptResult.value.stopReason
    // The prompt response is where OpenCode actually puts the turn's
    // token counts (#54). Its `usage_update` carries only context
    // used/size and cost, so reading `_meta` there — the shape the fake
    // fixture invented — recorded zero tokens for every real run. The
    // field is an ACP draft the stable SDK types don't name, and the
    // SDK validates requests rather than responses, so it arrives
    // intact and gets read defensively here.
    this.noteUsage(usageFromPromptResponse(promptResult.value))
    acpSession.turns += 1
    this.cleanPromptCompletion = promptResult.value.stopReason !== 'cancelled'
    this.finish()
  }

  /** Await a protocol handshake step, bounded by a timeout and child failures. */
  private async handshake<T>(promise: Promise<T>, label: string): Promise<T> {
    const timeoutMs = this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    const timed = withTimeout(promise, timeoutMs, label)
    const result = await this.raceStop(timed)
    if (result === null) {
      throw this.spawnFailure ?? new Error(`cancelled during ${label}`)
    }
    return result
  }

  private recordInitialize(response: InitializeResponse): void {
    this.diagnostics.protocolVersion = response.protocolVersion
    this.diagnostics.agentInfo = response.agentInfo ?? null
    this.diagnostics.authMethods = response.authMethods?.length ?? 0
    this.diagnostics.sessionCapabilities.close = Boolean(
      response.agentCapabilities?.sessionCapabilities?.close,
    )
    const promptCapabilities = response.agentCapabilities?.promptCapabilities
    this.diagnostics.promptCapabilities = {
      image: Boolean(promptCapabilities?.image),
      audio: Boolean(promptCapabilities?.audio),
      embeddedContext: Boolean(promptCapabilities?.embeddedContext),
    }
  }

  /**
   * Select the run's model through the agent's `model` session config
   * option. Fails fast (the run reports an `error` event) when the agent
   * advertises no model selector or the requested value is not among its
   * options, so a stale or mistyped model never silently runs the default.
   */
  private async applyModel(
    connection: ClientConnection,
    session: ActiveSession,
    model: string,
  ): Promise<void> {
    const configOptions = session.newSessionResponse.configOptions ?? []
    const modelOption = configOptions.find(
      (option) => option.category === 'model' || option.id === 'model',
    )
    if (!modelOption || modelOption.type !== 'select') {
      throw new Error(
        `model selection is not supported by this agent (model "${model}" was requested)`,
      )
    }
    if (modelOption.currentValue === model) {
      this.diagnostics.model = model
      return
    }
    const values = flattenSessionConfigOptionValues(modelOption)
    if (values.length > 0 && !values.map((option) => option.value).includes(model)) {
      throw new Error(`model "${model}" is not available on this device`)
    }
    const response = await this.handshake(
      connection.agent.request('session/set_config_option', {
        sessionId: session.sessionId,
        configId: modelOption.id,
        value: model,
      }),
      'session/set_config_option',
    )
    const updated = (response.configOptions ?? []).find(
      (option) => option.id === modelOption.id,
    )
    if (updated && updated.type === 'select' && updated.currentValue !== model) {
      throw new Error(`the agent did not switch to model "${model}"`)
    }
    this.diagnostics.model = model
  }

  /** The model this run uses: the one applied, else the agent's own default. */
  private activeModel(session: ActiveSession | null): string | null {
    const option = (session?.newSessionResponse.configOptions ?? []).find(
      (candidate) => candidate.category === 'model' || candidate.id === 'model',
    )
    return (
      this.diagnostics.model ??
      (option?.type === 'select' && typeof option.currentValue === 'string' ? option.currentValue : null)
    )
  }

  /**
   * Verify the active session model against `options.allowedModels` (NEW-4).
   * Fails closed if the allowlist is active and the session's model is absent
   * or not permitted.
   */
  private assertAllowedModel(session: ActiveSession): void {
    const policy = {
      allowedModels: this.options.allowedModels,
      blockedModels: this.options.blockedModels,
    }
    if (!hasModelPolicyRestrictions(policy)) return
    const activeModel = this.activeModel(session)
    if (!activeModel) {
      throw new Error(
        'agent did not report an active model to verify against workspace model governance policy',
      )
    }
    if (!isModelAllowedByPolicy(activeModel, policy)) {
      throw new Error(`model "${activeModel}" is not allowed by workspace governance policy`)
    }
    this.diagnostics.model = activeModel
  }

  /**
   * Switch the run to the agent's `plan` mode through the `mode` session
   * config option — the same `session/set_config_option` mechanism as the
   * model picker. OpenCode advertises `mode` (category `mode`) with the
   * built-in Plan agent (`plan`) as one of its values; that agent is
   * read-only by construction (its permissions deny `edit` outside its own
   * plan directory, and its instructions say to plan, not implement).
   *
   * When the agent advertises no `mode` option, or no `plan` value, the run
   * does NOT fail: it falls back to the prompt prefix plus the server-side
   * guard in `handleUpdate`/`onPermissionRequest`, which block mutating
   * tools regardless of what the agent claims. The mechanism is recorded in
   * diagnostics so a run can say how plan mode was enforced. A refused
   * switch likewise falls back instead of failing the turn, for the same
   * reason — the guard still holds.
   */
  private async applyPlanMode(
    connection: ClientConnection,
    session: ActiveSession,
  ): Promise<void> {
    const configOptions = session.newSessionResponse.configOptions ?? []
    const modeOption = configOptions.find(
      (option) => option.category === 'mode' || option.id === 'mode',
    )
    if (!modeOption || modeOption.type !== 'select') {
      this.diagnostics.planModeMechanism = 'prompt+guard'
      return
    }
    const values = flattenSessionConfigOptionValues(modeOption)
    if (values.length > 0 && !values.map((option) => option.value).includes('plan')) {
      this.diagnostics.planModeMechanism = 'prompt+guard'
      return
    }
    if (modeOption.currentValue === 'plan') {
      this.diagnostics.planModeMechanism = 'config-option'
      return
    }
    const response = await this.handshake(
      connection.agent.request('session/set_config_option', {
        sessionId: session.sessionId,
        configId: modeOption.id,
        value: 'plan',
      }),
      'session/set_config_option',
    )
    const updated = (response.configOptions ?? []).find(
      (option) => option.id === modeOption.id,
    )
    if (updated && updated.type === 'select' && updated.currentValue !== 'plan') {
      this.diagnostics.planModeMechanism = 'prompt+guard'
      return
    }
    this.diagnostics.planModeMechanism = 'config-option'
  }

  /**
   * Claude, Codex, and Gemini start in whatever permission mode the computer's own
   * settings name, which can be one that never asks. Put them in the asking one,
   * or their plan mode, before the first prompt, so the hub's approval settings
   * decide. A read-only sandbox plans too. Fails the turn when that is refused.
   */
  private async applyOwnerMode(
    connection: ClientConnection,
    session: ActiveSession,
    planMode: boolean,
  ): Promise<void> {
    const readOnly = planMode || this.options.deviceSandboxMode === 'read-only'
    if (this.options.harness === 'gemini') {
      const configOptions = session.newSessionResponse.configOptions ?? []
      const modeOption = configOptions.find(
        (candidate) => candidate.category === 'mode' || candidate.id === 'mode',
      )
      if (!modeOption || modeOption.type !== 'select') {
        if (readOnly) await this.applyPlanMode(connection, session)
        return
      }
      const target = readOnly ? 'plan' : 'default'
      const values = flattenSessionConfigOptionValues(modeOption).map((v) => v.value)
      if (values.length > 0 && !values.includes(target)) {
        if (readOnly) await this.applyPlanMode(connection, session)
        return
      }
      if (modeOption.currentValue === target) {
        if (planMode) this.diagnostics.planModeMechanism = 'config-option'
        return
      }
      const response = await this.handshake(
        connection.agent.request('session/set_config_option', {
          sessionId: session.sessionId,
          configId: modeOption.id,
          value: target,
        }),
        'session/set_config_option',
      )
      const updated = (response.configOptions ?? []).find((candidate) => candidate.id === modeOption.id)
      if (updated?.type !== 'select' || updated.currentValue !== target) {
        if (readOnly) {
          this.diagnostics.planModeMechanism = 'prompt+guard'
          return
        }
        throw new Error(
          `the agent could not be set to ask before acting (${modeOption.id}=${target}), so nothing was sent to it`,
        )
      }
      if (planMode) this.diagnostics.planModeMechanism = 'config-option'
      return
    }
    const wanted: [string, string][] =
      this.options.harness === 'claude'
        ? [['mode', readOnly ? 'plan' : 'default']]
        : [['mode', 'read-only'], ['collaboration_mode', readOnly ? 'plan' : 'default']]
    let options = session.newSessionResponse.configOptions ?? []
    for (const [configId, value] of wanted) {
      const option = options.find((candidate) => candidate.id === configId)
      if (option?.type === 'select' && option.currentValue === value) continue
      const refused = new Error(
        `the agent could not be set to ask before acting (${configId}=${value}), so nothing was sent to it`,
      )
      if (option?.type !== 'select') throw refused
      const response = await this.handshake(
        connection.agent.request('session/set_config_option', { sessionId: session.sessionId, configId, value }),
        'session/set_config_option',
      )
      options = response.configOptions ?? []
      const updated = options.find((candidate) => candidate.id === configId)
      if (updated?.type !== 'select' || updated.currentValue !== value) throw refused
    }
    if (planMode) this.diagnostics.planModeMechanism = 'config-option'
  }

  /** Apply thinking effort via the agent's advertised ACP selector (nearest match, best-effort). */
  private async applyEffort(
    connection: ClientConnection,
    session: ActiveSession,
    effort: PromptEffort,
  ): Promise<void> {
    this.diagnostics.effort = effort
    this.diagnostics.appliedEffort = null
    const configOptions = session.newSessionResponse.configOptions ?? []
    const effortOption = configOptions.find(
      (option) =>
        option.category === 'thought_level' ||
        option.id === 'thought_level' ||
        option.id === 'effort' ||
        option.id === 'reasoning_effort' ||
        option.id === 'thinking_effort',
    )
    if (!effortOption || effortOption.type !== 'select') return
    const matched = pickAdvertisedEffort(effort, flattenSessionConfigOptionValues(effortOption))
    if (!matched) return
    if (effortOption.currentValue === matched.value) {
      this.diagnostics.appliedEffort = matched.value
      return
    }
    try {
      await this.handshake(
        connection.agent.request('session/set_config_option', {
          sessionId: session.sessionId,
          configId: effortOption.id,
          value: matched.value,
        }),
        'session/set_config_option',
      )
      this.diagnostics.appliedEffort = matched.value
    } catch {
      /* best-effort: prompt guidance still applies without breaking providers */
    }
  }

  // -- ACP callbacks ------------------------------------------------------

  private onElicitation(params: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    const timeoutMs = this.options.questionTimeoutMs
    if (this.finished || this.cancelled) return Promise.resolve({ action: 'cancel' })
    const parsed =
      timeoutMs !== undefined && params.mode === 'form' && 'requestedSchema' in params
        ? parseQuestions(params.requestedSchema)
        : []
    if (parsed.length === 0) return Promise.resolve({ action: 'decline' })

    const id = `question-${++this.questionSeq}`
    const answer = new Promise<CreateElicitationResponse>((resolve) => {
      // An empty accept, not a decline: OpenCode ends the whole turn on a decline.
      const timer = setTimeout(
        () => this.settleQuestion(id, 'expired', { action: 'accept', content: {} }),
        timeoutMs,
      )
      timer.unref?.()
      this.questions.set(id, { parsed, timer, resolve })
    })
    this.emitEvent({
      type: 'question.request',
      id,
      questions: parsed.map(({ type: _type, customKey: _customKey, ...question }) => question),
      expiresAt: new Date(Date.now() + (timeoutMs ?? 0)).toISOString(),
    })
    return answer
  }

  private settleQuestion(id: string, outcome: QuestionOutcome, response: CreateElicitationResponse): void {
    const question = this.questions.get(id)
    if (!question) return
    this.questions.delete(id)
    clearTimeout(question.timer)
    this.emitEvent({ type: 'question.resolved', id, outcome })
    question.resolve(response)
  }

  private cancelQuestions(): void {
    for (const id of [...this.questions.keys()]) this.settleQuestion(id, 'cancelled', { action: 'cancel' })
  }

  private async onPermissionRequest(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    if (this.finished || this.cancelled) {
      return { outcome: { outcome: 'cancelled' } }
    }
    const requestId = `perm-${++this.permissionSeq}`
    this.diagnostics.permissionRequests += 1
    const toolCall = params.toolCall
    const toolNameVerified =
      typeof toolCall.name === 'string' && toolCall.name.trim().length > 0
    const tool = toolNameVerified ? toolCall.name! : toolCall.title ?? 'tool'
    const options = params.options.map((option) => ({ id: option.optionId, label: option.name }))

    // Plan mode never lets an unrecognized tool run, even if the tool-call guard
    // missed it (an agent may request permission without a prior update).
    // Check `toolCall.name` only — never `toolCall.title`, since titles are
    // prose an agent can shape to match a read-only tool name.
    // Answer as cancelled without showing the request: there is nothing for
    // the user to decide, and the agent reports the denial in its reply.
    if (
      this.diagnostics.planMode &&
      (!toolCall.name ||
        !isPlanModeToolAllowed(toolCall.name, { desktopMcpAttached: this.desktopMcpAttached }))
    ) {
      this.diagnostics.planModeBlocked += 1
      // Claude hands over its plan in the call that asks to start on it, not in its reply.
      const plan = toolCall.name === 'ExitPlanMode' ? asRecord(toolCall.rawInput).plan : undefined
      if (this.options.harness === 'claude' && typeof plan === 'string') {
        this.emitEvent({ type: 'message.delta', text: plan })
      }
      return { outcome: { outcome: 'cancelled' } }
    }

    const approvalMode: ConversationApprovalMode = this.options.approvalMode ?? 'ask'
    const deviceSandboxMode: DeviceSandboxMode = this.options.deviceSandboxMode ?? 'none'
    let allowAutoApproveUnsandboxed = this.options.allowAutoApproveUnsandboxed ?? true
    if (
      allowAutoApproveUnsandboxed &&
      deviceSandboxMode === 'none' &&
      (approvalMode === 'auto_all' || approvalMode === 'auto_edits') &&
      this.options.isAutoApproveUnsandboxedAllowed
    ) {
      try {
        allowAutoApproveUnsandboxed = Boolean(await this.options.isAutoApproveUnsandboxedAllowed())
      } catch {
        // Fail closed when the live governance check cannot confirm permission.
        allowAutoApproveUnsandboxed = false
      }
      if (this.finished || this.cancelled) {
        return { outcome: { outcome: 'cancelled' } }
      }
    }
    const isReadOnlyTool = Boolean(
      toolCall.name &&
        isPlanModeToolAllowed(toolCall.name, { desktopMcpAttached: this.desktopMcpAttached }),
    )

    // The hub's own desktop tools don't get a second card here. The hub
    // asks in the call path itself, once per run, with the first action
    // in view; answering allow-once now is what lets the call reach that
    // gate. A lookalike name, a run that never attached the server, or
    // a harness with no allow-once option all fall through to the
    // ordinary card below. Plan mode already had its say above, and a
    // read-only sandbox still denies mutating tools below.
    if (deviceSandboxMode !== 'read-only' || isReadOnlyTool) {
      const hubDesktopOption = hubDesktopAllowOnceOption(toolCall.name, params.options, {
        desktopMcpAttached: this.desktopMcpAttached,
      })
      if (hubDesktopOption) {
        return { outcome: { outcome: 'selected', optionId: hubDesktopOption } }
      }
    }

    // Consult the hub's sandbox + conversation approval policy before prompting.
    // Plan mode already ran above, and read-only sandboxes deny mutating tools
    // here as defense-in-depth even when approvalMode is `auto_all`. Hub GUI
    // tools are never silently auto-approved.
    const isHubGuiTool = isHubGuiToolName(toolCall.name) || isHubGuiToolName(toolCall.title)
    const approvalDecision = resolveEffectiveApprovalDecision({
      approvalMode,
      planMode: this.diagnostics.planMode,
      deviceSandboxMode,
      allowAutoApproveUnsandboxed,
      toolName: toolCall.name ?? undefined,
      isReadOnlyTool,
      isHubGuiTool,
      editInsideFolder: isEditInsideFolder(toolCall, this.acpSession?.cwd),
    })
    if (approvalDecision === 'deny_plan' || approvalDecision === 'deny_readonly') {
      if (approvalDecision === 'deny_plan') this.diagnostics.planModeBlocked += 1
      return { outcome: { outcome: 'cancelled' } }
    }
    if (approvalDecision === 'auto_approve') {
      const allowOnceOptionId = findAllowOnceOption(params.options)
      if (allowOnceOptionId) {
        this.emitEvent({
          type: 'permission.auto_approved',
          tool,
          toolCallId: toolCall.toolCallId,
          approvalMode,
          sandboxMode: deviceSandboxMode,
        })
        try {
          this.options.onAutoApprovedTool?.({
            tool,
            toolCallId: toolCall.toolCallId,
            mode: approvalMode,
            sandboxMode: deviceSandboxMode,
          })
        } catch {
          /* audit hook failures must never break the run */
        }
        return { outcome: { outcome: 'selected', optionId: allowOnceOptionId } }
      }
    }

    // Register the pending answer before emitting so a consumer that answers
    // synchronously from its event handler still resolves this request.
    const answer = new Promise<RequestPermissionResponse>((resolve) => {
      this.pending.set(requestId, {
        resolve: (optionId: string) => {
          const outcome: RequestPermissionOutcome =
            optionId === CANCEL_OPTION ? { outcome: 'cancelled' } : { outcome: 'selected', optionId }
          resolve({ outcome })
        },
      })
    })

    // The raw input travels with the request so the UI can render what the
    // agent wants to do — for an edit, the diff it proposes — before the
    // user answers. Accept (allow once) / Reject (reject) are just answers
    // to this same request; the agent only executes on an allow.
    this.emitEvent({
      type: 'permission.request',
      id: requestId,
      tool,
      options,
      toolCallId: toolCall.toolCallId,
      args: toolCall.rawInput ?? this.changes.get(toolCall.toolCallId)?.args ?? {},
      toolNameVerified,
    })
    if (this.cancelled || this.finished) this.resolvePending(CANCEL_OPTION)
    return answer
  }

  /**
   * Fail the run if plan mode doesn't allow this tool, and say so.
   *
   * Honest about what a notification can and can't do. When the agent
   * asks permission, cancelling the request really does stop the
   * tool. When a device's OpenCode is configured to allow tools
   * without asking, `tool_call` is a report rather than a gate: the
   * hub learns the name as the call starts, and failing the run stops
   * the turn and tears the session down, but it can't promise the
   * tool did nothing first. That's why the error says the run was
   * stopped instead of claiming nothing was touched, and why the docs
   * and the picker don't promise that a device-config server won't
   * start. The agent's own plan mode, applied in `applyPlanMode`, is
   * the layer that keeps its built-in write tools off; this is the
   * backstop for everything else.
   */
  private refusePlanModeTool(name: string): boolean {
    // A cancelled turn is already stopping, and the update loop is
    // only still running to collect the usage the agent reports on
    // its way out. Failing here would signal the stop and throw that
    // usage away -- the ten-second cancel drain would end the moment
    // a late tool update arrived. Suppress the tool instead:
    // `emitEvent` already drops transcript events once cancelled, so
    // nothing reaches the chat either way.
    if (this.cancelled) return true
    // Claude and Codex enforce their own plan mode and report a tool before
    // deciding whether it may run; the permission request is where the hub says no.
    if (isOwnerAgent(this.options.harness ?? '')) return false
    const planModeActive = this.diagnostics.planMode
    const readOnlySandbox = this.options.deviceSandboxMode === 'read-only'
    if (!planModeActive && !readOnlySandbox) return false
    if (isPlanModeToolAllowed(name, { desktopMcpAttached: this.desktopMcpAttached })) return false
    if (planModeActive) {
      this.diagnostics.planModeBlocked += 1
    }
    // The name is agent-controlled and lands in the transcript and
    // the logs, so only a bounded, tool-shaped one is quoted back.
    // Anything else -- a descriptive title, control characters, a
    // megabyte of text -- gets the generic phrase instead.
    const shown = /^[A-Za-z0-9_.:/-]{1,80}$/.test(name.trim())
      ? name.trim()
      : 'a tool outside the read-only allowlist'
    if (planModeActive) {
      this.fail(
        new Error(
          `Plan mode is on: the agent tried to use "${shown}", which isn't one of the read and search tools plan mode allows, so the hub stopped the run. ` +
            'MCP tools are never on that list, including any from a server in this device\'s own OpenCode config. ' +
            'If this device lets tools run without asking first, the call may already have started before the hub heard about it, so check what it did. ' +
            'Turn plan mode off to allow edits and MCP tools, or ask the agent to propose the change in its reply instead.',
        ),
      )
    } else {
      this.fail(
        new Error(
          `Read-only sandbox is active on this device: the agent tried to use "${shown}", which isn't one of the read-only tools allowed in read-only sandbox mode, so the hub stopped the run. ` +
            'Switch the device to a workspace sandbox to allow file edits or mutating tools.',
        ),
      )
    }
    return true
  }

  private handleUpdate(update: SessionUpdate): void {
    // A finished compaction waits only for the context report that
    // may bracket it. Anything else arriving first means that report
    // isn't coming in time, so the ending goes out without numbers
    // rather than landing after text it preceded.
    if (
      this.pendingCompaction &&
      update.sessionUpdate !== 'usage_update' &&
      update.sessionUpdate !== 'compaction_update' &&
      update.sessionUpdate !== 'compaction_summary_chunk'
    ) {
      this.flushPendingCompaction()
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = textOf(update.content)
        if (text) {
          this.noteFirstOutput()
          this.emitEvent({ type: 'message.delta', text })
        }
        break
      }
      case 'agent_thought_chunk': {
        const text = textOf(update.content)
        if (text) {
          this.noteFirstOutput()
          this.emitEvent({ type: 'thinking.delta', text })
        }
        break
      }
      case 'tool_call': {
        const title = update.title
        const name = update.name ?? title
        // Plan mode checks only the real tool name, never the title: titles
        // are prose an agent can shape to imitate a read-only tool name.
        if (this.refusePlanModeTool(update.name ?? '')) break
        this.toolTitles.set(update.toolCallId, title)
        this.toolNames.set(update.toolCallId, name)
        if (update.name) this.verifiedToolNames.set(update.toolCallId, update.name)
        this.noteFirstOutput()
        const change = isOwnerAgent(this.options.harness ?? '') && !update.name ? changeArgs(update.content) : null
        if (change) {
          // Codex gives a file change as diffs alone. Named and argued like an
          // edit, so the card shows it and undo records the files first.
          this.changes.set(update.toolCallId, change)
          this.toolNames.set(update.toolCallId, change.name)
          this.emitEvent({ type: 'tool.call', id: update.toolCallId, name: change.name, args: change.args })
        } else if (hasToolArgs(update.rawInput)) {
          this.emitEvent({
            type: 'tool.call',
            id: update.toolCallId,
            name,
            args: update.rawInput,
          })
        } else {
          // Some agents (OpenCode) announce the call with an empty
          // rawInput, or just the working directory, and only send the arguments in a later
          // tool_call_update. Hold the event until the args arrive so
          // consumers (the transcript, checkpoint capture) see the real
          // call; the terminal update flushes it if they never do.
          this.toolArgsPending.add(update.toolCallId)
        }
        break
      }
      case 'tool_call_update': {
        // The guard reads updates too, not only announcements. An
        // agent may report a call for the first time in its terminal
        // update -- the code below synthesizes the call for exactly
        // that shape -- and a call announced under one name can be
        // updated under another. Checking only `tool_call` let both
        // through with the result in the transcript. Only a real tool
        // `name` (never `title`) may satisfy plan mode's read-only list.
        const updatedName = update.name ?? this.verifiedToolNames.get(update.toolCallId) ?? ''
        if (this.refusePlanModeTool(updatedName)) break
        if (update.title) this.toolTitles.set(update.toolCallId, update.title)
        if (update.name) {
          this.toolNames.set(update.toolCallId, update.name)
          this.verifiedToolNames.set(update.toolCallId, update.name)
        }
        if (this.toolArgsPending.has(update.toolCallId) && hasToolArgs(update.rawInput)) {
          this.toolArgsPending.delete(update.toolCallId)
          this.emitEvent({
            type: 'tool.call',
            id: update.toolCallId,
            name: this.toolNames.get(update.toolCallId) ?? this.toolTitles.get(update.toolCallId) ?? 'tool',
            args: update.rawInput,
          })
        }
        const status = update.status
        if (status !== 'completed' && status !== 'failed') break
        if (this.toolResults.has(update.toolCallId)) break
        this.toolResults.add(update.toolCallId)
        if (this.toolArgsPending.delete(update.toolCallId)) {
          this.emitEvent({
            type: 'tool.call',
            id: update.toolCallId,
            name: this.toolNames.get(update.toolCallId) ?? this.toolTitles.get(update.toolCallId) ?? 'tool',
            args: update.rawInput ?? {},
          })
        }
        if (!this.toolNames.has(update.toolCallId)) {
          // Some agents only report the terminal update; synthesize the call so
          // the UI never shows a result without a call.
          const title = this.toolTitles.get(update.toolCallId) ?? 'tool'
          const name = update.name ?? title
          this.toolNames.set(update.toolCallId, name)
          this.emitEvent({
            type: 'tool.call',
            id: update.toolCallId,
            name,
            args: update.rawInput ?? {},
          })
        }
        this.emitEvent({
          type: 'tool.result',
          id: update.toolCallId,
          ok: status === 'completed',
          result: toolResult(update.rawOutput, update.content),
        })
        break
      }
      case 'usage_update': {
        // Recorded even after a cancel (#54). `emitEvent` suppresses
        // everything once the turn is cancelled, which is right for
        // transcript events and wrong for accounting: OpenCode sends
        // its usage update just before the prompt response, so the
        // final counts of a cooperating cancelled turn arrive in
        // exactly the window the old code threw away.
        const report = this.usageOf(update)
        this.noteUsage(report)
        if (report.contextUsed > 0) {
          this.lastContextUsed = report.contextUsed
          // The bracketing report, when a compaction was waiting for
          // one: the ending goes out first, carrying both readings.
          this.flushPendingCompaction(report.contextUsed)
          this.emitEvent({
            type: 'context',
            used: report.contextUsed,
            ...(this.contextSize !== null ? { size: this.contextSize } : {}),
          })
        } else {
          this.flushPendingCompaction()
        }
        break
      }
      case 'compaction_update': {
        this.handleCompaction(update.compactionId, update.status)
        break
      }
      case 'compaction_summary_chunk':
        // The summary is the model's own working note. The hub
        // neither stores it nor shows it, so chunks are dropped here
        // rather than carried anywhere they'd need redacting later.
        break
      default:
        // Plans, modes, commands, notices and extension updates are ignored by
        // the MVP; they must never break a run.
        break
    }
  }

  /**
   * Read an ACP `usage_update`. The standard fields are context
   * used/size and cost; token splits only appear if an agent chooses
   * to put them in `_meta`, which OpenCode doesn't. Both are worth
   * keeping, because context is the one number a killed turn may have
   * reported before anyone asked it to stop.
   */
  private usageOf(update: UsageUpdate): KnownUsage {
    const meta = asRecord(update._meta)
    const reported =
      typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0 && update.size <= 100_000_000
        ? Math.floor(update.size)
        : null
    const model = this.activeModel(this.session)
    const size = isOwnerAgent(this.options.harness ?? '')
      ? reported
      : ((model !== null ? this.options.contextSizes?.[model] : undefined) ?? reportedContextSize(reported, model))
    this.diagnostics.contextWindowSize = size
    if (size !== null) this.contextSize = size
    return {
      ...tokenCountsFrom(asRecord(meta.usage), meta),
      contextUsed: nonNegativeInt(update.used),
    }
  }

  /**
   * Merge a usage report into what's known, keeping the largest value
   * seen for each token count and the latest context level.
   *
   * Largest rather than latest or summed, because the sources are
   * cumulative for the turn — each run is a fresh session — and they
   * arrive in no guaranteed order relative to each other. Summing
   * would double-count a turn that reported twice, which is what
   * persisting one row per update used to do; latest would let a
   * partial report erase a fuller one. An agent that reported per-call
   * deltas in `_meta` would be undercounted by this, and that's the
   * honest trade: OpenCode is the only harness, its documented shape
   * is cumulative, and guessing delta semantics would inflate real
   * quotas to cover a hypothetical.
   */
  private noteUsage(report: KnownUsage | null): void {
    if (!report) return
    if (!this.knownUsage) {
      this.knownUsage = { ...report }
      return
    }
    for (const key of [
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
    ] as const) {
      this.knownUsage[key] = Math.max(this.knownUsage[key], report[key])
    }
    // Context is the exception, because it's a level rather than a
    // total. A run that compacted ends smaller than its peak, and
    // keeping the largest reading would show a meter stuck at the
    // moment before the compaction — the one moment the meter most
    // needs to move. A report carrying no context at all (the prompt
    // response's token counts, usually) doesn't erase the level.
    if (report.contextUsed > 0) this.knownUsage.contextUsed = report.contextUsed
  }

  /**
   * One compaction upsert from the agent.
   *
   * The protocol fixes a compaction's position at its first
   * notification and patches it in place afterwards, so the same id
   * can arrive several times. The hub turns that into at most two
   * stream events — started, and ended once — because the chat wants
   * a live indicator and one transcript note, not a replay of the
   * agent's bookkeeping. Statuses outside the four the protocol
   * names are ignored rather than guessed at.
   */
  private handleCompaction(id: string, status: string): void {
    if (typeof id !== 'string' || id.length === 0 || id.length > 200) return
    if (this.compactionsEnded.has(id)) return
    if (status === 'in_progress') {
      if (this.compactionBefore.has(id)) return
      this.compactionBefore.set(id, this.lastContextUsed ?? undefined)
      this.emitEvent({ type: 'compaction', id, status: 'in_progress' })
      return
    }
    if (status === 'cancelled') {
      this.compactionsEnded.add(id)
      this.emitEvent({ type: 'compaction', id, status: 'cancelled' })
      return
    }
    if (status !== 'completed' && status !== 'failed') return
    this.compactionsEnded.add(id)
    // An earlier ending still waiting for its bracketing report goes
    // out first; two compactions can't share one report honestly.
    this.flushPendingCompaction()
    this.pendingCompaction = {
      id,
      status,
      before: this.compactionBefore.get(id) ?? this.lastContextUsed ?? undefined,
    }
  }

  /**
   * Send a waiting compaction ending, with numbers only when context
   * reports bracketed it on both sides.
   */
  private flushPendingCompaction(usedAfter?: number): void {
    const pending = this.pendingCompaction
    if (!pending) return
    this.pendingCompaction = null
    const bracketed = pending.before !== undefined && usedAfter !== undefined && usedAfter > 0
    try {
      // Not emitEvent, for the same reason usage isn't: a compaction
      // that finished just before a cancel or the terminal event
      // still happened, and the transcript should say so.
      this.emit?.({
        type: 'compaction',
        id: pending.id,
        status: pending.status,
        ...(bracketed ? { usedBefore: pending.before, usedAfter } : {}),
      })
    } catch {
      /* a broken consumer must not break the run */
    }
  }


  /**
   * Emit the turn's usage once, before whatever ends it (#54).
   *
   * One event at the end is what makes cancellation safe. A
   * cooperating agent reports its final counts between
   * `session/cancel` and its response, an unresponsive one gets
   * killed when the grace expires, and a crash leaves whatever arrived
   * before it — in each case the latest known counts are already here,
   * and `finish()` puts them in front of `done`, so the consumer's
   * write queue holds them before it releases the quota reservation.
   * The cost is live usage in the chat pane, which real OpenCode never
   * provided anyway: it reports once, at the end.
   *
   * A turn that reported nothing emits nothing. Estimating tokens
   * from transcript length would put invented numbers into a quota
   * somebody is billed against, so an agent that never reports and
   * has to be killed stays uncounted, and the docs say so.
   */
  private flushUsage(): void {
    // A compaction ending that never got its bracketing report still
    // goes out, without numbers, ahead of whatever ends the run.
    this.flushPendingCompaction()
    if (this.usageFlushed || !this.knownUsage) return
    this.usageFlushed = true
    const known = this.knownUsage
    if (
      known.inputTokens === 0 &&
      known.outputTokens === 0 &&
      known.cacheReadTokens === 0 &&
      known.cacheWriteTokens === 0 &&
      known.contextUsed === 0
    ) {
      return
    }
    const usage: Usage = {
      ...known,
      ...(this.contextSize !== null ? { contextSize: this.contextSize } : {}),
      durationMs: Math.max(0, Date.now() - this.startedAt),
      ttftMs: this.firstOutputAt === null ? 0 : Math.max(0, this.firstOutputAt - this.startedAt),
    }
    try {
      // Deliberately not emitEvent: that drops events for a cancelled
      // turn, and this is the one event a cancelled turn still owes.
      this.emit?.({ type: 'usage', usage })
    } catch {
      /* a broken consumer must not break the run */
    }
  }

  private noteFirstOutput(): void {
    if (this.firstOutputAt === null) this.firstOutputAt = Date.now()
  }

  // -- event plumbing -----------------------------------------------------

  private emitEvent(event: StreamEvent): void {
    if (this.finished || this.cancelled) return
    if (
      event.type === 'message.delta' ||
      event.type === 'thinking.delta' ||
      event.type === 'tool.call' ||
      event.type === 'tool.result' ||
      event.type === 'permission.request' ||
      event.type === 'permission.auto_approved' ||
      event.type === 'question.request' ||
      event.type === 'compaction'
    ) {
      this.emittedTurnOutput = true
    }
    try {
      this.emit?.(event)
    } catch {
      /* a broken consumer must not break the run */
    }
    this.armStallTimer()
  }

  /**
   * (Re)arm the no-output deadline. Every emitted event pushes the
   * deadline out; if it ever fires, the agent has gone completely
   * silent — a wedged device or model — and the run fails with a clear
   * reason instead of hanging forever.
   */
  private armStallTimer(): void {
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
    const timeoutMs = this.options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
    // Silence while the person is reading a question is not a stuck agent.
    if (!(timeoutMs > 0) || this.finished || this.cancelled || this.questions.size > 0) return
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null
      const silence =
        timeoutMs >= 90_000
          ? `${Math.round(timeoutMs / 60_000)} minutes`
          : `${Math.max(1, Math.round(timeoutMs / 1_000))} seconds`
      this.fail(
        new Error(
          `the agent produced no output for ${silence}, so the run was stopped — the device, model or agent may be stuck`,
        ),
      )
    }, timeoutMs)
    this.stallTimer.unref?.()
  }

  private finish(): void {
    if (this.finished) return
    this.finished = true
    this.flushUsage()
    if (this.cancelTimer) {
      clearTimeout(this.cancelTimer)
      this.cancelTimer = null
    }
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
    try {
      this.emit?.({ type: 'done' })
    } catch {
      /* a broken consumer must not break the run */
    }
    this.signalStop()
  }

  /** Record a fatal agent failure and unblock every pending wait. */
  private fail(err: unknown): void {
    if (!this.spawnFailure) this.spawnFailure = err
    this.signalStop()
  }

  private signalStop(): void {
    this.resolveStopSignal()
  }

  /** Race `promise` against the child/connection stopping or exiting. */
  private async raceStop<T>(promise: Promise<T>): Promise<T | null> {
    const settled = promise.then(
      (value: T) => ({ value }),
      (error: unknown) => ({ error }),
    )
    const stopped = this.stopSignal.then(() => null)
    const first = await Promise.race([settled, stopped])
    if (first === null) {
      // Keep a rejection from becoming unhandled when it arrives later.
      void settled
      return null
    }
    if ('error' in first) throw first.error
    return first.value
  }

  private resolvePending(optionId: string): void {
    for (const pending of this.pending.values()) pending.resolve(optionId)
    this.pending.clear()
  }

  // -- shutdown -----------------------------------------------------------

  private async shutdown(): Promise<void> {
    this.resolvePending(CANCEL_OPTION)
    this.cancelQuestions()
    this.detachSessionTurn?.()
    this.detachSessionTurn = null
    if (this.cancelTimer) {
      clearTimeout(this.cancelTimer)
      this.cancelTimer = null
    }
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
    if (!this.cancelled && !this.finished) this.finish()

    const acpSession = this.acpSession
    const pool = this.options.sessionPool
    const poolKey = this.options.sessionPoolKey
    const checkout = this.poolCheckout
    const canReturnToPool = Boolean(
      acpSession &&
        pool &&
        poolKey &&
        this.options.allowPoolReturn !== false &&
        this.cleanPromptCompletion &&
        !this.cancelled &&
        !this.spawnFailure &&
        acpSession.isAlive(),
    )

    if (canReturnToPool && acpSession && pool && poolKey) {
      await pool.release(poolKey, acpSession, checkout ?? undefined).catch(() => undefined)
    } else if (acpSession) {
      if (pool) {
        await pool.discard(acpSession, { skipSessionClose: this.cancelled }).catch(() => undefined)
      } else {
        await acpSession.dispose({ skipSessionClose: this.cancelled }).catch(() => undefined)
      }
    } else {
      await this.closeSessionBestEffort()
      const connection = this.connection
      this.connection = null
      try {
        connection?.close()
      } catch {
        /* already closed */
      }
      try {
        this.session?.dispose()
      } catch {
        /* already disposed */
      }
      this.session = null
      this.stopChild('SIGTERM')
    }

    this.acpSession = null
    this.prepared = null
    this.poolCheckout = null
    this.connection = null
    this.session = null
    this.process = null
    this.emit = null
  }

  /**
   * Ask the agent to release the ACP session when it advertised `session/close`
   * support. Best effort: errors and timeouts are ignored and never turn a
   * completed run into a failure.
   */
  private async closeSessionBestEffort(): Promise<void> {
    const session = this.session
    const connection = this.connection
    if (!session || !connection || this.sessionClosed || this.cancelled) return
    this.sessionClosed = true
    if (!this.diagnostics.sessionCapabilities.close) return
    const timeoutMs = this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
    try {
      await withTimeout(
        connection.agent.request('session/close', { sessionId: session.sessionId }),
        timeoutMs,
        'session/close',
      )
    } catch {
      /* the agent may already be gone; closing is best effort */
    }
  }

  /** SIGTERM, then SIGKILL if the agent ignores it. */
  private stopChild(signal: NodeJS.Signals): void {
    if (this.acpSession) {
      this.acpSession.stopChild(signal)
      return
    }
    const proc = this.process
    if (!proc) return
    try {
      proc.kill(signal)
    } catch {
      /* already gone */
    }
    if (this.killTimer === null) {
      this.killTimer = setTimeout(() => {
        this.killTimer = null
        try {
          proc.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      }, this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS)
      this.killTimer.unref?.()
    }
  }

  private describeError(err: unknown): string {
    return formatAcpError(err, {
      harness: this.options.harness ?? '',
      stderr: this.process?.stderrText() ?? '',
      exit: this.process?.exitInfo() ?? null,
    })
  }
}

// -- error formatting & redaction -----------------------------------------

const MAX_ACP_ERROR_DETAIL_CHARS = 400

const ACP_ERROR_SECRET_PATTERNS: readonly { pattern: RegExp; replacement: string }[] = [
  { pattern: /\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: '$1 [redacted]' },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[redacted]' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, replacement: '[redacted]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, replacement: '[redacted]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: '[redacted]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[redacted]' },
  { pattern: /\b(?:mhp|ovk)_[A-Za-z0-9_-]{12,}\b/g, replacement: '[redacted]' },
  {
    pattern:
      /(api[_-]?key|oauth[_-]?token|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password)("?[ \t]{0,4}[:=][ \t]{0,4}["']?)([^\s"',;}{]{8,})/gi,
    replacement: '$1$2[redacted]',
  },
]

const ACP_AUTH_ERROR_PATTERN =
  /\b(?:401|unauthenticated|unauthorized|auth|oauth|authenticate|authentication)\b|log ?in|sign ?in|not logged in|invalid api key|expired token/i

const GENERIC_JSONRPC_MESSAGES = new Set([
  '',
  'internal error',
  'server error',
  'invalid params',
  'invalid request',
  'method not found',
  'parse error',
  'request failed',
  'unknown error',
])

function collapseInlineWhitespace(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()
}

function clipAcpText(value: string, maxChars: number, fromTail = false): string {
  if (value.length <= maxChars) return value
  const budget = Math.max(0, maxChars - 3)
  return fromTail ? `...${value.slice(value.length - budget)}` : `${value.slice(0, budget)}...`
}

/** Scrub bearer tokens, provider API keys, and credential pairs from ACP error strings. */
export function redactAcpErrorText(raw: string): string {
  let out = raw
  for (const { pattern, replacement } of ACP_ERROR_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

function collectDetailStrings(value: unknown, depth: number, out: string[]): void {
  if (value === null || value === undefined) return
  if (typeof value === 'string') {
    const cleaned = collapseInlineWhitespace(value)
    if (cleaned) out.push(cleaned)
    return
  }
  if (depth <= 0 || typeof value !== 'object' || Array.isArray(value)) return
  const record = value as Record<string, unknown>
  const preferredKeys = ['details', 'detail', 'message', 'error', 'reason', 'description', 'stderr']
  for (const key of preferredKeys) {
    if (key in record) collectDetailStrings(record[key], depth - 1, out)
  }
}

/**
 * Safely extract a bounded, secret-redacted human-readable detail string from a
 * JSON-RPC `RequestError.data` payload (`string`, `{ details, message, error,
 * stderr }`, nested error object, or compact JSON fallback).
 */
export function extractRequestErrorDetail(
  data: unknown,
  maxChars = MAX_ACP_ERROR_DETAIL_CHARS,
): string | null {
  if (data === null || data === undefined) return null
  const collected: string[] = []
  collectDetailStrings(data, 2, collected)
  const unique: string[] = []
  for (const piece of collected) {
    const lower = piece.toLowerCase()
    if (unique.some((existing) => existing.toLowerCase().includes(lower))) continue
    unique.push(piece)
  }
  let raw = unique.join('; ')
  if (!raw) {
    try {
      const serialized = JSON.stringify(data)
      if (serialized && serialized !== '{}' && serialized !== '[]' && serialized !== 'null') {
        raw = collapseInlineWhitespace(serialized)
      }
    } catch {
      raw = collapseInlineWhitespace(String(data))
    }
  }
  if (!raw) return null
  return clipAcpText(redactAcpErrorText(raw), maxChars)
}

function isGenericJsonRpcMessage(message: string): boolean {
  let normalized = message.trim().toLowerCase()
  while (normalized.endsWith('.') || normalized.endsWith(':')) {
    normalized = normalized.slice(0, -1).trim()
  }
  return GENERIC_JSONRPC_MESSAGES.has(normalized)
}

export interface FormatAcpErrorContext {
  harness?: string
  stderr?: string | null
  exit?: { code: number | null; signal: NodeJS.Signals | null } | null
}

/**
 * Format an ACP run failure into a concise, secret-redacted, actionable user
 * error string, preserving `RequestError.data`, bounded stderr on generic or
 * synthetic errors, and owner-agent sign-in guidance.
 */
export function formatAcpError(err: unknown, context: FormatAcpErrorContext = {}): string {
  const rawMessage = err instanceof Error ? err.message : String(err)
  const message =
    clipAcpText(redactAcpErrorText(collapseInlineWhitespace(rawMessage)), MAX_ACP_ERROR_DETAIL_CHARS) ||
    'Unknown agent error'
  const fromAgent = err instanceof RequestError
  const detail = fromAgent ? extractRequestErrorDetail(err.data) : null

  const parts: string[] = []
  if (detail && !message.toLowerCase().includes(detail.toLowerCase())) {
    parts.push(`${message}: ${detail}`)
  } else {
    parts.push(message)
  }

  const rawStderr = collapseInlineWhitespace(context.stderr ?? '')
  const stderr = rawStderr ? clipAcpText(redactAcpErrorText(rawStderr), MAX_ACP_ERROR_DETAIL_CHARS, true) : ''
  const shouldIncludeStderr =
    Boolean(stderr) && (!fromAgent || !detail || isGenericJsonRpcMessage(message))
  if (shouldIncludeStderr) {
    const alreadyShown =
      message.toLowerCase().includes(stderr.toLowerCase()) ||
      Boolean(detail && detail.toLowerCase().includes(stderr.toLowerCase()))
    if (!alreadyShown) {
      parts.push(`agent stderr: ${stderr}`)
    }
  }

  const harness = context.harness ?? ''
  const combinedForAuth = [message, detail ?? '', stderr].filter(Boolean).join('\n')
  // The sign-in is the CLI's own; MoreHelm neither offers one nor sees it.
  if (isOwnerAgent(harness) && ACP_AUTH_ERROR_PATTERN.test(combinedForAuth)) {
    parts.push(`Run "${OWNER_AGENTS[harness].signIn}" in a terminal on that computer and sign in.`)
  }

  if (!fromAgent) {
    const exit = context.exit ?? null
    if (exit && (exit.code !== null || exit.signal !== null)) {
      parts.push(`agent exit code ${exit.code ?? 'null'}, signal ${exit.signal ?? 'none'}`)
    }
  }

  return parts.join('; ')
}

// -- helpers --------------------------------------------------------------

/**
 * Flat `{value, name}` list out of a select config option. Options may be
 * grouped (`{group, name, options: [...]}`); groups are flattened in order.
 */
export function flattenSessionConfigOptionValues(
  option: SessionConfigOption,
): SessionConfigSelectOption[] {
  if (option.type !== 'select') return []
  const flat: SessionConfigSelectOption[] = []
  for (const entry of option.options ?? []) {
    if ('value' in entry) flat.push(entry)
    else if ('options' in entry && Array.isArray(entry.options)) flat.push(...entry.options)
  }
  return flat
}

/** Text of a content block, or '' when it carries no text. */
/** The diffs of a tool call as the arguments of an `edit`, or of a `patch` for several files. */
function changeArgs(content: unknown): { name: string; args: Record<string, unknown> } | null {
  const diffs = (Array.isArray(content) ? content : []).map(asRecord).filter((block) => block.type === 'diff')
  const [first] = diffs
  if (!first) return null
  if (diffs.length === 1) {
    return { name: 'edit', args: { filePath: first.path, oldString: first.oldText ?? '', newString: first.newText ?? '' } }
  }
  const patchText = diffs
    .map((diff) => `*** ${diff.oldText == null ? 'Add' : 'Update'} File: ${String(diff.path)}`)
    .join('\n')
  return { name: 'patch', args: { patchText } }
}

/** True when an ACP `rawInput` actually carries arguments. */
function hasToolArgs(rawInput: unknown): rawInput is Record<string, unknown> {
  return (
    rawInput !== null &&
    typeof rawInput === 'object' &&
    !Array.isArray(rawInput) &&
    Object.keys(rawInput as Record<string, unknown>).some((key) => key !== 'cwd')
  )
}

/**
 * A finished call's result. OpenCode 2 keeps only metadata in `rawOutput` and
 * sends the text in `content`, so that text is added as `output`.
 */
function toolResult(rawOutput: unknown, content: readonly ToolCallContent[] | null | undefined): unknown {
  const text = (content ?? [])
    .map((item) => (item.type === 'content' ? textOf(item.content) : ''))
    .filter(Boolean)
    .map((block) => block.replace(/\n$/, ''))
    .join('\n')
  if (!text) return rawOutput ?? null
  if (rawOutput === null || rawOutput === undefined) return { output: text }
  if (typeof rawOutput !== 'object' || Array.isArray(rawOutput) || 'output' in rawOutput) return rawOutput
  return { ...rawOutput, output: text }
}

function textOf(block: ContentBlock): string {
  return block.type === 'text' ? block.text : ''
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** First finite integer found under one of `keys`, clamped to >= 0. */
function intFrom(record: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return nonNegativeInt(value)
    // Some agents serialize counts as strings; a plain decimal is unambiguous.
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return nonNegativeInt(Number(value))
  }
  return 0
}

function nonNegativeInt(value: unknown): number {
  const n = typeof value === 'number' ? Math.trunc(value) : 0
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** Token counts a turn is known to have spent, before timing is added. */
export interface KnownUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  contextUsed: number
}

/**
 * Read token splits out of whichever record carries them, accepting
 * the spellings agents actually use.
 *
 * OpenCode's draft-RFD shape is `inputTokens` / `outputTokens` /
 * `totalTokens` with optional `thoughtTokens`, `cachedReadTokens` and
 * `cachedWriteTokens`; other agents and provider passthroughs use
 * snake_case or the OpenAI prompt/completion names. Real OpenCode
 * payloads couldn't be captured while fixing #54 — the shape here
 * comes from OpenCode's own ACP documentation and the SDK's unstable
 * schema — so the parser stays tolerant rather than exact, and a
 * report it can't make sense of yields zeros instead of throwing
 * inside a run.
 *
 * Two judgements are worth naming. Thought tokens aren't added to
 * output, because the RFD counts them inside it and adding would
 * double-charge reasoning models. A report carrying only a total
 * puts that total in input, since the quota sums input and output and
 * a turn known to have spent tokens shouldn't record as free.
 */
export function tokenCountsFrom(...records: Record<string, unknown>[]): Omit<KnownUsage, 'contextUsed'> {
  const pick = (keys: string[]) => {
    for (const record of records) {
      const value = intFrom(record, keys)
      if (value > 0) return value
    }
    return 0
  }
  let inputTokens = pick(['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens'])
  const outputTokens = pick(['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens'])
  if (inputTokens === 0 && outputTokens === 0) {
    inputTokens = pick(['totalTokens', 'total_tokens', 'total'])
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: pick([
      'cachedReadTokens',
      'cacheReadTokens',
      'cached_read_tokens',
      'cache_read_tokens',
      'cacheReadInputTokens',
    ]),
    cacheWriteTokens: pick([
      'cachedWriteTokens',
      'cacheWriteTokens',
      'cached_write_tokens',
      'cache_write_tokens',
      'cacheCreationInputTokens',
    ]),
  }
}

/**
 * Token counts from a `session/prompt` response, wherever the agent
 * put them: the draft `usage` field OpenCode documents, or `_meta`
 * for agents that won't send a field the stable schema doesn't name.
 * Null when the response carries neither.
 */
export function usageFromPromptResponse(response: unknown): KnownUsage | null {
  const record = asRecord(response)
  const meta = asRecord(record._meta)
  const sources = [asRecord(record.usage), asRecord(meta.usage), meta]
  if (sources.every((source) => Object.keys(source).length === 0)) return null
  const counts = tokenCountsFrom(...sources)
  const contextUsed = Math.max(
    ...sources.map((source) => intFrom(source, ['contextUsed', 'context_used', 'used'])),
  )
  if (
    counts.inputTokens === 0 &&
    counts.outputTokens === 0 &&
    counts.cacheReadTokens === 0 &&
    counts.cacheWriteTokens === 0 &&
    contextUsed === 0
  ) {
    return null
  }
  return { ...counts, contextUsed }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`))
    }, ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function toWritable(stream: Writable): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        stream.write(chunk, (err?: Error | null) => (err ? reject(err) : resolve()))
      })
    },
    close() {
      stream.end()
    },
    abort() {
      stream.destroy?.()
    },
  })
}

export function toReadable(stream: Readable): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      stream.on('data', (chunk: Buffer | string) => {
        try {
          controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : new Uint8Array(chunk))
        } catch {
          /* controller already closed */
        }
      })
      stream.on('end', () => {
        try {
          controller.close()
        } catch {
          /* already closed */
        }
      })
      stream.on('error', (err) => {
        try {
          controller.error(err)
        } catch {
          /* already errored */
        }
      })
    },
    cancel() {
      stream.destroy?.()
    },
  })
}
