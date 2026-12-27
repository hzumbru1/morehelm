/** Default models for new chats: what the settings offer and what the composer says. */
import type { ChatDefault, DeviceProviders } from '@morehelm/shared'

export interface ModelChoice {
  id: string
  name: string
  provider: string
  /** Empty when every computer that answered offers it. */
  where: string
}

/** Every model the given computers offer, once each. */
export function modelChoices(listings: readonly DeviceProviders[]): ModelChoice[] {
  const answered = listings.filter((listing) => !listing.error)
  const found = new Map<string, { name: string; provider: string; computers: Set<string> }>()
  for (const listing of answered) {
    for (const provider of listing.providers) {
      for (const model of provider.models) {
        const row = found.get(model.id) ?? { name: model.name, provider: provider.name, computers: new Set() }
        row.computers.add(listing.deviceId)
        found.set(model.id, row)
      }
    }
  }
  return [...found].map(([id, { name, provider, computers }]) => ({
    id,
    name,
    provider,
    where:
      computers.size === answered.length ? '' : `on ${computers.size} of ${answered.length} computers`,
  }))
}

export function chatDefaultSource(chatDefault: ChatDefault | undefined): string {
  if (chatDefault?.source === 'user') return 'Your default'
  return chatDefault?.source === 'org' ? 'Workspace default' : ''
}

/** One sentence when a default could not be used on this computer, empty otherwise. */
export function skippedDefaultNote(chatDefault: ChatDefault | undefined, computer: string): string {
  const skipped = chatDefault?.missing[0]
  if (!chatDefault || !skipped) return ''
  const whose = skipped.source === 'user' ? 'Your default model' : 'The workspace default model'
  const instead =
    chatDefault.source === 'org' ? 'the workspace default is used instead' : 'the computer’s own default is used instead'
  return `${whose} (${skipped.model}) isn’t on ${computer}, so ${instead}.`
}
