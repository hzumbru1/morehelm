import { createElement, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { CopyButton } from './CopyButton.js'

/** Past this, colouring would hold up the page for a block nobody reads in full. */
const MAX_HIGHLIGHT_CHARS = 40_000

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#x27': "'" }

/**
 * highlight.js output as React nodes. It only ever contains escaped text and
 * `<span class="hljs-…">`, so building elements from those two keeps code from
 * an agent out of `innerHTML`; anything else in it is shown as text.
 */
export function highlightedNodes(html: string): ReactNode[] {
  const stack: { className: string; children: ReactNode[] }[] = [{ className: '', children: [] }]
  for (const [token, className] of html.matchAll(/<span class="([^"<>]*)">|<\/span>|[^<]+|</g)) {
    const top = stack[stack.length - 1]!
    if (className !== undefined) {
      stack.push({ className, children: [] })
    } else if (token === '</span>' && stack.length > 1) {
      stack.pop()
      const parent = stack[stack.length - 1]!
      parent.children.push(
        createElement('span', { key: parent.children.length, className: top.className }, ...top.children),
      )
    } else {
      top.children.push(token.replace(/&(amp|lt|gt|quot|#x27);/g, (_, name: string) => ENTITIES[name]!))
    }
  }
  return stack[0]!.children
}

/** A fenced code block with its language, a copy button and colouring. */
export function CodeBlock({ code, lang, complete }: { code: string; lang: string; complete: boolean }) {
  const [coloured, setColoured] = useState<{ code: string; nodes: ReactNode[] } | null>(null)

  useEffect(() => {
    if (!complete || !lang || code.length > MAX_HIGHLIGHT_CHARS) return
    let cancelled = false
    // Loaded on first use so that opening the app does not wait for it.
    void import('highlight.js/lib/common')
      .then(({ default: hljs }) => {
        if (cancelled || !hljs.getLanguage(lang)) return
        const { value } = hljs.highlight(code, { language: lang, ignoreIllegals: true })
        setColoured({ code, nodes: highlightedNodes(value) })
      })
      // Offline before the first load: the block stays readable without colours.
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [code, lang, complete])

  return (
    <div className="code-block">
      <div className="code-block-bar">
        <span>{lang || 'code'}</span>
        <CopyButton text={code} label="code" />
      </div>
      <pre>
        <code>{coloured?.code === code ? coloured.nodes : code}</code>
      </pre>
    </div>
  )
}
