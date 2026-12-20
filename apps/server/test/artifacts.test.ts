/**
 * Unit tests for artifact detection (packages/shared/src/artifacts.ts,
 * docs/artifacts.md). Pure functions — no DB, no server boot.
 */
import { describe, expect, it } from 'vitest'
import {
  artifactFilename,
  artifactFromFileContent,
  extractArtifacts,
  extractArtifactsFromMessages,
  languageForFilePath,
} from '@overseeker/shared'

describe('extractArtifacts', () => {
  it('ignores prose, inline code and unfenced text', () => {
    expect(extractArtifacts('m1', 'Hello `world`, no fences here.')).toEqual([])
    expect(extractArtifacts('m1', '    indented code block\n    more')).toEqual([])
  })

  it('ignores fences with no language or an unlisted language', () => {
    expect(extractArtifacts('m1', '```\nplain\n```')).toEqual([])
    expect(extractArtifacts('m1', '```brainfuck\n+++\n```')).toEqual([])
    expect(extractArtifacts('m1', '```mermaid\ngraph TD; A-->B\n```')).toEqual([])
  })

  it('extracts a code artifact with canonical language and first-line title', () => {
    const [artifact] = extractArtifacts('m1', 'Here:\n\n```js\nconst x = 1\nconsole.log(x)\n```\nDone.')
    expect(artifact).toMatchObject({
      id: 'm1#artifact-0',
      messageId: 'm1',
      source: 'message',
      language: 'javascript',
      kind: 'code',
      title: 'const x = 1',
      content: 'const x = 1\nconsole.log(x)',
    })
  })

  it('maps html, markdown and svg fences to their kinds', () => {
    const artifacts = extractArtifacts(
      'm1',
      '```html\n<title>Page</title>\n```\n```md\n# Notes\nbody\n```\n```svg\n<svg><title>Logo</title></svg>\n```',
    )
    expect(artifacts.map((a) => [a.language, a.kind, a.title])).toEqual([
      ['html', 'html', 'Page'],
      ['markdown', 'markdown', 'Notes'],
      ['svg', 'svg', 'Logo'],
    ])
  })

  it('falls back to "<Language> <n>" titles when nothing better exists', () => {
    const [a, b] = extractArtifacts('m1', '```python\n\n```\n```html\n<p>no title</p>\n```')
    expect(a.title).toBe('Python 1')
    expect(b.title).toBe('Html 2')
  })

  it('uses the first h1 for html without a title, stripping tags from the match', () => {
    const [artifact] = extractArtifacts('m1', '```html\n<h1 class="x">Welcome</h1>\n```')
    expect(artifact.title).toBe('Welcome')
  })

  it('truncates long titles to 200 characters, keeping >60-char titles intact', () => {
    const hundred = 'x'.repeat(100)
    const [kept] = extractArtifacts('m1', '```md\n# ' + hundred + '\n```')
    expect(kept.title).toBe(hundred)
    const long = 'x'.repeat(300)
    const [artifact] = extractArtifacts('m1', '```md\n# ' + long + '\n```')
    expect(artifact.title.length).toBe(200)
    expect(artifact.title.endsWith('…')).toBe(true)
  })

  it('supports tilde fences and closing fences longer than the opener', () => {
    const artifacts = extractArtifacts('m1', '~~~ts\nlet a = 1\n~~~~\nafter')
    expect(artifacts).toHaveLength(1)
    expect(artifacts[0].language).toBe('typescript')
    expect(artifacts[0].content).toBe('let a = 1')
  })

  it('does not close a fence on a shorter or different-char fence line', () => {
    const [artifact] = extractArtifacts('m1', '````md\n```\ninner\n````')
    expect(artifact.content).toBe('```\ninner')
  })

  it('yields an artifact for an unterminated (streaming) fence', () => {
    const artifacts = extractArtifacts('m1', 'Working…\n```html\n<p>partial')
    expect(artifacts).toHaveLength(1)
    expect(artifacts[0].content).toBe('<p>partial')
  })

  it('parses info strings with attributes and case-insensitively', () => {
    const [a] = extractArtifacts('m1', '```TypeScript {1,2}\nconst a = 1\n```')
    expect(a.language).toBe('typescript')
    const [b] = extractArtifacts('m1', '```python title="x.py"\nprint(1)\n```')
    expect(b.language).toBe('python')
  })

  it('keeps multiple artifacts in one message in order with distinct ids', () => {
    const artifacts = extractArtifacts('m1', '```css\na{}\n```\ntext\n```css\nb{}\n```')
    expect(artifacts.map((a) => a.id)).toEqual(['m1#artifact-0', 'm1#artifact-1'])
    expect(artifacts.map((a) => a.title)).toEqual(['a{}', 'b{}'])
  })
})

describe('extractArtifactsFromMessages', () => {
  it('only derives artifacts from assistant messages, in message order', () => {
    const artifacts = extractArtifactsFromMessages([
      { id: 'u1', role: 'user', content: '```js\nuser code\n```' },
      { id: 'a1', role: 'assistant', content: '```js\nfirst\n```' },
      { id: 'a2', role: 'assistant', content: 'no artifacts' },
      { id: 'a3', role: 'assistant', content: '```js\nsecond\n```' },
    ])
    expect(artifacts.map((a) => a.content)).toEqual(['first', 'second'])
    expect(artifacts.map((a) => a.messageId)).toEqual(['a1', 'a3'])
  })
})

describe('file artifacts', () => {
  it('maps extensions to languages and rejects non-text paths', () => {
    expect(languageForFilePath('src/app.tsx')).toBe('tsx')
    expect(languageForFilePath('docs/guide.md')).toBe('markdown')
    expect(languageForFilePath('logo.svg')).toBe('svg')
    expect(languageForFilePath('photo.png')).toBeNull()
    expect(languageForFilePath('component.vue')).toBe('vue')
    expect(languageForFilePath('Makefile')).toBeNull()
    expect(languageForFilePath('.gitignore')).toBeNull()
  })

  it('builds a file artifact titled by basename', () => {
    const artifact = artifactFromFileContent('src/index.html', '<title>T</title>')
    expect(artifact).toMatchObject({
      id: 'file:src/index.html',
      filePath: 'src/index.html',
      source: 'file',
      kind: 'html',
      title: 'index.html',
    })
  })
})

describe('artifactFilename', () => {
  it('slugifies the title with the language extension', () => {
    expect(artifactFilename({ title: 'My Cool Page!', language: 'html' })).toBe('my-cool-page.html')
    expect(artifactFilename({ title: 'Notes', language: 'markdown' })).toBe('notes.md')
    expect(artifactFilename({ title: 'x', language: 'python', filePath: 'a/b.py' })).toBe('b.py')
  })
})
