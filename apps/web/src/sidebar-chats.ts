import type { Conversation, Project } from '@morehelm/shared'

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

/**
 * Sort chats into the sidebar sections. A project lists all its chats, starred
 * ones too. A chat whose project is not in `projects` goes under Chats, so it
 * can always be opened.
 */
export function groupSidebarChats(conversations: Conversation[], projects: Project[]) {
  const byProject = new Map<string, Conversation[]>(projects.map((project) => [project.id, []]))
  const chats: Conversation[] = []
  for (const conversation of conversations) {
    const projectChats = conversation.projectId ? byProject.get(conversation.projectId) : undefined
    if (projectChats) projectChats.push(conversation)
    else if (getPinnedAt(conversation) === null) chats.push(conversation)
  }
  return {
    starred: sortStarredConversations(conversations.filter((c) => getPinnedAt(c) !== null)),
    byProject,
    chats,
  }
}
