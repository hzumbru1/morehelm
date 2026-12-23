/**
 * Safe zero-dependency `.mcpb` (ZIP) validator, manifest extractor, entry
 * unpacker, and `${__dirname}` placeholder resolver.
 *
 * Security invariants:
 * - Caps archive size at 25 MiB (`MAX_MCPB_ARCHIVE_BYTES`), manifest size at
 *   256 KB, entry count at 5,000, and total uncompressed size at 100 MiB.
 * - `extractMcpbManifestFromZip` reads ONLY `manifest.json` in memory without
 *   inflating any other entry.
 * - `validateMcpbArchiveForInstall` inspects EVERY central-directory entry and
 *   local file header: rejects zip-slip (`..`, `.`, leading `/`, `\`, drive
 *   letters, NUL/control characters), Unix symlinks and special device nodes,
 *   encrypted entries, Zip64 sentinels, multi-disk archives, and zip bombs.
 * - `resolveMcpbDirnamePlaceholders` substitutes `${__dirname}` across local
 *   command argv and environment values with POSIX/Windows path normalization
 *   and zero shell interpolation.
 */
import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import type { McpServerConfig } from './device/mcp.js'

export const MAX_MCPB_ARCHIVE_BYTES = 25 * 1024 * 1024
export const MAX_MCPB_MANIFEST_BYTES = 256_000
export const MAX_MCPB_ENTRY_COUNT = 5_000
export const MAX_MCPB_UNCOMPRESSED_BYTES = 100 * 1024 * 1024

/** Sentinel marker written inside an unpacked extension directory after full extraction. */
export const MCPB_MARKER_FILENAME = '.overseeker-bundle-sha256'

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

const UNIX_FILE_TYPE_MASK = 0o170000
const UNIX_FILE_TYPE_SYMLINK = 0o120000
const UNIX_FILE_TYPE_REGULAR = 0o100000
const UNIX_FILE_TYPE_DIR = 0o040000

export interface McpArchiveValidationResult {
  entryCount: number
  totalUncompressedBytes: number
  sha256: string
  rootPrefix: string
}

export interface ExtractedMcpbEntry {
  /** Safe POSIX relative path inside the unpacked extension directory. */
  relativePath: string
  /** Verified uncompressed file bytes. */
  content: Buffer
}

interface ParsedCdEntry {
  rawName: string
  normalizedPath: string
  isDir: boolean
  method: number
  flags: number
  compSize: number
  uncompSize: number
  extAttr: number
  localHeaderOffset: number
}

function isValidManifestZipPath(rawName: string): boolean {
  if (rawName.includes('\\')) return false
  const normalized = rawName.replace(/^\.\//, '')
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/')) return false
  if (/^[a-zA-Z]:/.test(normalized)) return false
  const parts = normalized.split('/')
  if (parts.some((p) => p === '..' || p === '.' || p === '')) return false
  // Allow either `manifest.json` at archive root or `<top-dir>/manifest.json`
  // (excluding macOS AppleDouble `__MACOSX/manifest.json` metadata entries).
  return (
    (parts.length === 1 && parts[0] === 'manifest.json') ||
    (parts.length === 2 && parts[0] !== '__MACOSX' && parts[1] === 'manifest.json')
  )
}

/**
 * Validate a ZIP entry path for installation. Strictly rejects zip-slip,
 * backslashes, leading `/`, Windows drive letters, NUL/control characters,
 * `.` or `..` segments, and empty interior segments.
 */
function validateArchiveEntryPath(rawName: string): { normalizedPath: string; isDir: boolean } {
  if (rawName.length === 0) {
    throw new Error('corrupt .mcpb ZIP archive (empty entry path)')
  }
  if (rawName.includes('\0') || /[\x00-\x1f\x7f]/.test(rawName)) {
    throw new Error(`unsafe entry path in .mcpb archive: control characters are not allowed`)
  }
  if (rawName.includes('\\')) {
    throw new Error(`unsafe entry path in .mcpb archive: backslashes are not allowed`)
  }
  if (rawName.startsWith('/')) {
    throw new Error(`unsafe entry path in .mcpb archive: absolute paths are not allowed`)
  }
  if (/^[a-zA-Z]:/.test(rawName)) {
    throw new Error(`unsafe entry path in .mcpb archive: drive-letter paths are not allowed`)
  }
  const isDir = rawName.endsWith('/')
  const trimmed = isDir ? rawName.slice(0, -1) : rawName
  if (trimmed.length === 0) {
    throw new Error(`unsafe entry path in .mcpb archive: invalid root directory entry`)
  }
  const parts = trimmed.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new Error(`unsafe entry path "${rawName}" in .mcpb archive (path traversal rejected)`)
    }
    if (/^[a-zA-Z]:/.test(part)) {
      throw new Error(`unsafe entry path "${rawName}" in .mcpb archive (drive prefix rejected)`)
    }
  }
  return { normalizedPath: trimmed, isDir }
}

function findEocdOffset(buf: Buffer): number {
  const minPos = Math.max(0, buf.length - 65_557)
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  return -1
}

function readLocalEntryPayload(
  archive: Buffer,
  entry: Pick<ParsedCdEntry, 'method' | 'flags' | 'compSize' | 'uncompSize' | 'localHeaderOffset'>,
  maxBytes: number,
  label: string,
): Buffer {
  if (entry.localHeaderOffset + 30 > archive.length) {
    throw new Error('corrupt .mcpb ZIP archive (local header out of bounds)')
  }
  if (archive.readUInt32LE(entry.localHeaderOffset) !== LFH_SIG) {
    throw new Error('corrupt .mcpb ZIP archive (invalid local file header)')
  }
  const lfhFlags = archive.readUInt16LE(entry.localHeaderOffset + 6)
  if ((entry.flags & 0x1) !== 0 || (lfhFlags & 0x1) !== 0) {
    throw new Error('encrypted .mcpb archives are not supported')
  }
  const lfhNameLen = archive.readUInt16LE(entry.localHeaderOffset + 26)
  const lfhExtraLen = archive.readUInt16LE(entry.localHeaderOffset + 28)
  const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen
  const dataEnd = dataStart + entry.compSize
  if (dataEnd > archive.length) {
    throw new Error(`corrupt .mcpb ZIP archive (truncated payload for ${label})`)
  }
  const compressed = archive.subarray(dataStart, dataEnd)

  if (entry.method === 0) {
    if (compressed.length !== entry.uncompSize) {
      throw new Error(`corrupt .mcpb ZIP archive (stored size mismatch for ${label})`)
    }
    if (compressed.length > maxBytes) {
      throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`)
    }
    return Buffer.from(compressed)
  }
  if (entry.method === 8) {
    // Node's zlib requires maxOutputLength >= 1; when maxBytes === 0 allow
    // inflating at most 1 byte so a genuine 0-byte deflated entry succeeds
    // while any non-empty payload is rejected without ERR_OUT_OF_RANGE.
    const cap = maxBytes === 0 ? 1 : maxBytes
    let inflated: Buffer
    try {
      inflated = inflateRawSync(compressed, { maxOutputLength: cap })
    } catch {
      throw new Error(`${label} could not be decompressed or exceeds size limit`)
    }
    if (inflated.byteLength > maxBytes) {
      throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`)
    }
    return inflated
  }
  throw new Error(`unsupported ZIP compression method (${entry.method}) in .mcpb archive`)
}

function scanAndValidateCentralDirectory(archive: Buffer): {
  entries: ParsedCdEntry[]
  totalUncompressedBytes: number
  rootPrefix: string
} {
  if (archive.length === 0) throw new Error('archive is empty')
  if (archive.length > MAX_MCPB_ARCHIVE_BYTES) {
    throw new Error(`archive exceeds maximum size of ${MAX_MCPB_ARCHIVE_BYTES} bytes`)
  }
  if (archive.length < 22) throw new Error('not a valid .mcpb ZIP archive')

  const eocdOffset = findEocdOffset(archive)
  if (eocdOffset < 0) throw new Error('not a valid .mcpb ZIP archive (missing central directory)')

  const diskNumber = archive.readUInt16LE(eocdOffset + 4)
  const cdDisk = archive.readUInt16LE(eocdOffset + 6)
  const diskEntries = archive.readUInt16LE(eocdOffset + 8)
  const entryCount = archive.readUInt16LE(eocdOffset + 10)
  const cdSize = archive.readUInt32LE(eocdOffset + 12)
  const cdOffset = archive.readUInt32LE(eocdOffset + 16)

  if (
    diskEntries === 0xffff ||
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error('ZIP64 .mcpb archives are not supported')
  }
  if (diskNumber !== 0 || cdDisk !== 0 || diskEntries !== entryCount) {
    throw new Error('multi-disk .mcpb archives are not supported')
  }
  if (entryCount > MAX_MCPB_ENTRY_COUNT) {
    throw new Error(`.mcpb archive exceeds maximum entry count of ${MAX_MCPB_ENTRY_COUNT}`)
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('corrupt .mcpb ZIP archive (central directory out of bounds)')
  }

  let cursor = cdOffset
  let totalUncompressedBytes = 0
  let manifestMatch: { depth: number; rootPrefix: string } | null = null
  const entries: ParsedCdEntry[] = []

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error('corrupt .mcpb ZIP archive (truncated central directory)')
    }
    if (archive.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('corrupt .mcpb ZIP archive (invalid central directory header)')
    }
    const flags = archive.readUInt16LE(cursor + 8)
    const method = archive.readUInt16LE(cursor + 10)
    const compSize = archive.readUInt32LE(cursor + 20)
    const uncompSize = archive.readUInt32LE(cursor + 24)
    const nameLen = archive.readUInt16LE(cursor + 28)
    const extraLen = archive.readUInt16LE(cursor + 30)
    const commentLen = archive.readUInt16LE(cursor + 32)
    const extAttr = archive.readUInt32LE(cursor + 38)
    const localHeaderOffset = archive.readUInt32LE(cursor + 42)
    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen
    if (headerEnd > cdOffset + cdSize) {
      throw new Error('corrupt .mcpb ZIP archive (truncated central directory entry)')
    }

    if (
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error('ZIP64 .mcpb archives are not supported')
    }
    if ((flags & 0x1) !== 0) {
      throw new Error('encrypted .mcpb archives are not supported')
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`unsupported ZIP compression method (${method}) in .mcpb archive`)
    }

    const unixType = (extAttr >>> 16) & UNIX_FILE_TYPE_MASK
    if (unixType === UNIX_FILE_TYPE_SYMLINK) {
      throw new Error('symlinks are not allowed in .mcpb archives')
    }
    if (
      unixType !== 0 &&
      unixType !== UNIX_FILE_TYPE_REGULAR &&
      unixType !== UNIX_FILE_TYPE_DIR
    ) {
      throw new Error('special file entries are not allowed in .mcpb archives')
    }

    const rawName = archive.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    const { normalizedPath, isDir } = validateArchiveEntryPath(rawName)

    if (localHeaderOffset + 30 > archive.length) {
      throw new Error('corrupt .mcpb ZIP archive (local header out of bounds)')
    }
    if (archive.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new Error('corrupt .mcpb ZIP archive (invalid local file header)')
    }
    const lfhFlags = archive.readUInt16LE(localHeaderOffset + 6)
    if ((lfhFlags & 0x1) !== 0) {
      throw new Error('encrypted .mcpb archives are not supported')
    }
    const lfhNameLen = archive.readUInt16LE(localHeaderOffset + 26)
    const lfhExtraLen = archive.readUInt16LE(localHeaderOffset + 28)
    const dataEnd = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen + compSize
    if (dataEnd > archive.length) {
      throw new Error(`corrupt .mcpb ZIP archive (truncated entry "${normalizedPath}")`)
    }
    if (method === 0 && compSize !== uncompSize) {
      throw new Error(`corrupt .mcpb ZIP archive (stored size mismatch for "${normalizedPath}")`)
    }

    totalUncompressedBytes += uncompSize
    if (totalUncompressedBytes > MAX_MCPB_UNCOMPRESSED_BYTES) {
      throw new Error(
        `.mcpb archive exceeds maximum uncompressed size of ${MAX_MCPB_UNCOMPRESSED_BYTES} bytes`,
      )
    }

    if (!isDir) {
      const parts = normalizedPath.split('/')
      if (parts.length === 1 && parts[0] === 'manifest.json') {
        manifestMatch = { depth: 1, rootPrefix: '' }
      } else if (
        parts.length === 2 &&
        parts[0] !== '__MACOSX' &&
        parts[1] === 'manifest.json' &&
        (!manifestMatch || 2 < manifestMatch.depth)
      ) {
        manifestMatch = { depth: 2, rootPrefix: `${parts[0]}/` }
      }
    }

    entries.push({
      rawName,
      normalizedPath,
      isDir,
      method,
      flags,
      compSize,
      uncompSize,
      extAttr,
      localHeaderOffset,
    })
    cursor = headerEnd
  }

  if (!manifestMatch) {
    throw new Error('.mcpb archive does not contain a root manifest.json')
  }

  return {
    entries,
    totalUncompressedBytes,
    rootPrefix: manifestMatch.rootPrefix,
  }
}

/**
 * Strictly validate an entire `.mcpb` ZIP archive for storage & device installation.
 * Inspects every central-directory entry and local header: rejects zip-slip,
 * symlinks, encrypted entries, > 5,000 entries, and > 100 MiB uncompressed total.
 */
export function validateMcpbArchiveForInstall(archive: Buffer): McpArchiveValidationResult {
  const scanned = scanAndValidateCentralDirectory(archive)
  const sha256 = createHash('sha256').update(archive).digest('hex')
  return {
    entryCount: scanned.entries.length,
    totalUncompressedBytes: scanned.totalUncompressedBytes,
    sha256,
    rootPrefix: scanned.rootPrefix,
  }
}

/**
 * Validate and inflate all regular file entries from an `.mcpb` ZIP archive in
 * memory, stripping any single top-level directory prefix (`rootPrefix`) and
 * skipping macOS `__MACOSX/` AppleDouble metadata entries. Re-enforces the
 * 100 MiB total uncompressed cap against actual inflated byte lengths so
 * spoofed ZIP headers cannot trigger zip-bomb expansion.
 */
export function extractMcpbEntriesFromZip(archive: Buffer): {
  validation: McpArchiveValidationResult
  entries: ExtractedMcpbEntry[]
} {
  const scanned = scanAndValidateCentralDirectory(archive)
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const files: ExtractedMcpbEntry[] = []
  const seen = new Set<string>()
  let actualTotalBytes = 0

  for (const entry of scanned.entries) {
    if (entry.isDir) continue
    if (entry.normalizedPath === '__MACOSX' || entry.normalizedPath.startsWith('__MACOSX/')) {
      continue
    }
    let relativePath = entry.normalizedPath
    if (scanned.rootPrefix && relativePath.startsWith(scanned.rootPrefix)) {
      relativePath = relativePath.slice(scanned.rootPrefix.length)
    }
    if (!relativePath) continue
    // Re-validate the stripped relative path to guarantee no empty/traversal segment.
    const checked = validateArchiveEntryPath(relativePath)
    if (checked.isDir) continue
    relativePath = checked.normalizedPath
    if (relativePath === MCPB_MARKER_FILENAME) {
      throw new Error(`.mcpb archive must not contain reserved file "${MCPB_MARKER_FILENAME}"`)
    }
    if (seen.has(relativePath)) {
      throw new Error(`.mcpb archive contains duplicate entry "${relativePath}"`)
    }
    seen.add(relativePath)

    const remaining = MAX_MCPB_UNCOMPRESSED_BYTES - actualTotalBytes
    if (remaining < 0) {
      throw new Error(
        `.mcpb archive exceeds maximum uncompressed size of ${MAX_MCPB_UNCOMPRESSED_BYTES} bytes`,
      )
    }
    const content = readLocalEntryPayload(archive, entry, remaining, relativePath)
    actualTotalBytes += content.byteLength
    if (actualTotalBytes > MAX_MCPB_UNCOMPRESSED_BYTES) {
      throw new Error(
        `.mcpb archive exceeds maximum uncompressed size of ${MAX_MCPB_UNCOMPRESSED_BYTES} bytes`,
      )
    }
    files.push({ relativePath, content })
  }

  return {
    validation: {
      entryCount: scanned.entries.length,
      totalUncompressedBytes: actualTotalBytes,
      sha256,
      rootPrefix: scanned.rootPrefix,
    },
    entries: files,
  }
}

/**
 * Extract `manifest.json` UTF-8 text from an `.mcpb` ZIP archive buffer.
 * Fast path: only inflates `manifest.json` (<= 256 KB) in memory.
 * Throws an Error with a user-safe message on malformed, oversized, or
 * manifest-less archives.
 */
export function extractMcpbManifestFromZip(archive: Buffer): string {
  if (archive.length === 0) throw new Error('archive is empty')
  if (archive.length > MAX_MCPB_ARCHIVE_BYTES) {
    throw new Error(`archive exceeds maximum size of ${MAX_MCPB_ARCHIVE_BYTES} bytes`)
  }
  if (archive.length < 22) throw new Error('not a valid .mcpb ZIP archive')

  const eocdOffset = findEocdOffset(archive)
  if (eocdOffset < 0) throw new Error('not a valid .mcpb ZIP archive (missing central directory)')

  const entryCount = archive.readUInt16LE(eocdOffset + 10)
  const cdSize = archive.readUInt32LE(eocdOffset + 12)
  const cdOffset = archive.readUInt32LE(eocdOffset + 16)
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('corrupt .mcpb ZIP archive (central directory out of bounds)')
  }

  let cursor = cdOffset
  let matched: {
    method: number
    flags: number
    compSize: number
    uncompSize: number
    localHeaderOffset: number
    depth: number
  } | null = null

  for (let i = 0; i < entryCount && cursor + 46 <= cdOffset + cdSize; i++) {
    if (archive.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('corrupt .mcpb ZIP archive (invalid central directory header)')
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
      throw new Error('corrupt .mcpb ZIP archive (truncated central directory entry)')
    }
    const fileName = archive.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    if (isValidManifestZipPath(fileName)) {
      const depth = fileName.replace(/\\/g, '/').split('/').length
      if (!matched || depth < matched.depth) {
        matched = { method, flags, compSize, uncompSize, localHeaderOffset, depth }
      }
    }
    cursor = headerEnd
  }

  if (!matched) {
    throw new Error('.mcpb archive does not contain a root manifest.json')
  }
  if ((matched.flags & 0x1) !== 0) {
    throw new Error('encrypted .mcpb archives are not supported')
  }
  if (matched.uncompSize > MAX_MCPB_MANIFEST_BYTES) {
    throw new Error(`manifest.json exceeds maximum size of ${MAX_MCPB_MANIFEST_BYTES} bytes`)
  }
  const raw = readLocalEntryPayload(archive, matched, MAX_MCPB_MANIFEST_BYTES, 'manifest.json')
  return raw.toString('utf8')
}

/**
 * Inspect raw `manifest.json` text to report whether `server.mcp_config` uses
 * `${__dirname}` placeholders in its command, args, or environment values.
 */
export function manifestJsonUsesDirname(manifestJson: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(manifestJson) as unknown
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const server = (parsed as Record<string, unknown>).server
  if (!server || typeof server !== 'object' || Array.isArray(server)) return false
  const mcpConfig = (server as Record<string, unknown>).mcp_config
  if (!mcpConfig || typeof mcpConfig !== 'object' || Array.isArray(mcpConfig)) return false
  const rec = mcpConfig as Record<string, unknown>
  if (typeof rec.command === 'string' && rec.command.includes('${__dirname}')) return true
  if (
    Array.isArray(rec.args) &&
    rec.args.some((arg) => typeof arg === 'string' && arg.includes('${__dirname}'))
  ) {
    return true
  }
  if (rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env)) {
    for (const val of Object.values(rec.env as Record<string, unknown>)) {
      if (typeof val === 'string' && val.includes('${__dirname}')) return true
    }
  }
  return false
}

const DIRNAME_WITH_SUFFIX_RE = /\$\{__dirname\}((?:[\\/](?:(?!\$\{)[^\s,;:'"`\r\n])*)?)/g

function replaceDirnameInValue(value: string, baseDir: string, isWindows: boolean): string {
  if (!value.includes('${__dirname}')) return value
  if (!isWindows) {
    const posixBase = baseDir.replace(/\/+$/, '')
    return value.replace(DIRNAME_WITH_SUFFIX_RE, (_match, suffix?: string) => {
      if (!suffix) return posixBase
      const normalized = suffix.replace(/[\\/]+/g, '/')
      return `${posixBase}${normalized}`
    })
  }
  const winBase = baseDir.replace(/\//g, '\\').replace(/\\+$/, '')
  return value.replace(DIRNAME_WITH_SUFFIX_RE, (_match, suffix?: string) => {
    if (!suffix) return winBase
    const normalized = suffix.replace(/[\\/]+/g, '\\')
    return `${winBase}${normalized}`
  })
}

/**
 * Pure helper replacing `${__dirname}` (and `${__dirname}/...` normalized for
 * POSIX or Windows) across a local MCP server config's `command` array and
 * `environment` map without any shell interpolation or input mutation.
 */
export function resolveMcpbDirnamePlaceholders<T extends McpServerConfig>(
  config: T,
  extensionDir: string,
): T {
  if (config.type !== 'local') return { ...config }
  const trimmedDir = extensionDir.trim()
  if (!trimmedDir || trimmedDir.includes('\0') || /[\x00-\x1f\x7f]/.test(trimmedDir)) {
    throw new Error('extensionDir must be a non-empty path without control characters')
  }
  const isWindows = /^[a-zA-Z]:[\\/]/.test(trimmedDir) || trimmedDir.includes('\\')
  const baseDir = trimmedDir.replace(/[\\/]+$/, '')
  const nextCommand = config.command.map((arg) => replaceDirnameInValue(arg, baseDir, isWindows))
  const nextEnv = config.environment
    ? Object.fromEntries(
        Object.entries(config.environment).map(([k, v]) => [
          k,
          replaceDirnameInValue(v, baseDir, isWindows),
        ]),
      )
    : undefined
  return {
    ...config,
    command: nextCommand,
    ...(nextEnv !== undefined ? { environment: nextEnv } : {}),
  }
}
