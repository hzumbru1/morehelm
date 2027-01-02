/**
 * Ephemeral Agent Browser session manager, ownership/quota enforcement,
 * live SSE event bus, and human takeover / hand-back state machine.
 *
 * Security & privacy invariants:
 * - Strictly ephemeral in memory: never persists frames, screenshots, DOM
 *   snapshots, console logs, or typed inputs to any database table, audit log,
 *   or persistent disk path.
 * - Strict `(orgId, userId)` session ownership (foreign sessions return 404).
 * - Bounded concurrency (`MAX_SESSIONS_PER_USER = 2`, `MAX_SESSIONS_GLOBAL = 16`)
 *   and idle auto-reap (`IDLE_TIMEOUT_MS = 10 min`).
 * - Every navigation re-runs `validateAgentBrowserUrl` (SSRF + scheme guard).
 */
import { randomBytes } from 'node:crypto'
import type { DnsLookupFn } from '../ssrf.js'
import { BadRequestError, ConflictError, NotFoundError } from '../tenancy.js'
import { detectChromiumBinary, type DetectedBrowserBinary } from './chromium-detect.js'
import {
  CdpBrowserDriver,
  DEFAULT_BROWSER_VIEWPORT,
  type AgentBrowserDriver,
  type AgentBrowserDriverCallbacks,
  type BrowserClickInput,
  type BrowserConsoleEntry,
  type BrowserFrameEvent,
  type BrowserNavigationState,
  type BrowserPageSnapshot,
  type BrowserScrollInput,
  type BrowserTypeInput,
  type BrowserViewport,
  type HumanBrowserInput,
} from './cdp-client.js'
import { validateAgentBrowserUrl } from './url-guard.js'

export const MAX_AGENT_BROWSER_SESSIONS_PER_USER = 2
export const MAX_AGENT_BROWSER_SESSIONS_GLOBAL = 16
export const AGENT_BROWSER_IDLE_TIMEOUT_MS = 10 * 60_000
export const AGENT_BROWSER_TAKEOVER_TIMEOUT_MS = 10 * 60_000

export type AgentBrowserControlState = 'idle' | 'agent' | 'needs_human' | 'human' | 'closed'

export interface AgentBrowserCursorEvent {
  x: number
  y: number
  kind: 'move' | 'click' | 'type' | 'scroll'
  actor: 'agent' | 'human'
  label?: string
  timestamp: number
}

export interface AgentBrowserSessionSummary {
  sessionId: string
  conversationId: string | null
  url: string
  title: string
  controlState: AgentBrowserControlState
  takeoverReason: string | null
  lastAction: string | null
  canGoBack: boolean
  canGoForward: boolean
  allowLocalhostPreview: boolean
  viewport: BrowserViewport
  createdAt: string
  lastActivityAt: string
}

export type AgentBrowserStreamEvent =
  | { type: 'status'; session: AgentBrowserSessionSummary }
  | { type: 'frame'; frame: BrowserFrameEvent }
  | { type: 'cursor'; cursor: AgentBrowserCursorEvent }
  | { type: 'closed'; sessionId: string; reason: string }

export interface AgentBrowserAvailability {
  available: boolean
  browserName: string | null
  reason?: string
}

export type AgentBrowserDriverFactory = (
  viewport: BrowserViewport,
  callbacks: AgentBrowserDriverCallbacks,
) => Promise<AgentBrowserDriver>

export interface CreateAgentBrowserServiceOptions {
  /** Override driver launch (primarily for deterministic unit/route tests). */
  driverFactory?: AgentBrowserDriverFactory
  /** Override Chromium binary detection (primarily for tests). */
  detectBinary?: () => DetectedBrowserBinary | null
  /** Override DNS lookup for SSRF checks in tests. */
  lookup?: DnsLookupFn
  /** Idle timeout in milliseconds (default 10 minutes). */
  idleTimeoutMs?: number
  /** Background idle reaper check interval in milliseconds (primarily for tests). */
  reapIntervalMs?: number
  /** Takeover wait timeout in milliseconds (default 10 minutes). */
  takeoverTimeoutMs?: number
  /** Max concurrent sessions per user (default 2). */
  maxSessionsPerUser?: number
  /** Max concurrent sessions globally (default 16). */
  maxSessionsGlobal?: number
}

export interface CreateSessionInput {
  orgId: string
  userId: string
  conversationId?: string | null
  url?: string
  allowLocalhostPreview?: boolean
  viewport?: Partial<BrowserViewport>
}

interface PendingTakeoverWaiter {
  resolve: (result: { status: 'handed_back' | 'timeout' | 'closed'; url: string; title: string }) => void
  timer: ReturnType<typeof setTimeout>
}

interface ManagedSession {
  id: string
  orgId: string
  userId: string
  conversationId: string | null
  allowLocalhostPreview: boolean
  driver: AgentBrowserDriver
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  controlState: AgentBrowserControlState
  /** The page a person last handed back to the agent. */
  releasedUrl?: string
  takeoverReason: string | null
  lastAction: string | null
  createdAt: string
  lastActivityMs: number
  latestFrame: BrowserFrameEvent | null
  subscribers: Set<(event: AgentBrowserStreamEvent) => void>
  takeoverWaiters: Set<PendingTakeoverWaiter>
  closed: boolean
}

function clampViewport(input?: Partial<BrowserViewport>): BrowserViewport {
  const width = Math.max(
    360,
    Math.min(1920, Math.round(Number(input?.width ?? DEFAULT_BROWSER_VIEWPORT.width) || DEFAULT_BROWSER_VIEWPORT.width)),
  )
  const height = Math.max(
    480,
    Math.min(1200, Math.round(Number(input?.height ?? DEFAULT_BROWSER_VIEWPORT.height) || DEFAULT_BROWSER_VIEWPORT.height)),
  )
  return { width, height }
}

function clampCoordinate(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(max, Math.round(value)))
}

export class AgentBrowserService {
  private readonly sessions = new Map<string, ManagedSession>()
  private readonly pendingByUser = new Map<string, number>()
  private pendingGlobal = 0
  private closeGeneration = 0
  private disposed = false
  private readonly driverFactory?: AgentBrowserDriverFactory
  private readonly detectBinary: () => DetectedBrowserBinary | null
  private readonly lookup?: DnsLookupFn
  private readonly idleTimeoutMs: number
  private readonly takeoverTimeoutMs: number
  private readonly maxSessionsPerUser: number
  private readonly maxSessionsGlobal: number
  private readonly reaperTimer: ReturnType<typeof setInterval>

  constructor(options: CreateAgentBrowserServiceOptions = {}) {
    this.driverFactory = options.driverFactory
    this.detectBinary = options.detectBinary ?? (() => detectChromiumBinary())
    this.lookup = options.lookup
    this.idleTimeoutMs = options.idleTimeoutMs ?? AGENT_BROWSER_IDLE_TIMEOUT_MS
    this.takeoverTimeoutMs = options.takeoverTimeoutMs ?? AGENT_BROWSER_TAKEOVER_TIMEOUT_MS
    this.maxSessionsPerUser = options.maxSessionsPerUser ?? MAX_AGENT_BROWSER_SESSIONS_PER_USER
    this.maxSessionsGlobal = options.maxSessionsGlobal ?? MAX_AGENT_BROWSER_SESSIONS_GLOBAL
    const intervalMs =
      options.reapIntervalMs !== undefined
        ? Math.max(10, Math.floor(options.reapIntervalMs))
        : Math.max(1_000, Math.min(30_000, Math.floor(this.idleTimeoutMs / 4)))
    this.reaperTimer = setInterval(() => {
      void this.reapIdleSessions()
    }, intervalMs)
    this.reaperTimer.unref()
  }

  getAvailability(): AgentBrowserAvailability {
    if (this.driverFactory) {
      return { available: true, browserName: 'Chromium' }
    }
    const detected = this.detectBinary()
    if (!detected) {
      return {
        available: false,
        browserName: null,
        reason:
          'No local Chrome, Chromium, Brave, or Microsoft Edge installation was found on this host. Install one or set MOREHELM_BROWSER_PATH.',
      }
    }
    return {
      available: true,
      browserName: detected.name,
    }
  }

  private summarize(session: ManagedSession): AgentBrowserSessionSummary {
    return {
      sessionId: session.id,
      conversationId: session.conversationId,
      url: session.url,
      title: session.title,
      controlState: session.controlState,
      takeoverReason: session.takeoverReason,
      lastAction: session.lastAction,
      canGoBack: session.canGoBack,
      canGoForward: session.canGoForward,
      allowLocalhostPreview: session.allowLocalhostPreview,
      viewport: { ...session.driver.viewport },
      createdAt: session.createdAt,
      lastActivityAt: new Date(session.lastActivityMs).toISOString(),
    }
  }

  private emit(session: ManagedSession, event: AgentBrowserStreamEvent): void {
    for (const listener of session.subscribers) {
      try {
        listener(event)
      } catch {
        /* listener cleanup is handled by unsubscribe */
      }
    }
  }

  private emitStatus(session: ManagedSession): void {
    this.emit(session, { type: 'status', session: this.summarize(session) })
  }

  private touch(session: ManagedSession): void {
    session.lastActivityMs = Date.now()
  }

  private requireOwned(orgId: string, userId: string, sessionId: string): ManagedSession {
    const session = this.sessions.get(sessionId)
    if (!session || session.closed || session.orgId !== orgId || session.userId !== userId) {
      throw new NotFoundError('Browser session not found.')
    }
    return session
  }

  private assertAgentControl(session: ManagedSession): void {
    if (session.controlState === 'human') {
      throw new ConflictError('The user currently has manual control of the browser.')
    }
  }

  listSessions(
    orgId: string,
    userId: string,
    conversationId?: string | null,
  ): AgentBrowserSessionSummary[] {
    const out: AgentBrowserSessionSummary[] = []
    for (const session of this.sessions.values()) {
      if (session.closed || session.orgId !== orgId || session.userId !== userId) continue
      if (conversationId && session.conversationId !== conversationId) continue
      out.push(this.summarize(session))
    }
    return out
  }

  getSession(orgId: string, userId: string, sessionId: string): AgentBrowserSessionSummary {
    return this.summarize(this.requireOwned(orgId, userId, sessionId))
  }

  /**
   * Look up the active session strictly scoped to `(orgId, userId, conversationId)`.
   * Never falls back to sessions belonging to a different conversation.
   */
  findSessionForConversation(
    orgId: string,
    userId: string,
    conversationId: string,
  ): AgentBrowserSessionSummary | null {
    return this.findOrLatestSession(orgId, userId, conversationId)
  }

  findOrLatestSession(
    orgId: string,
    userId: string,
    conversationId?: string | null,
  ): AgentBrowserSessionSummary | null {
    const targetConversationId =
      typeof conversationId === 'string' && conversationId.length > 0 ? conversationId : null
    let match: ManagedSession | null = null
    for (const session of this.sessions.values()) {
      if (session.closed || session.orgId !== orgId || session.userId !== userId) continue
      if (session.conversationId !== targetConversationId) continue
      if (!match || session.lastActivityMs > match.lastActivityMs) match = session
    }
    return match ? this.summarize(match) : null
  }

  async createSession(input: CreateSessionInput): Promise<AgentBrowserSessionSummary> {
    if (this.disposed) {
      throw new ConflictError('Agent Browser service is shutting down.')
    }

    let validatedUrl: string | null = null
    const allowLocalhostPreview = Boolean(input.allowLocalhostPreview)
    if (input.url && input.url.trim().length > 0) {
      const checked = await validateAgentBrowserUrl(input.url, {
        allowLocalhostPreview,
        ...(this.lookup ? { lookup: this.lookup } : {}),
      })
      validatedUrl = checked.url
    }

    const userKey = `${input.orgId}\n${input.userId}`
    let activeUserCount = 0
    for (const s of this.sessions.values()) {
      if (!s.closed && s.orgId === input.orgId && s.userId === input.userId) activeUserCount += 1
    }
    const pendingUserCount = this.pendingByUser.get(userKey) ?? 0
    if (activeUserCount + pendingUserCount >= this.maxSessionsPerUser) {
      throw new ConflictError(
        `Maximum of ${this.maxSessionsPerUser} concurrent browser sessions reached. Close an existing session first.`,
      )
    }
    if (this.sessions.size + this.pendingGlobal >= this.maxSessionsGlobal) {
      throw new ConflictError('Too many active browser sessions on this hub. Try again shortly.')
    }

    // Reserve capacity synchronously BEFORE awaiting browser launch so concurrent
    // bursts cannot exceed per-user or global limits.
    const launchGeneration = this.closeGeneration
    this.pendingGlobal += 1
    this.pendingByUser.set(userKey, pendingUserCount + 1)
    let reservationHeld = true
    const releaseReservation = () => {
      if (!reservationHeld) return
      reservationHeld = false
      this.pendingGlobal = Math.max(0, this.pendingGlobal - 1)
      const current = this.pendingByUser.get(userKey) ?? 0
      if (current <= 1) this.pendingByUser.delete(userKey)
      else this.pendingByUser.set(userKey, current - 1)
    }

    const viewport = clampViewport(input.viewport)
    const id = `ab_${randomBytes(12).toString('hex')}`
    let managed: ManagedSession | null = null

    const callbacks: AgentBrowserDriverCallbacks = {
      onFrame: (frame) => {
        if (!managed || managed.closed) return
        managed.latestFrame = frame
        this.emit(managed, { type: 'frame', frame })
      },
      onNavigation: (nav: BrowserNavigationState) => {
        if (!managed || managed.closed) return
        managed.url = nav.url
        managed.title = nav.title
        managed.canGoBack = nav.canGoBack
        managed.canGoForward = nav.canGoForward
        if (nav.url && nav.url !== 'about:blank') {
          void validateAgentBrowserUrl(nav.url, {
            allowLocalhostPreview: managed.allowLocalhostPreview,
            ...(this.lookup ? { lookup: this.lookup } : {}),
          }).catch(() => {
            if (managed && !managed.closed) {
              managed.lastAction = 'Blocked navigation to restricted URL'
              void managed.driver.navigate('about:blank').catch(() => undefined)
              this.emitStatus(managed)
            }
          })
        }
        this.emitStatus(managed)
      },
      onBlockedNavigation: () => {
        if (!managed || managed.closed) return
        managed.lastAction = 'Blocked navigation to restricted URL'
        this.emitStatus(managed)
      },
      onClosed: (reason) => {
        if (!managed || managed.closed) return
        void this.finalizeClose(managed, reason)
      },
    }

    let driver: AgentBrowserDriver
    try {
      if (this.driverFactory) {
        driver = await this.driverFactory(viewport, callbacks)
      } else {
        const detected = this.detectBinary()
        if (!detected) {
          throw new BadRequestError(
            'No local Chrome, Chromium, Brave, or Microsoft Edge browser is installed on this host.',
          )
        }
        driver = await CdpBrowserDriver.launch(detected.executablePath, viewport, callbacks, {
          allowLocalhostPreview,
          ...(this.lookup ? { lookup: this.lookup } : {}),
        })
      }

      if (this.disposed || this.closeGeneration !== launchGeneration) {
        await driver.close().catch(() => undefined)
        throw new ConflictError('Browser sessions were reset during startup.')
      }

      managed = {
        id,
        orgId: input.orgId,
        userId: input.userId,
        conversationId: input.conversationId ?? null,
        allowLocalhostPreview,
        driver,
        url: 'about:blank',
        title: '',
        canGoBack: false,
        canGoForward: false,
        controlState: 'idle',
        takeoverReason: null,
        lastAction: null,
        createdAt: new Date().toISOString(),
        lastActivityMs: Date.now(),
        latestFrame: null,
        subscribers: new Set(),
        takeoverWaiters: new Set(),
        closed: false,
      }
      this.sessions.set(id, managed)
    } finally {
      releaseReservation()
    }

    if (validatedUrl) {
      try {
        const nav = await driver.navigate(validatedUrl)
        managed.url = nav.url
        managed.title = nav.title
        managed.canGoBack = nav.canGoBack
        managed.canGoForward = nav.canGoForward
      } catch (err) {
        await this.finalizeClose(managed, 'initial navigation failed')
        throw err
      }
    }

    return this.summarize(managed)
  }

  subscribe(
    orgId: string,
    userId: string,
    sessionId: string,
    listener: (event: AgentBrowserStreamEvent) => void,
  ): () => void {
    const session = this.requireOwned(orgId, userId, sessionId)
    session.subscribers.add(listener)
    this.touch(session)
    listener({ type: 'status', session: this.summarize(session) })
    if (session.latestFrame) {
      listener({ type: 'frame', frame: session.latestFrame })
    }
    return () => {
      session.subscribers.delete(listener)
    }
  }

  async navigate(
    orgId: string,
    userId: string,
    sessionId: string,
    rawUrl: string,
    actor: 'agent' | 'human' = 'human',
  ): Promise<AgentBrowserSessionSummary> {
    const session = this.requireOwned(orgId, userId, sessionId)
    if (actor === 'agent' && session.controlState === 'human') {
      throw new ConflictError('The user currently has manual control of the browser.')
    }
    const checked = await validateAgentBrowserUrl(rawUrl, {
      allowLocalhostPreview: session.allowLocalhostPreview,
      ...(this.lookup ? { lookup: this.lookup } : {}),
    })
    this.touch(session)
    if (actor === 'agent') {
      session.controlState = 'agent'
      session.takeoverReason = null
      session.lastAction = `Opening ${checked.host}`
      this.emitStatus(session)
    }
    const nav = await session.driver.navigate(checked.url)
    session.url = nav.url
    session.title = nav.title
    session.canGoBack = nav.canGoBack
    session.canGoForward = nav.canGoForward
    this.emitStatus(session)
    // Leaving a blocked page lifts the pause; arriving on another blocked one (or
    // the same one again) must not.
    if (actor === 'agent') await this.agentReadPage(orgId, userId, sessionId)
    return this.summarize(session)
  }

  async navAction(
    orgId: string,
    userId: string,
    sessionId: string,
    action: 'back' | 'forward' | 'reload',
  ): Promise<AgentBrowserSessionSummary> {
    const session = this.requireOwned(orgId, userId, sessionId)
    this.touch(session)
    const nav =
      action === 'back'
        ? await session.driver.goBack()
        : action === 'forward'
          ? await session.driver.goForward()
          : await session.driver.reload()
    session.url = nav.url
    session.title = nav.title
    session.canGoBack = nav.canGoBack
    session.canGoForward = nav.canGoForward
    this.emitStatus(session)
    return this.summarize(session)
  }

  takeOver(orgId: string, userId: string, sessionId: string): AgentBrowserSessionSummary {
    const session = this.requireOwned(orgId, userId, sessionId)
    this.touch(session)
    session.controlState = 'human'
    session.lastAction = 'User took control'
    this.emitStatus(session)
    return this.summarize(session)
  }

  handBack(orgId: string, userId: string, sessionId: string): AgentBrowserSessionSummary {
    const session = this.requireOwned(orgId, userId, sessionId)
    this.touch(session)
    session.controlState = session.takeoverWaiters.size > 0 ? 'agent' : 'idle'
    session.takeoverReason = null
    session.releasedUrl = session.url
    session.lastAction = 'Control handed back to agent'
    const waiters = [...session.takeoverWaiters]
    session.takeoverWaiters.clear()
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve({ status: 'handed_back', url: session.url, title: session.title })
    }
    this.emitStatus(session)
    return this.summarize(session)
  }

  async requestTakeover(
    orgId: string,
    userId: string,
    sessionId: string,
    reason: string,
  ): Promise<{ status: 'handed_back' | 'timeout' | 'closed'; url: string; title: string }> {
    const session = this.requireOwned(orgId, userId, sessionId)
    this.touch(session)
    const cleanReason = reason.trim().slice(0, 300) || 'Manual action required in browser.'
    // Never downgrade an active `'human'` takeover back to `'needs_human'`;
    // only an explicit human hand-back exits `'human'`.
    if (session.controlState !== 'human') {
      session.controlState = 'needs_human'
      session.takeoverReason = cleanReason
      session.lastAction = `Waiting for user: ${cleanReason}`
      this.emitStatus(session)
    } else if (!session.takeoverReason) {
      session.takeoverReason = cleanReason
      this.emitStatus(session)
    }

    return new Promise((resolve) => {
      const waiter: PendingTakeoverWaiter = {
        resolve,
        timer: setTimeout(() => {
          session.takeoverWaiters.delete(waiter)
          // Still 'needs_human': giving up waiting is not a person clearing the page.
          if (!session.closed && session.controlState === 'needs_human') {
            session.lastAction = 'Takeover request timed out'
            this.emitStatus(session)
          }
          resolve({ status: 'timeout', url: session.url, title: session.title })
        }, this.takeoverTimeoutMs),
      }
      waiter.timer.unref()
      session.takeoverWaiters.add(waiter)
    })
  }

  async dispatchHumanInput(
    orgId: string,
    userId: string,
    sessionId: string,
    input: HumanBrowserInput,
  ): Promise<void> {
    const session = this.requireOwned(orgId, userId, sessionId)
    if (session.controlState !== 'human') {
      throw new ConflictError('Click "Take over" before interacting directly with the browser.')
    }
    this.touch(session)
    const { width, height } = session.driver.viewport
    if (input.kind === 'mouse') {
      const x = clampCoordinate(input.x, width)
      const y = clampCoordinate(input.y, height)
      await session.driver.dispatchHumanInput({ ...input, x, y })
      if (input.action === 'click' || input.action === 'dblclick') {
        this.emit(session, {
          type: 'cursor',
          cursor: { x, y, kind: 'click', actor: 'human', timestamp: Date.now() },
        })
      }
      return
    }
    if (input.kind === 'wheel') {
      const x = clampCoordinate(input.x, width)
      const y = clampCoordinate(input.y, height)
      const deltaX = Math.max(-2400, Math.min(2400, Math.round(input.deltaX)))
      const deltaY = Math.max(-2400, Math.min(2400, Math.round(input.deltaY)))
      await session.driver.dispatchHumanInput({ kind: 'wheel', x, y, deltaX, deltaY })
      return
    }
    if (input.kind === 'text') {
      if (input.text.length > 4_000) {
        throw new BadRequestError('Text input exceeds maximum length.')
      }
      await session.driver.dispatchHumanInput(input)
      return
    }
    if (input.key.length === 0 || input.key.length > 32) {
      throw new BadRequestError('Invalid key event.')
    }
    await session.driver.dispatchHumanInput(input)
  }

  async agentReadPage(
    orgId: string,
    userId: string,
    sessionId: string,
  ): Promise<BrowserPageSnapshot> {
    const session = this.requireOwned(orgId, userId, sessionId)
    this.assertAgentControl(session)
    this.touch(session)
    const snap = await session.driver.readPage()
    this.assertAgentControl(session)
    session.url = snap.url
    session.title = snap.title
    // A person already saw this sign-in page and handed it back.
    const released = snap.blocker.kind === 'login_gate' && snap.url === session.releasedUrl
    if (snap.blocker.blockerDetected && !released) {
      session.controlState = 'needs_human'
      session.takeoverReason = snap.blocker.reason
      session.lastAction = snap.blocker.reason
      this.emitStatus(session)
    }
    return snap
  }

  private assertAgentInteractionAllowed(session: ManagedSession): void {
    if (session.controlState === 'human') {
      throw new ConflictError('The user currently has manual control of the browser.')
    }
    if (session.controlState === 'needs_human') {
      throw new ConflictError(
        'Human takeover is required for this page (CAPTCHA, 2FA, or sign-in). Call browser_request_takeover and wait for the user to hand control back.',
      )
    }
  }

  async agentClick(
    orgId: string,
    userId: string,
    sessionId: string,
    input: BrowserClickInput,
  ): Promise<{ x: number; y: number; label?: string }> {
    const session = this.requireOwned(orgId, userId, sessionId)
    this.assertAgentInteractionAllowed(session)
    this.touch(session)
    session.controlState = 'agent'
    session.takeoverReason = null
    const res = await session.driver.click(input)
    session.lastAction = res.label ? `Clicked "${res.label.slice(0, 60)}"` : `Clicked (${res.x}, ${res.y})`
    this.emit(session, {
      type: 'cursor',
      cursor: {
        x: res.x,
        y: res.y,
        kind: 'click',
        actor: 'agent',
        ...(res.label ? { label: res.label.slice(0, 48) } : {}),
        timestamp: Date.now(),
      },
    })
    this.emitStatus(session)
    return res
  }

  async agentType(
    orgId: string,
    userId: string,
    sessionId: string,
    input: BrowserTypeInput,
  ): Promise<{ x?: number; y?: number }> {
    const session = this.requireOwned(orgId, userId, sessionId)
    this.assertAgentInteractionAllowed(session)
    if (input.text.length > 8_000) {
      throw new BadRequestError('Typed text exceeds maximum length of 8,000 characters.')
    }
    this.touch(session)
    session.controlState = 'agent'
    session.takeoverReason = null
    const res = await session.driver.type(input, { fromAgent: true })
    // Never include raw typed text in lastAction or status events.
    session.lastAction = input.elementId
      ? `Typed into ${input.elementId}`
      : 'Typed into focused input'
    if (res.x !== undefined && res.y !== undefined) {
      this.emit(session, {
        type: 'cursor',
        cursor: { x: res.x, y: res.y, kind: 'type', actor: 'agent', timestamp: Date.now() },
      })
    }
    this.emitStatus(session)
    return res
  }

  async agentScroll(
    orgId: string,
    userId: string,
    sessionId: string,
    input: BrowserScrollInput,
  ): Promise<{ x: number; y: number }> {
    const session = this.requireOwned(orgId, userId, sessionId)
    this.assertAgentInteractionAllowed(session)
    this.touch(session)
    session.controlState = 'agent'
    session.takeoverReason = null
    const res = await session.driver.scroll(input)
    session.lastAction = `Scrolled ${input.direction}`
    this.emit(session, {
      type: 'cursor',
      cursor: { x: res.x, y: res.y, kind: 'scroll', actor: 'agent', timestamp: Date.now() },
    })
    this.emitStatus(session)
    return res
  }

  async agentSelect(
    orgId: string,
    userId: string,
    sessionId: string,
    elementId: string,
    value: string,
  ): Promise<{ selected: string }> {
    const session = this.requireOwned(orgId, userId, sessionId)
    this.assertAgentInteractionAllowed(session)
    this.touch(session)
    session.controlState = 'agent'
    session.takeoverReason = null
    const res = await session.driver.select(elementId, value)
    session.lastAction = `Selected option in ${elementId}`
    this.emitStatus(session)
    return res
  }

  getConsoleLogs(
    orgId: string,
    userId: string,
    sessionId: string,
    actor: 'agent' | 'human' = 'human',
  ): BrowserConsoleEntry[] {
    const session = this.requireOwned(orgId, userId, sessionId)
    if (actor === 'agent' && session.controlState === 'human') {
      throw new ConflictError('The user currently has manual control of the browser.')
    }
    this.touch(session)
    return session.driver.getConsoleLogs()
  }

  async captureScreenshot(
    orgId: string,
    userId: string,
    sessionId: string,
    actor: 'agent' | 'human' = 'agent',
  ): Promise<{ dataBase64: string; mimeType: 'image/jpeg'; width: number; height: number }> {
    const session = this.requireOwned(orgId, userId, sessionId)
    if (actor === 'agent') this.assertAgentControl(session)
    this.touch(session)
    const shot = await session.driver.captureScreenshot()
    if (actor === 'agent') this.assertAgentControl(session)
    return shot
  }

  async closeSession(orgId: string, userId: string, sessionId: string): Promise<void> {
    const session = this.requireOwned(orgId, userId, sessionId)
    await this.finalizeClose(session, 'closed by user')
  }

  async closeSessionsForUser(orgId: string, userId: string): Promise<number> {
    const targets: ManagedSession[] = []
    for (const s of this.sessions.values()) {
      if (!s.closed && s.orgId === orgId && s.userId === userId) targets.push(s)
    }
    await Promise.allSettled(targets.map((s) => this.finalizeClose(s, 'user session ended')))
    return targets.length
  }

  async reapIdleSessions(nowMs = Date.now()): Promise<number> {
    const stale: ManagedSession[] = []
    for (const s of this.sessions.values()) {
      if (s.closed) continue
      if (nowMs - s.lastActivityMs >= this.idleTimeoutMs && s.takeoverWaiters.size === 0) {
        stale.push(s)
      }
    }
    await Promise.allSettled(stale.map((s) => this.finalizeClose(s, 'idle timeout')))
    return stale.length
  }

  private async finalizeClose(session: ManagedSession, reason: string): Promise<void> {
    if (session.closed) return
    session.closed = true
    session.controlState = 'closed'
    session.latestFrame = null
    this.sessions.delete(session.id)

    const waiters = [...session.takeoverWaiters]
    session.takeoverWaiters.clear()
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve({ status: 'closed', url: session.url, title: session.title })
    }

    this.emit(session, { type: 'closed', sessionId: session.id, reason })
    session.subscribers.clear()
    await session.driver.close().catch(() => undefined)
  }

  /**
   * Close every active browser session (e.g. during backup restore) while
   * keeping the background idle reaper timer running for future sessions.
   */
  async closeAllSessions(reason = 'sessions reset'): Promise<number> {
    this.closeGeneration += 1
    const all = [...this.sessions.values()]
    await Promise.allSettled(all.map((s) => this.finalizeClose(s, reason)))
    return all.length
  }

  /** Final server shutdown: stop the idle reaper timer and close every session. */
  async disposeAll(): Promise<void> {
    this.disposed = true
    clearInterval(this.reaperTimer)
    await this.closeAllSessions('server shutting down')
  }
}

export function createAgentBrowserService(
  options?: CreateAgentBrowserServiceOptions,
): AgentBrowserService {
  return new AgentBrowserService(options)
}
