/**
 * The unsent message of each chat, kept in this browser per person so that
 * switching chats or reloading does not lose it. Cleared on sign-out.
 */
import type { ChatAttachment } from '@morehelm/shared'
import type { DiffComment } from './diff-comments.js'

export interface Draft {
  text: string
  attachments: ChatAttachment[]
  /** Diff line comments waiting to go with the next message. */
  comments?: DiffComment[]
}

const PREFIX = 'morehelm.draft.'

export function loadDraft(userId: string, chatId: string, store: Storage = localStorage): Draft {
  try {
    const saved = JSON.parse(store.getItem(`${PREFIX}${userId}.${chatId}`) ?? '') as Partial<Draft>
    return {
      text: typeof saved.text === 'string' ? saved.text : '',
      attachments: Array.isArray(saved.attachments) ? saved.attachments : [],
      ...(Array.isArray(saved.comments) && saved.comments.length > 0 ? { comments: saved.comments } : {}),
    }
  } catch {
    return { text: '', attachments: [] }
  }
}

export function saveDraft(userId: string, chatId: string, draft: Draft, store: Storage = localStorage): void {
  const key = `${PREFIX}${userId}.${chatId}`
  try {
    if (draft.text || draft.attachments.length > 0 || draft.comments?.length) store.setItem(key, JSON.stringify(draft))
    else store.removeItem(key)
  } catch {
    // A full or blocked store only costs the draft its persistence.
  }
}

export function clearDrafts(store: Storage = localStorage): void {
  for (let i = store.length - 1; i >= 0; i--) {
    const key = store.key(i)
    if (key?.startsWith(PREFIX)) store.removeItem(key)
  }
}
