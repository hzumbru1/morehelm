/**
 * Minimal types for `pdf-parse` 1.1.1's implementation entry point.
 *
 * The package ships no TypeScript types, and the server imports the
 * implementation directly (`pdf-parse/lib/pdf-parse.js`) rather than the
 * package root — see `src/pdf.ts` for why. Only the surface the server
 * uses is declared here.
 */
declare module 'pdf-parse/lib/pdf-parse.js' {
  export interface PdfParseResult {
    numpages: number
    numrender: number
    info: unknown
    metadata: unknown
    text: string
    version: string
  }

  export interface PdfParseOptions {
    /** Most pages to render (0 renders all). */
    max?: number
    /** pdf.js version to load (default `v1.10.100`). */
    version?: string
    /** Per-page renderer (defaults to pdf-parse's text renderer). */
    pagerender?: (pageData: unknown) => Promise<string>
  }

  function pdfParse(data: Uint8Array, options?: PdfParseOptions): Promise<PdfParseResult>

  export default pdfParse
}
