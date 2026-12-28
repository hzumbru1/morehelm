import { useEffect, useState } from 'react'
import { Button } from '../ui/index.js'

/** The text selected inside one assistant reply, and where the selection ends. */
export function selectedReply(): { text: string; messageId: string; rect: DOMRect } | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  const node = range.commonAncestorContainer
  const element = node instanceof Element ? node : node.parentElement
  const article = element?.closest('article.message.assistant')
  const text = selection.toString().trim()
  if (!article || !text || element?.closest('.msg-head, textarea')) return null
  const rects = range.getClientRects()
  const rect = rects[rects.length - 1] ?? range.getBoundingClientRect()
  return { text, messageId: article.id.replace(/^message-/, ''), rect }
}

/**
 * The Quote button that follows a selection in a reply. Keyboard users have the
 * same action among each reply's buttons.
 */
export function QuoteSelection({ onQuote }: { onQuote: (text: string) => void }) {
  const [found, setFound] = useState(selectedReply)

  useEffect(() => {
    const update = () => setFound(selectedReply())
    document.addEventListener('selectionchange', update)
    window.addEventListener('scroll', update, true)
    return () => {
      document.removeEventListener('selectionchange', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [])

  if (!found || found.rect.bottom < 0 || found.rect.top > window.innerHeight) return null
  return (
    <Button
      size="sm"
      className="quote-selection"
      style={{
        top: Math.min(found.rect.bottom + 6, window.innerHeight - 40),
        left: Math.max(8, Math.min(found.rect.right - 32, window.innerWidth - 80)),
      }}
      // Pressing the button must not drop the selection it quotes.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        onQuote(found.text)
        window.getSelection()?.removeAllRanges()
      }}
    >
      Quote
    </Button>
  )
}
