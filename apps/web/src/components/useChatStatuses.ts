import { useEffect, useMemo, useState } from 'react'
import { getActivity } from '../api.js'
import { chatStatuses, type ChatStatus } from '../chat-status.js'

const STATUS_POLL_MS = 5_000

/** Status per chat from the activity feed; what has been seen is kept in this browser. */
export function useChatStatuses(
  userId: string,
  viewingId: string | null,
  refreshKey: number,
): Record<string, ChatStatus> {
  const [feed, setFeed] = useState<Awaited<ReturnType<typeof getActivity>> | null>(null)
  useEffect(() => {
    let cancelled = false
    const load = () => {
      if (document.hidden) return
      getActivity()
        .then((next) => {
          if (!cancelled) setFeed(next)
        })
        .catch(() => {
          /* the marks are extra; keep the last ones */
        })
    }
    load()
    const timer = window.setInterval(load, STATUS_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [refreshKey])
  const key = `morehelm.seen.${userId}`
  const result = useMemo(() => {
    if (!feed) return null
    let seen = null
    try {
      seen = JSON.parse(localStorage.getItem(key) ?? 'null') as Record<string, string> | null
    } catch {
      /* unreadable: start as a first visit */
    }
    return chatStatuses(feed, seen, viewingId)
  }, [feed, key, viewingId])
  useEffect(() => {
    if (!result) return
    try {
      localStorage.setItem(key, JSON.stringify(result.seen))
    } catch {
      /* without storage, replies count as unread again after a reload */
    }
  }, [key, result])
  return result?.statuses ?? {}
}
