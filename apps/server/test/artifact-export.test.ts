/**
 * Regression tests for artifact export markdown parsing and PDF/DOCX rendering:
 *   - NEW-3: linear-time table separator and inline link parsing (no ReDoS)
 *   - NEW-26: wide/huge tables do not trigger call-stack overflow or negative PDF widths
 */
import { describe, expect, it } from 'vitest'
import {
  inlineToPlainText,
  markdownToDocx,
  markdownToPdf,
  parseInline,
  parseMarkdownBlocks,
} from '../src/artifact-export.js'

describe('artifact-export ReDoS hardening (NEW-3)', () => {
  it('parses pathological table separator lines in linear time (< 100ms)', () => {
    const evilTable = '|a\n' + ' '.repeat(10_000) + 'x'
    const start = performance.now()
    const blocks = parseMarkdownBlocks(evilTable)
    const elapsedMs = performance.now() - start
    expect(elapsedMs).toBeLessThan(100)
    expect(blocks.length).toBeGreaterThan(0)
  })

  it('parses pathological unmatched link brackets and parens in linear time (< 100ms)', () => {
    const evilBrackets = '['.repeat(50_000) + 'a'
    const evilLinkOpens = '[a]('.repeat(25_000) + 'foo bar)'
    const start = performance.now()
    const runs1 = parseInline(evilBrackets)
    const plain1 = inlineToPlainText(evilBrackets)
    const runs2 = parseInline(evilLinkOpens)
    const plain2 = inlineToPlainText(evilLinkOpens)
    const elapsedMs = performance.now() - start

    expect(elapsedMs).toBeLessThan(100)
    expect(plain1).toBe(evilBrackets)
    expect(runs1.map((r) => r.text).join('')).toBe(evilBrackets)
    expect(plain2).toBe(evilLinkOpens)
    expect(runs2.map((r) => r.text).join('')).toBe(evilLinkOpens)
  })

  it('preserves standard inline formatting and links', () => {
    expect(parseInline('Hello **bold** *italic* `code` [Docs](https://example.com)')).toEqual([
      { text: 'Hello ' },
      { text: 'bold', bold: true },
      { text: ' ' },
      { text: 'italic', italic: true },
      { text: ' ' },
      { text: 'code', code: true },
      { text: ' ' },
      { text: 'Docs' },
    ])
    expect(inlineToPlainText('See [Guide](https://example.com) and `cmd` and **strong**')).toBe(
      'See Guide (https://example.com) and cmd and strong',
    )
    expect(inlineToPlainText('[https://example.com](https://example.com)')).toBe('https://example.com')
  })
})

describe('artifact-export PDF & DOCX table safety (NEW-26)', () => {
  it('renders wide (100-column) tables to PDF without negative width errors or throwing', async () => {
    const cols = 100
    const header = '| ' + Array.from({ length: cols }, (_, i) => `C${i}`).join(' | ') + ' |'
    const sep = '| ' + Array.from({ length: cols }, () => '---').join(' | ') + ' |'
    const row = '| ' + Array.from({ length: cols }, (_, i) => `v${i}`).join(' | ') + ' |'
    const md = `${header}\n${sep}\n${row}\n`

    const start = performance.now()
    const pdf = await markdownToPdf(md)
    const elapsedMs = performance.now() - start
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    expect(elapsedMs).toBeLessThan(2000)

    const docx = await markdownToDocx(md)
    expect(docx.subarray(0, 2).toString('ascii')).toBe('PK')
  })

  it('handles large row counts without Math.max spread stack overflow', async () => {
    // 2,000 rows would previously risk spread pressure and unbounded PDF pages.
    const lines = ['| A | B |', '| --- | --- |']
    for (let i = 0; i < 2_000; i += 1) {
      lines.push(`| row-${i} | val-${i} |`)
    }
    const md = lines.join('\n')

    const start = performance.now()
    const pdf = await markdownToPdf(md)
    const elapsedMs = performance.now() - start
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    expect(elapsedMs).toBeLessThan(3000)
  })
})
