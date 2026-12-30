import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'

import {
  addSlide,
  applyInlineFormat,
  applySlideLayoutChange,
  createDeckHistory,
  deleteSlide,
  duplicateSlide,
  moveSlide,
  nextSlideIndexAfterDelete,
  nextSlideIndexAfterMove,
  parseSlideDeck,
  pushDeckHistory,
  redoDeckHistory,
  serializeSlideDeck,
  undoDeckHistory,
  updateDeckMeta,
  updateSlide,
} from '../apps/web/src/rich-slides-model.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function readWeb(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, 'apps/web/src', relPath), 'utf8')
}

describe('Rich Slides data model, parsing, serialization & deck operations', () => {
  it('parses plain --- separated Markdown decks cleanly without breaking legacy decks', () => {
    const raw = [
      '# Zero-Trust Architecture',
      '',
      '**Quarterly Engineering Review**',
      '',
      '---',
      '',
      '## Key Pillars',
      '',
      '- Device isolation per user',
      '- Offline-first encryption',
      '',
      '<!-- notes: Emphasize zero cloud dependencies -->',
    ].join('\n')

    const deck = parseSlideDeck(raw)
    assert.equal(deck.meta.theme, 'midnight')
    assert.equal(deck.meta.fontFamily, 'sans')
    assert.equal(deck.slides.length, 2)
    assert.equal(deck.slides[0]?.title, 'Zero-Trust Architecture')
    assert.equal(deck.slides[0]?.layout, 'title')
    assert.equal(deck.slides[1]?.title, 'Key Pillars')
    assert.equal(deck.slides[1]?.layout, 'content')
    assert.match(deck.slides[1]?.body ?? '', /Device isolation per user/)
    assert.equal(deck.slides[1]?.notes, 'Emphasize zero cloud dependencies')
  })

  it('round-trips deck theme, slide layout, typography, colors, two-column split, and speaker notes', () => {
    const initial = parseSlideDeck('# Welcome\n\nIntro line')
    let deck = updateDeckMeta(initial, { theme: 'forest', fontFamily: 'serif' })
    deck = addSlide(deck, 0, 'two-column')
    deck = updateSlide(deck, 1, {
      title: 'Before vs After',
      body: '- Legacy manual steps\n- Slow feedback',
      rightBody: '- Live team + AI co-editing\n- 1-click Undo',
      fontScale: 'lg',
      align: 'center',
      textColor: 'accent',
      tone: 'surface',
      notes: 'Walk through the latency chart next.',
    })

    const serialized = serializeSlideDeck(deck)
    assert.match(serialized, /<!-- morehelm-deck: \{/)
    assert.match(serialized, /<!-- slide-meta: \{/)
    assert.match(serialized, /<!-- column-break -->/)
    assert.match(serialized, /<!-- speaker-notes: Walk through the latency chart next\. -->/)

    const reparsed = parseSlideDeck(serialized)
    assert.equal(reparsed.meta.theme, 'forest')
    assert.equal(reparsed.meta.fontFamily, 'serif')
    assert.equal(reparsed.slides.length, 2)
    assert.equal(reparsed.slides[1]?.layout, 'two-column')
    assert.equal(reparsed.slides[1]?.fontScale, 'lg')
    assert.equal(reparsed.slides[1]?.align, 'center')
    assert.equal(reparsed.slides[1]?.textColor, 'accent')
    assert.equal(reparsed.slides[1]?.tone, 'surface')
    assert.match(reparsed.slides[1]?.body ?? '', /Legacy manual steps/)
    assert.match(reparsed.slides[1]?.rightBody ?? '', /Live team \+ AI co-editing/)
    assert.equal(reparsed.slides[1]?.notes, 'Walk through the latency chart next.')
  })

  it('supports add, duplicate, reorder, delete (never 0 slides), inline B/I/U, and undo/redo history', () => {
    const base = parseSlideDeck('# Slide A\n\nBody A\n---\n# Slide B\n\nBody B')
    const duped = duplicateSlide(base, 0)
    assert.equal(duped.slides.length, 3)
    assert.equal(duped.slides[1]?.title, 'Slide A')
    assert.notEqual(duped.slides[0]?.id, duped.slides[1]?.id)

    const moved = moveSlide(duped, 2, 0)
    assert.equal(moved.slides[0]?.title, 'Slide B')

    const deleted = deleteSlide(moved, 0)
    assert.equal(deleted.slides.length, 2)

    const single = deleteSlide(parseSlideDeck('# Only Slide'), 0)
    assert.equal(single.slides.length, 1)

    const bolded = applyInlineFormat('Hello world', 6, 11, 'bold')
    assert.equal(bolded.text, 'Hello **world**')
    const underlined = applyInlineFormat('Key metric', 0, 3, 'underline')
    assert.equal(underlined.text, '<u>Key</u> metric')

    let history = createDeckHistory(base)
    history = pushDeckHistory(history, duped)
    history = pushDeckHistory(history, moved)
    assert.equal(history.present.slides[0]?.title, 'Slide B')
    history = undoDeckHistory(history)
    assert.equal(history.present.slides.length, 3)
    assert.equal(history.present.slides[0]?.title, 'Slide A')
    history = redoDeckHistory(history)
    assert.equal(history.present.slides[0]?.title, 'Slide B')
  })

  it('stays linear O(N) on hostile long comments and sanitizes --> in speaker notes', () => {
    const hostile = `<!-- speaker-notes: ${'a'.repeat(50_000)}\n# Safe Title\n---\n# Slide 2`
    const started = Date.now()
    const deck = parseSlideDeck(hostile)
    assert.ok(Date.now() - started < 500)
    assert.ok(deck.slides.length >= 1)

    const withClosing = updateSlide(parseSlideDeck('# S1'), 0, {
      notes: 'Watch out --> for breaks',
    })
    const out = serializeSlideDeck(withClosing)
    assert.ok(!out.includes('Watch out --> for breaks'))
  })
})

describe('RichSlidesEditor UI & offline anti-slop contracts', () => {
  it('RichSlidesEditor composes UI primitives with filmstrip, ribbon, speaker notes, and Present mode', () => {
    const src = readWeb('components/RichSlidesEditor.tsx')
    assert.match(src, /office-slides\.css/)
    assert.match(src, /slides-filmstrip/)
    assert.match(src, /slides-ribbon/)
    assert.match(src, /slides-present-overlay/)
    assert.match(src, /Speaker notes/)
    assert.match(src, /Present/)
    assert.match(src, /slides-peer-strip/)
    assert.doesNotMatch(src, /dangerouslySetInnerHTML/)
  })

  it('SlidesView in RichArtifactViews delegates cleanly to RichSlidesEditor', () => {
    const src = readWeb('components/RichArtifactViews.tsx')
    assert.match(src, /RichSlidesEditor/)
  })

  it('folds title/subtitle cleanly when switching to blank layout and keeps active index stable on delete/move', () => {
    const deck = parseSlideDeck('# Agenda\n\n- Item 1\n---\n# Slide 2\n---\n# Slide 3')
    const patch = applySlideLayoutChange(deck.slides[0]!, 'blank')
    assert.equal(patch.layout, 'blank')
    assert.equal(patch.title, '')
    assert.equal(patch.subtitle, '')
    assert.match(patch.body ?? '', /Agenda/)
    assert.match(patch.body ?? '', /Item 1/)

    const updated = updateSlide(deck, 0, patch)
    const serialized = serializeSlideDeck(updated)
    assert.equal(serialized.split('Agenda').length - 1, 1, 'blank layout must not duplicate slide title')

    // Clearing blank body must not resurrect the old title
    const cleared = updateSlide(updated, 0, { body: '' })
    assert.equal(cleared.slides[0]?.title, '')
    assert.equal(cleared.slides[0]?.body, '')

    // Deleting an earlier slide shifts currentIndex down to keep editing the same slide
    assert.equal(nextSlideIndexAfterDelete(2, 0, 2), 1)
    assert.equal(nextSlideIndexAfterDelete(0, 1, 2), 0)
    assert.equal(nextSlideIndexAfterDelete(2, 2, 2), 1)

    // Moving an adjacent slide across currentIndex keeps focus on the active slide
    assert.equal(nextSlideIndexAfterMove(0, 1, 0), 1)
    assert.equal(nextSlideIndexAfterMove(1, 0, 1), 0)
    assert.equal(nextSlideIndexAfterMove(1, 1, 0), 0)
  })

  it('guards canvas click focus, renders inline formatting, preserves undo across save, and wires ArtifactLibrary slide jump', () => {
    const slidesSrc = readWeb('components/RichSlidesEditor.tsx')
    const libSrc = readWeb('components/ArtifactLibrary.tsx')

    // Must NOT blindly steal focus from inputs/textareas/editable regions on click
    assert.doesNotMatch(slidesSrc, /onClick=\{\(\) => rootRef\.current\?\.focus\(\)\}/)
    assert.doesNotMatch(slidesSrc, /renderBody\('body', slide\.body \|\| slide\.title/)
    assert.match(slidesSrc, /parseRichInlineRuns/)
    assert.match(slidesSrc, /applySlideLayoutChange/)
    assert.match(slidesSrc, /nextSlideIndexAfterDelete/)
    assert.match(slidesSrc, /nextSlideIndexAfterMove/)
    assert.match(slidesSrc, /requestAnimationFrame/)

    // ArtifactLibrary must jump to slide anchors from Comments
    assert.match(libSrc, /parseSlideAnchor/)
    assert.match(libSrc, /jumpToSlideIndex=/)
    assert.match(libSrc, /jumpToSlideNonce=/)
  })
})
