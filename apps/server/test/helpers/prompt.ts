/** Stands in for the current-time line, so exact prompts can be compared. */
export const TIME_LINE = 'Current date and time: <now>.'

export function hideTime(text: string | undefined): string | undefined {
  return text?.replace(/Current date and time: [^\n]*/, TIME_LINE)
}
