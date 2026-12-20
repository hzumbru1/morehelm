/**
 * MarkdownView fence-handling tests (apps/web/src/components/MarkdownView.tsx).
 *
 * The web package has no test runner of its own, so — like the cowork
 * diff tests — these live in the server suite and render the real
 * component with react-dom/server. They pin the shared fence rule
 * (packages/shared `matchMarkdownFence` / `isMarkdownFenceClose`): a
 * fence closes only on a line of the same marker char, at least the
 * opener's length, with no info string. MarkdownView once closed a
 * block on ANY ``` / ~~~ line, so a code block containing a fence line
 * of the other marker rendered split in the panel while the extractor,
 * the slides splitter and the export renderer all handled it as one
 * block (trio round 3, extra probe in trio-fix-verification.md §8).
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MarkdownView } from '../../web/src/components/MarkdownView.js'

function render(source: string): string {
  return renderToStaticMarkup(createElement(MarkdownView, { source }))
}

function preCount(html: string): number {
  return html.split('<pre').length - 1
}

describe('MarkdownView fenced code blocks', () => {
  it('keeps a ``` block containing a ~~~ line as one code block', () => {
    const html = render(['```', 'code line', '~~~', 'still code', '```', '', 'after text'].join('\n'))
    expect(preCount(html)).toBe(1)
    expect(html).toContain('~~~')
    expect(html).toContain('still code')
    expect(html).toContain('<p>after text</p>')
  })

  it('keeps a ~~~ block containing a ``` line as one code block', () => {
    const html = render(['~~~', 'code line', '```', 'still code', '~~~', '', 'after text'].join('\n'))
    expect(preCount(html)).toBe(1)
    expect(html).toContain('```')
    expect(html).toContain('still code')
    expect(html).toContain('<p>after text</p>')
  })

  it('keeps a longer outer fence containing shorter inner fence lines as one block', () => {
    const html = render(
      ['````', 'inner:', '```', 'const x = 1', '```', '````', '', 'after text'].join('\n'),
    )
    expect(preCount(html)).toBe(1)
    expect(html).toContain('const x = 1')
    expect(html).toContain('<p>after text</p>')
  })

  it('renders an ordinary fenced block with an info string as one block', () => {
    const html = render(['```ts', 'const x: number = 1', '```'].join('\n'))
    expect(preCount(html)).toBe(1)
    expect(html).toContain('const x: number = 1')
  })

  it('renders text after the closing fence as its own paragraph', () => {
    const html = render(['before', '', '```', 'code', '```', '', 'after text'].join('\n'))
    expect(preCount(html)).toBe(1)
    expect(html).toContain('<p>before</p>')
    expect(html).toContain('<p>after text</p>')
    expect(html).not.toContain('after text</code>')
  })
})
