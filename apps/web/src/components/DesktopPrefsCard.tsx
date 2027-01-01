import { useEffect, useId, useState } from 'react'
import type { FormEvent } from 'react'
import { errorMessage } from '../api.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Field,
  FieldGrid,
  Input,
  SectionCard,
  Switch,
  Tag,
} from '../ui/index.js'

export interface DesktopShortcutsState {
  quickEntry: string
  screenshot: string
  defaultQuickEntry?: string
  defaultScreenshot?: string
}

export interface DesktopUpdateCheckResult {
  available: boolean
  version?: string
  notes?: string
  message?: string
}

export interface DesktopPrefsCardProps {
  /** Whether MoreHelm Desktop is currently configured to launch at login. */
  autostartEnabled: boolean
  /** True while desktop preferences are initially loading from the native shell. */
  loading?: boolean
  /** Persist a Launch at Login switch change. */
  onToggleAutostart: (enabled: boolean) => Promise<void> | void
  /** Current global keyboard shortcuts (plus optional platform defaults). */
  shortcuts: DesktopShortcutsState
  /** Save updated global keyboard shortcuts. */
  onSaveShortcuts: (next: {
    quickEntry: string
    screenshot: string
  }) => Promise<DesktopShortcutsState | void> | DesktopShortcutsState | void
  /** Reset global keyboard shortcuts back to platform defaults. */
  onResetShortcuts: () => Promise<DesktopShortcutsState | void> | DesktopShortcutsState | void
  /** Trigger a manual check for signed desktop updates. */
  onCheckUpdates: () =>
    | Promise<DesktopUpdateCheckResult | string | void>
    | DesktopUpdateCheckResult
    | string
    | void
  /** Optional callback to install a downloaded/available update and restart. */
  onInstallUpdate?: () => Promise<void> | void
  /** Optional update info detected in the background (e.g. from startup update check). */
  availableUpdate?: { version: string; notes?: string } | null
  /** Current hub origin connected by the desktop shell. */
  hubUrl?: string
  /** Navigate the desktop shell back to its hub setup screen to change the hub URL. */
  onSwitchHub?: () => Promise<void> | void
}

/**
 * MoreHelm Desktop preferences card rendered inside Settings when running
 * inside the Tauri desktop shell (`isMoreHelmDesktop()`).
 *
 * Pure callback-driven component so Settings/Account can bind directly to
 * `desktop-bridge.ts` without tight coupling.
 */
export function DesktopPrefsCard({
  autostartEnabled,
  loading = false,
  onToggleAutostart,
  shortcuts,
  onSaveShortcuts,
  onResetShortcuts,
  onCheckUpdates,
  onInstallUpdate,
  availableUpdate = null,
  hubUrl = '',
  onSwitchHub,
}: DesktopPrefsCardProps) {
  const quickEntryId = useId()
  const screenshotId = useId()

  const [autostartBusy, setAutostartBusy] = useState(false)
  const [autostartError, setAutostartError] = useState('')

  const [quickEntryDraft, setQuickEntryDraft] = useState(shortcuts.quickEntry)
  const [screenshotDraft, setScreenshotDraft] = useState(shortcuts.screenshot)
  const [shortcutsBusy, setShortcutsBusy] = useState(false)
  const [quickEntryError, setQuickEntryError] = useState('')
  const [screenshotError, setScreenshotError] = useState('')
  const [shortcutsError, setShortcutsError] = useState('')
  const [shortcutsNotice, setShortcutsNotice] = useState('')

  const [updateBusy, setUpdateBusy] = useState(false)
  const [installBusy, setInstallBusy] = useState(false)
  const [checkedUpdate, setCheckedUpdate] = useState<
    { version: string; notes?: string } | null | undefined
  >(undefined)
  const [updateNotice, setUpdateNotice] = useState('')
  const [updateError, setUpdateError] = useState('')
  const [switchHubBusy, setSwitchHubBusy] = useState(false)
  const [switchHubError, setSwitchHubError] = useState('')

  useEffect(() => {
    setQuickEntryDraft(shortcuts.quickEntry)
    setScreenshotDraft(shortcuts.screenshot)
  }, [shortcuts.quickEntry, shortcuts.screenshot])

  const trimmedQuickEntry = quickEntryDraft.trim()
  const trimmedScreenshot = screenshotDraft.trim()
  const shortcutsDirty =
    trimmedQuickEntry !== shortcuts.quickEntry.trim() ||
    trimmedScreenshot !== shortcuts.screenshot.trim()

  const hasKnownDefaults = Boolean(shortcuts.defaultQuickEntry || shortcuts.defaultScreenshot)
  const alreadyAtDefaults =
    hasKnownDefaults &&
    (!shortcuts.defaultQuickEntry || trimmedQuickEntry === shortcuts.defaultQuickEntry) &&
    (!shortcuts.defaultScreenshot || trimmedScreenshot === shortcuts.defaultScreenshot)

  const pendingUpdate = checkedUpdate !== undefined ? checkedUpdate : availableUpdate

  async function handleAutostartChange(nextEnabled: boolean) {
    if (autostartBusy || loading) return
    setAutostartBusy(true)
    setAutostartError('')
    try {
      await Promise.resolve(onToggleAutostart(nextEnabled))
    } catch (err: unknown) {
      setAutostartError(errorMessage(err))
    } finally {
      setAutostartBusy(false)
    }
  }

  async function handleSaveShortcuts(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (shortcutsBusy || loading) return

    setQuickEntryError('')
    setScreenshotError('')
    setShortcutsError('')
    setShortcutsNotice('')

    let hasValidationError = false
    if (!trimmedQuickEntry) {
      setQuickEntryError('Enter a shortcut (for example, CommandOrControl+Shift+Space).')
      hasValidationError = true
    }
    if (!trimmedScreenshot) {
      setScreenshotError('Enter a shortcut (for example, CommandOrControl+Shift+S).')
      hasValidationError = true
    }
    if (
      !hasValidationError &&
      trimmedQuickEntry.toLowerCase() === trimmedScreenshot.toLowerCase()
    ) {
      setScreenshotError('Quick Entry and Screenshot shortcuts must be different.')
      hasValidationError = true
    }
    if (hasValidationError) return

    setShortcutsBusy(true)
    try {
      const updated = await Promise.resolve(
        onSaveShortcuts({
          quickEntry: trimmedQuickEntry,
          screenshot: trimmedScreenshot,
        }),
      )
      if (updated) {
        setQuickEntryDraft(updated.quickEntry)
        setScreenshotDraft(updated.screenshot)
      }
      setShortcutsNotice('Global shortcuts saved and registered.')
    } catch (err: unknown) {
      setShortcutsError(errorMessage(err))
    } finally {
      setShortcutsBusy(false)
    }
  }

  async function handleResetShortcuts() {
    if (shortcutsBusy || loading) return
    setQuickEntryError('')
    setScreenshotError('')
    setShortcutsError('')
    setShortcutsNotice('')
    setShortcutsBusy(true)
    try {
      const reset = await Promise.resolve(onResetShortcuts())
      if (reset) {
        setQuickEntryDraft(reset.quickEntry)
        setScreenshotDraft(reset.screenshot)
      }
      setShortcutsNotice('Shortcuts reset to platform defaults.')
    } catch (err: unknown) {
      setShortcutsError(errorMessage(err))
    } finally {
      setShortcutsBusy(false)
    }
  }

  async function handleCheckUpdates() {
    if (updateBusy || installBusy || loading) return
    setUpdateBusy(true)
    setUpdateError('')
    setUpdateNotice('')
    try {
      const result = await Promise.resolve(onCheckUpdates())
      if (typeof result === 'string') {
        setUpdateNotice(result)
      } else if (result && typeof result === 'object') {
        if (result.available && result.version) {
          setCheckedUpdate({ version: result.version, notes: result.notes })
          setUpdateNotice('')
        } else {
          setCheckedUpdate(null)
          setUpdateNotice(result.message ?? 'MoreHelm Desktop is up to date.')
        }
      } else {
        setUpdateNotice('Update check completed.')
      }
    } catch (err: unknown) {
      setUpdateError(errorMessage(err))
    } finally {
      setUpdateBusy(false)
    }
  }

  async function handleInstallUpdate() {
    if (!onInstallUpdate || installBusy || updateBusy) return
    setInstallBusy(true)
    setUpdateError('')
    try {
      await Promise.resolve(onInstallUpdate())
    } catch (err: unknown) {
      setUpdateError(errorMessage(err))
    } finally {
      setInstallBusy(false)
    }
  }

  async function handleSwitchHub() {
    if (!onSwitchHub || switchHubBusy) return
    setSwitchHubBusy(true)
    setSwitchHubError('')
    try {
      await Promise.resolve(onSwitchHub())
    } catch (err: unknown) {
      setSwitchHubError(errorMessage(err))
    } finally {
      setSwitchHubBusy(false)
    }
  }

  return (
    <SectionCard
      title="Desktop preferences"
      description="Control MoreHelm Desktop launch behavior, global keyboard shortcuts, and signed updates."
      actions={<Tag tone="accent">Desktop</Tag>}
    >
      <div className="settings-stack">
        <div className="settings-stack-sm">
          <Switch
            checked={autostartEnabled}
            onCheckedChange={(checked) => void handleAutostartChange(checked)}
            disabled={loading || autostartBusy}
            label="Launch at login"
            description="Start MoreHelm Desktop automatically in the menu bar or system tray when you sign in."
          />
          {autostartError ? <Banner tone="danger">{autostartError}</Banner> : null}
        </div>

        {onSwitchHub ? (
          <div className="settings-subbox">
            <div className="settings-inline-row-between">
              <div className="settings-stack-sm">
                <h4 className="desktop-prefs-section-title">Hub connection</h4>
                <p className="muted small settings-zero-margin">
                  {hubUrl ? (
                    <>
                      Connected to <code>{hubUrl}</code>. Switch hubs to move between local,
                      Tailscale, or Cloudflare Tunnel addresses.
                    </>
                  ) : (
                    'Switch to a different MoreHelm hub address (local, Tailscale, or Cloudflare Tunnel).'
                  )}
                </p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={loading || switchHubBusy}
                onClick={() => void handleSwitchHub()}
              >
                {switchHubBusy ? 'Opening…' : 'Switch Hub…'}
              </Button>
            </div>
            {switchHubError ? <Banner tone="danger">{switchHubError}</Banner> : null}
          </div>
        ) : null}

        <form
          className="settings-subbox desktop-prefs-form"
          aria-label="Global desktop shortcuts"
          onSubmit={(event) => void handleSaveShortcuts(event)}
        >
          <div className="settings-stack-sm">
            <h4 className="desktop-prefs-section-title">Global shortcuts</h4>
            <p className="muted small settings-zero-margin">
              Use Tauri accelerator syntax such as <code>CommandOrControl+Shift+Space</code> or{' '}
              <code>Alt+Shift+S</code>. Shortcuts apply system-wide.
            </p>
          </div>

          <FieldGrid minColWidth={220}>
            <Field
              label="Quick Entry shortcut"
              htmlFor={quickEntryId}
              hint={
                shortcuts.defaultQuickEntry
                  ? `Default: ${shortcuts.defaultQuickEntry}`
                  : 'Opens the floating Quick Entry prompt window.'
              }
              error={quickEntryError || undefined}
            >
              <Input
                id={quickEntryId}
                type="text"
                className="desktop-prefs-shortcut-input"
                spellCheck={false}
                autoComplete="off"
                placeholder={shortcuts.defaultQuickEntry ?? 'CommandOrControl+Shift+Space'}
                value={quickEntryDraft}
                disabled={loading || shortcutsBusy}
                onChange={(event) => {
                  setQuickEntryDraft(event.target.value)
                  setQuickEntryError('')
                  setShortcutsError('')
                  setShortcutsNotice('')
                }}
              />
            </Field>

            <Field
              label="Screenshot to Chat shortcut"
              htmlFor={screenshotId}
              hint={
                shortcuts.defaultScreenshot
                  ? `Default: ${shortcuts.defaultScreenshot}`
                  : 'Captures a screen region directly into a chat.'
              }
              error={screenshotError || undefined}
            >
              <Input
                id={screenshotId}
                type="text"
                className="desktop-prefs-shortcut-input"
                spellCheck={false}
                autoComplete="off"
                placeholder={shortcuts.defaultScreenshot ?? 'CommandOrControl+Shift+S'}
                value={screenshotDraft}
                disabled={loading || shortcutsBusy}
                onChange={(event) => {
                  setScreenshotDraft(event.target.value)
                  setScreenshotError('')
                  setShortcutsError('')
                  setShortcutsNotice('')
                }}
              />
            </Field>
          </FieldGrid>

          {shortcutsError ? <Banner tone="danger">{shortcutsError}</Banner> : null}
          {shortcutsNotice ? <Banner tone="ok">{shortcutsNotice}</Banner> : null}

          <ButtonGroup>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={loading || shortcutsBusy || !shortcutsDirty}
            >
              {shortcutsBusy ? 'Saving…' : 'Save shortcuts'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading || shortcutsBusy || alreadyAtDefaults}
              onClick={() => void handleResetShortcuts()}
            >
              Reset to defaults
            </Button>
          </ButtonGroup>
        </form>

        <div className="settings-subbox">
          <div className="settings-inline-row-between">
            <div className="settings-stack-sm">
              <h4 className="desktop-prefs-section-title">Updates</h4>
              <p className="muted small settings-zero-margin">
                MoreHelm Desktop checks for signed updates automatically in the background.
              </p>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading || updateBusy || installBusy}
              onClick={() => void handleCheckUpdates()}
            >
              {updateBusy ? 'Checking…' : 'Check for updates now'}
            </Button>
          </div>

          {pendingUpdate ? (
            <Banner
              tone="accent"
              action={
                onInstallUpdate ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={installBusy}
                    onClick={() => void handleInstallUpdate()}
                  >
                    {installBusy ? 'Installing…' : 'Restart to update'}
                  </Button>
                ) : undefined
              }
            >
              <strong>Update available: v{pendingUpdate.version}.</strong>
              {pendingUpdate.notes ? ` ${pendingUpdate.notes}` : ' Ready to install when convenient.'}
            </Banner>
          ) : null}

          {updateNotice ? <Banner tone="ok">{updateNotice}</Banner> : null}
          {updateError ? <Banner tone="danger">{updateError}</Banner> : null}
        </div>
      </div>
    </SectionCard>
  )
}
