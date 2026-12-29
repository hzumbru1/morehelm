import type { Conversation, Project } from '@morehelm/shared'
import type { ChatStatus } from './chat-status.js'

export function getPinnedAt(conversation: Conversation): string | null {
  const raw = (conversation as Conversation & { pinnedAt?: string | null }).pinnedAt
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
}

function timestampScore(iso: string | null | undefined): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? 0 : parsed
}

function sortStarredConversations(items: Conversation[]): Conversation[] {
  return [...items].sort((a, b) => {
    const aPin = getPinnedAt(a)
    const bPin = getPinnedAt(b)
    const pinDiff = timestampScore(bPin) - timestampScore(aPin)
    if (pinDiff !== 0) return pinDiff
    if (aPin && bPin && aPin !== bPin) return bPin.localeCompare(aPin)
    return timestampScore(b.updatedAt || b.createdAt) - timestampScore(a.updatedAt || a.createdAt)
  })
}

export function needsAttentionStatus(status: ChatStatus | undefined): boolean {
  return status === 'waiting' || status === 'failed'
}

function sortNeedsYouConversations(
  items: Conversation[],
  statuses: Record<string, ChatStatus>,
): Conversation[] {
  return [...items].sort((a, b) => {
    const aRank = statuses[a.id] === 'waiting' ? 0 : 1
    const bRank = statuses[b.id] === 'waiting' ? 0 : 1
    if (aRank !== bRank) return aRank - bRank
    return timestampScore(b.updatedAt || b.createdAt) - timestampScore(a.updatedAt || a.createdAt)
  })
}

/**
 * Sort chats into the sidebar sections. Chats waiting on approval/input or
 * failed are pinned in `needsYou` and deduped from Starred, Projects, and
 * Chats so every row appears once cleanly. A project lists all its remaining
 * chats, starred ones too. A chat whose project is not in `projects` goes
 * under Chats, so it can always be opened.
 */
export function groupSidebarChats(
  conversations: Conversation[],
  projects: Project[],
  statuses: Record<string, ChatStatus> = {},
) {
  const needsYou = sortNeedsYouConversations(
    conversations.filter((c) => needsAttentionStatus(statuses[c.id])),
    statuses,
  )
  const needsYouIds = new Set(needsYou.map((c) => c.id))
  const byProject = new Map<string, Conversation[]>(projects.map((project) => [project.id, []]))
  const chats: Conversation[] = []
  for (const conversation of conversations) {
    if (needsYouIds.has(conversation.id)) continue
    const projectChats = conversation.projectId ? byProject.get(conversation.projectId) : undefined
    if (projectChats) projectChats.push(conversation)
    else if (getPinnedAt(conversation) === null) chats.push(conversation)
  }
  return {
    needsYou,
    starred: sortStarredConversations(
      conversations.filter((c) => !needsYouIds.has(c.id) && getPinnedAt(c) !== null),
    ),
    byProject,
    chats,
  }
}
