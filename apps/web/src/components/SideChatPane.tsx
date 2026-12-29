import { useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import { stripMemoryFences, stripNextPromptsBlocks } from '@morehelm/shared'
import type { Conversation, Device, StreamEvent } from '@morehelm/shared'
import {
  cancelEphemeralRun,
  closeEphemeralConversation,
  createEphemeralConversation,
  errorMessage,
  respondEphemeralPermission,
  sendEphemeralPrompt,
  subscribeEphemeralEvents,
} from '../api.js'
import { quoteIntoDraft } from '../chat-behavior.js'
import { buildSideChatSessionInput, createSideChatLifecycle } from '../side-chat.js'
import { CopyButton } from './CopyButton.js'
import { MarkdownView } from './MarkdownView.js'
import {
  Banner,
  Button,
  ButtonGroup,
  EmptyState,
  Icon,
  SectionCard,
  Tag,
  Textarea,
} from '../ui/index.js'

interface SideChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
}

interface SideChatPermission {
  id: string
  tool: string
  options: { id: string; label: string }[]
}

export interface SideChatPaneProps {
  conversation: Conversation
  device: Device | null
  ephemeralAllowed: boolean
  onInsertIntoComposer: (replyText: string) => void
  onClose: () => void
  /** Omit duplicate pane title and Close button when hosted inside the right workspace panel. */
  embedded?: boolean
  /** Optional quoted snippet handed off from "Ask in side chat" text selection. */
  pendingQuote?: { text: string; nonce: number } | null
  onPendingQuoteConsumed?: () => void
}

function folderBasename(cwd: string | undefined): string | null {
  if (!cwd) return null
  const trimmed = cwd.replace(/[\\/]+$/, '')
  if (!trimmed) return cwd
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

export function SideChatPane({
  conversation,
  device,
  ephemeralAllowed,
  onInsertIntoComposer,
  onClose,
  embedded = false,
  pendingQuote = null,
  onPendingQuoteConsumed,
}: SideChatPaneProps) {
  const [messages, setMessages] = useState<SideChatMessage[]>([])
  const [streamText, setStreamText] = useState('')
  const [thinking, setThinking] = useState(false)
  const [running, setRunning] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [permission, setPermission] = useState<SideChatPermission | null>(null)
  const [planMode, setPlanMode] = useState(true)
  const [sessionStarted, setSessionStarted] = useState(false)

  const lifecycleRef = useRef(
    createSideChatLifecycle({
      create: createEphemeralConversation,
      close: closeEphemeralConversation,
    }),
  )
  const closeStreamRef = useRef<(() => void) | null>(null)
  const streamTextRef = useRef('')
  const runningRef = useRef(false)
  const generationRef = useRef(0)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  // Dispose the ephemeral session and close any active SSE stream on unmount.
  useEffect(() => {
    const lifecycle = lifecycleRef.current
    return () => {
      generationRef.current += 1
      runningRef.current = false
      closeStreamRef.current?.()
      closeStreamRef.current = null
      void lifecycle.dispose()
    }
  }, [])

  // Auto-scroll to latest message/chunk while the side thread grows.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [messages, streamText, permission])

  const lastQuoteNonceRef = useRef<number | null>(null)
  useEffect(() => {
    if (!pendingQuote || lastQuoteNonceRef.current === pendingQuote.nonce) return
    lastQuoteNonceRef.current = pendingQuote.nonce
    setDraft((current) => quoteIntoDraft(current, pendingQuote.text))
    onPendingQuoteConsumed?.()
    requestAnimationFrame(() => {
      const box = composerRef.current
      if (!box) return
      box.focus()
      box.setSelectionRange(box.value.length, box.value.length)
    })
  }, [pendingQuote, onPendingQuoteConsumed])

  function finishSideRun(gen: number) {
    if (generationRef.current !== gen || !runningRef.current) return
    runningRef.current = false
    setRunning(false)
    setThinking(false)
    setPermission(null)
    closeStreamRef.current?.()
    closeStreamRef.current = null
    const finalText = stripNextPromptsBlocks(stripMemoryFences(streamTextRef.current)).trim()
    streamTextRef.current = ''
    setStreamText('')
    if (finalText) {
      setMessages((current) => [
        ...current,
        { id: `side-assistant-${Date.now()}-${Math.random()}`, role: 'assistant', content: finalText },
      ])
    }
  }

  function handleStreamEvent(event: StreamEvent, gen: number) {
    if (generationRef.current !== gen) return
    switch (event.type) {
      case 'thinking.delta':
        setThinking(true)
        break
      case 'message.delta':
        setThinking(false)
        streamTextRef.current += event.text
        setStreamText(streamTextRef.current)
        break
      case 'permission.request':
        setPermission({ id: event.id, tool: event.tool, options: event.options })
        break
      case 'error':
        setError(event.message)
        finishSideRun(gen)
        break
      case 'done':
        finishSideRun(gen)
        break
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!text || runningRef.current || !ephemeralAllowed || !device) return

    const gen = generationRef.current
    setDraft('')
    setError('')
    setPermission(null)
    setThinking(false)
    streamTextRef.current = ''
    setStreamText('')
    runningRef.current = true
    setRunning(true)

    const userMsgId = `side-user-${Date.now()}`
    setMessages((current) => [...current, { id: userMsgId, role: 'user', content: text }])

    try {
      const sessionInput = buildSideChatSessionInput(conversation, { planMode })
      const session = await lifecycleRef.current.ensureSession(sessionInput)
      if (generationRef.current !== gen) return
      setSessionStarted(true)

      await sendEphemeralPrompt(session.id, text)
      if (generationRef.current !== gen) return

      closeStreamRef.current?.()
      closeStreamRef.current = subscribeEphemeralEvents(
        session.id,
        (streamEvent) => handleStreamEvent(streamEvent, gen),
        (err) => {
          if (generationRef.current !== gen) return
          setError(errorMessage(err))
          finishSideRun(gen)
        },
      )
    } catch (err) {
      if (generationRef.current !== gen) return
      runningRef.current = false
      setRunning(false)
      setMessages((current) => current.filter((m) => m.id !== userMsgId))
      setDraft((current) => (current ? `${text}\n\n${current}` : text))
      setError(errorMessage(err))
    }
  }

  async function handleStop() {
    const id = lifecycleRef.current.currentId()
    if (!id || !runningRef.current) return
    const gen = generationRef.current
    try {
      await cancelEphemeralRun(id)
    } catch (err) {
      setError(errorMessage(err))
    }
    finishSideRun(gen)
  }

  async function handlePermission(optionId: string) {
    const id = lifecycleRef.current.currentId()
    const req = permission
    if (!id || !req) return
    setPermission(null)
    try {
      await respondEphemeralPermission(id, req.id, optionId)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleNewSideChat() {
    generationRef.current += 1
    runningRef.current = false
    closeStreamRef.current?.()
    closeStreamRef.current = null
    streamTextRef.current = ''
    setMessages([])
    setStreamText('')
    setThinking(false)
    setRunning(false)
    setPermission(null)
    setError('')
    setSessionStarted(false)
    await lifecycleRef.current.reset()
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  async function handleClose() {
    generationRef.current += 1
    runningRef.current = false
    closeStreamRef.current?.()
    closeStreamRef.current = null
    await lifecycleRef.current.dispose()
    onClose()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    }
  }

  const folderName = folderBasename(conversation.cwd)
  const targetMeta = [
    device?.name ?? 'Unknown device',
    conversation.model ?? null,
    folderName,
  ]
    .filter(Boolean)
    .join(' · ')

  const liveVisibleText = stripNextPromptsBlocks(stripMemoryFences(streamText))

  return (
    <section className="side-chat-pane" aria-label="Side chat">
      {!embedded ? (
        <div className="side-chat-head">
          <div className="side-chat-head-left">
            <h2 className="side-chat-title">Side chat</h2>
            <Tag tone="accent">Private</Tag>
            <Tag tone="neutral">{planMode ? 'Plan' : 'Ask'}</Tag>
          </div>
          <ButtonGroup>
            <Button
              variant="ghost"
              size="sm"
              disabled={messages.length === 0 && !running && !sessionStarted}
              onClick={() => void handleNewSideChat()}
            >
              New side chat
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void handleClose()}>
              Close
            </Button>
          </ButtonGroup>
        </div>
      ) : null}

      <div className="side-chat-meta">
        <div className="side-chat-meta-lead">
          {embedded ? (
            <>
              <Tag tone="accent">Private</Tag>
              <Tag tone="neutral">{planMode ? 'Plan' : 'Ask'}</Tag>
            </>
          ) : null}
          <span className="side-chat-meta-text" title={targetMeta}>
            {targetMeta}
          </span>
        </div>
        <div className="side-chat-meta-actions">
          {!sessionStarted ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={running}
              title={
                planMode
                  ? 'Read-only Plan mode is active. Switch to Ask mode to allow tool approvals.'
                  : 'Ask mode is active. Switch to read-only Plan mode.'
              }
              onClick={() => setPlanMode((current) => !current)}
            >
              {planMode ? 'Ask mode' : 'Plan mode'}
            </Button>
          ) : null}
          {embedded ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={messages.length === 0 && !running && !sessionStarted}
              title="Reset side chat"
              onClick={() => void handleNewSideChat()}
            >
              <Icon name="plus" size={13} />
              <span>New</span>
            </Button>
          ) : null}
        </div>
      </div>

      {!ephemeralAllowed ? (
        <Banner tone="warn" className="pane-banner">
          Side chats use temporary sessions, which are disabled by workspace governance policy.
        </Banner>
      ) : null}

      <div className="side-chat-scroll">
        {messages.length === 0 && !running && !error ? (
          <EmptyState
            title="Ask a quick side question"
            description="Explore an idea or verify a detail alongside your main chat without cluttering its transcript. Discarded automatically when closed."
            className="compact-empty"
          />
        ) : null}

        {messages.map((msg) => (
          <article
            key={msg.id}
            className={
              msg.role === 'user'
                ? 'side-chat-msg side-chat-msg-user'
                : 'side-chat-msg side-chat-msg-assistant'
            }
          >
            <div className="side-chat-msg-head">
              <span className="side-chat-msg-role">{msg.role === 'user' ? 'You' : 'Side reply'}</span>
            </div>
            <div className="side-chat-msg-body">
              {msg.role === 'assistant' ? (
                <div className="msg-markdown">
                  <MarkdownView source={msg.content} streaming={false} messageId={msg.id} />
                </div>
              ) : (
                msg.content
              )}
            </div>
            {msg.role === 'assistant' && msg.content.trim() ? (
              <div className="side-chat-msg-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onInsertIntoComposer(msg.content)}
                >
                  Insert into main composer
                </Button>
                <CopyButton text={msg.content} label="side reply" />
              </div>
            ) : null}
          </article>
        ))}

        {running ? (
          <article className="side-chat-msg side-chat-msg-assistant">
            <div className="side-chat-msg-head">
              <span className="side-chat-msg-role">Side reply</span>
              <Tag tone="accent">Working</Tag>
            </div>
            <div className="side-chat-msg-body">
              {liveVisibleText ? (
                <div className="msg-markdown">
                  <MarkdownView source={liveVisibleText} streaming messageId="side-streaming" />
                </div>
              ) : (
                <span className="side-chat-thinking">
                  {thinking ? 'Thinking…' : 'Waiting for reply…'}
                </span>
              )}
            </div>
          </article>
        ) : null}

        {permission ? (
          <SectionCard
            title={`Permission requested: ${permission.tool}`}
            ariaLabel={`Permission requested: ${permission.tool}`}
            layer="02"
            className="side-chat-permission"
          >
            <ButtonGroup>
              {permission.options.map((option, index) => (
                <Button
                  key={option.id}
                  variant={index === 0 ? 'primary' : 'secondary'}
                  size="sm"
                  onClick={() => void handlePermission(option.id)}
                >
                  {option.label}
                </Button>
              ))}
            </ButtonGroup>
          </SectionCard>
        ) : null}

        {error ? (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        ) : null}

        <div ref={bottomRef} />
      </div>

      <form className="side-chat-composer" onSubmit={(event) => void handleSubmit(event)}>
        <Textarea
          ref={composerRef}
          rows={2}
          aria-label="Side chat message"
          placeholder={
            !ephemeralAllowed
              ? 'Temporary side chats are disabled'
              : running
                ? 'Side chat is replying…'
                : 'Ask a side question… (Enter sends, Shift+Enter adds a line)'
          }
          disabled={!ephemeralAllowed || !device || running}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        <div className="side-chat-composer-bar">
          <span className="muted small">
            {planMode ? 'Plan mode · read-only' : 'Ask mode · temporary'}
          </span>
          <ButtonGroup>
            {running ? (
              <Button variant="danger" size="sm" onClick={() => void handleStop()}>
                Stop
              </Button>
            ) : (
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={!ephemeralAllowed || !device || !draft.trim()}
              >
                Send
              </Button>
            )}
          </ButtonGroup>
        </div>
      </form>
    </section>
  )
}
