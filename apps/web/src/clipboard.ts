/**
 * Copy text to the clipboard, falling back to a temporary textarea when the
 * Clipboard API is unavailable (plain-HTTP contexts have no `navigator.clipboard`).
 */
export async function copyText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  if (typeof document === 'undefined') throw new Error('clipboard unavailable')
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-1000px'
  textarea.style.opacity = '0'
  // An open dialog takes focus back from anything outside it, so copy from inside it.
  const previous = document.activeElement as HTMLElement | null
  ;(previous?.closest('[role="dialog"]') ?? document.body).appendChild(textarea)
  textarea.select()
  const copied = typeof document.execCommand === 'function' && document.execCommand('copy')
  textarea.remove()
  previous?.focus()
  if (!copied) throw new Error('clipboard unavailable')
}
