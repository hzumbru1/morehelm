import { useEffect, useState } from 'react'
import { Button, Icon } from '../ui/index.js'
import { edgePadding } from '../ui/safe-area.js'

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
 * Floating selection toolbar over assistant replies: Quote into the main
 * composer or Ask in side chat without derailing the main thread.
 */
export function QuoteSelection({
  onQuote,
  onAskSideChat,
}: {
  onQuote: (text: string) => void
  onAskSideChat?: (text: string) => void
}) {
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
  const barWidth = onAskSideChat ? 228 : 96
  const edge = edgePadding(0)
  return (
    <div
      className="quote-selection"
      role="toolbar"
      aria-label="Selection actions"
      style={{
        top: Math.min(found.rect.bottom + 6, window.innerHeight - 44 - edge.bottom),
        left: Math.max(8 + edge.left, Math.min(found.rect.right - 40, window.innerWidth - barWidth - edge.right)),
      }}
    >
      <Button
        size="sm"
        variant="secondary"
        // Pressing the button must not drop the selection it quotes.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          onQuote(found.text)
          window.getSelection()?.removeAllRanges()
        }}
      >
        <Icon name="message" size={13} />
        <span>Quote</span>
      </Button>
      {onAskSideChat ? (
        <Button
          size="sm"
          variant="primary"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onAskSideChat(found.text)
            window.getSelection()?.removeAllRanges()
          }}
        >
          <Icon name="sparkles" size={13} />
          <span>Ask in side chat</span>
        </Button>
      ) : null}
    </div>
  )
}
