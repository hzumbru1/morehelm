/**
 * Minimal valid single-font PDFs for tests, built byte-by-byte with a
 * correct xref table (offsets computed from the actual bytes).
 *
 * `pdf-parse` (via pdf.js 1.10) is strict about the xref table: a file with
 * a missing or wrong xref is rejected, so hand-written PDFs without one do
 * not parse. These fixtures are real PDFs — `extractPdfText` reads them
 * exactly as it would a user's upload.
 */
import { Buffer } from 'node:buffer'

/** Escape a PDF literal string (`(`, `)`, `\`). */
function escapePdfString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')
}

/**
 * Build a PDF with one page per entry of `pages` (each entry is the text
 * lines of that page, top to bottom). A page with no lines has no text.
 */
export function makePdf(pages: string[][]): Buffer {
  const objects: Buffer[] = []
  objects.push(Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
  const pageObjectNumbers = pages.map((_page, index) => 3 + index * 2)
  objects.push(
    Buffer.from(
      `<< /Type /Pages /Kids [${pageObjectNumbers.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`,
      'latin1',
    ),
  )
  for (const [index, lines] of pages.entries()) {
    const contentObjectNumber = 4 + index * 2
    objects.push(
      Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjectNumber} 0 R /Resources << /Font << /F1 ${3 + pages.length * 2} 0 R >> >> >>`,
        'latin1',
      ),
    )
    const stream = `BT /F1 24 Tf 100 700 Td ${lines
      .map((line) => `(${escapePdfString(line)}) Tj 0 -30 Td`)
      .join(' ')} ET`
    const streamBytes = Buffer.from(stream, 'latin1')
    objects.push(
      Buffer.concat([
        Buffer.from(`<< /Length ${streamBytes.length} >>\nstream\n`, 'latin1'),
        streamBytes,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    )
  }
  objects.push(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'latin1'))

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets: number[] = []
  let length = chunks[0].length
  objects.forEach((object, index) => {
    offsets.push(length)
    const header = Buffer.from(`${index + 1} 0 obj\n`, 'latin1')
    const footer = Buffer.from('\nendobj\n', 'latin1')
    chunks.push(header, object, footer)
    length += header.length + object.length + footer.length
  })
  const xrefPos = length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) {
    xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  chunks.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(chunks)
}
