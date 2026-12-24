import { Fragment, useEffect, useRef, useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import type {
  Device,
  DeviceLocalProvider,
  DeviceMcpStatus,
  DeviceProviders,
  DiscoveredModelServer,
  HubOpenTerminalStatus,
  LocalProviderKind,
  McpServer,
  NativeOAuthConnectorProvider,
  ProviderCredential,
  Role,
} from '@overseeker/shared'
import { modelFactsLine, safeHttpUrl } from '@overseeker/shared'
import {
  ApiError,
  DEFAULT_OIDC_SCOPES,
  EMAIL_PRESETS,
  EMAIL_TLS_MODES,
  MAX_AUDIT_RETENTION_DAYS,
  MEMBER_INVITE_ROLES,
  MEMBER_ROLES,
  MEMBER_ROLE_LABELS,
  connectHubOpenTerminal,
  createMember,
  createOrgInvite,
  deleteDeviceLocalProvider,
  deleteMcpServer,
  deleteProviderCredential,
  deliverLocalProviderToDevice,
  deliverMcpServerToDevice,
  deliverProviderCredentialToDevice,
  errorMessage,
  getAdminSystemInfo,
  getDeviceMcpStatus,
  discoverDeviceLocalProvider,
  scanDeviceLocalProviders,
  getDeviceProviders,
  getHubOpenTerminalStatus,
  downloadBackup,
  getTotpStatus,
  getInstanceSettings,
  getOrgOidcSettings,
  getDeviceRegistrationSettings,
  getMemberQuotas,
  getUsageQuota,
  grantInstanceAdmin,
  isOwnedDevice,
  isSsoEnabled,
  listDevices,
  listInstanceAdmins,
  listMembers,
  listOrgInvites,
  listDeviceLocalProviders,
  listMcpServers,
  listProviderCredentials,
  removeDeliveredLocalProvider,
  removeDeliveredMcpServer,
  removeDeliveredProviderCredential,
  checkForUpgrades,
  hubIsHealthy,
  restartHub,
  pullOpenChamberImage,
  removeMember,
  resetMemberPassword,
  resetMemberTotp,
  revokeInstanceAdmin,
  restoreBackup,
  revokeOrgInvite,
  saveMcpServer,
  sendTestEmail,
  setDeviceLocalProvider,
  setProviderCredential,
  transferInstanceAdmin,
  updateInstanceSettings,
  updateMemberRole,
  updateOpenChamberImage,
  updateOrgOidcSettings,
  updateDeviceRegistrationSettings,
  updateMemberQuota,
  updateUsageQuota,
} from '../api.js'
import type {
  AdminSystemInfo,
  CreatedOrgInvite,
  EmailPresetId,
  EmailSettingsPatch,
  EmailTlsMode,
  GroupRoleMapping,
  InstanceAdmin,
  InstanceSettings,
  InstanceSettingsPatch,
  Member,
  OidcSettingsPatch,
  OpenChamberImageSource,
  OrgInvite,
  DeviceRegistrationSettings,
  OrgOidcSettings,
  OrgOidcSettingsPatch,
  SystemDatabase,
  SystemUpdateResult,
  SystemUpdateWorkspace,
  MemberQuotaEntry,
  MemberQuotasResponse,
  UsageQuota,
} from '../api.js'
import {
  Banner,
  ButtonGroup,
  DataTable,
  EmptyState,
  SectionCard,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  Tag,
} from '../ui/index.js'
import { Hint } from './Hint.js'
import { AuditPanel } from './Audit.js'
import { OrgGovernancePanel } from './OrgGovernancePanel.js'
import { OrgSkillsPlugins } from './OrgSkillsPlugins.js'
import { ActivepiecesPanel } from './ActivepiecesPanel.js'
import { OAuthConnectorsPanel } from './OAuthConnectorsPanel.js'
import { SharedModelsPanel, type SharedModelDraft } from './SharedModelsPanel.js'
import { McpImportPanel } from './McpImportPanel.js'
import { McpExtensionsGallery } from './McpExtensionsGallery.js'
import { WebSearchPanel } from './WebSearchPanel.js'
import { ScimProvisioningPanel } from './ScimProvisioningPanel.js'
import { ReauthFields } from './ReauthFields.js'
import {
  DesktopPrefsCard,
  type DesktopShortcutsState,
  type DesktopUpdateCheckResult,
} from './DesktopPrefsCard.js'
import {
  DEFAULT_DESKTOP_SHORTCUTS,
  checkForDesktopUpdates,
  getAutostartEnabled,
  getDesktopShortcuts,
  installDesktopUpdate,
  isOverseekerDesktop,
  resetDesktopShortcuts,
  setAutostartEnabled,
  setDesktopShortcuts,
} from '../desktop-bridge.js'

interface SettingsPanelProps {
  onClose: () => void
  /** Section to open on (the panel remounts per open, so this is per-visit). */
  initialTab?: SettingsTab
  /** Workspace sub-section to open on when {@link initialTab} is `workspace`. */
  initialWorkspaceTab?: WorkspaceTab
  /** Signed-in user id, used to mark "you" and explain why self-removal fails. */
  currentUserId?: string
  /**
   * Whether this account may administer workspace members (owners/admins).
   * False for an instance-admin-only account: the Members tab is hidden and
   * the panel opens on Instance instead. The server still enforces the rule on
   * `/api/members`.
   */
  canManageMembers?: boolean
  /** Optional known instance-admin flag so non-admin desktop sessions skip 403 probes. */
  isInstanceAdmin?: boolean
  /** Pre-staged `.mcpb` bundle opened via Overseeker Desktop OS file handoff. */
  stagedMcpbFile?: File | null
  /** Called once the pre-staged `.mcpb` bundle is approved or dismissed. */
  onStagedMcpbConsumed?: () => void
  /** Signed desktop update detected in the background by the native shell. */
  availableUpdate?: { version: string; notes?: string } | null
  /** Notify App when a manual desktop update check finds a newer signed release. */
  onDesktopUpdateFound?: (update: { version: string; notes: string | null }) => void
  /**
   * Called after a successful role change or member removal so the app can
   * re-fetch `/api/auth/me` — the signed-in account's own role/seat may have
   * changed (e.g. an admin demoted to member, or a self role change).
   */
  onSessionChanged?: () => void
}

/** Top-level sections of the Settings drawer, grouped by purpose. */
export type SettingsTab = 'members' | 'providers' | 'skills' | 'workspace' | 'instance' | 'desktop'

/** Sub-sections of the Workspace group (quota, governance, SSO defaults, SCIM, audit log). */
export type WorkspaceTab = 'quota' | 'governance' | 'sso' | 'scim' | 'audit'

/**
 * Which kind of access we have to the deployment-wide instance settings:
 * - `checking`: the first probe is in flight (no Instance tab yet);
 * - `admin`: this account holds the instance-admin seat;
 * - `denied`: the server answered `403` — the tab is hidden again;
 * - `unavailable`: the probe failed for another reason (old server, network);
 *   the tab stays visible so the user can retry.
 */
type InstanceAccess = 'checking' | 'admin' | 'denied' | 'unavailable'

/** Mirrors of the server's instance-settings limits (see apps/server/src/settings.ts). */
const MAX_ISSUER_LENGTH = 512
const MAX_CLIENT_ID_LENGTH = 256
const MAX_REDIRECT_URI_LENGTH = 512
const MAX_SCOPES_LENGTH = 512
const MAX_ORG_SLUG_LENGTH = 64
const MAX_OPENCHAMBER_IMAGE_LENGTH = 200
const MAX_OPEN_TERMINAL_IMAGE_LENGTH = 200

/** Default image one-click OpenChamber provisioning uses when none is saved. */
const DEFAULT_OPENCHAMBER_IMAGE = 'ghcr.io/openchamber/openchamber:latest'

/** Default image one-click Open Terminal provisioning uses when none is saved. */
const DEFAULT_OPEN_TERMINAL_IMAGE = 'ghcr.io/open-webui/open-terminal:latest'

/** Mirrors of the server's email limits (see apps/server/src/settings.ts). */
const MAX_EMAIL_HOST_LENGTH = 253
const MAX_EMAIL_ADDRESS_LENGTH = 254

/** Keys of the Instance form that can carry a validation message. */
type InstanceFieldKey =
  | 'issuer'
  | 'clientId'
  | 'clientSecret'
  | 'redirectUri'
  | 'scopes'
  | 'defaultOrgSlug'
  | 'autoProvision'
  | 'role'
  | 'emailHost'
  | 'emailPort'
  | 'emailUsername'
  | 'emailPassword'
  | 'emailTls'
  | 'emailFrom'
  | 'auditRetentionDays'
  | 'openchamberImage'
  | 'openTerminalImage'

/** Per-field validation messages shown under the offending input. */
type InstanceFieldErrors = Partial<Record<InstanceFieldKey, string>>

/**
 * Settings drawer with five sections:
 *
 * - **Members** (owners/admins of the org): the pre-existing member
 *   administration surface — list, add with a temporary password, change a
 *   role, remove a membership, reset a password — plus email invitations
 *   (emailed when a provider is configured, otherwise copy/share link). A
 *   plain member never opens this panel and the server refuses `/api/members`
 *   with `403`.
 * - **Providers** (owners/admins): per-device models and stored keys.
 * - **Quota** (owners/admins): the monthly token limit, over the same
 *   `GET/PUT /api/usage/quota` the Usage panel uses.
 * - **SSO** (owners/admins): per-org IdP issuer guard, default role and
 *   group→role mapping for SSO-provisioned members.
 * - **Instance** (the deployment's instance admin — the first account that
 *   registered, *not* an org role): the deployment-wide OIDC/SSO configuration,
 *   email provider, audit retention and the provisioning images, over
 *   `GET/PUT /api/admin/settings`, plus the instance-admin seats. The tab is
 *   only offered once `GET /api/admin/settings` succeeds; another account's
 *   `403` hides it again, so org admins who are not the instance admin never
 *   see the form.
 *
 * The OIDC client secret is write-only: the API reports only whether one is
 * set, the field always renders blank with the "Leave blank to keep"
 * placeholder, and a blank field is omitted from the PUT so the stored secret
 * survives. "SSO enabled/disabled" is derived from the issuer and client id,
 * exactly like the login page's `GET /api/auth/oidc/status`.
 */

/** Stroke glyphs for the Settings section tiles (24x24, monochrome). */
const TILE = {
  key: [
    'm21 2-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4',
  ],
  server: [
    'M3 4a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
    'M3 15a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
    'M7 7h.01',
    'M7 18h.01',
  ],
  lock: [
    'M5 11a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1z',
    'M8 10V7a4 4 0 0 1 8 0v3',
  ],
  layers: ['M12 3 3 8l9 5 9-5z', 'M3 13l9 5 9-5'],
  id: [
    'M3 5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
    'M10.5 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    'M6.5 18c.6-1.8 2.1-2.7 4-2.7s3.4.9 4 2.7',
    'M16.5 9h2',
    'M16.5 13h2',
  ],
  mail: [
    'M3 5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
    'M3 6l9 6 9-6',
  ],
  clipboard: [
    'M9 4h6v3H9z',
    'M9 5H7a1 1 0 0 0-1 1v15a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2',
    'M9 12h6',
    'M9 16h4',
  ],
  activity: ['M3 12h4l3 8 4-16 3 8h4'],
  update: [
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
    'M12 16V8',
    'M8.5 11.5 12 8l3.5 3.5',
  ],
  power: ['M12 3v8', 'M6.3 6.5a8 8 0 1 0 11.4 0'],
  userPlus: [
    'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z',
    'M3 21c.6-3.2 3-5 6-5s5.4 1.8 6 5',
    'M19 8v6',
    'M16 11h6',
  ],
  archive: ['M3 4h18v4H3z', 'M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8', 'M10 12h4'],
  shield: ['M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6z', 'M9.5 12l2 2 3.5-4'],
  chart: ['M3 21h18', 'M7 21v-6', 'M12 21V7', 'M17 21v-10'],
}

/** Uniform accent-tinted monochrome icon tile for Settings section headings. */
function SectionTile({ icon }: { icon: string[] }) {
  return (
    <span className="section-tile" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {icon.map((d) => (
          <path key={d} d={d} />
        ))}
      </svg>
    </span>
  )
}

export function SettingsPanel({
  onClose,
  initialTab,
  initialWorkspaceTab,
  currentUserId,
  canManageMembers = true,
  isInstanceAdmin,
  stagedMcpbFile = null,
  onStagedMcpbConsumed,
  availableUpdate = null,
  onDesktopUpdateFound,
  onSessionChanged,
}: SettingsPanelProps) {
  const desktopApp = isOverseekerDesktop()
  // Open on the requested tab, else the first tab this account can actually
  // use: instance-admin-only accounts have no Members tab, so they land on
  // Instance; non-admin desktop users land on Desktop (or Skills on .mcpb handoff).
  const defaultTab: SettingsTab = canManageMembers
    ? 'members'
    : isInstanceAdmin !== false
      ? 'instance'
      : desktopApp
        ? 'desktop'
        : 'skills'
  const [tab, setTab] = useState<SettingsTab>(initialTab ?? defaultTab)
  useEffect(() => {
    if (initialTab !== undefined) setTab(initialTab)
  }, [initialTab])
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>(initialWorkspaceTab ?? 'quota')
  useEffect(() => {
    if (initialWorkspaceTab !== undefined) setWorkspaceTab(initialWorkspaceTab)
  }, [initialWorkspaceTab])

  // Overseeker Desktop native shell preferences (loaded only inside Tauri).
  const [desktopAutostart, setDesktopAutostart] = useState(false)
  const [desktopShortcuts, setDesktopShortcutsState] = useState<DesktopShortcutsState>(() => ({
    ...DEFAULT_DESKTOP_SHORTCUTS,
  }))
  const [desktopPrefsLoading, setDesktopPrefsLoading] = useState(desktopApp)
  const [desktopPrefsKey, setDesktopPrefsKey] = useState(0)

  useEffect(() => {
    if (!desktopApp) {
      setDesktopPrefsLoading(false)
      return
    }
    let cancelled = false
    setDesktopPrefsLoading(true)
    Promise.all([getAutostartEnabled(), getDesktopShortcuts()])
      .then(([autostart, shortcuts]) => {
        if (cancelled) return
        setDesktopAutostart(autostart)
        setDesktopShortcutsState(shortcuts)
      })
      .catch(() => {
        /* keep current defaults if bridge lookup fails */
      })
      .finally(() => {
        if (!cancelled) setDesktopPrefsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [desktopApp, desktopPrefsKey])

  async function handleToggleDesktopAutostart(nextEnabled: boolean) {
    const saved = await setAutostartEnabled(nextEnabled)
    setDesktopAutostart(saved)
  }

  async function handleSaveDesktopShortcuts(next: { quickEntry: string; screenshot: string }) {
    const saved = await setDesktopShortcuts(next)
    setDesktopShortcutsState(saved)
    return saved
  }

  async function handleResetDesktopShortcuts() {
    const reset = await resetDesktopShortcuts()
    setDesktopShortcutsState(reset)
    return reset
  }

  async function handleCheckDesktopUpdates(): Promise<DesktopUpdateCheckResult> {
    const res = await checkForDesktopUpdates()
    if (res.status === 'available') {
      onDesktopUpdateFound?.({ version: res.version, notes: res.notes ?? null })
      return {
        available: true,
        version: res.version,
        ...(res.notes ? { notes: res.notes } : {}),
      }
    }
    if (res.status === 'up_to_date') {
      return {
        available: false,
        version: res.version,
        message: `Overseeker Desktop v${res.version} is up to date.`,
      }
    }
    return {
      available: false,
      message: 'Desktop update feed is not configured on this hub.',
    }
  }

  // Members tab (unchanged behaviour).
  const [members, setMembers] = useState<Member[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [unavailable, setUnavailable] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)

  // Add-member form.
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [inviteRole, setInviteRole] = useState<Role>('member')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')

  // Per-row role editing (one PATCH at a time) and its inline error.
  const [roleBusyId, setRoleBusyId] = useState<string | null>(null)
  const [roleError, setRoleError] = useState<{ userId: string; message: string } | null>(null)

  // Two-step removal: "Remove" arms the row, "Confirm" actually deletes.
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState('')

  // Two-step account recovery (#35): "Reset" arms the row with the admin's
  // own re-authentication, never a password for the member.
  const [resettingId, setResettingId] = useState<string | null>(null)
  const [resetKind, setResetKind] = useState<'password' | 'totp'>('password')
  const [resetClearTotp, setResetClearTotp] = useState(false)
  const [adminPassword, setAdminPassword] = useState('')
  const [adminTotpCode, setAdminTotpCode] = useState('')
  const [resetBusyId, setResetBusyId] = useState<string | null>(null)
  const [resetError, setResetError] = useState<{ userId: string; message: string } | null>(null)
  const [recoveryLink, setRecoveryLink] = useState<{ label: string; url: string } | null>(null)

  // Instance tab: access probe, settings and its own reload key.
  const [instanceAccess, setInstanceAccess] = useState<InstanceAccess>('checking')
  const [instanceSettings, setInstanceSettings] = useState<InstanceSettings | null>(null)
  const [instanceLoading, setInstanceLoading] = useState(true)
  const [instanceError, setInstanceError] = useState('')
  const [instanceKey, setInstanceKey] = useState(0)

  // Effective runtime info (GET /api/admin/system) is refetched after a save or
  // a header Refresh, so its version/image/host facts follow the same moment as
  // the settings form.
  const [systemKey, setSystemKey] = useState(0)

  // Providers tab: bumped by the header Refresh so the device list, the
  // model catalog and the stored credentials are all refetched together.
  const [providersKey, setProvidersKey] = useState(0)

  // Allows starter hub-connector actions inside Skills & plugins to switch to
  // Providers & models, select an OAuth preset, and scroll straight to it.
  const pendingConnectorNavRef = useRef<{
    section: 'oauth-connectors' | 'activepieces'
    oauthPresetProvider?: NativeOAuthConnectorProvider
  } | null>(null)

  const focusConnectorSection = (
    section: 'oauth-connectors' | 'activepieces',
    oauthPresetProvider?: NativeOAuthConnectorProvider,
  ) => {
    if (section === 'oauth-connectors' && oauthPresetProvider) {
      window.dispatchEvent(
        new CustomEvent('overseeker:select-oauth-preset', { detail: oauthPresetProvider }),
      )
    }
    const id = section === 'activepieces' ? 'activepieces-section' : 'oauth-connectors-section'
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const handleNavigateToConnector = (
    section: 'oauth-connectors' | 'activepieces',
    oauthPresetProvider?: NativeOAuthConnectorProvider,
  ) => {
    if (tab === 'providers') {
      focusConnectorSection(section, oauthPresetProvider)
      return
    }
    pendingConnectorNavRef.current = { section, oauthPresetProvider }
    setTab('providers')
  }

  useEffect(() => {
    if (tab !== 'providers') return
    const pending = pendingConnectorNavRef.current
    if (!pending) return
    pendingConnectorNavRef.current = null
    focusConnectorSection(pending.section, pending.oauthPresetProvider)
  }, [tab])

  // Quota and SSO tabs: bumped by the header Refresh so their sections refetch.
  const [quotaKey, setQuotaKey] = useState(0)
  const [governanceKey, setGovernanceKey] = useState(0)
  const [ssoKey, setSsoKey] = useState(0)
  const [scimKey, setScimKey] = useState(0)

  // Probe the instance-admin seat on open: a 403 is expected for org admins and
  // simply hides the tab, so a non-admin sees the same panel as before.
  useEffect(() => {
    if (isInstanceAdmin === false) {
      setInstanceSettings(null)
      setInstanceAccess('denied')
      setInstanceLoading(false)
      setInstanceError('')
      setTab((current) => {
        if (current !== 'instance') return current
        if (canManageMembers) return 'members'
        return desktopApp ? 'desktop' : 'skills'
      })
      return
    }
    let cancelled = false
    setInstanceLoading(true)
    setInstanceError('')
    getInstanceSettings()
      .then((settings) => {
        if (cancelled) return
        setInstanceSettings(settings)
        setInstanceAccess('admin')
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setInstanceSettings(null)
        if (err instanceof ApiError && err.status === 403) {
          setInstanceAccess('denied')
          // Fall back to Members only when this account may manage members;
          // an instance-admin-only account keeps the Instance tab (it now
          // explains that the seat is no longer available).
          setTab((current) => (current === 'instance' && canManageMembers ? 'members' : current))
        } else {
          setInstanceAccess('unavailable')
          setInstanceError(instanceLoadErrorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setInstanceLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [instanceKey, canManageMembers, isInstanceAdmin, desktopApp])

  useEffect(() => {
    // If this account loses member-management rights while the panel is open
    // (e.g. a self-demotion refreshed through onSessionChanged), leave the now
    // hidden Members tab for Instance (or Desktop on non-admin desktop).
    if (!canManageMembers) {
      setTab((current) => {
        if (current === 'members' || current === 'providers' || current === 'workspace') {
          if (isInstanceAdmin !== false) return 'instance'
          return desktopApp ? 'desktop' : 'skills'
        }
        return current
      })
    }
  }, [canManageMembers, isInstanceAdmin, desktopApp])

  useEffect(() => {
    // `/api/members` is owner/admin-only: an instance-admin-only account has no
    // Members tab, so do not fire a request the server would reject with 403.
    if (!canManageMembers) {
      setMembers(null)
      setUnavailable(false)
      setError('')
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    listMembers()
      .then((rows) => {
        if (cancelled) return
        setMembers(rows)
        setUnavailable(false)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setMembers(null)
        setError(memberErrorMessage(err))
        setUnavailable(isApiUnavailable(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey, canManageMembers])

  const reload = () => setRefreshKey((key) => key + 1)
  const reloadInstance = () => {
    setInstanceKey((key) => key + 1)
    // Keep the effective-runtime panel in step with a manual refresh too.
    setSystemKey((key) => key + 1)
  }

  // The Instance tab only exists for the instance admin. While the probe is in
  // flight (or after a 403) it is hidden, so no admin control flashes for a
  // plain org admin.
  const canSeeInstanceTab = instanceAccess === 'admin' || instanceAccess === 'unavailable'
  const canSeeSkillsTab = canManageMembers || desktopApp || Boolean(stagedMcpbFile)
  const refreshing =
    tab === 'instance'
      ? instanceLoading
      : tab === 'desktop'
        ? desktopPrefsLoading
        : tab === 'providers' || tab === 'workspace' || tab === 'skills'
          ? false
          : loading

  function handleRefresh() {
    if (refreshing) return
    if (tab === 'instance') reloadInstance()
    else if (tab === 'desktop') setDesktopPrefsKey((key) => key + 1)
    else if (tab === 'providers' || tab === 'skills') setProvidersKey((key) => key + 1)
    else if (tab === 'workspace') {
      if (workspaceTab === 'quota') setQuotaKey((key) => key + 1)
      else if (workspaceTab === 'governance') setGovernanceKey((key) => key + 1)
      else if (workspaceTab === 'sso') setSsoKey((key) => key + 1)
      else if (workspaceTab === 'scim') setScimKey((key) => key + 1)
      // The audit panel has its own refresh; nothing to do for it here.
    } else reload()
  }

  async function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return

    const trimmedEmail = email.trim()
    const trimmedName = name.trim()
    if (!trimmedEmail) {
      setFormError('Enter the email address the member will sign in with.')
      return
    }
    if (!trimmedName) {
      setFormError('Enter the member’s name.')
      return
    }
    if (!password) {
      setFormError('Set a temporary password for the member.')
      return
    }

    setBusy(true)
    setNotice('')
    setActionError('')
    setRoleError(null)
    setFormError('')
    try {
      await createMember({ email: trimmedEmail, name: trimmedName, password, role: inviteRole })
      setEmail('')
      setName('')
      setPassword('')
      setInviteRole('member')
      setNotice(
        `Added ${trimmedName} <${trimmedEmail}> as ${MEMBER_ROLE_LABELS[inviteRole]}. Share the temporary password with them directly — it is never shown again.`,
      )
      reload()
    } catch (err: unknown) {
      setFormError(memberActionErrorMessage(err, 'add'))
    } finally {
      setBusy(false)
    }
  }

  /** PATCH one member's role; on failure the select snaps back and the row shows why. */
  async function handleRoleChange(member: Member, nextRole: Role) {
    if (roleBusyId !== null) return
    if (nextRole === member.role) return

    setRoleBusyId(member.userId)
    setRoleError(null)
    setActionError('')
    setNotice('')
    setConfirmingId(null)
    try {
      await updateMemberRole(member.userId, nextRole)
      setNotice(`Changed ${memberLabel(member)} to ${MEMBER_ROLE_LABELS[nextRole]}.`)
      reload()
      // The signed-in account's own role may have changed (including a self
      // role change): re-fetch the session so App re-gates its panes.
      onSessionChanged?.()
    } catch (err: unknown) {
      setRoleError({ userId: member.userId, message: memberActionErrorMessage(err, 'role') })
    } finally {
      setRoleBusyId(null)
    }
  }

  async function handleRemove(member: Member) {
    if (deletingId !== null) return
    setDeletingId(member.userId)
    setActionError('')
    setNotice('')
    setRoleError(null)
    try {
      await removeMember(member.userId)
      setConfirmingId(null)
      setNotice(`Removed ${memberLabel(member)} from the workspace.`)
      reload()
      // A removal can affect the signed-in session (e.g. stale role claims);
      // ask App to re-fetch /api/auth/me.
      onSessionChanged?.()
    } catch (err: unknown) {
      setActionError(memberActionErrorMessage(err, 'remove'))
    } finally {
      setDeletingId(null)
    }
  }

  /**
   * Issue a member recovery (#35). The server emails the link whenever it
   * can; a copyable link comes back only when a surviving factor still gates
   * it, and the notice says which one happened.
   */
  async function handleResetPassword(member: Member) {
    if (resetBusyId !== null) return
    if (!adminPassword && !adminTotpCode.trim()) {
      setResetError({
        userId: member.userId,
        message: 'Enter your own password to confirm this reset.',
      })
      return
    }
    setResetBusyId(member.userId)
    setResetError(null)
    setActionError('')
    setNotice('')
    setRecoveryLink(null)
    try {
      const reauth = { adminPassword, adminTotpCode }
      const result =
        resetKind === 'totp'
          ? await resetMemberTotp(member.userId, reauth)
          : await resetMemberPassword(member.userId, reauth, resetClearTotp)
      setResettingId(null)
      setAdminPassword('')
      setAdminTotpCode('')
      setResetClearTotp(false)
      const what =
        resetKind === 'totp'
          ? 'Two-factor recovery'
          : result.recovery.requiresTotpEnrollment
            ? 'Password and two-factor recovery'
            : 'Password recovery'
      if (result.recovery.recoveryUrl) {
        setRecoveryLink({ label: memberLabel(member), url: result.recovery.recoveryUrl })
        setNotice(
          `${what} started for ${memberLabel(member)}. Their sessions were revoked and they can't sign in until they finish. Give them this link — it also asks for ${
            result.recovery.proof === 'totp'
              ? 'their authenticator code'
              : 'their current password'
          }, so it isn't enough on its own.`,
        )
      } else {
        setNotice(
          `${what} started for ${memberLabel(member)}. The link went only to their email address; their sessions were revoked and they can't sign in until they finish.`,
        )
      }
      reload()
    } catch (err: unknown) {
      setResetError({ userId: member.userId, message: memberActionErrorMessage(err, 'reset') })
    } finally {
      setResetBusyId(null)
    }
  }

  function armReset(member: Member, kind: 'password' | 'totp') {
    setResettingId(member.userId)
    setResetKind(kind)
    setResetClearTotp(false)
    setAdminPassword('')
    setAdminTotpCode('')
    setResetError(null)
    setConfirmingId(null)
    setActionError('')
    setNotice('')
    setRecoveryLink(null)
  }

  /** Instance settings saved: keep the merged view the server echoed back. */
  function handleInstanceSaved(saved: InstanceSettings) {
    setInstanceSettings(saved)
    setInstanceAccess('admin')
    setInstanceError('')
    // A save can change the effective image: refresh the runtime panel with it.
    setSystemKey((key) => key + 1)
  }

  /** The seat was revoked or the session changed: hide the tab, show no admin error. */
  function handleInstanceForbidden() {
    setInstanceAccess('denied')
    setInstanceSettings(null)
    // Fall back to Members only when this account may use it; an
    // instance-admin-only account stays on Instance, which explains the state.
    setTab(canManageMembers ? 'members' : 'instance')
  }

  const addForm = (
    <form className="member-form" onSubmit={handleAdd} aria-label="Add a member">
      <div className="field">
        <label htmlFor="settings-member-email">Email</label>
        <input
          id="settings-member-email"
          type="email"
          placeholder="teammate@example.com"
          value={email}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setEmail(event.target.value)
            setFormError('')
          }}
        />
        <span className="muted small">
          <Hint text="The address the member signs in with; it must be unique in this workspace. SSO matches accounts on the email the provider releases, so keep it accurate.">
            sign-in email
          </Hint>
        </span>
      </div>

      <div className="field">
        <label htmlFor="settings-member-name">Name</label>
        <input
          id="settings-member-name"
          placeholder="Alex Doe"
          value={name}
          autoComplete="off"
          onChange={(event) => {
            setName(event.target.value)
            setFormError('')
          }}
        />
        <span className="muted small">
          <Hint text="Display name in chats, audit entries and the member list. It does not have to match the email.">
            display name
          </Hint>
        </span>
      </div>

      <div className="field">
        <label htmlFor="settings-member-password">Temporary password</label>
        <input
          id="settings-member-password"
          type="password"
          placeholder="Share it with the member"
          value={password}
          autoComplete="new-password"
          spellCheck={false}
          onChange={(event) => {
            setPassword(event.target.value)
            setFormError('')
          }}
        />
        <span className="muted small">
          <Hint text="Set a strong password and hand it over out of band. It is stored hashed, never shown again, and the member can change it after signing in.">
            temporary password
          </Hint>
        </span>
      </div>

      <div className="field">
        <label htmlFor="settings-member-role">Role</label>
        <select
          id="settings-member-role"
          value={inviteRole}
          onChange={(event) => {
            setInviteRole(event.target.value as Role)
            setFormError('')
          }}
        >
          {MEMBER_INVITE_ROLES.map((role) => (
            <option key={role} value={role}>
              {MEMBER_ROLE_LABELS[role]}
            </option>
          ))}
        </select>
        <span className="muted small">
          <Hint text="Owner and admin manage members, audit and workspace links; member only sees their chats, devices and shared workspaces. Give the least privilege the person needs.">
            invited role
          </Hint>
        </span>
      </div>

      {formError ? <div className="error">{formError}</div> : null}

      <div className="member-form-actions">
        <button
          type="submit"
          className="primary"
          disabled={busy || !email.trim() || !name.trim() || !password}
        >
          {busy ? 'Adding…' : 'Add member'}
        </button>
        <span className="muted small">
          Owners and admins manage members; admins can administer the workspace, members cannot.
        </span>
      </div>
    </form>
  )

  const membersContent = (
    <>
      <div className="settings-hint">
        <p>
          <strong>Members</strong> sign in with their email and the{' '}
          <Hint text="Set it in the form below and share it directly; it is stored hashed and never displayed again.">
            temporary password
          </Hint>{' '}
          you set here. Give it to them directly; it is never shown again.
        </p>
        <p>
          <Hint text="Owners and admins manage members, audit and workspace links (and the instance admin also gets the Instance tab). Members only see their chats and devices.">
            Owners and admins
          </Hint>{' '}
          manage members, audit and workspace links. Members only see their chats and devices.
        </p>
      </div>

      {!unavailable ? addForm : null}

      {!unavailable ? <MemberInvitations /> : null}

      {actionError ? (
        <Banner
          tone="danger"
          action={
            <button type="button" className="ghost small" onClick={() => setActionError('')}>
              Dismiss
            </button>
          }
        >
          {actionError}
        </Banner>
      ) : null}

      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      {recoveryLink ? (
        <Banner tone="accent">
          <div className="settings-stack-sm">
            <label htmlFor="settings-recovery-link" className="small">
              <strong>
                Recovery link for {recoveryLink.label} (shown once, expires in a few hours)
              </strong>
            </label>
            <div className="settings-inline-row">
              <input
                id="settings-recovery-link"
                readOnly
                className="settings-mono-input"
                value={recoveryLink.url}
                onFocus={(event) => event.target.select()}
              />
              <ButtonGroup>
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => void navigator.clipboard?.writeText(recoveryLink.url)}
                >
                  Copy
                </button>
                <button type="button" className="ghost small" onClick={() => setRecoveryLink(null)}>
                  Dismiss
                </button>
              </ButtonGroup>
            </div>
          </div>
        </Banner>
      ) : null}

      {error ? (
        <Banner
          tone="danger"
          action={
            !unavailable ? (
              <button type="button" className="ghost small" onClick={reload} disabled={loading}>
                {loading ? 'Retrying…' : 'Try again'}
              </button>
            ) : undefined
          }
        >
          {error}
        </Banner>
      ) : null}

      {!error && members === null ? (
        <p className="empty-hint">{loading ? 'Loading members…' : 'No members.'}</p>
      ) : null}

      {!error && members !== null && members.length === 0 ? (
        <EmptyState
          title="No members yet"
          description="Add a teammate above or create an invitation link below."
        />
      ) : null}

      {!error && members !== null && members.length > 0 ? (
        <DataTable ariaLabel="Workspace members">
          <thead>
            <tr>
              <th scope="col">Email</th>
              <th scope="col">Name</th>
              <th scope="col">Role</th>
              <th scope="col">Created</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => {
              const isMe = Boolean(currentUserId) && member.userId === currentUserId
              const removing = deletingId === member.userId
              const confirming = confirmingId === member.userId
              const changingRole = roleBusyId === member.userId
              return (
                <Fragment key={member.userId}>
                  <tr>
                    <td className="member-email">
                      <span title={member.email || undefined}>{member.email || '—'}</span>
                      {isMe ? (
                        <Tag tone="accent" className="member-you">
                          you
                        </Tag>
                      ) : null}
                    </td>
                    <td className="member-name">{member.name || '—'}</td>
                    <td className="member-role">
                      <select
                        className="member-role-select"
                        aria-label={`Role for ${member.email || member.name || 'this member'}`}
                        value={member.role}
                        disabled={roleBusyId !== null || deletingId !== null}
                        onChange={(event) => {
                          void handleRoleChange(member, event.target.value as Role)
                        }}
                      >
                        {MEMBER_ROLES.map((role) => (
                          <option key={role} value={role}>
                            {MEMBER_ROLE_LABELS[role]}
                          </option>
                        ))}
                      </select>
                      {changingRole ? <span className="member-busy">saving…</span> : null}
                      <Hint text="Changing the role applies immediately. The last owner cannot be demoted, and the server refuses removing yourself." />
                    </td>
                    <td className="member-created" title={member.createdAt || undefined}>
                      {formatCreatedAt(member.createdAt)}
                    </td>
                    <td className="member-actions">
                      {resettingId === member.userId ? (
                        <ButtonGroup align="end" className="member-actions-group">
                          <span className="member-confirm">
                            {resetKind === 'totp' ? 'Reset 2FA?' : 'Reset password?'}
                          </span>
                          <input
                            type="password"
                            className="member-reset-input"
                            placeholder="Your password"
                            aria-label="Your own password"
                            autoComplete="current-password"
                            value={adminPassword}
                            disabled={resetBusyId !== null}
                            onChange={(event) => {
                              setAdminPassword(event.target.value)
                              setResetError(null)
                            }}
                          />
                          <input
                            type="text"
                            className="member-reset-input"
                            placeholder="Your 2FA code (if on)"
                            aria-label="Your own authenticator code, if two-factor authentication is on"
                            autoComplete="one-time-code"
                            value={adminTotpCode}
                            disabled={resetBusyId !== null}
                            onChange={(event) => {
                              setAdminTotpCode(event.target.value)
                              setResetError(null)
                            }}
                          />
                          {resetKind === 'password' && member.totpEnabled ? (
                            <Switch
                              checked={resetClearTotp}
                              disabled={resetBusyId !== null}
                              onCheckedChange={setResetClearTotp}
                              label="Also reset 2FA (link goes to their email only)"
                            />
                          ) : null}
                          <button
                            type="button"
                            className="primary small"
                            disabled={resetBusyId !== null || (!adminPassword && !adminTotpCode.trim())}
                            onClick={() => void handleResetPassword(member)}
                          >
                            {resetBusyId === member.userId ? 'Working…' : 'Start recovery'}
                          </button>
                          <button
                            type="button"
                            className="ghost small"
                            disabled={resetBusyId !== null}
                            onClick={() => {
                              setResettingId(null)
                              setAdminPassword('')
                              setAdminTotpCode('')
                              setResetClearTotp(false)
                              setResetError(null)
                            }}
                          >
                            Cancel
                          </button>
                        </ButtonGroup>
                      ) : confirming ? (
                        <ButtonGroup align="end" className="member-actions-group">
                          <span className="member-confirm">Remove?</span>
                          <button
                            type="button"
                            className="danger small"
                            disabled={removing}
                            onClick={() => void handleRemove(member)}
                          >
                            {removing ? 'Removing…' : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            className="ghost small"
                            disabled={removing}
                            onClick={() => setConfirmingId(null)}
                          >
                            Cancel
                          </button>
                        </ButtonGroup>
                      ) : (
                        <ButtonGroup align="end" className="member-actions-group">
                          <button
                            type="button"
                            className="ghost small"
                            disabled={deletingId !== null || roleBusyId !== null || resetBusyId !== null}
                            title="Start password recovery for this member; they choose the new password themselves"
                            onClick={() => armReset(member, 'password')}
                          >
                            Reset
                          </button>
                          {member.totpEnabled ? (
                            <button
                              type="button"
                              className="ghost small"
                              disabled={deletingId !== null || roleBusyId !== null || resetBusyId !== null}
                              title="Start two-factor recovery; they must enroll a new authenticator before signing in again"
                              onClick={() => armReset(member, 'totp')}
                            >
                              Reset 2FA
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="ghost danger small"
                            disabled={deletingId !== null || roleBusyId !== null}
                            title={
                              isMe
                                ? 'The server refuses removing yourself or the last owner'
                                : 'Remove this member from the workspace'
                            }
                            onClick={() => {
                              setConfirmingId(member.userId)
                              setRoleError(null)
                              setActionError('')
                              setNotice('')
                            }}
                          >
                            Remove
                          </button>
                        </ButtonGroup>
                      )}
                    </td>
                  </tr>
                  {resetError && resetError.userId === member.userId ? (
                    <tr className="member-error-row">
                      <td colSpan={5}>
                        <Banner
                          tone="danger"
                          action={
                            <button
                              type="button"
                              className="ghost small"
                              onClick={() => setResetError(null)}
                            >
                              Dismiss
                            </button>
                          }
                        >
                          {resetError.message}
                        </Banner>
                      </td>
                    </tr>
                  ) : null}
                  {roleError && roleError.userId === member.userId ? (
                    <tr className="member-error-row">
                      <td colSpan={5}>
                        <Banner
                          tone="danger"
                          action={
                            <button
                              type="button"
                              className="ghost small"
                              onClick={() => setRoleError(null)}
                            >
                              Dismiss
                            </button>
                          }
                        >
                          {roleError.message}
                        </Banner>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              )
            })}
          </tbody>
        </DataTable>
      ) : null}
      <DeviceRegistrationSection />
    </>
  )

  const instanceContent = (
    <>
      {instanceAccess === 'checking' ? (
        <p className="empty-hint">Checking instance settings…</p>
      ) : null}

      {instanceAccess === 'denied' ? (
        <div className="settings-state">
          <p className="empty-hint">
            Instance settings are no longer available to this account. Only the deployment’s
            instance admin can view them.
          </p>
        </div>
      ) : null}

      {instanceAccess === 'unavailable' ? (
        <Banner
          tone="danger"
          action={
            <button
              type="button"
              className="ghost small"
              onClick={reloadInstance}
              disabled={instanceLoading}
            >
              {instanceLoading ? 'Retrying…' : 'Try again'}
            </button>
          }
        >
          {instanceError || 'Instance settings are not available on this server yet.'}
        </Banner>
      ) : null}

      {instanceAccess === 'admin' ? (
        instanceSettings ? (
          <>
            <p className="instance-hint muted small">
              <strong>Instance settings</strong> apply to this whole server and are editable only by
              the{' '}
              <Hint text="The first account that registered on this deployment — a server seat, not an org role. Other owner/admin accounts get a 403 and never see this tab.">
                instance admin
              </Hint>
              .
            </p>
            <InstanceSettingsForm
              settings={instanceSettings}
              onSaved={handleInstanceSaved}
              onForbidden={handleInstanceForbidden}
            />
            <InstanceAdminsSection currentUserId={currentUserId} />
            <BackupRestoreSection />
            <InstanceRuntime settings={instanceSettings} refreshKey={systemKey} />
          </>
        ) : instanceLoading ? (
          <p className="empty-hint">Loading instance settings…</p>
        ) : (
          <p className="empty-hint">No instance settings yet.</p>
        )
      ) : null}
    </>
  )

  const settingsBodyRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (settingsBodyRef.current) settingsBodyRef.current.scrollTop = 0
  }, [tab, workspaceTab])

  const headerDetail =
    tab === 'desktop'
      ? 'desktop app preferences'
      : tab === 'instance'
        ? instanceSettings
          ? isSsoEnabled(instanceSettings)
            ? 'instance · SSO enabled'
            : 'instance · SSO disabled'
          : 'server-wide configuration'
        : tab === 'providers'
          ? 'providers & models'
          : tab === 'skills'
            ? canManageMembers
              ? 'org skills, extensions & plugin bundles'
              : 'workspace extensions'
            : tab === 'workspace'
              ? workspaceTab === 'quota'
                ? 'monthly token limit'
                : workspaceTab === 'governance'
                  ? 'workspace governance & SIEM'
                  : workspaceTab === 'sso'
                    ? 'per-org SSO defaults'
                    : workspaceTab === 'scim'
                      ? 'SCIM 2.0 provisioning'
                      : 'workspace audit log'
              : members && members.length > 0
                ? `${members.length} member${members.length === 1 ? '' : 's'}`
                : 'workspace members'

  return (
    <section className="drawer settings-drawer" aria-label="Settings">
      <div className="drawer-header view-header">
        <strong>
          Settings{' '}
          <Hint text="People: who belongs to this workspace and their roles (owners and admins only). Providers & models: each device's models, local endpoints, MCP servers and the stored provider API keys (owners and admins only). Workspace: this workspace's monthly token quota, SSO defaults and audit log. Instance: this server's SSO, audit retention, updates and provisioning images — offered only to the instance admin." />
        </strong>
        <span className="muted small">{headerDetail}</span>
        <Tabs
          value={tab}
          onValueChange={(next) => setTab(next as SettingsTab)}
          className="settings-tabs-root"
        >
          <TabsList className="settings-tabs-list" aria-label="Settings sections">
            {canManageMembers ? (
              <TabsTrigger
                value="members"
                title="Workspace members, roles and invitations"
                onClick={() => setTab('members')}
              >
                People
              </TabsTrigger>
            ) : null}
            {canManageMembers ? (
              <TabsTrigger
                value="providers"
                title="Providers and models per device, local endpoints, MCP servers and stored provider API keys"
                onClick={() => setTab('providers')}
              >
                Providers &amp; models
              </TabsTrigger>
            ) : null}
            {canSeeSkillsTab ? (
              <TabsTrigger
                value="skills"
                title="Workspace extensions, .mcpb bundles, and org-managed SKILL.md skills"
                onClick={() => setTab('skills')}
              >
                Skills &amp; plugins
              </TabsTrigger>
            ) : null}
            {canManageMembers ? (
              <TabsTrigger
                value="workspace"
                title="This workspace's token quota, SSO defaults and audit log"
                onClick={() => setTab('workspace')}
              >
                Workspace
              </TabsTrigger>
            ) : null}
            {canSeeInstanceTab ? (
              <TabsTrigger
                value="instance"
                title="SSO, audit retention and provisioning for this server (instance admin only)"
                onClick={() => setTab('instance')}
              >
                Instance
              </TabsTrigger>
            ) : null}
            {desktopApp ? (
              <TabsTrigger
                value="desktop"
                title="Overseeker Desktop launch behavior, global keyboard shortcuts, and signed updates"
                onClick={() => setTab('desktop')}
              >
                Desktop
              </TabsTrigger>
            ) : null}
          </TabsList>
        </Tabs>
        <span className="spacer" />
        <div className="drawer-header-actions">
          {!(tab === 'workspace' && workspaceTab === 'audit') ? (
            <button
              type="button"
              className="ghost"
              onClick={handleRefresh}
              disabled={refreshing}
              title={
                tab === 'desktop'
                  ? 'Reload desktop app preferences'
                  : tab === 'instance'
                    ? 'Reload the instance settings'
                    : tab === 'providers'
                      ? 'Reload the providers, models and stored keys'
                      : tab === 'skills'
                        ? 'Reload extensions, org skills and plugin bundles'
                        : tab === 'workspace'
                          ? workspaceTab === 'quota'
                            ? 'Reload the quota'
                            : workspaceTab === 'governance'
                              ? 'Reload governance policy'
                              : workspaceTab === 'sso'
                                ? 'Reload the SSO defaults'
                                : workspaceTab === 'scim'
                                  ? 'Reload SCIM tokens and groups'
                                  : 'Reload the member list'
                          : 'Reload the member list'
              }
            >
              {refreshing && (tab === 'instance' ? instanceSettings : members)
                ? 'Refreshing…'
                : 'Refresh'}
            </button>
          ) : null}
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      <div className="settings-body" ref={settingsBodyRef}>
        {tab === 'desktop' && desktopApp ? (
          <DesktopPrefsCard
            autostartEnabled={desktopAutostart}
            loading={desktopPrefsLoading}
            onToggleAutostart={handleToggleDesktopAutostart}
            shortcuts={desktopShortcuts}
            onSaveShortcuts={handleSaveDesktopShortcuts}
            onResetShortcuts={handleResetDesktopShortcuts}
            onCheckUpdates={handleCheckDesktopUpdates}
            onInstallUpdate={() => installDesktopUpdate()}
            availableUpdate={availableUpdate}
          />
        ) : tab === 'skills' && canSeeSkillsTab ? (
          <>
            <McpExtensionsGallery
              currentUserId={currentUserId}
              refreshKey={providersKey}
              canManageAllowlist={canManageMembers}
              stagedMcpbFile={stagedMcpbFile}
              onStagedMcpbConsumed={onStagedMcpbConsumed}
              onNavigateToConnector={handleNavigateToConnector}
              onEnabled={() => setProvidersKey((k) => k + 1)}
            />
            {canManageMembers ? <OrgSkillsPlugins /> : null}
          </>
        ) : tab === 'instance' || (!canManageMembers && !desktopApp) ? (
          instanceContent
        ) : tab === 'providers' && canManageMembers ? (
          <>
            <ProvidersSettings refreshKey={providersKey} currentUserId={currentUserId} />
            <ActivepiecesPanel canManageOrg={Boolean(canManageMembers)} />
            <OAuthConnectorsPanel canManageOrg={Boolean(canManageMembers)} />
            <McpExtensionsGallery
              currentUserId={currentUserId}
              refreshKey={providersKey}
              canManageAllowlist={canManageMembers}
              onNavigateToConnector={handleNavigateToConnector}
              defaultStarterCatalogOpen={false}
              onEnabled={() => setProvidersKey((k) => k + 1)}
            />
            <WebSearchPanel canManageOrg={Boolean(canManageMembers)} />
            {canManageMembers ? (
              <McpImportPanel onImported={() => setProvidersKey((k) => k + 1)} />
            ) : null}
          </>
        ) : tab === 'workspace' && canManageMembers ? (
          <>
            <Tabs
              value={workspaceTab}
              onValueChange={(next) => setWorkspaceTab(next as WorkspaceTab)}
              className="settings-subtabs"
            >
              <TabsList className="settings-subtabs-list" aria-label="Workspace sections">
                <TabsTrigger
                  value="quota"
                  title="Monthly token quota for this workspace"
                  onClick={() => setWorkspaceTab('quota')}
                >
                  Quota
                </TabsTrigger>
                <TabsTrigger
                  value="governance"
                  title="Mandatory org instructions, feature controls, allowed models, retention and SIEM webhooks"
                  onClick={() => setWorkspaceTab('governance')}
                >
                  Governance
                </TabsTrigger>
                <TabsTrigger
                  value="sso"
                  title="Per-org SSO defaults and IdP group-to-role mapping"
                  onClick={() => setWorkspaceTab('sso')}
                >
                  Single sign-on
                </TabsTrigger>
                <TabsTrigger
                  value="scim"
                  title="SCIM 2.0 automated user and group provisioning (Okta, Entra ID, Google Workspace)"
                  onClick={() => setWorkspaceTab('scim')}
                >
                  SCIM 2.0
                </TabsTrigger>
                <TabsTrigger
                  value="audit"
                  title="Workspace audit log (owners and admins)"
                  onClick={() => setWorkspaceTab('audit')}
                >
                  Audit log
                </TabsTrigger>
              </TabsList>
            </Tabs>
            {workspaceTab === 'quota' ? (
              <QuotaSettingsSection refreshKey={quotaKey} />
            ) : workspaceTab === 'governance' ? (
              <OrgGovernancePanel refreshKey={governanceKey} />
            ) : workspaceTab === 'sso' ? (
              <OrgOidcSettingsSection refreshKey={ssoKey} />
            ) : workspaceTab === 'scim' ? (
              <ScimProvisioningPanel refreshKey={scimKey} />
            ) : (
              <AuditPanel embedded onClose={() => setWorkspaceTab('quota')} />
            )}
          </>
        ) : canManageMembers ? (
          membersContent
        ) : desktopApp ? (
          <DesktopPrefsCard
            autostartEnabled={desktopAutostart}
            loading={desktopPrefsLoading}
            onToggleAutostart={handleToggleDesktopAutostart}
            shortcuts={desktopShortcuts}
            onSaveShortcuts={handleSaveDesktopShortcuts}
            onResetShortcuts={handleResetDesktopShortcuts}
            onCheckUpdates={handleCheckDesktopUpdates}
            onInstallUpdate={() => installDesktopUpdate()}
            availableUpdate={availableUpdate}
          />
        ) : (
          instanceContent
        )}
      </div>
    </section>
  )
}

/* ------------------------------------------------------------------------- */
/* Providers & models (Settings → Providers)                               */
/* ------------------------------------------------------------------------- */

interface ProvidersSettingsProps {
  /** Bumped by the header Refresh so devices, models and keys reload together. */
  refreshKey: number
  /** Signed-in user id, used to filter the device picker to owned devices. */
  currentUserId?: string
}

/**
 * Providers & models for owners/admins.
 *
 * The top half lists the selected device's providers and models as its
 * OpenCode agent advertises them (local probe on the hub, `GET /agents` on a
 * remote device), with the device's default model marked. Under the models,
 * the ChatGPT subscription section: the detected sign-in state for a local
 * device (connected / active / not the active login), or the sign-in steps
 * plus a discovery re-check — the sign-in itself always happens on the
 * device, in its own OpenCode. For a remote device it also shows
 * per-provider credential status — whether the hub delivered
 * its key to the device, the device has its own key, or it has none — with
 * Deliver / Remove actions and the `opencode auth login` fallback steps.
 * The bottom half manages the org's stored provider API keys: a key is
 * sealed server-side and never shown again — the list only reports that one
 * is set and which environment variable local runs inject it under. Stored
 * keys apply to local (hub) runs directly; a remote device uses a key only
 * once it has been delivered to it (or its own user configured one). Between
 * the models and the keys, the device's local providers (Ollama / LM Studio
 * / vLLM / custom OpenAI-compatible endpoints): a per-device endpoint whose
 * models join the picker, delivered to a remote device's OpenCode config or
 * handed to local runs through the agent environment. Below that, MCP
 * servers: hub-managed connector definitions (local command or
 * remote URL, sealed where they carry secrets) that can be delivered into a
 * remote device's OpenCode config so its agent can use their tools.
 */
export function ProvidersSettings({ refreshKey, currentUserId }: ProvidersSettingsProps) {
  const [devices, setDevices] = useState<Device[] | null>(null)
  const [devicesError, setDevicesError] = useState('')
  const [deviceId, setDeviceId] = useState('')
  const [providers, setProviders] = useState<DeviceProviders | null>(null)
  const [providersLoading, setProvidersLoading] = useState(false)
  const [providersError, setProvidersError] = useState('')
  const [credentials, setCredentials] = useState<ProviderCredential[] | null>(null)
  const [credentialsError, setCredentialsError] = useState('')
  const [provider, setProvider] = useState('')
  const [envVar, setEnvVar] = useState('')
  const [secret, setSecret] = useState('')
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmingClear, setConfirmingClear] = useState<string | null>(null)
  const [clearing, setClearing] = useState(false)
  const [actionError, setActionError] = useState('')
  const [deliveryBusy, setDeliveryBusy] = useState<string | null>(null)
  const [confirmingRemove, setConfirmingRemove] = useState<string | null>(null)
  /**
   * A delivery/removal the hub refused with 409 because the copy on the
   * device drifted: the prompt offers the hub-wins force retry for
   * exactly that incident (docs/providers-models.md). `retry` re-runs
   * the same operation with force set.
   */
  const [forcePrompt, setForcePrompt] = useState<{
    message: string
    label: string
    retry: () => void
  } | null>(null)
  const [providersRefresh, setProvidersRefresh] = useState(0)
  const [mcpServers, setMcpServers] = useState<McpServer[] | null>(null)
  const [mcpServersError, setMcpServersError] = useState('')
  const [mcpStatus, setMcpStatus] = useState<DeviceMcpStatus[] | null>(null)
  const [mcpStatusError, setMcpStatusError] = useState('')
  const [mcpName, setMcpName] = useState('')
  const [mcpType, setMcpType] = useState<'local' | 'remote'>('local')
  const [mcpCommand, setMcpCommand] = useState('')
  const [mcpUrl, setMcpUrl] = useState('')
  const [mcpEnvText, setMcpEnvText] = useState('')
  const [mcpHeadersText, setMcpHeadersText] = useState('')
  const [mcpEnabled, setMcpEnabled] = useState(true)
  const [editingMcp, setEditingMcp] = useState<string | null>(null)
  const [mcpSaving, setMcpSaving] = useState(false)
  const [mcpFormError, setMcpFormError] = useState('')
  const [mcpBusy, setMcpBusy] = useState<string | null>(null)
  const [confirmingMcpRemove, setConfirmingMcpRemove] = useState<string | null>(null)
  const [confirmingMcpDelete, setConfirmingMcpDelete] = useState<string | null>(null)
  const [localProviders, setLocalProviders] = useState<DeviceLocalProvider[] | null>(null)
  const [localProvidersError, setLocalProvidersError] = useState('')
  const [lpKind, setLpKind] = useState<LocalProviderKind>('ollama')
  const [lpProvider, setLpProvider] = useState('')
  const [lpBaseUrl, setLpBaseUrl] = useState('')
  const [lpModelsText, setLpModelsText] = useState('')
  const [lpApiKey, setLpApiKey] = useState('')
  const [lpClearApiKey, setLpClearApiKey] = useState(false)
  const [lpSaving, setLpSaving] = useState(false)
  const [lpFormError, setLpFormError] = useState('')
  const [lpBusy, setLpBusy] = useState<string | null>(null)
  const [lpDiscovering, setLpDiscovering] = useState<string | null>(null)
  const [lpScanning, setLpScanning] = useState(false)
  const [lpScanError, setLpScanError] = useState('')
  const [lpScanResults, setLpScanResults] = useState<DiscoveredModelServer[] | null>(null)
  const [editingLp, setEditingLp] = useState<string | null>(null)
  const [confirmingLpDelete, setConfirmingLpDelete] = useState<string | null>(null)
  const [confirmingLpRemove, setConfirmingLpRemove] = useState<string | null>(null)
  const [hubTerminal, setHubTerminal] = useState<HubOpenTerminalStatus | null>(null)
  const [hubConnectBusy, setHubConnectBusy] = useState(false)
  const [sharedModelPrefill, setSharedModelPrefill] = useState<SharedModelDraft | null>(null)

  useEffect(() => {
    let cancelled = false
    void getHubOpenTerminalStatus()
      .then((status) => {
        if (!cancelled) setHubTerminal(status)
      })
      .catch(() => {
        if (!cancelled) setHubTerminal(null)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey, providersRefresh])

  async function handleConnectHubFromProviders() {
    if (hubConnectBusy) return
    setHubConnectBusy(true)
    setActionError('')
    try {
      const created = await connectHubOpenTerminal()
      setHubTerminal((prev) =>
        prev
          ? { ...prev, connected: true, deviceId: created.id }
          : { configured: true, connected: true, deviceId: created.id },
      )
      setDevices((prev) => (prev ? [created, ...prev.filter((d) => d.id !== created.id)] : [created]))
      setDeviceId(created.id)
      setNotice(`Connected ${created.name} (open-terminal). You can now scan for model servers below.`)
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      setActionError(errorMessage(err))
    } finally {
      setHubConnectBusy(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    setDevicesError('')
    listDevices()
      .then((rows) => {
        if (cancelled) return
        const owned = rows.filter((device) => isOwnedDevice(device, currentUserId))
        setDevices(owned)
        setDeviceId((current) => {
          if (current && owned.some((device) => device.id === current)) return current
          const preferred =
            owned.find((device) => device.kind === 'open-terminal' && !device.disconnectedAt) ??
            owned[0]
          return preferred?.id ?? ''
        })
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setDevices(null)
          setDevicesError(errorMessage(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey, currentUserId])

  useEffect(() => {
    if (!deviceId) {
      setProviders(null)
      setProvidersError('')
      setProvidersLoading(false)
      return
    }
    let cancelled = false
    setProvidersLoading(true)
    setProvidersError('')
    getDeviceProviders(deviceId)
      .then((listed) => {
        if (!cancelled) setProviders(listed)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setProviders(null)
          setProvidersError(errorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setProvidersLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [deviceId, providersRefresh])

  useEffect(() => {
    let cancelled = false
    setCredentialsError('')
    listProviderCredentials()
      .then((rows) => {
        if (!cancelled) setCredentials(rows)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setCredentials(null)
          setCredentialsError(errorMessage(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  useEffect(() => {
    let cancelled = false
    setMcpServersError('')
    listMcpServers()
      .then((rows) => {
        if (!cancelled) setMcpServers(rows)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setMcpServers(null)
          setMcpServersError(errorMessage(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  useEffect(() => {
    const kind = devices?.find((device) => device.id === deviceId)?.kind
    if (!deviceId || kind !== 'open-terminal') {
      setMcpStatus(null)
      setMcpStatusError('')
      return
    }
    let cancelled = false
    setMcpStatusError('')
    getDeviceMcpStatus(deviceId)
      .then((listed) => {
        if (!cancelled) setMcpStatus(listed.servers)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setMcpStatus(null)
          setMcpStatusError(errorMessage(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [deviceId, providersRefresh])

  useEffect(() => {
    if (!deviceId) {
      setLocalProviders(null)
      setLocalProvidersError('')
      return
    }
    let cancelled = false
    setLocalProvidersError('')
    listDeviceLocalProviders(deviceId)
      .then((rows) => {
        if (!cancelled) setLocalProviders(rows)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLocalProviders(null)
          setLocalProvidersError(errorMessage(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [deviceId, providersRefresh])

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const id = provider.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      setFormError('Enter a provider id (lowercase letters, digits, dashes), e.g. anthropic.')
      return
    }
    if (!secret.trim()) {
      setFormError('Enter the provider API key.')
      return
    }
    const variable = envVar.trim()
    if (variable !== '' && !/^[A-Z][A-Z0-9_]*$/.test(variable)) {
      setFormError('The environment variable must look like ANTHROPIC_API_KEY.')
      return
    }
    setSaving(true)
    setFormError('')
    setNotice('')
    setActionError('')
    try {
      const saved = await setProviderCredential(id, secret.trim(), variable || undefined)
      setSecret('')
      setEnvVar('')
      setProvider('')
      setCredentials((current) => {
        const next = (current ?? []).filter((row) => row.provider !== saved.provider)
        return [...next, saved].sort((a, b) => a.provider.localeCompare(b.provider))
      })
      setNotice(
        `Saved a key for ${saved.provider} (injected as ${saved.envVar} for local runs). It is sealed and never shown again.`,
      )
    } catch (err: unknown) {
      setFormError(credentialActionErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function handleClear(providerId: string) {
    if (clearing) return
    setClearing(true)
    setActionError('')
    setNotice('')
    try {
      await deleteProviderCredential(providerId)
      setConfirmingClear(null)
      setCredentials((current) => (current ?? []).filter((row) => row.provider !== providerId))
      setNotice(`Cleared the stored key for ${providerId}.`)
    } catch (err: unknown) {
      setActionError(credentialActionErrorMessage(err))
    } finally {
      setClearing(false)
    }
  }

  async function handleDeliver(providerId: string, force = false) {
    if (deliveryBusy || !deviceId) return
    setDeliveryBusy(providerId)
    setActionError('')
    setNotice('')
    setForcePrompt(null)
    try {
      const delivered = await deliverProviderCredentialToDevice(deviceId, providerId, force)
      setNotice(
        force
          ? `Forced: the stored key for ${delivered.provider} replaced the copy on ${selectedDevice?.name ?? 'the device'}. Remote runs on it can now use it until it is removed.`
          : `Delivered the stored key for ${delivered.provider} to ${selectedDevice?.name ?? 'the device'}. Remote runs on it can now use it until it is removed.`,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      if (!force && err instanceof ApiError && err.status === 409) {
        setForcePrompt({
          message: err.message,
          label: 'Force delivery',
          retry: () => void handleDeliver(providerId, true),
        })
      } else {
        setActionError(credentialActionErrorMessage(err))
      }
    } finally {
      setDeliveryBusy(null)
    }
  }

  async function handleRemoveDelivery(providerId: string, force = false) {
    if (deliveryBusy || !deviceId) return
    setDeliveryBusy(providerId)
    setActionError('')
    setNotice('')
    setForcePrompt(null)
    try {
      const removed = await removeDeliveredProviderCredential(deviceId, providerId, force)
      setConfirmingRemove(null)
      setNotice(
        removed.removed
          ? `Removed the delivered key for ${providerId} from ${selectedDevice?.name ?? 'the device'}.`
          : `The device no longer held a key for ${providerId}; the delivery record was cleared.`,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      if (!force && err instanceof ApiError && err.status === 409) {
        setForcePrompt({
          message: err.message,
          label: 'Force removal',
          retry: () => void handleRemoveDelivery(providerId, true),
        })
      } else {
        setActionError(credentialActionErrorMessage(err))
      }
    } finally {
      setDeliveryBusy(null)
    }
  }

  function resetLpForm() {
    setEditingLp(null)
    setLpKind('ollama')
    setLpProvider('')
    setLpBaseUrl('')
    setLpModelsText('')
    setLpApiKey('')
    setLpClearApiKey(false)
    setLpFormError('')
  }

  function handleLpEdit(row: DeviceLocalProvider) {
    setEditingLp(row.provider)
    setLpKind(row.kind)
    setLpProvider(row.kind === 'custom' ? row.provider : '')
    setLpBaseUrl(row.baseUrl)
    setLpModelsText(row.models.join('\n'))
    // The key is write-only: the field always starts blank (blank = keep
    // the stored key); clearing is the explicit checkbox below.
    setLpApiKey('')
    setLpClearApiKey(false)
    setLpFormError('')
    setActionError('')
    setNotice('')
  }

  function lpDefaultBaseUrl(kind: LocalProviderKind): string {
    return kind === 'ollama'
      ? 'http://127.0.0.1:11434'
      : kind === 'lmstudio'
        ? 'http://127.0.0.1:1234'
        : kind === 'vllm'
          ? 'http://127.0.0.1:8000'
          : kind === 'unsloth'
            ? 'http://127.0.0.1:8888'
            : 'http://127.0.0.1:8080/v1'
  }

  async function handleLpSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (lpSaving || !deviceId) return
    const kind = lpKind
    const provider = kind === 'custom' ? lpProvider.trim().toLowerCase() : kind
    if (kind === 'custom' && !/^[a-z0-9][a-z0-9-]*$/.test(provider)) {
      setLpFormError('Enter a provider id (lowercase letters, digits, dashes), e.g. llamacpp.')
      return
    }
    const baseUrl = lpBaseUrl.trim() || (kind === 'custom' ? '' : lpDefaultBaseUrl(kind))
    if (!/^https?:\/\//.test(baseUrl)) {
      setLpFormError('Enter the endpoint base URL, e.g. http://127.0.0.1:11434.')
      return
    }
    const models =
      kind === 'custom' || (kind === 'unsloth' && selectedDevice?.kind !== 'local')
        ? lpModelsText
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '')
        : undefined
    // Write-only key semantics: a typed key replaces, the clear checkbox
    // removes, and a blank field leaves the stored key untouched.
    const apiKey =
      lpApiKey.trim() !== '' ? lpApiKey.trim() : lpClearApiKey ? null : undefined
    setLpSaving(true)
    setLpFormError('')
    setNotice('')
    setActionError('')
    try {
      const saved = await setDeviceLocalProvider(deviceId, provider, kind, baseUrl, models, apiKey)
      setLocalProviders((current) => {
        const next = (current ?? []).filter((row) => row.provider !== saved.provider)
        return [...next, saved].sort((a, b) => a.provider.localeCompare(b.provider))
      })
      resetLpForm()
      setNotice(
        selectedDevice?.kind === 'open-terminal'
          ? `Saved the ${saved.provider} endpoint for ${selectedDevice?.name ?? 'the device'}. Deliver it below so its agent can use it.`
          : `Saved the ${saved.provider} endpoint for ${selectedDevice?.name ?? 'the device'}. Its models now appear in the picker.`,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      setLpFormError(localProviderActionErrorMessage(err))
    } finally {
      setLpSaving(false)
    }
  }

  async function handleLpDelete(provider: string) {
    if (lpBusy || !deviceId) return
    setLpBusy(`delete:${provider}`)
    setActionError('')
    setNotice('')
    try {
      await deleteDeviceLocalProvider(deviceId, provider)
      setConfirmingLpDelete(null)
      setLocalProviders((current) => (current ?? []).filter((row) => row.provider !== provider))
      setNotice(`Removed the ${provider} endpoint from ${selectedDevice?.name ?? 'the device'}.`)
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      setActionError(localProviderActionErrorMessage(err))
    } finally {
      setLpBusy(null)
    }
  }

  async function handleLpDeliver(provider: string, force = false) {
    if (lpBusy || !deviceId) return
    setLpBusy(`deliver:${provider}`)
    setActionError('')
    setNotice('')
    setForcePrompt(null)
    try {
      await deliverLocalProviderToDevice(deviceId, provider, force)
      setNotice(
        force
          ? `Forced: the ${provider} endpoint replaced the copy on ${selectedDevice?.name ?? 'the device'}. Remote runs on it can now use it until it is removed.`
          : `Delivered the ${provider} endpoint to ${selectedDevice?.name ?? 'the device'}. Remote runs on it can now use it until it is removed.`,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      if (!force && err instanceof ApiError && err.status === 409) {
        setForcePrompt({
          message: err.message,
          label: 'Force delivery',
          retry: () => void handleLpDeliver(provider, true),
        })
      } else {
        setActionError(localProviderActionErrorMessage(err))
      }
    } finally {
      setLpBusy(null)
    }
  }

  async function handleLpRemoveDelivery(provider: string, force = false) {
    if (lpBusy || !deviceId) return
    setLpBusy(`remove:${provider}`)
    setActionError('')
    setNotice('')
    setForcePrompt(null)
    try {
      const removed = await removeDeliveredLocalProvider(deviceId, provider, force)
      setConfirmingLpRemove(null)
      setNotice(
        removed.removed
          ? `Removed the delivered ${provider} endpoint from ${selectedDevice?.name ?? 'the device'}.`
          : `The device no longer held the ${provider} endpoint; the delivery record was cleared.`,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      if (!force && err instanceof ApiError && err.status === 409) {
        setForcePrompt({
          message: err.message,
          label: 'Force removal',
          retry: () => void handleLpRemoveDelivery(provider, true),
        })
      } else {
        setActionError(localProviderActionErrorMessage(err))
      }
    } finally {
      setLpBusy(null)
    }
  }

  async function handleLpDiscover(provider: string) {
    if (lpDiscovering || !deviceId) return
    const row = (localProviders ?? []).find((candidate) => candidate.provider === provider)
    setLpDiscovering(provider)
    setLpFormError('')
    setActionError('')
    try {
      const probed = await discoverDeviceLocalProvider(deviceId, provider)
      if (probed.error) {
        setLpFormError(probed.error)
      } else if (probed.models.length === 0) {
        setLpFormError('The endpoint answered but lists no models.')
      } else {
        if (row) handleLpEdit(row)
        if (row?.kind === 'custom') {
          setLpModelsText(
            probed.models.map((model) => model.id.split('/').slice(1).join('/')).join('\n'),
          )
        }
        setNotice(
          `Found ${probed.models.length} model${probed.models.length === 1 ? '' : 's'} at ${probed.baseUrl}.`,
        )
      }
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      setLpFormError(localProviderActionErrorMessage(err))
    } finally {
      setLpDiscovering(null)
    }
  }

  async function handleLpScan() {
    if (lpScanning || !deviceId || !selectedDevice) return
    setLpScanning(true)
    setLpScanError('')
    setLpScanResults(null)
    setActionError('')
    try {
      const result = await scanDeviceLocalProviders(deviceId)
      setLpScanResults(result.servers)
      const hostCount = result.hostsChecked ?? 1
      const scopeNote =
        hostCount > 1 ? `across ${hostCount} hosts (hub & network)` : 'on this hub'
      if (result.servers.length === 0) {
        setNotice(
          `Checked ${result.targetsChecked.join(', ')} ${scopeNote} — no model server answered.`,
        )
      } else {
        setNotice(
          `Found ${result.servers.length} model server${result.servers.length === 1 ? '' : 's'} ${scopeNote}. Nothing has been saved yet.`,
        )
      }
    } catch (err: unknown) {
      setLpScanError(localProviderActionErrorMessage(err))
    } finally {
      setLpScanning(false)
    }
  }

  async function handleLpAddScanned(server: DiscoveredModelServer) {
    if (!deviceId || lpBusy !== null) return
    const busyKey = `${server.provider}:${server.baseUrl}`
    setLpBusy(busyKey)
    setLpScanError('')
    setActionError('')
    try {
      const discoveredModels =
        server.kind === 'unsloth' && server.models.length > 0
          ? server.models.map((m) => m.id)
          : undefined
      await setDeviceLocalProvider(
        deviceId,
        server.provider,
        server.kind,
        server.baseUrl,
        discoveredModels,
      )
      setNotice(
        selectedDevice?.kind === 'open-terminal'
          ? `Added ${server.label} (${server.baseUrl}). Click Deliver below to sync it to ${selectedDevice.name}.`
          : `Added ${server.label} (${server.baseUrl}).`,
      )
      setLpScanResults((prev) =>
        prev
          ? prev.filter(
              (item) => !(item.provider === server.provider && item.baseUrl === server.baseUrl),
            )
          : prev,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      setLpScanError(localProviderActionErrorMessage(err))
    } finally {
      setLpBusy(null)
    }
  }

  function resetMcpForm() {
    setEditingMcp(null)
    setMcpName('')
    setMcpType('local')
    setMcpCommand('')
    setMcpUrl('')
    setMcpEnvText('')
    setMcpHeadersText('')
    setMcpEnabled(true)
    setMcpFormError('')
  }

  function handleMcpEdit(row: McpServer) {
    setEditingMcp(row.name)
    setMcpName(row.name)
    setMcpType(row.type)
    setMcpCommand((row.command ?? []).map((word) => (/\s/.test(word) ? `"${word}"` : word)).join(' '))
    setMcpUrl(row.url ?? '')
    setMcpEnvText('')
    setMcpHeadersText('')
    setMcpEnabled(row.enabled)
    setMcpFormError('')
    setActionError('')
    setNotice('')
  }

  async function handleMcpSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (mcpSaving) return
    const name = (editingMcp ?? mcpName).trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      setMcpFormError('Enter a server name (lowercase letters, digits, dashes), e.g. filesystem.')
      return
    }
    const input: {
      type: 'local' | 'remote'
      command?: string[] | null
      url?: string | null
      environment?: Record<string, string> | null
      headers?: Record<string, string> | null
      enabled?: boolean
    } = { type: mcpType, enabled: mcpEnabled }
    if (mcpType === 'local') {
      const words = splitCommandLine(mcpCommand)
      if (words === null || words.length === 0) {
        setMcpFormError(
          'Enter the command that starts the server, e.g. npx -y @modelcontextprotocol/server-filesystem /tmp.',
        )
        return
      }
      input.command = words
      if (mcpEnvText.trim() !== '') {
        const parsed = parseKeyValueLines(mcpEnvText)
        if (parsed === null) {
          setMcpFormError('Environment variables are one KEY=value per line.')
          return
        }
        input.environment = parsed
      }
    } else {
      const url = mcpUrl.trim()
      if (!/^https?:\/\//.test(url)) {
        setMcpFormError('Enter the server URL, e.g. https://example.com/mcp.')
        return
      }
      input.url = url
      if (mcpHeadersText.trim() !== '') {
        const parsed = parseHeaderLines(mcpHeadersText)
        if (parsed === null) {
          setMcpFormError('Headers are one Name: value per line.')
          return
        }
        input.headers = parsed
      }
    }
    setMcpSaving(true)
    setMcpFormError('')
    setNotice('')
    setActionError('')
    try {
      const saved = await saveMcpServer(name, input)
      const wasEditing = editingMcp !== null
      resetMcpForm()
      setMcpServers((current) => {
        const next = (current ?? []).filter((row) => row.name !== saved.name)
        return [...next, saved].sort((a, b) => a.name.localeCompare(b.name))
      })
      setNotice(
        wasEditing
          ? `Updated MCP server ${saved.name}. Deliver it again to push the change to a device.`
          : `Saved MCP server ${saved.name}. Deliver it to a device below to make its agent use it.`,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      setMcpFormError(mcpActionErrorMessage(err))
    } finally {
      setMcpSaving(false)
    }
  }

  async function handleMcpDelete(name: string) {
    if (mcpBusy) return
    setMcpBusy(`delete:${name}`)
    setActionError('')
    setNotice('')
    try {
      await deleteMcpServer(name)
      setConfirmingMcpDelete(null)
      setMcpServers((current) => (current ?? []).filter((row) => row.name !== name))
      setNotice(
        `Deleted the ${name} definition. It stays delivered to any device until removed there.`,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      setActionError(mcpActionErrorMessage(err))
    } finally {
      setMcpBusy(null)
    }
  }

  async function handleMcpDeliver(name: string, force = false) {
    if (mcpBusy || !deviceId) return
    setMcpBusy(`deliver:${name}`)
    setActionError('')
    setNotice('')
    setForcePrompt(null)
    try {
      const delivered = await deliverMcpServerToDevice(deviceId, name, force)
      setNotice(
        force
          ? `Forced: MCP server ${delivered.name} replaced the copy on ${selectedDevice?.name ?? 'the device'}. Its agent can now use it until it is removed.`
          : `Delivered MCP server ${delivered.name} to ${selectedDevice?.name ?? 'the device'}. Its agent can now use it until it is removed.`,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      if (!force && err instanceof ApiError && err.status === 409) {
        setForcePrompt({
          message: err.message,
          label: 'Force delivery',
          retry: () => void handleMcpDeliver(name, true),
        })
      } else {
        setActionError(mcpActionErrorMessage(err))
      }
    } finally {
      setMcpBusy(null)
    }
  }

  async function handleMcpRemoveDelivery(name: string, force = false) {
    if (mcpBusy || !deviceId) return
    setMcpBusy(`remove:${name}`)
    setActionError('')
    setNotice('')
    setForcePrompt(null)
    try {
      const removed = await removeDeliveredMcpServer(deviceId, name, force)
      setConfirmingMcpRemove(null)
      setNotice(
        removed.removed
          ? `Removed MCP server ${name} from ${selectedDevice?.name ?? 'the device'}.`
          : `The device no longer held MCP server ${name}; the delivery record was cleared.`,
      )
      setProvidersRefresh((key) => key + 1)
    } catch (err: unknown) {
      if (!force && err instanceof ApiError && err.status === 409) {
        setForcePrompt({
          message: err.message,
          label: 'Force removal',
          retry: () => void handleMcpRemoveDelivery(name, true),
        })
      } else {
        setActionError(mcpActionErrorMessage(err))
      }
    } finally {
      setMcpBusy(null)
    }
  }

  const selectedDevice = devices?.find((device) => device.id === deviceId) ?? null

  return (
    <>
      <div className="settings-hint">
        <p>
          <strong>Providers &amp; models</strong> come from each device&apos;s own OpenCode:{' '}
          <Hint text="The hub asks the device's agent what it can run — a local probe on the hub, the device's own discovery on a remote machine. A device with no provider key configured offers no models until one is added below (local runs) or with opencode auth login on the device." />
          pick a device to see what it offers, then choose a model in the chat composer.
        </p>
      </div>

      {devicesError ? <Banner tone="danger">{devicesError}</Banner> : null}

      {hubTerminal?.configured && !hubTerminal.connected ? (
        <Banner
          tone="accent"
          action={
            <button
              type="button"
              className="primary small"
              disabled={hubConnectBusy}
              onClick={() => void handleConnectHubFromProviders()}
            >
              {hubConnectBusy ? 'Connecting…' : 'Connect this hub'}
            </button>
          }
        >
          This hub&apos;s Open Terminal ({hubTerminal.name} · <code>{hubTerminal.baseUrl}</code>) is
          running and ready to connect — connect it to scan for Unsloth Studio / Ollama models and
          avoid the disabled local device gate.
        </Banner>
      ) : null}

      <div className="field">
        <label htmlFor="providers-device">Device</label>
        <select
          id="providers-device"
          value={deviceId}
          disabled={!devices || devices.length === 0}
          onChange={(event) => setDeviceId(event.target.value)}
        >
          {!devices || devices.length === 0 ? <option value="">Add a device first</option> : null}
          {(devices ?? []).map((device) => (
            <option key={device.id} value={device.id}>
              {device.name} ({device.kind})
            </option>
          ))}
        </select>
      </div>

      {providersLoading ? <p className="empty-hint">Loading models…</p> : null}

      {providersError ? <Banner tone="danger">{providersError}</Banner> : null}

      {!providersLoading && !providersError && providers ? (
        <>
          {providers.error ? (
            <Banner tone="danger">
              <div className="settings-stack-sm">
                <span>{providers.error}</span>
                <span className="small">
                  A device with no provider key offers no models. Add one below, then deliver it
                  to this device (remote credentials, below) — or run{' '}
                  <code>opencode auth login</code> on the device itself.
                </span>
              </div>
            </Banner>
          ) : null}

          {providers.providers.length === 0 && !providers.error ? (
            <EmptyState
              title="This device offers no models"
              description="Add a provider API key below or configure a local model endpoint for this device."
            />
          ) : null}

          {providers.providers.map((provider) => (
            <div key={provider.id} className="providers-provider">
              <div className="instance-section">
                <span>
                  {provider.name}{' '}
                  <Hint text="Provider as the device's OpenCode reports it; the models beneath it are the ones a conversation on this device can start on." />
                </span>
                {provider.available ? (
                  <Tag tone="ok">available</Tag>
                ) : (
                  <Tag tone="warn">unavailable</Tag>
                )}
              </div>
              {provider.auth?.active === 'chatgpt-subscription' ? (
                <p className="muted small settings-zero-margin">
                  Signed in with a ChatGPT subscription on this device — these models count
                  against the ChatGPT plan, not per-token API billing.
                </p>
              ) : provider.auth?.kinds.includes('chatgpt-subscription') ? (
                <p className="muted small settings-zero-margin">
                  A ChatGPT subscription sign-in exists on this device but is not the active
                  OpenAI login —{' '}
                  {provider.auth?.active === 'external'
                    ? 'an external credential is the active one, and that is what runs use'
                    : 'the device’s API-key login is what runs use'}
                  . See ChatGPT subscription below.
                </p>
              ) : null}
              {provider.error ? (
                <p className="muted small settings-zero-margin">{provider.error}</p>
              ) : null}
              <ul className="providers-models">
                {provider.models.map((model) => (
                  <li key={model.id}>
                    <code>{model.id}</code>
                    <span className="muted small"> — {model.name}</span>
                    {modelFactsLine(model) ? (
                      <span className="muted small"> · {modelFactsLine(model)}</span>
                    ) : null}
                    {providers.defaultModel === model.id ? <Tag tone="accent">default</Tag> : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </>
      ) : null}

      <SharedModelsPanel
        refreshKey={refreshKey}
        prefill={sharedModelPrefill}
        onPrefillConsumed={() => setSharedModelPrefill(null)}
        onChanged={() => setProvidersRefresh((key) => key + 1)}
      />

      {!providersLoading && providers ? (
        <>
          <div className="instance-section">
            <SectionTile icon={TILE.id} />
            <span>
              ChatGPT subscription{' '}
              <Hint text="OpenCode on the device can sign in with a ChatGPT Plus or Pro plan ('Sign in with ChatGPT') and run its models against the plan instead of an OpenAI API key. The sign-in lives in the device's own OpenCode, renews itself there, and is per-machine — Overseeker never copies, stores or sends it, and cannot sign in for you. On this hub's own (local) device Overseeker can see whether the sign-in exists and is the active OpenAI login; on a remote device it cannot inspect sign-ins at all, so it can only guide you and re-check discovery." />
            </span>
            {selectedDevice?.kind === 'local' && providers.chatgpt ? (
              providers.chatgpt.connected && providers.chatgpt.active ? (
                <Tag tone="ok">connected — plan models in use</Tag>
              ) : providers.chatgpt.connected &&
                providers.chatgpt.activeKind === 'chatgpt-subscription' ? (
                <Tag tone="warn">connected — a configured endpoint is in use</Tag>
              ) : providers.chatgpt.connected ? (
                <Tag tone="warn">connected, not the active login</Tag>
              ) : (
                <Tag tone="neutral">not connected</Tag>
              )
            ) : null}
          </div>

          {selectedDevice?.kind === 'local' &&
          providers.chatgpt?.connected &&
          providers.chatgpt.active ? (
            <p className="muted small">
              This device is signed in with ChatGPT and the sign-in is the active OpenAI
              login: the OpenAI models above are the plan&apos;s models, labelled “OpenAI
              (ChatGPT subscription)” in the model picker. Their usage counts against the
              ChatGPT plan, not per-token API billing (token counts are still recorded).
              To change accounts, run <code>opencode auth switch</code> on this machine;
              to sign out, <code>opencode auth logout</code>.
            </p>
          ) : selectedDevice?.kind === 'local' && providers.chatgpt?.connected ? (
            <>
              <p className="muted small">
                {providers.chatgpt.activeKind === 'chatgpt-subscription' ? (
                  <>
                    A ChatGPT sign-in is this device&apos;s active OpenAI login, but the
                    OpenAI provider in the list above is a configured endpoint, so runs use
                    that endpoint rather than the plan. To use the plan instead, remove the
                    configured OpenAI endpoint for this device, then re-check.
                  </>
                ) : providers.chatgpt.activeKind === 'external' ? (
                  <>
                    A ChatGPT sign-in exists on this device, but the device&apos;s active
                    OpenAI login is an external credential, so runs use that — the two are
                    kept distinct, never merged. To use the plan instead, run{' '}
                    <code>opencode auth switch</code> on this machine, pick OpenAI and the
                    ChatGPT account, then re-check.
                  </>
                ) : (
                  <>
                    A ChatGPT sign-in exists on this device, but the device&apos;s OpenAI
                    API-key login is the active one, so runs use the key — the two are kept
                    distinct, never merged. To use the plan instead, run{' '}
                    <code>opencode auth switch</code> on this machine, pick OpenAI and the
                    ChatGPT account, then re-check.
                  </>
                )}
              </p>
              <p>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setProvidersRefresh((key) => key + 1)}
                >
                  Re-check
                </button>
              </p>
            </>
          ) : (
            <>
              <p className="muted small">
                {selectedDevice?.kind === 'local'
                  ? providers.chatgpt
                    ? 'No ChatGPT sign-in was found in this device’s OpenCode. '
                    : 'Overseeker could not read this device’s OpenCode sign-ins just now. '
                  : 'Overseeker cannot see a remote device’s sign-ins — the sign-in happens on the device itself. '}
                To connect a ChatGPT Plus or Pro plan:
              </p>
              <ol className="muted small">
                <li>
                  On the device, run <code>opencode auth login</code> and choose{' '}
                  <strong>OpenAI</strong>.
                </li>
                <li>
                  Choose <strong>Sign in with ChatGPT</strong> and finish in the browser.
                  If the device has no browser, choose the headless ChatGPT sign-in the
                  command offers instead and follow its prompts.
                </li>
                <li>
                  Come back here and choose Re-check — discovery runs again and the
                  plan&apos;s models appear in the list above
                  {selectedDevice?.kind === 'local'
                    ? ', labelled “OpenAI (ChatGPT subscription)”'
                    : ''}
                  .
                </li>
              </ol>
              <p>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setProvidersRefresh((key) => key + 1)}
                >
                  Re-check
                </button>
              </p>
            </>
          )}
        </>
      ) : null}

      {selectedDevice?.kind === 'open-terminal' && !providersLoading && providers ? (
        <>
          <div className="instance-section">
            <SectionTile icon={TILE.lock} />
            <span>
              Remote credentials{' '}
              <Hint text="A delivered key is written into this device's own OpenCode config, so remote runs on it can use it. The key stays on the device until it is removed here, and it is shared by every run on that device — it is not scoped to one conversation. The hub never overwrites a key the device's own user configured. Or use the device's own login instead: on the device, run opencode auth login, pick the provider, and paste its key — the device then offers that provider's models without any delivery from the hub." />
            </span>
          </div>

          {(providers.credentials ?? []).filter((row) => row.hubStored).length === 0 ? (
            <EmptyState
              title="No provider keys stored yet"
              description="Save a provider API key below, then deliver it to this device."
            />
          ) : null}

          {(providers.credentials ?? [])
            .filter((row) => row.hubStored)
            .map((row) => (
              <div key={row.provider} className="settings-item-row">
                <div className="settings-item-title-row">
                  <code>{row.provider}</code>
                  {row.delivered ? (
                    <Tag tone="ok">delivered to this device</Tag>
                  ) : row.deviceModels > 0 ? (
                    <Tag tone="neutral">
                      device has its own key ({row.deviceModels} model
                      {row.deviceModels === 1 ? '' : 's'})
                    </Tag>
                  ) : (
                    <Tag tone="warn">no key on this device</Tag>
                  )}
                </div>
                <ButtonGroup>
                  {row.delivered ? (
                    confirmingRemove === row.provider ? (
                      <>
                        <span className="member-confirm">Remove?</span>
                        <button
                          type="button"
                          className="danger small"
                          disabled={deliveryBusy !== null}
                          onClick={() => void handleRemoveDelivery(row.provider)}
                        >
                          {deliveryBusy === row.provider ? 'Removing…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          className="ghost small"
                          disabled={deliveryBusy !== null}
                          onClick={() => setConfirmingRemove(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ghost danger small"
                        disabled={deliveryBusy !== null}
                        onClick={() => {
                          setConfirmingRemove(row.provider)
                          setActionError('')
                          setNotice('')
                        }}
                      >
                        Remove from device
                      </button>
                    )
                  ) : row.deviceModels > 0 ? null : (
                    <button
                      type="button"
                      className="ghost small"
                      disabled={deliveryBusy !== null}
                      onClick={() => void handleDeliver(row.provider)}
                    >
                      {deliveryBusy === row.provider ? 'Delivering…' : 'Deliver to device'}
                    </button>
                  )}
                </ButtonGroup>
              </div>
            ))}

        </>
      ) : null}

      {selectedDevice?.kind === 'open-terminal' && !providersLoading && providers ? (
        <>
          <div className="instance-section">
            <SectionTile icon={TILE.layers} />
            <span>
              MCP servers{' '}
              <Hint text="A delivered server is written into this device's own OpenCode config (mcp.servers), so remote runs on it can use its tools. The server stays on the device until it is removed here. The hub never overwrites a server the device's own user configured with the same name. Disabling a server, deleting it, or changing its command or URL takes it off every device the hub can reach right away; a device that's off is marked stale with the reason and retried when it reconnects and before its next run. A server whose definition was deleted can still be removed from the device here." />
            </span>
          </div>

          {mcpStatusError ? <Banner tone="danger">{mcpStatusError}</Banner> : null}

          {mcpStatus !== null && mcpStatus.length === 0 ? (
            <EmptyState
              title="No MCP servers defined yet"
              description="Add an MCP server definition below to deliver it to this device."
            />
          ) : null}

          {(mcpStatus ?? []).map((row) => (
            <div key={row.name} className="settings-item-row">
              <div className="settings-item-title-row">
                <code>{row.name}</code>
                <Tag tone="neutral">{row.type}</Tag>
                {row.enabled ? null : <Tag tone="warn">disabled</Tag>}
                {row.delivered ? (
                  row.deliveredEnabled ? (
                    <Tag tone="ok">delivered to this device</Tag>
                  ) : (
                    <Tag tone="warn">delivered (disabled)</Tag>
                  )
                ) : (
                  <Tag tone="warn">not delivered</Tag>
                )}
                {row.definitionDeleted ? <Tag tone="neutral">definition deleted</Tag> : null}
                {row.selected ? <Tag tone="accent">selected for this device</Tag> : null}
                {row.credentialsStale ? (
                  <Tag tone="warn" title={row.credentialsStaleReason}>
                    stale credentials — {row.credentialsStaleReason ?? 'sync this device'}
                  </Tag>
                ) : null}
              </div>
              <ButtonGroup>
                {row.delivered ? (
                  confirmingMcpRemove === row.name ? (
                    <>
                      <span className="member-confirm">Remove?</span>
                      <button
                        type="button"
                        className="danger small"
                        disabled={mcpBusy !== null}
                        onClick={() => void handleMcpRemoveDelivery(row.name)}
                      >
                        {mcpBusy === `remove:${row.name}` ? 'Removing…' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        className="ghost small"
                        disabled={mcpBusy !== null}
                        onClick={() => setConfirmingMcpRemove(null)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="ghost danger small"
                      disabled={mcpBusy !== null}
                      onClick={() => {
                        setConfirmingMcpRemove(row.name)
                        setActionError('')
                        setNotice('')
                      }}
                    >
                      Remove from device
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    className="ghost small"
                    disabled={mcpBusy !== null || row.definitionDeleted || !row.enabled}
                    onClick={() => void handleMcpDeliver(row.name)}
                  >
                    {mcpBusy === `deliver:${row.name}` ? 'Delivering…' : 'Deliver to device'}
                  </button>
                )}
              </ButtonGroup>
            </div>
          ))}

        </>
      ) : null}

      <div className="instance-section">
        <SectionTile icon={TILE.server} />
        <span>
          Local providers{' '}
          <Hint text="A local model endpoint on this device: Ollama, LM Studio, vLLM, or another OpenAI-compatible server. Its models join the picker above. A local run receives the endpoint through the agent environment; a remote device's agent only sees it once it is delivered into that device's OpenCode config. The endpoint is per-device — a loopback address always means that device itself, never the hub." />
        </span>
      </div>

      {localProvidersError ? <Banner tone="danger">{localProvidersError}</Banner> : null}

      {selectedDevice ? (
        <div className="settings-subbox">
          <div className="settings-inline-row">
            <button
              type="button"
              className="secondary"
              disabled={lpScanning || lpBusy !== null}
              onClick={() => void handleLpScan()}
            >
              {lpScanning ? 'Looking for model servers…' : 'Look for model servers'}
            </button>
            <span className="muted small">
              Probes Ollama (11434), LM Studio (1234), vLLM (8000), and Unsloth Studio (8888) on
              this hub, paired devices, and online Tailscale peers only when clicked.
            </span>
          </div>
          {lpScanError ? <Banner tone="danger">{lpScanError}</Banner> : null}
          {lpScanResults && lpScanResults.length > 0 ? (
            <div className="settings-stack-sm">
              {lpScanResults.map((server) => {
                const busyKey = `${server.provider}:${server.baseUrl}`
                const existingSameProvider = (localProviders ?? []).find(
                  (row) => row.provider === server.provider,
                )
                const alreadyAdded = existingSameProvider?.baseUrl === server.baseUrl
                return (
                  <div key={busyKey} className="settings-item-row">
                    <div className="settings-item-main">
                      <div className="settings-item-title-row">
                        <strong>{server.label}</strong>
                        {server.hostLabel ? <Tag>{server.hostLabel}</Tag> : null}
                        <code className="small">{server.baseUrl}</code>
                        <span className="muted small">
                          · {server.models.length} model{server.models.length === 1 ? '' : 's'}
                        </span>
                      </div>
                      {server.models.length > 0 ? (
                        <div className="muted small">
                          {server.models.slice(0, 3).map((m) => (
                            <div key={m.id}>
                              <code>{m.id}</code>
                              {modelFactsLine(m) ? ` — ${modelFactsLine(m)}` : ''}
                            </div>
                          ))}
                          {server.models.length > 3 ? (
                            <div>+{server.models.length - 3} more</div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                    <ButtonGroup>
                      <button
                        type="button"
                        className="primary"
                        disabled={lpBusy !== null || alreadyAdded}
                        onClick={() => void handleLpAddScanned(server)}
                      >
                        {alreadyAdded
                          ? 'Already added'
                          : lpBusy === busyKey
                            ? 'Adding…'
                            : existingSameProvider
                              ? 'Use this URL'
                              : 'Add'}
                      </button>
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => {
                          const prefix = `${server.provider}/`
                          setSharedModelPrefill({
                            slug: server.provider,
                            name: server.hostLabel
                              ? `${server.label} (${server.hostLabel})`
                              : server.label,
                            kind: server.kind,
                            baseUrl: server.baseUrl,
                            models: server.models.map((m) =>
                              m.id.startsWith(prefix) ? m.id.slice(prefix.length) : m.id,
                            ),
                          })
                        }}
                      >
                        Share across workspace
                      </button>
                    </ButtonGroup>
                  </div>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {(localProviders ?? []).length === 0 ? (
        <EmptyState
          title="No local endpoints configured"
          description="Add a local endpoint below. Ollama, LM Studio, and vLLM already serve on their usual loopback ports; configure an endpoint when yours is elsewhere or to add a custom OpenAI-compatible server."
        />
      ) : null}

      {(localProviders ?? []).map((row) => {
        const discovered = (providers?.providers ?? []).find((found) => found.id === row.provider)
        const isRemote = selectedDevice?.kind === 'open-terminal'
        return (
          <div key={row.provider} className="settings-item-row">
            <div className="settings-item-main">
              <div className="settings-item-title-row">
                <code>{row.provider}</code>
                <span className="muted small">
                  {row.kind === 'custom' ? 'custom OpenAI-compatible' : row.kind} ·{' '}
                  <code>{row.baseUrl}</code>
                  {row.models.length > 0
                    ? ` · ${row.models.length} model${row.models.length === 1 ? '' : 's'}`
                    : ''}
                </span>
                {row.hasApiKey ? <Tag tone="ok">API key saved</Tag> : null}
                {isRemote ? (
                  row.delivered ? (
                    row.deliveredStale ? (
                      <Tag tone="warn">delivered (stale — re-deliver)</Tag>
                    ) : (
                      <Tag tone="ok">delivered to this device</Tag>
                    )
                  ) : (
                    <Tag tone="warn">not delivered</Tag>
                  )
                ) : null}
                {discovered && !discovered.available && discovered.error ? (
                  <span className="muted small"> — {discovered.error}</span>
                ) : null}
              </div>
            </div>
            <ButtonGroup>
              <button
                type="button"
                className="ghost small"
                disabled={lpBusy !== null || lpDiscovering !== null}
                onClick={() => handleLpEdit(row)}
              >
                Edit
              </button>
              <button
                type="button"
                className="ghost small"
                onClick={() =>
                  setSharedModelPrefill({
                    slug: row.provider,
                    name: row.provider,
                    kind: row.kind,
                    baseUrl: row.baseUrl,
                    models: row.models,
                  })
                }
              >
                Share across workspace
              </button>
              {!isRemote ? (
                <button
                  type="button"
                  className="ghost small"
                  disabled={lpBusy !== null || lpDiscovering !== null}
                  onClick={() => void handleLpDiscover(row.provider)}
                >
                  {lpDiscovering === row.provider ? 'Discovering…' : 'Discover'}
                </button>
              ) : null}
              {isRemote && row.delivered ? (
                confirmingLpRemove === row.provider ? (
                  <>
                    <span className="member-confirm">Remove?</span>
                    <button
                      type="button"
                      className="danger small"
                      disabled={lpBusy !== null}
                      onClick={() => void handleLpRemoveDelivery(row.provider)}
                    >
                      {lpBusy === `remove:${row.provider}` ? 'Removing…' : 'Confirm'}
                    </button>
                    <button
                      type="button"
                      className="ghost small"
                      disabled={lpBusy !== null}
                      onClick={() => setConfirmingLpRemove(null)}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="ghost danger small"
                    disabled={lpBusy !== null}
                    onClick={() => {
                      setConfirmingLpRemove(row.provider)
                      setActionError('')
                      setNotice('')
                    }}
                  >
                    Remove from device
                  </button>
                )
              ) : isRemote ? (
                <button
                  type="button"
                  className="ghost small"
                  disabled={lpBusy !== null}
                  onClick={() => void handleLpDeliver(row.provider)}
                >
                  {lpBusy === `deliver:${row.provider}` ? 'Delivering…' : 'Deliver to device'}
                </button>
              ) : null}
              {confirmingLpDelete === row.provider ? (
                <>
                  <span className="member-confirm">Delete?</span>
                  <button
                    type="button"
                    className="danger small"
                    disabled={lpBusy !== null}
                    onClick={() => void handleLpDelete(row.provider)}
                  >
                    {lpBusy === `delete:${row.provider}` ? 'Deleting…' : 'Confirm'}
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    disabled={lpBusy !== null}
                    onClick={() => setConfirmingLpDelete(null)}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="ghost danger small"
                  disabled={lpBusy !== null || (isRemote && row.delivered)}
                  title={
                    isRemote && row.delivered
                      ? 'Remove the delivery from the device first'
                      : undefined
                  }
                  onClick={() => {
                    setConfirmingLpDelete(row.provider)
                    setActionError('')
                    setNotice('')
                  }}
                >
                  Delete
                </button>
              )}
            </ButtonGroup>
          </div>
        )
      })}

      <form
        className="member-form"
        onSubmit={handleLpSave}
        aria-label="Save a local provider endpoint"
      >
        <div className="field">
          <label htmlFor="lp-kind">Kind</label>
          <select
            id="lp-kind"
            value={lpKind}
            onChange={(event) => {
              setLpKind(event.target.value as LocalProviderKind)
              setLpFormError('')
            }}
          >
            <option value="ollama">Ollama</option>
            <option value="lmstudio">LM Studio</option>
            <option value="vllm">vLLM</option>
            <option value="unsloth">Unsloth Studio</option>
            <option value="custom">Custom OpenAI-compatible</option>
          </select>
        </div>
        {lpKind === 'custom' ? (
          <div className="field">
            <label htmlFor="lp-provider">Provider id</label>
            <input
              id="lp-provider"
              value={lpProvider}
              placeholder="llamacpp"
              autoComplete="off"
              spellCheck={false}
              disabled={editingLp !== null}
              onChange={(event) => setLpProvider(event.target.value)}
            />
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="lp-base-url">
            Base URL{' '}
            <Hint
              text={
                lpKind === 'custom'
                  ? 'The OpenAI-compatible root, e.g. http://127.0.0.1:8080/v1. Its models are listed below.'
                  : lpKind === 'unsloth'
                    ? 'Where Unsloth Studio serves on this device. Leave blank for the usual http://127.0.0.1:8888. Models are discovered live on local devices; tools always run on your device, never on Studio.'
                    : `Where ${lpKind === 'ollama' ? 'Ollama' : lpKind === 'lmstudio' ? 'LM Studio' : 'vLLM'} serves on this device. Leave blank for the usual ${lpDefaultBaseUrl(lpKind)}.`}
            />
          </label>
          <input
            id="lp-base-url"
            value={lpBaseUrl}
            placeholder={lpDefaultBaseUrl(lpKind)}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setLpBaseUrl(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="lp-api-key">
            API key (optional){' '}
            <Hint text="For endpoints that require a Bearer key (e.g. an auth-protected OpenAI-compatible endpoint). Sealed on the hub and never shown again; it is sent to the endpoint for discovery and runs." />
          </label>
          <input
            id="lp-api-key"
            type="password"
            value={lpApiKey}
            placeholder={
              editingLp !== null &&
              (localProviders ?? []).find((row) => row.provider === editingLp)?.hasApiKey
                ? 'Saved — leave blank to keep it'
                : 'Only if the endpoint requires one'
            }
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setLpApiKey(event.target.value)}
          />
          {editingLp !== null &&
          (localProviders ?? []).find((row) => row.provider === editingLp)?.hasApiKey ? (
            <label className="small">
              <input
                className="native-check"
                type="checkbox"
                checked={lpClearApiKey}
                disabled={lpApiKey.trim() !== ''}
                onChange={(event) => setLpClearApiKey(event.target.checked)}
              />{' '}
              Remove the saved API key
            </label>
          ) : null}
        </div>
        {lpKind === 'custom' || (lpKind === 'unsloth' && selectedDevice?.kind !== 'local') ? (
          <div className="field">
            <label htmlFor="lp-models">
              Models (one per line){' '}
              <Hint
                text={
                  selectedDevice?.kind === 'local'
                    ? 'Save the endpoint, then Discover (above) to fill this list from the endpoint.'
                    : 'The endpoint lives on the device, so the hub cannot probe it — enter the model ids it serves.'
                }
              />
            </label>
            <textarea
              id="lp-models"
              value={lpModelsText}
              rows={3}
              placeholder={'qwen3-coder\nllama-3.1-8b'}
              spellCheck={false}
              onChange={(event) => setLpModelsText(event.target.value)}
            />
          </div>
        ) : null}
        {lpFormError ? (
          <div className="error" role="alert">
            {lpFormError}
          </div>
        ) : null}
        <div className="member-form-actions">
          <button type="submit" className="primary small" disabled={lpSaving || !deviceId}>
            {lpSaving ? 'Saving…' : editingLp ? 'Save endpoint' : 'Add endpoint'}
          </button>{' '}
          {editingLp ? (
            <button type="button" className="ghost small" onClick={resetLpForm}>
              Cancel edit
            </button>
          ) : null}
        </div>
      </form>

      <div className="instance-section">
        <SectionTile icon={TILE.key} />
        <span>
          Provider API keys{' '}
          <Hint
            text={
              'Stored sealed on the hub with INSTANCE_SECRET_KEY: injected into local (hub) agent runs, and delivered to a remote device’s OpenCode config on request. A key is never shown again — not here, not in the audit log. A remote device without a delivered key keeps using the credentials its own user configured with opencode auth login.' +
              (selectedDevice?.kind === 'open-terminal'
                ? ' This is a remote device: a key stored here changes what it offers only once it has been delivered to it.'
                : '')
            }
          />
        </span>
      </div>

      {credentialsError ? <Banner tone="danger">{credentialsError}</Banner> : null}

      {credentials !== null && credentials.length === 0 ? (
        <EmptyState
          title="No provider keys stored yet"
          description="Save a provider API key below to inject into local runs or deliver to remote devices."
        />
      ) : null}

      {credentials !== null && credentials.length > 0 ? (
        <DataTable ariaLabel="Stored provider API keys">
          <thead>
            <tr>
              <th scope="col">Provider</th>
              <th scope="col">Environment variable</th>
              <th scope="col">Updated</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {credentials.map((row) => (
              <tr key={row.provider}>
                <td>{row.provider}</td>
                <td>
                  <code>{row.envVar}</code>
                </td>
                <td className="member-created" title={row.updatedAt || undefined}>
                  {formatCreatedAt(row.updatedAt)}
                </td>
                <td className="member-actions">
                  <ButtonGroup align="end" className="member-actions-group">
                    {confirmingClear === row.provider ? (
                      <>
                        <span className="member-confirm">Clear?</span>
                        <button
                          type="button"
                          className="danger small"
                          disabled={clearing}
                          onClick={() => void handleClear(row.provider)}
                        >
                          {clearing ? 'Clearing…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          className="ghost small"
                          disabled={clearing}
                          onClick={() => setConfirmingClear(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ghost danger small"
                        disabled={clearing}
                        onClick={() => {
                          setConfirmingClear(row.provider)
                          setActionError('')
                          setNotice('')
                        }}
                      >
                        Clear
                      </button>
                    )}
                  </ButtonGroup>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      ) : null}

      {actionError ? (
        <Banner
          tone="danger"
          action={
            <button type="button" className="ghost small" onClick={() => setActionError('')}>
              Dismiss
            </button>
          }
        >
          {actionError}
        </Banner>
      ) : null}

      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      {forcePrompt ? (
        <Banner
          tone="warn"
          role="alert"
          action={
            <ButtonGroup>
              <button type="button" className="danger small" onClick={forcePrompt.retry}>
                {forcePrompt.label}
              </button>
              <button type="button" className="ghost small" onClick={() => setForcePrompt(null)}>
                Cancel
              </button>
            </ButtonGroup>
          }
        >
          {forcePrompt.message}
        </Banner>
      ) : null}

      <form className="member-form" onSubmit={handleSave} aria-label="Store a provider API key">
        <div className="field">
          <label htmlFor="providers-provider">Provider</label>
          <input
            id="providers-provider"
            placeholder="anthropic"
            value={provider}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setProvider(event.target.value)
              setFormError('')
            }}
          />
          <span className="muted small">
            <Hint text="The provider id OpenCode uses: anthropic, openai, google, openrouter, mistral, xai, deepseek, groq and the rest. Saving over an existing provider replaces its key." />
          </span>
        </div>

        <div className="field">
          <label htmlFor="providers-env-var">Environment variable (optional)</label>
          <input
            id="providers-env-var"
            placeholder="ANTHROPIC_API_KEY"
            value={envVar}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setEnvVar(event.target.value)
              setFormError('')
            }}
          />
          <span className="muted small">
            <Hint text="Local runs inject the key under this variable. Leave blank for the provider's usual one (ANTHROPIC_API_KEY for anthropic, OPENAI_API_KEY for openai, …)." />
          </span>
        </div>

        <div className="field">
          <label htmlFor="providers-secret">API key</label>
          <input
            id="providers-secret"
            type="password"
            placeholder="sk-ant-…"
            value={secret}
            autoComplete="new-password"
            spellCheck={false}
            onChange={(event) => {
              setSecret(event.target.value)
              setFormError('')
            }}
          />
          <span className="muted small">
            <Hint text="Write-only: sealed on the hub and never shown again. Saving over an existing provider replaces its key." />
          </span>
        </div>

        {formError ? <div className="error">{formError}</div> : null}

        <div className="member-form-actions">
          <button type="submit" className="primary" disabled={saving || !provider.trim() || !secret.trim()}>
            {saving ? 'Saving…' : 'Save key'}
          </button>
          <span className="muted small">Owners and admins only.</span>
        </div>
      </form>

      <div className="instance-section">
        <SectionTile icon={TILE.layers} />
        <span>
          MCP servers{' '}
          <Hint text="MCP servers add tools to the agent. A local server runs a command on the device; a remote server is reached over HTTP. Environment variables and headers are sealed on the hub and never shown again — deliver the server to a device from the MCP servers section above to make its agent use it." />
        </span>
      </div>

      <p className="instance-hint muted small">
        A definition is org-wide: deliver it to each remote device that should run it. Secrets
        in it (environment variables, headers) are sealed with{' '}
        <code>INSTANCE_SECRET_KEY</code> and never shown again — not here, not in the audit log.
      </p>

      {mcpServersError ? <Banner tone="danger">{mcpServersError}</Banner> : null}

      {mcpServers !== null && mcpServers.length === 0 ? (
        <EmptyState
          title="No MCP servers defined yet"
          description="Register a local or remote MCP server below to make its tools available to workspace devices."
        />
      ) : null}

      {mcpServers !== null && mcpServers.length > 0 ? (
        <DataTable ariaLabel="MCP server definitions">
          <thead>
            <tr>
              <th scope="col">Server</th>
              <th scope="col">Type</th>
              <th scope="col">Command / URL</th>
              <th scope="col">Enabled</th>
              <th scope="col">Secrets stored</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {mcpServers.map((row) => (
              <tr key={row.name}>
                <td>{row.name}</td>
                <td>
                  <Tag tone="neutral">{row.type}</Tag>
                </td>
                <td>
                  <code>
                    {row.type === 'local' ? (row.command ?? []).join(' ') : (row.url ?? '')}
                  </code>
                </td>
                <td>
                  <Tag tone={row.enabled ? 'ok' : 'warn'}>{row.enabled ? 'yes' : 'no'}</Tag>
                </td>
                <td>
                  {row.hasEnvironment ? 'environment' : ''}
                  {row.hasEnvironment && row.hasHeaders ? ', ' : ''}
                  {row.hasHeaders ? 'headers' : ''}
                  {!row.hasEnvironment && !row.hasHeaders ? '—' : ''}
                </td>
                <td className="member-actions">
                  <ButtonGroup align="end" className="member-actions-group">
                    <button
                      type="button"
                      className="ghost small"
                      disabled={mcpBusy !== null}
                      onClick={() => handleMcpEdit(row)}
                    >
                      Edit
                    </button>
                    {confirmingMcpDelete === row.name ? (
                      <>
                        <span className="member-confirm">Delete?</span>
                        <button
                          type="button"
                          className="danger small"
                          disabled={mcpBusy !== null}
                          onClick={() => void handleMcpDelete(row.name)}
                        >
                          {mcpBusy === `delete:${row.name}` ? 'Deleting…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          className="ghost small"
                          disabled={mcpBusy !== null}
                          onClick={() => setConfirmingMcpDelete(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ghost danger small"
                        disabled={mcpBusy !== null}
                        onClick={() => {
                          setConfirmingMcpDelete(row.name)
                          setActionError('')
                          setNotice('')
                        }}
                      >
                        Delete
                      </button>
                    )}
                  </ButtonGroup>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      ) : null}

      <form className="member-form" onSubmit={handleMcpSave} aria-label="Save an MCP server">
        <div className="field">
          <label htmlFor="mcp-name">Server name</label>
          <input
            id="mcp-name"
            placeholder="filesystem"
            value={editingMcp ?? mcpName}
            disabled={editingMcp !== null}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setMcpName(event.target.value)
              setMcpFormError('')
            }}
          />
          <span className="muted small">
            <Hint text="The name OpenCode uses for the server (mcp.servers.<name>). Lowercase letters, digits, dashes. The name cannot be changed once saved — delete and recreate it instead." />
          </span>
        </div>

        <div className="field">
          <label htmlFor="mcp-type">Type</label>
          <select
            id="mcp-type"
            value={mcpType}
            disabled={editingMcp !== null}
            onChange={(event) => {
              setMcpType(event.target.value === 'remote' ? 'remote' : 'local')
              setMcpFormError('')
            }}
          >
            <option value="local">Local (command)</option>
            <option value="remote">Remote (URL)</option>
          </select>
        </div>

        {mcpType === 'local' ? (
          <div className="field">
            <label htmlFor="mcp-command">Command</label>
            <input
              id="mcp-command"
              placeholder="npx -y @modelcontextprotocol/server-filesystem /tmp"
              value={mcpCommand}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setMcpCommand(event.target.value)
                setMcpFormError('')
              }}
            />
            <span className="muted small">
              <Hint text="The command the device runs to start the server, split on whitespace (double quotes group words). It runs on the device with the agent's environment." />
            </span>
          </div>
        ) : (
          <div className="field">
            <label htmlFor="mcp-url">Server URL</label>
            <input
              id="mcp-url"
              placeholder="https://example.com/mcp"
              value={mcpUrl}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setMcpUrl(event.target.value)
                setMcpFormError('')
              }}
            />
            <span className="muted small">
              <Hint text="The remote MCP server's HTTP URL. A server that needs OAuth login cannot be delivered from the hub — run opencode mcp auth on the device instead." />
            </span>
          </div>
        )}

        {mcpType === 'local' ? (
          <div className="field">
            <label htmlFor="mcp-env">Environment variables (optional)</label>
            <textarea
              id="mcp-env"
              placeholder={'API_TOKEN=…'}
              value={mcpEnvText}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setMcpEnvText(event.target.value)
                setMcpFormError('')
              }}
            />
            <span className="muted small">
              One <code>KEY=value</code> per line. Sealed on the hub and never shown again.
              {editingMcp
                ? ' Leave blank to keep the stored values; entering values replaces them.'
                : ''}
            </span>
          </div>
        ) : (
          <div className="field">
            <label htmlFor="mcp-headers">Headers (optional)</label>
            <textarea
              id="mcp-headers"
              placeholder={'Authorization: Bearer …'}
              value={mcpHeadersText}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setMcpHeadersText(event.target.value)
                setMcpFormError('')
              }}
            />
            <span className="muted small">
              One <code>Name: value</code> per line. Sealed on the hub and never shown again.
              {editingMcp
                ? ' Leave blank to keep the stored values; entering values replaces them.'
                : ''}
            </span>
          </div>
        )}

        <div className="field field-wide">
          <Switch
            id="mcp-enabled"
            checked={mcpEnabled}
            onCheckedChange={setMcpEnabled}
            label="Enabled"
            description="A disabled server stays configured but is not started by the agent. Deliver it again after changing this to update the device."
          />
        </div>

        {mcpFormError ? <Banner tone="danger">{mcpFormError}</Banner> : null}

        <div className="member-form-actions">
          <button
            type="submit"
            className="primary"
            disabled={mcpSaving || !(editingMcp ?? mcpName).trim()}
          >
            {mcpSaving ? 'Saving…' : editingMcp ? 'Save changes' : 'Save MCP server'}
          </button>
          {editingMcp ? (
            <button type="button" className="ghost small" onClick={resetMcpForm}>
              Cancel edit
            </button>
          ) : null}
          <span className="muted small">Owners and admins only.</span>
        </div>
      </form>

    </>
  )
}

/** Human message for a failed provider-credential save/clear/deliver/remove. */
function credentialActionErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to manage provider keys.'
    if (err.status === 403) {
      return err.message && !/^forbidden$/i.test(err.message.trim())
        ? err.message
        : 'Provider keys can only be managed by workspace owners and admins.'
    }
    if (
      err.status === 400 ||
      err.status === 404 ||
      err.status === 409 ||
      err.status === 422 ||
      err.status === 502 ||
      err.status === 503 ||
      err.status === 0
    ) {
      return err.message
    }
  }
  return `Could not save the provider key: ${errorMessage(err)}`
}

/** Human message for a failed local-provider save/delete/deliver/remove. */
function localProviderActionErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to manage local providers.'
    if (err.status === 403) {
      return err.message && !/^forbidden$/i.test(err.message.trim())
        ? err.message
        : 'Local providers can only be managed by workspace owners and admins.'
    }
    if (
      err.status === 400 ||
      err.status === 404 ||
      err.status === 409 ||
      err.status === 422 ||
      err.status === 502 ||
      err.status === 503 ||
      err.status === 0
    ) {
      return err.message
    }
  }
  return `Could not save the local provider: ${errorMessage(err)}`
}

/** Human message for a failed MCP save/delete/deliver/remove. */
function mcpActionErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to manage MCP servers.'
    if (err.status === 403) {
      return err.message && !/^forbidden$/i.test(err.message.trim())
        ? err.message
        : 'MCP servers can only be managed by workspace owners and admins.'
    }
    if (
      err.status === 400 ||
      err.status === 404 ||
      err.status === 409 ||
      err.status === 422 ||
      err.status === 502 ||
      err.status === 503 ||
      err.status === 0
    ) {
      return err.message
    }
  }
  return `Could not save the MCP server: ${errorMessage(err)}`
}

/**
 * Split a command line on whitespace, honouring double quotes and backslash
 * escapes. Null on unbalanced quotes.
 */
function splitCommandLine(value: string): string[] | null {
  const words: string[] = []
  let current = ''
  let quoted = false
  let hasCurrent = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string
    if (quoted) {
      if (ch === '"') quoted = false
      else if (ch === '\\' && i + 1 < value.length) {
        current += value[i + 1] as string
        i++
      } else current += ch
      hasCurrent = true
    } else if (ch === '"') {
      quoted = true
      hasCurrent = true
    } else if (ch === '\\' && i + 1 < value.length) {
      current += value[i + 1] as string
      i++
      hasCurrent = true
    } else if (ch === ' ' || ch === '\t') {
      if (hasCurrent) {
        words.push(current)
        current = ''
        hasCurrent = false
      }
    } else {
      current += ch
      hasCurrent = true
    }
  }
  if (quoted) return null
  if (hasCurrent) words.push(current)
  return words
}

/** Parse `KEY=value` lines into a record; null on a malformed line. */
function parseKeyValueLines(value: string): Record<string, string> | null {
  const out: Record<string, string> = {}
  for (const raw of value.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const eq = line.indexOf('=')
    if (eq <= 0) return null
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
  }
  return out
}

/** Parse `Name: value` lines into a record; null on a malformed line. */
function parseHeaderLines(value: string): Record<string, string> | null {
  const out: Record<string, string> = {}
  for (const raw of value.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const colon = line.indexOf(':')
    if (colon <= 0) return null
    out[line.slice(0, colon).trim()] = line.slice(colon + 1).trim()
  }
  return out
}


/* ------------------------------------------------------------------------- */
/* Instance settings form                                                    */
/* ------------------------------------------------------------------------- */

/** Editable text/boolean state of the Instance form (numbers stay strings). */
interface InstanceFormState {
  issuer: string
  clientId: string
  clientSecret: string
  redirectUri: string
  scopes: string
  defaultOrgSlug: string
  autoProvision: boolean
  role: Role
  emailHost: string
  emailPort: string
  emailUsername: string
  emailPassword: string
  emailTls: EmailTlsMode
  emailFrom: string
  auditRetentionDays: string
  openchamberImage: string
  openTerminalImage: string
}

interface InstanceSettingsFormProps {
  /** Effective settings as returned by GET/PUT — never contains the secret. */
  settings: InstanceSettings
  onSaved: (settings: InstanceSettings) => void
  /** PUT answered `403`: the seat is gone, hide the tab. */
  onForbidden: () => void
}

/** Form state seeded from the server view; the secrets always start blank. */
function formFromSettings(settings: InstanceSettings): InstanceFormState {
  return {
    issuer: settings.oidc.issuer,
    clientId: settings.oidc.clientId,
    clientSecret: '',
    redirectUri: settings.oidc.redirectUri,
    scopes: settings.oidc.scopes,
    defaultOrgSlug: settings.oidc.defaultOrgSlug ?? '',
    autoProvision: settings.oidc.autoProvision,
    role: settings.oidc.role,
    emailHost: settings.email.host,
    emailPort: settings.email.configured ? String(settings.email.port) : '',
    emailUsername: settings.email.username,
    emailPassword: '',
    emailTls: settings.email.tls,
    emailFrom: settings.email.from,
    auditRetentionDays: String(settings.auditRetentionDays),
    openchamberImage: settings.openchamberImage,
    openTerminalImage: settings.openTerminalImage,
  }
}

/**
 * Deployment-wide settings form (Settings → Instance).
 *
 * Save sends only the changed fields (`PUT` is a partial update) and omits the
 * client secret entirely when the field is blank, so the stored secret is kept.
 * Server `400`s name the offending field and are shown under that input; a
 * `503` (missing `INSTANCE_SECRET_KEY`) is shown verbatim next to the secret.
 */
export function InstanceSettingsForm({ settings, onSaved, onForbidden }: InstanceSettingsFormProps) {
  const [form, setForm] = useState<InstanceFormState>(() => formFromSettings(settings))
  const [fieldErrors, setFieldErrors] = useState<InstanceFieldErrors>({})
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)

  // A reload/refresh (or the PUT echo) replaces the server view: reseed the
  // form so it shows the effective settings again.
  useEffect(() => {
    setForm(formFromSettings(settings))
  }, [settings])

  const patch = buildSettingsPatch(form, settings)
  const dirty = patch !== null
  const ssoEnabled = form.issuer.trim().length > 0 && form.clientId.trim().length > 0

  function handleChange<K extends keyof InstanceFormState>(
    key: K,
    value: InstanceFormState[K],
  ) {
    setForm((current) => ({ ...current, [key]: value }))
    setFieldErrors((current) => {
      if (!(key in current)) return current
      const next = { ...current }
      delete next[key as InstanceFieldKey]
      return next
    })
    setNotice('')
  }

  function resetForm() {
    setForm(formFromSettings(settings))
    setFieldErrors({})
    setError('')
    setNotice('')
  }

  // Send-a-test-email box (separate from the save: it sends with the *saved*
  // provider, so the admin saves first when they just changed the settings).
  const [emailReauthPassword, setEmailReauthPassword] = useState('')
  const [emailReauthTotp, setEmailReauthTotp] = useState('')
  const [testTo, setTestTo] = useState('')
  const [testBusy, setTestBusy] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)

  /** Picking a preset fills in its host/port/TLS; Custom leaves them alone. */
  function handleEmailPresetChange(presetId: EmailPresetId) {
    const preset = EMAIL_PRESETS.find((item) => item.id === presetId)
    if (!preset) return
    setForm((current) => ({
      ...current,
      emailHost: preset.id === 'custom' ? current.emailHost : preset.host,
      emailPort: preset.id === 'custom' ? current.emailPort : String(preset.port),
      emailTls: preset.id === 'custom' ? current.emailTls : preset.tls,
    }))
    setFieldErrors((current) => {
      if (!('emailHost' in current) && !('emailPort' in current) && !('emailTls' in current)) {
        return current
      }
      const next = { ...current }
      delete next.emailHost
      delete next.emailPort
      delete next.emailTls
      return next
    })
    setNotice('')
  }

  async function handleSendTestEmail() {
    if (testBusy) return
    const to = testTo.trim()
    if (!isEmailAddressLike(to)) {
      setTestResult({ ok: false, message: 'Enter an email address to send the test to.' })
      return
    }
    setTestBusy(true)
    setTestResult(null)
    try {
      const result = await sendTestEmail(to)
      setTestResult({
        ok: true,
        message: `Test email sent via the ${result.source === 'settings' ? 'saved provider' : 'environment provider'}. Check the inbox (and spam).`,
      })
    } catch (err: unknown) {
      setTestResult({ ok: false, message: testEmailErrorMessage(err) })
    } finally {
      setTestBusy(false)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    const validation = validateInstanceForm(form)
    if (Object.keys(validation).length > 0) {
      setFieldErrors(validation)
      setError('')
      setNotice('')
      return
    }

    const nextPatch = buildSettingsPatch(form, settings)
    if (nextPatch === null) {
      setNotice('No changes to save.')
      return
    }

    setSaving(true)
    setFieldErrors({})
    setError('')
    setNotice('')
    try {
      const saved = await updateInstanceSettings(nextPatch, {
        password: emailReauthPassword,
        totpCode: emailReauthTotp,
      })
      setEmailReauthPassword('')
      setForm(formFromSettings(saved))
      onSaved(saved)
      setNotice(describeSavedSettings(saved))
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 403) {
        onForbidden()
        return
      }
      const mapped = mapInstanceSaveError(err)
      setFieldErrors(mapped.fields)
      setError(mapped.general)
    } finally {
      // A two-factor code is spent whether the save landed or not.
      setEmailReauthTotp('')
      setSaving(false)
    }
  }

  return (
    <form className="instance-form" onSubmit={handleSubmit} aria-label="Instance settings">
      <div className="instance-section">
        <SectionTile icon={TILE.id} />
        <span>
          Single sign-on (OIDC){' '}
          <Hint text="Issuer: the provider's discovery URL. Client ID and client secret: the app you registered at the provider (the secret is write-only). Redirect URI: must match the provider's callback, e.g. <server>/api/auth/oidc/callback." />
        </span>
        <Tag
          tone={ssoEnabled ? 'ok' : 'neutral'}
          title="Derived from the issuer and client ID: the login page shows “Sign in with SSO” when both are set"
        >
          {ssoEnabled ? 'SSO enabled' : 'SSO disabled'}
        </Tag>
      </div>

      <p className="instance-hint muted small">
        These values apply to this whole server. A saved value overrides the matching
        <code> OIDC_*</code>, <code>SMTP_URL</code>/<code>SMTP_FROM</code>,{' '}
        <code>AUDIT_RETENTION_DAYS</code> and provisioning environment variables; clearing a
        field falls back to them.
      </p>

      <div className="field">
        <label htmlFor="instance-issuer">OIDC issuer</label>
        <input
          id="instance-issuer"
          type="url"
          placeholder="https://idp.example.com/realms/acme"
          value={form.issuer}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_ISSUER_LENGTH}
          aria-invalid={Boolean(fieldErrors.issuer) || undefined}
          aria-describedby={fieldErrors.issuer ? 'instance-issuer-error' : undefined}
          onChange={(event) => handleChange('issuer', event.target.value)}
        />
        {fieldErrors.issuer ? (
          <span id="instance-issuer-error" className="instance-field-error" role="alert">
            {fieldErrors.issuer}
          </span>
        ) : (
          <span className="instance-field-note">
            The provider&apos;s discovery base URL (used for <code>/.well-known/openid-configuration</code>).{' '}
            <Hint text="It must be reachable from the Overseeker server, not just your browser: the discovery document supplies the authorization, token and JWKS endpoints used during login." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-client-id">Client ID</label>
        <input
          id="instance-client-id"
          placeholder="overseeker"
          value={form.clientId}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_CLIENT_ID_LENGTH}
          aria-invalid={Boolean(fieldErrors.clientId) || undefined}
          aria-describedby={fieldErrors.clientId ? 'instance-client-id-error' : undefined}
          onChange={(event) => handleChange('clientId', event.target.value)}
        />
        {fieldErrors.clientId ? (
          <span id="instance-client-id-error" className="instance-field-error" role="alert">
            {fieldErrors.clientId}
          </span>
        ) : (
          <span className="instance-field-note">
            The client registered with the identity provider.{' '}
            <Hint text="The public identifier of the app you registered at the IdP — not a secret. It must match the provider exactly; SSO counts as enabled once both issuer and client ID are set." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-client-secret">Client secret</label>
        <input
          id="instance-client-secret"
          type="password"
          placeholder="Leave blank to keep"
          value={form.clientSecret}
          autoComplete="new-password"
          spellCheck={false}
          aria-invalid={Boolean(fieldErrors.clientSecret) || undefined}
          aria-describedby={
            fieldErrors.clientSecret ? 'instance-client-secret-error' : 'instance-client-secret-note'
          }
          onChange={(event) => handleChange('clientSecret', event.target.value)}
        />
        {fieldErrors.clientSecret ? (
          <span id="instance-client-secret-error" className="instance-field-error" role="alert">
            {fieldErrors.clientSecret}
          </span>
        ) : (
          <span id="instance-client-secret-note" className="instance-field-note">
            {settings.oidc.clientSecretSet
              ? 'A secret is set (stored sealed or from OIDC_CLIENT_SECRET). It is write-only and never shown; leave blank to keep it.'
              : 'No secret is set. Leave blank for a public client, or enter one to store it sealed.'}{' '}
            <Hint text="Write-only: the server seals it with INSTANCE_SECRET_KEY and never returns it. Leave blank to keep the stored one; without a server key a save answers 503." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-redirect-uri">Redirect URI</label>
        <input
          id="instance-redirect-uri"
          type="url"
          placeholder="http://127.0.0.1:8787/api/auth/oidc/callback"
          value={form.redirectUri}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_REDIRECT_URI_LENGTH}
          aria-invalid={Boolean(fieldErrors.redirectUri) || undefined}
          aria-describedby={fieldErrors.redirectUri ? 'instance-redirect-uri-error' : undefined}
          onChange={(event) => handleChange('redirectUri', event.target.value)}
        />
        {fieldErrors.redirectUri ? (
          <span id="instance-redirect-uri-error" className="instance-field-error" role="alert">
            {fieldErrors.redirectUri}
          </span>
        ) : (
          <span className="instance-field-note">
            Must match the callback registered at the provider (default:{' '}
            <code>/api/auth/oidc/callback</code> on this server&apos;s public URL).{' '}
            <Hint text="Register this exact value at the IdP first: same scheme, host, port and path, no trailing slash. The default is <PUBLIC_URL>/api/auth/oidc/callback." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-scopes">Scopes</label>
        <input
          id="instance-scopes"
          placeholder={DEFAULT_OIDC_SCOPES}
          value={form.scopes}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_SCOPES_LENGTH}
          aria-invalid={Boolean(fieldErrors.scopes) || undefined}
          aria-describedby={fieldErrors.scopes ? 'instance-scopes-error' : undefined}
          onChange={(event) => handleChange('scopes', event.target.value)}
        />
        {fieldErrors.scopes ? (
          <span id="instance-scopes-error" className="instance-field-error" role="alert">
            {fieldErrors.scopes}
          </span>
        ) : (
          <span className="instance-field-note">
            Space-separated; the default is {DEFAULT_OIDC_SCOPES}.{' '}
            <Hint text="OIDC scopes requested at login. Keep openid, and usually email/profile so accounts can be matched; the provider must release a verified email." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-default-org-slug">Default org slug</label>
        <input
          id="instance-default-org-slug"
          placeholder="acme (blank = personal workspace)"
          value={form.defaultOrgSlug}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_ORG_SLUG_LENGTH}
          aria-invalid={Boolean(fieldErrors.defaultOrgSlug) || undefined}
          aria-describedby={
            fieldErrors.defaultOrgSlug ? 'instance-default-org-slug-error' : undefined
          }
          onChange={(event) => handleChange('defaultOrgSlug', event.target.value)}
        />
        {fieldErrors.defaultOrgSlug ? (
          <span id="instance-default-org-slug-error" className="instance-field-error" role="alert">
            {fieldErrors.defaultOrgSlug}
          </span>
        ) : (
          <span className="instance-field-note">
            Unknown SSO emails join this org; blank creates a personal workspace instead.{' '}
            <Hint text="Only matters when auto-provisioning is on: the org must already exist. The join is one-way at first sign-in — later changes to this setting do not move members." />
          </span>
        )}
      </div>

      <Switch
        id="instance-auto-provision"
        checked={form.autoProvision}
        onCheckedChange={(checked) => handleChange('autoProvision', checked)}
        label="Auto-provision unknown SSO emails"
        description="Off: only accounts that already exist can sign in with SSO."
        className="instance-toggle"
      />

      <span className="instance-hint muted small">
        <Hint text="On: an unknown SSO email gets an account automatically — joining the default org, or a fresh personal workspace when that is blank. Off: only accounts already created here can sign in with SSO.">
          auto-provisioning
        </Hint>
      </span>

      <div className="field">
        <label htmlFor="instance-role">Role for SSO users</label>
        <select
          id="instance-role"
          value={form.role}
          aria-invalid={Boolean(fieldErrors.role) || undefined}
          aria-describedby={fieldErrors.role ? 'instance-role-error' : undefined}
          onChange={(event) => handleChange('role', event.target.value as Role)}
        >
          {MEMBER_ROLES.map((role) => (
            <option key={role} value={role}>
              {MEMBER_ROLE_LABELS[role]}
            </option>
          ))}
        </select>
        {fieldErrors.role ? (
          <span id="instance-role-error" className="instance-field-error" role="alert">
            {fieldErrors.role}
          </span>
        ) : (
          <span className="instance-field-note">
            Granted when an SSO user joins an existing organisation.{' '}
            <Hint text="Org role given to SSO users when they join (auto-provisioned or matched to an existing account). Choose owner deliberately: owners can manage members and the whole workspace." />
          </span>
        )}
      </div>

      <div className="instance-section">
        <SectionTile icon={TILE.mail} />
        <span>
          Email{' '}
          <Hint text="Outgoing email for invitations: a generic SMTP provider, or a preset that fills in the host/port for Gmail, Outlook, SendGrid SMTP or Mailgun SMTP. The password is write-only and sealed on the server." />
        </span>
        <Tag
          tone={settings.email.configured ? 'ok' : 'neutral'}
          title={
            settings.email.configured
              ? settings.email.source === 'settings'
                ? 'Invitations are sent by email with the saved provider'
                : 'Invitations are sent by email with the SMTP_URL/SMTP_FROM environment'
              : 'No provider configured: invitations work via the copy/share link'
          }
        >
          {settings.email.configured
            ? settings.email.source === 'settings'
              ? 'Email configured (saved)'
              : 'Email configured (environment)'
            : 'Email not configured'}
        </Tag>
      </div>

      <p className="instance-hint muted small">
        When a provider is configured and <code>PUBLIC_URL</code> is set to this hub&apos;s
        origin, invitations are emailed and the copy/share link stays available as a fallback.
        The hub won&apos;t guess its own address from a request, so without{' '}
        <code>PUBLIC_URL</code> it doesn&apos;t email invite or recovery links at all. A saved provider wins over <code>SMTP_URL</code>/
        <code>SMTP_FROM</code>; clearing the saved provider falls back to them.
      </p>

      <div className="field">
        <label htmlFor="instance-email-preset">Provider</label>
        <select
          id="instance-email-preset"
          value={emailPresetForForm(form)}
          onChange={(event) => handleEmailPresetChange(event.target.value as EmailPresetId)}
        >
          {EMAIL_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
        </select>
        <span className="instance-field-note">
          {EMAIL_PRESETS.find((preset) => preset.id === emailPresetForForm(form))?.hint ?? ''}{' '}
          <Hint text="A preset fills in the SMTP host, port and TLS mode below; the credentials are still yours to enter. Pick Custom SMTP for any other server." />
        </span>
      </div>

      <div className="field">
        <label htmlFor="instance-email-host">SMTP host</label>
        <input
          id="instance-email-host"
          placeholder="smtp.example.com"
          value={form.emailHost}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_EMAIL_HOST_LENGTH}
          aria-invalid={Boolean(fieldErrors.emailHost) || undefined}
          aria-describedby={fieldErrors.emailHost ? 'instance-email-host-error' : undefined}
          onChange={(event) => handleChange('emailHost', event.target.value)}
        />
        {fieldErrors.emailHost ? (
          <span id="instance-email-host-error" className="instance-field-error" role="alert">
            {fieldErrors.emailHost}
          </span>
        ) : (
          <span className="instance-field-note">
            The SMTP server invitations are sent through.{' '}
            <Hint text="A host name or IP address. Clear the whole Email section (host and sender empty) to disable email and fall back to SMTP_URL/SMTP_FROM or the copy/share link." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-email-port">SMTP port</label>
        <input
          id="instance-email-port"
          type="number"
          min={1}
          max={65535}
          step={1}
          placeholder="587"
          value={form.emailPort}
          aria-invalid={Boolean(fieldErrors.emailPort) || undefined}
          aria-describedby={fieldErrors.emailPort ? 'instance-email-port-error' : undefined}
          onChange={(event) => handleChange('emailPort', event.target.value)}
        />
        {fieldErrors.emailPort ? (
          <span id="instance-email-port-error" className="instance-field-error" role="alert">
            {fieldErrors.emailPort}
          </span>
        ) : (
          <span className="instance-field-note">
            587 for STARTTLS, 465 for implicit TLS; blank uses the preset or TLS default.{' '}
            <Hint text="The port the preset fills in (587 for Gmail, Outlook, SendGrid and Mailgun). Blank falls back to the preset default, or 465 for implicit TLS and 587 otherwise." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-email-username">SMTP username</label>
        <input
          id="instance-email-username"
          placeholder="hub@example.com"
          value={form.emailUsername}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_EMAIL_ADDRESS_LENGTH}
          aria-invalid={Boolean(fieldErrors.emailUsername) || undefined}
          aria-describedby={
            fieldErrors.emailUsername ? 'instance-email-username-error' : undefined
          }
          onChange={(event) => handleChange('emailUsername', event.target.value)}
        />
        {fieldErrors.emailUsername ? (
          <span id="instance-email-username-error" className="instance-field-error" role="alert">
            {fieldErrors.emailUsername}
          </span>
        ) : (
          <span className="instance-field-note">
            The login for the SMTP server; blank sends without authentication.{' '}
            <Hint text="Usually your mailbox address — for SendGrid SMTP it is literally “apikey”. Blank means no SMTP authentication is attempted." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-email-password">SMTP password</label>
        <input
          id="instance-email-password"
          type="password"
          placeholder="Leave blank to keep"
          value={form.emailPassword}
          autoComplete="new-password"
          spellCheck={false}
          aria-invalid={Boolean(fieldErrors.emailPassword) || undefined}
          aria-describedby={
            fieldErrors.emailPassword ? 'instance-email-password-error' : 'instance-email-password-note'
          }
          onChange={(event) => handleChange('emailPassword', event.target.value)}
        />
        {fieldErrors.emailPassword ? (
          <span id="instance-email-password-error" className="instance-field-error" role="alert">
            {fieldErrors.emailPassword}
          </span>
        ) : (
          <span id="instance-email-password-note" className="instance-field-note">
            {settings.email.passwordSet
              ? 'A password is set (stored sealed or from SMTP_URL). It is write-only and never shown; leave blank to keep it.'
              : 'No password is set. Leave blank to send without authentication, or enter one to store it sealed.'}{' '}
            <Hint text="Write-only: the server seals it with INSTANCE_SECRET_KEY and never returns it. Leave blank to keep the stored one; without a server key a save answers 503." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-email-tls">TLS mode</label>
        <select
          id="instance-email-tls"
          value={form.emailTls}
          aria-invalid={Boolean(fieldErrors.emailTls) || undefined}
          aria-describedby={fieldErrors.emailTls ? 'instance-email-tls-error' : undefined}
          onChange={(event) => handleChange('emailTls', event.target.value as EmailTlsMode)}
        >
          {EMAIL_TLS_MODES.map((mode) => (
            <option key={mode.id} value={mode.id}>
              {mode.label}
            </option>
          ))}
        </select>
        {fieldErrors.emailTls ? (
          <span id="instance-email-tls-error" className="instance-field-error" role="alert">
            {fieldErrors.emailTls}
          </span>
        ) : (
          <span className="instance-field-note">
            {EMAIL_TLS_MODES.find((mode) => mode.id === form.emailTls)?.hint ?? ''}{' '}
            <Hint text="STARTTLS upgrades to TLS when the server offers it (port 587). Implicit TLS encrypts from the first byte (port 465). No TLS is only for a loopback or capture server." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-email-from">From address</label>
        <input
          id="instance-email-from"
          type="email"
          placeholder="hub@example.com"
          value={form.emailFrom}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_EMAIL_ADDRESS_LENGTH}
          aria-invalid={Boolean(fieldErrors.emailFrom) || undefined}
          aria-describedby={fieldErrors.emailFrom ? 'instance-email-from-error' : undefined}
          onChange={(event) => handleChange('emailFrom', event.target.value)}
        />
        {fieldErrors.emailFrom ? (
          <span id="instance-email-from-error" className="instance-field-error" role="alert">
            {fieldErrors.emailFrom}
          </span>
        ) : (
          <span className="instance-field-note">
            The sender address shown to invitees.{' '}
            <Hint text="Must be an address the provider accepts as a sender — usually the mailbox itself. Some providers reject a From that is not the authenticated mailbox." />
          </span>
        )}
      </div>

      <ReauthFields
        idPrefix="instance-email-reauth"
        action="save a change to the email provider above, since recovery and invite links go through it. The rest of this form doesn't need it"
        password={emailReauthPassword}
        onPassword={setEmailReauthPassword}
        totpCode={emailReauthTotp}
        onTotpCode={setEmailReauthTotp}
      />

      <div className="field">
        <label htmlFor="instance-email-test-to">Send a test email</label>
        <input
          id="instance-email-test-to"
          type="email"
          placeholder="you@example.com"
          value={testTo}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setTestTo(event.target.value)
            setTestResult(null)
          }}
        />
        <span className="instance-field-note">
          Sends with the saved provider — save first if you just changed the settings above.
        </span>
        {testResult ? (
          <span
            className={testResult.ok ? 'ok small' : 'instance-field-error'}
            role={testResult.ok ? 'status' : 'alert'}
          >
            {testResult.message}
          </span>
        ) : null}
        <div className="instance-actions">
          <button
            type="button"
            className="ghost"
            disabled={testBusy}
            onClick={() => void handleSendTestEmail()}
          >
            {testBusy ? 'Sending…' : 'Send test email'}
          </button>
        </div>
      </div>

      <div className="instance-section">
        <SectionTile icon={TILE.clipboard} />
        <span>
          Audit &amp; provisioning{' '}
          <Hint text="Audit retention prunes events at server start (0 keeps everything). The OpenChamber image is used by new provisions and by the update action below; blank uses the built-in default." />
        </span>
      </div>

      <div className="field">
        <label htmlFor="instance-audit-retention">Audit retention (days)</label>
        <input
          id="instance-audit-retention"
          type="number"
          min={0}
          max={MAX_AUDIT_RETENTION_DAYS}
          step={1}
          placeholder="0"
          value={form.auditRetentionDays}
          aria-invalid={Boolean(fieldErrors.auditRetentionDays) || undefined}
          aria-describedby={
            fieldErrors.auditRetentionDays ? 'instance-audit-retention-error' : undefined
          }
          onChange={(event) => handleChange('auditRetentionDays', event.target.value)}
        />
        {fieldErrors.auditRetentionDays ? (
          <span id="instance-audit-retention-error" className="instance-field-error" role="alert">
            {fieldErrors.auditRetentionDays}
          </span>
        ) : (
          <span className="instance-field-note">
            Events older than this are pruned at startup and on a schedule while the server runs;
            0 keeps everything, blank uses the server default.{' '}
            <Hint text="A background prune runs about once a day while the server is up, plus one at startup. The effective value is shown in the runtime panel below; blank falls back to AUDIT_RETENTION_DAYS." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-openchamber-image">OpenChamber image</label>
        <input
          id="instance-openchamber-image"
          placeholder={DEFAULT_OPENCHAMBER_IMAGE}
          value={form.openchamberImage}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_OPENCHAMBER_IMAGE_LENGTH}
          aria-invalid={Boolean(fieldErrors.openchamberImage) || undefined}
          aria-describedby={
            fieldErrors.openchamberImage ? 'instance-openchamber-image-error' : undefined
          }
          onChange={(event) => handleChange('openchamberImage', event.target.value)}
        />
        {fieldErrors.openchamberImage ? (
          <span id="instance-openchamber-image-error" className="instance-field-error" role="alert">
            {fieldErrors.openchamberImage}
          </span>
        ) : (
          <span className="instance-field-note">
            Tagged container image used by one-click OpenChamber provisioning; blank uses the
            built-in default.{' '}
            <Hint text="Used by new provisions and by the update action below. Pull a tag here before updating; blank falls back to OPENCHAMBER_IMAGE or the built-in default." />
          </span>
        )}
      </div>

      <div className="field">
        <label htmlFor="instance-open-terminal-image">Open Terminal image</label>
        <input
          id="instance-open-terminal-image"
          placeholder={DEFAULT_OPEN_TERMINAL_IMAGE}
          value={form.openTerminalImage}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_OPEN_TERMINAL_IMAGE_LENGTH}
          aria-invalid={Boolean(fieldErrors.openTerminalImage) || undefined}
          aria-describedby={
            fieldErrors.openTerminalImage ? 'instance-open-terminal-image-error' : undefined
          }
          onChange={(event) => handleChange('openTerminalImage', event.target.value)}
        />
        {fieldErrors.openTerminalImage ? (
          <span id="instance-open-terminal-image-error" className="instance-field-error" role="alert">
            {fieldErrors.openTerminalImage}
          </span>
        ) : (
          <span className="instance-field-note">
            Tagged container image used by one-click Open Terminal provisioning; blank uses the
            built-in default.{' '}
            <Hint text="Used by new Open Terminal provisions from the Workspaces panel; blank falls back to OPEN_TERMINAL_IMAGE or the built-in default." />
          </span>
        )}
      </div>

      {error ? <Banner tone="danger">{error}</Banner> : null}

      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      <div className="instance-actions">
        <button type="submit" className="primary" disabled={saving || !dirty}>
          {saving ? 'Saving…' : 'Save settings'}
        </button>
        <button type="button" className="ghost" disabled={saving || !dirty} onClick={resetForm}>
          Reset
        </button>
        <span className="muted small" role="status" aria-live="polite">
          {dirty ? 'Unsaved changes' : 'All changes saved.'}
          {settings.updatedAt && !dirty ? ` · last saved ${formatCreatedAt(settings.updatedAt)}` : ''}
        </span>
      </div>
    </form>
  )
}

/* ------------------------------------------------------------------------- */
/* Effective runtime + OpenChamber image update (GET /api/admin/system)      */
/* ------------------------------------------------------------------------- */

/** Where the effective image comes from, stated in the admin's own terms. */
const IMAGE_SOURCE_LABELS: Record<OpenChamberImageSource, string> = {
  settings: 'saved in Settings',
  env: 'OPENCHAMBER_IMAGE environment',
  default: 'built-in default',
}

/** Human label for the database driver behind the API. */
const SYSTEM_DATABASE_LABELS: Record<SystemDatabase, string> = {
  postgres: 'PostgreSQL',
  pglite: 'Embedded PGlite (Postgres)',
}

/** Pull-only (secondary) action state: idle, confirming, or in flight. */
type PullState = 'idle' | 'confirming' | 'pulling'

/**
 * Recreate-managed-workspaces (primary) action state: idle, confirming, or in
 * flight. Kept separate from {@link PullState} so the panel can disable both
 * actions while either one runs and never shows two confirmations at once.
 */
type UpdateState = 'idle' | 'confirming' | 'updating'

interface InstanceRuntimeProps {
  /** Effective settings — supplies the audit-retention value shown here. */
  settings: InstanceSettings
  /** Bumped after a save / manual refresh so the runtime facts are refetched. */
  refreshKey: number
}

/**
 * Effective runtime facts for this deployment, for the instance admin.
 *
 * Reads `GET /api/admin/system` (flat JSON: app/Node versions, the effective
 * OpenChamber image and where it comes from, Docker/Tailscale availability and
 * the database driver) and shows the merged `auditRetentionDays` alongside it.
 * The section only renders inside the already-gated Instance tab: a `404` (an
 * older server without the route) is surfaced as "not available" instead of an
 * error, so the settings form keeps working.
 *
 * The **primary** action is "Update OpenChamber image and recreate managed
 * workspaces": a two-step confirmation that names the image and warns that
 * every managed container is recreated (brief downtime; data volumes kept),
 * then `POST /api/admin/system/update { image }`. The reply reports the
 * workspaces that were `updated` and those that `failed`; both lists are shown
 * by name only — the UI never renders a whole response object, so no sealed
 * credential or session token can be displayed even if one were attached.
 *
 * Pull-only stays available as a **secondary** action ("image only; no
 * container is touched") for an admin who wants the image staged before an
 * update. Both actions disable each other while one runs.
 */
export function InstanceRuntime({ settings, refreshKey }: InstanceRuntimeProps) {
  const [info, setInfo] = useState<AdminSystemInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [unavailable, setUnavailable] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [pullState, setPullState] = useState<PullState>('idle')
  const [pullError, setPullError] = useState('')
  const [pullNotice, setPullNotice] = useState('')
  const [updateState, setUpdateState] = useState<UpdateState>('idle')
  const [updateError, setUpdateError] = useState('')
  const [updateResult, setUpdateResult] = useState<SystemUpdateResult | null>(null)
  const [upgradeCheck, setUpgradeCheck] = useState<AdminSystemInfo['upgradeCheck']>(null)
  const [checkingUpgrades, setCheckingUpgrades] = useState(false)
  const [upgradeCheckError, setUpgradeCheckError] = useState('')
  const [restartState, setRestartState] = useState<'idle' | 'confirming' | 'restarting'>('idle')
  const [restartError, setRestartError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    getAdminSystemInfo()
      .then((next) => {
        if (cancelled) return
        setInfo(next)
        setUpgradeCheck(next.upgradeCheck)
        setUnavailable(false)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setInfo(null)
        setUnavailable(isApiUnavailable(err))
        setError(systemErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey, attempt])

  // Target of both actions: the server-resolved effective image, falling back to
  // the merged settings view while /api/admin/system is still loading or absent.
  const image = info?.openChamberImage || settings.openchamberImage
  const pulling = pullState === 'pulling'
  const updating = updateState === 'updating'
  /** Either action holds the other one (and its own confirm) disabled. */
  const busy = pulling || updating

  async function handleCheckUpgrades() {
    if (checkingUpgrades) return
    setCheckingUpgrades(true)
    setUpgradeCheckError('')
    try {
      const result = await checkForUpgrades()
      setUpgradeCheck(result)
    } catch (err: unknown) {
      setUpgradeCheckError(systemErrorMessage(err))
    } finally {
      setCheckingUpgrades(false)
    }
  }
  const noImage = image.trim().length === 0

  /**
   * Restart the hub from the UI: the endpoint answers first, then the hub
   * exits and its supervisor relaunches it. Poll /api/health — reload only
   * once the hub has been seen down and back up (or after 20 s, when a fast
   * relaunch may have hidden the gap), so the page never reloads onto the
   * old process.
   */
  async function handleRestartHub() {
    setRestartState('restarting')
    setRestartError('')
    try {
      await restartHub()
    } catch (err: unknown) {
      setRestartState('idle')
      setRestartError(systemErrorMessage(err))
      return
    }
    const startedAt = Date.now()
    const deadline = startedAt + 90_000
    let sawDown = false
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const healthy = await hubIsHealthy()
      if (!healthy) {
        sawDown = true
        continue
      }
      if (sawDown || Date.now() - startedAt > 20_000) {
        window.location.reload()
        return
      }
    }
    setRestartState('idle')
    setRestartError(
      'The hub did not come back within 90 seconds — check the server process on the host, then reload this page.',
    )
  }

  async function handlePull() {
    if (busy || noImage) return
    setPullState('pulling')
    setPullError('')
    setPullNotice('')
    setUpdateResult(null)
    try {
      const result = await pullOpenChamberImage(image)
      setPullNotice(
        result.image
          ? `Pulled ${result.image}. The host now has the latest image; running workspaces are unchanged.`
          : 'Pulled the latest OpenChamber image. The host image is up to date; running workspaces are unchanged.',
      )
    } catch (err: unknown) {
      setPullError(pullErrorMessage(err))
    } finally {
      setPullState('idle')
    }
  }

  async function handleUpdate() {
    if (busy || noImage) return
    setUpdateState('updating')
    setUpdateError('')
    setUpdateResult(null)
    setPullNotice('')
    try {
      const result = await updateOpenChamberImage(image)
      setUpdateResult(result)
      // The host image/status may have changed: refetch the runtime facts.
      setAttempt((value) => value + 1)
    } catch (err: unknown) {
      setUpdateError(updateErrorMessage(err))
    } finally {
      setUpdateState('idle')
    }
  }

  return (
    <div className="instance-runtime" aria-label="Effective runtime information">
      <div className="instance-section">
        <SectionTile icon={TILE.activity} />
        <span>
          Effective runtime{' '}
          <Hint text="App and Node versions, the effective image and where it comes from (saved setting, environment or built-in default), Docker/Tailscale availability, and the database driver." />
        </span>
        {loading ? <span className="muted small">Loading…</span> : null}
        {!loading && unavailable ? <Tag tone="warn">not available</Tag> : null}
      </div>

      {/* Effective regardless of /api/admin/system: it comes from the merged
          settings view, so the audit-retention value is always visible. */}
      <p
        className="instance-runtime-retention"
        title="Effective value: the saved setting, or the server's AUDIT_RETENTION_DAYS/environment default"
      >
        Audit retention: <strong>{auditRetentionLabel(settings.auditRetentionDays)}</strong>{' '}
        <span className="muted small">· effective value, applied when the server starts</span>
      </p>

      {error ? (
        <Banner
          tone="danger"
          action={
            !unavailable ? (
              <button
                type="button"
                className="ghost small"
                onClick={() => setAttempt((value) => value + 1)}
                disabled={loading}
              >
                {loading ? 'Retrying…' : 'Try again'}
              </button>
            ) : undefined
          }
        >
          {error}
        </Banner>
      ) : null}

      {info ? (
        <>
          <dl className="instance-runtime-grid">
            <div className="instance-runtime-item">
              <dt>Overseeker version</dt>
              <dd className="instance-runtime-value">{info.version || 'unknown'}</dd>
            </div>

            <div className="instance-runtime-item">
              <dt>OpenChamber image</dt>
              <dd>
                <code className="instance-runtime-code">
                  {info.openChamberImage || 'not configured'}
                </code>
                <Tag
                  tone="neutral"
                  title={`The effective image comes from ${IMAGE_SOURCE_LABELS[info.openChamberImageSource]}`}
                >
                  {IMAGE_SOURCE_LABELS[info.openChamberImageSource]}
                </Tag>
              </dd>
            </div>

            <div className="instance-runtime-item">
              <dt>Docker</dt>
              <dd>
                <Tag
                  tone={info.dockerAvailable ? 'ok' : 'warn'}
                  title="Needed to provision and manage OpenChamber containers on this host"
                >
                  {info.dockerAvailable ? 'available' : 'unavailable'}
                </Tag>
              </dd>
            </div>

            <div className="instance-runtime-item">
              <dt>Tailscale</dt>
              <dd>
                <Tag
                  tone={info.tailscaleAvailable ? 'ok' : 'warn'}
                  title="Needed to publish provisioned OpenChamber instances on the tailnet"
                >
                  {info.tailscaleAvailable ? 'available' : 'unavailable'}
                </Tag>
              </dd>
            </div>

            <div className="instance-runtime-item">
              <dt>Node.js</dt>
              <dd className="instance-runtime-value">{info.nodeVersion || 'unknown'}</dd>
            </div>

            <div className="instance-runtime-item">
              <dt>Database</dt>
              <dd>{SYSTEM_DATABASE_LABELS[info.database]}</dd>
            </div>

            {info.deploymentMode ? (
              <div className="instance-runtime-item">
                <dt>Deployment mode</dt>
                <dd>
                  <Tag tone={info.deploymentMode === 'container' ? 'warn' : 'ok'}>
                    {info.deploymentMode === 'container' ? 'container (control plane)' : 'native'}
                  </Tag>
                </dd>
              </div>
            ) : null}
          </dl>

          {info.containerNotice ? (
            <Banner tone="warn" role="status">
              <strong>Container control plane:</strong> {info.containerNotice}
            </Banner>
          ) : null}

          {info.plainHttpWarning ? (
            <Banner tone="warn" role="alert">
              <strong>Plain HTTP warning:</strong> {info.plainHttpWarning}
            </Banner>
          ) : null}

          {/* Primary action: pull the image AND recreate every managed workspace
              on it, so the panel can actually finish an upgrade. Two-step: the
              confirmation names the exact image and warns about the restart. */}
          <div className="instance-update" role="group" aria-label="Update OpenChamber image">
            {updating ? (
              <p className="instance-update-running" role="status" aria-live="polite">
                Pulling <code>{image}</code> and recreating managed workspaces. This can take a
                minute: each workspace is briefly offline while its container restarts.
              </p>
            ) : updateState === 'confirming' ? (
              <>
                <p className="instance-update-warning" role="alert">
                  Update to <code>{image}</code> and{' '}
                  <strong>recreate every managed OpenChamber workspace</strong> on it? Each
                  container is stopped and recreated on the new image (data volumes are kept), so
                  members using one see brief downtime while it restarts.
                </p>
                <div className="instance-update-actions">
                  <button
                    type="button"
                    className="primary small"
                    onClick={() => void handleUpdate()}
                    disabled={busy || noImage}
                  >
                    Confirm update
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setUpdateState('idle')}
                    disabled={busy}
                  >
                    Cancel
                  </button>
                </div>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="primary small"
                  disabled={busy || noImage}
                  title={
                    noImage
                      ? 'No effective OpenChamber image to update'
                      : `Pull ${image} and recreate every managed workspace on it`
                  }
                  onClick={() => {
                    setUpdateState('confirming')
                    setUpdateError('')
                    setUpdateResult(null)
                    setPullState('idle')
                    setPullError('')
                    setPullNotice('')
                  }}
                >
                  Update OpenChamber image and recreate managed workspaces
                </button>
                <span className="muted small">
                  Pulls the image and restarts managed workspaces on it; they are briefly offline.
                </span>{' '}
                <Hint text="Update = pull the image and recreate every managed workspace on it (brief downtime; data volumes are kept). “Pull image only” stages the image without touching running containers." />
              </>
            )}

            {updateError ? (
              <div className="settings-state">
                <div className="error" role="alert">
                  {updateError}
                </div>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setUpdateError('')}
                >
                  Dismiss
                </button>
              </div>
            ) : null}

            {updateResult ? (
              <div className="instance-update-result" role="status" aria-live="polite">
                <p
                  className={
                    updateResult.failed.length > 0
                      ? 'instance-update-summary instance-update-summary-warn'
                      : 'instance-update-summary ok'
                  }
                >
                  {describeUpdateResult(updateResult)}
                </p>

                {updateResult.updated.length > 0 ? (
                  <div className="instance-update-list">
                    <span className="instance-update-list-title">
                      Updated ({updateResult.updated.length}){' '}
                      <Hint text="Recreated on the new image; already running it." />
                    </span>
                    <ul>
                      {updateResult.updated.map((workspace, index) => (
                        <li key={`updated-${workspace.id || workspace.name}-${index}`}>
                          {updateWorkspaceLabel(workspace)}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {updateResult.failed.length > 0 ? (
                  <div className="instance-update-list instance-update-list-failed">
                    <span className="instance-update-list-title">
                      Failed ({updateResult.failed.length}){' '}
                      <Hint text="Could not be recreated and still runs the previous image; the reason is shown beside each name." />
                    </span>
                    <ul>
                      {updateResult.failed.map((workspace, index) => (
                        <li key={`failed-${workspace.id || workspace.name}-${index}`}>
                          <span>{updateWorkspaceLabel(workspace)}</span>
                          <span className="instance-update-failure">{workspace.error}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setUpdateResult(null)}
                >
                  Dismiss
                </button>
              </div>
            ) : null}
          </div>

          {/* Secondary action: stage the image on the host without touching any
              running container. Kept for an admin who wants to pull first. */}
          <div className="instance-pull">
            {pullState !== 'idle' ? (
              <>
                <span className="instance-pull-confirm">
                  Pull <code>{image}</code> on this server host only? No container is restarted.
                </span>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => void handlePull()}
                  disabled={busy}
                >
                  {pulling ? 'Pulling…' : 'Confirm pull'}
                </button>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setPullState('idle')}
                  disabled={busy}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="ghost small"
                disabled={busy || noImage}
                title={
                  image
                    ? `Pull ${image} on the server host (image only; no container is touched)`
                    : 'No effective OpenChamber image to pull'
                }
                onClick={() => {
                  setPullState('confirming')
                  setPullError('')
                  setPullNotice('')
                  setUpdateState('idle')
                  setUpdateResult(null)
                }}
              >
                {pulling ? 'Pulling…' : 'Pull image only (no restart)'}
              </button>
            )}

            {pullNotice ? (
              <div className="ok small" role="status">
                {pullNotice}
              </div>
            ) : null}

            {pullError ? (
              <div className="settings-state">
                <div className="error" role="alert">
                  {pullError}
                </div>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => setPullError('')}
                >
                  Dismiss
                </button>
              </div>
            ) : null}

            <span className="muted small">
              {pulling
                ? 'Pulling the image on the server host; this can take a minute.'
                : 'Pulls the image only: running workspaces keep running unchanged.'}{' '}
              <Hint text="Pull image only stages the image on this host. “Update OpenChamber image and recreate managed workspaces” (above) pulls the same image and then recreates every managed workspace on it — use that when running instances should move to the new image." />
            </span>
          </div>

          {/* Upgrade checks: installed vs latest for the composed components.
              Checks only — nothing is pulled, installed or restarted here. */}
          <div className="instance-upgrade-check" aria-label="Available updates">
            <div className="instance-section">
              <SectionTile icon={TILE.update} />
              <span>
                Available updates{' '}
                <Hint text="Compares Overseeker itself and the installed OpenChamber, OpenCode and Open Terminal versions with their latest releases, with a release-notes link for each. Checks only — nothing is installed automatically. A scheduled check is off by default; set UPGRADE_CHECK_INTERVAL_MS on the server to enable it." />
              </span>
              <button
                type="button"
                className="ghost small"
                onClick={() => void handleCheckUpgrades()}
                disabled={checkingUpgrades || busy}
              >
                {checkingUpgrades ? 'Checking…' : 'Check for updates'}
              </button>
            </div>

            {upgradeCheckError ? <Banner tone="danger">{upgradeCheckError}</Banner> : null}

            {upgradeCheck ? (
              <>
                <p className="muted small settings-zero-margin">
                  Last checked{' '}
                  {upgradeCheck.checkedAt ? formatCreatedAt(upgradeCheck.checkedAt) : 'never'}
                </p>
                <ul className="instance-upgrade-list">
                  {upgradeCheck.components.map((component) => (
                    <li key={component.component}>
                      <span>{component.label}</span>{' '}
                      <span className="muted small">
                        {component.installed ?? 'not installed'} → {component.latest ?? 'unknown'}
                      </span>{' '}
                      <Tag
                        tone={
                          component.upToDate === false
                            ? 'warn'
                            : component.upToDate === true
                              ? 'ok'
                              : 'neutral'
                        }
                      >
                        {component.upToDate === false
                          ? 'Update available'
                          : component.upToDate === true
                            ? 'Up to date'
                            : 'Unknown'}
                      </Tag>
                      {(() => {
                        const safeReleaseUrl = safeHttpUrl(component.releaseUrl)
                        if (!safeReleaseUrl) return null
                        return (
                          <>
                            {' '}
                            <a href={safeReleaseUrl} target="_blank" rel="noopener noreferrer">
                              Release notes
                            </a>
                          </>
                        )
                      })()}
                      {component.error ? (
                        <span className="muted small"> · {component.error}</span>
                      ) : null}
                      {component.note ? (
                        <span className="muted small"> · {component.note}</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="muted small settings-zero-margin">
                No check has run yet — use “Check for updates”.
              </p>
            )}
          </div>

          {/* Hub restart: applies a freshly deployed build without shell
              access. The endpoint answers, the hub exits gracefully, its
              supervisor relaunches it, and this page polls health and
              reloads onto the new build. */}
          <div className="instance-hub-restart" aria-label="Restart hub">
            <div className="instance-section">
              <SectionTile icon={TILE.power} />
              <span>
                Restart hub{' '}
                <Hint text="Gracefully stops the hub so its supervisor (launchd or Docker) relaunches it on the current code — the way to apply an update without shell access. Running chats are interrupted; the hub is typically back within seconds." />
              </span>
              {restartState === 'confirming' ? (
                <ButtonGroup>
                  <button
                    type="button"
                    className="danger small"
                    onClick={() => void handleRestartHub()}
                  >
                    Confirm restart
                  </button>
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setRestartState('idle')}
                  >
                    Cancel
                  </button>
                </ButtonGroup>
              ) : restartState === 'restarting' ? (
                <span className="muted small">
                  Restarting… this page reloads when the hub is back.
                </span>
              ) : (
                <button
                  type="button"
                  className="ghost small"
                  disabled={busy}
                  onClick={() => {
                    setRestartState('confirming')
                    setRestartError('')
                  }}
                >
                  Restart hub
                </button>
              )}
            </div>
            {restartError ? <Banner tone="danger">{restartError}</Banner> : null}
          </div>
        </>
      ) : null}
    </div>
  )
}

/* ------------------------------------------------------------------------- */
/* Instance form helpers                                                     */
/* ------------------------------------------------------------------------- */

/**
 * Diff the form against the merged server view into a partial PUT body.
 *
 * `null` means "nothing to save". Empty text clears a stored override (`null`),
 * and the secret is included only when the user typed one — a blank secret field
 * must keep the stored secret.
 */
function buildSettingsPatch(
  form: InstanceFormState,
  settings: InstanceSettings,
): InstanceSettingsPatch | null {
  const oidc: OidcSettingsPatch = {}

  const issuer = form.issuer.trim()
  if (issuer !== settings.oidc.issuer) oidc.issuer = issuer === '' ? null : issuer
  const clientId = form.clientId.trim()
  if (clientId !== settings.oidc.clientId) oidc.clientId = clientId === '' ? null : clientId
  const clientSecret = form.clientSecret.trim()
  if (clientSecret !== '') oidc.clientSecret = clientSecret
  const redirectUri = form.redirectUri.trim()
  if (redirectUri !== settings.oidc.redirectUri) {
    oidc.redirectUri = redirectUri === '' ? null : redirectUri
  }
  const scopes = normalizeScopes(form.scopes)
  if (scopes !== normalizeScopes(settings.oidc.scopes)) {
    oidc.scopes = scopes === '' ? null : scopes
  }
  const defaultOrgSlug = form.defaultOrgSlug.trim()
  if (defaultOrgSlug !== (settings.oidc.defaultOrgSlug ?? '')) {
    oidc.defaultOrgSlug = defaultOrgSlug === '' ? null : defaultOrgSlug
  }
  if (form.autoProvision !== settings.oidc.autoProvision) {
    oidc.autoProvision = form.autoProvision
  }
  if (form.role !== settings.oidc.role) oidc.role = form.role

  const patch: InstanceSettingsPatch = {}
  if (Object.keys(oidc).length > 0) patch.oidc = oidc

  const retention = parseRetentionInput(form.auditRetentionDays)
  if ((retention === null || Number.isFinite(retention)) && retention !== settings.auditRetentionDays) {
    patch.auditRetentionDays = retention
  }

  const openchamberImage = form.openchamberImage.trim()
  if (openchamberImage !== settings.openchamberImage) {
    patch.openchamberImage = openchamberImage === '' ? null : openchamberImage
  }

  const openTerminalImage = form.openTerminalImage.trim()
  if (openTerminalImage !== settings.openTerminalImage) {
    patch.openTerminalImage = openTerminalImage === '' ? null : openTerminalImage
  }

  const emailHost = form.emailHost.trim()
  const emailFrom = form.emailFrom.trim()
  const emailUsername = form.emailUsername.trim()
  const emailPortText = form.emailPort.trim()
  const emailPort = emailPortText === '' ? null : Number(emailPortText)
  const emailPassword = form.emailPassword
  const emailEmpty =
    emailHost === '' &&
    emailFrom === '' &&
    emailUsername === '' &&
    emailPortText === '' &&
    emailPassword === ''
  const emailCleared = emailHost === '' && emailFrom === '' && emailPassword === ''
  if (emailCleared && settings.email.configured) {
    // Clearing the host and sender disables the saved provider (the env
    // fallback still applies when SMTP_URL is set). The seeded port,
    // username and TLS do not block the clear: they belong to the provider
    // being removed, and sending them as a partial patch would leave a
    // half-cleared record the server rejects.
    patch.email = null
  } else if (!emailEmpty) {
    const email: EmailSettingsPatch = {}
    const preset = emailPresetForForm(form)
    if (preset !== settings.email.preset) email.preset = preset
    if (emailHost !== settings.email.host) email.host = emailHost === '' ? null : emailHost
    if (emailPort !== settings.email.port) email.port = emailPort
    if (emailUsername !== settings.email.username) {
      email.username = emailUsername === '' ? null : emailUsername
    }
    if (emailPassword !== '') email.password = emailPassword
    if (form.emailTls !== settings.email.tls) email.tls = form.emailTls
    if (emailFrom !== settings.email.from) email.from = emailFrom === '' ? null : emailFrom
    if (Object.keys(email).length > 0) {
      if (settings.email.source !== 'settings') {
        // The form seeds from the effective (environment) provider, but the
        // database holds no stored provider: a partial patch would merge into
        // an empty record and fail validation (a host without a sender).
        // Save the whole provider instead.
        if (email.preset === undefined) email.preset = preset
        if (email.host === undefined) email.host = emailHost
        if (email.port === undefined) email.port = emailPort
        if (email.username === undefined && emailUsername !== '') {
          email.username = emailUsername
        }
        if (email.tls === undefined) email.tls = form.emailTls
        if (email.from === undefined) email.from = emailFrom
      }
      patch.email = email
    }
  }

  return patch.oidc !== undefined ||
    patch.email !== undefined ||
    patch.auditRetentionDays !== undefined ||
    patch.openchamberImage !== undefined ||
    patch.openTerminalImage !== undefined
    ? patch
    : null
}

/** Client-side checks mirroring the server's validation, per field. */
function validateInstanceForm(form: InstanceFormState): InstanceFieldErrors {
  const errors: InstanceFieldErrors = {}

  const issuer = form.issuer.trim()
  if (issuer.length > MAX_ISSUER_LENGTH) {
    errors.issuer = `Keep the issuer to ${MAX_ISSUER_LENGTH} characters or fewer.`
  } else if (issuer !== '' && !isHttpUrl(issuer)) {
    errors.issuer = 'Enter an absolute http(s) URL (for example https://idp.example.com/realms/acme).'
  }

  if (form.clientId.trim().length > MAX_CLIENT_ID_LENGTH) {
    errors.clientId = `Keep the client ID to ${MAX_CLIENT_ID_LENGTH} characters or fewer.`
  }

  const redirectUri = form.redirectUri.trim()
  if (redirectUri.length > MAX_REDIRECT_URI_LENGTH) {
    errors.redirectUri = `Keep the redirect URI to ${MAX_REDIRECT_URI_LENGTH} characters or fewer.`
  } else if (redirectUri !== '' && !isHttpUrl(redirectUri)) {
    errors.redirectUri = 'Enter an absolute http(s) URL, e.g. http://127.0.0.1:8787/api/auth/oidc/callback.'
  }

  const scopes = normalizeScopes(form.scopes)
  if (scopes.length > MAX_SCOPES_LENGTH) {
    errors.scopes = `Keep the scopes to ${MAX_SCOPES_LENGTH} characters or fewer.`
  } else if (scopes !== '') {
    const tokens = scopes.split(' ')
    if (!tokens.every((token) => /^[A-Za-z0-9._:-]+$/.test(token))) {
      errors.scopes = 'Use space-separated scope tokens (letters, digits, dot, dash, underscore, colon).'
    }
  }

  const defaultOrgSlug = form.defaultOrgSlug.trim()
  if (defaultOrgSlug.length > MAX_ORG_SLUG_LENGTH) {
    errors.defaultOrgSlug = `Keep the org slug to ${MAX_ORG_SLUG_LENGTH} characters or fewer.`
  } else if (defaultOrgSlug !== '' && !/^[a-z0-9][a-z0-9._-]*$/.test(defaultOrgSlug)) {
    errors.defaultOrgSlug =
      'Use a lowercase slug: letters, digits, dot, dash or underscore, starting with a letter or digit.'
  }

  const retention = form.auditRetentionDays.trim()
  if (retention !== '') {
    if (!/^\d+$/.test(retention)) {
      errors.auditRetentionDays = 'Enter a whole number of days (0 keeps everything).'
    } else if (Number(retention) > MAX_AUDIT_RETENTION_DAYS) {
      errors.auditRetentionDays = `Use ${MAX_AUDIT_RETENTION_DAYS} days or fewer.`
    }
  }

  const emailHost = form.emailHost.trim()
  if (emailHost.length > MAX_EMAIL_HOST_LENGTH) {
    errors.emailHost = `Keep the SMTP host to ${MAX_EMAIL_HOST_LENGTH} characters or fewer.`
  } else if (emailHost !== '' && !isEmailHostLike(emailHost)) {
    errors.emailHost = 'Enter a host name or IP address, e.g. smtp.example.com.'
  }

  const emailPortText = form.emailPort.trim()
  if (emailPortText !== '') {
    if (!/^\d+$/.test(emailPortText)) {
      errors.emailPort = 'Enter a port number (1–65535).'
    } else if (Number(emailPortText) < 1 || Number(emailPortText) > 65535) {
      errors.emailPort = 'Enter a port between 1 and 65535.'
    }
  }

  if (form.emailUsername.trim().length > MAX_EMAIL_ADDRESS_LENGTH) {
    errors.emailUsername = `Keep the SMTP username to ${MAX_EMAIL_ADDRESS_LENGTH} characters or fewer.`
  }

  const emailFrom = form.emailFrom.trim()
  if (emailFrom.length > MAX_EMAIL_ADDRESS_LENGTH) {
    errors.emailFrom = `Keep the sender address to ${MAX_EMAIL_ADDRESS_LENGTH} characters or fewer.`
  } else if (emailFrom !== '' && !isEmailAddressLike(emailFrom)) {
    errors.emailFrom = 'Enter an email address, e.g. hub@example.com.'
  }

  // A provider needs both a host and a sender; either alone is a half-config.
  if ((emailHost === '') !== (emailFrom === '')) {
    if (emailHost === '') {
      errors.emailHost = 'Enter an SMTP host, or clear the whole Email section to disable email.'
    } else {
      errors.emailFrom =
        'Enter the sender address, or clear the whole Email section to disable email.'
    }
  }
  if (form.emailPassword !== '' && emailHost === '') {
    errors.emailPassword = 'Enter an SMTP host to save a password.'
  }

  const image = form.openchamberImage.trim()
  if (image.length > MAX_OPENCHAMBER_IMAGE_LENGTH) {
    errors.openchamberImage = `Keep the image reference to ${MAX_OPENCHAMBER_IMAGE_LENGTH} characters or fewer.`
  } else if (image !== '' && !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(image)) {
    errors.openchamberImage =
      'Enter a container image reference, e.g. ghcr.io/openchamber/openchamber:latest.'
  }

  const openTerminalImage = form.openTerminalImage.trim()
  if (openTerminalImage.length > MAX_OPEN_TERMINAL_IMAGE_LENGTH) {
    errors.openTerminalImage = `Keep the image reference to ${MAX_OPEN_TERMINAL_IMAGE_LENGTH} characters or fewer.`
  } else if (
    openTerminalImage !== '' &&
    !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(openTerminalImage)
  ) {
    errors.openTerminalImage =
      'Enter a container image reference, e.g. ghcr.io/open-webui/open-terminal:latest.'
  }

  return errors
}

/** Map a failed PUT onto a field (`400` names the field) and/or a general message. */
function mapInstanceSaveError(err: unknown): { fields: InstanceFieldErrors; general: string } {
  if (err instanceof ApiError) {
    if (err.status === 401) {
      return {
        fields: {},
        general: 'Your session expired. Sign in again to change instance settings.',
      }
    }
    if (err.status === 403) {
      return {
        fields: {},
        general: 'Instance settings can only be changed by the instance administrator.',
      }
    }
    if (err.status === 503) {
      // INSTANCE_SECRET_KEY is missing/invalid: actionable, and about a
      // secret. The message names which one (OIDC client secret vs email
      // password), so the error lands on the right field.
      const field = /email/i.test(err.message) ? 'emailPassword' : 'clientSecret'
      return { fields: { [field]: err.message }, general: err.message }
    }
    const field = instanceFieldForMessage(err.message)
    if (err.status === 400 && field) return { fields: { [field]: err.message }, general: '' }
    if (err.status === 400 || err.status === 0) return { fields: {}, general: err.message }
  }
  return { fields: {}, general: `Could not save instance settings: ${errorMessage(err)}` }
}

/** Which form field a server validation message belongs to, when it names one. */
function instanceFieldForMessage(message: string): InstanceFieldKey | null {
  const text = message.trim()
  const mappings: ReadonlyArray<readonly [RegExp, InstanceFieldKey]> = [
    [/^oidc\.issuer\b/i, 'issuer'],
    [/^issuer\b/i, 'issuer'],
    [/^oidc\.clientId\b/i, 'clientId'],
    [/^clientId\b/i, 'clientId'],
    [/^oidc\.clientSecret\b/i, 'clientSecret'],
    [/^clientSecret\b/i, 'clientSecret'],
    [/^oidc\.redirectUri\b/i, 'redirectUri'],
    [/^oidc\.scopes\b/i, 'scopes'],
    [/^oidc\.defaultOrgSlug\b/i, 'defaultOrgSlug'],
    [/^oidc\.autoProvision\b/i, 'autoProvision'],
    [/^oidc\.role\b/i, 'role'],
    [/^email\.preset\b/i, 'emailHost'],
    [/^email\.host\b/i, 'emailHost'],
    [/^email\.port\b/i, 'emailPort'],
    [/^email\.username\b/i, 'emailUsername'],
    [/^email\.password\b/i, 'emailPassword'],
    [/^email\.tls\b/i, 'emailTls'],
    [/^email\.from\b/i, 'emailFrom'],
    [/^auditRetentionDays\b/i, 'auditRetentionDays'],
    [/^openchamberImage\b/i, 'openchamberImage'],
    [/^openTerminalImage\b/i, 'openTerminalImage'],
  ]
  for (const [pattern, field] of mappings) {
    if (pattern.test(text)) return field
  }
  return null
}

/** Notice on a successful save: the derived SSO and email states are the useful parts. */
function describeSavedSettings(settings: InstanceSettings): string {
  const sso = isSsoEnabled(settings)
    ? 'Saved. SSO is enabled: the login page now shows “Sign in with SSO”.'
    : 'Saved. SSO is disabled until both an issuer and a client ID are set.'
  return settings.email.configured
    ? `${sso} Email is configured: invitations are sent by email.`
    : sso
}

/** Human message for a failed test-email send. */
function testEmailErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to send a test email.'
    if (err.status === 403) {
      return 'Only the instance administrator can send a test email.'
    }
    if (err.status === 409) {
      return 'No email provider is configured yet — save one above first.'
    }
    if (err.status === 502 || err.status === 0) return err.message
  }
  return `Could not send the test email: ${errorMessage(err)}`
}

/** Human message for a failed GET /api/admin/settings probe. */
function instanceLoadErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to see instance settings.'
    if (err.status === 403) {
      return 'Instance settings can only be managed by the instance administrator.'
    }
    if (isApiUnavailable(err)) return 'Instance settings are not available on this server yet.'
    if (err.status === 0) return err.message
  }
  return `Could not load instance settings: ${errorMessage(err)}`
}

/** Human message for a failed GET /api/admin/system (the runtime panel). */
function systemErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to see runtime information.'
    if (err.status === 403) {
      return 'Runtime information can only be seen by the instance administrator.'
    }
    if (isApiUnavailable(err)) return 'Runtime information is not available on this server yet.'
    if (err.status === 0) return err.message
  }
  return `Could not load runtime information: ${errorMessage(err)}`
}

/**
 * Human message for a failed OpenChamber image pull.
 *
 * `400`/`502`/`503` carry the actionable server reason (invalid image, the
 * `docker pull` failure, docker unavailable) and are shown verbatim; session and
 * seat problems get their own wording.
 */
function pullErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to pull the image.'
    if (err.status === 403) {
      return 'Only the instance administrator can pull the OpenChamber image.'
    }
    if (err.status === 400 || err.status === 502 || err.status === 503) return err.message
    if (err.status === 0) return err.message
  }
  return `Could not pull the OpenChamber image: ${errorMessage(err)}`
}

/**
 * Human message for a failed image update + recreate.
 *
 * A partial failure is a `200` and never reaches this helper (the panel shows
 * the `updated`/`failed` lists instead). `400`/`502`/`503` carry the actionable
 * server reason (invalid image, the `docker pull` exit code, docker
 * unavailable) and are shown verbatim; session and seat problems get their own
 * wording. A `404`/`405` means an older server without the route.
 */
function updateErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to update the workspace image.'
    if (err.status === 403) {
      return 'Only the instance administrator can update the OpenChamber image.'
    }
    if (isApiUnavailable(err)) {
      return 'Updating the OpenChamber image is not available on this server yet.'
    }
    if (err.status === 400 || err.status === 502 || err.status === 503) return err.message
    if (err.status === 0) return err.message
  }
  return `Could not update the OpenChamber image: ${errorMessage(err)}`
}

/** One-line outcome of a (possibly partial) update, naming the image and counts. */
function describeUpdateResult(result: SystemUpdateResult): string {
  const image = result.image || 'the new image'
  const updated = result.updated.length
  const failed = result.failed.length
  if (updated === 0 && failed === 0) {
    return `Pulled ${image}. No managed OpenChamber workspaces needed recreating.`
  }
  if (failed === 0) {
    return `Updated ${workspaceCount(updated)} to ${image}.`
  }
  if (updated === 0) {
    return `Pulled ${image}, but no managed workspace could be recreated; the failed ones keep running their previous image.`
  }
  return `Updated ${workspaceCount(updated)} to ${image}; ${workspaceCount(failed)} failed and keep running their previous image.`
}

/** `1 managed workspace` / `3 managed workspaces`. */
function workspaceCount(count: number): string {
  return `${count} managed workspace${count === 1 ? '' : 's'}`
}

/** Display name of a workspace in the update lists (never any other field). */
function updateWorkspaceLabel(workspace: SystemUpdateWorkspace): string {
  return workspace.name || workspace.id || 'workspace'
}

/** Effective audit-retention wording: `0` keeps the whole log. */
function auditRetentionLabel(days: number): string {
  if (!Number.isFinite(days) || days <= 0) return 'Keep everything'
  return `${days} day${days === 1 ? '' : 's'}`
}

/** Trim, collapse whitespace and require at least one scope token. */
function normalizeScopes(value: string): string {
  return value.trim().split(/\s+/).filter((scope) => scope.length > 0).join(' ')
}

/** Blank means "fall back to the server default"; anything else must be a whole day count. */
function parseRetentionInput(value: string): number | null {
  const text = value.trim()
  if (text === '') return null
  const days = Number(text)
  return Number.isInteger(days) && days >= 0 ? days : Number.NaN
}

/** Absolute http(s) URL check (mirrors the server's `parseOptionalUrl`). */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Which preset the form's host/port/TLS match, or `custom`.
 *
 * Derived from the values (never stored in form state), so editing the host
 * after picking a preset flips the select back to Custom SMTP by itself.
 */
function emailPresetForForm(form: InstanceFormState): EmailPresetId {
  const host = form.emailHost.trim()
  const port = Number(form.emailPort.trim())
  for (const preset of EMAIL_PRESETS) {
    if (preset.id === 'custom') continue
    if (preset.host === host && preset.port === port && preset.tls === form.emailTls) {
      return preset.id
    }
  }
  return 'custom'
}

/** Plausible email address (mirrors the server's `isEmailAddress`). */
function isEmailAddressLike(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_EMAIL_ADDRESS_LENGTH &&
    /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)
  )
}

/** Plausible SMTP host name or IPv4 literal (mirrors the server's `isEmailHost`). */
function isEmailHostLike(value: string): boolean {
  if (value.length === 0 || value.length > MAX_EMAIL_HOST_LENGTH) return false
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return true
  return /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(
    value,
  )
}

/** Display label used in notices: the name with the email in parentheses. */
function memberLabel(member: Member): string {
  if (member.name && member.email && member.name !== member.email) {
    return `${member.name} <${member.email}>`
  }
  return member.name || member.email || 'the member'
}

/** `—` for a missing time; ISO date/time for parseable values; raw string otherwise. */
function formatCreatedAt(value: string): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString()
}

/** A missing API (older server) is a hint, not an error. */
function isApiUnavailable(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 405 || err.status === 501)
}

function memberErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to see members.'
    if (err.status === 403) return 'Members can only be managed by workspace owners and admins.'
    if (isApiUnavailable(err)) return 'Member management is not available on this server yet.'
    if (err.status === 0) return err.message
  }
  return `Could not load members: ${errorMessage(err)}`
}

function memberActionErrorMessage(
  err: unknown,
  verb: 'add' | 'role' | 'remove' | 'reset' | 'invite',
): string {
  if (err instanceof ApiError) {
    // A reset 401 is usually the admin's own re-authentication, not the session.
    if (err.status === 401 && verb === 'reset') return err.message
    if (err.status === 401) return 'Your session expired. Sign in again to manage members.'
    if (err.status === 403) return 'Members can only be managed by workspace owners and admins.'
    if (err.status === 0) return err.message
    // 400/409 carry the actionable server reasons verbatim: duplicate email,
    // last-owner protection, self-removal, invalid role, missing fields.
    if (err.status === 400 || err.status === 409 || err.status === 429 || err.status === 502) return err.message
  }
  const action =
    verb === 'add'
      ? 'add the member'
      : verb === 'role'
        ? 'change the role'
        : verb === 'remove'
          ? 'remove the member'
          : verb === 'reset'
            ? 'reset the password'
            : 'manage the invitation'
  return `Could not ${action}: ${errorMessage(err)}`
}

/* ------------------------------------------------------------------------- */
/* Email invitations (Settings → Members)                                    */
/* ------------------------------------------------------------------------- */

/**
 * Invite form + pending invites, rendered under the add-member form.
 *
 * When an email provider is configured (Settings → Instance → Email, or
 * `SMTP_URL`/`SMTP_FROM`), the create reply reports `emailSent: true` and
 * the invite is emailed; otherwise the admin copies the one-time link
 * (`/#invite=<token>`) and shares it out of band. The link is always shown
 * with a copy button as well, so email is never the only way in. The token
 * itself is never returned again and the list only shows each invite's state
 * (pending / expired / used); invites live 7 days and are single-use.
 */
/**
 * "Who can add devices" — the org's device-registration policy
 * (Settings → People). Manager-gated server-side (owners/admins only);
 * the owner toggle is locked on because owners can never be locked out
 * of adding devices. Each toggle saves the full role list immediately.
 */
export function DeviceRegistrationSection() {
  const [settings, setSettings] = useState<DeviceRegistrationSettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    getDeviceRegistrationSettings()
      .then((loaded) => {
        if (!cancelled) setSettings(loaded)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(deviceRegistrationErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function toggleRole(role: Role, allowed: boolean) {
    if (!settings || saving || role === 'owner') return
    const next = allowed
      ? [...settings.roles, role]
      : settings.roles.filter((entry) => entry !== role)
    setSaving(true)
    setSaveError('')
    setNotice('')
    try {
      const saved = await updateDeviceRegistrationSettings(next)
      setSettings(saved)
      setNotice('Saved. The change applies to new devices and pairing codes right away.')
    } catch (err) {
      setSaveError(deviceRegistrationErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SectionCard
      title="Who can add devices"
      description="Choose which roles can register a device or create a pairing code in this workspace. Devices people already added keep working either way, and a pairing code created while someone was allowed can still be claimed."
    >
      {loading ? <p className="empty-hint">Loading device settings…</p> : null}
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {settings ? (
        <div className="settings-stack-sm">
          {(['owner', 'admin', 'member'] as Role[]).map((role) => {
            const locked = role === 'owner'
            return (
              <Switch
                key={role}
                checked={settings.roles.includes(role)}
                disabled={locked || saving}
                onCheckedChange={(checked) => void toggleRole(role, checked)}
                label={MEMBER_ROLE_LABELS[role]}
                description={locked ? 'Always allowed' : undefined}
              />
            )
          })}
        </div>
      ) : null}
      {saveError ? <Banner tone="danger">{saveError}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}
    </SectionCard>
  )
}

function deviceRegistrationErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to change device settings.'
    if (err.status === 403) return 'Only workspace owners and admins can change who can add devices.'
    return err.message
  }
  return 'Something went wrong loading the device settings. Try again.'
}

export function MemberInvitations() {
  const [invites, setInvites] = useState<OrgInvite[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [unavailable, setUnavailable] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)

  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [role, setRole] = useState<Role>('member')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')
  const [created, setCreated] = useState<CreatedOrgInvite | null>(null)
  const [copied, setCopied] = useState(false)

  // Two-step revoke: "Revoke" arms the row, "Confirm" actually revokes.
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    listOrgInvites()
      .then((rows) => {
        if (cancelled) return
        setInvites(rows)
        setUnavailable(false)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setInvites(null)
        setError(memberActionErrorMessage(err, 'invite'))
        setUnavailable(isApiUnavailable(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const trimmedEmail = email.trim()
    const trimmedName = name.trim()
    if (!trimmedEmail) {
      setFormError('Enter the email address to invite.')
      return
    }
    if (!trimmedName) {
      setFormError('Enter the invitee’s name.')
      return
    }
    setBusy(true)
    setFormError('')
    setCreated(null)
    setCopied(false)
    setActionError('')
    try {
      const reply = await createOrgInvite({ email: trimmedEmail, name: trimmedName, role })
      setCreated(reply)
      setEmail('')
      setName('')
      setRole('member')
      setRefreshKey((key) => key + 1)
    } catch (err: unknown) {
      setFormError(memberActionErrorMessage(err, 'invite'))
    } finally {
      setBusy(false)
    }
  }

  async function handleCopy() {
    if (!created?.inviteUrl) return
    try {
      await navigator.clipboard.writeText(created.inviteUrl)
      setCopied(true)
    } catch {
      setCopied(false)
      // Clipboard unavailable (non-secure context): the link is selectable text.
    }
  }

  async function handleRevoke(invite: OrgInvite) {
    if (revokingId !== null) return
    setRevokingId(invite.id)
    setActionError('')
    try {
      await revokeOrgInvite(invite.id)
      setConfirmingId(null)
      setRefreshKey((key) => key + 1)
    } catch (err: unknown) {
      setActionError(memberActionErrorMessage(err, 'invite'))
    } finally {
      setRevokingId(null)
    }
  }

  const pending = (invites ?? []).filter((invite) => invite.status === 'pending')

  return (
    <div className="settings-section" aria-label="Email invitations">
      <div className="instance-section">
        <SectionTile icon={TILE.userPlus} />
        <span>
          Invitations{' '}
          <Hint text="A single-use link the invitee opens to create their own account (7 days, then it expires). When an email provider is configured the invitation is emailed; otherwise copy the link and share it yourself — the link is only shown once." />
        </span>
        {loading ? <span className="muted small">Loading…</span> : null}
      </div>

      <p className="muted small settings-zero-margin">
        When an email provider is configured (Settings → Instance → Email), invitations are
        emailed; otherwise create one, copy the link and share it with the invitee — the link
        is only shown once.
      </p>

      {!unavailable ? (
        <form className="member-form" onSubmit={handleCreate} aria-label="Invite a member">
          <div className="field">
            <label htmlFor="settings-invite-email">Email</label>
            <input
              id="settings-invite-email"
              type="email"
              placeholder="teammate@example.com"
              value={email}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setEmail(event.target.value)
                setFormError('')
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="settings-invite-name">Name</label>
            <input
              id="settings-invite-name"
              placeholder="Alex Doe"
              value={name}
              autoComplete="off"
              onChange={(event) => {
                setName(event.target.value)
                setFormError('')
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="settings-invite-role">Role</label>
            <select
              id="settings-invite-role"
              value={role}
              onChange={(event) => {
                setRole(event.target.value as Role)
                setFormError('')
              }}
            >
              {MEMBER_INVITE_ROLES.map((option) => (
                <option key={option} value={option}>
                  {MEMBER_ROLE_LABELS[option]}
                </option>
              ))}
            </select>
          </div>
          {formError ? <Banner tone="danger">{formError}</Banner> : null}
          <div className="member-form-actions">
            <button
              type="submit"
              className="primary"
              disabled={busy || !email.trim() || !name.trim()}
            >
              {busy ? 'Creating…' : 'Create invitation'}
            </button>
          </div>
        </form>
      ) : null}

      {created?.inviteUrl ? (
        <Banner tone="ok">
          <div className="settings-stack-sm">
            <p className="settings-zero-margin">
              Invitation created for {created.invite?.email ?? 'the invitee'}.
              {created.emailSent
                ? ' The invitation was emailed. The link below also works — share it if the email does not arrive (it expires in 7 days and works once):'
                : created.mailerConfigured && !created.publicUrlConfigured
                  ? ' It was not emailed: PUBLIC_URL is not set, so the hub does not know the address members reach it at and will not guess one. Share the link below — it expires in 7 days and works once:'
                  : ' No email provider is configured, so share the link below — it expires in 7 days and works once:'}
            </p>
            <code className="settings-code-block">{created.inviteUrl}</code>
            <ButtonGroup>
              <button type="button" className="secondary small" onClick={() => void handleCopy()}>
                {copied ? 'Copied' : 'Copy link'}
              </button>
              <button
                type="button"
                className="ghost small"
                onClick={() => {
                  setCreated(null)
                  setCopied(false)
                }}
              >
                Dismiss
              </button>
            </ButtonGroup>
          </div>
        </Banner>
      ) : null}

      {actionError ? <Banner tone="danger">{actionError}</Banner> : null}

      {error ? (
        <Banner
          tone="danger"
          action={
            <button
              type="button"
              className="ghost small"
              onClick={() => setRefreshKey((key) => key + 1)}
              disabled={loading}
            >
              {loading ? 'Retrying…' : 'Try again'}
            </button>
          }
        >
          {error}
        </Banner>
      ) : null}

      {!error && !loading && pending.length === 0 ? (
        <EmptyState
          title="No pending invitations"
          description="Create an invitation above to generate a 7-day single-use onboarding link."
        />
      ) : null}

      {!error && pending.length > 0 ? (
        <DataTable ariaLabel="Pending invitations">
          <thead>
            <tr>
              <th scope="col">Email</th>
              <th scope="col">Name</th>
              <th scope="col">Role</th>
              <th scope="col">Expires</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {pending.map((invite) => {
              const confirming = confirmingId === invite.id
              const revoking = revokingId === invite.id
              return (
                <tr key={invite.id}>
                  <td className="member-email">{invite.email || '—'}</td>
                  <td className="member-name">{invite.name || '—'}</td>
                  <td className="member-role">{MEMBER_ROLE_LABELS[invite.role]}</td>
                  <td className="member-created" title={invite.expiresAt || undefined}>
                    {formatCreatedAt(invite.expiresAt)}
                  </td>
                  <td className="member-actions">
                    <ButtonGroup align="end" className="member-actions-group">
                      {confirming ? (
                        <>
                          <span className="member-confirm">Revoke?</span>
                          <button
                            type="button"
                            className="danger small"
                            disabled={revoking}
                            onClick={() => void handleRevoke(invite)}
                          >
                            {revoking ? 'Revoking…' : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            className="ghost small"
                            disabled={revoking}
                            onClick={() => setConfirmingId(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="ghost danger small"
                          disabled={revokingId !== null}
                          onClick={() => {
                            setConfirmingId(invite.id)
                            setActionError('')
                          }}
                        >
                          Revoke
                        </button>
                      )}
                    </ButtonGroup>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </DataTable>
      ) : null}
    </div>
  )
}

/* ------------------------------------------------------------------------- */
/* Instance admins (Settings → Instance)                                     */
/* ------------------------------------------------------------------------- */

/**
 * Instance-admin seats, rendered under the instance settings form.
 *
 * The seat is a server seat, not an org role: the first account that ever
 * registered holds it initially, and any seat-holder can grant it to another
 * user (by email) or transfer it. The server refuses revoking the last seat
 * holder (`409`) and a transfer revokes the caller's seat atomically — the
 * panel warns about that before confirming.
 */
/** Hub backup / restore (instance admin only; see docs/backup-restore.md). */
export function BackupRestoreSection() {
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState('')
  const [archive, setArchive] = useState<unknown>(null)
  const [fileName, setFileName] = useState('')
  const [fileError, setFileError] = useState('')
  const [confirmText, setConfirmText] = useState('')
  const [restoring, setRestoring] = useState(false)
  const [restoreError, setRestoreError] = useState('')
  const [restored, setRestored] = useState<{ tables: number; rows: number } | null>(null)
  // Fresh re-authentication (#68): the hub won't download or restore a
  // whole-hub backup on a session cookie alone. Password accounts
  // re-enter their password (plus a two-factor code when enabled);
  // SSO-only accounts instead need a sign-in from the last 10 minutes,
  // which the hub checks itself.
  const [reauthPassword, setReauthPassword] = useState('')
  const [reauthTotp, setReauthTotp] = useState('')
  const [totpStatus, setTotpStatus] = useState<{ enabled: boolean; ssoOnly?: boolean } | null>(null)
  useEffect(() => {
    let active = true
    void getTotpStatus()
      .then((status) => {
        if (active) setTotpStatus(status)
      })
      .catch(() => {
        if (active) setTotpStatus(null)
      })
    return () => {
      active = false
    }
  }, [])
  const ssoOnly = totpStatus?.ssoOnly === true
  const reauth = ssoOnly ? { totpCode: reauthTotp } : { password: reauthPassword, totpCode: reauthTotp }
  const reauthReady = ssoOnly || reauthPassword.length > 0

  async function handleDownload() {
    if (downloading) return
    setDownloading(true)
    setDownloadError('')
    try {
      const blob = await downloadBackup(reauth)
      setReauthTotp('')
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'overseeker-backup.json'
      a.click()
      URL.revokeObjectURL(url)
    } catch (err: unknown) {
      setDownloadError(errorMessage(err))
    } finally {
      setDownloading(false)
    }
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    setArchive(null)
    setFileName('')
    setFileError('')
    setRestored(null)
    if (!file) return
    try {
      const parsed: unknown = JSON.parse(await file.text())
      setArchive(parsed)
      setFileName(file.name)
    } catch {
      setFileError('That file is not valid JSON — choose an unmodified backup file.')
    }
  }

  async function handleRestore() {
    if (restoring || archive === null || confirmText !== 'RESTORE') return
    setRestoring(true)
    setRestoreError('')
    try {
      const result = await restoreBackup(archive, reauth)
      setRestored(result.restored)
    } catch (err: unknown) {
      setRestoreError(errorMessage(err))
    } finally {
      setRestoring(false)
    }
  }

  if (restored) {
    return (
      <div className="settings-section" aria-label="Backup and restore">
        <div className="instance-section">
          <SectionTile icon={TILE.archive} />
          <span>Backup &amp; restore</span>
        </div>
        <Banner tone="ok">
          Restore complete: {restored.rows} rows across {restored.tables} tables. Every session —
          including yours — was invalidated, so sign in again to continue.
        </Banner>
        <ButtonGroup>
          <button type="button" className="primary small" onClick={() => window.location.reload()}>
            Reload &amp; sign in again
          </button>
        </ButtonGroup>
      </div>
    )
  }

  return (
    <div className="settings-section" aria-label="Backup and restore">
      <div className="instance-section">
        <SectionTile icon={TILE.archive} />
        <span>
          Backup &amp; restore{' '}
          <Hint text="Download a JSON backup of every table in this hub, or restore one. Restoring replaces ALL data and signs everyone out." />
        </span>
      </div>
      <Banner tone="warn" role="alert">
        A backup is only restorable with the <strong>same INSTANCE_SECRET_KEY</strong> this hub uses
        now: provider credentials, the push (VAPID) key, OIDC secrets and other sealed values stay
        encrypted in the archive and will be undecryptable under a different key. The key itself is
        never in the archive — back it up separately.
      </Banner>
      {ssoOnly ? (
        <p className="muted small settings-zero-margin">
          Your account signs in through an identity provider, so there&apos;s no hub password to
          re-enter. Instead, downloading or restoring a backup needs a sign-in from the last 10
          minutes — if yours is older, sign out, sign back in, and return here.
        </p>
      ) : (
        <label className="small field">
          <span>Current password (required to download or restore a backup):</span>
          <input
            type="password"
            value={reauthPassword}
            onChange={(e) => setReauthPassword(e.target.value)}
            autoComplete="current-password"
          />
        </label>
      )}
      {totpStatus?.enabled ? (
        <label className="small field">
          <span>
            Two-factor code (each code works once — a failed restore burns it, so wait for the next
            code before retrying):
          </span>
          <input
            type="text"
            value={reauthTotp}
            onChange={(e) => setReauthTotp(e.target.value)}
            autoComplete="one-time-code"
            inputMode="numeric"
          />
        </label>
      ) : null}
      <div className="settings-stack-sm">
        <ButtonGroup>
          <button
            type="button"
            className="secondary small"
            disabled={downloading || !reauthReady}
            onClick={() => void handleDownload()}
          >
            {downloading ? 'Preparing…' : 'Download backup'}
          </button>
        </ButtonGroup>
        {downloadError ? <Banner tone="danger">{downloadError}</Banner> : null}
      </div>
      <label className="small field">
        <span>Restore from a backup file (replaces ALL current data):</span>
        <input type="file" accept="application/json,.json" onChange={(e) => void handleFile(e)} />
      </label>
      {fileName ? <div className="muted small">Selected: {fileName}</div> : null}
      {fileError ? <Banner tone="danger">{fileError}</Banner> : null}
      <label className="small field">
        <span>Type RESTORE to confirm:</span>
        <input
          type="text"
          value={confirmText}
          onChange={(e) => setConfirmText(e.target.value)}
          placeholder="RESTORE"
          autoComplete="off"
        />
      </label>
      <div className="settings-stack-sm">
        <ButtonGroup>
          <button
            type="button"
            className="danger small"
            disabled={restoring || archive === null || confirmText !== 'RESTORE' || !reauthReady}
            onClick={() => void handleRestore()}
          >
            {restoring ? 'Restoring…' : 'Restore backup'}
          </button>
        </ButtonGroup>
        {restoreError ? <Banner tone="danger">{restoreError}</Banner> : null}
      </div>
      <p className="muted small settings-zero-margin">
        Restore is validated completely before anything changes and runs as a single transaction: a
        bad or incompatible archive leaves current data untouched. A backup from an older hub —
        including one taken right before an upgrade — restores here and is migrated on the way in;
        only a backup from a newer hub is refused. Sessions and other transient credentials are
        never in a backup, so after a successful restore every user must sign in again.
      </p>
    </div>
  )
}

export function InstanceAdminsSection({ currentUserId }: { currentUserId?: string }) {
  const [admins, setAdmins] = useState<InstanceAdmin[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const [notice, setNotice] = useState('')

  const [grantEmail, setGrantEmail] = useState('')
  const [grantBusy, setGrantBusy] = useState(false)
  const [grantError, setGrantError] = useState('')

  // Two-step revoke: "Revoke" arms the row, "Confirm" actually revokes.
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [revokeError, setRevokeError] = useState('')

  const [transferEmail, setTransferEmail] = useState('')
  const [transferBusy, setTransferBusy] = useState(false)
  const [transferConfirming, setTransferConfirming] = useState(false)
  const [transferError, setTransferError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    listInstanceAdmins()
      .then((rows) => {
        if (cancelled) return
        setAdmins(rows)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setAdmins(null)
        setError(instanceAdminErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  async function handleGrant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (grantBusy) return
    const trimmed = grantEmail.trim()
    if (!trimmed) {
      setGrantError('Enter the email of an existing user to grant the seat to.')
      return
    }
    setGrantBusy(true)
    setGrantError('')
    setNotice('')
    try {
      const rows = await grantInstanceAdmin({ email: trimmed })
      setAdmins(rows)
      setGrantEmail('')
      setNotice(`Granted the instance-admin seat to ${trimmed}.`)
    } catch (err: unknown) {
      setGrantError(instanceAdminErrorMessage(err))
    } finally {
      setGrantBusy(false)
    }
  }

  async function handleRevoke(admin: InstanceAdmin) {
    if (revokingId !== null) return
    setRevokingId(admin.userId)
    setRevokeError('')
    setNotice('')
    try {
      const rows = await revokeInstanceAdmin(admin.userId)
      setAdmins(rows)
      setConfirmingId(null)
      setNotice(`Revoked the instance-admin seat from ${admin.email || admin.name}.`)
    } catch (err: unknown) {
      setRevokeError(instanceAdminErrorMessage(err))
    } finally {
      setRevokingId(null)
    }
  }

  async function handleTransfer() {
    if (transferBusy) return
    const trimmed = transferEmail.trim()
    if (!trimmed) {
      setTransferError('Enter the email of an existing user to transfer the seat to.')
      return
    }
    setTransferBusy(true)
    setTransferError('')
    setNotice('')
    try {
      const rows = await transferInstanceAdmin({ email: trimmed })
      setAdmins(rows)
      setTransferEmail('')
      setTransferConfirming(false)
      setNotice(`Transferred the instance-admin seat to ${trimmed}. You no longer hold it.`)
    } catch (err: unknown) {
      setTransferError(instanceAdminErrorMessage(err))
    } finally {
      setTransferBusy(false)
    }
  }

  return (
    <div className="settings-section" aria-label="Instance admins">
      <div className="instance-section">
        <SectionTile icon={TILE.shield} />
        <span>
          Instance admins{' '}
          <Hint text="Who may change this server's settings. The first account that registered holds the seat initially; any seat holder can grant it to another user or transfer it. The last seat holder cannot be removed." />
        </span>
        {loading ? <span className="muted small">Loading…</span> : null}
      </div>

      {notice ? <Banner tone="ok">{notice}</Banner> : null}
      {error ? <Banner tone="danger">{error}</Banner> : null}

      {!error && admins !== null && admins.length > 0 ? (
        <DataTable ariaLabel="Instance administrators">
          <thead>
            <tr>
              <th scope="col">Email</th>
              <th scope="col">Name</th>
              <th scope="col">Since</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {admins.map((admin) => {
              const isMe = Boolean(currentUserId) && admin.userId === currentUserId
              const confirming = confirmingId === admin.userId
              const revoking = revokingId === admin.userId
              return (
                <Fragment key={admin.userId}>
                  <tr>
                    <td className="member-email">
                      <span title={admin.email || undefined}>{admin.email || '—'}</span>
                      {isMe ? (
                        <Tag tone="accent" className="member-you">
                          you
                        </Tag>
                      ) : null}
                    </td>
                    <td className="member-name">{admin.name || '—'}</td>
                    <td className="member-created" title={admin.createdAt || undefined}>
                      {formatCreatedAt(admin.createdAt)}
                    </td>
                    <td className="member-actions">
                      <ButtonGroup align="end" className="member-actions-group">
                        {confirming ? (
                          <>
                            <span className="member-confirm">Revoke?</span>
                            <button
                              type="button"
                              className="danger small"
                              disabled={revoking}
                              onClick={() => void handleRevoke(admin)}
                            >
                              {revoking ? 'Revoking…' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              className="ghost small"
                              disabled={revoking}
                              onClick={() => setConfirmingId(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="ghost danger small"
                            disabled={revokingId !== null}
                            title={
                              isMe
                                ? 'Revoking your own seat; the server refuses when you are the last instance admin'
                                : 'Revoke this instance-admin seat'
                            }
                            onClick={() => {
                              setConfirmingId(admin.userId)
                              setRevokeError('')
                              setNotice('')
                            }}
                          >
                            Revoke
                          </button>
                        )}
                      </ButtonGroup>
                    </td>
                  </tr>
                  {revokeError && confirming ? (
                    <tr className="member-error-row">
                      <td colSpan={4}>
                        <Banner
                          tone="danger"
                          action={
                            <button
                              type="button"
                              className="ghost small"
                              onClick={() => setRevokeError('')}
                            >
                              Dismiss
                            </button>
                          }
                        >
                          {revokeError}
                        </Banner>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              )
            })}
          </tbody>
        </DataTable>
      ) : null}

      {!error && !loading && admins !== null && admins.length === 0 ? (
        <EmptyState title="No instance admins" description="Grant an instance-admin seat below." />
      ) : null}

      <form className="member-form" onSubmit={handleGrant} aria-label="Grant instance admin">
        <div className="field">
          <label htmlFor="settings-grant-admin-email">Grant the seat to</label>
          <input
            id="settings-grant-admin-email"
            type="email"
            placeholder="teammate@example.com"
            value={grantEmail}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setGrantEmail(event.target.value)
              setGrantError('')
            }}
          />
          <span className="muted small">
            <Hint text="The user must already have an account. Granting adds a seat holder; it does not remove yours." />
          </span>
        </div>
        {grantError ? <div className="error">{grantError}</div> : null}
        <div className="member-form-actions">
          <button type="submit" className="primary" disabled={grantBusy || !grantEmail.trim()}>
            {grantBusy ? 'Granting…' : 'Grant seat'}
          </button>
        </div>
      </form>

      <form
        className="member-form"
        aria-label="Transfer instance admin seat"
        onSubmit={(event) => {
          event.preventDefault()
          if (transferConfirming) void handleTransfer()
        }}
      >
        <div className="field">
          <label htmlFor="settings-transfer-admin-email">Transfer the seat to</label>
          <input
            id="settings-transfer-admin-email"
            type="email"
            placeholder="teammate@example.com"
            value={transferEmail}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setTransferEmail(event.target.value)
              setTransferError('')
              setTransferConfirming(false)
            }}
          />
          <span className="muted small">
            <Hint text="Transfers the seat atomically: the new holder gains it and you lose it in the same step. Use grant above if you want to keep yours." />
          </span>
        </div>
        {transferError ? <div className="error">{transferError}</div> : null}
        <div className="member-form-actions">
          {transferConfirming ? (
            <>
              <span className="member-confirm">
                Transfer the seat and lose your own access?
              </span>
              <button
                type="button"
                className="danger small"
                disabled={transferBusy || !transferEmail.trim()}
                onClick={() => void handleTransfer()}
              >
                {transferBusy ? 'Transferring…' : 'Confirm transfer'}
              </button>
              <button
                type="button"
                className="ghost small"
                disabled={transferBusy}
                onClick={() => setTransferConfirming(false)}
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={!transferEmail.trim()}
              onClick={() => {
                setTransferError('')
                setTransferConfirming(true)
              }}
            >
              Transfer seat
            </button>
          )}
        </div>
      </form>
    </div>
  )
}

/** Human message for a failed instance-admins call. */
function instanceAdminErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to manage instance admins.'
    if (err.status === 403) return 'Instance admins can only be managed by an instance admin.'
    if (err.status === 0) return err.message
    if (err.status === 400 || err.status === 404 || err.status === 409) return err.message
  }
  return `Could not manage instance admins: ${errorMessage(err)}`
}

/* ------------------------------------------------------------------------- */
/* Quota editor (Settings → Quota)                                           */
/* ------------------------------------------------------------------------- */

/**
 * Monthly token quota for this workspace (Settings → Quota).
 *
 * Reuses the same `GET/PUT /api/usage/quota` the Usage panel uses — a UI
 * surface, not a new quota model. Blank means no cap. Owners/admins only.
 */
export function QuotaSettingsSection({ refreshKey }: { refreshKey: number }) {
  const [quota, setQuota] = useState<UsageQuota | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [limit, setLimit] = useState('')
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')
  const [memberQuotas, setMemberQuotas] = useState<MemberQuotasResponse | null>(null)
  const [memberDrafts, setMemberDrafts] = useState<Record<string, string>>({})
  const [memberBusyId, setMemberBusyId] = useState<string | null>(null)
  const [memberError, setMemberError] = useState('')
  const [memberNotice, setMemberNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    Promise.all([getUsageQuota(), getMemberQuotas().catch(() => null)])
      .then(([next, nextMembers]) => {
        if (cancelled) return
        setQuota(next)
        setLimit(next.monthlyTokenLimit === null ? '' : String(next.monthlyTokenLimit))
        if (nextMembers) {
          setMemberQuotas(nextMembers)
          const drafts: Record<string, string> = {}
          for (const m of nextMembers.members) {
            drafts[m.userId] =
              m.customMonthlyTokenLimit === null ? '' : String(m.customMonthlyTokenLimit)
          }
          setMemberDrafts(drafts)
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setQuota(null)
        setError(quotaErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  async function handleSaveMemberLimit(member: MemberQuotaEntry, clear = false) {
    if (memberBusyId) return
    const raw = clear ? '' : (memberDrafts[member.userId] ?? '').trim()
    if (raw !== '' && !/^\d+$/.test(raw)) {
      setMemberError('Enter a whole number of tokens, or clear to inherit the workspace default.')
      return
    }
    setMemberBusyId(member.userId)
    setMemberError('')
    setMemberNotice('')
    try {
      const updated = await updateMemberQuota(member.userId, raw === '' ? null : Number(raw))
      setMemberQuotas((prev) =>
        prev
          ? {
              ...prev,
              members: prev.members.map((m) => (m.userId === updated.userId ? updated : m)),
            }
          : prev,
      )
      setMemberDrafts((prev) => ({
        ...prev,
        [updated.userId]:
          updated.customMonthlyTokenLimit === null ? '' : String(updated.customMonthlyTokenLimit),
      }))
      setMemberNotice(
        updated.customMonthlyTokenLimit === null
          ? `Reset ${updated.name} to the workspace per-user default.`
          : `Set ${updated.name}'s monthly token cap to ${updated.customMonthlyTokenLimit.toLocaleString()} tokens.`,
      )
    } catch (err: unknown) {
      setMemberError(quotaErrorMessage(err))
    } finally {
      setMemberBusyId(null)
    }
  }

  const dirty =
    quota !== null &&
    (limit.trim() === ''
      ? quota.monthlyTokenLimit !== null
      : Number(limit.trim()) !== quota.monthlyTokenLimit)

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const trimmed = limit.trim()
    if (trimmed !== '' && !/^\d+$/.test(trimmed)) {
      setFormError('Enter a whole number of tokens, or leave blank for no cap.')
      return
    }
    setSaving(true)
    setFormError('')
    setNotice('')
    try {
      const next = await updateUsageQuota(trimmed === '' ? null : Number(trimmed))
      setQuota(next)
      setLimit(next.monthlyTokenLimit === null ? '' : String(next.monthlyTokenLimit))
      setNotice(
        next.monthlyTokenLimit === null
          ? 'Saved. The workspace now has no monthly token cap.'
          : `Saved. Monthly token limit is ${next.monthlyTokenLimit.toLocaleString()} tokens.`,
      )
    } catch (err: unknown) {
      setFormError(quotaErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="settings-section" aria-label="Monthly token quota">
      <div className="instance-section">
        <SectionTile icon={TILE.chart} />
        <span>
          Quota{' '}
          <Hint text="The monthly token cap for this workspace, shared with the Usage panel. Blank means no cap; the cap is enforced when a run would exceed the remaining tokens." />
        </span>
        {loading ? <span className="muted small">Loading…</span> : null}
      </div>

      {error ? (
        <Banner
          tone="danger"
          action={
            <button
              type="button"
              className="ghost small"
              onClick={() => setNotice('')}
              disabled={loading}
            >
              Dismiss
            </button>
          }
        >
          {error}
        </Banner>
      ) : null}

      {!error && quota ? (
        <>
          <p className="muted small settings-zero-margin">
            Used this period: <strong>{quota.usedTokens.toLocaleString()}</strong> tokens
            {quota.remainingTokens !== null
              ? ` · remaining: ${quota.remainingTokens.toLocaleString()} tokens`
              : ' · no cap'}
            {quota.periodStart ? ` · since ${formatCreatedAt(quota.periodStart)}` : ''}
          </p>
          <form className="member-form" onSubmit={handleSave} aria-label="Edit monthly token limit">
            <div className="field">
              <label htmlFor="settings-quota-limit">Monthly token limit</label>
              <input
                id="settings-quota-limit"
                type="number"
                min={0}
                step={1}
                placeholder="No cap"
                value={limit}
                onChange={(event) => {
                  setLimit(event.target.value)
                  setFormError('')
                }}
              />
              <span className="muted small">
                <Hint text="Blank removes the cap. Runs that would exceed the remaining tokens are refused." />
              </span>
            </div>
            {formError ? <Banner tone="danger">{formError}</Banner> : null}
            {notice ? <Banner tone="ok">{notice}</Banner> : null}
            <div className="member-form-actions">
              <button type="submit" className="primary" disabled={saving || !dirty}>
                {saving ? 'Saving…' : 'Save quota'}
              </button>
              <span className="muted small">Owners and admins only.</span>
            </div>
          </form>
        </>
      ) : null}

      {!error && !loading && !quota ? (
        <EmptyState title="No quota configured" description="Save a monthly token cap above." />
      ) : null}

      {!error && memberQuotas ? (
        <div className="settings-subbox">
          <div className="settings-inline-row">
            <strong className="small">Per-user monthly token caps</strong>
            <span className="muted small">
              Workspace default:{' '}
              {memberQuotas.orgDefaultPerUserLimit !== null
                ? `${memberQuotas.orgDefaultPerUserLimit.toLocaleString()} tokens/month`
                : 'Unlimited (set in Workspace → Governance)'}
            </span>
          </div>
          <p className="muted small settings-zero-margin">
            Override the monthly token cap for individual members. Leave blank to inherit the
            workspace default.
          </p>
          {memberError ? <Banner tone="danger">{memberError}</Banner> : null}
          {memberNotice ? <Banner tone="ok">{memberNotice}</Banner> : null}
          <ul className="list settings-list-flush">
            {memberQuotas.members.map((member) => {
              const draft = memberDrafts[member.userId] ?? ''
              const isBusy = memberBusyId === member.userId
              const isDirty =
                draft.trim() === ''
                  ? member.customMonthlyTokenLimit !== null
                  : Number(draft.trim()) !== member.customMonthlyTokenLimit
              return (
                <li key={member.userId} className="settings-item-row">
                  <div className="settings-item-main">
                    <div className="settings-item-title-row">
                      <strong>{member.name}</strong>
                      <Tag tone="neutral">{member.role}</Tag>
                      {member.customMonthlyTokenLimit !== null ? (
                        <Tag tone="accent">Custom cap</Tag>
                      ) : null}
                    </div>
                    <span className="muted small">
                      {member.email} · {member.usedTokens.toLocaleString()} tokens used this month
                      {member.effectiveMonthlyTokenLimit !== null
                        ? ` / ${member.effectiveMonthlyTokenLimit.toLocaleString()} cap`
                        : ' / unlimited'}
                    </span>
                  </div>
                  <div className="settings-inline-row">
                    <input
                      type="number"
                      min={0}
                      step={1}
                      aria-label={`Monthly token cap for ${member.name}`}
                      placeholder={
                        memberQuotas.orgDefaultPerUserLimit !== null
                          ? `Default (${memberQuotas.orgDefaultPerUserLimit.toLocaleString()})`
                          : 'Unlimited'
                      }
                      value={draft}
                      disabled={isBusy}
                      onChange={(event) => {
                        setMemberDrafts((prev) => ({
                          ...prev,
                          [member.userId]: event.target.value,
                        }))
                        setMemberError('')
                      }}
                    />
                    <ButtonGroup>
                      <button
                        type="button"
                        className="secondary small"
                        disabled={isBusy || !isDirty}
                        onClick={() => void handleSaveMemberLimit(member, false)}
                      >
                        {isBusy ? 'Saving…' : 'Save'}
                      </button>
                      {member.customMonthlyTokenLimit !== null ? (
                        <button
                          type="button"
                          className="ghost small"
                          disabled={isBusy}
                          onClick={() => void handleSaveMemberLimit(member, true)}
                        >
                          Use default
                        </button>
                      ) : null}
                    </ButtonGroup>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/** Human message for a failed quota call. */
function quotaErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to see the quota.'
    if (err.status === 403) return 'The quota can only be managed by workspace owners and admins.'
    if (err.status === 0) return err.message
    if (err.status === 400) return err.message
  }
  return `Could not load the quota: ${errorMessage(err)}`
}

/* ------------------------------------------------------------------------- */
/* Per-org SSO defaults (Settings → SSO)                                     */
/* ------------------------------------------------------------------------- */

/**
 * Per-org SSO defaults (Settings → SSO).
 *
 * The org records its preferred IdP issuer (a guard, not a second IdP — the
 * deployment still has one IdP), the default role for SSO-provisioned members,
 * and a group→role mapping applied at provisioning time from the IdP's
 * `groups` claim. Existing members' roles never change on a later login.
 * Owners/admins only.
 */
export function OrgOidcSettingsSection({ refreshKey }: { refreshKey: number }) {
  const [settings, setSettings] = useState<OrgOidcSettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const [issuer, setIssuer] = useState('')
  const [defaultRole, setDefaultRole] = useState('') // '' = deployment default
  const [mapping, setMapping] = useState<GroupRoleMapping[]>([])
  const [newGroup, setNewGroup] = useState('')
  const [newRole, setNewRole] = useState<Role>('member')
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    getOrgOidcSettings()
      .then((next) => {
        if (cancelled) return
        setSettings(next)
        setIssuer(next.issuer ?? '')
        setDefaultRole(next.defaultRole ?? '')
        setMapping(next.groupRoleMapping)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setSettings(null)
        setError(orgOidcErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  const dirty =
    settings !== null &&
    (issuer.trim() !== (settings.issuer ?? '') ||
      defaultRole !== (settings.defaultRole ?? '') ||
      JSON.stringify(mapping) !== JSON.stringify(settings.groupRoleMapping))

  function addMapping() {
    const group = newGroup.trim()
    if (!group) {
      setFormError('Enter an IdP group name to map.')
      return
    }
    if (mapping.some((entry) => entry.group === group)) {
      setFormError(`“${group}” is already mapped — remove it first to change its role.`)
      return
    }
    setMapping((current) => [...current, { group, role: newRole }])
    setNewGroup('')
    setNewRole('member')
    setFormError('')
    setNotice('')
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const trimmedIssuer = issuer.trim()
    if (trimmedIssuer !== '' && !/^https?:\/\/.+/.test(trimmedIssuer)) {
      setFormError('Enter an absolute http(s) issuer URL, or leave blank for the deployment default.')
      return
    }
    setSaving(true)
    setFormError('')
    setNotice('')
    try {
      const patch: OrgOidcSettingsPatch = {
        issuer: trimmedIssuer === '' ? null : trimmedIssuer,
        defaultRole: defaultRole === '' ? null : (defaultRole as Role),
        groupRoleMapping: mapping,
      }
      const next = await updateOrgOidcSettings(patch)
      setSettings(next)
      setIssuer(next.issuer ?? '')
      setDefaultRole(next.defaultRole ?? '')
      setMapping(next.groupRoleMapping)
      setNotice('Saved. The defaults apply to members provisioned by SSO from now on.')
    } catch (err: unknown) {
      setFormError(orgOidcErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="settings-section" aria-label="Per-org SSO defaults">
      <div className="instance-section">
        <SectionTile icon={TILE.id} />
        <span>
          SSO defaults{' '}
          <Hint text="Which IdP issuer this org expects and which role SSO-provisioned members get. The deployment still has one IdP; the org issuer only guards which logins may join this org. Group mappings apply at provisioning time only." />
        </span>
        {loading ? <span className="muted small">Loading…</span> : null}
      </div>

      {error ? <Banner tone="danger">{error}</Banner> : null}

      {!error && settings ? (
        <form className="member-form" onSubmit={handleSave} aria-label="Per-org SSO defaults">
          <div className="field">
            <label htmlFor="settings-sso-issuer">Preferred IdP issuer</label>
            <input
              id="settings-sso-issuer"
              placeholder="Deployment default"
              value={issuer}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setIssuer(event.target.value)
                setFormError('')
              }}
            />
            <span className="muted small">
              <Hint text="When set, an SSO login only joins this org when the verified token's issuer matches. Blank keeps the deployment behaviour. This is a guard, not a second IdP." />
            </span>
          </div>

          <div className="field">
            <label htmlFor="settings-sso-default-role">Default role for SSO members</label>
            <select
              id="settings-sso-default-role"
              value={defaultRole}
              onChange={(event) => {
                setDefaultRole(event.target.value)
                setFormError('')
              }}
            >
              <option value="">Deployment default</option>
              {MEMBER_ROLES.map((role) => (
                <option key={role} value={role}>
                  {MEMBER_ROLE_LABELS[role]}
                </option>
              ))}
            </select>
            <span className="muted small">
              <Hint text="Role given to a member provisioned by SSO when no group mapping matches. Blank uses the deployment OIDC_ROLE." />
            </span>
          </div>

          <div className="field field-wide">
            <label>Group → role mapping</label>
            {mapping.length === 0 ? (
              <EmptyState
                title="No group mappings yet"
                description="Map an identity provider group name to an Overseeker role below."
              />
            ) : (
              <DataTable ariaLabel="SSO group role mappings">
                <thead>
                  <tr>
                    <th scope="col">IdP group</th>
                    <th scope="col">Role</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {mapping.map((entry) => (
                    <tr key={entry.group}>
                      <td className="member-name">{entry.group}</td>
                      <td className="member-role">
                        <select
                          aria-label={`Role for group ${entry.group}`}
                          value={entry.role}
                          onChange={(event) => {
                            const nextRole = event.target.value as Role
                            setMapping((current) =>
                              current.map((row) =>
                                row.group === entry.group ? { ...row, role: nextRole } : row,
                              ),
                            )
                            setNotice('')
                          }}
                        >
                          {MEMBER_ROLES.map((role) => (
                            <option key={role} value={role}>
                              {MEMBER_ROLE_LABELS[role]}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="member-actions">
                        <button
                          type="button"
                          className="ghost danger small"
                          onClick={() => {
                            setMapping((current) =>
                              current.filter((row) => row.group !== entry.group),
                            )
                            setNotice('')
                          }}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            )}
            <div className="member-form-actions">
              <input
                className="settings-grow"
                placeholder="Group name (e.g. overseeker-admins)"
                value={newGroup}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setNewGroup(event.target.value)
                  setFormError('')
                }}
              />
              <select
                aria-label="Role for the new group"
                value={newRole}
                onChange={(event) => setNewRole(event.target.value as Role)}
              >
                {MEMBER_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {MEMBER_ROLE_LABELS[role]}
                  </option>
                ))}
              </select>
              <button type="button" className="ghost" onClick={addMapping}>
                Add mapping
              </button>
            </div>
            <span className="muted small">
              <Hint text="The IdP groups claim (usually 'groups') is read at first login; the highest-privilege matching role wins (owner > admin > member). Existing members' roles never change on a later login." />
            </span>
          </div>

          {formError ? <Banner tone="danger">{formError}</Banner> : null}
          {notice ? <Banner tone="ok">{notice}</Banner> : null}

          <div className="member-form-actions">
            <button type="submit" className="primary" disabled={saving || !dirty}>
              {saving ? 'Saving…' : 'Save SSO defaults'}
            </button>
            <span className="muted small">Owners and admins only.</span>
          </div>
        </form>
      ) : null}
    </div>
  )
}

/** Human message for a failed per-org OIDC call. */
function orgOidcErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to see the SSO defaults.'
    if (err.status === 403) return 'SSO defaults can only be managed by workspace owners and admins.'
    if (err.status === 0) return err.message
    if (err.status === 400) return err.message
  }
  return `Could not load the SSO defaults: ${errorMessage(err)}`
}
