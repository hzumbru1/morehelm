/**
 * Hub-side node sandbox policy validation and conversation tool auto-approval
 * decision logic (schema v56).
 *
 * Pure, fail-closed helpers shared by the device registry routes, conversation
 * routes, chat execution enforcement, and `AcpHarness`.
 */
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import type {
  ConversationApprovalMode,
  DeviceSandboxBackend,
  DeviceSandboxMode,
  DeviceSandboxNetwork,
  DeviceSandboxPolicy,
} from '@morehelm/shared'
import { BadRequestError } from './tenancy.js'

export const DEVICE_SANDBOX_MODES: readonly DeviceSandboxMode[] = [
  'none',
  'read-only',
  'workspace',
] as const

export const DEVICE_SANDBOX_BACKENDS: readonly DeviceSandboxBackend[] = [
  'auto',
  'container',
  'os-native',
] as const

export const DEVICE_SANDBOX_NETWORKS: readonly DeviceSandboxNetwork[] = [
  'none',
  'allowlist',
  'full',
] as const

export const CONVERSATION_APPROVAL_MODES: readonly ConversationApprovalMode[] = [
  'ask',
  'auto_edits',
  'auto_sandbox',
  'auto_all',
] as const

export const DEFAULT_DEVICE_SANDBOX_POLICY: Readonly<DeviceSandboxPolicy> = Object.freeze({
  mode: 'none',
  backend: 'auto',
  network: 'none',
})

/** Standard 403 message when workspace governance requires a sandboxed device. */
export const SANDBOX_REQUIRED_ERROR =
  'Organization policy requires a sandboxed device; configure a workspace or read-only sandbox on this device.'

/**
 * Effective runtime sandbox mode for a device row.
 *
 * `kind: 'local'` executes directly on the hub host with zero OS/container
 * isolation, so it is ALWAYS forced to `'none'` at runtime regardless of any
 * stored `sandbox_mode` value.
 */
export function effectiveDeviceSandboxMode(
  device: { kind?: string | null; sandbox_mode?: string | null } | null | undefined,
): DeviceSandboxMode {
  if (!device || device.kind === 'local') return 'none'
  if (device.sandbox_mode === 'read-only' || device.sandbox_mode === 'workspace') {
    return device.sandbox_mode
  }
  return 'none'
}

const MAX_WORKSPACE_ROOT_LENGTH = 1024

/** ASCII control characters (0x00–0x1f, 0x7f) and Unicode line separators. */
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f\u2028\u2029]/

/** Windows absolute drive path prefix (`C:\...` or `C:/...`). */
const WINDOWS_DRIVE_ABS_RE = /^([A-Za-z]):[\\/]/

/**
 * Validate and normalize a device sandbox workspace root path.
 *
 * Rejects empty strings, control characters/newlines, relative paths, `~` home
 * references, `..` traversal segments, UNC/device prefixes, filesystem roots
 * (`/` or `C:\` / `C:/`), and bare home directories (`/Users/<name>`,
 * `/home/<name>`, `C:\Users\<name>`, `/root`, or the current host `homedir()`).
 */
export function validateSandboxWorkspaceRoot(raw: string): string {
  if (typeof raw !== 'string') {
    throw new BadRequestError('sandbox workspaceRoot must be a string')
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new BadRequestError('sandbox workspaceRoot must not contain control characters or newlines')
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new BadRequestError('sandbox workspaceRoot is required')
  }
  if (trimmed.length > MAX_WORKSPACE_ROOT_LENGTH) {
    throw new BadRequestError(
      `sandbox workspaceRoot must be ${MAX_WORKSPACE_ROOT_LENGTH} characters or fewer`,
    )
  }
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw new BadRequestError(
      'sandbox workspaceRoot must be an explicit absolute project directory, not "~"',
    )
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) {
    throw new BadRequestError('sandbox workspaceRoot must be a local absolute path')
  }

  // Reject any `..` traversal segment regardless of separator style.
  const rawSegments = trimmed.split(/[\\/]/)
  if (rawSegments.includes('..')) {
    throw new BadRequestError('sandbox workspaceRoot must not contain ".." path traversal segments')
  }

  const winMatch = WINDOWS_DRIVE_ABS_RE.exec(trimmed)
  if (winMatch) {
    const drive = winMatch[1]!.toUpperCase()
    const parts = trimmed
      .slice(2)
      .split(/[\\/]/)
      .filter((segment) => segment.length > 0 && segment !== '.')
    if (parts.length === 0) {
      throw new BadRequestError('sandbox workspaceRoot cannot be a filesystem root')
    }
    const firstLower = parts[0]!.toLowerCase()
    if (firstLower === 'users' && parts.length <= 2) {
      throw new BadRequestError(
        'sandbox workspaceRoot cannot be a bare home directory; choose a dedicated workspace subfolder',
      )
    }
    const normalized = `${drive}:\\${parts.join('\\')}`
    const envProfile = process.env.USERPROFILE?.trim()
    if (envProfile && WINDOWS_DRIVE_ABS_RE.test(envProfile)) {
      const profileParts = envProfile
        .slice(2)
        .split(/[\\/]/)
        .filter((segment) => segment.length > 0 && segment !== '.')
      const normalizedProfile = `${envProfile[0]!.toUpperCase()}:\\${profileParts.join('\\')}`
      if (normalized.toLowerCase() === normalizedProfile.toLowerCase()) {
        throw new BadRequestError(
          'sandbox workspaceRoot cannot be a bare home directory; choose a dedicated workspace subfolder',
        )
      }
    }
    return normalized
  }

  if (!trimmed.startsWith('/')) {
    throw new BadRequestError('sandbox workspaceRoot must be an absolute path')
  }

  const parts = trimmed
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
  if (parts.length === 0) {
    throw new BadRequestError('sandbox workspaceRoot cannot be the filesystem root "/"')
  }
  const firstLower = parts[0]!.toLowerCase()
  if (firstLower === 'root' && parts.length === 1) {
    throw new BadRequestError(
      'sandbox workspaceRoot cannot be the bare home directory "/root"; choose a dedicated workspace subfolder',
    )
  }
  if ((firstLower === 'users' || firstLower === 'home') && parts.length <= 2) {
    throw new BadRequestError(
      'sandbox workspaceRoot cannot be a bare home directory; choose a dedicated workspace subfolder',
    )
  }
  const normalized = `/${parts.join('/')}`
  const hostHome = normalizePosixPath(homedir())
  if (hostHome && normalized === hostHome) {
    throw new BadRequestError(
      'sandbox workspaceRoot cannot be a bare home directory; choose a dedicated workspace subfolder',
    )
  }
  return normalized
}

function normalizePosixPath(value: string): string | null {
  if (!value || !value.startsWith('/')) return null
  const parts = value
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.')
  if (parts.length === 0) return '/'
  return `/${parts.join('/')}`
}

/**
 * Parse and validate a `DeviceSandboxPolicy` payload from a device API request.
 *
 * - `mode`: required (`'none' | 'read-only' | 'workspace'`)
 * - `backend`: optional, defaults to `'auto'` (`'auto' | 'container' | 'os-native'`)
 * - `network`: optional, defaults to `'none'` (`'none' | 'allowlist' | 'full'`)
 * - `workspaceRoot`: required and validated via {@link validateSandboxWorkspaceRoot}
 *   whenever `mode !== 'none'`; optional and stripped when `mode === 'none'`.
 */
export function parseDeviceSandboxPolicy(raw: unknown): DeviceSandboxPolicy {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestError('sandbox must be an object')
  }
  const rec = raw as Record<string, unknown>

  if (
    typeof rec.mode !== 'string' ||
    !DEVICE_SANDBOX_MODES.includes(rec.mode as DeviceSandboxMode)
  ) {
    throw new BadRequestError(
      `sandbox.mode must be one of: ${DEVICE_SANDBOX_MODES.join(', ')}`,
    )
  }
  const mode = rec.mode as DeviceSandboxMode

  let backend: DeviceSandboxBackend = 'auto'
  if (rec.backend !== undefined) {
    if (
      typeof rec.backend !== 'string' ||
      !DEVICE_SANDBOX_BACKENDS.includes(rec.backend as DeviceSandboxBackend)
    ) {
      throw new BadRequestError(
        `sandbox.backend must be one of: ${DEVICE_SANDBOX_BACKENDS.join(', ')}`,
      )
    }
    backend = rec.backend as DeviceSandboxBackend
  }

  let network: DeviceSandboxNetwork = 'none'
  if (rec.network !== undefined) {
    if (
      typeof rec.network !== 'string' ||
      !DEVICE_SANDBOX_NETWORKS.includes(rec.network as DeviceSandboxNetwork)
    ) {
      throw new BadRequestError(
        `sandbox.network must be one of: ${DEVICE_SANDBOX_NETWORKS.join(', ')}`,
      )
    }
    network = rec.network as DeviceSandboxNetwork
  }

  if (mode === 'none') {
    if (
      rec.workspaceRoot !== undefined &&
      rec.workspaceRoot !== null &&
      typeof rec.workspaceRoot !== 'string'
    ) {
      throw new BadRequestError('sandbox.workspaceRoot must be a string')
    }
    return { mode, backend, network }
  }

  if (network === 'allowlist') {
    throw new BadRequestError(
      "Network allowlist mode is not yet enforced; choose 'none' or 'full'.",
    )
  }

  if (typeof rec.workspaceRoot !== 'string') {
    throw new BadRequestError(
      'sandbox.workspaceRoot is required when sandbox.mode is "read-only" or "workspace"',
    )
  }
  const workspaceRoot = validateSandboxWorkspaceRoot(rec.workspaceRoot)
  return { mode, backend, network, workspaceRoot }
}

/** Parse and validate a `ConversationApprovalMode` value. */
export function parseConversationApprovalMode(raw: unknown): ConversationApprovalMode {
  if (
    typeof raw !== 'string' ||
    !CONVERSATION_APPROVAL_MODES.includes(raw as ConversationApprovalMode)
  ) {
    throw new BadRequestError(
      `approvalMode must be one of: ${CONVERSATION_APPROVAL_MODES.join(', ')}`,
    )
  }
  return raw as ConversationApprovalMode
}

/** A stored approval mode; anything unknown asks. */
export function storedApprovalMode(raw: string | null | undefined): ConversationApprovalMode {
  return CONVERSATION_APPROVAL_MODES.find((mode) => mode === raw) ?? 'ask'
}

/** Agent tools that only change files, by their exact name. */
// The capitalised pair is how Claude names them.
const FILE_EDIT_TOOLS = new Set(['edit', 'write', 'patch', 'apply_patch', 'Edit', 'Write'])

/**
 * Whether a permission request is for editing files inside the chat's folder,
 * which is all "Accept edits" may approve. Every path the call names has to be
 * inside; no path, or one that cannot be placed, means no.
 *
 * Paths are compared as text because the files may be on another computer, so
 * a symlink inside the folder can still lead out of it.
 */
export function isEditInsideFolder(
  call: {
    name?: string | null
    rawInput?: unknown
    locations?: readonly { path: string }[] | null
  },
  folder: string | null | undefined,
): boolean {
  if (!call.name || !FILE_EDIT_TOOLS.has(call.name) || !folder) return false
  let root: string
  try {
    // The same rule as a sandbox root: a real folder, not a home directory or a whole disk.
    root = validateSandboxWorkspaceRoot(folder)
  } catch {
    return false
  }
  const input = (typeof call.rawInput === 'object' && call.rawInput !== null ? call.rawInput : {}) as Record<
    string,
    unknown
  >
  const files: unknown[] = ['path', 'filePath', 'file_path', 'file'].filter((key) => key in input).map((key) => input[key])
  if ('patchText' in input) {
    const named = [
      ...String(input.patchText).matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm),
    ].map((match) => match[1]!.trim())
    if (named.length === 0) return false
    files.push(...named)
  }
  if (files.length === 0) return false
  files.push(...(call.locations ?? []).map((location) => location.path))

  const paths = WINDOWS_DRIVE_ABS_RE.test(root) ? win32 : posix
  return files.every((file) => {
    if (typeof file !== 'string' || !file.trim() || CONTROL_CHAR_RE.test(file) || file.startsWith('~')) return false
    const relative = paths.relative(root, paths.resolve(root, file))
    if (!relative || paths.isAbsolute(relative)) return false
    const parts = relative.toLowerCase().split(paths.sep)
    if (parts[0] === '..') return false
    // These decide what runs on a commit, and what the agent may do without asking.
    return !parts.some((part) => part === '.git' || part === '.opencode' || part === '.claude' || part === '.codex') && !/^(opencode\.jsonc?|\.mcp\.json)$/.test(parts.at(-1)!)
  })
}

/** Build a clean `DeviceSandboxPolicy` from database device columns (with safe defaults). */
export function deviceSandboxPolicyFromRow(row: {
  sandbox_mode?: string | null
  sandbox_backend?: string | null
  sandbox_network?: string | null
  sandbox_workspace_root?: string | null
}): DeviceSandboxPolicy {
  const mode: DeviceSandboxMode =
    row.sandbox_mode === 'read-only' || row.sandbox_mode === 'workspace'
      ? row.sandbox_mode
      : 'none'
  const backend: DeviceSandboxBackend =
    row.sandbox_backend === 'container' || row.sandbox_backend === 'os-native'
      ? row.sandbox_backend
      : 'auto'
  const network: DeviceSandboxNetwork =
    row.sandbox_network === 'allowlist' || row.sandbox_network === 'full'
      ? row.sandbox_network
      : 'none'
  if (mode !== 'none' && typeof row.sandbox_workspace_root === 'string') {
    const trimmed = row.sandbox_workspace_root.trim()
    if (trimmed.length > 0) {
      return { mode, backend, network, workspaceRoot: trimmed }
    }
  }
  return { mode, backend, network }
}

/** True when two `DeviceSandboxPolicy` objects are identical. */
export function sandboxPoliciesEqual(a: DeviceSandboxPolicy, b: DeviceSandboxPolicy): boolean {
  return (
    a.mode === b.mode &&
    a.backend === b.backend &&
    a.network === b.network &&
    (a.workspaceRoot ?? undefined) === (b.workspaceRoot ?? undefined)
  )
}

/** Canonical tool names for hub GUI automation (computer-use + My Chrome browser bridge). */
const HUB_GUI_TOOL_NAMES: ReadonlySet<string> = new Set([
  'desktop_status',
  'desktop_screenshot',
  'desktop_click',
  'desktop_type',
  'desktop_key',
  'desktop_scroll',
  'chrome_list_approved_tabs',
  'chrome_read_tab',
  'chrome_screenshot_tab',
  'chrome_click',
  'chrome_fill',
  'chrome_scroll',
])

/**
 * True when a tool name identifies a hub computer-use or browser-bridge GUI tool
 * (bare or namespaced under `morehelm-desktop` / `morehelm-chrome`).
 */
export function isHubGuiToolName(name: string | null | undefined): boolean {
  if (!name) return false
  const normalized = name.trim().toLowerCase()
  if (!normalized) return false
  if (HUB_GUI_TOOL_NAMES.has(normalized)) return true
  return (
    normalized.startsWith('morehelm-desktop_') ||
    normalized.startsWith('morehelm-desktop:') ||
    normalized.startsWith('morehelm-chrome_') ||
    normalized.startsWith('morehelm-chrome:') ||
    normalized.startsWith('mcp__morehelm-desktop__') ||
    normalized.startsWith('mcp__morehelm-chrome__')
  )
}

export type EffectiveApprovalDecision =
  | 'deny_plan'
  | 'deny_readonly'
  | 'auto_approve'
  | 'ask'

export interface EffectiveApprovalDecisionInput {
  approvalMode: ConversationApprovalMode
  planMode: boolean
  deviceSandboxMode: DeviceSandboxMode
  allowAutoApproveUnsandboxed: boolean
  toolName: string | undefined
  isReadOnlyTool: boolean
  isHubGuiTool: boolean
  /** From {@link isEditInsideFolder}; only `auto_edits` looks at it. */
  editInsideFolder?: boolean
}

/**
 * Resolve the authoritative hub-side permission decision for one ACP tool
 * permission request.
 *
 * Precedence (highest to lowest):
 * 1. Plan Mode (`planMode && !isReadOnlyTool`) -> `'deny_plan'` (always wins over `auto_all`)
 * 2. Read-only sandbox (`deviceSandboxMode === 'read-only' && !isReadOnlyTool`) -> `'deny_readonly'`
 * 3. Hub GUI tools (computer-use / browser-bridge) -> `'ask'` (never silently auto-approved)
 * 4. `approvalMode === 'ask'` -> `'ask'`
 * 5. `approvalMode === 'auto_edits'` -> as `auto_all` for an edit inside the chat's folder, else `'ask'`
 * 6. `approvalMode === 'auto_sandbox'` -> `'auto_approve'` iff `deviceSandboxMode !== 'none'`, else `'ask'`
 * 7. `approvalMode === 'auto_all'` -> `'auto_approve'` iff `deviceSandboxMode !== 'none' || allowAutoApproveUnsandboxed`, else `'ask'`
 */
export function resolveEffectiveApprovalDecision(
  input: EffectiveApprovalDecisionInput,
): EffectiveApprovalDecision {
  if (input.planMode && !input.isReadOnlyTool) {
    return 'deny_plan'
  }
  if (input.deviceSandboxMode === 'read-only' && !input.isReadOnlyTool) {
    return 'deny_readonly'
  }
  if (input.isHubGuiTool) {
    return 'ask'
  }
  if (input.approvalMode === 'ask') {
    return 'ask'
  }
  if (input.approvalMode === 'auto_sandbox') {
    return input.deviceSandboxMode !== 'none' ? 'auto_approve' : 'ask'
  }
  if (input.approvalMode === 'auto_all' || (input.approvalMode === 'auto_edits' && input.editInsideFolder)) {
    return input.deviceSandboxMode !== 'none' || input.allowAutoApproveUnsandboxed
      ? 'auto_approve'
      : 'ask'
  }
  return 'ask'
}
