/**
 * Pure Wave 2 UI/UX helpers kept free of React/DOM/JSX imports so both the web
 * bundle and `node --test` suites can import and verify them directly.
 */
import type {
  AtMentionItem,
  Conversation,
  MessageThinkingPart,
  MessageToolPart,
  SlashCompletionItem,
} from '@morehelm/shared'
import type { ChatStatus } from './chat-status.js'
import type { IconName } from './ui/Icon.js'
import type { StatusDotState } from './ui/StatusDot.js'

const DRAFT_PREFIX = 'morehelm.draft.'

export const MODEL_FAVORITES_STORAGE_KEY = 'morehelm.favoriteModels.v1'
export const STOP_LANDED_CLICK_GUARD_MS = 500
export const VISIBLE_QUEUE_LIMIT = 3

/** Canonical sidebar thread status mapping to `<StatusDot>` + concise copy. */
export function chatStatusToDot(status: ChatStatus): {
  state: StatusDotState
  label: string
  tone: 'accent' | 'warn' | 'ok' | 'danger'
} {
  switch (status) {
    case 'waiting':
      return { state: 'waiting', label: 'Approval needed', tone: 'warn' }
    case 'failed':
      return { state: 'offline', label: 'Run failed', tone: 'danger' }
    case 'working':
      return { state: 'working', label: 'Working', tone: 'accent' }
    case 'unread':
      return { state: 'ready', label: 'New reply', tone: 'ok' }
  }
}

/**
 * Roll up one highest-priority status dot for a collapsed project folder:
 * waiting (amber) > failed (red) > working (accent pulse) > unread (green).
 */
export function resolveProjectStatusDot(
  conversations: readonly Pick<Conversation, 'id'>[],
  statuses: Readonly<Record<string, ChatStatus | undefined>>,
): StatusDotState | null {
  let hasFailed = false
  let hasWorking = false
  let hasUnread = false
  for (const conv of conversations) {
    const status = statuses[conv.id]
    if (status === 'waiting') return 'waiting'
    if (status === 'failed') hasFailed = true
    else if (status === 'working') hasWorking = true
    else if (status === 'unread') hasUnread = true
  }
  if (hasFailed) return 'offline'
  if (hasWorking) return 'working'
  if (hasUnread) return 'ready'
  return null
}

/**
 * Settled/read rows gently recede via opaque `--muted` text & normal weight
 * so active, unread, draft, and attention rows pop without using opacity < 1.
 */
export function shouldRecedeThreadRow(input: {
  selected: boolean
  status: ChatStatus | undefined
  hasDraft: boolean
}): boolean {
  return !input.selected && !input.status && !input.hasDraft
}

/** Provider/model hint for rendering a tiny offline `<BrandIcon>` on sidebar rows. */
export function conversationBrandKey(
  conversation: Pick<Conversation, 'harness' | 'model'>,
): string {
  const model = conversation.model?.trim()
  if (model) return model
  return conversation.harness || 'model'
}

/** Return the set of conversation IDs that currently hold a non-empty unsent draft. */
export function listDraftChatIds(
  userId: string,
  store: Storage | null = typeof localStorage === 'undefined' ? null : localStorage,
): Set<string> {
  const result = new Set<string>()
  if (!store || !userId) return result
  const prefix = `${DRAFT_PREFIX}${userId}.`
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i)
      if (!key || !key.startsWith(prefix)) continue
      const chatId = key.slice(prefix.length)
      if (!chatId || chatId === 'new') continue
      const raw = store.getItem(key)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as {
          text?: unknown
          attachments?: unknown
          comments?: unknown
        }
        const hasText = typeof parsed.text === 'string' && parsed.text.trim().length > 0
        const hasAttachments = Array.isArray(parsed.attachments) && parsed.attachments.length > 0
        const hasComments = Array.isArray(parsed.comments) && parsed.comments.length > 0
        if (hasText || hasAttachments || hasComments) result.add(chatId)
      } catch {
        /* ignore corrupt entry */
      }
    }
  } catch {
    /* storage blocked */
  }
  return result
}

/** Read starred favorite model IDs from storage safely. */
export function readFavoriteModels(
  store: Storage | null = typeof localStorage === 'undefined' ? null : localStorage,
): string[] {
  if (!store) return []
  try {
    const raw = store.getItem(MODEL_FAVORITES_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))]
  } catch {
    return []
  }
}

/** Toggle a model ID in the persisted Favorites list. */
export function toggleFavoriteModel(
  modelId: string,
  current: readonly string[],
  store: Storage | null = typeof localStorage === 'undefined' ? null : localStorage,
): string[] {
  const trimmed = modelId.trim()
  if (!trimmed) return [...current]
  const next = current.includes(trimmed)
    ? current.filter((id) => id !== trimmed)
    : [...current, trimmed]
  try {
    store?.setItem(MODEL_FAVORITES_STORAGE_KEY, JSON.stringify(next))
  } catch {
    /* storage unavailable */
  }
  return next
}

/** True during the 500ms guard window right after Stop lands so double-clicks cannot trigger Send. */
export function isStopClickGuarded(stopLandedAtMs: number | null, nowMs: number): boolean {
  if (stopLandedAtMs === null) return false
  const elapsed = nowMs - stopLandedAtMs
  return elapsed >= 0 && elapsed < STOP_LANDED_CLICK_GUARD_MS
}

/** Partition queued items into the visible cap (3) plus hidden count when collapsed. */
export function partitionQueueItems<T>(
  items: readonly T[],
  expanded: boolean,
  limit = VISIBLE_QUEUE_LIMIT,
): { visible: T[]; hiddenCount: number } {
  if (expanded || items.length <= limit) {
    return { visible: [...items], hiddenCount: 0 }
  }
  return {
    visible: items.slice(0, limit),
    hiddenCount: items.length - limit,
  }
}

/** Move one queued item up or down by one slot without mutating the original list. */
export function reorderQueueItems<T extends { id: string }>(
  items: readonly T[],
  id: string,
  direction: 'up' | 'down',
): T[] {
  const index = items.findIndex((item) => item.id === id)
  if (index < 0) return [...items]
  const target = direction === 'up' ? index - 1 : index + 1
  if (target < 0 || target >= items.length) return [...items]
  const next = [...items]
  const [moved] = next.splice(index, 1)
  next.splice(target, 0, moved!)
  return next
}

function isToolFailure(tool: MessageToolPart): boolean {
  if (tool.ok === false) return true
  if (typeof tool.result === 'object' && tool.result !== null && !Array.isArray(tool.result)) {
    const rec = tool.result as Record<string, unknown>
    const meta =
      typeof rec.metadata === 'object' && rec.metadata !== null && !Array.isArray(rec.metadata)
        ? (rec.metadata as Record<string, unknown>)
        : rec
    const code = meta.exit ?? meta.exitCode
    if (typeof code === 'number' && code !== 0) return true
  }
  return false
}

/**
 * Auto-expand settled work-log groups when any step failed or was interrupted
 * before completing, so errors stay immediately diagnosable.
 */
export function shouldAutoExpandWorkGroup(
  group: { steps: readonly (MessageToolPart | MessageThinkingPart)[] },
  live?: 'running' | 'waiting',
): boolean {
  const tools = group.steps.filter((step): step is MessageToolPart => step.type === 'tool')
  if (tools.length === 0) return false
  if (tools.some(isToolFailure)) return true
  if (!live && tools.some((tool) => tool.ok === undefined)) return true
  return false
}

/** Format an elapsed duration for tabular-nums display (e.g. "0.4s", "2.4s", "1m 12s"). */
export function formatElapsedMs(ms: number): string {
  const clamped = Math.max(0, ms)
  if (clamped < 60_000) {
    return `${(Math.round(clamped / 100) / 10).toFixed(1)}s`
  }
  const totalSeconds = Math.floor(clamped / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}m ${seconds}s`
}

const RAW_OFFLINE_RE =
  /ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|open-terminal is unreachable|fetch failed|connection refused|socket hang up/i

/** Translate raw network/socket errors into a friendly offline message for banners. */
export function translateDeviceOfflineError(
  rawError: string,
  deviceName?: string,
): { friendly: string; isOffline: true } | null {
  const trimmed = rawError.trim()
  if (!trimmed || !RAW_OFFLINE_RE.test(trimmed)) return null
  const label = deviceName?.trim() || 'This device'
  return {
    friendly: `${label} is offline — check that MoreHelm is running on it.`,
    isOffline: true,
  }
}

/** Offline icon for `/` slash autocomplete items. */
export function resolveSlashIcon(item: SlashCompletionItem): IconName {
  if (item.kind === 'prompt') return 'sparkles'
  if (item.kind === 'skill') return 'book-open'
  return 'package'
}

/** Offline visual mark (`<BrandIcon>` for apps/MCPs, `<Icon>` for skills/plugins) for `@` mentions. */
export function resolveAtMentionVisual(
  item: AtMentionItem,
): { kind: 'brand'; name: string } | { kind: 'icon'; name: IconName } {
  if (item.kind === 'connector' || item.kind === 'mcp') {
    return { kind: 'brand', name: item.slug || item.label }
  }
  if (item.kind === 'skill') return { kind: 'icon', name: 'sparkles' }
  return { kind: 'icon', name: 'package' }
}

/** File-type offline icon for workspace file rows & mentions. */
export function resolveFileIcon(pathOrName: string): IconName {
  const lower = pathOrName.trim().toLowerCase()
  if (lower.endsWith('/')) return 'folder'
  if (/\.(?:sh|bash|zsh|ps1|bat|cmd)$/.test(lower)) return 'terminal'
  return 'file-text'
}

export interface AutoSavedMemoryChipItem {
  id: string
  content: string
  category?: 'fact' | 'preference' | 'context'
  enabled?: boolean
  updated?: boolean
  createdAt?: string
}

/**
 * Gracefully extract newly auto-saved memory metadata from either Wave 4A's
 * locked `{ type: 'memory.saved', memories: SavedMemoryNotice[] }` SSE event,
 * persisted `ChatMessage.savedMemories`, or legacy `done` event shapes.
 * Excludes items explicitly marked `enabled: false` (manual-approval mode).
 */
export function extractAutoSavedMemoriesFromEvent(event: unknown): AutoSavedMemoryChipItem[] {
  if (typeof event !== 'object' || event === null) return []
  const rec = event as Record<string, unknown>
  const rawList =
    rec.type === 'memory.saved' && Array.isArray(rec.memories)
      ? rec.memories
      : Array.isArray(rec.savedMemories)
        ? rec.savedMemories
        : Array.isArray(rec.autoSavedMemories)
          ? rec.autoSavedMemories
          : Array.isArray(rec.memoriesSaved)
            ? rec.memoriesSaved
            : []
  const out: AutoSavedMemoryChipItem[] = []
  const seen = new Set<string>()
  for (const item of rawList) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    if (entry.enabled === false) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const content = typeof entry.content === 'string' ? entry.content.trim() : ''
    if (!id || !content || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      content,
      ...(entry.category === 'fact' ||
      entry.category === 'preference' ||
      entry.category === 'context'
        ? { category: entry.category }
        : {}),
      ...(typeof entry.updated === 'boolean' ? { updated: entry.updated } : {}),
      ...(typeof entry.createdAt === 'string' ? { createdAt: entry.createdAt } : {}),
    })
  }
  return out
}

export interface NewChatStarter {
  id: string
  icon: IconName
  title: string
  summary: string
  prompt: string
}

/** Three compact starter cards shown on New Chat when idle (replacing the noisy alpha badge). */
export const NEW_CHAT_STARTERS: readonly NewChatStarter[] = [
  {
    id: 'review',
    icon: 'diff',
    title: 'Review recent changes',
    summary: 'Audit uncommitted diffs for bugs and edge cases',
    prompt: 'Review my recent uncommitted changes for bugs, security risks, and missing tests.',
  },
  {
    id: 'explain',
    icon: 'book-open',
    title: 'Explain this codebase',
    summary: 'Map the entry points, data flow, and key modules',
    prompt: 'Give me a concise architecture overview of this workspace, its entry points, and how requests flow.',
  },
  {
    id: 'fix-test',
    icon: 'terminal',
    title: 'Run tests & fix failures',
    summary: 'Run the test suite and diagnose any broken checks',
    prompt: 'Run the project test suite, explain any failures you find, and propose a focused fix.',
  },
]

/** Label & tone for a pure thinking/reasoning step (`Thinking…` while live, `Thought for Xs` when done). */
export function formatThinkingStepLabel(
  live?: 'running' | 'waiting',
  elapsedMs?: number | null,
): { label: string; tone: 'active' | 'plain' } {
  if (live) {
    return { label: 'Thinking…', tone: 'active' }
  }
  const label =
    typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 100
      ? `Thought for ${formatElapsedMs(elapsedMs)}`
      : 'Thought'
  return { label, tone: 'plain' }
}

/**
 * Whether one step of a running group is still live. A tool knows when it has
 * finished; a thought does not, so only the newest one can still be going.
 */
export function childLive<T>(
  steps: readonly { type: string }[],
  index: number,
  live: T | undefined,
): T | undefined {
  return steps[index]?.type === 'tool' || index === steps.length - 1 ? live : undefined
}
