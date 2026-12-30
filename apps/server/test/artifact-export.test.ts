/**
 * Regression tests for artifact export markdown parsing and PDF/DOCX rendering:
 *   - NEW-3: linear-time table separator and inline link parsing (no ReDoS)
 *   - NEW-26: wide/huge tables do not trigger call-stack overflow or negative PDF widths
 */
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  inlineToPlainText,
  markdownToDocx,
  markdownToPdf,
  parseInline,
  parseMarkdownBlocks,
  slidesToPdf,
} from '../src/artifact-export.js'

function decodePdfHexStrings(streamText: string): string {
  // PDFKit emits standard-font text inside `[<hex> kern <hex> ...] TJ` arrays.
  const lines: string[] = []
  let idx = 0
  while (idx < streamText.length) {
    const start = streamText.indexOf('[', idx)
    if (start === -1) break
    const end = streamText.indexOf('] TJ', start + 1)
    if (end === -1) break
    const inner = streamText.slice(start + 1, end)
    let line = ''
    let pos = 0
    while (pos < inner.length) {
      const open = inner.indexOf('<', pos)
      if (open === -1) break
      const close = inner.indexOf('>', open + 1)
      if (close === -1) break
      const hex = inner.slice(open + 1, close)
      for (let i = 0; i + 1 < hex.length; i += 2) {
        const byte = Number.parseInt(hex.slice(i, i + 2), 16)
        if (byte >= 32 && byte <= 126) line += String.fromCharCode(byte)
      }
      pos = close + 1
    }
    if (line) lines.push(line)
    idx = end + 4
  }
  return lines.join('\n')
}

function extractPdfStreamsText(pdf: Buffer): string {
  const raw = pdf.toString('latin1')
  const chunks: string[] = []
  let idx = 0
  while (idx < raw.length) {
    const startMarker = raw.indexOf('stream', idx)
    if (startMarker === -1) break
    let dataStart = startMarker + 6
    if (raw[dataStart] === '\r' && raw[dataStart + 1] === '\n') dataStart += 2
    else if (raw[dataStart] === '\n') dataStart += 1
    const endMarker = raw.indexOf('endstream', dataStart)
    if (endMarker === -1) break
    const compressed = pdf.subarray(dataStart, endMarker)
    try {
      const inflated = inflateSync(compressed).toString('latin1')
      chunks.push(inflated, decodePdfHexStrings(inflated))
    } catch {
      const plain = compressed.toString('latin1')
      chunks.push(plain, decodePdfHexStrings(plain))
    }
    idx = endMarker + 9
  }
  return chunks.join('\n')
}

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

describe('artifact-export Rich Office PDF & inline stripping (#683 #6)', () => {
  it('strips rich inline tokens ([color:...], [hl:...], <u>, ==, ~~) cleanly in linear time', () => {
    const sample =
      'Status: [color:green]Healthy[/color], [hl:pink]Priority[/hl], ==Highlight==, <u>Underlined</u>, ~~Removed~~'
    expect(inlineToPlainText(sample)).toBe(
      'Status: Healthy, Priority, Highlight, Underlined, Removed',
    )

    const runs = parseInline('<u>Key</u> and ~~Old~~ and [color:blue]Blue[/color]')
    expect(runs.some((r) => r.text === 'Key' && r.underline === true)).toBe(true)
    expect(runs.some((r) => r.text === 'Old' && r.strike === true)).toBe(true)
    expect(runs.some((r) => r.text === 'Blue')).toBe(true)
    expect(runs.map((r) => r.text).join('')).toBe('Key and Old and Blue')

    // Adversarial unmatched tags stay linear O(N)
    const evil = '<u>'.repeat(10_000) + '[color:blue]'.repeat(10_000) + '[hl:pink]'.repeat(10_000)
    const started = performance.now()
    inlineToPlainText(evil)
    expect(performance.now() - started).toBeLessThan(150)
  })

  it('markdownToPdf strips Rich Document metadata comments and inline formatting tags', async () => {
    const md = [
      '<!-- morehelm-doc-style: {"fontFamily":"serif","fontSizePx":16} -->',
      '<!-- mh-block: {"role":"title","align":"center","color":"blue"} -->',
      '# Quarterly Audit',
      '',
      '<!-- mh-block: {"highlight":"yellow"} -->',
      'Summary with [color:red]urgent[/color], [hl:green]verified[/hl], <u>signed</u>, ==noted==, and ~~draft~~.',
      '',
      '- [x] Completed check',
      '- [ ] Pending review',
    ].join('\n')

    const pdf = await markdownToPdf(md)
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    const text = extractPdfStreamsText(pdf)
    expect(text).toContain('Quarterly Audit')
    expect(text).toContain('Completed check')
    expect(text).not.toContain('morehelm-doc-style')
    expect(text).not.toContain('mh-block')
    expect(text).not.toContain('[color:')
    expect(text).not.toContain('[/color]')
    expect(text).not.toContain('[hl:')
    expect(text).not.toContain('<u>')
    expect(text).not.toContain('==noted==')
    expect(text).not.toContain('~~draft~~')
  })

  it('slidesToPdf strips Rich Slide metadata comments, column breaks, and private speaker notes', async () => {
    const deck = [
      '<!-- morehelm-deck: {"theme":"forest","fontFamily":"serif"} -->',
      '<!-- slide-meta: {"layout":"two-column","align":"left"} -->',
      '## Architecture Overview',
      '',
      '- Left pillar with <u>zero trust</u>',
      '<!-- column-break -->',
      '- Right pillar with [color:blue]offline[/color] mode',
      '<!-- speaker-notes: PRIVATE_SECRET_TALKING_POINT_1 -->',
      '---',
      '## Roadmap',
      '',
      '- Ship v0.14',
      '<!-- notes: PRIVATE_SECRET_TALKING_POINT_2 -->',
      'Notes: PRIVATE_SECRET_TALKING_POINT_3',
      '???',
      'PRIVATE_SECRET_TALKING_POINT_4',
    ].join('\n')

    const pdf = await slidesToPdf(deck)
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    const text = extractPdfStreamsText(pdf)
    expect(text).toContain('Architecture Overview')
    expect(text).toContain('zero trust')
    expect(text).toContain('Roadmap')
    expect(text).not.toContain('morehelm-deck')
    expect(text).not.toContain('slide-meta')
    expect(text).not.toContain('column-break')
    expect(text).not.toContain('speaker-notes')
    expect(text).not.toContain('PRIVATE_SECRET_TALKING_POINT_1')
    expect(text).not.toContain('PRIVATE_SECRET_TALKING_POINT_2')
    expect(text).not.toContain('PRIVATE_SECRET_TALKING_POINT_3')
    expect(text).not.toContain('PRIVATE_SECRET_TALKING_POINT_4')
    expect(text).not.toContain('<u>')
    expect(text).not.toContain('[color:')
  })
})
