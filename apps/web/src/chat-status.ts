/** What the chat list says about each chat, worked out from the activity feed. */

export type ChatStatus = 'working' | 'waiting' | 'unread' | 'failed'

interface Feed {
  live: readonly { conversationId: string; status: string }[]
  /** Newest first. */
  recent: readonly { conversationId: string; finishedAt: string; outcome: string }[]
}

/** For each chat, when the last reply the person has seen finished. */
export type SeenRuns = Record<string, string>

/**
 * `seen` is null on a first visit, when nothing counts as unread. The returned
 * `seen` holds only chats still in the feed, so it stays small.
 */
export function chatStatuses(
  feed: Feed,
  seen: SeenRuns | null,
  viewingId: string | null,
): { statuses: Record<string, ChatStatus>; seen: SeenRuns } {
  const statuses: Record<string, ChatStatus> = {}
  const next: SeenRuns = {}
  const counted = new Set<string>()
  for (const run of feed.recent) {
    const id = run.conversationId
    if (counted.has(id)) continue
    counted.add(id)
    if (!seen || id === viewingId || run.outcome === 'cancelled') next[id] = run.finishedAt
    else if (run.finishedAt > (seen[id] ?? '')) statuses[id] = run.outcome === 'failed' ? 'failed' : 'unread'
    if (seen?.[id] && !next[id]) next[id] = seen[id]
  }
  for (const run of feed.live) {
    statuses[run.conversationId] = run.status === 'waiting_approval' ? 'waiting' : 'working'
  }
  return { statuses, seen: next }
}
