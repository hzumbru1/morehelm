/**
 * Cut characters off the ends of a text. A regex such as /-+$/ looks simpler,
 * but it retries at every position, so a long run in the middle of the text
 * takes time that grows with the square of its length.
 */
export function trimEndChars(text: string, chars: string): string {
  let end = text.length
  while (end > 0 && chars.includes(text[end - 1]!)) end -= 1
  return text.slice(0, end)
}

/** {@link trimEndChars} at both ends. */
export function trimChars(text: string, chars: string): string {
  let start = 0
  while (start < text.length && chars.includes(text[start]!)) start += 1
  return trimEndChars(text.slice(start), chars)
}
