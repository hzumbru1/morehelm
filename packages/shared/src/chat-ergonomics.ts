/**
 * Pure chat ergonomics helpers (Slice 47):
 * - Queued prompt reorder / edit / drop (bounds-checked, immutable).
 * - Self-contained HTML conversation export with strict XSS escaping.
 */

export interface EditableQueuedPrompt {
  id: string
  text: string
}

export interface ExportableChatMessage {
  role: 'user' | 'assistant' | 'system' | string
  content: string
  createdAt?: string
  toolName?: string
}

/**
 * Reorder an item in a queued-prompt list from `fromIndex` to `toIndex`.
 * Pure and bounds-checked: returns a shallow copy unchanged when either
 * index is invalid, out of range, or equal.
 */
export function reorderQueuedPrompts<T>(
  items: readonly T[],
  fromIndex: number,
  toIndex: number,
): T[] {
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length ||
    fromIndex === toIndex
  ) {
    return [...items]
  }
  const next = [...items]
  const [moved] = next.splice(fromIndex, 1)
  if (moved === undefined) return [...items]
  next.splice(toIndex, 0, moved)
  return next
}

/**
 * Edit the text of a queued prompt identified by `id`.
 * Pure and safe: ignores missing ids or blank/whitespace-only replacements.
 */
export function editQueuedPrompt<T extends EditableQueuedPrompt>(
  items: readonly T[],
  id: string,
  nextText: string,
): T[] {
  if (nextText.trim().length === 0) {
    return [...items]
  }
  let changed = false
  const next = items.map((item) => {
    if (item.id !== id) return item
    changed = true
    return { ...item, text: nextText }
  })
  return changed ? next : [...items]
}

/**
 * Remove a queued prompt identified by `id`.
 * Pure: returns a shallow copy unchanged when `id` is not present.
 */
export function dropQueuedPrompt<T extends Pick<EditableQueuedPrompt, 'id'>>(
  items: readonly T[],
  id: string,
): T[] {
  return items.filter((item) => item.id !== id)
}

/** Escape special HTML characters so untrusted text cannot break out of text or attribute context. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * Render a conversation as a self-contained, strictly HTML-escaped HTML document.
 * All dynamic values (title, roles, tool names, timestamps, and message bodies)
 * are escaped against XSS and protected by a restrictive CSP meta tag.
 */
export function renderConversationHtmlExport(
  title: string,
  messages: readonly ExportableChatMessage[],
): string {
  const safeTitle = escapeHtml(title || 'Conversation')
  const renderedMessages = messages
    .map((msg) => {
      const safeRole = escapeHtml(String(msg.role ?? 'unknown'))
      const safeMetaParts = [`<span class="role">${safeRole}</span>`]
      if (typeof msg.toolName === 'string' && msg.toolName.trim().length > 0) {
        safeMetaParts.push(`<span class="tool">${escapeHtml(msg.toolName)}</span>`)
      }
      if (typeof msg.createdAt === 'string' && msg.createdAt.trim().length > 0) {
        safeMetaParts.push(`<time>${escapeHtml(msg.createdAt)}</time>`)
      }
      const safeContent = escapeHtml(String(msg.content ?? ''))
      return [
        `<article class="message" data-role="${safeRole}">`,
        `  <header class="meta">${safeMetaParts.join(' ')}</header>`,
        `  <div class="content">${safeContent}</div>`,
        `</article>`,
      ].join('\n')
    })
    .join('\n')

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'" />',
    `  <title>${safeTitle}</title>`,
    '  <style>',
    '    body { font-family: system-ui, -apple-system, sans-serif; max-width: 820px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; color: #111; background: #fff; }',
    '    h1 { font-size: 1.4rem; margin-bottom: 1.5rem; }',
    '    .message { border: 1px solid #e5e7eb; border-radius: 8px; padding: 0.75rem 1rem; margin-bottom: 0.75rem; }',
    '    .meta { font-size: 0.8rem; color: #4b5563; margin-bottom: 0.4rem; display: flex; gap: 0.5rem; align-items: baseline; }',
    '    .role { font-weight: 600; text-transform: capitalize; }',
    '    .content { white-space: pre-wrap; word-break: break-word; }',
    '  </style>',
    '</head>',
    '<body>',
    `  <h1>${safeTitle}</h1>`,
    renderedMessages || '  <p class="empty">No messages.</p>',
    '</body>',
    '</html>',
  ].join('\n')
}
