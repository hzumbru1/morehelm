/**
 * Node.js OpenXML (.xlsx) formula export for rich sheet artifacts.
 *
 * Uses Node's built-in `zlib.deflateRawSync` + CRC-32 + PKZIP central
 * directory from `./xlsx-core.js` with zero third-party dependencies.
 */
import { Buffer } from 'node:buffer'
import { deflateRawSync } from 'node:zlib'
import {
  buildSheetXlsxBytes,
  buildSheetXlsxEntries,
  buildZipArchive,
  crc32,
  parseWorkbookSheets,
  sanitizeExcelSheetName,
  type WorkbookSheetInput,
  type ZipArchiveEntry,
} from './xlsx-core.js'

/**
 * Generate a real, deflated OpenXML `.xlsx` Buffer from a sheet artifact's CSV
 * source, preserving genuine Excel `<f>` formulas alongside cached evaluated
 * `<v>` values, numeric `<c t="n">` cells, inline string cells, and auto-sized
 * column widths.
 */
export function buildSheetXlsxBuffer(csvContent: string, sheetTitle?: string): Buffer {
  const bytes = buildSheetXlsxBytes(csvContent, sheetTitle, (raw) => deflateRawSync(raw))
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export {
  buildSheetXlsxBytes,
  buildSheetXlsxEntries,
  buildZipArchive,
  crc32,
  parseWorkbookSheets,
  sanitizeExcelSheetName,
  type WorkbookSheetInput,
  type ZipArchiveEntry,
}
