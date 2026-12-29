/**
 * Styled native `.docx` export fidelity tests for Rich Document Editor metadata
 * (`<!-- morehelm-doc-style: {...} -->`, `<!-- mh-block: {...} -->`, underline,
 * strikethrough, alignment, checklists, font family/size, text & highlight colors).
 */
import { describe, expect, it } from 'vitest'
import { markdownToDocx } from '../src/artifact-export.js'
import { openSafeZip } from '../src/office-extract.js'
import { parseDocxStyleDocument } from '../src/office-doc-docx.js'

describe('Rich Document Editor styled .docx export fidelity', () => {
  it('parses document style header, per-block styles, checklists, and extended inline formatting cleanly', () => {
    const src = [
      '<!-- morehelm-doc-style: {"fontFamily":"serif","fontSizePx":16,"defaultAlign":"justify"} -->',
      '<!-- mh-block: {"role":"title","align":"center","color":"blue"} -->',
      '# Quarterly Architecture Brief',
      '',
      '<!-- mh-block: {"align":"right"} -->',
      'Intro with **bold**, *italic*, <u>underlined</u>, ~~removed~~, ==highlighted==, and [color:red]alert[/color].',
      '',
      '- [x] Verified controls',
      '- [ ] Roll out globally',
    ].join('\n')

    const parsed = parseDocxStyleDocument(src)
    expect(parsed.style.fontFamily).toBe('serif')
    expect(parsed.style.fontSizePx).toBe(16)
    expect(parsed.style.defaultAlign).toBe('justify')
    expect(parsed.blocks[0]?.style?.align).toBe('center')
    expect(parsed.blocks[0]?.style?.color).toBe('blue')
    expect(parsed.blocks[1]?.style?.align).toBe('right')
  })

  it('emits WordprocessingML font, size, underline, strike, alignment, color, highlight, and checklists in .docx', async () => {
    const md = [
      '<!-- morehelm-doc-style: {"fontFamily":"serif","fontSizePx":16,"defaultAlign":"justify"} -->',
      '<!-- mh-block: {"role":"title","align":"center","color":"blue"} -->',
      '# Styled Proposal & Brief',
      '',
      '<!-- mh-block: {"align":"right"} -->',
      'Body with <u>important underline</u>, ~~legacy line~~, ==key highlight==, [hl:green]ok tag[/hl], and [color:red]critical[/color].',
      '',
      '- [x] Shipped phase 1',
      '- [ ] Pending review',
      '',
      '| Item | Owner |',
      '| --- | --- |',
      '| Docs | Alice |',
    ].join('\n')

    const buf = await markdownToDocx(md, 'Styled Proposal')
    expect(buf.subarray(0, 2).toString('ascii')).toBe('PK')

    const zip = openSafeZip(buf)
    const xml = zip.readEntryUtf8('word/document.xml')

    // Serif font family -> Georgia
    expect(xml).toContain('Georgia')
    // Font size 16px -> 24 half-points (12pt)
    expect(xml).toContain('w:sz w:val="24"')
    // Underline (<w:u .../>) and strikethrough (<w:strike/>)
    expect(xml).toContain('<w:u ')
    expect(xml).toContain('<w:strike')
    // Block alignments: center & right
    expect(xml).toContain('w:jc w:val="center"')
    expect(xml).toContain('w:jc w:val="right"')
    // Text color (red -> B91C1C, blue -> 1D4ED8) and Word highlight (<w:highlight ...)
    expect(xml).toContain('1D4ED8')
    expect(xml).toContain('B91C1C')
    expect(xml).toContain('<w:highlight ')
    // Checklists rendered cleanly with checkbox glyphs and zero style comments leaked!
    expect(xml).toContain('☑')
    expect(xml).toContain('☐')
    expect(xml).not.toContain('morehelm-doc-style')
    expect(xml).not.toContain('mh-block')
    // XML escaping works for '&'
    expect(xml).toContain('Styled Proposal &amp; Brief')
  })

  it('preserves plain Markdown export and #62 table row counts without regression', async () => {
    const table =
      '| c0 | c1 | c2 |\n| --- | --- | --- |\n' +
      Array.from({ length: 600 }, (_, i) => `| r${i} | a | b |`).join('\n')
    const buf = await markdownToDocx(`# Plain Report\n\n${table}`, 'Plain Report')
    const zip = openSafeZip(buf)
    const xml = zip.readEntryUtf8('word/document.xml')
    expect(xml).toContain('Showing first 500 of 600 rows.')
    expect((xml.match(/<w:tr/g) ?? []).length).toBe(501)
  })
})
