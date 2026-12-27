import { extractMemoryEntries, type UserMemory } from '@morehelm/shared'

/**
 * The replies on screen that suggested the memories still waiting for an
 * answer. `lastSuggestingId` is the newest saved reply with any suggestion.
 */
export function placeMemorySuggestions(
  messages: readonly { id: string; role: string; content: string; rewound?: boolean }[],
  pending: readonly UserMemory[],
): { suggestions: Map<string, UserMemory[]>; lastSuggestingId: string | null } {
  const waiting = new Map(pending.map((memory) => [memory.content.toLowerCase(), memory]))
  const suggestions = new Map<string, UserMemory[]>()
  let lastSuggestingId: string | null = null
  for (const message of messages) {
    if (message.role !== 'assistant' || message.rewound || message.id.startsWith('local-')) continue
    const entries = extractMemoryEntries(message.content)
    if (entries.length > 0) lastSuggestingId = message.id
    for (const entry of entries) {
      const key = entry.content.toLowerCase()
      const memory = waiting.get(key)
      if (!memory) continue
      waiting.delete(key)
      suggestions.set(message.id, [...(suggestions.get(message.id) ?? []), memory])
    }
  }
  return { suggestions, lastSuggestingId }
}
