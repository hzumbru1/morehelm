import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  MAKE_SKILL_PROMPT,
  parseModel3dManifest,
  type Conversation,
  type ConversationApprovalMode,
  type Device,
  type DeviceAgentHealth,
  type HarnessId,
  type LegalAcceptanceStatus,
  type OrgGovernancePolicy,
  type Project,
  type RichArtifact,
  type RichArtifactKind,
  type SessionUser,
} from '@morehelm/shared'
import {
  WORKSPACE_OPEN_ERROR_PARAM,
  archiveConversation,
  closeEphemeralConversation,
  createConversation,
  createWorktree,
  createDevice,
  createEphemeralConversation,
  deleteConversation,
  errorMessage,
  getDeviceHealth,
  getLegalAcceptance,
  getOrgGovernance,
  getSession,
  isRunnableDevice,
  listConversations,
  listDevices,
  listProjects,
  logout,
  pinConversation,
  restoreConversation,
  updateConversation,
} from './api.js'
import { clearDrafts } from './drafts.js'
import type { CreateDeviceInput } from './api.js'
import { useConnectionRecovery, type HubConnectionStatus } from './connection-recovery.js'
import { OPEN_SETTINGS_TAB_EVENT, type SettingsNavigationTarget } from './error-recovery.js'
import { useAppOpenDeviceTerminal } from './use-open-device-terminal.js'
import { getFreshDeviceHealth } from './remote-access-api.js'
import {
  installDesktopUpdate,
  isMoreHelmDesktop,
  onDesktopDeepLink,
  onDesktopFolderDrop,
  onDesktopMcpbOpen,
  onDesktopUpdateAvailable,
  openPopoutWindow,
  takePendingDesktopEvents,
  type DesktopMcpbOpenDetail,
  type DesktopUpdateAvailableDetail,
} from './desktop-bridge.js'
import {
  appShortcut,
  isPopoutSearch,
  isValidPopoutConversationId,
  popoutConversationUrl,
  withConversationParam,
  withoutPopoutParam,
} from './chat-behavior.js'
import { countReadyDevices, dotToStatusDotState, sidebarComputerSummary } from './device-state.js'
import { LAST_DEVICE_STORAGE_KEY } from './quick-entry.js'
import { BrandMark } from './components/BrandMark'
import { onSessionUnauthorized } from './session-events.js'
import { Login } from './components/Login.js'
import { DesktopSigninConfirm } from './components/DesktopSignin.js'
import { Devices } from './components/Devices.js'
import { ProjectWorkspace } from './components/Projects.js'
import { ConversationList } from './components/ConversationList.js'
import { Chat } from './components/Chat.js'
import { queueWorktreeSetup } from './components/ProjectCommands.js'
import type { InitialChatDraft } from './components/Chat.js'
import { NewChatCanvas } from './components/NewChatCanvas.js'
import type { StartChatPayload } from './components/NewChatCanvas.js'
import { DesktopPanel } from './components/Desktop.js'
import { UsagePanel } from './components/Usage.js'
import { MissionControl } from './components/MissionControl.js'
import { ScheduledTasks } from './components/ScheduledTasks.js'
import { ResearchPanel } from './components/ResearchPanel.js'
import { ArtifactLibrary } from './components/ArtifactLibrary.js'
import { NotificationsBell } from './components/NotificationsBell.js'
import { CommandPalette } from './components/CommandPalette.js'
import { SearchPanel } from './components/Search.js'
import { WorkspacePanel } from './components/Workspace.js'
import { SettingsPanel } from './components/Settings.js'
import type { SettingsTab, WorkspaceTab } from './components/Settings.js'
import { HelpPanel } from './components/Help.js'
import { LegalModal } from './components/LegalModal.js'
import { KeyboardShortcutsModal } from './components/KeyboardShortcutsModal.js'
import {
  FirstRunWizard,
  isFirstRunWizardDismissed,
  markFirstRunWizardDismissed,
} from './components/FirstRunWizard.js'
import { applyTheme, initTheme, subscribeThemeChange } from './theme/themeEngine.js'
import { useAccountAppearanceSync } from './theme/appearanceSync.js'
import type { SurfaceMode } from './theme/themeEngine.js'
import {
  AppearanceControls,
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  EmptyState,
  Icon,
  Popover,
  ResizeHandle,
  StatusDot,
  Tooltip,
  TooltipProvider,
  useResizablePane,
} from './ui/index.js'

type SessionState =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | { status: 'authenticated'; session: SessionUser }

type PaneTab =
  | 'devices'
  | 'project'
  | 'usage'
  | 'desktop'
  | 'workspaces'
  | 'activity'
  | 'scheduled'
  | 'research'
  | 'library'
  | 'search'
  | 'settings'
  | 'help'

/** Compact 18x18 stroke icon for unified sidebar navigation items. */
function NavIcon({ paths }: { paths: string[] }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="17"
      height="17"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

const ICON = {
  plus: ['M12 5v14', 'M5 12h14'],
  devices: ['M3 5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z', 'M9 20h6', 'M12 16v4'],
  library: ['M12 3l9 5-9 5-9-5z', 'M3 13l9 5 9-5', 'M3 18l9 5 9-5'],
  scheduled: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7v5l3 2'],
  research: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'],
  activity: ['M3 12h4l3 8 4-16 3 8h4'],
  workspaces: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
  usage: ['M4 19V9', 'M10 19V5', 'M16 19v-7', 'M22 19v-4'],
  search: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z', 'M20.5 20.5L16.7 16.7'],
  sidebar: ['M3 4h18v16H3z', 'M9 4v16'],
  help: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M9.5 9.3A2.6 2.6 0 1 1 12 12.4v1.1', 'M12 17h.01'],
  appearance: [
    'M12 3a9 9 0 1 0 0 18c1.1 0 2-.9 2-2 0-.5-.2-1-.5-1.3-.3-.4-.5-.8-.5-1.3 0-1.1.9-2 2-2h2.4A3.6 3.6 0 0 0 21 12.8 9 9 0 0 0 12 3z',
    'M7.5 11.5h.01',
    'M10.5 7.5h.01',
    'M14.5 7.5h.01',
    'M16.5 11.5h.01',
  ],
  logout: ['M14 4H7a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h7', 'M10 12h11', 'M17 8l4 4-4 4'],
}

/** Settings sliders icon. */
function SettingsIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="17"
      height="17"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4 7h16M4 12h16M4 17h16" />
      <circle cx="9" cy="7" r="2.2" fill="var(--layer-01)" />
      <circle cx="15" cy="12" r="2.2" fill="var(--layer-01)" />
      <circle cx="7" cy="17" r="2.2" fill="var(--layer-01)" />
    </svg>
  )
}

export function App() {
  const [authState, setAuthState] = useState<SessionState>({ status: 'loading' })
  const [sessionEndedNotice, setSessionEndedNotice] = useState('')
  const [devices, setDevices] = useState<Device[]>([])
  const [deviceHealth, setDeviceHealth] = useState<Record<string, DeviceAgentHealth>>({})
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [ephemeralConversation, setEphemeralConversation] = useState<Conversation | null>(null)
  /** Whether the conversation list shows archived conversations instead of active ones. */
  const [archivedView, setArchivedView] = useState(false)
  const [projects, setProjects] = useState<Project[]>([])
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [newChatProjectId, setNewChatProjectId] = useState<string | null>(null)
  // The number makes the same text fill the box again after it was cleared.
  const [newChatPrompt, setNewChatPrompt] = useState({ text: '', n: 0 })
  const [pendingWorkspaceTab, setPendingWorkspaceTab] = useState<{
    conversationId: string
    tab: 'artifacts'
  } | null>(null)
  const [pendingModelFocus, setPendingModelFocus] = useState<{
    conversationId: string
    artifactId: string
  } | null>(null)
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null)
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null)
  const [usageKey, setUsageKey] = useState(0)
  // A failed single-sign-on hand-off (`GET /api/workspaces/:id/open`) redirects
  // back to the app with `?open_error=<code>`; open the Linked apps panel so the
  // code is explained instead of silently dropped.
  const [openErrorCode, setOpenErrorCode] = useState<string | null>(() => readWorkspaceOpenError())
  // `?c=<conversationId>` deep link (Web Push click-through, desktop OS
  // notifications, reload): selected once the conversation list has loaded.
  // The address then keeps naming whichever conversation is open.
  const [pendingConversationId, setPendingConversationId] = useState<string | null>(() =>
    readConversationParam(),
  )
  const [popoutMode, setPopoutMode] = useState<boolean>(() =>
    isPopoutSearch(window.location.search),
  )
  const [pendingScreenshotId, setPendingScreenshotId] = useState<string | null>(() =>
    readScreenshotParam(),
  )
  const [pendingArtifactToken, setPendingArtifactToken] = useState<string | null>(() =>
    readArtifactParam(),
  )
  const [pendingArtifactId, setPendingArtifactId] = useState<string | null>(null)
  // Message a search deep link wants scrolled to (and flashed) in the chat;
  // cleared by the chat once it has scrolled there.
  const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null)
  const [pane, setPane] = useState<PaneTab | null>(() =>
    openErrorCode === null ? null : 'workspaces',
  )
  // Which Settings section to land on when the shell opens it: default to
  // Personal preferences ('account') while deep links and the Admin shortcut
  // can jump directly to admin/server tabs.
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('account')
  const [settingsEntrySource, setSettingsEntrySource] = useState<
    'settings' | 'account' | 'admin' | 'other'
  >('settings')
  const [settingsInitialWorkspaceTab, setSettingsInitialWorkspaceTab] =
    useState<WorkspaceTab>('quota')
  const [navOpen, setNavOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [workspaceToggleTick, setWorkspaceToggleTick] = useState(0)
  const [pendingFocusConversationId, setPendingFocusConversationId] = useState<string | null>(null)
  const useSubscriptionBusyRef = useRef(false)
  const [moreNavOpen, setMoreNavOpen] = useState(false)
  const [newChatEphemeral, setNewChatEphemeral] = useState(false)
  const [pendingDraft, setPendingDraft] = useState<
    ({ conversationId: string } & InitialChatDraft) | null
  >(null)
  const [loadingData, setLoadingData] = useState(false)
  const [devicesLoaded, setDevicesLoaded] = useState(false)
  const [orgGovernance, setOrgGovernance] = useState<OrgGovernancePolicy | null>(null)
  const [firstRunWizardOpen, setFirstRunWizardOpen] = useState(false)
  const [newChatInitialModel, setNewChatInitialModel] = useState<string | null>(null)
  const [newChatProvidersRefreshKey, setNewChatProvidersRefreshKey] = useState(0)
  const [dataError, setDataError] = useState('')
  const [legalAcceptance, setLegalAcceptance] = useState<LegalAcceptanceStatus | null>(null)
  const [legalCheckError, setLegalCheckError] = useState('')
  const [legalRetryNonce, setLegalRetryNonce] = useState(0)
  const [legalViewerOpen, setLegalViewerOpen] = useState(false)
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdateAvailableDetail | null>(null)
  const [desktopUpdateDismissedVersion, setDesktopUpdateDismissedVersion] = useState<string | null>(
    null,
  )
  const [desktopUpdateInstalling, setDesktopUpdateInstalling] = useState(false)
  const [desktopUpdateError, setDesktopUpdateError] = useState('')
  const [pendingDeepLink, setPendingDeepLink] = useState<string | null>(null)
  const [pendingMcpbFile, setPendingMcpbFile] = useState<File | null>(null)
  const [pendingDroppedFolder, setPendingDroppedFolder] = useState<string | null>(null)
  const desktopApp = isMoreHelmDesktop()
  // Global sleep/wake, tab-resume, and network-switch connection recovery engine.
  const connectionRecovery = useConnectionRecovery({
    enabled: true,
    onResumed: () => {
      if (session && termsAccepted) void refreshDevicesAndFreshHealth()
    },
  })
  // Dynamic HCT surface mode & accent theme engine (synced across tabs/windows).
  const [themeState, setThemeState] = useState<{ mode: SurfaceMode; accent: string }>(() =>
    initTheme(),
  )
  const sidebarPane = useResizablePane({
    storageKey: 'morehelm-pane-sidebar',
    defaultWidth: 256,
    minWidth: 220,
    maxWidth: 420,
    direction: 'left',
    maxViewportRatio: 0.4,
  })

  useEffect(() => subscribeThemeChange(setThemeState), [])
  useAccountAppearanceSync(authState.status === 'authenticated' ? authState.session : null)

  // Drop `?open_error=` from the address bar so a reload does not repeat the
  // banner, and forget the code once the Linked apps panel is closed.
  useEffect(() => {
    clearWorkspaceOpenErrorParam()
    clearConversationParam()
    clearScreenshotParam()
  }, [])

  useEffect(() => {
    if (pane !== 'workspaces') setOpenErrorCode(null)
  }, [pane])

  // Listen for same-origin desktop screenshot handoff events (NEW-23) so
  // global Cmd/Ctrl+Shift+S can attach screenshots without full page reload.
  useEffect(() => {
    const onDesktopScreenshot = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: unknown }>).detail
      if (detail && typeof detail.id === 'string' && detail.id.trim()) {
        setPendingScreenshotId(detail.id.trim())
      }
    }
    window.addEventListener('morehelm:screenshot', onDesktopScreenshot)
    return () => window.removeEventListener('morehelm:screenshot', onDesktopScreenshot)
  }, [])

  // Subscribe to MoreHelm Desktop native bridge events (signed updates,
  // allowlisted morehelm:// deep links, .mcpb file associations, and OS
  // folder drops) and flush any events buffered before React mounted.
  useEffect(() => {
    if (!desktopApp) return
    const unsubUpdate = onDesktopUpdateAvailable((detail) => {
      setDesktopUpdate(detail)
      setDesktopUpdateError('')
    })
    const unsubDeepLink = onDesktopDeepLink((detail) => {
      setPendingDeepLink(detail.url)
    })
    const unsubMcpb = onDesktopMcpbOpen((detail) => {
      const file = decodeMcpbDetailToFile(detail)
      if (file) setPendingMcpbFile(file)
    })
    const unsubFolderDrop = onDesktopFolderDrop((detail) => {
      setPendingDroppedFolder(detail.path)
    })
    void takePendingDesktopEvents().catch(() => {})
    return () => {
      unsubUpdate()
      unsubDeepLink()
      unsubMcpb()
      unsubFolderDrop()
    }
  }, [desktopApp])

  async function handleInstallDesktopUpdate() {
    if (desktopUpdateInstalling) return
    setDesktopUpdateInstalling(true)
    setDesktopUpdateError('')
    try {
      await installDesktopUpdate()
    } catch (err: unknown) {
      setDesktopUpdateError(errorMessage(err))
    } finally {
      setDesktopUpdateInstalling(false)
    }
  }

  const handlePendingScreenshotConsumed = useCallback(() => {
    setPendingScreenshotId(null)
  }, [])

  const handleSharedTokenConsumed = useCallback(() => {
    setPendingArtifactToken(null)
  }, [])

  const handleInitialArtifactIdConsumed = useCallback(() => {
    setPendingArtifactId(null)
  }, [])

  // Handle same-tab `/#artifact=<token>` hash navigation cleanly without full page reload.
  useEffect(() => {
    const onHashChange = () => {
      const token = readArtifactParam()
      if (token) setPendingArtifactToken(token)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  // Keep org governance state live when edited in Settings -> Workspace -> Governance.
  useEffect(() => {
    const onGovernanceChanged = (event: Event) => {
      const detail = (event as CustomEvent<OrgGovernancePolicy | undefined>).detail
      if (detail && typeof detail === 'object') {
        setOrgGovernance(detail)
      }
    }
    window.addEventListener('morehelm:governance-changed', onGovernanceChanged)
    return () => window.removeEventListener('morehelm:governance-changed', onGovernanceChanged)
  }, [])

  useEffect(() => {
    if (authState.status !== 'authenticated') {
      setLegalAcceptance(null)
      setLegalCheckError('')
      return
    }
    let cancelled = false
    setLegalCheckError('')
    void getLegalAcceptance()
      .then((status) => {
        if (!cancelled) {
          setLegalAcceptance(status)
          setLegalCheckError('')
        }
      })
      .catch((err: unknown) => {
        // Fail closed (#5): never silently skip the legal acceptance gate on error.
        if (!cancelled) {
          setLegalAcceptance(null)
          setLegalCheckError(errorMessage(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [authState, legalRetryNonce])

  // Open an org-internal artifact deep link (`#artifact=<token>`, or the
  // legacy `?artifact=` form) once signed
  // in; if anonymous, the token stays in state while the user signs in.
  useEffect(() => {
    if (authState.status !== 'authenticated' || !pendingArtifactToken) return
    clearArtifactParam()
    setPane('library')
  }, [authState.status, pendingArtifactToken])

  // Check the session on load; a 401 means "not signed in" rather than an error.
  useEffect(() => {
    let cancelled = false
    getSession()
      .then((session) => {
        if (!cancelled) setAuthState({ status: 'authenticated', session })
      })
      .catch(() => {
        // Any /me failure (401, network) means "not signed in" for the MVP.
        if (!cancelled) setAuthState({ status: 'anonymous' })
      })
    return () => {
      cancelled = true
    }
  }, [])

  // If an authenticated tab's session is revoked elsewhere (e.g. enabling 2FA
  // on another device or signing out all sessions), return cleanly to sign-in
  // instead of leaving open panels stuck showing bare "unauthorized" errors.
  useEffect(() => {
    if (authState.status !== 'authenticated') return
    return onSessionUnauthorized(() => {
      setPane(null)
      setSessionEndedNotice(
        'Your session ended (for example, after enabling 2FA or signing out on another device). Sign in again to continue.',
      )
      setAuthState({ status: 'anonymous' })
    })
  }, [authState.status])

  const session = authState.status === 'authenticated' ? authState.session : null
  // Audit is owner/admin-only; members never see the control or the panel.
  const canViewAudit = session !== null && (session.role === 'owner' || session.role === 'admin')
  const canManageDevices = canViewAudit
  // Workspace links are visible to every member; only owners/admins may add,
  // manage every entry (personal entries stay editable by their owner) or
  // provision a MoreHelm-managed OpenChamber.
  const canManageWorkspaces = canViewAudit
  const showWorkspacesNav = Boolean(
    session?.workspacesEnabled || openErrorCode !== null || pane === 'workspaces',
  )
  // Settings is open to every member: Apps & tools is for everyone, and the
  // panel hides the tabs this account can't use.

  // Load org data once signed in AND legal terms are accepted (#5).
  const termsAccepted = legalAcceptance?.accepted === true
  useEffect(() => {
    if (!session) {
      setDevices([])
      setDeviceHealth({})
      setDevicesLoaded(false)
      setOrgGovernance(null)
      setFirstRunWizardOpen(false)
      setConversations([])
      setProjects([])
      setSelectedDeviceId(null)
      setSelectedConversationId(null)
      // While the session check is still in flight, keep a pane opened by an
      // `?open_error=` redirect (it is shown once the user is known to be signed
      // in); clear panes once the visit is confirmed signed out.
      if (authState.status !== 'loading') setPane(null)
      return
    }
    if (!termsAccepted) {
      setLoadingData(false)
      return
    }
    let cancelled = false
    setLoadingData(true)
    setDataError('')
    Promise.all([
      listDevices(),
      listConversations(),
      listProjects(),
      getOrgGovernance().catch(() => null),
    ])
      .then(([loadedDevices, loadedConversations, loadedProjects, loadedGovernance]) => {
        if (cancelled) return
        setDevices(loadedDevices)
        setDevicesLoaded(true)
        setConversations(sortConversationsPinnedFirst(loadedConversations))
        setProjects(loadedProjects)
        setOrgGovernance(loadedGovernance)
        const defaultDevice =
          loadedDevices.find((device) => isRunnableDevice(device, session.user.id)) ??
          loadedDevices.find((device) => !device.disconnectedAt && device.accessLevel === 'read') ??
          null
        setSelectedDeviceId((current) => current ?? defaultDevice?.id ?? null)
      })
      .catch((err: unknown) => {
        if (!cancelled) setDataError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoadingData(false)
      })
    return () => {
      cancelled = true
    }
  }, [session?.user.id, authState.status, termsAccepted])

  // Open the first-run setup wizard automatically once per user when they have
  // 0 paired devices (dismissible and persisted in localStorage, reopenable
  // from Devices or New Chat). Suppress over shared artifact deep links / library.
  useEffect(() => {
    if (!session || !termsAccepted || !devicesLoaded) return
    if (popoutMode) return
    if (devices.length > 0) return
    if (pendingArtifactToken || pendingArtifactId || pane === 'library') return
    if (isFirstRunWizardDismissed(session.user.id)) return
    markFirstRunWizardDismissed(session.user.id)
    setFirstRunWizardOpen(true)
  }, [
    session?.user.id,
    termsAccepted,
    devicesLoaded,
    devices.length,
    pendingArtifactToken,
    pendingArtifactId,
    pane,
    popoutMode,
  ])

  // Probe agent health for configured remote devices so the sidebar Computers
  // strip shows plain-word states ("Ready", "Offline", "Setup needed", etc.).
  // The server caches each probe for a minute and answers 200 for unreachable devices.
  useEffect(() => {
    if (!session || !termsAccepted) return
    const remote = devices.filter(
      (device) =>
        device.kind === 'open-terminal' &&
        !device.disconnectedAt &&
        Boolean(device.config?.baseUrl) &&
        (Boolean(device.accessLevel) || !device.ownerUserId || device.ownerUserId === session.user.id),
    )
    if (remote.length === 0) return
    let cancelled = false
    void Promise.all(
      remote.map(async (device) => {
        try {
          const result = await getDeviceHealth(device.id)
          if (!cancelled) {
            setDeviceHealth((current) => ({ ...current, [device.id]: result }))
          }
        } catch {
          /* saved status stays */
        }
      }),
    )
    return () => {
      cancelled = true
    }
  }, [session?.user.id, termsAccepted, devices])

  const runnableDevices = devices.filter((device) => isRunnableDevice(device, session?.user.id))
  const deviceCounts = countReadyDevices(devices, deviceHealth)
  const userInitials = session
    ? session.user.name
        .split(/\s+/)
        .map((word) => word[0])
        .filter(Boolean)
        .slice(0, 2)
        .join('')
        .toUpperCase()
    : 'You'
  const selectedDevice = devices.find((device) => device.id === selectedDeviceId) ?? null
  const selectedConversation =
    ephemeralConversation ??
    conversations.find((conversation) => conversation.id === selectedConversationId) ??
    null

  const activeChatDevice = selectedConversation
    ? devices.find((device) => device.id === selectedConversation.deviceId) ?? null
    : selectedDevice
  const activeChatDeviceRunnable =
    activeChatDevice !== null && isRunnableDevice(activeChatDevice, session?.user.id)
  const activeChatDeviceReadable =
    activeChatDevice !== null &&
    !activeChatDevice.disconnectedAt &&
    (activeChatDeviceRunnable || activeChatDevice.accessLevel === 'read')

  // Terminal and Files are available per active device; Files is remote-only.
  const terminalAvailable =
    activeChatDeviceRunnable && activeChatDevice?.capabilities.terminal === true
  const filesAvailable = activeChatDeviceReadable && activeChatDevice?.kind === 'open-terminal'
  // Browser and Desktop are proxied through a configured open-terminal device.
  const remoteConfigured =
    activeChatDevice?.kind === 'open-terminal' &&
    (activeChatDevice.hasToken === true || Boolean(activeChatDevice.config?.baseUrl))
  const browserAvailable =
    activeChatDeviceRunnable &&
    (activeChatDevice?.capabilities.browser === true || remoteConfigured)
  const desktopAvailable =
    activeChatDeviceRunnable &&
    (activeChatDevice?.capabilities.desktop === true || remoteConfigured)

  // Close the pane if permissions or device capabilities change.
  useEffect(() => {
    if (pane === 'desktop' && !desktopAvailable) setPane(null)
  }, [pane, desktopAvailable])

  // On phones the sidebar is an off-canvas drawer; Escape closes it.
  useEffect(() => {
    if (!navOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setNavOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [navOpen])

  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const defaultSettingsTab: SettingsTab = 'account'
  const canOpenAdminShortcut = canViewAudit || session?.instanceAdmin === true
  const adminShortcutTab: SettingsTab = session?.instanceAdmin === true ? 'remote' : 'members'

  function openSettingsTab(
    targetTab?: SettingsTab,
    source: 'settings' | 'account' | 'admin' | 'other' = 'other',
  ) {
    setSettingsInitialTab(targetTab ?? defaultSettingsTab)
    setSettingsEntrySource(source)
    setPane('settings')
    setNavOpen(false)
  }

  function handleToggleSettings() {
    if (pane === 'settings' && settingsEntrySource === 'settings') {
      setPane(null)
      setNavOpen(false)
    } else {
      openSettingsTab(defaultSettingsTab, 'settings')
    }
  }

  function handleToggleAdmin() {
    if (!canOpenAdminShortcut) return
    if (pane === 'settings' && settingsEntrySource === 'admin') {
      setPane(null)
      setNavOpen(false)
    } else {
      openSettingsTab(adminShortcutTab, 'admin')
    }
  }

  function handleToggleAccount() {
    if (pane === 'settings' && settingsInitialTab === 'account' && settingsEntrySource === 'account') {
      setPane(null)
      setNavOpen(false)
    } else {
      openSettingsTab('account', 'account')
    }
  }

  function handleToggleSidebar() {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches) {
      setNavOpen((open) => !open)
    } else {
      setSidebarCollapsed((collapsed) => !collapsed)
    }
  }

  function handleToggleWorkspacePanel() {
    if (pane !== null || !selectedConversation) return
    setWorkspaceToggleTick((n) => n + 1)
  }

  const handleGlobalKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === 'Escape' && event.target === window) {
      setPaletteOpen(false)
      setShortcutsOpen(false)
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest('.xterm, [data-terminal], input, textarea, select'))
      ) {
        const inTerminal = Boolean(target.closest('.xterm, [data-terminal]'))
        // Ignore Ctrl+K in terminals so readline kill-line works, and do not hijack editable fields.
        if (!inTerminal || (event.ctrlKey && !event.metaKey)) return
      }
      event.preventDefault()
      setPaletteOpen((open) => !open)
      return
    }
    if (event.key === '?' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest('.xterm, [data-terminal], input, textarea, select'))
      ) {
        return
      }
      event.preventDefault()
      setShortcutsOpen((open) => !open)
      return
    }
    if (!session || !termsAccepted) return
    const target = event.target instanceof HTMLElement ? event.target : null
    const inTerminal = Boolean(target?.closest('.xterm, [data-terminal]'))
    const field = target?.closest('input, textarea, select, [contenteditable]')
    const emptyComposer =
      field instanceof HTMLTextAreaElement &&
      field.value === '' &&
      Boolean(field.closest('.composer'))
    const action = appShortcut({
      key: event.key,
      mod: event.metaKey || event.ctrlKey,
      shift: event.shiftKey,
      alt: event.altKey,
      repeat: event.repeat,
      typing: inTerminal || (Boolean(field) && !emptyComposer),
      overlayOpen:
        document.querySelector(
          '[aria-modal="true"], .ui-menu-content, .ui-popover-content, .slash-menu',
        ) !== null,
    })
    if (!action) return
    if (action === 'toggle-workspace') {
      if (pane !== null || !selectedConversation) return
      event.preventDefault()
      setWorkspaceToggleTick((n) => n + 1)
      return
    }
    event.preventDefault()
    if (action === 'new-conversation') {
      handleNewConversationFromPalette()
    } else if (action === 'toggle-sidebar') {
      if (!popoutMode) handleToggleSidebar()
    } else if (action === 'open-settings') {
      openSettingsTab(defaultSettingsTab)
    }
  })

  useEffect(() => {
    window.addEventListener('keydown', handleGlobalKeyDown)
    return () => window.removeEventListener('keydown', handleGlobalKeyDown)
  }, [])

  // Handle Settings -> Providers & models -> Your subscriptions -> "Use in chat"
  // by closing Settings and opening a chat pre-selected to `{ deviceId, harness }`.
  const handleUseSubscription = useEffectEvent((event: Event) => {
    if (!session || !termsAccepted) return
    const detail = parseUseSubscriptionDetail((event as CustomEvent<unknown>).detail)
    if (!detail) return
    event.preventDefault()
    if (useSubscriptionBusyRef.current) return
    const targetDevice = runnableDevices.find((device) => device.id === detail.deviceId)
    if (!targetDevice) {
      setDataError('That computer is not currently available to start a chat.')
      return
    }
    useSubscriptionBusyRef.current = true
    setDataError('')
    void (async () => {
      try {
        if (ephemeralConversation) {
          void closeEphemeralConversation(ephemeralConversation.id).catch(() => {})
          setEphemeralConversation(null)
        }
        const created = await createConversation({
          deviceId: targetDevice.id,
          harness: detail.harness,
        })
        setConversations((current) => sortConversationsPinnedFirst([created, ...current]))
        setSelectedDeviceId(created.deviceId)
        setSelectedConversationId(created.id)
        setUsageKey((key) => key + 1)
        setPane(null)
        setNavOpen(false)
        setPendingFocusConversationId(created.id)
      } catch (err: unknown) {
        setDataError(errorMessage(err))
      } finally {
        useSubscriptionBusyRef.current = false
      }
    })()
  })

  useEffect(() => {
    window.addEventListener('morehelm:use-subscription', handleUseSubscription)
    return () => window.removeEventListener('morehelm:use-subscription', handleUseSubscription)
  }, [])
  useAppOpenDeviceTerminal({ enabled: Boolean(session && termsAccepted), runnableDevices, conversations, selectedConversation, onSelectConversation: (conv) => { setSelectedDeviceId(conv.deviceId); setSelectedConversationId(conv.id) }, onCreatedConversation: (created) => { setConversations((cur) => sortConversationsPinnedFirst([created, ...cur])); setSelectedDeviceId(created.deviceId); setSelectedConversationId(created.id); setUsageKey((k) => k + 1) }, onCloseSettings: () => { setPane(null); setNavOpen(false) }, onError: setDataError })

  // Handle actionable error-recovery Settings deep links dispatched by Chat or panes.
  const handleOpenSettingsEvent = useEffectEvent((event: Event) => {
    if (!session || !termsAccepted) return
    const detail = (event as CustomEvent<{ tab?: SettingsNavigationTarget } | undefined>).detail
    const target = detail?.tab
    if (!target) return
    if (target === 'devices') {
      setPane('devices')
      setNavOpen(false)
      return
    }
    if (target === 'subscriptions' || target === 'models') {
      if (canViewAudit) openSettingsTab('providers')
      return
    }
    if (target === 'remote-access') {
      if (session.instanceAdmin === true) openSettingsTab('remote')
    }
  })

  useEffect(() => {
    window.addEventListener(OPEN_SETTINGS_TAB_EVENT, handleOpenSettingsEvent)
    return () => window.removeEventListener(OPEN_SETTINGS_TAB_EVENT, handleOpenSettingsEvent)
  }, [])

  function togglePane(tab: PaneTab) {
    setNavOpen(false)
    setPane((current) => (current === tab ? null : tab))
  }

  function handleOpenNewChat(
    deviceId?: string,
    ephemeralMode = false,
    projectId: string | null = null,
    prompt = '',
  ) {
    if (ephemeralConversation) {
      void closeEphemeralConversation(ephemeralConversation.id).catch(() => {})
      setEphemeralConversation(null)
    }
    if (deviceId) setSelectedDeviceId(deviceId)
    setNewChatEphemeral(ephemeralMode)
    setNewChatProjectId(projectId)
    setNewChatPrompt((last) => (prompt || last.text ? { text: prompt, n: last.n + 1 } : last))
    setSelectedConversationId(null)
    setPane(null)
    setNavOpen(false)
  }

  function handleOpenProject(id: string) {
    setSelectedProjectId(id)
    setPane('project')
    setNavOpen(false)
  }

  async function handleCreateArtifactWithAi(input: {
    kind: RichArtifactKind
    title?: string
    prompt: string
  }) {
    const targetDevice =
      runnableDevices.find((d) => d.id === selectedDeviceId) ?? runnableDevices[0]
    if (!targetDevice) {
      throw new Error('Connect a device first under Devices so the AI agent can build this artifact.')
    }
    const harness: HarnessId = targetDevice.capabilities.harnesses.includes('opencode')
      ? 'opencode'
      : targetDevice.capabilities.harnesses[0] ?? 'opencode'
    const created = await createConversation({
      deviceId: targetDevice.id,
      harness,
    })
    const fenceTag = input.kind
    const titleHint = input.title ? ` titled "${input.title}"` : ''
    const formatNote =
      input.kind === 'sheet'
        ? 'Format the spreadsheet inside a fenced ```sheet CSV block. You may use standard spreadsheet formulas like =SUM(B2:B10), =AVERAGE(...), =IF(...), and cell references.'
        : input.kind === 'slides'
          ? 'Format the deck inside a fenced ```slides Markdown block using --- between slides.'
          : input.kind === 'app'
            ? 'Format the interactive app as a self-contained HTML/CSS/JS document inside a fenced ```app block.'
            : input.kind === 'model3d'
              ? 'Use the morehelm-cad MCP tool (`cad_run_build123d`) to build a parametric 3D model artifact with adjustable parameters, or `cad_ingest_model` to import an exported STEP/STL/3MF/GLB file from the paired device.'
              : 'Format the document in rich Markdown inside a fenced ```document block.'
    const fullPrompt = `Create a ${fenceTag} artifact${titleHint}.\n\n${formatNote}\n\nRequest:\n${input.prompt}`
    setConversations((current) => sortConversationsPinnedFirst([created, ...current]))
    setSelectedDeviceId(created.deviceId)
    setSelectedConversationId(created.id)
    setUsageKey((key) => key + 1)
    setPendingWorkspaceTab({ conversationId: created.id, tab: 'artifacts' })
    setPendingDraft({ conversationId: created.id, text: fullPrompt, files: [] })
    setPane(null)
    setNavOpen(false)
  }

  async function handleEditArtifactWithAi(artifact: RichArtifact) {
    if (artifact.conversationId && conversations.some((c) => c.id === artifact.conversationId)) {
      setPendingWorkspaceTab({ conversationId: artifact.conversationId, tab: 'artifacts' })
      handleOpenConversation(artifact.conversationId)
      return artifact.conversationId
    }
    const targetDevice =
      runnableDevices.find((d) => d.id === selectedDeviceId) ?? runnableDevices[0]
    if (!targetDevice) {
      throw new Error('Connect a device first under Devices to edit this artifact with AI.')
    }
    const harness: HarnessId = targetDevice.capabilities.harnesses.includes('opencode')
      ? 'opencode'
      : targetDevice.capabilities.harnesses[0] ?? 'opencode'
    const created = await createConversation({
      deviceId: targetDevice.id,
      harness,
      ...(artifact.projectId ? { projectId: artifact.projectId } : {}),
    })
    let editPrompt: string
    if (artifact.kind === 'model3d') {
      const parsed = parseModel3dManifest(artifact.content)
      const engine = parsed?.source.engine ?? 'external'
      const paramSummary =
        parsed?.source.parameters && parsed.source.parameters.length > 0
          ? `\nCurrent parameters:\n${parsed.source.parameters
              .map(
                (p) =>
                  `- ${p.name} (${p.label}): ${p.value}${p.unit ? ` ${p.unit}` : ''} [${p.min}..${p.max}]`,
              )
              .join('\n')}`
          : ''
      const scriptSnippet = parsed?.source.script?.trim()
        ? `\n\nCurrent build123d script:\n\`\`\`python\n${
            parsed.source.script.length > 8_000
              ? `${parsed.source.script.slice(0, 8_000)}\n# ...(truncated: call cad_get_model for the full script before changing it)`
              : parsed.source.script
          }\n\`\`\``
        : ''
      editPrompt =
        `I want to iterate on this existing 3D model artifact ("${artifact.title}", artifactId: "${artifact.id}", engine: ${engine}).\n` +
        `Use the morehelm-cad MCP tool (\`cad_run_build123d\` with \`artifactId: "${artifact.id}"\` to update the parametric build123d model in place, or \`cad_ingest_model\` with \`artifactId: "${artifact.id}"\` to import an updated STEP/STL/3MF/GLB file from the paired device). Do not output raw \`\`\`model3d JSON fences.\n` +
        `Please summarize what you see and wait for my requested geometry changes.` +
        paramSummary +
        scriptSnippet
    } else {
      const snippet =
        artifact.content.length > 12_000
          ? `${artifact.content.slice(0, 12_000)}\n...(truncated)`
          : artifact.content
      editPrompt =
        `I want to improve this existing ${artifact.kind} artifact ("${artifact.title}").\n` +
        `Please review it, summarize key improvements you can make, and wait for my instructions (or propose an updated \`\`\`${artifact.kind} block when I ask).\n\n` +
        `\`\`\`${artifact.kind}\n${snippet}\n\`\`\``
    }
    setConversations((current) => sortConversationsPinnedFirst([created, ...current]))
    setSelectedDeviceId(created.deviceId)
    setSelectedConversationId(created.id)
    setUsageKey((key) => key + 1)
    setPendingWorkspaceTab({ conversationId: created.id, tab: 'artifacts' })
    setPendingDraft({ conversationId: created.id, text: editPrompt, files: [] })
    setPane(null)
    setNavOpen(false)
    return created.id
  }

  /** Full screen with chat: the model's own chat, or a new one when it has none here. */
  async function handleOpenModel(artifact: RichArtifact) {
    const conversationId = await handleEditArtifactWithAi(artifact)
    setPendingModelFocus({ conversationId, artifactId: artifact.id })
  }

  function handleOpenSidebar() {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches) {
      setNavOpen(true)
    } else {
      setSidebarCollapsed(false)
    }
  }

  function handleCollapseSidebar() {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches) {
      setNavOpen(false)
    } else {
      setSidebarCollapsed(true)
    }
  }

  function handleSelectDevice(id: string) {
    setSelectedDeviceId(id)
    setNavOpen(false)
  }

  // Bumped by "Show Devices" so the focus effect below re-runs after React has
  // committed the sidebar-open render. On a phone the sidebar is an off-canvas
  // drawer that stays `visibility: hidden` until its `open` class lands, and
  // focusing an input inside it before that commit is silently ignored.
  const [focusDevicesTick, setFocusDevicesTick] = useState(0)

  /** Refetch the project list after a sidebar create/edit/delete/upload. */
  async function refreshProjects() {
    try {
      setProjects(await listProjects())
    } catch (err: unknown) {
      setDataError(errorMessage(err))
    }
  }

  /** Refetch the conversation list after a project delete unassigns some. */
  async function refreshConversations() {
    try {
      setConversations(sortConversationsPinnedFirst(await listConversations(archivedView)))
    } catch (err: unknown) {
      setDataError(errorMessage(err))
    }
  }

  /** Star or unstar a conversation and keep the list sorted pinned-first. */
  async function handleTogglePinConversation(conversation: Conversation, pinned: boolean) {
    const updated = await pinConversation(conversation.id, pinned)
    setConversations((current) =>
      sortConversationsPinnedFirst(
        current.map((entry) => (entry.id === updated.id ? updated : entry)),
      ),
    )
  }

  // Sequence for the Active/Archived toggle below (C14), incremented per
  // switch so a slow earlier response cannot overwrite the newer view's
  // list — the same pattern as the artifact library's reload sequencing.
  const conversationListSeq = useRef(0)

  /** Switch the conversation list between active and archived, refetching. */
  function handleShowArchivedChange(archived: boolean) {
    setArchivedView(archived)
    const seq = ++conversationListSeq.current
    void (async () => {
      try {
        const loaded = await listConversations(archived)
        if (seq === conversationListSeq.current) {
          setConversations(sortConversationsPinnedFirst(loaded))
        }
      } catch (err: unknown) {
        if (seq === conversationListSeq.current) setDataError(errorMessage(err))
      }
    })()
  }

  /** Fork: the new conversation belongs to the signed-in user; show it. */
  async function handleForkedConversation(conversation: Conversation) {
    await refreshConversations()
    handleSelectConversation(conversation.id)
  }

  /** Archive: the conversation leaves whichever list is showing it. */
  async function handleArchiveConversation(id: string) {
    await archiveConversation(id)
    setConversations((current) => current.filter((conversation) => conversation.id !== id))
  }

  /**
   * Restore: from the archived view this switches back to the active
   * list (where the conversation now lives) keeping the selection;
   * anywhere else the row is updated in place.
   */
  async function handleRestoreConversation(id: string) {
    await restoreConversation(id)
    if (archivedView) {
      setArchivedView(false)
      try {
        setConversations(sortConversationsPinnedFirst(await listConversations(false)))
      } catch (err: unknown) {
        setDataError(errorMessage(err))
      }
    } else {
      setConversations((current) =>
        current.map((conversation) => {
          if (conversation.id !== id) return conversation
          const next = { ...conversation }
          delete next.archivedAt
          return next
        }),
      )
    }
  }

  /** Hard delete: drop the row; clear the selection when it was open. */
  async function handleDeleteConversation(id: string) {
    await deleteConversation(id)
    setConversations((current) => current.filter((conversation) => conversation.id !== id))
    if (selectedConversationId === id) setSelectedConversationId(null)
  }

  /** Open the dedicated Devices view and reveal the add/pair workflow. */
  function handleShowDevices() {
    setNavOpen(false)
    setPane('devices')
    setFocusDevicesTick((tick) => tick + 1)
  }

  useEffect(() => {
    if (focusDevicesTick === 0) return
    // The effect runs after the commit that adds the sidebar's `open` class.
    // On a phone the drawer starts out `visibility: hidden` and only becomes
    // focusable once its 220ms slide-in transition is under way, so retry a few
    // times instead of betting on one delay (the input itself never changes).
    let timer = 0
    let attempts = 0
    const focusInput = () => {
      const input = document.getElementById('device-name')
      if (!(input instanceof HTMLInputElement)) return
      input.focus()
      if (document.activeElement === input) {
        input.scrollIntoView?.({ block: 'nearest' })
        return
      }
      if (attempts < 4) {
        attempts += 1
        timer = window.setTimeout(focusInput, 80)
      }
    }
    timer = window.setTimeout(focusInput, 0)
    return () => window.clearTimeout(timer)
  }, [focusDevicesTick])

  function handleSignedIn(nextSession: SessionUser) {
    setSessionEndedNotice('')
    setAuthState({ status: 'authenticated', session: nextSession })
  }

  async function handleLogout() {
    try {
      await logout()
    } catch {
      /* logging out locally is still fine */
    }
    clearDrafts()
    setSessionEndedNotice('')
    setAuthState({ status: 'anonymous' })
  }

  async function handleAddDevice(input: CreateDeviceInput) {
    const device = await createDevice(input)
    setDevices((current) => [device, ...current])
    setSelectedDeviceId(device.id)
  }

  /** Refetch the device list after a sidebar edit/delete so rows stay in sync. */
  async function refreshDevices() {
    try {
      const loaded = await listDevices()
      setDevices(loaded)
      // Falling back to the first runnable device keeps the sidebar useful after
      // the selected device was deleted.
      setSelectedDeviceId((current) => {
        if (current && loaded.some((device) => device.id === current)) return current
        const fallback =
          loaded.find((device) => isRunnableDevice(device, session?.user.id)) ??
          loaded.find((device) => !device.disconnectedAt && device.accessLevel === 'read') ??
          null
        return fallback?.id ?? null
      })
      return loaded
    } catch (err: unknown) {
      setDataError(errorMessage(err))
      return null
    }
  }

  /**
   * Called when connectivity resumes after sleep/wake or network recovery:
   * refreshes devices and probes remote Open Terminal health with `?fresh=1`
   * so stale offline indicators clear immediately.
   */
  async function refreshDevicesAndFreshHealth() {
    if (!session) return
    const loaded = (await refreshDevices()) ?? devices
    const remote = loaded.filter(
      (device) =>
        device.kind === 'open-terminal' &&
        !device.disconnectedAt &&
        Boolean(device.config?.baseUrl) &&
        (Boolean(device.accessLevel) || !device.ownerUserId || device.ownerUserId === session.user.id),
    )
    if (remote.length === 0) return
    await Promise.all(
      remote.map(async (device) => {
        try {
          const result = await getFreshDeviceHealth(device.id)
          setDeviceHealth((current) => ({ ...current, [device.id]: result }))
        } catch {
          /* preserve last known health */
        }
      }),
    )
  }

  /**
   * Re-fetch the signed-in session after Settings changed a role or removed a
   * member: the account's own role (or instance-admin seat) may have changed.
   * An expired/revoked session drops back to the login screen.
   */
  async function handleSessionChanged() {
    try {
      const refreshed = await getSession()
      setAuthState({ status: 'authenticated', session: refreshed })
    } catch {
      setAuthState({ status: 'anonymous' })
    }
  }

  /** Create a conversation (or temporary chat) from NewChatCanvas and immediately run the first turn. */
  async function handleStartChat(payload: StartChatPayload) {
    if (ephemeralConversation) {
      void closeEphemeralConversation(ephemeralConversation.id).catch(() => {})
      setEphemeralConversation(null)
    }
    setDataError('')
    if (payload.ephemeral) {
      const created = await createEphemeralConversation({
        deviceId: payload.deviceId,
        harness: payload.harness,
        ...(payload.model ? { model: payload.model } : {}),
        ...(payload.cwd ? { cwd: payload.cwd } : {}),
      })
      setEphemeralConversation(created)
      setSelectedDeviceId(created.deviceId)
      setSelectedConversationId(null)
      setNewChatEphemeral(false)
      setNewChatPrompt((last) => (last.text ? { text: '', n: last.n + 1 } : last))
      setPendingDraft({ conversationId: created.id, text: payload.prompt, files: [] })
      setPane(null)
      setNavOpen(false)
      return
    }

    // The mode goes in with the chat: set afterwards, a failed request would
    // start a Plan chat that can write.
    const created = await createConversation({
      deviceId: payload.deviceId,
      harness: payload.harness,
      planMode: payload.planMode,
      approvalMode: payload.approvalMode,
      ...(payload.model ? { model: payload.model } : {}),
      ...(payload.cwd ? { cwd: payload.cwd } : {}),
      ...(payload.projectId ? { projectId: payload.projectId } : {}),
      ...(payload.computerUse ? { computerUse: true } : {}),
      ...(payload.browserBridge ? { browserBridge: true } : {}),
      ...(payload.enabledMcpServers ? { enabledMcpServers: payload.enabledMcpServers } : {}),
      ...(payload.enabledConnectors ? { enabledConnectors: payload.enabledConnectors } : {}),
    })
    let chat = created
    if (payload.worktree) {
      // No worktree, no chat: it must not start in the shared folder instead.
      chat = await createWorktree(created.id).catch(async (err: unknown) => {
        await deleteConversation(created.id).catch(() => {})
        throw err
      })
      queueWorktreeSetup(chat.id)
    }
    setConversations((current) => sortConversationsPinnedFirst([chat, ...current]))
    setSelectedDeviceId(created.deviceId)
    setSelectedConversationId(created.id)
    setNewChatProjectId(null)
    setNewChatPrompt((last) => (last.text ? { text: '', n: last.n + 1 } : last))
    setUsageKey((key) => key + 1)
    setPendingDraft({
      conversationId: created.id,
      text: payload.prompt,
      files: payload.files,
      effort: payload.effort,
    })
    setPane(null)
    setNavOpen(false)
  }

  function handleNewConversationFromPalette() {
    if (runnableDevices.length === 0) {
      handleShowDevices()
      return
    }
    handleOpenNewChat()
  }

  async function handleStartEphemeralChat() {
    const targetDevice =
      runnableDevices.find((d) => d.id === selectedDeviceId) ?? runnableDevices[0]
    if (!targetDevice) {
      setDataError('Register a device first to start a temporary chat.')
      return
    }
    if (ephemeralConversation) {
      void closeEphemeralConversation(ephemeralConversation.id).catch(() => {})
    }
    try {
      setDataError('')
      const harness: HarnessId = targetDevice.capabilities.harnesses.includes('opencode')
        ? 'opencode'
        : targetDevice.capabilities.harnesses[0] ?? 'opencode'
      const created = await createEphemeralConversation({
        deviceId: targetDevice.id,
        harness,
      })
      setEphemeralConversation(created)
      setSelectedDeviceId(created.deviceId)
      setPane(null)
      setNavOpen(false)
    } catch (err) {
      setDataError(errorMessage(err))
    }
  }

  async function handleCloseEphemeralChat() {
    if (!ephemeralConversation) return
    const id = ephemeralConversation.id
    setEphemeralConversation(null)
    try {
      await closeEphemeralConversation(id)
    } catch {
      /* already gone */
    }
  }

  function handleConversationModelChanged(id: string, model: string | null) {
    setConversations((current) =>
      current.map((conversation) => {
        if (conversation.id !== id) return conversation
        const next = { ...conversation }
        if (model) next.model = model
        else delete next.model
        return next
      }),
    )
  }

  function handleConversationPlanModeChanged(id: string, planMode: boolean) {
    setConversations((current) =>
      current.map((conversation) => {
        if (conversation.id !== id) return conversation
        const next = { ...conversation }
        if (planMode) next.planMode = true
        else delete next.planMode
        return next
      }),
    )
  }

  function handleConversationApprovalModeChanged(
    id: string,
    approvalMode: ConversationApprovalMode,
  ) {
    setConversations((current) =>
      current.map((conversation) =>
        conversation.id === id ? { ...conversation, approvalMode } : conversation,
      ),
    )
  }

  function handleConversationComputerUseChanged(id: string, computerUse: boolean) {
    setConversations((current) =>
      current.map((conversation) => {
        if (conversation.id !== id) return conversation
        const next = { ...conversation }
        if (computerUse) next.computerUse = true
        else delete next.computerUse
        return next
      }),
    )
  }

  function handleConversationBrowserBridgeChanged(id: string, browserBridge: boolean) {
    setConversations((current) =>
      current.map((conversation) => {
        if (conversation.id !== id) return conversation
        const next = { ...conversation }
        if (browserBridge) next.browserBridge = true
        else delete next.browserBridge
        return next
      }),
    )
  }

  function handleConversationEnabledMcpsChanged(id: string, servers: string[] | null) {
    setConversations((current) =>
      current.map((conversation) => {
        if (conversation.id !== id) return conversation
        const next = { ...conversation }
        if (servers !== null) next.enabledMcpServers = servers
        else delete next.enabledMcpServers
        return next
      }),
    )
  }

  function handleConversationEnabledConnectorsChanged(id: string, connectors: string[]) {
    setConversations((current) =>
      current.map((conversation) => {
        if (conversation.id !== id) return conversation
        const next = { ...conversation }
        if (connectors.length > 0) next.enabledConnectors = connectors
        else delete next.enabledConnectors
        return next
      }),
    )
  }

  function handleConversationCwdChanged(id: string, cwd: string | null) {
    setConversations((current) =>
      current.map((conversation) => {
        if (conversation.id !== id) return conversation
        const next = { ...conversation }
        if (cwd) next.cwd = cwd
        else delete next.cwd
        return next
      }),
    )
  }

  function handleConversationTitleChanged(id: string, title: string) {
    setConversations((current) =>
      current.map((conversation) =>
        conversation.id === id ? { ...conversation, title } : conversation,
      ),
    )
  }

  async function handleRenameConversation(id: string, title: string) {
    const updated = await updateConversation(id, { title })
    handleConversationTitleChanged(id, updated.title)
  }

  async function handlePopOutConversation(conversationId: string) {
    if (!isValidPopoutConversationId(conversationId)) return
    if (desktopApp) {
      try {
        await openPopoutWindow(conversationId)
        return
      } catch (err: unknown) {
        setDataError(errorMessage(err))
        return
      }
    }
    const url = popoutConversationUrl(conversationId)
    if (!url) return
    window.open(url, '_blank', 'noopener,width=1080,height=780')
  }

  function handleExitPopout() {
    setPopoutMode(false)
    setPane(null)
    try {
      const next = withoutPopoutParam(window.location.href, selectedConversationId)
      window.history.replaceState(window.history.state, '', next)
    } catch {
      /* history is best-effort */
    }
  }

  function handleConversationProjectChanged(id: string, projectId: string | null) {
    setConversations((current) =>
      current.map((conversation) => {
        if (conversation.id !== id) return conversation
        const next = { ...conversation }
        if (projectId) next.projectId = projectId
        else delete next.projectId
        return next
      }),
    )
  }

  function handleSelectConversation(id: string) {
    if (ephemeralConversation) {
      void closeEphemeralConversation(ephemeralConversation.id).catch(() => {})
      setEphemeralConversation(null)
    }
    setHighlightMessageId(null)
    // Opening a compressed chat restores it on the server, so the
    // badge has done its job — don't leave it claiming otherwise
    // until the next list refresh.
    setConversations((current) =>
      current.some((conversation) => conversation.id === id && conversation.coldArchivedAt)
        ? current.map((conversation) => {
            if (conversation.id !== id) return conversation
            const next = { ...conversation }
            delete next.coldArchivedAt
            return next
          })
        : current,
    )
    setSelectedConversationId(id)
    setPane(null)
    setUsageKey((key) => key + 1)
    setNavOpen(false)
  }

  // Record the most recently used device (the selected conversation's)
  // for the desktop quick-entry window's picker default. localStorage is
  // shared with that window — same hub origin, same webview data store.
  useEffect(() => {
    if (!selectedConversationId) return
    const conversation = conversations.find((entry) => entry.id === selectedConversationId)
    if (!conversation) return
    try {
      window.localStorage.setItem(LAST_DEVICE_STORAGE_KEY, conversation.deviceId)
    } catch {
      /* storage unavailable — quick entry falls back to the first device */
    }
  }, [selectedConversationId, conversations])

  // Apply a `?c=` deep link once the conversation list knows the id. An id
  // the user cannot see (another org, deleted) is dropped silently — the
  // parameter is already out of the address bar, so nothing repeats.
  useEffect(() => {
    if (!pendingConversationId || !devicesLoaded || loadingData) return
    if (conversations.some((conversation) => conversation.id === pendingConversationId)) {
      handleSelectConversation(pendingConversationId)
    }
    setPendingConversationId(null)
  }, [pendingConversationId, conversations, devicesLoaded, loadingData])

  // Name the open conversation in the address bar so a reload or bookmark
  // returns to it. Waits for a pending deep link, which owns the selection.
  useEffect(() => {
    if (authState.status === 'loading' || pendingConversationId) return
    try {
      const next = withConversationParam(window.location.href, selectedConversationId)
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
      if (next !== current) window.history.replaceState(window.history.state, '', next)
    } catch {
      /* history is best-effort */
    }
  }, [authState.status, pendingConversationId, selectedConversationId])

  // Route an OS `.mcpb` desktop file handoff to Settings -> Apps & tools
  // once signed in and legal terms are accepted. Non-admins still see only the
  // read-only admin-required notice inside McpExtensionsGallery.
  useEffect(() => {
    if (!session || !termsAccepted || !pendingMcpbFile) return
    setSettingsInitialTab('tools')
    setPane('settings')
    setNavOpen(false)
  }, [session?.user.id, termsAccepted, pendingMcpbFile])

  // Signing in to an app (Google, GitHub, …) comes back here: show it connected.
  useEffect(() => {
    if (!session || !termsAccepted) return
    const url = new URL(window.location.href)
    if (!url.searchParams.has('oauth_connected')) return
    url.searchParams.delete('oauth_connected')
    window.history.replaceState(window.history.state, '', url)
    setSettingsInitialTab('tools')
    setPane('settings')
  }, [session?.user.id, termsAccepted])

  // Focus Chat whenever a native OS folder drop arrives from the desktop shell.
  useEffect(() => {
    if (!session || !termsAccepted || !pendingDroppedFolder) return
    setPane(null)
    setNavOpen(false)
  }, [session?.user.id, termsAccepted, pendingDroppedFolder])

  // Route strictly allowlisted `morehelm://` deep links once signed in,
  // legal terms are accepted, and initial workspace data has finished loading.
  useEffect(() => {
    if (!session || !termsAccepted || !pendingDeepLink || loadingData) return
    const parsed = parseDesktopDeepLink(pendingDeepLink)
    setPendingDeepLink(null)
    if (!parsed) return
    setNavOpen(false)

    switch (parsed.kind) {
      case 'chat': {
        if (parsed.id) {
          if (conversations.some((c) => c.id === parsed.id)) {
            handleSelectConversation(parsed.id)
          } else {
            setPane(null)
          }
        } else {
          setPane(null)
        }
        break
      }
      case 'artifact': {
        if (UUID_RE.test(parsed.id)) {
          setPendingArtifactId(parsed.id)
        } else {
          setPendingArtifactToken(parsed.id)
        }
        setPane('library')
        break
      }
      case 'extensions': {
        setSettingsInitialTab('tools')
        setPane('settings')
        break
      }
      case 'settings': {
        if (parsed.section === 'account') {
          setSettingsInitialTab('account')
          setPane('settings')
          break
        }
        const section = parsed.section?.toLowerCase()
        if (!section) {
          setSettingsInitialTab('account')
        } else if ((section === 'remote' || section === 'remote-access') && session.instanceAdmin === true) {
          setSettingsInitialTab('remote')
        } else if ((section === 'members' || section === 'people') && canViewAudit) {
          setSettingsInitialTab('members')
        } else if ((section === 'providers' || section === 'models') && canViewAudit) {
          setSettingsInitialTab('providers')
        } else if (section === 'skills' || section === 'plugins' || section === 'extensions' || section === 'tools') {
          setSettingsInitialTab('tools')
        } else if (section === 'workspace' && canViewAudit) {
          setSettingsInitialTab('workspace')
        } else if (
          (section === 'quota' ||
            section === 'governance' ||
            section === 'sso' ||
            section === 'scim' ||
            section === 'audit') &&
          canViewAudit
        ) {
          setSettingsInitialTab('workspace')
          setSettingsInitialWorkspaceTab(section)
        } else if (section === 'instance' && session.instanceAdmin === true) {
          setSettingsInitialTab('instance')
        } else if (section === 'desktop' && desktopApp) {
          setSettingsInitialTab('desktop')
        }
        setPane('settings')
        break
      }
      case 'projects': {
        if (parsed.id && projects.some((p) => p.id === parsed.id)) {
          handleOpenProject(parsed.id)
        } else if (projects.length > 0 && !parsed.id) {
          handleOpenProject(projects[0]!.id)
        }
        break
      }
    }
  }, [
    session?.user.id,
    session?.instanceAdmin,
    termsAccepted,
    pendingDeepLink,
    loadingData,
    conversations,
    projects,
    canViewAudit,
    desktopApp,
  ])

  /** Deep-link from Mission Control / a notification: select and show the chat. */
  function handleOpenConversation(id: string) {
    handleSelectConversation(id)
    setPane(null)
  }

  /** Deep-link from search: select the conversation and scroll to the message. */
  function handleOpenSearchResult(conversationId: string, messageId?: string) {
    setSelectedConversationId(conversationId)
    setHighlightMessageId(messageId ?? null)
    setUsageKey((key) => key + 1)
    setNavOpen(false)
    setPane(null)
  }

  if (authState.status === 'loading') {
    return (
      <TooltipProvider>
        <div className="loading">Loading MoreHelm…</div>
      </TooltipProvider>
    )
  }

  const desktopUpdateBanner =
    desktopUpdate && desktopUpdate.version !== desktopUpdateDismissedVersion ? (
      <Banner
        tone="accent"
        role="status"
        className="desktop-update-banner"
        action={
          <ButtonGroup>
            <Button
              variant="primary"
              size="sm"
              disabled={desktopUpdateInstalling}
              onClick={() => void handleInstallDesktopUpdate()}
            >
              {desktopUpdateInstalling ? 'Installing…' : 'Restart to update'}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={desktopUpdateInstalling}
              onClick={() => setDesktopUpdateDismissedVersion(desktopUpdate.version)}
            >
              Later
            </Button>
          </ButtonGroup>
        }
      >
        <strong>MoreHelm v{desktopUpdate.version} is available.</strong>
        {desktopUpdate.notes ? ` ${desktopUpdate.notes}` : ''}
        {desktopUpdateError ? ` (${desktopUpdateError})` : ''}
      </Banner>
    ) : null

  if (!session) {
    return (
      <TooltipProvider>
        <div className="auth-shell">
          <ConnectionRecoveryBanner
            status={connectionRecovery.status}
            attempt={connectionRecovery.reconnectAttempt}
            onRetry={() => void connectionRecovery.checkNow()}
          />
          <UpdateBanner />
          {desktopUpdateBanner}
          <Login onAuthenticated={handleSignedIn} sessionNotice={sessionEndedNotice} />
        </div>
      </TooltipProvider>
    )
  }

  const secondaryPaneActive =
    pane === 'research' || pane === 'activity' || pane === 'workspaces' || pane === 'usage'

  return (
    <TooltipProvider delayDuration={150} skipDelayDuration={300}>
      <div className="app">
      <ConnectionRecoveryBanner
        status={connectionRecovery.status}
        attempt={connectionRecovery.reconnectAttempt}
        onRetry={() => void connectionRecovery.checkNow()}
      />
      <UpdateBanner />
      {desktopUpdateBanner}
      <SsoLinkBanner />
      <DesktopSigninConfirm />
      <div className="shell">
      <div
        className={
          popoutMode
            ? 'layout layout-popout'
            : sidebarCollapsed
              ? 'layout sidebar-collapsed'
              : 'layout'
        }
        style={{ '--sidebar-width': `${sidebarPane.width}px` } as CSSProperties}
      >
        {!popoutMode && navOpen ? (
          <button
            type="button"
            className="sidebar-backdrop"
            aria-label="Close workspace menu"
            onClick={() => setNavOpen(false)}
          />
        ) : null}

        {!popoutMode ? (
        <aside
          id="workspace-sidebar"
          className={navOpen ? 'sidebar open' : 'sidebar'}
          aria-label="Workspace navigation"
        >
          <div className="sidebar-head">
            <button
              type="button"
              className="sidebar-brand"
              aria-label="MoreHelm — back to chat"
              title="MoreHelm (Early Alpha)"
              onClick={() => {
                setPane(null)
                setNavOpen(false)
              }}
            >
              <span className="sidebar-brand-mark" aria-hidden="true">
                <BrandMark size={18} />
              </span>
              <span className="sidebar-brand-name">MoreHelm</span>
            </button>
            <div className="sidebar-head-actions">
              <Tooltip content="Search (⌘K)" side="bottom">
                <button
                  type="button"
                  className={pane === 'search' ? 'sidebar-util-btn active' : 'sidebar-util-btn'}
                  aria-label="Search"
                  aria-pressed={pane === 'search'}
                  onClick={() => togglePane('search')}
                >
                  <NavIcon paths={ICON.search} />
                </button>
              </Tooltip>
              {termsAccepted ? (
                <NotificationsBell compact onOpenConversation={handleOpenConversation} />
              ) : null}
              <Tooltip content="Collapse sidebar (⌘B)" side="bottom">
                <button
                  type="button"
                  className="sidebar-util-btn"
                  aria-label="Close workspace menu"
                  onClick={handleCollapseSidebar}
                >
                  <NavIcon paths={ICON.sidebar} />
                </button>
              </Tooltip>
            </div>
          </div>

          {dataError ? <Banner tone="danger" role="alert">{dataError}</Banner> : null}
          {loadingData ? <div className="muted small sidebar-loading">Loading workspace…</div> : null}

          <nav className="sidebar-nav" aria-label="Primary">
            <div className="sidebar-new-row">
              <button
                type="button"
                className={
                  pane === null && selectedConversation === null
                    ? 'sidebar-nav-btn primary-nav sidebar-new-chat-btn active'
                    : 'sidebar-nav-btn primary-nav sidebar-new-chat-btn'
                }
                title="New conversation (⌘⇧N)"
                onClick={() => handleOpenNewChat()}
              >
                <Icon name="plus" size={15} />
                <span>New chat</span>
              </button>
              <Tooltip content="Not saved" side="right">
                <button
                  type="button"
                  className="sidebar-temp-btn"
                  aria-label="Temporary chat"
                  title="Private chat (not saved)"
                  onClick={() => void handleStartEphemeralChat()}
                >
                  <Icon name="eye-off" size={14} />
                  <span>Private</span>
                </button>
              </Tooltip>
            </div>

            <button
              type="button"
              className={pane === 'devices' ? 'sidebar-nav-btn active' : 'sidebar-nav-btn'}
              aria-pressed={pane === 'devices'}
              onClick={() => togglePane('devices')}
            >
              <Icon name="laptop" size={16} />
              <span>Devices</span>
              {deviceCounts.total > 0 ? (
                <span className="sidebar-nav-status" aria-label={`${deviceCounts.ready} of ${deviceCounts.total} ready`}>
                  <StatusDot
                    state={
                      deviceCounts.ready > 0
                        ? 'ready'
                        : deviceCounts.hasIssues
                          ? 'offline'
                          : 'idle'
                    }
                    size="sm"
                  />
                  <span className="sidebar-nav-count">
                    {deviceCounts.ready} / {deviceCounts.total}
                  </span>
                </span>
              ) : null}
            </button>

            <button
              type="button"
              className={pane === 'library' ? 'sidebar-nav-btn active' : 'sidebar-nav-btn'}
              aria-pressed={pane === 'library'}
              onClick={() => togglePane('library')}
            >
              <NavIcon paths={ICON.library} />
              <span>Artifacts</span>
            </button>

            <button
              type="button"
              className={pane === 'scheduled' ? 'sidebar-nav-btn active' : 'sidebar-nav-btn'}
              aria-pressed={pane === 'scheduled'}
              onClick={() => togglePane('scheduled')}
            >
              <NavIcon paths={ICON.scheduled} />
              <span>Automations</span>
            </button>

            <button
              type="button"
              className={
                secondaryPaneActive && !moreNavOpen
                  ? 'sidebar-nav-btn sidebar-more-btn active'
                  : 'sidebar-nav-btn sidebar-more-btn'
              }
              aria-expanded={moreNavOpen}
              onClick={() => setMoreNavOpen((open) => !open)}
            >
              <span className="sidebar-more-caret" aria-hidden="true">
                {moreNavOpen ? '▾' : '▸'}
              </span>
              <span>More</span>
            </button>

            {moreNavOpen ? (
              <div className="sidebar-more-group">
                <button
                  type="button"
                  className={pane === 'research' ? 'sidebar-nav-btn active' : 'sidebar-nav-btn'}
                  aria-pressed={pane === 'research'}
                  onClick={() => togglePane('research')}
                >
                  <NavIcon paths={ICON.research} />
                  <span>Research</span>
                </button>
                <button
                  type="button"
                  className={pane === 'activity' ? 'sidebar-nav-btn active' : 'sidebar-nav-btn'}
                  aria-pressed={pane === 'activity'}
                  onClick={() => togglePane('activity')}
                >
                  <NavIcon paths={ICON.activity} />
                  <span>Mission Control</span>
                </button>
                {showWorkspacesNav ? (
                  <button
                    type="button"
                    className={pane === 'workspaces' ? 'sidebar-nav-btn active' : 'sidebar-nav-btn'}
                    aria-pressed={pane === 'workspaces'}
                    onClick={() => togglePane('workspaces')}
                  >
                    <NavIcon paths={ICON.workspaces} />
                    <span>Linked apps</span>
                  </button>
                ) : null}
                {termsAccepted ? (
                  <button
                    type="button"
                    className={pane === 'usage' ? 'sidebar-nav-btn active' : 'sidebar-nav-btn'}
                    aria-pressed={pane === 'usage'}
                    onClick={() => togglePane('usage')}
                  >
                    <NavIcon paths={ICON.usage} />
                    <span>Usage &amp; quotas</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </nav>

          <div className="sidebar-scroll">
            <ConversationList
              conversations={conversations}
              devices={devices}
              projects={projects}
              activeProjectId={pane === 'project' ? selectedProjectId : null}
              onOpenProject={handleOpenProject}
              onNewChatInProject={(projId) => handleOpenNewChat(undefined, false, projId)}
              onProjectsChanged={() => void refreshProjects()}
              onProjectDeleted={(deletedId) => {
                void refreshConversations()
                if (selectedProjectId === deletedId) {
                  setSelectedProjectId(null)
                  if (pane === 'project') setPane(null)
                }
              }}
              selectedId={pane === null ? selectedConversationId : null}
              onSelect={handleSelectConversation}
              archivedView={archivedView}
              onShowArchivedChange={handleShowArchivedChange}
              onTogglePin={handleTogglePinConversation}
              onArchive={handleArchiveConversation}
              onRestore={handleRestoreConversation}
              onRename={handleRenameConversation}
              onPopOut={(id) => void handlePopOutConversation(id)}
              onDelete={handleDeleteConversation}
              currentUserId={session.user.id}
              canDeleteAny={canViewAudit}
              statusKey={usageKey}
            />
          </div>

          {termsAccepted && devicesLoaded ? (
            <section className="sidebar-computers" aria-label="Devices">
              <div className="sidebar-computers-head">
                <span className="sidebar-section-title">Devices</span>
                <button
                  type="button"
                  className="sidebar-filter-btn"
                  onClick={() => togglePane('devices')}
                >
                  {devices.length > 0 ? `Manage (${devices.length})` : 'Set up'}
                </button>
              </div>
              {devices.length === 0 ? (
                <button
                  type="button"
                  className="sidebar-computer-row"
                  onClick={handleShowDevices}
                >
                  <StatusDot state="waiting" size="sm" />
                  <Icon name="laptop" size={14} className="sidebar-computer-icon" />
                  <span className="sidebar-computer-name">No devices paired</span>
                  <span className="sidebar-computer-state sidebar-computer-state-waiting">Setup needed</span>
                </button>
              ) : (
                <ul className="sidebar-computers-list">
                  {devices.slice(0, 3).map((device) => {
                    const runnable = isRunnableDevice(device, session.user.id)
                    const summary = sidebarComputerSummary(
                      device,
                      deviceHealth[device.id],
                      runnable,
                    )
                    const dotState = dotToStatusDotState(summary.dot)
                    return (
                      <li key={device.id} className="sidebar-computer-item">
                        <button
                          type="button"
                          className="sidebar-computer-row"
                          title={
                            summary.clickAction === 'chat'
                              ? `Start a new chat on ${device.name}`
                              : `Open Devices to manage ${device.name}`
                          }
                          onClick={() => {
                            if (summary.clickAction === 'chat') {
                              handleOpenNewChat(device.id)
                            } else {
                              setSelectedDeviceId(device.id)
                              setPane('devices')
                              setNavOpen(false)
                            }
                          }}
                        >
                          <StatusDot state={dotState} size="sm" />
                          <Icon
                            name={device.kind === 'local' ? 'server' : 'laptop'}
                            size={14}
                            className="sidebar-computer-icon"
                          />
                          <span className="sidebar-computer-name">{device.name}</span>
                          <span className={`sidebar-computer-state sidebar-computer-state-${dotState}`}>
                            {summary.label}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                  {devices.length > 3 ? (
                    <li className="sidebar-computer-item">
                      <button
                        type="button"
                        className="sidebar-computer-more"
                        onClick={() => togglePane('devices')}
                      >
                        +{devices.length - 3} more
                      </button>
                    </li>
                  ) : null}
                </ul>
              )}
            </section>
          ) : null}

          <div className="sidebar-footer">
            <div className="sidebar-footer-tools">
              <button
                type="button"
                className={
                  pane === 'settings' && settingsEntrySource === 'settings'
                    ? 'sidebar-footer-btn active'
                    : 'sidebar-footer-btn'
                }
                aria-label="Settings"
                aria-pressed={pane === 'settings' && settingsEntrySource === 'settings'}
                title={
                  devicesLoaded && deviceCounts.hasIssues
                    ? 'Settings (⌘,) — one or more devices need attention'
                    : 'Settings (⌘,)'
                }
                onClick={handleToggleSettings}
              >
                <SettingsIcon />
                <span>Settings</span>
                {devicesLoaded && deviceCounts.hasIssues ? (
                  <StatusDot
                    state="waiting"
                    size="sm"
                    ariaLabel="Attention needed in Settings"
                    className="sidebar-settings-dot"
                  />
                ) : null}
              </button>

              {canOpenAdminShortcut ? (
                <button
                  type="button"
                  className={
                    pane === 'settings' && settingsEntrySource === 'admin'
                      ? 'sidebar-admin-btn active'
                      : 'sidebar-admin-btn'
                  }
                  aria-label="Admin"
                  aria-pressed={pane === 'settings' && settingsEntrySource === 'admin'}
                  title={
                    session.instanceAdmin === true
                      ? 'Admin & Server settings (Remote access, People, Workspace, Instance)'
                      : 'Admin settings (People & Workspace)'
                  }
                  onClick={handleToggleAdmin}
                >
                  <Icon name="shield" size={14} />
                  <span>Admin</span>
                </button>
              ) : null}

              <Popover
                trigger={
                  <button
                    type="button"
                    className="sidebar-util-btn"
                    aria-label="Appearance"
                  >
                    <NavIcon paths={ICON.appearance} />
                  </button>
                }
                side="top"
                align="start"
                ariaLabel="Appearance"
                tooltip="Appearance"
                tooltipSide="top"
                className="popover"
              >
                <AppearanceControls
                  mode={themeState.mode}
                  accent={themeState.accent}
                  onChange={(m, a) => applyTheme(m, a)}
                  compact
                />
              </Popover>

              <DropdownMenu
                side="top"
                align="end"
                ariaLabel="Help and legal"
                trigger={
                  <button
                    type="button"
                    className={pane === 'help' ? 'sidebar-util-btn active' : 'sidebar-util-btn'}
                    aria-label="Help and legal"
                    title="Setup & help, license & terms, keyboard shortcuts"
                  >
                    <NavIcon paths={ICON.help} />
                  </button>
                }
              >
                <DropdownMenuItem onSelect={() => togglePane('help')}>
                  Setup &amp; help
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setLegalViewerOpen(true)}>
                  License &amp; terms
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setShortcutsOpen(true)}>
                  Keyboard shortcuts (?)
                </DropdownMenuItem>
              </DropdownMenu>
            </div>

            <div className="sidebar-account-row">
              <button
                type="button"
                className={
                  pane === 'settings' && settingsInitialTab === 'account'
                    ? 'profile-row active'
                    : 'profile-row'
                }
                aria-label="Account"
                aria-pressed={pane === 'settings' && settingsInitialTab === 'account'}
                onClick={handleToggleAccount}
              >
                <span className="profile-avatar" aria-hidden="true">
                  {session.user.name
                    .split(/\s+/)
                    .map((word) => word[0])
                    .slice(0, 2)
                    .join('')
                    .toUpperCase()}
                </span>
                <span className="profile-meta">
                  <span className="profile-name">{session.user.name}</span>
                  <span className="profile-sub">
                    {session.org.name} · {session.role}
                  </span>
                </span>
              </button>
              <Tooltip content="Log out" side="top">
                <button
                  type="button"
                  className="sidebar-util-btn"
                  aria-label="Log out"
                  onClick={() => void handleLogout()}
                >
                  <NavIcon paths={ICON.logout} />
                </button>
              </Tooltip>
            </div>
          </div>
        </aside>
        ) : null}

        {!popoutMode && !sidebarCollapsed ? (
          <ResizeHandle
            label="Resize workspace sidebar"
            handleProps={sidebarPane.handleProps}
          />
        ) : null}

        <div className="main-col">
          {pane !== null ? (
            <div
              className={
                sidebarCollapsed ? 'pane-nav-bar visible-always' : 'pane-nav-bar'
              }
            >
              <button
                type="button"
                className="chat-topbar-btn"
                aria-label="Open workspace menu"
                onClick={handleOpenSidebar}
              >
                <NavIcon paths={ICON.sidebar} />
              </button>
              <button
                type="button"
                className="ghost small"
                onClick={() => setPane(null)}
              >
                ← Chat
              </button>
            </div>
          ) : null}

          <div className={pane === null ? 'chat-slot' : 'chat-slot chat-slot-hidden'}>
            {selectedConversation ? (
              <Chat
                key={selectedConversation.id}
                conversation={selectedConversation}
                device={
                  devices.find((device) => device.id === selectedConversation.deviceId) ?? null
                }
                deviceHealth={deviceHealth}
                userInitials={userInitials}
                onOpenMemorySettings={() => openSettingsTab('account')}
                projects={projects}
                onRunFinished={() => {
                  setUsageKey((key) => key + 1)
                  void refreshConversations()
                }}
                onAgentChanged={(updated) =>
                  setConversations((current) =>
                    current.map((c) =>
                      c.id === updated.id ? { ...c, harness: updated.harness, model: updated.model } : c,
                    ),
                  )
                }
                onModelChanged={(model) =>
                  handleConversationModelChanged(selectedConversation.id, model)
                }
                onCwdChanged={(cwd) =>
                  handleConversationCwdChanged(selectedConversation.id, cwd)
                }
                onPlanModeChanged={(planMode) =>
                  handleConversationPlanModeChanged(selectedConversation.id, planMode)
                }
                onApprovalModeChanged={(approvalMode) =>
                  handleConversationApprovalModeChanged(selectedConversation.id, approvalMode)
                }
                onComputerUseChanged={(computerUse) =>
                  handleConversationComputerUseChanged(selectedConversation.id, computerUse)
                }
                onBrowserBridgeChanged={(browserBridge) =>
                  handleConversationBrowserBridgeChanged(selectedConversation.id, browserBridge)
                }
                onEnabledMcpServersChanged={(servers) =>
                  handleConversationEnabledMcpsChanged(selectedConversation.id, servers)
                }
                onEnabledConnectorsChanged={(connectors) =>
                  handleConversationEnabledConnectorsChanged(selectedConversation.id, connectors)
                }
                onTitleChanged={(title) =>
                  handleConversationTitleChanged(selectedConversation.id, title)
                }
                onProjectChanged={(projectId) =>
                  handleConversationProjectChanged(selectedConversation.id, projectId)
                }
                onRestoreConversation={(id) => handleRestoreConversation(id)}
                currentUserId={session.user.id}
                orgGovernance={orgGovernance}
                ownDevices={runnableDevices}
                onForked={(conversation) => void handleForkedConversation(conversation)}
                onCloseEphemeral={
                  selectedConversation.ephemeral ? () => void handleCloseEphemeralChat() : undefined
                }
                pendingScreenshotId={pendingScreenshotId}
                onPendingScreenshotConsumed={handlePendingScreenshotConsumed}
                highlightMessageId={highlightMessageId}
                onHighlightConsumed={() => setHighlightMessageId(null)}
                initialDraft={
                  pendingDraft?.conversationId === selectedConversation.id
                    ? pendingDraft
                    : null
                }
                onInitialDraftConsumed={() => setPendingDraft(null)}
                initialWorkspaceTab={
                  pendingWorkspaceTab?.conversationId === selectedConversation.id
                    ? pendingWorkspaceTab.tab
                    : null
                }
                onInitialWorkspaceTabConsumed={() => setPendingWorkspaceTab(null)}
                initialModelId={
                  pendingModelFocus?.conversationId === selectedConversation.id
                    ? pendingModelFocus.artifactId
                    : null
                }
                onInitialModelConsumed={() => setPendingModelFocus(null)}
                sidebarCollapsed={sidebarCollapsed}
                onOpenSidebar={popoutMode ? undefined : handleOpenSidebar}
                popoutMode={popoutMode}
                onPopout={
                  !selectedConversation.ephemeral
                    ? () => void handlePopOutConversation(selectedConversation.id)
                    : undefined
                }
                onExitPopout={popoutMode ? handleExitPopout : undefined}
                onStartNewChatOnDevice={(deviceId) => handleOpenNewChat(deviceId)}
                onOpenDevices={() => setPane('devices')}
                onOpenSubscriptions={canViewAudit ? () => openSettingsTab('providers') : undefined}
                onOpenModels={canViewAudit ? () => openSettingsTab('providers') : undefined}
                onOpenRemoteAccess={
                  session.instanceAdmin === true ? () => openSettingsTab('remote') : undefined
                }
                canManageProviders={canViewAudit}
                canManageRemoteAccess={session.instanceAdmin === true}
                onOpenResearch={() => setPane('research')}
                droppedFolderPath={pendingDroppedFolder}
                onDroppedFolderConsumed={() => setPendingDroppedFolder(null)}
                onDeviceUpdated={(updatedDevice) =>
                  setDevices((current) =>
                    current.map((entry) => (entry.id === updatedDevice.id ? updatedDevice : entry)),
                  )
                }
                terminalAvailable={terminalAvailable}
                filesAvailable={filesAvailable}
                browserAvailable={browserAvailable}
                desktopAvailable={desktopAvailable}
                workspaceToggleTick={workspaceToggleTick}
                autoFocusComposer={pendingFocusConversationId === selectedConversation.id}
                onAutoFocusComposerConsumed={() => setPendingFocusConversationId(null)}
              />
            ) : popoutMode && (loadingData || pendingConversationId !== null) ? (
              <div className="loading">Loading conversation…</div>
            ) : popoutMode ? (
              <div className="popout-empty-wrap">
                <EmptyState
                  title="Conversation unavailable"
                  description="This conversation could not be loaded or may have been archived or deleted."
                  action={
                    <Button variant="primary" size="sm" onClick={handleExitPopout}>
                      Open full workspace
                    </Button>
                  }
                />
              </div>
            ) : (
              <>
                {pendingDroppedFolder ? (
                  <Banner
                    tone="accent"
                    role="status"
                    className="new-chat-folder-banner"
                    action={
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setPendingDroppedFolder(null)}
                      >
                        Dismiss
                      </Button>
                    }
                  >
                    <strong>Folder dropped:</strong>{' '}
                    <code className="chat-folder-drop-path">{pendingDroppedFolder}</code> — open or
                    start a conversation to confirm binding it as the working folder.
                  </Banner>
                ) : null}
                <NewChatCanvas
                key={`${newChatProjectId ?? 'default'}:${newChatPrompt.n}`}
                initialPrompt={newChatPrompt.text}
                currentUserId={session.user.id}
                devices={runnableDevices}
                deviceHealth={deviceHealth}
                selectedDeviceId={selectedDeviceId}
                onSelectDevice={handleSelectDevice}
                projects={projects}
                orgGovernance={orgGovernance}
                orgName={session.org.name}
                canManageDevices={canManageDevices}
                onOpenDevices={handleShowDevices}
                onOpenHelp={() => setPane('help')}
                onOpenFirstRunWizard={() => setFirstRunWizardOpen(true)}
                initialModel={newChatInitialModel}
                onInitialModelConsumed={() => setNewChatInitialModel(null)}
                providersRefreshKey={newChatProvidersRefreshKey}
                onStartChat={handleStartChat}
                sidebarCollapsed={sidebarCollapsed}
                onOpenSidebar={handleOpenSidebar}
                pendingScreenshotId={pendingScreenshotId}
                onPendingScreenshotConsumed={handlePendingScreenshotConsumed}
                initialEphemeral={newChatEphemeral}
                initialProjectId={newChatProjectId}
              />
              </>
            )}
          </div>

          {pane === 'devices' ? (
            <section className="drawer devices-drawer" aria-label="Devices">
              <div className="drawer-header view-header">
                <h2>Devices</h2>
                <div className="drawer-header-actions">
                  <Button variant="ghost" size="sm" onClick={() => setPane(null)}>
                    Close
                  </Button>
                </div>
              </div>
              <div className="devices-body">
                <Devices
                  devices={devices}
                  revealTick={focusDevicesTick}
                  selectedId={selectedDeviceId}
                  onSelect={handleSelectDevice}
                  onCreate={handleAddDevice}
                  canManage={canManageDevices}
                  currentUserId={session.user.id}
                  onChanged={() => void refreshDevices()}
                  onOpenFirstRunWizard={() => setFirstRunWizardOpen(true)}
                  onNewChat={(deviceId) => handleOpenNewChat(deviceId)}
                  onOpenModels={
                    canViewAudit
                      ? () => {
                          setSettingsInitialTab('providers')
                          setPane('settings')
                        }
                      : undefined
                  }
                />
              </div>
            </section>
          ) : null}

          {pane === 'usage' && termsAccepted ? (
            <section className="drawer usage-drawer" aria-label="Usage and quotas">
              <div className="drawer-header view-header">
                <h2>Usage &amp; quotas</h2>
                <div className="drawer-header-actions">
                  <Button variant="ghost" size="sm" onClick={() => setPane(null)}>
                    Close
                  </Button>
                </div>
              </div>
              <div className="usage-body">
                <UsagePanel
                  conversationId={selectedConversationId}
                  refreshKey={usageKey}
                  canManageQuota={canViewAudit}
                />
              </div>
            </section>
          ) : null}

          {pane === 'desktop' && selectedDevice && desktopAvailable ? (
            <DesktopPanel
              key={`desktop-${selectedDevice.id}`}
              device={selectedDevice}
              onClose={() => setPane(null)}
            />
          ) : null}

          {pane === 'workspaces' ? (
            <WorkspacePanel
              onClose={() => setPane(null)}
              canManage={canManageWorkspaces}
              canProvision={canManageWorkspaces}
              currentUserId={session.user.id}
              openErrorCode={openErrorCode ?? undefined}
              onOpenDeviceDesktop={(deviceId) => {
                setSelectedDeviceId(deviceId)
                setPane('desktop')
              }}
            />
          ) : null}

          {pane === 'activity' ? (
            <MissionControl
              onClose={() => setPane(null)}
              onOpenConversation={handleOpenConversation}
            />
          ) : null}

          {pane === 'scheduled' ? (
            <ScheduledTasks
              devices={runnableDevices}
              projects={projects}
              conversations={conversations}
              onClose={() => setPane(null)}
              onOpenConversation={handleOpenConversation}
            />
          ) : null}

          {pane === 'research' ? (
            <ResearchPanel
              devices={runnableDevices}
              projects={projects}
              onClose={() => setPane(null)}
              onOpenConversation={handleOpenConversation}
              onOpenArtifactsLibrary={() => setPane('library')}
            />
          ) : null}

          {pane === 'project' && selectedProjectId
            ? (() => {
                const activeProject = projects.find((p) => p.id === selectedProjectId) ?? null
                if (!activeProject) return null
                return (
                  <ProjectWorkspace
                    project={activeProject}
                    conversations={conversations}
                    selectedConversationId={selectedConversationId}
                    onSelectConversation={handleSelectConversation}
                    onStartNewChatInProject={(projId) => handleOpenNewChat(undefined, false, projId)}
                    onProjectsChanged={() => void refreshProjects()}
                    onConversationsChanged={() => void refreshConversations()}
                    onClose={() => setPane(null)}
                  />
                )
              })()
            : null}

          {pane === 'library' ? (
            <ArtifactLibrary
              onClose={() => setPane(null)}
              onOpenConversation={handleOpenConversation}
              onCreateWithAi={handleCreateArtifactWithAi}
              onEditWithAi={handleEditArtifactWithAi}
              onOpenModel={handleOpenModel}
              currentUserId={session.user.id}
              devices={runnableDevices}
              initialSharedToken={pendingArtifactToken}
              onSharedTokenConsumed={handleSharedTokenConsumed}
              initialArtifactId={pendingArtifactId}
              onInitialArtifactIdConsumed={handleInitialArtifactIdConsumed}
            />
          ) : null}

          {pane === 'search' ? (
            <SearchPanel
              onClose={() => setPane(null)}
              onOpenConversation={handleOpenSearchResult}
            />
          ) : null}

          {pane === 'settings' ? (
            <SettingsPanel
              session={session}
              initialTab={settingsInitialTab}
              onTabChange={setSettingsInitialTab}
              initialWorkspaceTab={settingsInitialWorkspaceTab}
              onClose={() => setPane(null)}
              currentUserId={session.user.id}
              canManageMembers={canViewAudit}
              isInstanceAdmin={session.instanceAdmin === true}
              stagedMcpbFile={pendingMcpbFile}
              onStagedMcpbConsumed={() => setPendingMcpbFile(null)}
              onMakeSkill={() => handleOpenNewChat(undefined, false, null, MAKE_SKILL_PROMPT)}
              availableUpdate={
                desktopUpdate
                  ? {
                      version: desktopUpdate.version,
                      ...(desktopUpdate.notes ? { notes: desktopUpdate.notes } : {}),
                    }
                  : null
              }
              onDesktopUpdateFound={(update) => {
                setDesktopUpdate(update)
                setDesktopUpdateDismissedVersion(null)
              }}
              onSessionChanged={() => void handleSessionChanged()}
              onAccountSessionChanged={(nextSession) =>
                setAuthState({ status: 'authenticated', session: nextSession })
              }
              onSignedOut={() => setAuthState({ status: 'anonymous' })}
            />
          ) : null}

          {pane === 'help' ? (
            <HelpPanel
              onClose={() => setPane(null)}
              onOpenPane={(target) => {
                if (target === 'audit') {
                  setSettingsInitialTab('workspace')
                  setSettingsInitialWorkspaceTab('audit')
                  setPane('settings')
                } else if (target === 'settings') {
                  openSettingsTab(defaultSettingsTab)
                } else {
                  setPane(target)
                }
              }}
              onShowDevices={handleShowDevices}
              canViewAdmin={canViewAudit}
            />
          ) : null}
        </div>
      </div>
      </div>
      {legalCheckError && !legalAcceptance ? (
        <Dialog
          open
          onOpenChange={() => undefined}
          dismissible={false}
          size="sm"
          title="Could not verify terms acceptance"
          description="MoreHelm must verify that you have accepted the current Terms of Use before loading your workspace."
          ariaLabel="Terms verification required"
          footer={
            <>
              <Button variant="ghost" onClick={() => void handleLogout()}>
                Sign out
              </Button>
              <Button variant="primary" onClick={() => setLegalRetryNonce((n) => n + 1)}>
                Retry
              </Button>
            </>
          }
        >
          <Banner tone="danger" role="alert">
            {legalCheckError}
          </Banner>
        </Dialog>
      ) : legalAcceptance && !legalAcceptance.accepted ? (
        <LegalModal
          mode="gate"
          acceptance={legalAcceptance}
          onAccepted={(status) => setLegalAcceptance(status)}
          onLogout={() => void handleLogout()}
        />
      ) : legalViewerOpen ? (
        <LegalModal
          mode="viewer"
          acceptance={legalAcceptance}
          onClose={() => setLegalViewerOpen(false)}
        />
      ) : null}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        conversations={conversations}
        devices={runnableDevices}
        canViewAudit={canViewAudit}
        canViewInstance={session.instanceAdmin === true}
        workspacesEnabled={showWorkspacesNav}
        onNewConversation={() => void handleNewConversationFromPalette()}
        onToggleSidebar={handleToggleSidebar}
        onToggleWorkspacePanel={
          pane === null && selectedConversation ? handleToggleWorkspacePanel : undefined
        }
        onOpenShortcuts={() => setShortcutsOpen(true)}
        onOpenConversation={handleOpenConversation}
        onSelectDevice={handleSelectDevice}
        onOpenPane={(target) => setPane(target)}
        onOpenSettings={(tab) => openSettingsTab(tab)}
      />
      <KeyboardShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
      />
      {termsAccepted ? (
        <FirstRunWizard
          open={firstRunWizardOpen}
          onClose={() => setFirstRunWizardOpen(false)}
          devices={devices}
          orgName={session.org.name}
          canManageOrg={canViewAudit}
          currentUserId={session.user.id}
          onDeviceCreated={(created) => {
            setDevices((current) => [created, ...current.filter((d) => d.id !== created.id)])
            setSelectedDeviceId(created.id)
          }}
          onDevicesChanged={() => {
            void refreshDevices()
          }}
          onComplete={({ deviceId, modelId }) => {
            setFirstRunWizardOpen(false)
            if (modelId) setNewChatInitialModel(modelId)
            setNewChatProvidersRefreshKey((k) => k + 1)
            handleOpenNewChat(deviceId)
          }}
        />
      ) : null}
      </div>
    </TooltipProvider>
  )
}

/**
 * Slim global connection recovery bar shown only while reconnecting after
 * sleep/wake or while offline, with a 1-click "Retry now" action.
 */
function ConnectionRecoveryBanner({
  status,
  attempt,
  onRetry,
}: {
  status: HubConnectionStatus
  attempt: number
  onRetry: () => void
}) {
  if (status === 'connected') return null
  if (status === 'auth_required') {
    return (
      <div
        className="connection-recovery-banner connection-recovery-banner-offline"
        role="alert"
        aria-live="assertive"
      >
        <StatusDot state="waiting" size="sm" pulse={false} />
        <span className="connection-recovery-copy">Your session needs to be refreshed.</span>
        <Button variant="primary" size="sm" onClick={() => window.location.reload()}>
          Reload to sign in
        </Button>
      </div>
    )
  }
  const isOffline = status === 'offline'
  return (
    <div
      className={
        isOffline
          ? 'connection-recovery-banner connection-recovery-banner-offline'
          : 'connection-recovery-banner'
      }
      role="status"
      aria-live="polite"
    >
      <StatusDot state={isOffline ? 'offline' : 'waiting'} size="sm" pulse={!isOffline} />
      <span className="connection-recovery-copy">
        {isOffline
          ? 'You are offline — waiting for network connection.'
          : attempt > 1
            ? `Reconnecting to MoreHelm hub… (attempt ${attempt})`
            : 'Reconnecting to MoreHelm hub…'}
      </span>
      <Button variant="secondary" size="sm" onClick={onRetry}>
        Retry now
      </Button>
    </div>
  )
}

/**
 * "A new version is ready" banner: main.tsx dispatches
 * `morehelm:update-ready` when a new service worker takes over an
 * already-controlled page (a fresh deploy went live). Reloading swaps the
 * running bundle for the new one; dismissing keeps the old bundle until
 * the next navigation.
 */
function UpdateBanner() {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const onReady = () => setVisible(true)
    window.addEventListener('morehelm:update-ready', onReady)
    return () => window.removeEventListener('morehelm:update-ready', onReady)
  }, [])
  if (!visible) return null
  return (
    <div className="update-banner" role="status">
      <span>A new version of MoreHelm is ready.</span>
      <button type="button" className="update-banner-reload" onClick={() => window.location.reload()}>
        Reload
      </button>
      <button
        type="button"
        className="icon-button update-banner-dismiss"
        aria-label="Dismiss update notice"
        onClick={() => setVisible(false)}
      >
        ×
      </button>
    </div>
  )
}

/**
 * The outcome of linking an identity provider account (#36). The
 * callback redirects back here rather than to the login page, because
 * the person is already signed in and would never see that page.
 */
function SsoLinkBanner() {
  const [message, setMessage] = useState<string | null>(() => {
    try {
      const params = new URLSearchParams(window.location.search)
      if (params.get('sso_linked') === '1') {
        return 'Single sign-on is linked to this account. You can sign in through your identity provider from now on.'
      }
      const code = params.get('sso_link_error')
      if (code === null) return null
      if (code === 'sso_identity_conflict') {
        return "That identity provider account couldn't be linked: it's already linked to a different user, or this account already has a different one. Nothing changed."
      }
      if (code === 'sso_invalid_state') {
        return "The single sign-on link didn't finish — the session that started it is gone, or the attempt expired. Start it again from Account settings."
      }
      if (code === 'sso_denied') {
        return 'The identity provider denied or cancelled the link. Nothing changed.'
      }
      return "Single sign-on couldn't be linked. Nothing changed; try again from Account settings."
    } catch {
      return null
    }
  })
  useEffect(() => {
    try {
      const url = new URL(window.location.href)
      if (!url.searchParams.has('sso_linked') && !url.searchParams.has('sso_link_error')) return
      url.searchParams.delete('sso_linked')
      url.searchParams.delete('sso_link_error')
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
    } catch {
      /* history is best-effort */
    }
  }, [])
  if (!message) return null
  return (
    <div className="update-banner" role="status">
      <span>{message}</span>
      <button
        type="button"
        className="icon-button update-banner-dismiss"
        aria-label="Dismiss single sign-on notice"
        onClick={() => setMessage(null)}
      >
        ×
      </button>
    </div>
  )
}

/**
 * Read `?open_error=` left by a failed workspace single-sign-on hand-off.
 *
 * `GET /api/workspaces/:id/open` answers a browser navigation that cannot sign in
 * with a redirect back to the app carrying this code (the same contract OIDC uses
 * for `?sso_error=`). Returns `null` when the parameter is absent (nothing to
 * report) and `''` when it is present without a code — the server contract treats
 * an absent code as a generic open failure.
 */
function readWorkspaceOpenError(): string | null {
  try {
    const params = new URLSearchParams(window.location.search)
    if (!params.has(WORKSPACE_OPEN_ERROR_PARAM)) return null
    return params.get(WORKSPACE_OPEN_ERROR_PARAM)?.trim() ?? ''
  } catch {
    return null
  }
}

/** Remove `open_error` from the address bar so a reload does not repeat the banner. */
function clearWorkspaceOpenErrorParam(): void {
  try {
    const url = new URL(window.location.href)
    if (!url.searchParams.has(WORKSPACE_OPEN_ERROR_PARAM)) return
    url.searchParams.delete(WORKSPACE_OPEN_ERROR_PARAM)
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  } catch {
    /* history is best-effort */
  }
}

/**
 * Read the `?c=<conversationId>` deep link left by a Web Push click-through
 * or a desktop OS notification. Returns null when absent/empty.
 */
function readConversationParam(): string | null {
  try {
    const params = new URLSearchParams(window.location.search)
    const value = params.get('c')?.trim()
    return value ? value : null
  } catch {
    return null
  }
}

function readScreenshotParam(): string | null {
  try {
    const params = new URLSearchParams(window.location.search)
    const value = params.get('screenshot')?.trim()
    return value ? value : null
  } catch {
    return null
  }
}

function clearScreenshotParam(): void {
  try {
    const url = new URL(window.location.href)
    if (!url.searchParams.has('screenshot')) return
    url.searchParams.delete('screenshot')
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  } catch {
    /* history is best-effort */
  }
}

/**
 * Read an artifact share token from the address bar.
 *
 * New links carry it in the fragment (`/#artifact=…`), which the
 * browser never sends, so a token live for weeks doesn't land in a
 * proxy's request line. The query form is still read because links
 * copied before the move are sitting in chats and documents and
 * should keep working until they expire — the same call invites made.
 */
function readArtifactParam(): string | null {
  try {
    const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''))
    const fromFragment = fragment.get('artifact')?.trim()
    if (fromFragment) return fromFragment
    const legacy = new URLSearchParams(window.location.search).get('artifact')?.trim()
    return legacy ? legacy : null
  } catch {
    return null
  }
}

/** Remove the share token, in either form, so a reload doesn't reopen it. */
function clearArtifactParam(): void {
  try {
    const url = new URL(window.location.href)
    const fragment = new URLSearchParams(url.hash.replace(/^#/, ''))
    let changed = false
    if (fragment.has('artifact')) {
      fragment.delete('artifact')
      const rest = fragment.toString()
      url.hash = rest ? `#${rest}` : ''
      changed = true
    }
    if (url.searchParams.has('artifact')) {
      url.searchParams.delete('artifact')
      changed = true
    }
    if (changed) {
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
    }
  } catch {
    /* history is best-effort */
  }
}

/** Remove `c` from the address bar; the shell applies the selection itself. */
function clearConversationParam(): void {
  try {
    const url = new URL(window.location.href)
    if (!url.searchParams.has('c')) return
    url.searchParams.delete('c')
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  } catch {
    /* history is best-effort */
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_ROUTE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/
const SUBSCRIPTION_HARNESSES = new Set<HarnessId>(['claude', 'codex', 'gemini'])

/** Strictly validate the payload of a `morehelm:use-subscription` window event. */
function parseUseSubscriptionDetail(
  detail: unknown,
): { deviceId: string; harness: 'claude' | 'codex' | 'gemini' } | null {
  if (!detail || typeof detail !== 'object') return null
  const rec = detail as Record<string, unknown>
  const deviceId = typeof rec.deviceId === 'string' ? rec.deviceId.trim() : ''
  const harness = typeof rec.harness === 'string' ? rec.harness.trim() : ''
  if (!deviceId || !SUBSCRIPTION_HARNESSES.has(harness as HarnessId)) return null
  return { deviceId, harness: harness as 'claude' | 'codex' | 'gemini' }
}

type ParsedDesktopDeepLink =
  | { kind: 'chat'; id?: string }
  | { kind: 'artifact'; id: string }
  | { kind: 'extensions' }
  | { kind: 'settings'; section?: string }
  | { kind: 'projects'; id?: string }

/** Strictly parse an allowlisted `morehelm://` desktop deep link. */
function parseDesktopDeepLink(rawUrl: string): ParsedDesktopDeepLink | null {
  const trimmed = rawUrl.trim()
  if (!trimmed.startsWith('morehelm://') || trimmed.length > 512) return null
  if (/[\s\x00-\x1f\x7f?#\\]/.test(trimmed) || trimmed.includes('%') || trimmed.includes('..')) {
    return null
  }
  const rest = trimmed.slice('morehelm://'.length)
  const parts = rest.split('/').filter((segment) => segment.length > 0)
  const route = parts[0]?.toLowerCase()
  const param = parts[1]
  if (!route || parts.length > 2) return null
  if (param !== undefined && !SAFE_ROUTE_ID_RE.test(param)) return null

  switch (route) {
    case 'chat':
      return param ? { kind: 'chat', id: param } : { kind: 'chat' }
    case 'artifact':
      return param ? { kind: 'artifact', id: param } : null
    case 'extensions':
      return param ? null : { kind: 'extensions' }
    case 'settings':
      return param ? { kind: 'settings', section: param } : { kind: 'settings' }
    case 'projects':
      return param ? { kind: 'projects', id: param } : { kind: 'projects' }
    default:
      return null
  }
}

/** Decode a desktop `.mcpb` base64 payload into a `File` for McpExtensionsGallery staging. */
function decodeMcpbDetailToFile(detail: DesktopMcpbOpenDetail): File | null {
  try {
    const binary = atob(detail.base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    const safeName = detail.filename.trim() || 'extension.mcpb'
    return new File([bytes], safeName, { type: 'application/octet-stream' })
  } catch {
    return null
  }
}

/** Sort conversations pinned-first (`pinnedAt DESC NULLS LAST, updatedAt DESC`). */
function sortConversationsPinnedFirst(items: Conversation[]): Conversation[] {
  return [...items].sort((a, b) => {
    const aPin = typeof a.pinnedAt === 'string' && a.pinnedAt.trim().length > 0 ? a.pinnedAt : null
    const bPin = typeof b.pinnedAt === 'string' && b.pinnedAt.trim().length > 0 ? b.pinnedAt : null
    if (aPin && !bPin) return -1
    if (!aPin && bPin) return 1
    if (aPin && bPin && aPin !== bPin) {
      const diff = Date.parse(bPin) - Date.parse(aPin)
      if (!Number.isNaN(diff) && diff !== 0) return diff
      return bPin.localeCompare(aPin)
    }
    const aTime = Date.parse(a.updatedAt || a.createdAt) || 0
    const bTime = Date.parse(b.updatedAt || b.createdAt) || 0
    return bTime - aTime
  })
}
