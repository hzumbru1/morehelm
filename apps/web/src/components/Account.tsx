import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  BrowserBridgeStatus,
  BrowserExtensionToken,
  NotificationPreferences,
  SavedPrompt,
  SessionUser,
  UserSession,
} from '@morehelm/shared'
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  changePassword,
  createBrowserBridgeToken,
  createUserPrompt,
  deleteUserPrompt,
  errorMessage,
  getBrowserBridgeStatus,
  getNotificationPreferences,
  getPushBrowserState,
  getPushPublicKey,
  listAccountSessions,
  listBrowserBridgeTokens,
  listUserPrompts,
  revokeAccountSession,
  revokeBrowserBridgeToken,
  revokeOtherAccountSessions,
  subscribeToPush,
  unsubscribeFromPush,
  updateNotificationPreferences,
  updateUserPrompt,
} from '../api.js'
import type { PushBrowserState } from '../api.js'
import {
  applyTheme,
  readStoredAccent,
  readStoredSurfaceMode,
  subscribeThemeChange,
} from '../theme/themeEngine.js'
import type { SurfaceMode } from '../theme/themeEngine.js'
import {
  AppearanceControls,
  Banner,
  Button,
  ButtonGroup,
  EmptyState,
  Icon,
  Input,
  SectionCard,
  StatusDot,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tag,
} from '../ui/index.js'
import type { AccountSubTab } from '../settings-search.js'
import { ApiTokens } from './ApiTokens.js'
import { MyDefaultModel } from './DefaultModelCard.js'
import { Hint } from './Hint.js'
import { InstructionsManager } from './InstructionsManager.js'
import { MemoryManager } from './MemoryManager.js'
import { SavedPromptManager } from './SavedPrompts.js'
import { TotpSettings } from './TotpSettings.js'
import { SsoLinkSettings } from './SsoLinkSettings.js'

interface AccountPanelProps {
  session: SessionUser
  onClose: () => void
  /** Adopt the fresh SessionUser returned with the replacement session cookie. */
  onSessionChanged: (session: SessionUser) => void
  /** The current session was revoked from the sessions list: drop to signed-out. */
  onSignedOut: () => void
  /** Render directly inside the Settings body without a duplicate drawer header. */
  embedded?: boolean
  /** Controlled sub-tab requested by Settings search jump. */
  activeSubTab?: AccountSubTab
  /** Notifies parent when the user switches Account sub-tabs. */
  onSubTabChange?: (tab: AccountSubTab) => void
}

/** Self-service account preferences, appearance, security, and prompt settings. */
export function AccountPanel({
  session,
  onClose,
  onSessionChanged,
  onSignedOut,
  embedded = false,
  activeSubTab,
  onSubTabChange,
}: AccountPanelProps) {
  const [subTab, setSubTab] = useState<AccountSubTab>(activeSubTab ?? 'preferences')
  useEffect(() => {
    if (activeSubTab !== undefined) setSubTab(activeSubTab)
  }, [activeSubTab])

  function selectSubTab(next: AccountSubTab) {
    setSubTab(next)
    onSubTabChange?.(next)
  }

  const [themeState, setThemeState] = useState<{ mode: SurfaceMode; accent: string }>(() => ({
    mode: readStoredSurfaceMode(),
    accent: readStoredAccent(),
  }))
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [totpRequired, setTotpRequired] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => subscribeThemeChange(setThemeState), [])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return

    if (!currentPassword) {
      setError('Enter your current password.')
      setNotice('')
      return
    }
    if (!newPassword) {
      setError('Enter a new password.')
      setNotice('')
      return
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
      setError(`New password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`)
      setNotice('')
      return
    }
    if (newPassword !== confirmPassword) {
      setError('New password and confirmation do not match.')
      setNotice('')
      return
    }

    if (totpRequired && !totpCode.trim()) {
      setError('Enter your 6-digit authenticator or recovery code.')
      setNotice('')
      return
    }

    setBusy(true)
    setError('')
    setNotice('')
    try {
      const nextSession = await changePassword(
        currentPassword,
        newPassword,
        totpRequired || totpCode.trim() ? totpCode : undefined,
      )
      // Never retain or render the secrets after the server accepts the change.
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setTotpCode('')
      setTotpRequired(false)
      onSessionChanged(nextSession)
      setNotice('Password changed. This browser is still signed in; all other sessions were revoked.')
    } catch (err: unknown) {
      const msg = errorMessage(err)
      if (msg.toLowerCase().includes('two-factor')) {
        setTotpRequired(true)
      }
      setError(msg)
    } finally {
      setBusy(false)
    }
  }

  const body = (
    <Tabs
      value={subTab}
      onValueChange={(next) => selectSubTab(next as AccountSubTab)}
      className="settings-subtabs"
    >
      <TabsList className="settings-subtabs-list" aria-label="Account sections">
        <TabsTrigger value="preferences" onClick={() => selectSubTab('preferences')}>
          <Icon name="sliders" size={14} />
          <span>Preferences</span>
        </TabsTrigger>
        <TabsTrigger value="security" onClick={() => selectSubTab('security')}>
          <Icon name="shield" size={14} />
          <span>Security &amp; sessions</span>
        </TabsTrigger>
        <TabsTrigger value="browser" onClick={() => selectSubTab('browser')}>
          <Icon name="globe" size={14} />
          <span>Browser &amp; memory</span>
        </TabsTrigger>
      </TabsList>

      <TabsContent value="preferences" forceMount className="settings-stack account-tab-panel">
        <SectionCard
          id="account-appearance"
          title="Appearance"
          description="Surface mode and dynamic accent color."
        >
          <div className="account-appearance-wrap">
            <AppearanceControls
              mode={themeState.mode}
              accent={themeState.accent}
              onChange={(mode, accent) => {
                applyTheme(mode, accent)
              }}
            />
          </div>
        </SectionCard>

        <div id="account-default-model" className="settings-anchor">
          <MyDefaultModel />
        </div>

        <NotificationSettings />
      </TabsContent>

      <TabsContent value="security" forceMount className="settings-stack account-tab-panel">
        <SectionCard
          id="account-password"
          title="Change password"
          description={`Use ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} characters.`}
          actions={
            <Hint text="SSO-only accounts have no password and sign in through their identity provider. Changing your password stores a new scrypt hash, revokes other sessions, and issues this browser a fresh cookie." />
          }
        >
          <form className="member-form account-form" onSubmit={handleSubmit} aria-label="Change password">
            <div className="field">
              <label htmlFor="account-current-password">Current password</label>
              <input
                id="account-current-password"
                type="password"
                value={currentPassword}
                autoComplete="current-password"
                spellCheck={false}
                disabled={busy}
                onChange={(event) => {
                  setCurrentPassword(event.target.value)
                  setError('')
                  setNotice('')
                }}
              />
            </div>

            <div className="field">
              <label htmlFor="account-new-password">New password</label>
              <input
                id="account-new-password"
                type="password"
                value={newPassword}
                autoComplete="new-password"
                spellCheck={false}
                minLength={MIN_PASSWORD_LENGTH}
                maxLength={MAX_PASSWORD_LENGTH}
                disabled={busy}
                aria-describedby="account-password-hint"
                onChange={(event) => {
                  setNewPassword(event.target.value)
                  setError('')
                  setNotice('')
                }}
              />
              <span id="account-password-hint" className="muted small">
                At least {MIN_PASSWORD_LENGTH} characters (maximum {MAX_PASSWORD_LENGTH}).
              </span>
            </div>

            <div className="field">
              <label htmlFor="account-confirm-password">Confirm new password</label>
              <input
                id="account-confirm-password"
                type="password"
                value={confirmPassword}
                autoComplete="new-password"
                spellCheck={false}
                minLength={MIN_PASSWORD_LENGTH}
                maxLength={MAX_PASSWORD_LENGTH}
                disabled={busy}
                onChange={(event) => {
                  setConfirmPassword(event.target.value)
                  setError('')
                  setNotice('')
                }}
              />
            </div>

            {totpRequired ? (
              <div className="field">
                <label htmlFor="account-password-totp">Authenticator or recovery code</label>
                <input
                  id="account-password-totp"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={totpCode}
                  placeholder="6-digit code or recovery code"
                  disabled={busy}
                  onChange={(event) => {
                    setTotpCode(event.target.value)
                    setError('')
                    setNotice('')
                  }}
                />
              </div>
            ) : null}

            {error ? <Banner tone="danger">{error}</Banner> : null}
            {notice ? <Banner tone="ok">{notice}</Banner> : null}

            <div className="member-form-actions">
              <button
                type="submit"
                className="primary"
                disabled={
                  busy ||
                  !currentPassword ||
                  !newPassword ||
                  !confirmPassword ||
                  (totpRequired && !totpCode.trim())
                }
              >
                {busy ? 'Changing…' : 'Change password'}
              </button>
              <span className="muted small">
                All existing sessions are signed out; this browser receives a fresh session.
              </span>
            </div>
          </form>
        </SectionCard>

        <div id="account-totp" className="settings-anchor">
          <TotpSettings />
        </div>

        <div id="account-sso-link" className="settings-anchor">
          <SsoLinkSettings />
        </div>

        <SessionsSettings onSignedOut={onSignedOut} />

        <div id="account-api-tokens" className="settings-anchor">
          <ApiTokens />
        </div>
      </TabsContent>

      <TabsContent value="browser" forceMount className="settings-stack account-tab-panel">
        <BrowserExtensionSettings />

        <div id="account-instructions" className="settings-anchor">
          <InstructionsManager />
        </div>

        <MemoryManager />

        <div id="account-prompts" className="settings-anchor">
          <UserPromptsSettings />
        </div>
      </TabsContent>
    </Tabs>
  )

  if (embedded) {
    return (
      <div className="account-embedded" aria-label="Account">
        {body}
      </div>
    )
  }

  return (
    <section className="drawer settings-drawer account-drawer" aria-label="Account">
      <div className="drawer-header view-header">
        <strong>Account</strong>
        <span className="muted small">
          {session.user.name} · {session.user.email} · {session.role}
        </span>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="settings-body">{body}</div>
    </section>
  )
}

/**
 * The signed-in user's own saved prompts (prompt library, user scope —
 * see docs/prompt-library.md). Private to this user: no other member or
 * org admin can see them.
 */
function UserPromptsSettings() {
  const [prompts, setPrompts] = useState<SavedPrompt[]>([])
  const [loadError, setLoadError] = useState('')

  useEffect(() => {
    let cancelled = false
    listUserPrompts()
      .then((loaded) => {
        if (!cancelled) setPrompts(loaded)
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="settings-section">
      {loadError ? <Banner tone="danger">{loadError}</Banner> : null}
      <SavedPromptManager
        title="My prompts"
        prompts={prompts}
        onCreate={async (input) => {
          const created = await createUserPrompt({
            name: input.name,
            body: input.body,
            ...(input.description ? { description: input.description } : {}),
          })
          setPrompts((current) => [...current, created].sort((a, b) => a.name.localeCompare(b.name)))
        }}
        onUpdate={async (id, input) => {
          const updated = await updateUserPrompt(id, input)
          setPrompts((current) => current.map((prompt) => (prompt.id === id ? updated : prompt)))
        }}
        onDelete={async (id) => {
          await deleteUserPrompt(id)
          setPrompts((current) => current.filter((prompt) => prompt.id !== id))
        }}
      />
    </div>
  )
}

/**
 * Per-user notification preferences + this browser's Web Push opt-in.
 * The three event toggles gate in-app notification creation (defaults: all
 * on); `pushEnabled` is the master switch for push delivery, and the
 * subscribe button stores this browser's push subscription with the hub.
 */
function NotificationSettings() {
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(null)
  const [browserState, setBrowserState] = useState<PushBrowserState | null>(null)
  const [pushAvailable, setPushAvailable] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    getNotificationPreferences()
      .then((loaded) => {
        if (!cancelled) setPreferences(loaded)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    getPushBrowserState()
      .then((state) => {
        if (!cancelled) setBrowserState(state)
      })
      .catch(() => {
        if (!cancelled) setBrowserState('unsupported')
      })
    getPushPublicKey()
      .then((key) => {
        if (!cancelled) setPushAvailable(key.enabled)
      })
      .catch(() => {
        if (!cancelled) setPushAvailable(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function toggle(field: keyof NotificationPreferences, value: boolean) {
    setError('')
    setNotice('')
    try {
      setPreferences(await updateNotificationPreferences({ [field]: value }))
    } catch (err: unknown) {
      setError(errorMessage(err))
    }
  }

  async function handleSubscribe() {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await subscribeToPush()
      if (result.status === 'subscribed') {
        setBrowserState('subscribed')
        // Subscribing is the opt-in: make sure the master switch is on too.
        if (preferences && !preferences.pushEnabled) {
          setPreferences(await updateNotificationPreferences({ pushEnabled: true }))
        }
        setNotice('This browser will now receive push notifications from the hub.')
      } else if (result.status === 'denied') {
        setError('The browser refused the notification permission. Allow notifications for this site in the browser settings, then try again.')
      } else if (result.status === 'disabled') {
        setError('This hub has Web Push disabled (no VAPID keypair is configured). In-app notifications still work.')
      } else if (result.status === 'unsupported') {
        setError('This browser does not support Web Push.')
      } else {
        setError(result.message)
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleUnsubscribe() {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await unsubscribeFromPush()
      setBrowserState('unsubscribed')
      setNotice('This browser will no longer receive push notifications.')
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SectionCard
      id="account-notifications"
      title="Notifications"
      description="Run alerts and browser push preferences."
      actions={
        <Hint text="Changes apply to new events across workspaces. Approval-needed notifications carry Approve/Deny actions, and turning an event off stops both in-app alerts and Web Push." />
      }
    >
      {preferences === null ? (
        <p className="muted small settings-zero-margin">Loading notification preferences…</p>
      ) : (
        <div className="notification-toggles">
          <Switch
            checked={preferences.runFinished}
            onCheckedChange={(checked) => void toggle('runFinished', checked)}
            label="Run finished"
          />
          <Switch
            checked={preferences.runFailed}
            onCheckedChange={(checked) => void toggle('runFailed', checked)}
            label="Run failed"
          />
          <Switch
            checked={preferences.approvalNeeded}
            onCheckedChange={(checked) => void toggle('approvalNeeded', checked)}
            label="Approval needed"
          />
          <Switch
            checked={preferences.pushEnabled}
            onCheckedChange={(checked) => void toggle('pushEnabled', checked)}
            label="Web Push delivery (master switch)"
          />
        </div>
      )}

      <div className="settings-subbox">
        <div className="settings-inline-row">
          <strong className="small">This browser</strong>
          <Hint text="Push subscriptions are per browser: subscribe each browser or installed PWA you want notified. The hub stores the subscription against your account and drops it automatically when the push service reports it gone." />
        </div>
        <p className="muted small settings-zero-margin">
          {browserState === null
            ? 'Checking this browser…'
            : browserState === 'unsupported'
              ? 'This browser does not support Web Push, so it can only show in-app notifications.'
              : pushAvailable === false
                ? 'This hub has Web Push disabled (no VAPID keypair configured), so no browser can subscribe. In-app notifications still work.'
                : browserState === 'subscribed'
                  ? 'This browser is subscribed to push notifications.'
                  : 'This browser is not subscribed to push notifications.'}
        </p>
        {browserState === 'unsubscribed' && pushAvailable ? (
          <ButtonGroup>
            <button type="button" className="primary" disabled={busy} onClick={() => void handleSubscribe()}>
              {busy ? 'Subscribing…' : 'Subscribe this browser'}
            </button>
          </ButtonGroup>
        ) : null}
        {browserState === 'subscribed' ? (
          <ButtonGroup>
            <button type="button" className="ghost" disabled={busy} onClick={() => void handleUnsubscribe()}>
              {busy ? 'Unsubscribing…' : 'Unsubscribe this browser'}
            </button>
          </ButtonGroup>
        ) : null}
      </div>

      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}
    </SectionCard>
  )
}

/**
 * Signed-in sessions: every live session for this account, with per-session
 * revoke and revoke-all-others. A revoked token stops working immediately —
 * the session store is server-side.
 */
function SessionsSettings({ onSignedOut }: { onSignedOut: () => void }) {
  const [sessions, setSessions] = useState<UserSession[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    listAccountSessions()
      .then((result) => {
        if (!cancelled) setSessions(result.sessions)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function handleRevoke(target: UserSession) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await revokeAccountSession(target.id)
      if (result.current) {
        // The server cleared this browser's cookie; drop to signed-out.
        onSignedOut()
        return
      }
      setSessions((current) => (current ?? []).filter((s) => s.id !== target.id))
      setNotice('Session revoked — that sign-in no longer works.')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleRevokeOthers() {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await revokeOtherAccountSessions()
      setSessions((current) => (current ?? []).filter((s) => s.current))
      setNotice(
        result.revoked === 1
          ? '1 other session revoked.'
          : `${result.revoked} other sessions revoked.`,
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const others = (sessions ?? []).filter((s) => !s.current).length

  return (
    <SectionCard
      id="account-sessions"
      title="Sessions"
      description="Active sign-ins across browsers and devices."
      actions={
        <Hint text="Every browser or device currently signed in as you. Revoking a session signs that sign-in out immediately; sessions also expire on their own after 30 days." />
      }
    >
      {sessions === null ? (
        <p className="muted small settings-zero-margin">Loading sessions…</p>
      ) : sessions.length === 0 ? (
        <EmptyState title="No active sessions" description="Sign-in sessions will appear here." />
      ) : (
        <ul className="list">
          {sessions.map((s) => (
            <li key={s.id} className="session-row">
              <div className="settings-inline-row">
                <span className="small">
                  Signed in {new Date(s.createdAt).toLocaleString()} · expires{' '}
                  {new Date(s.expiresAt).toLocaleString()}
                </span>
                {s.current ? <Tag tone="ok">This browser</Tag> : null}
              </div>
              <button
                type="button"
                className="danger small"
                disabled={busy}
                title={
                  s.current
                    ? 'Revoke this session — signs this browser out'
                    : 'Revoke this session — that sign-in stops working immediately'
                }
                onClick={() => void handleRevoke(s)}
              >
                {s.current ? 'Revoke (signs you out)' : 'Revoke'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {others > 0 ? (
        <ButtonGroup>
          <button
            type="button"
            className="ghost danger"
            disabled={busy}
            onClick={() => void handleRevokeOthers()}
          >
            Revoke all other sessions ({others})
          </button>
        </ButtonGroup>
      ) : null}
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}
    </SectionCard>
  )
}

/**
 * Browser Extension ("My Browser") pairing & live status card.
 *
 * Lets the signed-in user mint a one-time `ovk_ext_...` bearer token for the
 * MoreHelm browser extension, see live online status and explicitly approved
 * tabs, and revoke tokens immediately.
 */
function BrowserExtensionSettings() {
  const [status, setStatus] = useState<BrowserBridgeStatus | null>(null)
  const [tokens, setTokens] = useState<BrowserExtensionToken[] | null>(null)
  const [label, setLabel] = useState('My Chrome')
  const [mintedBearer, setMintedBearer] = useState('')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function refresh() {
    setError('')
    try {
      const [nextStatus, nextTokens] = await Promise.all([
        getBrowserBridgeStatus(),
        listBrowserBridgeTokens(),
      ])
      setStatus(nextStatus)
      setTokens(nextTokens)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  async function handleMint(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    setCopied(false)
    try {
      const minted = await createBrowserBridgeToken(label)
      setMintedBearer(minted.bearerToken)
      setNotice(
        'Pairing token generated. Paste it into the MoreHelm Chrome extension now — it will not be shown again.',
      )
      await refresh()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleRevoke(id: string) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await revokeBrowserBridgeToken(id)
      setNotice('Extension token revoked immediately.')
      await refresh()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleCopyToken() {
    if (!mintedBearer) return
    try {
      await navigator.clipboard.writeText(mintedBearer)
      setCopied(true)
    } catch {
      setError('Could not copy automatically — select and copy the token manually.')
    }
  }

  const activeTokens = (tokens ?? []).filter((t) => !t.revokedAt)
  const hubOrigin = typeof window !== 'undefined' ? window.location.origin : ''

  return (
    <SectionCard
      id="account-browser-extension"
      title="Browser extension (My Browser)"
      description="Pair Chrome so agents can act on tabs you approve."
      actions={
        <div className="settings-inline-row">
          <StatusDot
            state={status?.online ? 'ready' : 'idle'}
            label={status?.online ? 'Online' : status?.paired ? 'Paired · Offline' : 'Not paired'}
          />
          <Hint text="Install the MoreHelm browser extension in Chrome, then paste a one-time pairing token below. Agents can only inspect or act on tabs you explicitly approve." />
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void refresh()}>
            Refresh
          </Button>
        </div>
      }
    >
      <div className="settings-stack-sm">
        {status?.online ? (
          <div className="settings-subbox">
            <div className="settings-inline-row-between">
              <strong className="small">Approved tabs ({status.approvedTabs.length})</strong>
              {status.lastSeenAt ? (
                <span className="muted small">
                  Last seen {new Date(status.lastSeenAt).toLocaleTimeString()}
                </span>
              ) : null}
            </div>
            {status.approvedTabs.length === 0 ? (
              <p className="muted small settings-zero-margin">
                Extension connected, with no tabs approved yet. Open the extension popup on a tab
                and click &ldquo;Allow MoreHelm on this tab&rdquo;.
              </p>
            ) : (
              <ul className="list settings-list-flush">
                {status.approvedTabs.map((tab) => (
                  <li key={tab.tabId} className="settings-item-row">
                    <div className="settings-item-main">
                      <span className="small">{tab.title}</span>
                      <span className="muted small">{tab.origin}</span>
                    </div>
                    {tab.active ? <Tag tone="accent">Active tab</Tag> : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}

        <form
          className="settings-inline-row-end"
          onSubmit={handleMint}
          aria-label="Generate Chrome extension pairing token"
        >
          <div className="field settings-grow">
            <label htmlFor="browser-bridge-token-label">Browser label</label>
            <Input
              id="browser-bridge-token-label"
              type="text"
              value={label}
              maxLength={80}
              disabled={busy}
              placeholder="My Chrome"
              onChange={(event) => setLabel(event.target.value)}
            />
          </div>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? 'Generating…' : 'Generate pairing token'}
          </Button>
        </form>

        {mintedBearer ? (
          <Banner
            tone="ok"
            action={
              <ButtonGroup>
                <Button variant="primary" size="sm" onClick={() => void handleCopyToken()}>
                  {copied ? 'Copied' : 'Copy token'}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setMintedBearer('')}>
                  Dismiss
                </Button>
              </ButtonGroup>
            }
          >
            <div className="settings-stack-sm">
              <span>
                One-time pairing token (Hub URL: <code>{hubOrigin}</code>):
              </span>
              <code className="settings-code-block">{mintedBearer}</code>
            </div>
          </Banner>
        ) : null}

        {tokens === null ? (
          <p className="muted small settings-zero-margin">Loading extension tokens…</p>
        ) : activeTokens.length === 0 ? (
          <p className="muted small settings-zero-margin">
            No paired browsers yet. Generate a token above, then paste it into the MoreHelm Chrome
            extension popup.
          </p>
        ) : (
          <ul className="list settings-list-flush">
            {activeTokens.map((tok) => (
              <li key={tok.id} className="settings-item-row">
                <div className="settings-item-main">
                  <div className="settings-item-title-row">
                    <strong className="small">{tok.label}</strong>
                    <Tag tone="neutral">{tok.tokenPrefix}…</Tag>
                  </div>
                  <span className="muted small">
                    Created {new Date(tok.createdAt).toLocaleDateString()}
                    {tok.lastSeenAt
                      ? ` · last seen ${new Date(tok.lastSeenAt).toLocaleString()}`
                      : ' · never connected'}
                  </span>
                </div>
                <ButtonGroup>
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={busy}
                    onClick={() => void handleRevoke(tok.id)}
                  >
                    Revoke
                  </Button>
                </ButtonGroup>
              </li>
            ))}
          </ul>
        )}

        {error ? <Banner tone="danger">{error}</Banner> : null}
        {notice ? <Banner tone="ok">{notice}</Banner> : null}
      </div>
    </SectionCard>
  )
}
