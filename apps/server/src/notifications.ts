/**
 * Notifications: per-user run-event notifications, preferences, and Web Push.
 *
 * The chat routes call {@link createNotification} when a run needs its owner
 * (an ACP permission request) or leaves them (the run finished / failed).
 * A notification is a durable `notifications` row first — the in-app
 * notification center is the source of truth — and a Web Push fan-out second:
 * push only ever follows a created row, only when the user opted in
 * (`pushEnabled` preference plus a stored browser subscription), and a push
 * failure never reaches the run path.
 *
 * ## Approval actions
 *
 * An `approval_needed` notification stores, in `data_json`, the pending
 * permission's request id and the agent's offered options, plus the
 * allow-once / reject option ids picked with the same heuristics the chat UI
 * uses (see `pickApproveOptionId` / `pickDenyOptionId`). The notification
 * action endpoint answers through the run registry
 * (`RunRegistry.answerPermission`), which is the chat route's own closure —
 * the same `respondPermission` on the live harness run — so Approve/Deny in
 * the notification center is the chat pane's action, not a parallel path.
 * Answering through any surface resolves the notification (`resolved_at`),
 * as does the run ending, so stale actions disappear.
 *
 * ## Web Push / VAPID
 *
 * The hub's VAPID keypair resolves like the other instance secrets (see
 * settings.ts): a stored pair wins (`vapid` row for the public key,
 * `vapid.privateKey` row holding AES-256-GCM ciphertext under
 * `INSTANCE_SECRET_KEY`), then the `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`
 * environment pair, then a pair generated on first use and stored — which
 * needs `INSTANCE_SECRET_KEY`, because an unstored private key would orphan
 * every subscription on restart. With none of the three available, push is
 * disabled and `GET /api/notifications/push/public-key` reports
 * `enabled: false`; the in-app center is unaffected. The private key is
 * never returned by any API.
 *
 * Subscriptions whose push service answers 404/410 are deleted (the browser
 * is gone); other send errors are retried with bounded backoff
 * ({@link PUSH_SEND_MAX_ATTEMPTS} attempts) and then logged and kept.
 *
 * A subscription endpoint is member-supplied, so it is an SSRF surface
 * (#51): {@link validatePushEndpoint} requires HTTPS on the standard
 * port with no userinfo and runs the shared `ssrf.ts` rules (metadata
 * and loopback hostnames, private/reserved literals, and every DNS
 * answer) both when a subscription is stored and again, fail-closed,
 * before every send — a hostname that was public (or unresolvable) at
 * subscribe time can rebind into the LAN later. The send itself goes
 * through `ssrfSafeFetch` pinned to the validated address, so DNS
 * cannot change its answer between validation and connect, and the
 * same fetch bounds the response: a total deadline over connect,
 * headers and body, plus a hard body cap that destroys the request.
 * `web-push` only builds the encrypted request here — its own sender
 * concatenates the response body without a limit and its timeout is
 * socket inactivity, which together let a member-chosen endpoint
 * stream into hub memory for as long as it kept trickling. What pinning does NOT
 * do: it cannot make an arbitrary *public* HTTPS endpoint on port 443
 * unreachable — a member can still make the hub POST an encrypted push
 * payload to a public server they control. That is the nature of Web
 * Push (the endpoint is the browser vendor's, chosen by the browser);
 * the hub's guarantee is that the target is never loopback, LAN,
 * link-local, or cloud metadata, and never a nonstandard port.
 */
import { generateRequestDetails, generateVAPIDKeys } from 'web-push'
import type {
  AppNotification,
  NotificationPreferences,
  NotificationType,
} from '@morehelm/shared'
import type { Db } from './db.js'
import { newId, nowIso, withTransaction } from './db.js'
import { getEffectivePublicUrl } from './public-url.js'
import {
  PUBLIC_URL_ENV,
  SETTING_KEYS,
  decryptInstanceSecret,
  encryptInstanceSecret,
  readSettingJson,
  resolveInstanceSecretKey,
  writeSettingJson,
} from './settings.js'
import { BadRequestError } from './tenancy.js'
import {
  SsrfBlockedError,
  ssrfSafeFetch,
  validateOutboundUrl,
  type DnsLookupFn,
  type ValidatedOutboundUrl,
} from './ssrf.js'

/** Env fallbacks for the VAPID keypair and subject. */
export const VAPID_PUBLIC_KEY_ENV = 'VAPID_PUBLIC_KEY'
export const VAPID_PRIVATE_KEY_ENV = 'VAPID_PRIVATE_KEY'
export const VAPID_SUBJECT_ENV = 'VAPID_SUBJECT'

/** Default page size / cap for `GET /api/notifications`. */
export const NOTIFICATIONS_DEFAULT_LIMIT = 50
export const NOTIFICATIONS_MAX_LIMIT = 100

/** Defensive caps so a hostile title/body cannot bloat a row. */
const MAX_TITLE_LENGTH = 200
const MAX_BODY_LENGTH = 1000

/* ------------------------------------------------------------------------ */
/* Preferences                                                               */
/* ------------------------------------------------------------------------- */

/** Preferences when the user has no stored row: events on, push off. */
export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  runFinished: true,
  runFailed: true,
  approvalNeeded: true,
  pushEnabled: false,
}

/** The preference field gating each run-event notification type's creation. */
const EVENT_PREFERENCE: Partial<Record<NotificationType, keyof NotificationPreferences>> = {
  run_finished: 'runFinished',
  run_failed: 'runFailed',
  approval_needed: 'approvalNeeded',
}

interface PreferenceRow {
  run_finished: number
  run_failed: number
  approval_needed: number
  push_enabled: number
}

/** The user's stored preferences, or the defaults when no row exists. */
export async function getNotificationPreferences(
  db: Db,
  userId: string,
): Promise<NotificationPreferences> {
  const row = await db.get<PreferenceRow>(
    'SELECT run_finished, run_failed, approval_needed, push_enabled FROM notification_preferences WHERE user_id = $1',
    [userId],
  )
  if (!row) return { ...DEFAULT_NOTIFICATION_PREFERENCES }
  return {
    runFinished: row.run_finished === 1,
    runFailed: row.run_failed === 1,
    approvalNeeded: row.approval_needed === 1,
    pushEnabled: row.push_enabled === 1,
  }
}

/** Merge a partial preference update and return the effective preferences. */
export async function updateNotificationPreferences(
  db: Db,
  userId: string,
  patch: Partial<NotificationPreferences>,
): Promise<NotificationPreferences> {
  const current = await getNotificationPreferences(db, userId)
  const next: NotificationPreferences = {
    runFinished: patch.runFinished ?? current.runFinished,
    runFailed: patch.runFailed ?? current.runFailed,
    approvalNeeded: patch.approvalNeeded ?? current.approvalNeeded,
    pushEnabled: patch.pushEnabled ?? current.pushEnabled,
  }
  await db.run(
    `INSERT INTO notification_preferences (
       user_id, run_finished, run_failed, approval_needed, push_enabled, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE SET
       run_finished = EXCLUDED.run_finished,
       run_failed = EXCLUDED.run_failed,
       approval_needed = EXCLUDED.approval_needed,
       push_enabled = EXCLUDED.push_enabled,
       updated_at = EXCLUDED.updated_at`,
    [
      userId,
      next.runFinished ? 1 : 0,
      next.runFailed ? 1 : 0,
      next.approvalNeeded ? 1 : 0,
      next.pushEnabled ? 1 : 0,
      nowIso(),
    ],
  )
  return next
}

/* ------------------------------------------------------------------------ */
/* Notification rows                                                         */
/* ------------------------------------------------------------------------- */

/** The pending approval a notification can answer (stored in `data_json`). */
export interface NotificationApprovalData {
  requestId: string
  tool: string
  options: { id: string; label: string }[]
  approveOptionId?: string
  denyOptionId?: string
}

/** Input for {@link createNotification}; title/body are composed by the caller. */
export interface CreateNotificationInput {
  userId: string
  orgId: string
  type: NotificationType
  title: string
  body: string
  conversationId?: string
  conversationTitle?: string
  deviceName?: string
  /** For `approval_needed`: the pending permission this notification answers. */
  approval?: {
    requestId: string
    tool: string
    options: { id: string; label: string }[]
  }
}

interface NotificationRow {
  id: string
  org_id: string
  type: NotificationType
  title: string
  body: string
  conversation_id: string | null
  data_json: string | null
  read_at: string | null
  resolved_at: string | null
  created_at: string
}

const NOTIFICATION_SELECT = `id, org_id, type, title, body, conversation_id, data_json, read_at, resolved_at, created_at`

/** Parse a row's `data_json` into approval data; null when absent/malformed/not an approval. */
export function parseApprovalData(dataJson: string | null): NotificationApprovalData | null {
  if (!dataJson) return null
  try {
    const data: unknown = JSON.parse(dataJson)
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
    const record = data as Record<string, unknown>
    if (typeof record.requestId !== 'string' || typeof record.tool !== 'string') return null
    const options: { id: string; label: string }[] = []
    if (Array.isArray(record.options)) {
      for (const entry of record.options) {
        if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
          const option = entry as Record<string, unknown>
          if (typeof option.id === 'string' && typeof option.label === 'string') {
            options.push({ id: option.id, label: option.label })
          }
        }
      }
    }
    return {
      requestId: record.requestId,
      tool: record.tool,
      options,
      ...(typeof record.approveOptionId === 'string'
        ? { approveOptionId: record.approveOptionId }
        : {}),
      ...(typeof record.denyOptionId === 'string' ? { denyOptionId: record.denyOptionId } : {}),
    }
  } catch {
    return null
  }
}

/**
 * Map a row onto the API shape. Conversation title / device name are not
 * stored on the row (they live in `data_json`'s display snapshot fields) —
 * see {@link createNotification}: the snapshot is taken at creation so a
 * later rename does not rewrite history.
 */
export function rowToNotification(row: NotificationRow): AppNotification {
  let conversationTitle: string | undefined
  let deviceName: string | undefined
  if (row.data_json) {
    try {
      const data: unknown = JSON.parse(row.data_json)
      if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
        const record = data as Record<string, unknown>
        if (typeof record.conversationTitle === 'string') {
          conversationTitle = record.conversationTitle
        }
        if (typeof record.deviceName === 'string') deviceName = record.deviceName
      }
    } catch {
      /* a malformed snapshot just loses the display names */
    }
  }
  const approvalData = row.type === 'approval_needed' ? parseApprovalData(row.data_json) : null
  return {
    id: row.id,
    orgId: row.org_id,
    type: row.type,
    title: row.title,
    body: row.body,
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    ...(conversationTitle ? { conversationTitle } : {}),
    ...(deviceName ? { deviceName } : {}),
    ...(approvalData
      ? {
          approval: {
            requestId: approvalData.requestId,
            tool: approvalData.tool,
            options: approvalData.options,
            ...(approvalData.approveOptionId
              ? { approveOptionId: approvalData.approveOptionId }
              : {}),
            ...(approvalData.denyOptionId ? { denyOptionId: approvalData.denyOptionId } : {}),
            resolved: row.resolved_at !== null,
          },
        }
      : {}),
    read: row.read_at !== null,
    createdAt: row.created_at,
  }
}

/** One notification by id, scoped to its owner; undefined when not theirs. */
export async function getNotification(
  db: Db,
  userId: string,
  id: string,
): Promise<AppNotification | undefined> {
  const row = await db.get<NotificationRow>(
    `SELECT ${NOTIFICATION_SELECT} FROM notifications WHERE id = $1 AND user_id = $2`,
    [id, userId],
  )
  return row ? rowToNotification(row) : undefined
}

/** The user's newest notifications plus their unread total. */
export async function listNotifications(
  db: Db,
  userId: string,
  options: { limit?: number; unreadOnly?: boolean } = {},
): Promise<{ notifications: AppNotification[]; unreadCount: number }> {
  const limit = Math.min(
    Math.max(1, Math.trunc(options.limit ?? NOTIFICATIONS_DEFAULT_LIMIT) || 1),
    NOTIFICATIONS_MAX_LIMIT,
  )
  const rows = await db.all<NotificationRow>(
    `SELECT ${NOTIFICATION_SELECT} FROM notifications
      WHERE user_id = $1 ${options.unreadOnly ? 'AND read_at IS NULL' : ''}
      ORDER BY created_at DESC, id DESC
      LIMIT $2`,
    [userId, limit],
  )
  const count = await db.get<{ unread: number | string }>(
    'SELECT COUNT(*) AS unread FROM notifications WHERE user_id = $1 AND read_at IS NULL',
    [userId],
  )
  return {
    notifications: rows.map(rowToNotification),
    unreadCount: Number(count?.unread ?? 0),
  }
}

/** Mark one of the user's notifications read; false when it is not theirs. */
export async function markNotificationRead(db: Db, userId: string, id: string): Promise<boolean> {
  const changed = await db.run(
    'UPDATE notifications SET read_at = $1 WHERE id = $2 AND user_id = $3 AND read_at IS NULL',
    [nowIso(), id, userId],
  )
  if (changed > 0) return true
  // Already read is still a success for the owner (idempotent mark-read).
  const owned = await db.get('SELECT 1 AS x FROM notifications WHERE id = $1 AND user_id = $2', [
    id,
    userId,
  ])
  return Boolean(owned)
}

/** Mark every unread notification of the user read; returns how many changed. */
export async function markAllNotificationsRead(db: Db, userId: string): Promise<number> {
  return db.run('UPDATE notifications SET read_at = $1 WHERE user_id = $2 AND read_at IS NULL', [
    nowIso(),
    userId,
  ])
}

/**
 * Resolve open approval notifications: for one permission request when
 * `requestId` is given, otherwise for every open approval on the
 * conversation (the run ended). Resolved notifications keep their row (the
 * center shows them as resolved) but lose their live actions.
 */
export async function resolveApprovalNotifications(
  db: Db,
  conversationId: string,
  requestId?: string,
): Promise<void> {
  const rows = await db.all<NotificationRow>(
    `SELECT ${NOTIFICATION_SELECT} FROM notifications
      WHERE conversation_id = $1 AND type = 'approval_needed' AND resolved_at IS NULL`,
    [conversationId],
  )
  const now = nowIso()
  for (const row of rows) {
    if (requestId !== undefined) {
      const data = parseApprovalData(row.data_json)
      if (!data || data.requestId !== requestId) continue
    }
    await db.run('UPDATE notifications SET resolved_at = $1 WHERE id = $2', [now, row.id])
  }
}

/* ------------------------------------------------------------------------ */
/* Creation + push fan-out                                                   */
/* ------------------------------------------------------------------------- */

/** A resolved VAPID configuration (keypair + subject). */
export interface VapidConfig {
  publicKey: string
  privateKey: string
  subject: string
}

/** Sends one push to one subscription; rejects with a `statusCode` on HTTP failure. */
export type PushSender = (
  config: VapidConfig,
  subscription: PushSubscriptionJson,
  payload: string,
  /** The fail-closed SSRF validation for this endpoint; the default sender pins to it. */
  validated?: ValidatedOutboundUrl,
) => Promise<void>

/** The browser PushSubscription JSON shape the API stores and sends to. */
export interface PushSubscriptionJson {
  endpoint: string
  keys: { p256dh: string; auth: string }
  expirationTime?: number | null
}

/** Dependencies {@link createNotification} can be given (tests inject a fake sender). */
export interface CreateNotificationDeps {
  sender?: PushSender
  /** Sleep between push-send retries (tests inject an instant fake). */
  pushRetrySleep?: (ms: number) => Promise<void>
  /** DNS resolver for send-time endpoint validation (tests inject a fake). */
  pushLookup?: DnsLookupFn
}

/** Total attempts for one Web Push send (1 initial + 2 retries). */
export const PUSH_SEND_MAX_ATTEMPTS = 3
/** First push-retry delay; each subsequent retry waits twice as long (250 ms, 500 ms). */
export const PUSH_SEND_RETRY_BASE_MS = 250

const defaultPushRetrySleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** The HTTP status a failed push send carried, when it carried one. */
function pushErrorStatusCode(err: unknown): unknown {
  return (err as { statusCode?: unknown } | null)?.statusCode
}

/**
 * Send one push with bounded retry. Returns null on success, or the final
 * error. A 404/410 is permanent (the subscription is gone) and returns
 * immediately — retrying it would only delay the prune; anything else
 * (5xx, network resets, timeouts) is treated as transient and retried
 * with doubling backoff before the caller logs and keeps the subscription.
 */
async function sendPushWithRetry(
  sender: PushSender,
  config: VapidConfig,
  subscription: PushSubscriptionJson,
  payload: string,
  sleep: (ms: number) => Promise<void>,
  validated: ValidatedOutboundUrl,
): Promise<unknown> {
  let lastError: unknown = null
  for (let attempt = 1; attempt <= PUSH_SEND_MAX_ATTEMPTS; attempt += 1) {
    try {
      await sender(config, subscription, payload, validated)
      return null
    } catch (err) {
      lastError = err
      const statusCode = pushErrorStatusCode(err)
      if (statusCode === 404 || statusCode === 410) return err
      if (attempt < PUSH_SEND_MAX_ATTEMPTS) {
        await sleep(PUSH_SEND_RETRY_BASE_MS * 2 ** (attempt - 1))
      }
    }
  }
  return lastError
}

/**
 * Validate a Web Push endpoint against the shared SSRF rules (#51).
 *
 * HTTPS on port 443 only (every real push service — FCM, Mozilla,
 * Apple, WNS — lives there, and refusing other ports keeps the hub
 * from being pointed at arbitrary public services), no userinfo, and
 * the full `ssrf.ts` check: metadata/loopback hostnames,
 * private/reserved IP literals in every spelling the URL parser
 * normalizes, and every DNS answer.
 *
 * `failOnDnsError` separates the two callers. Subscribing passes
 * false, so a browser can register while the hub's DNS is briefly
 * down — anything that *does* resolve into a blocked range is still
 * refused. Sending passes true: no validated address, no request.
 */
export async function validatePushEndpoint(
  endpoint: string,
  options: { lookup?: DnsLookupFn; failOnDnsError?: boolean } = {},
): Promise<ValidatedOutboundUrl> {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    throw new SsrfBlockedError('push endpoint must be a valid https:// URL')
  }
  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('push endpoint must not carry credentials')
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new SsrfBlockedError('push endpoint must use the standard HTTPS port')
  }
  return validateOutboundUrl(endpoint, {
    requireHttps: true,
    label: 'push endpoint',
    lookup: options.lookup,
    failOnDnsError: options.failOnDnsError ?? true,
  })
}

/** Total deadline for one push send: connect, headers and body together. */
export const PUSH_SEND_TIMEOUT_MS = 10_000
/**
 * Hard cap on a push service's response body. Real answers are a
 * status and at most a short error document; 16 KB is generous for
 * that and useless for exhausting the hub.
 */
export const MAX_PUSH_RESPONSE_BYTES = 16 * 1024
/**
 * Most browser subscriptions one user may hold. The fan-out is
 * sequential with retries, so an uncapped list of member-chosen
 * endpoints turned every run notification into an unbounded series
 * of outbound requests; twenty browsers/devices per person is far
 * past real use.
 */
export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 20

/**
 * The production push sender. `web-push` builds the encrypted,
 * VAPID-signed request and nothing more: its own `sendNotification`
 * concatenates every response chunk into a string with no cap, and
 * its `timeout` option is socket inactivity, so an endpoint that
 * trickles a byte every few seconds could stream into hub memory
 * indefinitely — three attempts per subscription per notification.
 * `ssrfSafeFetch` carries the request instead, pinned to the address
 * validation checked (TLS still verifies against the original
 * hostname), under a total deadline and a hard body cap that
 * destroys the request. Non-2xx rejects with `statusCode` attached,
 * which is what the retry/prune logic reads; an oversized body keeps
 * its status too, so a 410 with a huge error page still prunes.
 */
export function createPushSender(
  limits: { timeoutMs?: number; maxResponseBytes?: number } = {},
): PushSender {
  return async (config, subscription, payload, validated) => {
    // Defence in depth: sendPushToUser always validates first, but the
    // sender refuses to run unvalidated if a future caller forgets.
    const checked = validated ?? (await validatePushEndpoint(subscription.endpoint))
    const details = generateRequestDetails(
      {
        endpoint: subscription.endpoint,
        keys: subscription.keys,
        ...(subscription.expirationTime !== undefined
          ? { expirationTime: subscription.expirationTime }
          : {}),
      },
      payload,
      {
        vapidDetails: {
          subject: config.subject,
          publicKey: config.publicKey,
          privateKey: config.privateKey,
        },
      },
    )
    const response = await ssrfSafeFetch(details.endpoint, {
      method: details.method,
      headers: details.headers,
      ...(details.body ? { body: details.body } : {}),
      timeoutMs: limits.timeoutMs ?? PUSH_SEND_TIMEOUT_MS,
      maxResponseBytes: limits.maxResponseBytes ?? MAX_PUSH_RESPONSE_BYTES,
      validated: checked,
      label: 'push endpoint',
    })
    if (!response.ok) {
      const err = new Error(
        `push service returned HTTP ${response.status}`,
      ) as Error & { statusCode?: number }
      err.statusCode = response.status
      throw err
    }
  }
}

const defaultSender: PushSender = createPushSender()

/**
 * Create a notification for a user, honouring their event preference, and
 * fan out a Web Push when they opted in. Returns the created notification,
 * or null when the event is muted in the user's preferences. Push problems
 * are logged, never thrown — a run must not fail because a phone is offline.
 */
export async function createNotification(
  db: Db,
  input: CreateNotificationInput,
  deps: CreateNotificationDeps = {},
): Promise<AppNotification | null> {
  const preferences = await getNotificationPreferences(db, input.userId)
  const prefKey = EVENT_PREFERENCE[input.type]
  if (prefKey && !preferences[prefKey]) return null

  const id = newId()
  const createdAt = nowIso()
  const data: Record<string, unknown> = {}
  if (input.conversationTitle) data.conversationTitle = input.conversationTitle
  if (input.deviceName) data.deviceName = input.deviceName
  if (input.approval) {
    data.requestId = input.approval.requestId
    data.tool = input.approval.tool
    data.options = input.approval.options
    const approveOptionId = pickApproveOptionId(input.approval.options)
    if (approveOptionId) data.approveOptionId = approveOptionId
    const denyOptionId = pickDenyOptionId(input.approval.options)
    if (denyOptionId) data.denyOptionId = denyOptionId
  }

  await db.run(
    `INSERT INTO notifications (
       id, user_id, org_id, type, title, body, conversation_id, data_json,
       read_at, resolved_at, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9)`,
    [
      id,
      input.userId,
      input.orgId,
      input.type,
      input.title.slice(0, MAX_TITLE_LENGTH),
      input.body.slice(0, MAX_BODY_LENGTH),
      input.conversationId ?? null,
      Object.keys(data).length > 0 ? JSON.stringify(data) : null,
      createdAt,
    ],
  )

  const notification = await getNotification(db, input.userId, id)
  if (preferences.pushEnabled && notification) {
    try {
      await sendPushToUser(
        db,
        input.userId,
        notification,
        deps.sender ?? defaultSender,
        deps.pushRetrySleep ?? defaultPushRetrySleep,
        deps.pushLookup,
      )
    } catch (err) {
      console.warn('[notifications] web push fan-out failed:', err instanceof Error ? err.message : 'unknown error')
    }
  }
  return notification ?? null
}

/** Push one notification to every stored subscription of the user. */
async function sendPushToUser(
  db: Db,
  userId: string,
  notification: AppNotification,
  sender: PushSender,
  sleep: (ms: number) => Promise<void> = defaultPushRetrySleep,
  lookup?: DnsLookupFn,
): Promise<void> {
  const config = await resolveVapidConfig(db)
  if (!config) return
  const rows = await db.all<{ endpoint: string; subscription_json: string }>(
    'SELECT endpoint, subscription_json FROM push_subscriptions WHERE user_id = $1',
    [userId],
  )
  if (rows.length === 0) return
  const payload = JSON.stringify({
    title: notification.title,
    body: notification.body,
    type: notification.type,
    notificationId: notification.id,
    url: notification.conversationId ? `/?c=${notification.conversationId}` : '/',
  })
  for (const row of rows) {
    let subscription: PushSubscriptionJson
    try {
      subscription = JSON.parse(row.subscription_json) as PushSubscriptionJson
    } catch {
      continue
    }
    // Re-validate at send time, fail-closed (#51): subscribe-time
    // checks cannot see a hostname that rebinds into the LAN later,
    // and rows stored before this check existed never saw one at all.
    // A refused endpoint keeps its subscription (a DNS outage must
    // not prune real browsers) but receives no request.
    let validated: ValidatedOutboundUrl
    try {
      validated = await validatePushEndpoint(subscription.endpoint, { lookup })
    } catch (err) {
      console.warn(
        '[notifications] web push endpoint refused at send time:',
        err instanceof Error ? err.message : 'unknown error',
      )
      continue
    }
    const failure = await sendPushWithRetry(sender, config, subscription, payload, sleep, validated)
    if (failure !== null) {
      const statusCode = pushErrorStatusCode(failure)
      if (statusCode === 404 || statusCode === 410) {
        // The browser dropped the subscription; keeping it would fail forever.
        await db.run('DELETE FROM push_subscriptions WHERE endpoint = $1', [row.endpoint])
      } else {
        console.warn(
          `[notifications] web push send failed after ${PUSH_SEND_MAX_ATTEMPTS} attempts` +
            (typeof statusCode === 'number' ? ` (HTTP ${statusCode})` : ''),
        )
      }
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Approval option picking (mirrors the chat UI's heuristics)                */
/* ------------------------------------------------------------------------- */

/**
 * Pick the allow-once option out of an agent's permission options (OpenCode
 * sends `once` / `always` / `reject`; the mock sends `allow` / `deny`).
 * Mirrors `pickAllowOnceOption` in the web Chat component: the explicit
 * once/allow-once option, else any non-always allow, else the first option.
 */
export function pickApproveOptionId(options: { id: string; label: string }[]): string | undefined {
  return (
    options.find(
      (option) => option.id === 'once' || option.label.toLowerCase() === 'allow once',
    ) ??
    options.find(
      (option) =>
        /allow/.test(option.id.toLowerCase()) &&
        !/always/.test(option.id.toLowerCase()) &&
        !/always/.test(option.label.toLowerCase()),
    ) ??
    options[0]
  )?.id
}

/** Pick the reject/deny option; mirrors `pickRejectOption` in the web Chat component. */
export function pickDenyOptionId(options: { id: string; label: string }[]): string | undefined {
  return (
    options.find(
      (option) =>
        option.id === 'reject' ||
        option.id === 'deny' ||
        /reject|deny/.test(option.label.toLowerCase()),
    ) ?? options[options.length - 1]
  )?.id
}

/* ------------------------------------------------------------------------ */
/* Push subscriptions                                                        */
/* ------------------------------------------------------------------------- */

/** Validate a browser subscription payload; returns the normalized JSON or null. */
export function parsePushSubscription(value: unknown): PushSubscriptionJson | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const endpoint = record.endpoint
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) return null
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return null
  }
  // Shape checks only; savePushSubscription runs the full SSRF
  // validation (which needs DNS) before anything is stored.
  if (url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if (url.port !== '' && url.port !== '443') return null
  const keys = record.keys
  if (keys === null || typeof keys !== 'object' || Array.isArray(keys)) return null
  const keyRecord = keys as Record<string, unknown>
  const p256dh = keyRecord.p256dh
  const auth = keyRecord.auth
  if (typeof p256dh !== 'string' || p256dh.length === 0 || p256dh.length > 512) return null
  if (typeof auth !== 'string' || auth.length === 0 || auth.length > 512) return null
  return {
    endpoint,
    keys: { p256dh, auth },
    ...(typeof record.expirationTime === 'number' || record.expirationTime === null
      ? { expirationTime: record.expirationTime }
      : {}),
  }
}

/**
 * Store (or refresh) one browser subscription for the user. The
 * endpoint passes {@link validatePushEndpoint} first (#51) — a
 * loopback/LAN/metadata target, plain HTTP, a nonstandard port, or a
 * hostname resolving into a blocked range is a 400 and nothing is
 * stored. An unresolvable hostname is allowed here (hub DNS may be
 * briefly down while a browser registers); the send path re-validates
 * fail-closed, so it can never receive a request unvalidated. A user
 * holds at most {@link MAX_PUSH_SUBSCRIPTIONS_PER_USER} subscriptions;
 * refreshing an endpoint they already hold always works, a new one
 * past the cap is a 400 that says so.
 */
export async function savePushSubscription(
  db: Db,
  userId: string,
  subscription: PushSubscriptionJson,
  options: { lookup?: DnsLookupFn } = {},
): Promise<void> {
  await validatePushEndpoint(subscription.endpoint, {
    lookup: options.lookup,
    failOnDnsError: false,
  })
  const now = nowIso()
  await withTransaction(db, async (tx) => {
    // One lock per user, so two concurrent subscribes can't both see
    // the last slot free. PGlite serialises transactions anyway; the
    // advisory lock is what makes the count honest on Postgres.
    await tx.get('SELECT pg_advisory_xact_lock(hashtext($1))', [`push-subscriptions:${userId}`])
    const existing = await tx.get<{ user_id: string }>(
      'SELECT user_id FROM push_subscriptions WHERE endpoint = $1',
      [subscription.endpoint],
    )
    if (existing?.user_id !== userId) {
      const held = await tx.get<{ count: number }>(
        'SELECT COUNT(*)::integer AS count FROM push_subscriptions WHERE user_id = $1',
        [userId],
      )
      if ((held?.count ?? 0) >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) {
        throw new BadRequestError(
          `you already have ${MAX_PUSH_SUBSCRIPTIONS_PER_USER} push subscriptions; remove one before adding another browser`,
        )
      }
    }
    await tx.run(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, subscription_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (endpoint) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         subscription_json = EXCLUDED.subscription_json,
         updated_at = EXCLUDED.updated_at`,
      [newId(), userId, subscription.endpoint, JSON.stringify(subscription), now, now],
    )
  })
}

/** Remove one subscription of the user by endpoint; false when not theirs. */
export async function deletePushSubscription(
  db: Db,
  userId: string,
  endpoint: string,
): Promise<boolean> {
  const changed = await db.run(
    'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
    [userId, endpoint],
  )
  return changed > 0
}

/* ------------------------------------------------------------------------ */
/* VAPID resolution                                                          */
/* ------------------------------------------------------------------------- */

let vapidCache: Promise<VapidConfig | null> | undefined

/** Test hook: forget the cached VAPID resolution (env/settings changed). */
export function __resetVapidCacheForTests(): void {
  vapidCache = undefined
}

/**
 * The hub's VAPID configuration, or null when Web Push is unavailable.
 * Resolution order (see the module header): stored pair, env pair, then a
 * generated pair persisted under `INSTANCE_SECRET_KEY`. Cached per process —
 * the keypair is instance identity, not per-request data.
 */
export async function resolveVapidConfig(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<VapidConfig | null> {
  if (!vapidCache) {
    vapidCache = resolveVapidConfigUncached(db, env).catch((err: unknown) => {
      // A transient DB failure must not disable push for the process lifetime.
      vapidCache = undefined
      throw err
    })
  }
  return vapidCache
}

async function resolveVapidConfigUncached(
  db: Db,
  env: NodeJS.ProcessEnv,
): Promise<VapidConfig | null> {
  const subject = resolveVapidSubject(env)

  // 1. Stored pair (Settings-managed or previously generated).
  const stored = await readSettingJson(db, SETTING_KEYS.vapid)
  const storedPublic =
    stored !== null && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Record<string, unknown>).publicKey
      : undefined
  const storedCiphertext = await readSettingJson(db, SETTING_KEYS.vapidPrivateKey)
  if (typeof storedPublic === 'string' && typeof storedCiphertext === 'string') {
    const key = resolveInstanceSecretKey(env)
    if (key) {
      try {
        return {
          publicKey: storedPublic,
          privateKey: decryptInstanceSecret(storedCiphertext, key),
          subject,
        }
      } catch (err) {
        console.warn(
          '[notifications] the stored VAPID private key cannot be decrypted (rotated INSTANCE_SECRET_KEY?); falling back',
          err,
        )
      }
    }
  }

  // 2. Environment pair.
  const envPublic = env[VAPID_PUBLIC_KEY_ENV]?.trim()
  const envPrivate = env[VAPID_PRIVATE_KEY_ENV]?.trim()
  if (envPublic && envPrivate) {
    return { publicKey: envPublic, privateKey: envPrivate, subject }
  }

  // 3. Generate and persist (needs the instance key to seal the private half).
  const key = resolveInstanceSecretKey(env)
  if (!key) return null
  const generated = generateVAPIDKeys()
  await writeSettingJson(db, SETTING_KEYS.vapid, { publicKey: generated.publicKey })
  await writeSettingJson(
    db,
    SETTING_KEYS.vapidPrivateKey,
    encryptInstanceSecret(generated.privateKey, key),
  )
  return { publicKey: generated.publicKey, privateKey: generated.privateKey, subject }
}

/** VAPID subject: `VAPID_SUBJECT`, else derived from `PUBLIC_URL`, else a placeholder mailto. */
export function resolveVapidSubject(env: NodeJS.ProcessEnv): string {
  const subject = env[VAPID_SUBJECT_ENV]?.trim()
  if (subject && (subject.startsWith('mailto:') || subject.startsWith('https://'))) return subject
  const publicUrl = getEffectivePublicUrl(env)
  if (publicUrl) {
    if (publicUrl.startsWith('https://')) return publicUrl
    // web-push accepts only an https: URL or a mailto: as the VAPID subject,
    // so an http PUBLIC_URL (a LAN/tailnet hub) cannot be used verbatim.
    // Derive a mailto naming this deployment's host instead of falling
    // back to the generic placeholder, so push services can still tell
    // the operator's deployments apart.
    try {
      const host = new URL(publicUrl).hostname
      if (host) return `mailto:morehelm@${host}`
    } catch {
      /* not a URL — fall through to the placeholder */
    }
  }
  return 'mailto:morehelm@localhost'
}
