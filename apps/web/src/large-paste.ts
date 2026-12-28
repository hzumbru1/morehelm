/** A very long paste is sent as a text file, so the composer stays readable. */

export const LARGE_PASTE_CHARS = 10_000

export function pastedTextFile(text: string): File | null {
  if (text.length <= LARGE_PASTE_CHARS) return null
  return new File([text], `pasted-text-${Date.now()}.txt`, { type: 'text/plain' })
}

export function isPastedText(filename: string): boolean {
  return /^pasted-text-\d+\.txt$/.test(filename)
}

/** Characters that reach the model: PDF and Office text is capped on the server. */
function sentCharacters(mimeType: string, sizeBytes: number): number {
  if (mimeType.startsWith('image/')) return 0
  if (mimeType === 'application/pdf') return Math.min(sizeBytes, 20_000)
  if (mimeType.startsWith('application/vnd.')) return Math.min(sizeBytes, 200_000)
  return sizeBytes
}

/** A warning when the files take more than a quarter of the model's context, at about 4 characters a token. */
export function attachmentContextWarning(
  files: readonly { mimeType: string; sizeBytes: number }[],
  contextTokens: number | null | undefined,
): string | null {
  if (!contextTokens) return null
  const tokens = files.reduce((sum, file) => sum + sentCharacters(file.mimeType, file.sizeBytes), 0) / 4
  if (tokens <= contextTokens / 4) return null
  const k = (n: number) => `${Math.max(1, Math.round(n / 1000))}k`
  return `These files are about ${k(tokens)} tokens and this model holds ${k(contextTokens)}. It may not read all of them.`
}
