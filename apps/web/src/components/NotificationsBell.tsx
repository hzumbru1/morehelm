import { useCallback, useEffect, useState } from 'react'
import type { AppNotification } from '@overseeker/shared'
import {
  actOnNotification,
  errorMessage,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '../api.js'
import { Banner, Button, Popover, Tag } from '../ui/index.js'
import { formatRelativeTime } from './MissionControl.js'

interface NotificationsBellProps {
  /** Deep-link into a notification's conversation. */
  onOpenConversation: (conversationId: string) => void
  /** Compact icon trigger inside the unified sidebar header. */
  compact?: boolean
}

/** How often the bell refetches while the app is open. */
const POLL_MS = 30_000
/** How many notifications the dropdown lists. */
const LIST_LIMIT = 30

/**
 * The notification bell in the app chrome: unread badge, Radix Popover list,
 * mark-read (single + all), deep links, and working Approve/Deny actions on
 * approval notifications. Actions answer through the server, which resolves
 * them via the live run's own permission path — a stale approval answers
 * 409 and the list refetches so the buttons disappear.
 */
export function NotificationsBell({
  onOpenConversation,
  compact = false,
}: NotificationsBellProps) {
  const [notifications, setNotifications] = useState<AppNotification[]>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const [actingId, setActingId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const list = await listNotifications(LIST_LIMIT)
      setNotifications(list.notifications)
      setUnreadCount(list.unreadCount)
      setError('')
    } catch (err: unknown) {
      setError(errorMessage(err))
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), POLL_MS)
    return () => window.clearInterval(timer)
  }, [refresh])

  async function handleOpenNotification(notification: AppNotification) {
    if (!notification.read) {
      await markNotificationRead(notification.id).catch(() => undefined)
      void refresh()
    }
    if (notification.conversationId) {
      setOpen(false)
      onOpenConversation(notification.conversationId)
    }
  }

  async function handleMarkAllRead() {
    await markAllNotificationsRead().catch(() => undefined)
    void refresh()
  }

  async function handleAct(notification: AppNotification, decision: 'approve' | 'deny') {
    if (actingId) return
    setActingId(notification.id)
    setError('')
    try {
      await actOnNotification(notification.id, decision)
    } catch (err: unknown) {
      // A 409 means the approval was already answered elsewhere — the
      // refetch below shows it resolved; other errors surface inline.
      setError(errorMessage(err))
    } finally {
      setActingId(null)
      void refresh()
    }
  }

  const triggerClass = compact
    ? unreadCount > 0
      ? 'sidebar-util-btn bell-button has-unread'
      : 'sidebar-util-btn bell-button'
    : unreadCount > 0
      ? 'rail-button bell-button has-unread'
      : 'rail-button bell-button'

  return (
    <div className="bell-root">
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen)
          if (nextOpen) void refresh()
        }}
        side={compact ? 'bottom' : 'right'}
        align={compact ? 'start' : 'end'}
        ariaLabel="Notifications"
        tooltip={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
        tooltipSide={compact ? 'bottom' : 'right'}
        className="bell-dropdown notif-popover"
        trigger={
          <button
            type="button"
            className={triggerClass}
            aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'}
          >
            <svg
              viewBox="0 0 24 24"
              width={compact ? '18' : '22'}
              height={compact ? '18' : '22'}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
            </svg>
            {unreadCount > 0 ? (
              <span className="bell-badge" aria-hidden="true">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            ) : null}
          </button>
        }
      >
        <div className="bell-header">
          <strong>Notifications</strong>
          <span className="spacer" />
          {unreadCount > 0 ? (
            <Button variant="ghost" size="sm" onClick={() => void handleMarkAllRead()}>
              Mark all read
            </Button>
          ) : null}
        </div>
        {error ? (
          <Banner tone="danger" role="alert" className="bell-error">
            {error}
          </Banner>
        ) : null}
        {notifications.length === 0 ? (
          <p className="empty-hint">
            No notifications yet. Finished runs and approvals you need to answer will show up here.
          </p>
        ) : (
          <ul className="bell-list">
            {notifications.map((notification) => (
              <NotificationItem
                key={notification.id}
                notification={notification}
                acting={actingId === notification.id}
                onOpen={() => void handleOpenNotification(notification)}
                onAct={(decision) => void handleAct(notification, decision)}
              />
            ))}
          </ul>
        )}
      </Popover>
    </div>
  )
}

function NotificationItem({
  notification,
  acting,
  onOpen,
  onAct,
}: {
  notification: AppNotification
  acting: boolean
  onOpen: () => void
  onAct: (decision: 'approve' | 'deny') => void
}) {
  const approval = notification.approval
  const actionable = approval !== undefined && !approval.resolved
  const itemClass = [
    'bell-item',
    notification.read ? '' : 'unread',
    actionable ? 'actionable' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <li className={itemClass}>
      <button type="button" className="bell-item-main" onClick={onOpen}>
        <span className="bell-item-title">
          {!notification.read ? <span className="bell-dot" aria-hidden="true" /> : null}
          {notification.title}
        </span>
        <span className="bell-item-body">{notification.body}</span>
        <span className="muted small">
          {notification.deviceName ? `${notification.deviceName} · ` : ''}
          {formatRelativeTime(notification.createdAt)}
        </span>
      </button>
      {approval ? (
        actionable ? (
          <div className="bell-actions">
            <span className="muted small">Allow “{approval.tool}”?</span>
            <span className="spacer" />
            <Button
              variant="primary"
              size="sm"
              disabled={acting || !approval.approveOptionId}
              onClick={() => onAct('approve')}
            >
              {acting ? 'Working…' : 'Approve'}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={acting || !approval.denyOptionId}
              onClick={() => onAct('deny')}
            >
              Deny
            </Button>
          </div>
        ) : (
          <div className="bell-actions">
            <Tag tone="neutral">Approval resolved</Tag>
          </div>
        )
      ) : null}
    </li>
  )
}
