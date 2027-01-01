import { Buffer } from 'node:buffer'
import { ZIP_MIME_TYPE, extractArchive } from './archive-extract.js'
import type { PromptAttachment } from './harness.js'
import { OFFICE_MIME_TYPES, OfficeExtractionError, extractOfficeDocument } from './office-extract.js'
import { MAX_PDF_TEXT_CHARS, extractPdfText } from './pdf.js'
import type { ChatAttachmentRow } from './routes/attachments.js'
import { BadRequestError } from './tenancy.js'

/** The text of a PDF, Office file or ZIP; undefined for types the agent reads as they are. */
async function extractText(row: ChatAttachmentRow): Promise<string | undefined> {
  const bytes = () => Buffer.from(row.data_base64, 'base64')
  if (row.mime_type === 'application/pdf') return (await extractPdfText(bytes())).text
  if (row.mime_type === ZIP_MIME_TYPE) {
    // The agent also gets the archive itself, so one the hub can't open is no reason to refuse the prompt.
    return extractArchive(bytes()).then(
      (archive) => archive.text,
      (err: unknown) => `The contents could not be listed: ${err instanceof OfficeExtractionError ? err.message : 'the archive may be corrupt'}.`,
    )
  }
  if (OFFICE_MIME_TYPES.has(row.mime_type)) {
    const options = { mimeType: row.mime_type, filename: row.filename, maxChars: MAX_PDF_TEXT_CHARS }
    return (await extractOfficeDocument(bytes(), options)).text
  }
  return undefined
}

/**
 * Convert a stored attachment row (conversation or project scope) into the
 * agent-run shape. Text is extracted here; an encrypted or corrupt file fails
 * the prompt with a clear error, so the caller runs this before quota or the
 * user message is stored.
 */
export async function toPromptAttachment(row: ChatAttachmentRow): Promise<PromptAttachment> {
  let extractedText: string | undefined
  try {
    extractedText = await extractText(row)
  } catch (err) {
    const kind = row.mime_type === 'application/pdf' ? 'PDF' : 'Office document'
    const reason = err instanceof OfficeExtractionError ? err.message : `the ${kind} may be encrypted or corrupt`
    throw new BadRequestError(`could not read the text of "${row.filename}" — ${reason}`)
  }
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    dataBase64: row.data_base64,
    ...(extractedText !== undefined ? { extractedText } : {}),
  }
}
