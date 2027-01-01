/** Stands in for the current-time and recency lines, so exact prompts can be compared. */
export const RECENCY_LINE = 'Recency rule (current period: <now>).'
export const TIME_LINE = 'Current date and time: <now>.'

export function hideTime(text: string | undefined): string | undefined {
  return text
    ?.replace(/Recency(?: & web search)? rules? \(current period: [^\n]*/, RECENCY_LINE)
    .replace(/Current date and time: [^\n]*/, TIME_LINE)
}
