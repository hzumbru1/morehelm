/**
 * Safe zero-dependency `.mcpb` (ZIP) manifest extractor.
 *
 * Security invariants:
 * - Reads ONLY `manifest.json` (root or single top-level directory) from a
 *   ZIP archive in memory — never writes to disk and never executes anything.
 * - Rejects archives > 2 MB, uncompressed manifests > 256 KB (zip-bomb safe
 *   via `zlib.inflateRawSync` `maxOutputLength`), encrypted entries, and any
 *   entry path with `..`, drive letters, or absolute prefixes.
 */
import { inflateRawSync } from 'node:zlib'

export const MAX_MCPB_ARCHIVE_BYTES = 2 * 1024 * 1024
export const MAX_MCPB_MANIFEST_BYTES = 256_000

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50

function isValidManifestZipPath(rawName: string): boolean {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/')) return false
  if (/^[a-zA-Z]:/.test(normalized)) return false
  const parts = normalized.split('/')
  if (parts.some((p) => p === '..' || p === '.' || p === '')) return false
  // Allow either `manifest.json` at archive root or `<top-dir>/manifest.json`.
  return (
    (parts.length === 1 && parts[0] === 'manifest.json') ||
    (parts.length === 2 && parts[1] === 'manifest.json')
  )
}

function findEocdOffset(buf: Buffer): number {
  const minPos = Math.max(0, buf.length - 65_557)
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  return -1
}

/**
 * Extract `manifest.json` UTF-8 text from an `.mcpb` ZIP archive buffer.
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
  if (matched.localHeaderOffset + 30 > archive.length) {
    throw new Error('corrupt .mcpb ZIP archive (local header out of bounds)')
  }
  if (archive.readUInt32LE(matched.localHeaderOffset) !== LFH_SIG) {
    throw new Error('corrupt .mcpb ZIP archive (invalid local file header)')
  }
  const lfhNameLen = archive.readUInt16LE(matched.localHeaderOffset + 26)
  const lfhExtraLen = archive.readUInt16LE(matched.localHeaderOffset + 28)
  const dataStart = matched.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen
  const dataEnd = dataStart + matched.compSize
  if (dataEnd > archive.length) {
    throw new Error('corrupt .mcpb ZIP archive (truncated manifest payload)')
  }
  const compressed = archive.subarray(dataStart, dataEnd)

  let raw: Buffer
  if (matched.method === 0) {
    if (compressed.length > MAX_MCPB_MANIFEST_BYTES) {
      throw new Error(`manifest.json exceeds maximum size of ${MAX_MCPB_MANIFEST_BYTES} bytes`)
    }
    raw = compressed
  } else if (matched.method === 8) {
    try {
      raw = inflateRawSync(compressed, { maxOutputLength: MAX_MCPB_MANIFEST_BYTES })
    } catch {
      throw new Error('manifest.json could not be decompressed or exceeds size limit')
    }
  } else {
    throw new Error(`unsupported ZIP compression method (${matched.method}) in .mcpb archive`)
  }

  return raw.toString('utf8')
}
