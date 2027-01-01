/**
 * Text of a user's ZIP attachment: a list of its files, then the contents of the
 * readable ones. The agent also gets the archive as a file (`attachment-files.ts`);
 * this saves it the unpacking and makes the contents searchable in a project.
 *
 * Nothing is written to disk. One unreadable or oversized file is named and skipped;
 * only an archive that is broken, encrypted or unsafe as a whole is refused.
 */
import type { Buffer } from 'node:buffer'
import { isUtf8 } from 'node:buffer'
import {
  MAX_ZIP_TOTAL_BYTES,
  extractOfficeDocument,
  openSafeZip,
  type ExtractedSegment,
  type OfficeExtractResult,
} from './office-extract.js'

export const ZIP_MIME_TYPE = 'application/zip'

/** Most characters of an archive sent with a prompt; the composer's context warning assumes the same. */
export const MAX_ARCHIVE_TEXT_CHARS = 200_000

const MAX_ENTRIES = 5_000
const MAX_LISTED = 500
const MAX_FILE_BYTES = 5 * 1024 * 1024
/** One big log must not push every other file out. */
const MAX_FILE_CHARS = 50_000
/** PDF and Office files are slow to parse. */
const MAX_DOCUMENTS = 10
const DOCUMENT = /\.(?:pdf|docx|xlsx|pptx)$/i
/** What a Mac or Windows adds to archives by itself. */
const SYSTEM_FILE = /(?:^|\/)(?:__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/i
/** Listed, but not worth the space: somebody else's code and generated history. */
const BULK_FOLDER = /(?:^|\/)(?:node_modules|\.git|\.venv|__pycache__)\//

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function capped(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max).trimEnd()}\n… (truncated, ${text.length.toLocaleString('en-US')} characters total)`
}

export async function extractArchive(
  archive: Buffer,
  maxChars: number = MAX_ARCHIVE_TEXT_CHARS,
): Promise<OfficeExtractResult> {
  const zip = openSafeZip(archive, {
    maxArchiveBytes: archive.length,
    maxEntries: MAX_ENTRIES,
    // Checked per file below, so one large video doesn't refuse the whole archive.
    maxEntryBytes: Number.MAX_SAFE_INTEGER,
  })
  const depth = (path: string) => path.split('/').length
  const files = zip
    .listNames()
    .filter((path) => !SYSTEM_FILE.test(path))
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))
  if (files.length === 0) return { segments: [], text: '', truncated: false }

  const contents: ExtractedSegment[] = []
  const unread = new Map<string, string>()
  let bytesLeft = MAX_ZIP_TOTAL_BYTES
  let charsLeft = maxChars
  let documents = 0

  const read = async (path: string, size: number): Promise<string> => {
    // The declared size is also the limit, so a file that lies about it fails instead of inflating.
    const bytes = zip.readEntryBuffer(path, size)
    if (DOCUMENT.test(path)) {
      documents += 1
      return (await extractOfficeDocument(bytes, { mimeType: '', filename: path, maxChars: MAX_FILE_CHARS })).text
    }
    return isUtf8(bytes) && !bytes.includes(0) ? bytes.toString('utf8').replace(/^\uFEFF/, '') : ''
  }

  for (const path of files) {
    const size = zip.entrySize(path)
    if (size === 0) continue
    if (BULK_FOLDER.test(path)) {
      unread.set(path, 'not read')
    } else if (size > MAX_FILE_BYTES) {
      unread.set(path, 'too large to read')
    } else if (charsLeft <= 0 || size > bytesLeft || (DOCUMENT.test(path) && documents >= MAX_DOCUMENTS)) {
      unread.set(path, 'left out for length')
    } else {
      bytesLeft -= size
      const text = await read(path, size).catch(() => '')
      if (text.trim().length === 0) {
        unread.set(path, 'no readable text')
        continue
      }
      const kept = capped(text, Math.min(MAX_FILE_CHARS, charsLeft))
      contents.push({ location: path, text: kept })
      charsLeft -= kept.length
    }
  }

  const listing = files
    .slice(0, MAX_LISTED)
    .map((path) => `- ${path} (${[formatSize(zip.entrySize(path)), unread.get(path)].filter(Boolean).join(', ')})`)
  if (files.length > MAX_LISTED) listing.push(`… and ${files.length - MAX_LISTED} more`)
  const segments = [
    { location: `ZIP archive with ${files.length} ${files.length === 1 ? 'file' : 'files'}`, text: listing.join('\n') },
    ...contents,
  ]
  return {
    segments,
    text: segments.map((segment) => `[${segment.location}]\n${segment.text}`).join('\n\n'),
    truncated: contents.some((segment) => segment.text.includes('… (truncated')) || charsLeft <= 0,
  }
}
