/**
 * Pure helpers & ephemeral session lifecycle controller for the Side chat
 * scratchpad pane (kept free of React/DOM so node:test can cover every edge).
 */
import type { Conversation, HarnessId } from '@morehelm/shared'

/**
 * Strip top-level ```memory fences and <morehelm-next-prompts> blocks in linear
 * time without runtime imports from `@morehelm/shared`, so `node --test` can
 * execute this pure module directly.
 */
function stripHiddenReplyBlocks(raw: string): string {
  const lines = raw.split(/\r?\n/)
  const out: string[] = []
  let inMemoryFence: { len: number } | null = null
  let inOuterCodeFence: { char: '`' | '~'; len: number } | null = null
  let inPromptsTag = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (inPromptsTag) {
      if (trimmed.toLowerCase().includes('</morehelm-next-prompts>')) {
        inPromptsTag = false
      }
      continue
    }
    if (inMemoryFence) {
      if (
        trimmed.length >= inMemoryFence.len &&
        [...trimmed].every((ch) => ch === '`')
      ) {
        inMemoryFence = null
      }
      continue
    }
    if (inOuterCodeFence) {
      out.push(line)
      if (
        trimmed.length >= inOuterCodeFence.len &&
        [...trimmed].every((ch) => ch === inOuterCodeFence!.char)
      ) {
        inOuterCodeFence = null
      }
      continue
    }

    const lower = trimmed.toLowerCase()
    if (lower.startsWith('<morehelm-next-prompts>')) {
      if (!lower.includes('</morehelm-next-prompts>')) {
        inPromptsTag = true
      }
      continue
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0] as '`' | '~'
      let len = 0
      while (len < trimmed.length && trimmed[len] === ch) len += 1
      const info = trimmed.slice(len).trim().toLowerCase()
      if (ch === '`' && info === 'memory') {
        inMemoryFence = { len }
        continue
      }
      inOuterCodeFence = { char: ch, len }
    }
    out.push(line)
  }
  return out.join('\n')
}

export interface SideChatSessionInput {
  deviceId: string
  harness: HarnessId
  title: string
  model?: string
  cwd?: string
  planMode: boolean
}

export interface SideChatConversationTarget {
  id: string
  deviceId: string
  harness: HarnessId
  model?: string
  cwd?: string
  title: string
}

/**
 * Build the `POST /api/ephemeral/conversations` payload that targets the active
 * conversation's device, harness, model, and working folder. Defaults to
 * read-only `planMode: true` so quick side questions cannot unexpectedly edit files.
 */
export function buildSideChatSessionInput(
  conversation: SideChatConversationTarget,
  options: { planMode?: boolean } = {},
): SideChatSessionInput {
  const baseTitle = conversation.title.trim()
  const rawTitle = baseTitle ? `Side chat: ${baseTitle}` : 'Side chat'
  const title = rawTitle.length > 200 ? `${rawTitle.slice(0, 199)}…` : rawTitle
  const input: SideChatSessionInput = {
    deviceId: conversation.deviceId,
    harness: conversation.harness,
    planMode: options.planMode ?? true,
    title,
  }
  if (conversation.model) input.model = conversation.model
  if (conversation.cwd) input.cwd = conversation.cwd
  return input
}

/**
 * Insert a cleaned side-chat reply into the main conversation's composer draft.
 * Strips internal metadata blocks so hidden tags never copy into user prompts.
 */
export function appendSideChatToComposer(draft: string, replyText: string): string {
  const cleaned = stripHiddenReplyBlocks(replyText).trim()
  if (!cleaned) return draft
  const existing = draft.trimEnd()
  return existing ? `${existing}\n\n${cleaned}` : cleaned
}

export interface SideChatLifecycleApi {
  create: (input: SideChatSessionInput) => Promise<Conversation>
  close: (conversationId: string) => Promise<unknown>
}

export interface SideChatLifecycle {
  currentId: () => string | null
  ensureSession: (input: SideChatSessionInput) => Promise<Conversation>
  reset: () => Promise<void>
  dispose: () => Promise<void>
}

/**
 * Manages one lazily-created ephemeral session with race-safe disposal:
 * if `reset()` or `dispose()` fires while `create()` is still in flight, the
 * newly created ephemeral session is closed immediately once its promise resolves.
 */
export function createSideChatLifecycle(api: SideChatLifecycleApi): SideChatLifecycle {
  let session: Conversation | null = null
  let inFlight: Promise<Conversation> | null = null
  let generation = 0
  let disposed = false

  async function closeBestEffort(id: string): Promise<void> {
    try {
      await api.close(id)
    } catch {
      /* session may already be gone */
    }
  }

  return {
    currentId: () => session?.id ?? null,

    async ensureSession(input: SideChatSessionInput): Promise<Conversation> {
      if (disposed) {
        throw new Error('Side chat has been disposed')
      }
      if (session) return session
      if (inFlight) return inFlight

      const myGen = generation
      const pending = api.create(input).then(
        async (created) => {
          if (disposed || generation !== myGen) {
            await closeBestEffort(created.id)
            throw new Error('Side chat was closed before session creation finished')
          }
          session = created
          inFlight = null
          return created
        },
        (err) => {
          if (inFlight === pending) inFlight = null
          throw err
        },
      )
      inFlight = pending
      return pending
    },

    async reset(): Promise<void> {
      generation += 1
      const current = session
      const pending = inFlight
      session = null
      inFlight = null
      if (current) {
        await closeBestEffort(current.id)
      }
      if (pending) {
        await pending.catch(() => undefined)
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      generation += 1
      const current = session
      const pending = inFlight
      session = null
      inFlight = null
      if (current) {
        await closeBestEffort(current.id)
      }
      if (pending) {
        await pending.catch(() => undefined)
      }
    },
  }
}
