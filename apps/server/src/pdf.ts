/**
 * PDF text extraction for chat attachments (see docs/operations.md §4).
 *
 * A PDF attached to a prompt has its text extracted here, at prompt time,
 * and handed to the agent as context (see `PromptAttachment.extractedText`
 * in `harness.ts` and `buildPromptBlocks` in `acp/acp.ts`). Extraction runs
 * at prompt time rather than upload time so a corrupt or encrypted PDF
 * fails the prompt with a clear error before anything is stored, and so the
 * stored bytes stay the single source of truth — no extracted-text column
 * to keep in sync.
 *
 * The extractor is `pdf-parse` 1.1.1, a pure-JS wrapper around a vendored
 * pdf.js: no native dependency, no shelling out to `pdftotext` (which may
 * not exist on every host). Two quirks of that version, both handled here:
 *
 * - Import the implementation directly (`pdf-parse/lib/pdf-parse.js`).
 *   Importing the package root (`pdf-parse`) executes its `index.js`, which
 *   runs a debug block when loaded from an ES module (`module.parent` is
 *   undefined there) and crashes reading its own test fixture.
 * - Pass a real `Uint8Array`, not a Node `Buffer`. pdf.js 1.10 misreads
 *   offsets for pooled Buffers (whose `byteOffset` into the shared pool is
 *   non-zero), failing valid files with "bad XRef entry"; copying into a
 *   fresh `Uint8Array` parses the same bytes fine.
 *
 * Extraction is bounded so a huge PDF cannot blow up the prompt: at most
 * `MAX_PDF_PAGES` pages are rendered and the text is capped at
 * `MAX_PDF_TEXT_CHARS` characters, with a truncation note appended. Any
 * failure (encrypted, corrupt, unparseable) is a `PdfExtractionError` with
 * a generic message — the caller turns it into a user-facing error naming
 * the file; the parser's own message (and any stack) never reaches the
 * client.
 */
import pdfParse from 'pdf-parse/lib/pdf-parse.js'

/** Largest extracted text handed to the agent for one PDF. */
export const MAX_PDF_TEXT_CHARS = 20_000

/** Most pages rendered for one PDF (bounds work on huge documents). */
export const MAX_PDF_PAGES = 100

/** Give up on extraction after this long (a pathological PDF must not hang the prompt). */
export const MAX_PDF_EXTRACT_MS = 30_000

/** Extracted text for one PDF, ready to hand to the agent. */
export interface PdfTextResult {
  /** Trimmed text, capped at {@link MAX_PDF_TEXT_CHARS} with a truncation note when capped. */
  text: string
  /** Pages in the document (from the PDF, not the number rendered). */
  pages: number
  /** True when the text was capped (by characters or by the page limit). */
  truncated: boolean
}

/** Thrown when a PDF's text cannot be extracted (encrypted, corrupt, unparseable). */
export class PdfExtractionError extends Error {
  constructor() {
    super('could not extract text from this PDF')
    this.name = 'PdfExtractionError'
  }
}

/**
 * Extract the text of a PDF.
 *
 * Returns the text trimmed (empty when the PDF has no extractable text,
 * e.g. scanned images only) and capped as above. Throws
 * {@link PdfExtractionError} on any failure; the underlying error is never
 * surfaced, so no parser internals leak.
 */
export async function extractPdfText(bytes: Buffer): Promise<PdfTextResult> {
  const data = await parseWithTimeout(new Uint8Array(bytes))
  const rendered = data.text.trim()
  const pages = data.numpages
  if (rendered.length > MAX_PDF_TEXT_CHARS) {
    return {
      text:
        `${rendered.slice(0, MAX_PDF_TEXT_CHARS)}\n` +
        `… (truncated, ${rendered.length.toLocaleString('en-US')} characters total)`,
      pages,
      truncated: true,
    }
  }
  if (pages > MAX_PDF_PAGES) {
    return {
      text: `${rendered}\n… (truncated, first ${MAX_PDF_PAGES} pages shown)`,
      pages,
      truncated: true,
    }
  }
  return { text: rendered, pages, truncated: false }
}

/** Run pdf-parse with a timeout; any failure (or the timeout) is a {@link PdfExtractionError}. */
async function parseWithTimeout(data: Uint8Array): Promise<{ text: string; numpages: number }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      pdfParse(data, { max: MAX_PDF_PAGES }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new PdfExtractionError()), MAX_PDF_EXTRACT_MS)
      }),
    ])
    return result
  } catch {
    throw new PdfExtractionError()
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
