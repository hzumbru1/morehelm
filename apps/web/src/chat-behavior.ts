/** Small chat-view decisions kept free of React and the DOM so they can be unit tested. */

/** Slack below the last line, in px, that still counts as "reading the latest output". */
const NEAR_BOTTOM_PX = 48

/** True when a scroll container shows (or nearly shows) the end of its content. */
export function isNearBottom(metrics: {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}): boolean {
  return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop <= NEAR_BOTTOM_PX
}

/** Whether new output should keep pulling the transcript to its end. */
export function shouldFollowOutput(state: {
  following: boolean
  previousTop: number
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}): boolean {
  if (isNearBottom(state)) return true
  // Growth below the reader leaves the position alone; only the reader moves it up.
  return state.scrollTop < state.previousTop ? false : state.following
}

/** Whether the floating "Jump to latest" button should be shown above the composer. */
export function shouldShowJumpToLatest(state: {
  following: boolean
  hasMessages: boolean
  running: boolean
  needsApproval: boolean
}): boolean {
  return !state.following && (state.hasMessages || state.running || state.needsApproval)
}

/** Scroll only the transcript container to its bottom without nudging ancestor viewports on mobile. */
export function scrollPaneToBottom(
  pane: { scrollTop: number; scrollHeight: number; scrollTo?: (opts: { top: number; behavior?: ScrollBehavior }) => void } | null,
  smooth: boolean,
): boolean {
  if (!pane) return false
  if (smooth && typeof pane.scrollTo === 'function') pane.scrollTo({ top: pane.scrollHeight, behavior: 'smooth' })
  else pane.scrollTop = pane.scrollHeight
  return true
}

/** What submitting the composer should do: send, explain that a run is active, or nothing. */
export function composerSubmitAction(input: {
  text: string
  attachmentCount: number
  running: boolean
}): 'send' | 'queue' | 'empty' {
  if (!input.text.trim() && input.attachmentCount === 0) return 'empty'
  return input.running ? 'queue' : 'send'
}

/**
 * What a key press outside a text field does in a chat. Only edits can be
 * answered from the keyboard: their diff is on screen, while a command or a
 * desktop action deserves a deliberate click.
 */
export function chatShortcut(press: {
  key: string
  /** Ctrl, or Cmd on a Mac. */
  mod: boolean
  repeat: boolean
  /** Focus is in a field with text in it, or in a terminal. */
  typing: boolean
  /** A dialog or menu is open, which has its own use for these keys. */
  overlayOpen: boolean
  running: boolean
  editWaiting: boolean
}): 'stop' | 'accept' | 'reject' | null {
  if (press.repeat || press.typing || press.overlayOpen) return null
  if (press.key === 'Escape') return press.running ? 'stop' : null
  if (!press.mod || !press.editWaiting) return null
  if (press.key === 'Enter') return 'accept'
  return press.key === 'Backspace' ? 'reject' : null
}

/**
 * Relative URL for `href` with `?c=` naming the open conversation (or removed
 * when none is open), so a reload or bookmark returns to the same chat.
 */
export function withConversationParam(href: string, conversationId: string | null): string {
  const url = new URL(href)
  if (conversationId) url.searchParams.set('c', conversationId)
  else url.searchParams.delete('c')
  return `${url.pathname}${url.search}${url.hash}`
}

/** Query parameter enabling the focused standalone pop-out chat layout. */
export const POPOUT_PARAM = 'popout'

const POPOUT_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/

/**
 * Strict conversation ID validator for pop-out window navigation and Tauri IPC:
 * 1..=128 ASCII alphanumeric or hyphen characters starting with alphanumeric.
 * Rejects path traversal, slashes, query/fragment injection, percent-encoding,
 * and whitespace.
 */
export function isValidPopoutConversationId(conversationId: string): boolean {
  return POPOUT_CONVERSATION_ID_RE.test(conversationId)
}

/** True when `search` enables focused standalone pop-out chat mode (`?popout=1`). */
export function isPopoutSearch(search: string): boolean {
  try {
    return new URLSearchParams(search).get(POPOUT_PARAM) === '1'
  } catch {
    return false
  }
}

/** Same-origin relative URL for popping a conversation out, or null when the ID is invalid. */
export function popoutConversationUrl(conversationId: string): string | null {
  if (!isValidPopoutConversationId(conversationId)) return null
  return `/?c=${conversationId}&${POPOUT_PARAM}=1`
}

/**
 * Relative URL for `href` with `?popout` removed so "Open full workspace"
 * returns cleanly to the normal shell while preserving `?c=` (or setting it).
 */
export function withoutPopoutParam(
  href: string,
  conversationId?: string | null,
): string {
  const url = new URL(href)
  url.searchParams.delete(POPOUT_PARAM)
  if (conversationId !== undefined) {
    if (conversationId) url.searchParams.set('c', conversationId)
    else url.searchParams.delete('c')
  }
  return `${url.pathname}${url.search}${url.hash}`
}

/**
 * History up to and including the last prompt. A compaction saves the first
 * part of a reply while it is still running, and the stream brings that again.
 */
export function withoutLastReply<T extends { role: string }>(loaded: readonly T[]): T[] {
  return loaded.slice(0, loaded.map((message) => message.role).lastIndexOf('user') + 1)
}

/**
 * Whether a freshly loaded transcript already holds the reply this tab watched
 * finish. A reply split by a compaction arrives as several messages after the
 * prompt, so their text is added up. The hub saves a reply before it stores the
 * next prompt, so a later prompt than `promptId` also means the reply is there.
 */
export function savedReplyArrived(
  loaded: readonly { id: string; role: string; content: string }[],
  localText: string,
  promptId: string | null = null,
): boolean {
  const asked = withoutLastReply(loaded)
  if (promptId !== null && asked.at(-1)?.id !== promptId) return true
  const saved = loaded
    .slice(asked.length)
    .filter((message) => message.role === 'assistant')
  const savedLength = saved.reduce((sum, message) => sum + message.content.length, 0)
  return saved.length > 0 && savedLength >= localText.length
}

/** The message box after the hub refused a prompt: that prompt, then anything typed since. */
export function restoredDraft(refused: string, typed: string): string {
  return [refused, typed].filter(Boolean).join('\n\n')
}

/**
 * Loaded history plus a prompt this tab sent while it was loading. The hub may
 * have saved that prompt already, and then it is the last message.
 */
export function withUnsavedPrompt<T extends { id: string; role: string; content: string }>(
  loaded: readonly T[],
  shown: readonly T[],
): T[] {
  const last = loaded.at(-1)
  const unsaved = shown.filter(
    (message) =>
      message.id.startsWith('local-user-') &&
      !(last?.role === 'user' && last.content === message.content),
  )
  return [...loaded, ...unsaved]
}

/** The draft with `selected` added as a quote, ending where the answer is typed. */
export function quoteIntoDraft(draft: string, selected: string): string {
  const text = selected.trim()
  if (!text) return draft
  const quoted = text.split('\n').map((line) => `> ${line}`.trimEnd()).join('\n')
  return `${[draft.trimEnd(), quoted].filter(Boolean).join('\n\n')}\n\n`
}

/**
 * What Up or Down does in the message box: step through earlier prompts
 * (`history` is oldest first), or null to leave the key alone. Stepping goes on
 * only while the box still holds the recalled prompt with the caret at its end.
 */
export function recallPrompt(state: {
  history: readonly string[]
  /** Index of the prompt recalled last. */
  at: number | null
  draft: string
  key: string
  caretAtEnd: boolean
}): { at: number | null; text: string } | null {
  const { history, at, draft, key } = state
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return null
  const recalled = at !== null && history[at] === draft ? at : null
  if (recalled === null ? draft !== '' || key !== 'ArrowUp' : !state.caretAtEnd) return null
  const next = key === 'ArrowUp' ? Math.max((recalled ?? history.length) - 1, 0) : recalled! + 1
  if (next === history.length) return recalled === null ? null : { at: null, text: '' }
  return { at: next, text: history[next]! }
}

export type WorkspacePanelTab =
  | 'overview'
  | 'side-chat'
  | 'terminal'
  | 'files'
  | 'diff'
  | 'browser'
  | 'desktop'
  | 'artifacts'

/** Views tucked into the condensed right workspace panel's "More" menu. */
export function isWorkspaceMoreTab(tab: WorkspacePanelTab): boolean {
  return tab === 'overview' || tab === 'side-chat' || tab === 'desktop' || tab === 'artifacts'
}

/** Label shown on the right workspace panel's More menu trigger. */
export function workspaceMoreLabel(tab: WorkspacePanelTab, artifactsCount = 0): string {
  switch (tab) {
    case 'overview':
      return 'Overview'
    case 'side-chat':
      return 'Side chat'
    case 'desktop':
      return 'Desktop'
    case 'artifacts':
      return artifactsCount > 0 ? `Artifacts (${artifactsCount})` : 'Artifacts'
    default:
      return 'More'
  }
}

export type AppShortcutAction =
  | 'new-conversation'
  | 'toggle-sidebar'
  | 'toggle-workspace'
  | 'open-settings'

/**
 * Global shell keyboard shortcuts (Cmd/Ctrl+Shift+N, Cmd/Ctrl+B, Cmd/Ctrl+.,
 * Cmd/Ctrl+,). Suppressed while typing in inputs/terminals or when a modal,
 * menu, or popover is open so native editing and terminal sequences stay safe.
 */
export function appShortcut(press: {
  key: string
  /** Ctrl, or Cmd on a Mac. */
  mod: boolean
  shift: boolean
  alt: boolean
  repeat: boolean
  /** Focus is in an input, select, contenteditable, terminal, or non-empty composer. */
  typing: boolean
  /** A modal dialog, popover, or menu is open. */
  overlayOpen: boolean
}): AppShortcutAction | null {
  if (press.repeat || !press.mod || press.alt || press.typing || press.overlayOpen) return null
  const lower = press.key.toLowerCase()
  if (press.shift && lower === 'n') return 'new-conversation'
  if (!press.shift && lower === 'b') return 'toggle-sidebar'
  if (!press.shift && press.key === '.') return 'toggle-workspace'
  if (!press.shift && press.key === ',') return 'open-settings'
  return null
}
