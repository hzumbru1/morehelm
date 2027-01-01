/**
 * Safe, zero-dependency document text extraction for Office Open XML
 * (`.docx`, `.xlsx`, `.pptx`), structured text (`.csv`, `.tsv`, `.md`,
 * `.txt`, `.json`), and PDF (reusing {@link extractPdfText}).
 *
 * Security invariants:
 * - Strict in-memory ZIP reader backed by Node's built-in `zlib.inflateRawSync`:
 *   - Enforces max archive size ({@link MAX_ZIP_ARCHIVE_BYTES}),
 *     max entry count ({@link MAX_ZIP_ENTRIES}),
 *     max decompressed bytes per entry ({@link MAX_ZIP_ENTRY_BYTES}, 10 MB),
 *     and max cumulative decompressed bytes ({@link MAX_ZIP_TOTAL_BYTES}, 25 MB).
 *   - Rejects path traversal (`..`, absolute paths, drive letters, NUL bytes),
 *     encrypted entries, multi-disk archives, ZIP64 overflows, and zip bombs
 *     (both via header size validation and `inflateRawSync`'s `maxOutputLength`).
 * - Strict O(N) forward-scan XML tokenizer and single-pass XML entity decoder:
 *   - Never parses DTDs or external entities (XXE-immune).
 *   - Never uses nested or backtracking regular expressions (ReDoS-immune).
 *   - Never double-unescapes XML entities (`&amp;lt;` decodes once to `&lt;`).
 */
import { Buffer } from 'node:buffer'
import { inflateRawSync } from 'node:zlib'
import { extractPdfText } from './pdf.js'

/** Largest compressed archive accepted by the office extractor (10 MiB). */
export const MAX_ZIP_ARCHIVE_BYTES = 10 * 1024 * 1024
/** Most entries allowed in one OOXML ZIP archive. */
export const MAX_ZIP_ENTRIES = 512
/** Most decompressed bytes allowed for any single ZIP entry (10 MiB). */
export const MAX_ZIP_ENTRY_BYTES = 10 * 1024 * 1024
/** Most cumulative decompressed bytes allowed across an entire ZIP archive (25 MiB). */
export const MAX_ZIP_TOTAL_BYTES = 25 * 1024 * 1024

/** Default extracted character cap when no caller override is passed. */
export const DEFAULT_MAX_OFFICE_TEXT_CHARS = 200_000

export const DOCX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const XLSX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const PPTX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'

export const OFFICE_MIME_TYPES: ReadonlySet<string> = new Set([
  DOCX_MIME_TYPE,
  XLSX_MIME_TYPE,
  PPTX_MIME_TYPE,
])

/** One extracted segment with its exact human-readable location label. */
export interface ExtractedSegment {
  /** Exact location label: `Page N`, `Sheet "Name"`, `Slide N`, or `Section N`. */
  location: string
  /** Cleaned plain text content for this segment. */
  text: string
}

/** Result of extracting structured text from a document. */
export interface OfficeExtractResult {
  segments: ExtractedSegment[]
  /** Combined document text with location headers, capped at `maxChars`. */
  text: string
  /** True when the extracted text was truncated by the character cap. */
  truncated: boolean
}

/** Parsed cell from a worksheet, useful for inspection and round-trip tests. */
export interface ParsedXlsxCell {
  ref: string
  row: number
  col: number
  type: string
  value: string
  formula?: string
}

/** Parsed worksheet from an `.xlsx` workbook. */
export interface ParsedXlsxSheet {
  name: string
  path: string
  colWidths: Array<{ min: number; max: number; width: number }>
  rows: string[][]
  cells: ParsedXlsxCell[]
}

/** Parsed workbook structure from an `.xlsx` archive. */
export interface ParsedXlsxWorkbook {
  sheets: ParsedXlsxSheet[]
}

/** Thrown when an Office or archive document is malformed, encrypted, or exceeds safety limits. */
export class OfficeExtractionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OfficeExtractionError'
  }
}

/* ---------------------------------------------------------- Safe ZIP -- */

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

interface ZipEntryRecord {
  name: string
  isDir: boolean
  method: number
  flags: number
  compSize: number
  uncompSize: number
  localHeaderOffset: number
}

export interface SafeZipReader {
  listNames(): string[]
  has(path: string): boolean
  /** Uncompressed size the archive declares for an entry. */
  entrySize(path: string): number
  /** `maxBytes` tightens the archive's own per-entry limit. */
  readEntryBuffer(path: string, maxBytes?: number): Buffer
  readEntryUtf8(path: string): string
}

/** Normalize and validate a ZIP entry path, rejecting traversal, absolute paths, and NULs. */
function normalizeSafeZipPath(rawName: string): { path: string; isDir: boolean } {
  if (!rawName || rawName.includes('\0')) {
    throw new OfficeExtractionError('archive contains an invalid entry name')
  }
  const slashed = rawName.replace(/\\/g, '/')
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) {
    throw new OfficeExtractionError('archive contains an unsafe absolute path')
  }
  const isDir = slashed.endsWith('/')
  const trimmed = isDir ? slashed.slice(0, -1) : slashed
  const rawParts = trimmed.split('/')
  const cleanParts: string[] = []
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i]!
    if (part === '..') {
      throw new OfficeExtractionError('archive contains a path traversal entry')
    }
    if (part === '.' && i === 0) continue
    if (part === '.' || part === '') {
      throw new OfficeExtractionError('archive contains a malformed entry path')
    }
    cleanParts.push(part)
  }
  if (cleanParts.length === 0) {
    if (isDir) return { path: '', isDir: true }
    throw new OfficeExtractionError('archive contains an empty entry path')
  }
  return { path: cleanParts.join('/'), isDir }
}

function findEocdOffset(buf: Buffer): number {
  const minPos = Math.max(0, buf.length - 65_557)
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) return i
    }
  }
  return -1
}

export interface SafeZipLimits {
  maxArchiveBytes?: number
  maxEntries?: number
  maxEntryBytes?: number
  maxTotalBytes?: number
}

/**
 * Open and validate a ZIP archive in memory with strict zip-bomb and
 * path-traversal limits. Decompression happens lazily per entry while tracking
 * cumulative output bytes across the archive.
 */
export function openSafeZip(archive: Buffer, limits: SafeZipLimits = {}): SafeZipReader {
  const maxArchiveBytes = limits.maxArchiveBytes ?? MAX_ZIP_ARCHIVE_BYTES
  const maxEntries = limits.maxEntries ?? MAX_ZIP_ENTRIES
  const maxEntryBytes = limits.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES

  if (archive.length === 0) throw new OfficeExtractionError('archive is empty')
  if (archive.length > maxArchiveBytes) {
    throw new OfficeExtractionError(`archive exceeds maximum size of ${maxArchiveBytes} bytes`)
  }
  if (archive.length < 22) {
    throw new OfficeExtractionError('not a valid ZIP archive')
  }

  const eocdOffset = findEocdOffset(archive)
  if (eocdOffset < 0) {
    throw new OfficeExtractionError('not a valid ZIP archive (missing central directory)')
  }

  const diskNum = archive.readUInt16LE(eocdOffset + 4)
  const cdDisk = archive.readUInt16LE(eocdOffset + 6)
  const entriesOnDisk = archive.readUInt16LE(eocdOffset + 8)
  const totalEntries = archive.readUInt16LE(eocdOffset + 10)
  const cdSize = archive.readUInt32LE(eocdOffset + 12)
  const cdOffset = archive.readUInt32LE(eocdOffset + 16)

  if (diskNum !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new OfficeExtractionError('multi-disk ZIP archives are not supported')
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new OfficeExtractionError('ZIP64 archives are not supported')
  }
  if (totalEntries > maxEntries) {
    throw new OfficeExtractionError(`archive exceeds maximum entry count of ${maxEntries}`)
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new OfficeExtractionError('corrupt ZIP archive (central directory out of bounds)')
  }

  const entries = new Map<string, ZipEntryRecord>()
  let cursor = cdOffset
  let seen = 0

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new OfficeExtractionError('corrupt ZIP archive (truncated central directory)')
    }
    if (archive.readUInt32LE(cursor) !== CD_SIG) {
      throw new OfficeExtractionError('corrupt ZIP archive (invalid central directory header)')
    }
    const flags = archive.readUInt16LE(cursor + 8)
    const method = archive.readUInt16LE(cursor + 10)
    const compSize = archive.readUInt32LE(cursor + 20)
    const uncompSize = archive.readUInt32LE(cursor + 24)
    const nameLen = archive.readUInt16LE(cursor + 28)
    const extraLen = archive.readUInt16LE(cursor + 30)
    const commentLen = archive.readUInt16LE(cursor + 32)
    const localHeaderOffset = archive.readUInt32LE(cursor + 42)
    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen
    if (headerEnd > cdOffset + cdSize) {
      throw new OfficeExtractionError('corrupt ZIP archive (truncated central directory entry)')
    }

    const rawName = archive.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    const { path: normalized, isDir } = normalizeSafeZipPath(rawName)

    if ((flags & 0x1) !== 0) {
      throw new OfficeExtractionError('encrypted files are not supported')
    }
    if (uncompSize > maxEntryBytes) {
      throw new OfficeExtractionError(
        `archive entry "${normalized}" exceeds maximum uncompressed size of ${maxEntryBytes} bytes`,
      )
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new OfficeExtractionError('ZIP64 entries are not supported')
    }

    seen += 1
    if (seen > maxEntries) {
      throw new OfficeExtractionError(`archive exceeds maximum entry count of ${maxEntries}`)
    }
    if (!isDir && normalized) {
      entries.set(normalized, {
        name: normalized,
        isDir: false,
        method,
        flags,
        compSize,
        uncompSize,
        localHeaderOffset,
      })
    }
    cursor = headerEnd
  }

  let totalDecompressed = 0
  const cache = new Map<string, Buffer>()

  function readEntryBuffer(targetPath: string, maxBytes: number = maxEntryBytes): Buffer {
    const clean = targetPath.replace(/^\/+/, '')
    const cached = cache.get(clean)
    if (cached) return cached

    const entry = entries.get(clean)
    if (!entry) {
      throw new OfficeExtractionError(`archive entry "${clean}" not found`)
    }
    if (entry.localHeaderOffset >= cdOffset || entry.localHeaderOffset + 30 > cdOffset) {
      throw new OfficeExtractionError('corrupt ZIP archive (local file header out of bounds)')
    }
    if (archive.readUInt32LE(entry.localHeaderOffset) !== LFH_SIG) {
      throw new OfficeExtractionError('corrupt ZIP archive (invalid local file header)')
    }
    if ((archive.readUInt16LE(entry.localHeaderOffset + 6) & 0x1) !== 0) {
      throw new OfficeExtractionError('encrypted files are not supported')
    }
    const lfhNameLen = archive.readUInt16LE(entry.localHeaderOffset + 26)
    const lfhExtraLen = archive.readUInt16LE(entry.localHeaderOffset + 28)
    const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen
    const dataEnd = dataStart + entry.compSize
    if (dataEnd > cdOffset || dataEnd > archive.length) {
      throw new OfficeExtractionError('corrupt ZIP archive (truncated entry payload)')
    }

    const remainingTotal = maxTotalBytes - totalDecompressed
    if (remainingTotal < 0) {
      throw new OfficeExtractionError(
        `archive exceeds maximum total uncompressed size of ${maxTotalBytes} bytes`,
      )
    }
    const allowedBytes = Math.min(maxEntryBytes, maxBytes, remainingTotal)
    if (entry.uncompSize > allowedBytes) {
      throw new OfficeExtractionError(
        `archive entry "${clean}" exceeds maximum uncompressed size`,
      )
    }
    const compressed = archive.subarray(dataStart, dataEnd)

    let raw: Buffer
    if (entry.method === 0) {
      if (compressed.length > allowedBytes) {
        throw new OfficeExtractionError(
          `archive entry "${clean}" exceeds maximum uncompressed size`,
        )
      }
      raw = compressed
    } else if (entry.method === 8) {
      try {
        // Node's inflateRawSync requires maxOutputLength >= 1; allow 1 byte when
        // remaining budget is 0 so truly empty entries pass and non-empty fail cleanly.
        raw = inflateRawSync(compressed, { maxOutputLength: Math.max(1, allowedBytes) })
      } catch {
        throw new OfficeExtractionError(
          `archive entry "${clean}" could not be decompressed or exceeds size limits`,
        )
      }
      if (raw.length > allowedBytes) {
        throw new OfficeExtractionError(
          `archive entry "${clean}" exceeds maximum uncompressed size`,
        )
      }
    } else {
      throw new OfficeExtractionError(
        `unsupported ZIP compression method (${entry.method})`,
      )
    }

    totalDecompressed += raw.length
    if (totalDecompressed > maxTotalBytes) {
      throw new OfficeExtractionError(
        `archive exceeds maximum total uncompressed size of ${maxTotalBytes} bytes`,
      )
    }
    cache.set(clean, raw)
    return raw
  }

  return {
    listNames: () => [...entries.keys()],
    has: (path: string) => entries.has(path.replace(/^\/+/, '')),
    entrySize: (path: string) => entries.get(path)?.uncompSize ?? 0,
    readEntryBuffer,
    readEntryUtf8: (path: string) => readEntryBuffer(path).toString('utf8'),
  }
}

/* ----------------------------------------------------- O(N) XML Scan -- */

/**
 * Single-pass, ReDoS-free XML entity decoder.
 * Decodes `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, and numeric character
 * references (`&#123;`, `&#x1F600;`) in one forward sweep without ever
 * double-unescaping.
 */
export function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  let out = ''
  let i = 0
  const len = text.length
  while (i < len) {
    const amp = text.indexOf('&', i)
    if (amp === -1) {
      out += text.slice(i)
      break
    }
    if (amp > i) out += text.slice(i, amp)
    const semi = text.indexOf(';', amp + 1)
    if (semi === -1 || semi - amp > 12) {
      out += '&'
      i = amp + 1
      continue
    }
    const entity = text.slice(amp + 1, semi)
    let decoded: string | null = null
    if (entity === 'amp') decoded = '&'
    else if (entity === 'lt') decoded = '<'
    else if (entity === 'gt') decoded = '>'
    else if (entity === 'quot') decoded = '"'
    else if (entity === 'apos') decoded = "'"
    else if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const hex = entity.slice(2)
      if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
        const cp = Number.parseInt(hex, 16)
        if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
          decoded = String.fromCodePoint(cp)
        }
      }
    } else if (entity.startsWith('#')) {
      const dec = entity.slice(1)
      if (/^[0-9]{1,7}$/.test(dec)) {
        const cp = Number.parseInt(dec, 10)
        if (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
          decoded = String.fromCodePoint(cp)
        }
      }
    }
    if (decoded !== null) {
      out += decoded
      i = semi + 1
    } else {
      out += '&'
      i = amp + 1
    }
  }
  return out
}

type XmlToken =
  | { kind: 'open'; name: string; local: string; attrs: Record<string, string>; selfClosing: boolean }
  | { kind: 'close'; name: string; local: string }
  | { kind: 'text'; text: string }

function localTagName(raw: string): string {
  const colon = raw.indexOf(':')
  return colon >= 0 ? raw.slice(colon + 1) : raw
}

const FORBIDDEN_XML_ATTR_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

export function parseXmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null) as Record<string, string>
  let i = 0
  const len = raw.length
  while (i < len) {
    while (i < len && raw.charCodeAt(i) <= 32) i += 1
    if (i >= len) break
    const nameStart = i
    while (i < len && raw.charCodeAt(i) > 32 && raw[i] !== '=' && raw[i] !== '/') i += 1
    const name = raw.slice(nameStart, i)
    if (!name) {
      i += 1
      continue
    }
    while (i < len && raw.charCodeAt(i) <= 32) i += 1
    if (i >= len || raw[i] !== '=') continue
    i += 1 // skip '='
    while (i < len && raw.charCodeAt(i) <= 32) i += 1
    if (i >= len) break
    const quote = raw[i]
    let val: string
    if (quote === '"' || quote === "'") {
      i += 1
      const valStart = i
      const close = raw.indexOf(quote, valStart)
      if (close === -1) break
      val = decodeXmlEntities(raw.slice(valStart, close))
      i = close + 1
    } else {
      const valStart = i
      while (i < len && raw.charCodeAt(i) > 32 && raw[i] !== '/') i += 1
      val = decodeXmlEntities(raw.slice(valStart, i))
    }
    const local = localTagName(name)
    if (!FORBIDDEN_XML_ATTR_KEYS.has(name) && !FORBIDDEN_XML_ATTR_KEYS.has(local)) {
      attrs[name] = val
      if (!(local in attrs)) {
        attrs[local] = val
      }
    }
  }
  return attrs
}

/**
 * Linear O(N) XML token scanner. Skips comments, processing instructions, and
 * DOCTYPE declarations without ever evaluating DTDs or external entities.
 */
function scanXml(xml: string, onToken: (token: XmlToken) => void): void {
  let i = 0
  const len = xml.length
  while (i < len) {
    const lt = xml.indexOf('<', i)
    if (lt === -1) {
      if (i < len) onToken({ kind: 'text', text: decodeXmlEntities(xml.slice(i)) })
      break
    }
    if (lt > i) {
      onToken({ kind: 'text', text: decodeXmlEntities(xml.slice(i, lt)) })
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4)
      i = end === -1 ? len : end + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9)
      if (end === -1) {
        onToken({ kind: 'text', text: xml.slice(lt + 9) })
        break
      }
      onToken({ kind: 'text', text: xml.slice(lt + 9, end) })
      i = end + 3
      continue
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2)
      i = end === -1 ? len : end + 2
      continue
    }
    if (xml.startsWith('<!', lt)) {
      // Skip DOCTYPE / declarations safely (handle optional internal subset `[...]`).
      let cursor = lt + 2
      let bracketDepth = 0
      let quote: string | null = null
      while (cursor < len) {
        const ch = xml[cursor]!
        if (quote) {
          if (ch === quote) quote = null
        } else if (ch === '"' || ch === "'") {
          quote = ch
        } else if (ch === '[') {
          bracketDepth += 1
        } else if (ch === ']' && bracketDepth > 0) {
          bracketDepth -= 1
        } else if (ch === '>' && bracketDepth === 0) {
          cursor += 1
          break
        }
        cursor += 1
      }
      i = cursor
      continue
    }

    // Find closing '>' outside quoted attribute values.
    let cursor = lt + 1
    let quote: string | null = null
    while (cursor < len) {
      const ch = xml[cursor]!
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      cursor += 1
    }
    if (cursor >= len) break
    const inside = xml.slice(lt + 1, cursor).trim()
    i = cursor + 1
    if (!inside) continue

    if (inside.startsWith('/')) {
      const rawName = inside.slice(1).trim().split(/\s+/, 1)[0] ?? ''
      if (rawName) onToken({ kind: 'close', name: rawName, local: localTagName(rawName) })
      continue
    }

    const selfClosing = inside.endsWith('/')
    const body = selfClosing ? inside.slice(0, -1).trim() : inside
    let spaceIdx = -1
    for (let k = 0; k < body.length; k += 1) {
      if (body.charCodeAt(k) <= 32) {
        spaceIdx = k
        break
      }
    }
    const name = spaceIdx === -1 ? body : body.slice(0, spaceIdx)
    if (!name) continue
    const attrStr = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1)
    const attrs = attrStr
      ? parseXmlAttributes(attrStr)
      : (Object.create(null) as Record<string, string>)
    onToken({ kind: 'open', name, local: localTagName(name), attrs, selfClosing })
  }
}

/* ----------------------------------------------------------- DOCX ----- */

function extractDocxSegments(bytes: Buffer): ExtractedSegment[] {
  const zip = openSafeZip(bytes)
  if (!zip.has('word/document.xml')) {
    throw new OfficeExtractionError('DOCX archive is missing word/document.xml')
  }
  const xml = zip.readEntryUtf8('word/document.xml')

  interface DocBlock {
    text: string
    isHeading: boolean
    pageBreakBefore: boolean
  }

  const blocks: DocBlock[] = []
  let tableDepth = 0
  let inRow = false
  let inCell = false
  let inParagraph = false
  let inText = false
  let currentPara = ''
  let currentParaHeading = false
  let pendingPageBreak = false
  let currentCellParas: string[] = []
  let currentRowCells: string[] = []
  let currentTableRows: string[] = []

  const flushParagraph = () => {
    const cleaned = currentPara.replace(/[ \t]+\n/g, '\n').trim()
    if (inCell) {
      if (cleaned) currentCellParas.push(cleaned)
    } else if (cleaned) {
      blocks.push({
        text: cleaned,
        isHeading: currentParaHeading,
        pageBreakBefore: pendingPageBreak,
      })
      pendingPageBreak = false
    }
    currentPara = ''
    currentParaHeading = false
  }

  scanXml(xml, (tok) => {
    if (tok.kind === 'open') {
      if (tok.local === 'tbl') {
        tableDepth += 1
        if (tableDepth === 1) currentTableRows = []
      } else if (tok.local === 'tr' && tableDepth === 1) {
        inRow = true
        currentRowCells = []
      } else if (tok.local === 'tc' && tableDepth === 1 && inRow) {
        inCell = true
        currentCellParas = []
      } else if (tok.local === 'p') {
        inParagraph = true
        currentPara = ''
        currentParaHeading = false
      } else if (tok.local === 'pStyle' && inParagraph) {
        const val = (tok.attrs.val ?? '').toLowerCase()
        if (val.startsWith('heading') || val === 'title' || val === 'subtitle') {
          currentParaHeading = true
        }
      } else if (tok.local === 't' && inParagraph) {
        if (!tok.selfClosing) inText = true
      } else if (tok.local === 'tab' && inParagraph) {
        currentPara += '\t'
      } else if (tok.local === 'br') {
        const brType = (tok.attrs.type ?? '').toLowerCase()
        if (brType === 'page') {
          if (currentPara.trim()) flushParagraph()
          pendingPageBreak = true
        } else if (inParagraph) {
          currentPara += '\n'
        }
      } else if (tok.local === 'cr' && inParagraph) {
        currentPara += '\n'
      } else if (tok.local === 'lastRenderedPageBreak') {
        if (currentPara.trim()) flushParagraph()
        pendingPageBreak = true
      }
      if (tok.selfClosing && tok.local === 'p') {
        inParagraph = false
      }
    } else if (tok.kind === 'text') {
      if (inText && inParagraph) currentPara += tok.text
    } else if (tok.kind === 'close') {
      if (tok.local === 't') {
        inText = false
      } else if (tok.local === 'p') {
        if (inParagraph) flushParagraph()
        inParagraph = false
        inText = false
      } else if (tok.local === 'tc' && tableDepth === 1 && inCell) {
        currentRowCells.push(currentCellParas.join(' ').replace(/\s+/g, ' ').trim())
        currentCellParas = []
        inCell = false
      } else if (tok.local === 'tr' && tableDepth === 1 && inRow) {
        if (currentRowCells.some((cell) => cell.length > 0)) {
          currentTableRows.push(currentRowCells.join(' | '))
        }
        currentRowCells = []
        inRow = false
      } else if (tok.local === 'tbl' && tableDepth > 0) {
        if (tableDepth === 1 && currentTableRows.length > 0) {
          blocks.push({
            text: currentTableRows.join('\n'),
            isHeading: false,
            pageBreakBefore: pendingPageBreak,
          })
          pendingPageBreak = false
          currentTableRows = []
        }
        tableDepth -= 1
      }
    }
  })

  if (blocks.length === 0) return []

  const hasExplicitPages = blocks.some((b) => b.pageBreakBefore)
  if (hasExplicitPages) {
    const pages: string[][] = [[]]
    for (const block of blocks) {
      if (block.pageBreakBefore && pages[pages.length - 1]!.length > 0) {
        pages.push([])
      }
      pages[pages.length - 1]!.push(block.text)
    }
    return pages
      .map((items, idx) => ({
        location: `Page ${idx + 1}`,
        text: items.join('\n\n').trim(),
      }))
      .filter((seg) => seg.text.length > 0)
  }

  // Group into logical sections by headings (or chunk ~2500 chars per section).
  const sections: string[][] = [[]]
  let currentChars = 0
  for (const block of blocks) {
    const current = sections[sections.length - 1]!
    if (
      current.length > 0 &&
      (block.isHeading || currentChars + block.text.length > 2_500)
    ) {
      sections.push([block.text])
      currentChars = block.text.length
    } else {
      current.push(block.text)
      currentChars += block.text.length
    }
  }
  return sections
    .map((items, idx) => ({
      location: `Section ${idx + 1}`,
      text: items.join('\n\n').trim(),
    }))
    .filter((seg) => seg.text.length > 0)
}

/* ----------------------------------------------------------- XLSX ----- */

function parseCellCoords(ref: string): { row: number; col: number } | null {
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/.exec(ref.trim())
  if (!match) return null
  const letters = match[1]!.toUpperCase()
  const rowNum = Number(match[2]!)
  if (!Number.isSafeInteger(rowNum) || rowNum < 1) return null
  let col = 0
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64)
  }
  return { row: rowNum - 1, col: col - 1 }
}

function resolveZipRelativePath(baseDir: string, target: string): string {
  const cleanTarget = target.replace(/\\/g, '/')
  const combined = cleanTarget.startsWith('/')
    ? cleanTarget.slice(1)
    : baseDir
      ? `${baseDir}/${cleanTarget}`
      : cleanTarget
  const out: string[] = []
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (out.length === 0) throw new OfficeExtractionError('invalid relative worksheet path')
      out.pop()
    } else {
      out.push(part)
    }
  }
  return out.join('/')
}

/**
 * Parse an `.xlsx` workbook into structured sheets, rows, cells (including
 * `<f>` formulas and cached `<v>` values), and column widths.
 */
export function parseXlsxWorkbook(bytes: Buffer): ParsedXlsxWorkbook {
  const zip = openSafeZip(bytes)

  // 1. Parse shared strings (optional — inlineStr workbooks may omit this file).
  const sharedStrings: string[] = []
  if (zip.has('xl/sharedStrings.xml')) {
    const ssXml = zip.readEntryUtf8('xl/sharedStrings.xml')
    let inSi = false
    let inT = false
    let current = ''
    scanXml(ssXml, (tok) => {
      if (tok.kind === 'open') {
        if (tok.local === 'si') {
          inSi = true
          current = ''
          if (tok.selfClosing) {
            sharedStrings.push('')
            inSi = false
          }
        } else if (tok.local === 't' && inSi && !tok.selfClosing) {
          inT = true
        }
      } else if (tok.kind === 'text') {
        if (inSi && inT) current += tok.text
      } else if (tok.kind === 'close') {
        if (tok.local === 't') inT = false
        else if (tok.local === 'si' && inSi) {
          sharedStrings.push(current)
          current = ''
          inSi = false
          inT = false
        }
      }
    })
  }

  // 2. Parse workbook relationships (rId -> target worksheet path).
  const relTargets = new Map<string, string>()
  if (zip.has('xl/_rels/workbook.xml.rels')) {
    const relsXml = zip.readEntryUtf8('xl/_rels/workbook.xml.rels')
    scanXml(relsXml, (tok) => {
      if (tok.kind === 'open' && tok.local === 'Relationship') {
        const id = tok.attrs.Id
        const target = tok.attrs.Target
        if (id && target) {
          relTargets.set(id, resolveZipRelativePath('xl', target))
        }
      }
    })
  }

  // 3. Parse xl/workbook.xml for ordered sheets and names.
  const sheetSpecs: Array<{ name: string; path: string }> = []
  if (zip.has('xl/workbook.xml')) {
    const wbXml = zip.readEntryUtf8('xl/workbook.xml')
    let sheetIdx = 0
    scanXml(wbXml, (tok) => {
      if (tok.kind === 'open' && tok.local === 'sheet') {
        sheetIdx += 1
        const name = (tok.attrs.name ?? `Sheet${sheetIdx}`).trim() || `Sheet${sheetIdx}`
        const rId = tok.attrs['r:id'] ?? tok.attrs.id
        const resolved = (rId && relTargets.get(rId)) || `xl/worksheets/sheet${sheetIdx}.xml`
        if (zip.has(resolved)) {
          sheetSpecs.push({ name, path: resolved })
        }
      }
    })
  }

  // Fallback if workbook.xml wasn't present or matched no worksheets.
  if (sheetSpecs.length === 0) {
    const fallbackSheets = zip
      .listNames()
      .map((name) => ({ name, match: /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name) }))
      .filter((item): item is { name: string; match: RegExpExecArray } => item.match !== null)
      .sort((a, b) => Number(a.match[1]) - Number(b.match[1]))
    for (const item of fallbackSheets) {
      sheetSpecs.push({ name: `Sheet${item.match[1]}`, path: item.name })
    }
  }

  if (sheetSpecs.length === 0) {
    throw new OfficeExtractionError('XLSX archive contains no readable worksheets')
  }

  // 4. Parse each worksheet.
  const sheets: ParsedXlsxSheet[] = []
  for (const spec of sheetSpecs) {
    const wsXml = zip.readEntryUtf8(spec.path)
    const colWidths: Array<{ min: number; max: number; width: number }> = []
    const rowsMap = new Map<number, string[]>()
    const cells: ParsedXlsxCell[] = []

    let currentRowIdx = -1
    let nextColIdx = 0
    let inCell = false
    let cellRef = ''
    let cellType = ''
    let cellRow = 0
    let cellCol = 0
    let inV = false
    let inF = false
    let inIs = false
    let inT = false
    let vBuf = ''
    let fBuf = ''
    let isBuf = ''

    const commitCell = () => {
      let value = ''
      if (cellType === 's') {
        const idx = Number.parseInt(vBuf.trim(), 10)
        value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : ''
      } else if (cellType === 'inlineStr') {
        value = isBuf
      } else if (cellType === 'b') {
        value = vBuf.trim() === '1' ? 'TRUE' : 'FALSE'
      } else {
        value = vBuf.trim() || (fBuf.trim() ? `=${fBuf.trim()}` : '')
      }
      const formula = fBuf.trim() ? fBuf.trim() : undefined

      if (value.length > 0 || formula !== undefined) {
        let rowArr = rowsMap.get(cellRow)
        if (!rowArr) {
          rowArr = []
          rowsMap.set(cellRow, rowArr)
        }
        // Guard against absurd sparse column coordinates (e.g. XFD1048576).
        if (cellCol < 256) {
          while (rowArr.length <= cellCol) rowArr.push('')
          rowArr[cellCol] = value
        }
        cells.push({
          ref: cellRef,
          row: cellRow,
          col: cellCol,
          type: cellType || 'n',
          value,
          ...(formula !== undefined ? { formula } : {}),
        })
      }
      inCell = false
      inV = false
      inF = false
      inIs = false
      inT = false
      vBuf = ''
      fBuf = ''
      isBuf = ''
    }

    scanXml(wsXml, (tok) => {
      if (tok.kind === 'open') {
        if (tok.local === 'col') {
          const min = Number(tok.attrs.min)
          const max = Number(tok.attrs.max)
          const width = Number(tok.attrs.width)
          if (Number.isFinite(min) && Number.isFinite(max) && Number.isFinite(width)) {
            colWidths.push({ min, max, width })
          }
        } else if (tok.local === 'row') {
          const explicitRow = tok.attrs.r ? Number.parseInt(tok.attrs.r, 10) - 1 : currentRowIdx + 1
          currentRowIdx = Number.isFinite(explicitRow) && explicitRow >= 0 ? explicitRow : currentRowIdx + 1
          nextColIdx = 0
        } else if (tok.local === 'c') {
          inCell = true
          cellRef = tok.attrs.r ?? ''
          cellType = tok.attrs.t ?? ''
          const coords = cellRef ? parseCellCoords(cellRef) : null
          cellRow = coords ? coords.row : Math.max(0, currentRowIdx)
          cellCol = coords ? coords.col : nextColIdx
          nextColIdx = cellCol + 1
          vBuf = ''
          fBuf = ''
          isBuf = ''
          if (tok.selfClosing) commitCell()
        } else if (inCell && tok.local === 'v' && !tok.selfClosing) {
          inV = true
        } else if (inCell && tok.local === 'f' && !tok.selfClosing) {
          inF = true
        } else if (inCell && tok.local === 'is' && !tok.selfClosing) {
          inIs = true
        } else if (inCell && inIs && tok.local === 't' && !tok.selfClosing) {
          inT = true
        }
      } else if (tok.kind === 'text') {
        if (inV) vBuf += tok.text
        else if (inF) fBuf += tok.text
        else if (inIs && inT) isBuf += tok.text
      } else if (tok.kind === 'close') {
        if (tok.local === 'v') inV = false
        else if (tok.local === 'f') inF = false
        else if (tok.local === 't') inT = false
        else if (tok.local === 'is') inIs = false
        else if (tok.local === 'c' && inCell) commitCell()
      }
    })

    const sortedRowNums = [...rowsMap.keys()].sort((a, b) => a - b)
    const rows = sortedRowNums
      .map((r) => {
        const arr = rowsMap.get(r)!
        let end = arr.length
        while (end > 0 && arr[end - 1] === '') end -= 1
        return arr.slice(0, end)
      })
      .filter((row) => row.length > 0)

    sheets.push({
      name: spec.name,
      path: spec.path,
      colWidths,
      rows,
      cells,
    })
  }

  return { sheets }
}

function extractXlsxSegments(bytes: Buffer): ExtractedSegment[] {
  const workbook = parseXlsxWorkbook(bytes)
  const segments: ExtractedSegment[] = []
  for (const sheet of workbook.sheets) {
    if (sheet.rows.length === 0) continue
    const text = sheet.rows
      .map((row) => row.map((cell) => cell.replace(/\t/g, ' ').replace(/\r?\n/g, ' ')).join('\t'))
      .join('\n')
      .trim()
    if (text) {
      segments.push({
        location: `Sheet "${sheet.name}"`,
        text,
      })
    }
  }
  return segments
}

/* ----------------------------------------------------------- PPTX ----- */

function extractPptxParagraphs(xml: string): string[] {
  const paragraphs: string[] = []
  let inPara = false
  let inText = false
  let current = ''
  scanXml(xml, (tok) => {
    if (tok.kind === 'open') {
      if (tok.local === 'p') {
        inPara = true
        current = ''
        if (tok.selfClosing) inPara = false
      } else if (tok.local === 't' && inPara && !tok.selfClosing) {
        inText = true
      } else if (tok.local === 'br' && inPara) {
        current += '\n'
      }
    } else if (tok.kind === 'text') {
      if (inPara && inText) current += tok.text
    } else if (tok.kind === 'close') {
      if (tok.local === 't') inText = false
      else if (tok.local === 'p' && inPara) {
        const trimmed = current.trim()
        if (trimmed) paragraphs.push(trimmed)
        current = ''
        inPara = false
        inText = false
      }
    }
  })
  return paragraphs
}

function extractPptxSegments(bytes: Buffer): ExtractedSegment[] {
  const zip = openSafeZip(bytes)
  const slideEntries = zip
    .listNames()
    .map((name) => ({ name, match: /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name) }))
    .filter((item): item is { name: string; match: RegExpExecArray } => item.match !== null)
    .sort((a, b) => Number(a.match[1]) - Number(b.match[1]))

  if (slideEntries.length === 0) {
    throw new OfficeExtractionError('PPTX archive contains no readable slides')
  }

  const segments: ExtractedSegment[] = []
  for (const slide of slideEntries) {
    const slideNum = Number(slide.match[1])
    const xml = zip.readEntryUtf8(slide.name)
    const paragraphs = extractPptxParagraphs(xml)
    const notesPath = `ppt/notesSlides/notesSlide${slideNum}.xml`
    if (zip.has(notesPath)) {
      const noteParas = extractPptxParagraphs(zip.readEntryUtf8(notesPath)).filter(
        (p) => !/^\d+$/.test(p),
      )
      if (noteParas.length > 0) {
        paragraphs.push(`Notes: ${noteParas.join(' ')}`)
      }
    }
    const text = paragraphs.join('\n').trim()
    if (text) {
      segments.push({
        location: `Slide ${slideNum}`,
        text,
      })
    }
  }
  return segments
}

/* ----------------------------------------------------- Text / PDF ----- */

function extractMarkdownSegments(text: string): ExtractedSegment[] {
  const lines = text.split(/\r?\n/)
  const groups: string[][] = []
  let current: string[] = []
  for (const line of lines) {
    if (/^#{1,6}\s+/.test(line) && current.some((l) => l.trim().length > 0)) {
      groups.push(current)
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.some((l) => l.trim().length > 0)) groups.push(current)

  return groups
    .map((group, idx) => ({
      location: `Section ${idx + 1}`,
      text: group.join('\n').trim(),
    }))
    .filter((seg) => seg.text.length > 0)
}

function extractDelimitedSegments(text: string): ExtractedSegment[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  if (lines.length === 0) return []
  const ROWS_PER_SECTION = 80
  if (lines.length <= ROWS_PER_SECTION) {
    return [{ location: 'Section 1', text: lines.join('\n') }]
  }
  const header = lines[0]!
  const segments: ExtractedSegment[] = []
  let sectionIdx = 1
  for (let start = 1; start < lines.length; start += ROWS_PER_SECTION) {
    const slice = lines.slice(start, start + ROWS_PER_SECTION)
    segments.push({
      location: `Section ${sectionIdx}`,
      text: [header, ...slice].join('\n'),
    })
    sectionIdx += 1
  }
  return segments
}

function extractPlainTextSegments(text: string): ExtractedSegment[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  const SECTION_CHARS = 3_000
  if (trimmed.length <= SECTION_CHARS) {
    return [{ location: 'Section 1', text: trimmed }]
  }
  const paragraphs = trimmed.split(/\r?\n\s*\r?\n/)
  const segments: ExtractedSegment[] = []
  let buf: string[] = []
  let len = 0
  let sectionIdx = 1
  for (const para of paragraphs) {
    const clean = para.trim()
    if (!clean) continue
    if (buf.length > 0 && len + clean.length > SECTION_CHARS) {
      segments.push({ location: `Section ${sectionIdx}`, text: buf.join('\n\n') })
      sectionIdx += 1
      buf = [clean]
      len = clean.length
    } else {
      buf.push(clean)
      len += clean.length
    }
  }
  if (buf.length > 0) {
    segments.push({ location: `Section ${sectionIdx}`, text: buf.join('\n\n') })
  }
  return segments
}

function extractJsonSegments(raw: string): ExtractedSegment[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  try {
    const pretty = JSON.stringify(JSON.parse(trimmed), null, 2)
    return extractPlainTextSegments(pretty)
  } catch {
    return extractPlainTextSegments(trimmed)
  }
}

async function extractPdfSegments(bytes: Buffer): Promise<ExtractedSegment[]> {
  const result = await extractPdfText(bytes)
  const raw = result.text.trim()
  if (!raw) return []

  if (raw.includes('\f')) {
    return raw
      .split('\f')
      .map((part, idx) => ({ location: `Page ${idx + 1}`, text: part.trim() }))
      .filter((seg) => seg.text.length > 0)
  }

  if (result.pages <= 1 || raw.length < 1_800) {
    return [{ location: 'Page 1', text: raw }]
  }

  // Approximate page-aligned segments using paragraph boundaries when pdf-parse
  // returns a single combined text stream across multiple pages.
  const pageCount = Math.min(result.pages, 100)
  const targetPerPage = Math.max(400, Math.ceil(raw.length / pageCount))
  const paragraphs = raw.split(/\r?\n\s*\r?\n/)
  const segments: ExtractedSegment[] = []
  let current: string[] = []
  let currentLen = 0
  let pageNum = 1
  for (const para of paragraphs) {
    const clean = para.trim()
    if (!clean) continue
    if (current.length > 0 && currentLen + clean.length > targetPerPage && pageNum < pageCount) {
      segments.push({ location: `Page ${pageNum}`, text: current.join('\n\n') })
      pageNum += 1
      current = [clean]
      currentLen = clean.length
    } else {
      current.push(clean)
      currentLen += clean.length
    }
  }
  if (current.length > 0) {
    segments.push({ location: `Page ${pageNum}`, text: current.join('\n\n') })
  }
  return segments
}

/* --------------------------------------------------------- Dispatcher - */

export interface ExtractOfficeDocumentOptions {
  mimeType: string
  filename?: string
  maxChars?: number
}

function inferDocumentKind(mimeType: string, filename = ''): string {
  const mime = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (mime === DOCX_MIME_TYPE) return 'docx'
  if (mime === XLSX_MIME_TYPE) return 'xlsx'
  if (mime === PPTX_MIME_TYPE) return 'pptx'
  if (mime === 'application/pdf') return 'pdf'
  if (mime === 'text/csv') return 'csv'
  if (mime === 'text/tab-separated-values') return 'tsv'
  if (mime === 'text/markdown') return 'md'
  if (mime === 'application/json') return 'json'

  const ext = filename.toLowerCase().split('.').pop() ?? ''
  if (ext === 'docx') return 'docx'
  if (ext === 'xlsx') return 'xlsx'
  if (ext === 'pptx') return 'pptx'
  if (ext === 'pdf') return 'pdf'
  if (ext === 'csv') return 'csv'
  if (ext === 'tsv') return 'tsv'
  if (ext === 'md' || ext === 'markdown') return 'md'
  if (ext === 'json') return 'json'
  if (mime.startsWith('text/') || ext === 'txt') return 'txt'
  return 'unsupported'
}

/**
 * Extract structured text segments with location labels (`Page N`,
 * `Sheet "Name"`, `Slide N`, `Section N`) from Office documents, PDFs,
 * CSV/TSV, Markdown, JSON, and plain text.
 */
export async function extractOfficeDocument(
  bytes: Buffer,
  options: ExtractOfficeDocumentOptions,
): Promise<OfficeExtractResult> {
  const maxChars = options.maxChars ?? DEFAULT_MAX_OFFICE_TEXT_CHARS
  const kind = inferDocumentKind(options.mimeType, options.filename)

  let segments: ExtractedSegment[]
  if (kind === 'docx') {
    segments = extractDocxSegments(bytes)
  } else if (kind === 'xlsx') {
    segments = extractXlsxSegments(bytes)
  } else if (kind === 'pptx') {
    segments = extractPptxSegments(bytes)
  } else if (kind === 'pdf') {
    segments = await extractPdfSegments(bytes)
  } else if (kind === 'csv' || kind === 'tsv') {
    const utf8 = bytes.toString('utf8').replace(/^\uFEFF/, '')
    segments = extractDelimitedSegments(utf8)
  } else if (kind === 'md') {
    const utf8 = bytes.toString('utf8').replace(/^\uFEFF/, '')
    segments = extractMarkdownSegments(utf8)
  } else if (kind === 'json') {
    const utf8 = bytes.toString('utf8').replace(/^\uFEFF/, '')
    segments = extractJsonSegments(utf8)
  } else if (kind === 'txt') {
    const utf8 = bytes.toString('utf8').replace(/^\uFEFF/, '')
    segments = extractPlainTextSegments(utf8)
  } else {
    return { segments: [], text: '', truncated: false }
  }

  let truncated = false
  let remaining = maxChars
  const keptSegments: ExtractedSegment[] = []
  for (const segment of segments) {
    if (remaining <= 0) {
      truncated = true
      break
    }
    if (segment.text.length > remaining) {
      keptSegments.push({
        location: segment.location,
        text: segment.text.slice(0, remaining).trimEnd(),
      })
      remaining = 0
      truncated = true
      break
    }
    keptSegments.push(segment)
    remaining -= segment.text.length
  }

  const joined = keptSegments
    .map((segment) =>
      keptSegments.length === 1 && segment.location === 'Section 1'
        ? segment.text
        : `[${segment.location}]\n${segment.text}`,
    )
    .join('\n\n')
    .trim()

  const text = truncated
    ? `${joined}\n… (truncated at ${maxChars.toLocaleString('en-US')} characters)`
    : joined

  return { segments: keptSegments, text, truncated }
}
