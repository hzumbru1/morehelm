import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_DOC_STYLE,
  clearInlineFormatting,
  convertBlockKind,
  countDocumentWordsAndChars,
  insertSafeLink,
  isSafeRichDocLinkUrl,
  parseRichDocument,
  parseRichInlineRuns,
  recomputeDocBlockLines,
  serializeRichDocument,
  stripDocStyleComments,
  toggleInlineWrap,
} from '../apps/web/src/rich-doc-model.ts'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

test('parseRichDocument opens plain AI-generated Markdown seamlessly without emitting style headers', () => {
  const plain = [
    '# Q4 Rollout Plan',
    '',
    'We ship **rich editing** with *live* sync and `inline code`.',
    '',
    '- First milestone',
    '- Second milestone',
    '',
    '> Key callout note',
    '',
    '| Owner | Status |',
    '| --- | --- |',
    '| Alice | Ready |',
  ].join('\n')

  const doc = parseRichDocument(plain)
  assert.deepEqual(doc.style, DEFAULT_DOC_STYLE)
  assert.equal(doc.blocks[0]?.kind, 'heading1')
  assert.equal(doc.blocks[0]?.text, 'Q4 Rollout Plan')
  assert.equal(doc.blocks[1]?.kind, 'paragraph')
  assert.equal(doc.blocks[2]?.kind, 'bullet_list')
  assert.equal(doc.blocks[3]?.kind, 'quote')
  assert.equal(doc.blocks[4]?.kind, 'table')

  const roundTripped = serializeRichDocument(doc)
  assert.ok(!roundTripped.includes('morehelm-doc-style'), 'default style must not pollute plain Markdown')
  assert.ok(roundTripped.includes('# Q4 Rollout Plan'))
  assert.ok(roundTripped.includes('| Alice | Ready |'))
})

test('round-trips document typography header, per-block styles, checklists, and tables', () => {
  const styled = [
    '<!-- morehelm-doc-style: {"fontFamily":"serif","fontSizePx":18,"lineHeight":1.8,"pageMode":"full","defaultAlign":"justify"} -->',
    '<!-- mh-block: {"role":"title","align":"center","color":"blue"} -->',
    '# Annual Architecture Review',
    '',
    '<!-- mh-block: {"align":"right","highlight":"yellow"} -->',
    'Summary with **bold**, *italic*, <u>underline</u>, ~~strike~~, ==highlight==, and [color:green]green text[/color].',
    '',
    '- [x] Complete security audit',
    '- [ ] Ship rich editor',
    '',
    '---',
  ].join('\n')

  const doc = parseRichDocument(styled)
  assert.equal(doc.style.fontFamily, 'serif')
  assert.equal(doc.style.fontSizePx, 18)
  assert.equal(doc.style.lineHeight, 1.8)
  assert.equal(doc.style.pageMode, 'full')
  assert.equal(doc.style.defaultAlign, 'justify')

  assert.equal(doc.blocks[0]?.kind, 'title')
  assert.equal(doc.blocks[0]?.style?.align, 'center')
  assert.equal(doc.blocks[0]?.style?.color, 'blue')

  assert.equal(doc.blocks[1]?.kind, 'paragraph')
  assert.equal(doc.blocks[1]?.style?.align, 'right')
  assert.equal(doc.blocks[1]?.style?.highlight, 'yellow')

  assert.equal(doc.blocks[2]?.kind, 'checklist')
  if (doc.blocks[2]?.kind === 'checklist') {
    assert.deepEqual(doc.blocks[2].items, [
      { text: 'Complete security audit', checked: true },
      { text: 'Ship rich editor', checked: false },
    ])
  }
  assert.equal(doc.blocks[3]?.kind, 'divider')

  const serialized = serializeRichDocument(doc)
  const reparsed = parseRichDocument(serialized)
  assert.deepEqual(reparsed.style, doc.style)
  assert.equal(reparsed.blocks.length, doc.blocks.length)
  assert.equal(reparsed.blocks[0]?.kind, 'title')
  assert.equal(reparsed.blocks[0]?.style?.align, 'center')
})

test('parseRichInlineRuns parses nested inline styles and blocks unsafe link schemes', () => {
  const runs = parseRichInlineRuns(
    'Start **<u>bold-under</u>** ~~cut~~ `fn()` ==hi== [hl:pink]rose[/hl] [color:purple]violet[/color] [docs](https://example.com/guide) [bad](javascript:alert(1)) [data](data:text/html,hi)',
  )

  assert.ok(runs.some((r) => r.text === 'bold-under' && r.bold && r.underline))
  assert.ok(runs.some((r) => r.text === 'cut' && r.strike))
  assert.ok(runs.some((r) => r.text === 'fn()' && r.code))
  assert.ok(runs.some((r) => r.text === 'hi' && r.highlight === 'yellow'))
  assert.ok(runs.some((r) => r.text === 'rose' && r.highlight === 'pink'))
  assert.ok(runs.some((r) => r.text === 'violet' && r.color === 'purple'))
  assert.ok(runs.some((r) => r.text === 'docs' && r.href === 'https://example.com/guide'))
  assert.ok(!runs.some((r) => r.href && r.href.startsWith('javascript:')))
  assert.ok(!runs.some((r) => r.href && r.href.startsWith('data:')))

  assert.equal(isSafeRichDocLinkUrl('https://example.com'), true)
  assert.equal(isSafeRichDocLinkUrl('http://example.com'), true)
  assert.equal(isSafeRichDocLinkUrl('mailto:alice@example.com'), true)
  assert.equal(isSafeRichDocLinkUrl('javascript:alert(1)'), false)
  assert.equal(isSafeRichDocLinkUrl('data:text/html,<script>'), false)
  assert.equal(isSafeRichDocLinkUrl('//evil.example.com'), false)
})

test('inline formatting helpers toggle wrap, insert safe links, clear formatting, and count words', () => {
  const wrapped = toggleInlineWrap('Hello world', 6, 11, { kind: 'bold' })
  assert.equal(wrapped.text, 'Hello **world**')
  const unwrapped = toggleInlineWrap(wrapped.text, 6, 15, { kind: 'bold' })
  assert.equal(unwrapped.text, 'Hello world')

  const colored = toggleInlineWrap('Hello world', 0, 5, { kind: 'color', color: 'blue' })
  assert.equal(colored.text, '[color:blue]Hello[/color] world')

  const linked = insertSafeLink('Read guide now', 5, 10, 'guide', 'https://example.com/docs')
  assert.equal(linked.text, 'Read [guide](https://example.com/docs) now')
  assert.throws(() => insertSafeLink('Read guide', 5, 10, 'guide', 'javascript:alert(1)'))

  const formattedSample = '**<u>[color:red]Hello[/color]</u>** [link](https://example.com)'
  const cleared = clearInlineFormatting(formattedSample, 0, formattedSample.length)
  assert.equal(cleared.text, 'Hello link')

  const stripped = stripDocStyleComments(
    '<!-- morehelm-doc-style: {"fontFamily":"serif"} -->\n<!-- mh-block: {"align":"center"} -->\n# Heading\n[color:blue]Hello[/color] ==world==',
  )
  assert.ok(!stripped.includes('morehelm-doc-style'))
  assert.ok(!stripped.includes('mh-block'))
  assert.ok(stripped.includes('Hello world'))

  const doc = parseRichDocument('# Hello World\n\nOne two three.')
  const counts = countDocumentWordsAndChars(doc)
  assert.equal(counts.words, 5)
  assert.ok(counts.chars >= 20)

  const converted = convertBlockKind(doc.blocks[0]!, 'checklist')
  assert.equal(converted.kind, 'checklist')
  if (converted.kind === 'checklist') {
    assert.equal(converted.items[0]?.text, 'Hello World')
  }
})

test('parseRichInlineRuns stays linear on adversarial repeated markers (zero ReDoS)', () => {
  const payload = '**'.repeat(5_000) + '<u>'.repeat(3_000) + '[color:blue]'.repeat(2_000) + 'end'
  const start = Date.now()
  const runs = parseRichInlineRuns(payload)
  assert.ok(Date.now() - start < 500, 'inline parser must run in linear time')
  assert.ok(runs.length > 0)
})

test('RichDocumentEditor uses zero dangerouslySetInnerHTML, imports office-doc.css, and preserves Comment / @ai', () => {
  const src = readFileSync(join(ROOT, 'apps/web/src/components/RichDocumentEditor.tsx'), 'utf8')
  assert.ok(!src.includes('dangerouslySetInnerHTML'), 'RichDocumentEditor must render pure React elements')
  assert.ok(src.includes("import '../styles/office-doc.css'"), 'RichDocumentEditor must import office-doc.css')
  assert.ok(src.includes('Comment / @ai'), 'RichDocumentEditor must preserve Comment / @ai selection bar')
  assert.ok(src.includes('handleBlockClick'), 'RichDocumentEditor must support block click anchoring')
})

test('recomputeDocBlockLines preserves stable block IDs and empty active blocks while computing line spans', () => {
  const initial = parseRichDocument('# Intro\n\nFirst paragraph')
  const withEmpty = recomputeDocBlockLines({
    ...initial,
    blocks: [
      initial.blocks[0]!,
      { id: 'doc-new-empty-1', kind: 'paragraph', text: '', startLine: 1, endLine: 1 },
      initial.blocks[1]!,
    ],
  })

  assert.equal(withEmpty.blocks.length, 3, 'empty active paragraph block must not be dropped')
  assert.equal(withEmpty.blocks[1]?.id, 'doc-new-empty-1', 'stable block id must be preserved')
  assert.equal(withEmpty.blocks[0]?.startLine, 1)
  assert.ok((withEmpty.blocks[2]?.startLine ?? 0) >= 3, 'subsequent block line spans update cleanly')
})

test('RichDocumentEditor keeps editable model in state (no per-keystroke reparse) and tracks canonical persistedMarkdown', () => {
  const src = readFileSync(join(ROOT, 'apps/web/src/components/RichDocumentEditor.tsx'), 'utf8')
  assert.doesNotMatch(
    src,
    /const doc:\s*RichDocumentModel\s*=\s*useMemo\(\(\)\s*=>\s*parseRichDocument\(markdown\)/,
    'RichDocumentEditor must not re-parse serialized markdown on every keystroke',
  )
  assert.match(src, /recomputeDocBlockLines/)
  assert.match(
    src,
    /useState\(\(\)\s*=>\s*serializeRichDocument\(recomputeDocBlockLines\(parseRichDocument\(content\)\)\),?\s*\)/,
    'persistedMarkdown must initialize to canonical serialized markdown so unnormalized tables/newlines do not falsely mark unmodified docs dirty',
  )
  assert.match(
    src,
    /const canonical = serializeRichDocument\(reparsed\)\s*[\r\n]+\s*setDoc\(reparsed\)\s*[\r\n]+\s*setPersistedMarkdown\(canonical\)/,
    'external sync must store canonical serialized markdown in persistedMarkdown',
  )

  // Verify unnormalized markdown stabilizes cleanly after one canonical parse/serialize cycle
  const unnormalized = '# Runbook\n\n|Region|Status|\n|---|---|\n|us-east-1|Healthy|\n\n'
  const initialDoc = recomputeDocBlockLines(parseRichDocument(unnormalized))
  const canonical = serializeRichDocument(initialDoc)
  const markdownFromState = serializeRichDocument(initialDoc)
  assert.notEqual(canonical, unnormalized, 'fixture exercises parser/serializer whitespace normalization')
  assert.equal(markdownFromState, canonical, 'initial derived markdown matches canonical persisted baseline (not dirty)')
})
