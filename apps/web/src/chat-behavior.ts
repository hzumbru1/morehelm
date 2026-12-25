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

/** What submitting the composer should do: send, explain that a run is active, or nothing. */
export function composerSubmitAction(input: {
  text: string
  attachmentCount: number
  running: boolean
}): 'send' | 'busy' | 'empty' {
  if (!input.text.trim() && input.attachmentCount === 0) return 'empty'
  return input.running ? 'busy' : 'send'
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

/**
 * Whether a freshly loaded transcript already holds the reply this tab watched
 * finish. `known` are the message ids from before the run; a reply split by a
 * compaction arrives as several messages, so their text is added up.
 */
export function savedReplyArrived(input: {
  loaded: readonly { id: string; role: string; content: string }[]
  known: ReadonlySet<string>
  localText: string
}): boolean {
  const saved = input.loaded.filter(
    (message) => message.role === 'assistant' && !input.known.has(message.id),
  )
  const savedLength = saved.reduce((sum, message) => sum + message.content.length, 0)
  return saved.length > 0 && savedLength >= input.localText.length
}

/**
 * Why a computer offers no agent models, and where to fix it. Null when there
 * is nothing to explain: still loading, or its agent has models.
 */
export function modelListNote(
  deviceName: string,
  listed: {
    providers: readonly {
      id: string
      available: boolean
      error?: string
      models: readonly unknown[]
    }[]
    error?: string
  } | null,
): { text: string; fix: 'device' | 'models' } | null {
  if (!listed) return null
  const agent = listed.providers.find((provider) => provider.id === 'opencode')
  const reason = listed.error ?? (agent?.available === false ? (agent.error ?? 'OpenCode is not available') : null)
  if (reason) {
    return {
      text: `${deviceName} cannot run the agent: ${reason.replace(/\.+$/, '')}.`,
      fix: 'device',
    }
  }
  if (listed.providers.some((provider) => provider.models.length > 0)) return null
  return {
    text: `${deviceName} has no models yet. Sign in to a provider on it, or share models from another computer in Settings.`,
    fix: 'models',
  }
}
