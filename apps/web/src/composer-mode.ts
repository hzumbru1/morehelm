/**
 * The one mode menu of the message box. A chat stores plan mode and its
 * approval mode apart; this maps the two to what people choose between. The
 * hub enforces all of it again (apps/server/src/sandbox-policy.ts), so a wrong
 * label here can never widen what an agent may do.
 */
import type { ConversationApprovalMode, DeviceSandboxMode } from '@overseeker/shared'

export type ComposerMode = 'ask' | 'edits' | 'plan' | 'auto'

export const COMPOSER_MODES: readonly { id: ComposerMode; label: string; description: string }[] = [
  { id: 'ask', label: 'Ask first', description: 'Asks whenever the agent requests permission' },
  { id: 'edits', label: 'Accept edits', description: 'Edits files in the chat’s folder, asks before running commands' },
  { id: 'plan', label: 'Plan', description: 'Reads and plans, changes nothing' },
  { id: 'auto', label: 'Auto', description: 'Edits files and runs commands without asking' },
]

export interface ComposerModeInput {
  planMode: boolean
  approvalMode: ConversationApprovalMode
  sandbox: DeviceSandboxMode
  /** Workspace policy: may anything be approved automatically without a sandbox? */
  allowUnsandboxed: boolean
}

export interface ComposerModeState {
  /** What the next run will really do, which can be stricter than what is stored. */
  mode: ComposerMode
  /** Why it is stricter, or null when it is not. */
  note: string | null
  /** Why the modes that approve on their own cannot be chosen, or null when they can. */
  autoBlocked: string | null
}

export function composerModeState(input: ComposerModeInput): ComposerModeState {
  const unsandboxed = input.sandbox === 'none'
  const autoBlocked =
    input.sandbox === 'read-only'
      ? 'This computer is read-only, so changes are blocked.'
      : unsandboxed && !input.allowUnsandboxed
        ? 'Your workspace allows this only on computers with a sandbox.'
        : null
  if (input.planMode) return { mode: 'plan', note: null, autoBlocked }
  const chosen: ComposerMode =
    input.approvalMode === 'auto_edits' ? 'edits' : input.approvalMode === 'ask' ? 'ask' : 'auto'
  if (chosen === 'ask') return { mode: 'ask', note: null, autoBlocked }
  const label = COMPOSER_MODES.find((mode) => mode.id === chosen)!.label
  if (autoBlocked) return { mode: 'ask', note: `${label} is off here. ${autoBlocked}`, autoBlocked }
  if (input.approvalMode === 'auto_sandbox' && unsandboxed) {
    return {
      mode: 'ask',
      note: 'Auto is off here because this chat allows it only with a sandbox. Choose Auto again to use it anyway.',
      autoBlocked,
    }
  }
  return { mode: chosen, note: null, autoBlocked }
}

/**
 * What to store for a mode, always both settings at once so no run can start
 * between the two. Auto on a sandboxed computer stays tied to the sandbox: if
 * that is removed later, the chat asks again.
 */
export function composerModeSettings(
  mode: ComposerMode,
  sandbox: DeviceSandboxMode,
): { planMode: boolean; approvalMode: ConversationApprovalMode } {
  if (mode === 'plan') return { planMode: true, approvalMode: 'ask' }
  if (mode === 'edits') return { planMode: false, approvalMode: 'auto_edits' }
  if (mode === 'auto') {
    return { planMode: false, approvalMode: sandbox === 'none' ? 'auto_all' : 'auto_sandbox' }
  }
  return { planMode: false, approvalMode: 'ask' }
}

/** Without a sandbox, Auto lets the agent run anything, so it takes a second click. */
export function autoNeedsConfirm(sandbox: DeviceSandboxMode): boolean {
  return sandbox === 'none'
}
