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
