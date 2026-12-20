/**
 * PDF text extraction tests (`src/pdf.ts`).
 *
 * Runs against generated minimal PDFs (see `helpers/pdf-fixture.ts`) —
 * no fixture files, no network, no real agent. The extractor is the same
 * pure-JS `pdf-parse` the prompt route uses.
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_PDF_PAGES,
  MAX_PDF_TEXT_CHARS,
  PdfExtractionError,
  extractPdfText,
} from '../src/pdf.js'
import { makePdf } from './helpers/pdf-fixture.js'

describe('extractPdfText', () => {
  it('extracts the text of a one-page PDF', async () => {
    const result = await extractPdfText(makePdf([['Hello PDF world']]))
    expect(result.pages).toBe(1)
    expect(result.truncated).toBe(false)
    expect(result.text).toContain('Hello PDF world')
  })

  it('extracts text from every page', async () => {
    const result = await extractPdfText(makePdf([['first page'], ['second page']]))
    expect(result.pages).toBe(2)
    expect(result.text).toContain('first page')
    expect(result.text).toContain('second page')
  })

  it('returns empty text for a PDF with no text (scanned-image style)', async () => {
    const result = await extractPdfText(makePdf([[]]))
    expect(result.pages).toBe(1)
    expect(result.truncated).toBe(false)
    expect(result.text).toBe('')
  })

  it('caps long text and notes the truncation', async () => {
    const longLine = 'x'.repeat(1000)
    const result = await extractPdfText(makePdf([Array.from({ length: 30 }, () => longLine)]))
    expect(result.truncated).toBe(true)
    expect(result.text.length).toBeLessThanOrEqual(MAX_PDF_TEXT_CHARS + 100)
    expect(result.text).toContain('truncated')
    expect(result.text).toContain('characters total')
  })

  it('caps the page count and notes the truncation', async () => {
    const pages = Array.from({ length: MAX_PDF_PAGES + 1 }, () => ['page text'])
    const result = await extractPdfText(makePdf(pages))
    expect(result.pages).toBe(MAX_PDF_PAGES + 1)
    expect(result.truncated).toBe(true)
    expect(result.text).toContain(`first ${MAX_PDF_PAGES} pages shown`)
    expect(result.text).toContain('page text')
  })

  it('rejects bytes that start with %PDF but are not a PDF', async () => {
    await expect(
      extractPdfText(Buffer.from('%PDF-1.4\nnot a real pdf at all', 'utf8')),
    ).rejects.toBeInstanceOf(PdfExtractionError)
  })

  it('rejects bytes that are not a PDF at all', async () => {
    await expect(extractPdfText(Buffer.from('hello, not a pdf', 'utf8'))).rejects.toBeInstanceOf(
      PdfExtractionError,
    )
  })
})
