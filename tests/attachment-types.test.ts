import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { attachmentMimeType } from '../apps/web/src/attachment-types.ts'
import { attachmentContextWarning } from '../apps/web/src/large-paste.ts'

describe('attachment types', () => {
  it('no chat or project file picker filters files: phones grey out what a filter misses', () => {
    for (const name of ['Chat', 'NewChatCanvas', 'QuickEntry', 'Projects']) {
      const source = readFileSync(new URL(`../apps/web/src/components/${name}.tsx`, import.meta.url), 'utf8')
      const pickers = source.match(/<input(?:(?!\/>)[\s\S])*?type="file"[\s\S]*?\/>/g) ?? []
      assert.ok(pickers.length > 0, name)
      for (const picker of pickers) assert.doesNotMatch(picker, /\baccept=/, name)
    }
  })

  it('goes by the extension when the browser reports another type', () => {
    assert.equal(attachmentMimeType({ name: 'site.ZIP', type: 'application/x-zip-compressed' }), 'application/zip')
    assert.equal(attachmentMimeType({ name: 'sales.csv', type: 'application/vnd.ms-excel' }), 'text/csv')
    assert.equal(attachmentMimeType({ name: 'notes.md', type: '' }), 'text/markdown')
  })

  it('keeps the reported type when the extension says nothing', () => {
    assert.equal(attachmentMimeType({ name: 'image', type: 'image/png' }), 'image/png')
    assert.equal(attachmentMimeType({ name: 'part.stl', type: '' }), '')
  })

  it('warns only about what goes into the prompt', () => {
    const warn = (mimeType: string, sizeBytes: number) => attachmentContextWarning([{ mimeType, sizeBytes }], 32_000)
    assert.match(warn('application/zip', 20_000_000) ?? '', /50k tokens/)
    assert.equal(warn('model/stl', 20_000_000), null)
    assert.match(warn('text/x-python', 90_000) ?? '', /tokens/)
  })
})
