import { inflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { slidesToPptx } from '../src/artifact-export.js'
import { parseRichSlidesForPptx, resolvePptxDeckPalette } from '../src/office-slides-pptx.js'

function unzipEntries(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  let offset = 0
  while (offset + 30 <= buf.length) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) break
    const method = buf.readUInt16LE(offset + 8)
    const compSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8')
    const dataStart = offset + 30 + nameLen + extraLen
    const raw = buf.subarray(dataStart, dataStart + compSize)
    const content = method === 8 ? inflateRawSync(raw).toString('utf8') : raw.toString('utf8')
    out.set(name, content)
    offset = dataStart + compSize
  }
  return out
}

describe('office-slides-pptx styled native PowerPoint export', () => {
  it('parses deck metadata, slide layout/typography/alignment, column breaks, and speaker notes', () => {
    const markdown = [
      '<!-- morehelm-deck: {"theme":"forest","fontFamily":"serif"} -->',
      '<!-- slide-meta: {"layout":"title","align":"center","fontScale":"xl"} -->',
      '# Quarterly Launch',
      '',
      'Self-Hosted AI Workspace',
      '',
      '<!-- speaker-notes: Welcome everyone to the Q4 review. -->',
      '---',
      '<!-- slide-meta: {"layout":"two-column","textColor":"blue","tone":"surface"} -->',
      '## Comparison',
      '',
      '- Left point A',
      '- Left point B',
      '<!-- column-break -->',
      '- Right point C',
      '- Right point D',
      '<!-- speaker-notes: Highlight speed gains on the right column. -->',
      '---',
      '<!-- slide-meta: {"layout":"callout","align":"center","tone":"accent"} -->',
      '# 99.95%',
      '',
      'Target SLO uptime across all regions',
    ].join('\n')

    const parsed = parseRichSlidesForPptx(markdown)
    expect(parsed.deckMeta.theme).toBe('forest')
    expect(parsed.deckMeta.fontFamily).toBe('serif')
    expect(parsed.slides).toHaveLength(3)
    expect(parsed.slides[0]?.meta.layout).toBe('title')
    expect(parsed.slides[0]?.notes).toBe('Welcome everyone to the Q4 review.')
    expect(parsed.slides[1]?.meta.layout).toBe('two-column')
    expect(parsed.slides[1]?.leftBody).toContain('Left point A')
    expect(parsed.slides[1]?.rightBody).toContain('Right point C')
    expect(parsed.slides[1]?.notes).toBe('Highlight speed gains on the right column.')
    expect(parsed.slides[2]?.meta.layout).toBe('callout')

    const forestPalette = resolvePptxDeckPalette('forest', 'dark')
    const sandPalette = resolvePptxDeckPalette('sand', 'dark')
    expect(forestPalette.bg).not.toBe(sandPalette.bg)
  })

  it('exports themed PPTX with two-column shapes, callout card, Georgia font, alignment, and real notesSlides XML', async () => {
    const markdown = [
      '<!-- morehelm-deck: {"theme":"editorial","fontFamily":"serif"} -->',
      '<!-- slide-meta: {"layout":"title","align":"center"} -->',
      '# MoreHelm Studio',
      '',
      'Visual Slides & Live Collaboration',
      '',
      '<!-- speaker-notes: Open with the live editing demo & Q&A. -->',
      '---',
      '<!-- slide-meta: {"layout":"two-column"} -->',
      '## Architecture Split',
      '',
      '- Local offline UI',
      '<!-- column-break -->',
      '- Zero-dependency OOXML export',
      '<!-- speaker-notes: Explain strict XML escaping <safe> & "quoted". -->',
      '---',
      '<!-- slide-meta: {"layout":"callout","align":"center","tone":"accent"} -->',
      '# 4.5x Faster',
      '',
      'End-to-end build pipeline throughput',
    ].join('\n')

    const buffer = await slidesToPptx(markdown, 'Studio Deck', { theme: 'dark' })
    const files = unzipEntries(buffer)

    const slide1 = files.get('ppt/slides/slide1.xml') ?? ''
    const slide2 = files.get('ppt/slides/slide2.xml') ?? ''
    const slide3 = files.get('ppt/slides/slide3.xml') ?? ''
    const notes1 = files.get('ppt/notesSlides/notesSlide1.xml') ?? ''
    const notes2 = files.get('ppt/notesSlides/notesSlide2.xml') ?? ''

    // Deck serif font maps to Georgia; centered alignment maps to algn="ctr"
    expect(slide1).toContain('typeface="Georgia"')
    expect(slide1).toContain('algn="ctr"')
    expect(slide1).toContain('MoreHelm Studio')

    // Two-column layout renders distinct Left Column and Right Column boxes
    expect(slide2).toContain('Left Column')
    expect(slide2).toContain('Right Column')
    expect(slide2).toContain('Local offline UI')
    expect(slide2).toContain('Zero-dependency OOXML export')

    // Callout layout renders Callout Hero box
    expect(slide3).toContain('Callout Hero')
    expect(slide3).toContain('4.5x Faster')

    // Real OOXML speaker notes files are written and properly XML-escaped
    expect(notes1).toContain('Open with the live editing demo &amp; Q&amp;A.')
    expect(notes2).toContain('&lt;safe&gt; &amp; &quot;quoted&quot;')
  })

  it('exports <u>underline</u> as real DrawingML u="sng" formatting without leaking literal <u> tags', async () => {
    const markdown = [
      '# <u>Underlined</u> & **Bold** Title',
      '',
      '- Emphasize <u>key SLA</u> and ~~legacy~~ items',
    ].join('\n')

    const buffer = await slidesToPptx(markdown, 'Underline Deck', { theme: 'dark' })
    const files = unzipEntries(buffer)
    const slide1 = files.get('ppt/slides/slide1.xml') ?? ''

    expect(slide1).toContain('u="sng"')
    expect(slide1).toContain('strike="sngStrike"')
    expect(slide1).toContain('Underlined')
    expect(slide1).toContain('key SLA')
    expect(slide1).not.toContain('&lt;u&gt;')
    expect(slide1).not.toContain('&lt;/u&gt;')
    expect(slide1).not.toContain('~~legacy~~')
  })
})
