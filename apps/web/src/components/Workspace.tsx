import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { safeHttpUrl, type Device } from '@overseeker/shared'
import {
  ApiError,
  WORKSPACE_KINDS,
  WORKSPACE_KIND_LABELS,
  WORKSPACE_SCOPES,
  createWorkspace,
  deleteWorkspace,
  deprovisionWorkspace,
  errorMessage,
  isRunnableDevice,
  listDevices,
  listWorkspaces,
  provisionOpenTerminalWorkspace,
  provisionSharedWorkspace,
  provisionWorkspace,
  restartWorkspace,
  startWorkspace,
  stopWorkspace,
  updateWorkspace,
  mintWorkspaceOpenToken,
} from '../api.js'
import { Hint } from './Hint.js'
import { Banner, EmptyState } from '../ui/index.js'
import type {
  CreateWorkspaceInput,
  Workspace,
  WorkspaceKind,
  WorkspaceLifecycleAction,
  WorkspaceScope,
  WorkspaceStatus,
} from '../api.js'

interface WorkspacePanelProps {
  onClose: () => void
  /**
   * Owners/admins may add a workspace and edit/delete every entry they can
   * see. The server enforces the same rule (members may still edit/delete
   * their own personal entries).
   */
  canManage: boolean
  /**
   * Owners/admins get the "Provision OpenChamber" form (and may deprovision).
   * Defaults to {@link canManage} for callers that only track the manage flag.
   */
  canProvision?: boolean
  /** Signed-in user id, used to recognise "my" personal entries. */
  currentUserId?: string
  /**
   * Code from a failed single-sign-on hand-off (`/?open_error=<code>`): the app
   * redirects back here after `GET /api/workspaces/:id/open` cannot sign in, and
   * App reopens this panel with the code so it is explained instead of lost.
   */
  openErrorCode?: string
  /**
   * Open a device's live desktop pane (the Desktop pane for that device).
   * Used by `remote-desktop` links that point at a device; when absent the
   * link falls back to its stored URL.
   */
  onOpenDeviceDesktop?: (deviceId: string) => void
}

/** Human label for a scope, as shown on a card. */
const SCOPE_LABELS: Record<WorkspaceScope, string> = {
  org: 'Shared with everyone',
  user: 'Personal',
}

/** Scope choice shown in the add-by-URL form. */
const SCOPE_OPTIONS: Record<WorkspaceScope, string> = {
  org: 'Whole workspace (everyone)',
  user: 'Just me (owner/admin keeps access)',
}

/** Scope choice shown in the provision form. */
const PROVISION_SCOPE_OPTIONS: Record<WorkspaceScope, string> = {
  org: 'Whole workspace (everyone)',
  user: 'Just me (personal instance)',
}

/** Longest provisioned name accepted by the server (mirrored for the form). */
const MAX_WORKSPACE_NAME_LENGTH = 120

/** Button/notice labels for the three container lifecycle actions. */
const LIFECYCLE_LABELS: Record<
  WorkspaceLifecycleAction,
  { idle: string; busy: string; past: string }
> = {
  start: { idle: 'Start', busy: 'Starting…', past: 'Started' },
  stop: { idle: 'Stop', busy: 'Stopping…', past: 'Stopped' },
  restart: { idle: 'Restart', busy: 'Restarting…', past: 'Restarted' },
}

/** Container status shown on a provisioned card (external links have none). */
const STATUS_LABELS: Record<WorkspaceStatus, string> = {
  running: 'Running',
  stopped: 'Stopped',
  error: 'Error',
  unknown: 'Unknown',
}

/** Tooltip explaining the server-derived container status, by managed kind. */
function statusTitle(workspace: Workspace): string {
  const product =
    workspace.kind === 'open-terminal' ? 'The Open Terminal container' : 'The OpenChamber container'
  switch (workspace.status) {
    case 'running':
      return `${product} is running`
    case 'stopped':
      return `${product} is not running`
    case 'error':
      return 'The container is missing or failed — try Restart, or Deprovision and provision again'
    default:
      return 'Container status could not be checked (Docker unavailable on the server)'
  }
}

/**
 * Workspace links panel: hand-off points to the apps that run *beside*
 * Overseeker — an OpenChamber instance, an Open Terminal host, or a
 * remote-desktop link.
 *
 * Overseeker does not proxy these apps and does not share its `wb_session` with
 * them, but the cards open differently:
 *
 * - a **managed** (Overseeker-provisioned) OpenChamber opens in the same tab
 *   through `GET /api/workspaces/:id/open`, authorized by a one-time hand-off
 *   token the Open button first mints via `POST …/open-token`: the server signs
 *   in with the password it keeps encrypted at rest, sets the instance's own
 *   session cookie and redirects there (single sign-on), so no password prompt
 *   appears;
 * - a **managed** Open Terminal opens as a plain link to its URL (its API key
 *   is shown once at provision time and is not a UI login);
 * - a **remote-desktop** link that points at a device opens that device's live
 *   desktop pane in the app (via `onOpenDeviceDesktop`); without a device it is
 *   a plain link to its stored URL;
 * - an **external** add-by-URL link stays a plain link to its stored URL in a new
 *   tab and keeps that app's own login.
 *
 * The remote terminal, files, browser and desktop are device panes, not
 * workspace links — except that a remote-desktop link can jump straight to a
 * device's desktop pane. Owners/admins get the add form and edit/delete on every
 * card; a member sees the shared entries plus their own and can edit/delete those.
 *
 * On top of the link registry, an owner/admin can **provision** an
 * Overseeker-managed OpenChamber or Open Terminal: `POST
 * /api/workspaces/provision` creates the container and returns its UI password,
 * shown here once (with a copy button); `POST
 * /api/workspaces/provision-open-terminal` creates the container plus a
 * registered `open-terminal` device and returns its API key, also shown once.
 * The server keeps those secrets encrypted only to enable single sign-on (OC)
 * or hub-to-device auth (OT), so the UI cannot show them again. Provisioned
 * cards get Open plus Start/Stop/Restart/Deprovision; external add-by-URL rows
 * never show those lifecycle actions.
 */
export function WorkspacePanel({
  onClose,
  canManage,
  canProvision = canManage,
  currentUserId,
  openErrorCode,
  onOpenDeviceDesktop,
}: WorkspacePanelProps) {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [unavailable, setUnavailable] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  // A failed single-sign-on hand-off reopens this panel with `?open_error=<code>`;
  // explain it once and let the user dismiss the banner. An absent code (`''`) is
  // still a failure the server reported, so it maps to the generic message.
  const [openError, setOpenError] = useState<string | null>(
    openErrorCode === undefined ? null : openErrorCode,
  )

  // Add form (owners/admins only).
  const [name, setName] = useState('')
  const [kind, setKind] = useState<WorkspaceKind>('openchamber')
  const [url, setUrl] = useState('')
  const [scope, setScope] = useState<WorkspaceScope>('org')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')

  // Remote-desktop links may point at a device with a desktop capability.
  // Loaded lazily when that kind is chosen, so the panel does not fetch
  // devices for every other add.
  const [devices, setDevices] = useState<Device[] | null>(null)
  const [devicesLoading, setDevicesLoading] = useState(false)
  const [deviceId, setDeviceId] = useState('')

  useEffect(() => {
    if (kind !== 'remote-desktop') return
    if (devices !== null || devicesLoading) return
    let cancelled = false
    setDevicesLoading(true)
    listDevices()
      .then((rows) => {
        if (!cancelled) {
          setDevices(rows.filter((device) => isRunnableDevice(device, currentUserId)))
        }
      })
      .catch(() => {
        if (!cancelled) setDevices([])
      })
      .finally(() => {
        if (!cancelled) setDevicesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [kind, devices, devicesLoading])

  // Provision form (owners/admins only).
  const [provisionName, setProvisionName] = useState('')
  const [provisionScope, setProvisionScope] = useState<WorkspaceScope>('org')
  const [provisionBusy, setProvisionBusy] = useState(false)
  const [provisionError, setProvisionError] = useState('')

  // Shared-workspace form (owners/admins only): one per org.
  const [sharedName, setSharedName] = useState('')
  const [sharedBusy, setSharedBusy] = useState(false)
  const [sharedError, setSharedError] = useState('')

  // Provision Open Terminal form (owners/admins only).
  const [otProvisionName, setOtProvisionName] = useState('')
  const [otProvisionScope, setOtProvisionScope] = useState<WorkspaceScope>('org')
  const [otProvisionBusy, setOtProvisionBusy] = useState(false)
  const [otProvisionError, setOtProvisionError] = useState('')

  // API key returned by an Open Terminal provision reply. Held in memory for
  // this view only: the server keeps it sealed in the device row solely so the
  // hub can authenticate to the container, and there is no route that returns
  // it again.
  const [oneTimeToken, setOneTimeToken] = useState<{
    name: string
    deviceName: string
    token: string
  } | null>(null)
  const [tokenCopyState, setTokenCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  // UI password returned by a provision reply. Held in memory for this view only:
  // the server keeps it encrypted at rest solely so the single-sign-on hand-off
  // can sign a member in, and there is no route that returns it again.
  const [oneTimePassword, setOneTimePassword] = useState<{ name: string; password: string } | null>(
    null,
  )
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  // Inline edit state for one card at a time.
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editUrl, setEditUrl] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState('')

  // Two-step delete: "Delete" arms the row, "Confirm" actually deletes.
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState('')

  // Container lifecycle for provisioned workspaces (optimistic — the server
  // stores no live status, so a 200 just re-renders the card).
  const [lifecycleBusyId, setLifecycleBusyId] = useState<string | null>(null)
  // Workspace whose hand-off token is being minted (the Open button).
  const [openBusyId, setOpenBusyId] = useState<string | null>(null)
  const [lifecycleAction, setLifecycleAction] = useState<WorkspaceLifecycleAction | null>(null)
  // Two-step deprovision: "Deprovision" arms, the confirm block runs it.
  const [deprovision, setDeprovision] = useState<{ id: string; purge: boolean } | null>(null)
  const [deprovisionBusy, setDeprovisionBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    listWorkspaces()
      .then((rows) => {
        if (cancelled) return
        // Keep the managed-container metadata we already learned from a
        // provision/lifecycle reply while the list route catches up.
        setWorkspaces((current) => reconcileWorkspaceList(current, rows))
        setUnavailable(false)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setWorkspaces(null)
        setError(workspaceErrorMessage(err))
        setUnavailable(isWorkspaceUnavailable(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  const reload = () => setRefreshKey((key) => key + 1)

  async function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return

    const trimmedName = name.trim()
    const trimmedUrl = url.trim()
    if (!trimmedName) {
      setFormError('Give the workspace a name.')
      return
    }
    if (!isHttpUrl(trimmedUrl)) {
      setFormError('The URL must be an absolute http(s) link, e.g. https://host:3000/')
      return
    }

    setBusy(true)
    setNotice('')
    setActionError('')
    setFormError('')
    try {
      const input: CreateWorkspaceInput = { name: trimmedName, kind, url: trimmedUrl, scope }
      // Only remote-desktop links take a device; other kinds reject it.
      if (kind === 'remote-desktop' && deviceId) input.deviceId = deviceId
      await createWorkspace(input)
      setName('')
      setUrl('')
      setDeviceId('')
      setNotice(`Added “${trimmedName}”.`)
      reload()
    } catch (err: unknown) {
      setFormError(workspaceActionErrorMessage(err, 'add'))
    } finally {
      setBusy(false)
    }
  }

  async function handleProvisionOpenTerminal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (otProvisionBusy) return

    const trimmedName = otProvisionName.trim()
    if (!trimmedName) {
      setOtProvisionError('Give the workspace a name.')
      return
    }
    if (trimmedName.length > MAX_WORKSPACE_NAME_LENGTH) {
      setOtProvisionError(`The name must be ${MAX_WORKSPACE_NAME_LENGTH} characters or fewer.`)
      return
    }

    setOtProvisionBusy(true)
    setOtProvisionError('')
    setActionError('')
    setNotice('')
    try {
      const result = await provisionOpenTerminalWorkspace({
        name: trimmedName,
        scope: otProvisionScope,
      })
      setOtProvisionName('')
      setOneTimeToken({
        name: result.workspace?.name ?? trimmedName,
        deviceName: result.device?.name ?? trimmedName,
        token: result.token,
      })
      setTokenCopyState('idle')
      if (result.workspace) {
        const created = result.workspace
        setWorkspaces((current) => mergeWorkspace(current, created))
      }
      setNotice(`Provisioned “${trimmedName}” (Open Terminal).`)
      reload()
    } catch (err: unknown) {
      setOtProvisionError(workspaceActionErrorMessage(err, 'provision'))
    } finally {
      setOtProvisionBusy(false)
    }
  }

  async function handleCopyToken() {
    if (!oneTimeToken || oneTimeToken.token.length === 0) return
    try {
      await copyText(oneTimeToken.token)
      setTokenCopyState('copied')
    } catch {
      setTokenCopyState('failed')
    }
  }

  function dismissOneTimeToken() {
    setOneTimeToken(null)
    setTokenCopyState('idle')
  }

  async function handleProvision(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (provisionBusy) return

    const trimmedName = provisionName.trim()
    if (!trimmedName) {
      setProvisionError('Give the workspace a name.')
      return
    }
    if (trimmedName.length > MAX_WORKSPACE_NAME_LENGTH) {
      setProvisionError(`The name must be ${MAX_WORKSPACE_NAME_LENGTH} characters or fewer.`)
      return
    }

    setProvisionBusy(true)
    setProvisionError('')
    setActionError('')
    setNotice('')
    try {
      const result = await provisionWorkspace({ name: trimmedName, scope: provisionScope })
      setProvisionName('')
      setOneTimePassword({
        name: result.workspace?.name ?? trimmedName,
        password: result.password,
      })
      setCopyState('idle')
      const created = result.workspace
      if (created) {
        setWorkspaces((current) => mergeWorkspace(current, created))
      }
      setNotice(`Provisioned “${trimmedName}”.`)
      reload()
    } catch (err: unknown) {
      setProvisionError(workspaceActionErrorMessage(err, 'provision'))
    } finally {
      setProvisionBusy(false)
    }
  }

  async function handleProvisionShared(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (sharedBusy) return

    const trimmedName = sharedName.trim()
    if (!trimmedName) {
      setSharedError('Give the shared workspace a name.')
      return
    }
    if (trimmedName.length > MAX_WORKSPACE_NAME_LENGTH) {
      setSharedError(`The name must be ${MAX_WORKSPACE_NAME_LENGTH} characters or fewer.`)
      return
    }

    setSharedBusy(true)
    setSharedError('')
    setActionError('')
    setNotice('')
    try {
      const result = await provisionSharedWorkspace(trimmedName)
      setSharedName('')
      setOneTimePassword({
        name: result.workspace?.name ?? trimmedName,
        password: result.password,
      })
      setCopyState('idle')
      const created = result.workspace
      if (created) {
        setWorkspaces((current) => mergeWorkspace(current, created))
      }
      setNotice(`Provisioned shared workspace “${trimmedName}”.`)
      reload()
    } catch (err: unknown) {
      setSharedError(workspaceActionErrorMessage(err, 'provision'))
    } finally {
      setSharedBusy(false)
    }
  }

  async function handleCopyPassword() {
    if (!oneTimePassword || oneTimePassword.password.length === 0) return
    try {
      await copyText(oneTimePassword.password)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
  }

  function dismissOneTimePassword() {
    setOneTimePassword(null)
    setCopyState('idle')
  }

  function startEdit(workspace: Workspace) {
    setEditingId(workspace.id)
    setEditName(workspace.name)
    setEditUrl(workspace.url)
    setEditError('')
    setConfirmingId(null)
    setDeprovision(null)
    setActionError('')
    setNotice('')
  }

  function cancelEdit() {
    setEditingId(null)
    setEditError('')
  }

  async function handleSaveEdit(event: FormEvent<HTMLFormElement>, workspace: Workspace) {
    event.preventDefault()
    if (editBusy) return

    const trimmedName = editName.trim()
    const trimmedUrl = editUrl.trim()
    if (!trimmedName) {
      setEditError('Give the workspace a name.')
      return
    }
    if (!isHttpUrl(trimmedUrl)) {
      setEditError('The URL must be an absolute http(s) link, e.g. https://host:3000/')
      return
    }

    setEditBusy(true)
    setEditError('')
    setActionError('')
    try {
      await updateWorkspace(workspace.id, { name: trimmedName, url: trimmedUrl })
      setEditingId(null)
      setNotice(`Saved “${trimmedName}”.`)
      reload()
    } catch (err: unknown) {
      setEditError(workspaceActionErrorMessage(err, 'update'))
    } finally {
      setEditBusy(false)
    }
  }

  async function handleDelete(workspace: Workspace) {
    if (deletingId) return
    setDeletingId(workspace.id)
    setActionError('')
    setNotice('')
    try {
      await deleteWorkspace(workspace.id)
      setConfirmingId(null)
      if (editingId === workspace.id) setEditingId(null)
      setNotice(`Deleted “${workspace.name}”.`)
      reload()
    } catch (err: unknown) {
      setActionError(workspaceActionErrorMessage(err, 'delete'))
    } finally {
      setDeletingId(null)
    }
  }

  /**
   * Managed OpenChamber Open: mint the one-time hand-off token (a normal
   * CSRF-protected POST), then navigate to the open URL it authorizes. The
   * navigation is the full-page hand-off; if it fails server-side, the app
   * comes back here with `?open_error=<code>` as before.
   */
  async function handleOpenWorkspace(workspace: Workspace) {
    if (openBusyId !== null) return
    setOpenBusyId(workspace.id)
    setActionError('')
    setNotice('')
    try {
      const { openUrl } = await mintWorkspaceOpenToken(workspace.id)
      if (!openUrl) throw new Error('the server did not return an open URL')
      window.location.assign(openUrl)
    } catch (err: unknown) {
      setActionError(workspaceActionErrorMessage(err, 'open'))
      setOpenBusyId(null)
    }
  }

  async function handleLifecycle(workspace: Workspace, action: WorkspaceLifecycleAction) {
    if (lifecycleBusyId !== null || deprovisionBusy) return
    setLifecycleBusyId(workspace.id)
    setLifecycleAction(action)
    setActionError('')
    setNotice('')
    setDeprovision(null)
    try {
      const updated =
        action === 'start'
          ? await startWorkspace(workspace.id)
          : action === 'stop'
            ? await stopWorkspace(workspace.id)
            : await restartWorkspace(workspace.id)
      if (updated) setWorkspaces((current) => mergeWorkspace(current, updated))
      // The reply carries the resulting container status; repeat it only when
      // it matches what the action promises (an error keeps the badge honest).
      const expected: WorkspaceStatus = action === 'stop' ? 'stopped' : 'running'
      const state =
        updated && updated.status === expected ? ` — ${STATUS_LABELS[expected].toLowerCase()}` : ''
      setNotice(`${LIFECYCLE_LABELS[action].past} “${workspace.name}”${state}.`)
      reload()
    } catch (err: unknown) {
      setActionError(workspaceActionErrorMessage(err, action))
    } finally {
      setLifecycleBusyId(null)
      setLifecycleAction(null)
    }
  }

  async function handleDeprovision(workspace: Workspace) {
    if (deprovisionBusy || lifecycleBusyId !== null) return
    const purge = deprovision?.id === workspace.id && deprovision.purge === true
    setDeprovisionBusy(true)
    setActionError('')
    setNotice('')
    try {
      const result = await deprovisionWorkspace(workspace.id, { purge })
      setDeprovision(null)
      setWorkspaces((current) => (current ? current.filter((row) => row.id !== workspace.id) : current))
      setNotice(
        result.purged
          ? `Deprovisioned “${workspace.name}” and purged its data.`
          : `Deprovisioned “${workspace.name}”.`,
      )
      reload()
    } catch (err: unknown) {
      setActionError(workspaceActionErrorMessage(err, 'deprovision'))
    } finally {
      setDeprovisionBusy(false)
    }
  }

  /** True when the signed-in user may edit/delete this external entry. */
  function canEditWorkspace(workspace: Workspace): boolean {
    if (workspace.provisioned) return false
    if (canManage) return true
    if (workspace.scope !== 'user') return false
    return Boolean(currentUserId) && workspace.ownerUserId === currentUserId
  }

  /**
   * True when the signed-in user may run lifecycle actions on a provisioned
   * workspace: owners/admins, or the owner of a personal (`scope: user`) row.
   * External links never qualify.
   */
  function canRunLifecycle(workspace: Workspace): boolean {
    if (!workspace.provisioned) return false
    if (canManage) return true
    if (workspace.scope !== 'user') return false
    return Boolean(currentUserId) && workspace.ownerUserId === currentUserId
  }

  /** Deprovisioning is owner/admin-only on the server. */
  function canDeprovision(workspace: Workspace): boolean {
    return workspace.provisioned && canProvision
  }

  /**
   * Start/Stop are disabled when the server already reports that state; Restart
   * is always available (it is how an `error`/`unknown` container is recovered).
   */
  function lifecycleDisabled(workspace: Workspace, action: WorkspaceLifecycleAction): boolean {
    if (actionsBusy) return true
    if (action === 'start') return workspace.status === 'running'
    if (action === 'stop') return workspace.status === 'stopped'
    return false
  }

  function lifecycleTitle(workspace: Workspace, action: WorkspaceLifecycleAction): string {
    const product =
      workspace.kind === 'open-terminal' ? 'Open Terminal' : 'OpenChamber'
    if (action === 'start') {
      return workspace.status === 'running'
        ? 'Already running'
        : `Start the managed ${product} container`
    }
    if (action === 'stop') {
      return workspace.status === 'stopped'
        ? 'Already stopped'
        : `Stop the managed ${product} container`
    }
    return `Restart the managed ${product} container`
  }

  const actionsBusy = lifecycleBusyId !== null || deprovisionBusy

  const provisionForm =
    canProvision && !unavailable ? (
      <div className="workspace-panel-section">
        <h3 className="workspace-section-title">
          Provision OpenChamber{' '}
          <Hint text="Creates a new isolated OpenChamber container on this host (needs Docker and Tailscale on the server). Its UI password is returned once and kept encrypted only so Open can sign you in." />
        </h3>
        <form
          className="workspace-form"
          onSubmit={handleProvision}
          aria-label="Provision an OpenChamber workspace"
        >
          <div className="field">
            <label htmlFor="workspace-provision-name">Name</label>
            <input
              id="workspace-provision-name"
              placeholder="Alice OpenChamber"
              value={provisionName}
              autoComplete="off"
              maxLength={MAX_WORKSPACE_NAME_LENGTH}
              onChange={(event) => {
                setProvisionName(event.target.value)
                setProvisionError('')
              }}
            />
            <span className="muted small">
              <Hint text="A label for this instance, e.g. “Alice OpenChamber”. It names the card and the container; up to 120 characters.">
                instance name
              </Hint>
            </span>
          </div>

          <div className="field">
            <label htmlFor="workspace-provision-scope">Scope</label>
            <select
              id="workspace-provision-scope"
              value={provisionScope}
              onChange={(event) => {
                setProvisionScope(event.target.value as WorkspaceScope)
                setProvisionError('')
              }}
            >
              {WORKSPACE_SCOPES.map((value) => (
                <option key={value} value={value}>
                  {PROVISION_SCOPE_OPTIONS[value]}
                </option>
              ))}
            </select>
            <span className="muted small">
              <Hint text="org: shared with every member, who can all open it. user: personal isolation — visible to you and admins, and only you or an admin can start, stop or deprovision it.">
                who can see it
              </Hint>
            </span>
          </div>

          {provisionError ? <div className="error">{provisionError}</div> : null}

          <div className="workspace-form-actions">
            <button
              type="submit"
              className="primary"
              disabled={provisionBusy || !provisionName.trim()}
            >
              {provisionBusy ? 'Provisioning…' : 'Provision OpenChamber'}
            </button>
            <span className="muted small">
              Creates an isolated OpenChamber; its password is shown once and kept encrypted for
              single sign-on.
            </span>
          </div>

          {provisionScope === 'user' ? (
            <p className="muted small workspace-form-note">
              Personal: only you and admins see the link. Choose “whole workspace” if the member
              who will use this instance needs to see it.
            </p>
          ) : null}
        </form>
      </div>
    ) : null

  const sharedProvisionForm =
    canProvision && !unavailable ? (
      <div className="workspace-panel-section">
        <h3 className="workspace-section-title">
          Shared workspace{' '}
          <Hint text="One OpenChamber for the whole org: every member sees it and opens it with one-click sign-in. A second shared workspace is refused while one exists — deprovision it first." />
        </h3>
        <form
          className="workspace-form"
          onSubmit={handleProvisionShared}
          aria-label="Provision the shared OpenChamber workspace"
        >
          <div className="field">
            <label htmlFor="workspace-shared-name">Name</label>
            <input
              id="workspace-shared-name"
              placeholder="Team OpenChamber"
              value={sharedName}
              autoComplete="off"
              maxLength={MAX_WORKSPACE_NAME_LENGTH}
              onChange={(event) => {
                setSharedName(event.target.value)
                setSharedError('')
              }}
            />
            <span className="muted small">
              <Hint text="A label for the shared instance, e.g. “Team OpenChamber”. It names the card and the container; up to 120 characters.">
                instance name
              </Hint>
            </span>
          </div>

          {sharedError ? <div className="error">{sharedError}</div> : null}

          <div className="workspace-form-actions">
            <button
              type="submit"
              className="primary"
              disabled={sharedBusy || !sharedName.trim()}
            >
              {sharedBusy ? 'Provisioning…' : 'Provision shared workspace'}
            </button>
            <span className="muted small">
              One per org — every member sees it and opens it with one-click sign-in.
            </span>
          </div>
        </form>
      </div>
    ) : null

  const otProvisionForm =
    canProvision && !unavailable ? (
      <div className="workspace-panel-section">
        <h3 className="workspace-section-title">
          Provision Open Terminal{' '}
          <Hint text="Creates a new isolated Open Terminal container on this host (needs Docker and Tailscale on the server) and registers it as an open-terminal device. Its API key is returned once and kept sealed only so the hub can authenticate to the container." />
        </h3>
        <form
          className="workspace-form"
          onSubmit={handleProvisionOpenTerminal}
          aria-label="Provision an Open Terminal workspace"
        >
          <div className="field">
            <label htmlFor="workspace-ot-provision-name">Name</label>
            <input
              id="workspace-ot-provision-name"
              placeholder="Alice Open Terminal"
              value={otProvisionName}
              autoComplete="off"
              maxLength={MAX_WORKSPACE_NAME_LENGTH}
              onChange={(event) => {
                setOtProvisionName(event.target.value)
                setOtProvisionError('')
              }}
            />
            <span className="muted small">
              <Hint text="A label for this instance, e.g. “Alice Open Terminal”. It names the card, the container and the registered device; up to 120 characters.">
                instance name
              </Hint>
            </span>
          </div>

          <div className="field">
            <label htmlFor="workspace-ot-provision-scope">Scope</label>
            <select
              id="workspace-ot-provision-scope"
              value={otProvisionScope}
              onChange={(event) => {
                setOtProvisionScope(event.target.value as WorkspaceScope)
                setOtProvisionError('')
              }}
            >
              {WORKSPACE_SCOPES.map((value) => (
                <option key={value} value={value}>
                  {PROVISION_SCOPE_OPTIONS[value]}
                </option>
              ))}
            </select>
            <span className="muted small">
              <Hint text="org: shared with every member, who can all open it. user: personal isolation — visible to you and admins, and only you or an admin can start, stop or deprovision it.">
                who can see it
              </Hint>
            </span>
          </div>

          {otProvisionError ? <div className="error">{otProvisionError}</div> : null}

          <div className="workspace-form-actions">
            <button
              type="submit"
              className="primary"
              disabled={otProvisionBusy || !otProvisionName.trim()}
            >
              {otProvisionBusy ? 'Provisioning…' : 'Provision Open Terminal'}
            </button>
            <span className="muted small">
              Creates an isolated Open Terminal and registers it as a device; its API key is
              shown once and kept sealed for hub-to-device auth.
            </span>
          </div>

          {otProvisionScope === 'user' ? (
            <p className="muted small workspace-form-note">
              Personal: only you and admins see the link. Choose “whole workspace” if the member
              who will use this instance needs to see it.
            </p>
          ) : null}
        </form>
      </div>
    ) : null

  const addForm =
    canManage && !unavailable ? (
      <div className="workspace-panel-section">
        <h3 className="workspace-section-title">
          Add an existing link{' '}
          <Hint text="Registers an app that already runs elsewhere — an OpenChamber URL or an Open Terminal host. Overseeker does not proxy it: it opens in a new tab with that app's own login and has no lifecycle controls." />
        </h3>
        <form className="workspace-form" onSubmit={handleAdd} aria-label="Add a workspace">
          <div className="field">
            <label htmlFor="workspace-name">Name</label>
            <input
              id="workspace-name"
              placeholder="Team OpenChamber"
              value={name}
              autoComplete="off"
              onChange={(event) => {
                setName(event.target.value)
                setFormError('')
              }}
            />
            <span className="muted small">
              <Hint text="A label shown on the card, e.g. “Team OpenChamber”. It does not have to match the app's own title.">
                link name
              </Hint>
            </span>
          </div>

          <div className="field">
            <label htmlFor="workspace-kind">Kind</label>
            <select
              id="workspace-kind"
              value={kind}
              onChange={(event) => {
                setKind(event.target.value as WorkspaceKind)
                setFormError('')
              }}
            >
              {WORKSPACE_KINDS.map((value) => (
                <option key={value} value={value}>
                  {WORKSPACE_KIND_LABELS[value]}
                </option>
              ))}
            </select>
            <span className="muted small">
              <Hint text="Remote desktop opens a device's live desktop pane inside the app when a device is chosen, or its stored URL when not." />
            </span>
          </div>

          {kind === 'remote-desktop' ? (
            <div className="field">
              <label htmlFor="workspace-device">Device (optional)</label>
              <select
                id="workspace-device"
                value={deviceId}
                disabled={devicesLoading}
                onChange={(event) => {
                  setDeviceId(event.target.value)
                  setFormError('')
                }}
              >
                <option value="">No device — plain link to the URL</option>
                {(devices ?? [])
                  .filter(
                    (device) =>
                      isRunnableDevice(device, currentUserId) && device.capabilities.desktop,
                  )
                  .map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.name} ({device.kind})
                    </option>
                  ))}
              </select>
              <span className="muted small">
                {devicesLoading
                  ? 'Loading devices…'
                  : 'Open jumps to this device’s live desktop pane instead of the URL.'}
              </span>
            </div>
          ) : null}

          <div className="field">
            <label htmlFor="workspace-url">URL</label>
            <input
              id="workspace-url"
              placeholder="https://host:3000/"
              value={url}
              inputMode="url"
              autoComplete="off"
              onChange={(event) => {
                setUrl(event.target.value)
                setFormError('')
              }}
            />
            <span className="muted small">
              <Hint text="The absolute http(s) URL of an app that already runs elsewhere, e.g https://host:3000/. Overseeker only stores it and opens it in a new tab; it must be reachable from your browser, not just the server.">
                app URL
              </Hint>
            </span>
          </div>

          <div className="field">
            <label htmlFor="workspace-scope">Scope</label>
            <select
              id="workspace-scope"
              value={scope}
              onChange={(event) => {
                setScope(event.target.value as WorkspaceScope)
                setFormError('')
              }}
            >
              {WORKSPACE_SCOPES.map((value) => (
                <option key={value} value={value}>
                  {SCOPE_OPTIONS[value]}
                </option>
              ))}
            </select>
            <span className="muted small">
              <Hint text="org: shared with every member. user: personal isolation — only you and admins see it, and only you or an admin can edit or delete it.">
                who can see it
              </Hint>
            </span>
          </div>

          {formError ? <div className="error">{formError}</div> : null}

          <div className="workspace-form-actions">
            <button type="submit" className="primary" disabled={busy || !name.trim()}>
              {busy ? 'Adding…' : 'Add workspace'}
            </button>
            <span className="muted small">
              A link only — Overseeker does not proxy it or share your session.
            </span>
          </div>
        </form>
      </div>
    ) : null

  return (
    <section className="drawer workspace-drawer" aria-label="Workspaces">
      <div className="drawer-header view-header">
        <strong>
          Workspaces{' '}
          <Hint text="Links to apps beside Overseeker. Managed = an OpenChamber or Open Terminal Overseeker provisions for you (OpenChamber opens with single sign-on); external = a URL you already run, opening in a new tab with its own login; remote desktop = a device's live desktop pane, or a plain link." />
        </strong>
        <span className="muted small">
          {workspaces && workspaces.length > 0
            ? `${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'}`
            : 'apps beside Overseeker'}
        </span>
        <span className="spacer" />
        <button
          type="button"
          className="ghost"
          onClick={reload}
          disabled={loading}
          title="Reload the workspace list"
        >
          {loading && workspaces ? 'Refreshing…' : 'Refresh'}
        </button>
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="workspace-body">
        <div className="workspace-hint">
          <p>
            <strong>Managed OpenChambers open with single sign-on.</strong> Open on a provisioned
            OpenChamber card signs you in automatically; a provisioned Open Terminal opens its
            URL directly, and a remote-desktop link opens its device’s live desktop pane.
            Overseeker does not proxy these apps.
          </p>
          <p>
            Remote terminal, files, browser and desktop are the device panes (Terminal, Files,
            Browser, Desktop) — a remote-desktop link is a shortcut to a device’s desktop pane.
          </p>
          <p>
            <Hint text="org: shared with every member. user: personal — visible to you and admins, and only you or an admin can edit it.">
              Scope
            </Hint>{' · '}
            <Hint text="Managed cards show live container status: Running, Stopped, Error (missing or failed) or Unknown (Docker not reachable). External links have no status.">
              Status badges
            </Hint>{' · '}
            <Hint text="Start and Stop toggle the container, Restart recreates a failed one, and Deprovision removes it (optionally purging its data). External links only get Edit and Delete.">
              Lifecycle
            </Hint>
          </p>
        </div>

        {openError !== null ? (
          <Banner
            tone="danger"
            role="alert"
            action={
              <button
                type="button"
                className="ghost small"
                onClick={() => setOpenError(null)}
                aria-label="Dismiss open error"
              >
                Dismiss
              </button>
            }
          >
            {workspaceOpenErrorMessage(openError)}
          </Banner>
        ) : null}

        {oneTimePassword ? (
          <div
            className="workspace-password"
            role="group"
            aria-label="One-time OpenChamber password"
          >
            <div className="workspace-password-head">
              <strong>
                One-time password for “{oneTimePassword.name}”{' '}
                <Hint text="Only the provision reply carries this password. Overseeker keeps it encrypted at rest so Open can sign you in with single sign-on; no route shows it again." />
              </strong>
              <span className="spacer" />
              <button type="button" className="ghost small" onClick={dismissOneTimePassword}>
                Dismiss
              </button>
            </div>

            {oneTimePassword.password ? (
              <>
                <div className="workspace-password-value">
                  <code>{oneTimePassword.password}</code>
                  <button
                    type="button"
                    className="primary small"
                    onClick={() => void handleCopyPassword()}
                  >
                    {copyState === 'copied' ? 'Copied' : 'Copy password'}
                  </button>
                </div>
                <p className="workspace-password-warning">
                  <strong>Shown once — copy it now.</strong> Overseeker keeps this password
                  encrypted on the server, only so Open can sign you in to this instance with
                  single sign-on. It cannot be recovered from the UI: save a copy in a password
                  manager or hand it to the user. If it is lost, deprovision the workspace and
                  provision it again. Never put it in a workspace URL; it is never written to the
                  audit log.
                </p>
                {copyState === 'failed' ? (
                  <div className="error">
                    Copy failed — select the password above and copy it manually before dismissing.
                  </div>
                ) : null}
                <span className="ok small" role="status" aria-live="polite">
                  {copyState === 'copied' ? 'Password copied to the clipboard.' : ''}
                </span>
              </>
            ) : (
              <p className="workspace-password-warning">
                The server did not return a password. Check the server log, then deprovision this
                workspace and provision it again.
              </p>
            )}
          </div>
        ) : null}

        {oneTimeToken ? (
          <div
            className="workspace-password"
            role="group"
            aria-label="One-time Open Terminal API key"
          >
            <div className="workspace-password-head">
              <strong>
                One-time API key for “{oneTimeToken.name}”{' '}
                <Hint text="Only the provision reply carries this key. Overseeker keeps it sealed in the device row so the hub can authenticate to the container; no route shows it again." />
              </strong>
              <span className="spacer" />
              <button type="button" className="ghost small" onClick={dismissOneTimeToken}>
                Dismiss
              </button>
            </div>

            {oneTimeToken.token ? (
              <>
                <div className="workspace-password-value">
                  <code>{oneTimeToken.token}</code>
                  <button
                    type="button"
                    className="primary small"
                    onClick={() => void handleCopyToken()}
                  >
                    {tokenCopyState === 'copied' ? 'Copied' : 'Copy key'}
                  </button>
                </div>
                <p className="workspace-password-warning">
                  <strong>Shown once — copy it now.</strong> This key authenticates the hub to
                  the Open Terminal container (device “{oneTimeToken.deviceName}”). Save a copy
                  in a password manager if you need direct API access; the hub keeps its own
                  sealed copy and the UI cannot show it again. If it is lost, deprovision the
                  workspace and provision it again. Never put it in a workspace URL; it is
                  never written to the audit log.
                </p>
                {tokenCopyState === 'failed' ? (
                  <div className="error">
                    Copy failed — select the key above and copy it manually before dismissing.
                  </div>
                ) : null}
                <span className="ok small" role="status" aria-live="polite">
                  {tokenCopyState === 'copied' ? 'API key copied to the clipboard.' : ''}
                </span>
              </>
            ) : (
              <p className="workspace-password-warning">
                The server did not return an API key. Check the server log, then deprovision
                this workspace and provision it again.
              </p>
            )}
          </div>
        ) : null}

        {provisionForm}
        {sharedProvisionForm}
        {otProvisionForm}
        {addForm}

        {actionError ? (
          <Banner
            tone="danger"
            role="alert"
            action={
              <button type="button" className="ghost small" onClick={() => setActionError('')}>
                Dismiss
              </button>
            }
          >
            {actionError}
          </Banner>
        ) : null}

        {notice ? (
          <Banner tone="ok" role="status">
            {notice}
          </Banner>
        ) : null}

        {error ? (
          <Banner
            tone="danger"
            role="alert"
            action={
              !unavailable ? (
                <button type="button" className="ghost small" onClick={reload} disabled={loading}>
                  {loading ? 'Retrying…' : 'Try again'}
                </button>
              ) : null
            }
          >
            {error}
          </Banner>
        ) : null}

        {!error && workspaces === null ? (
          <p className="empty-hint">{loading ? 'Loading workspaces…' : 'No workspaces.'}</p>
        ) : null}

        {!error && workspaces !== null && workspaces.length === 0 ? (
          <EmptyState
            title="No workspaces yet"
            description={
              canProvision
                ? 'Provision an OpenChamber or Open Terminal above, or add the URL of an existing app.'
                : canManage
                  ? 'Add the OpenChamber URL (or an Open Terminal host) above so everyone can open it in a new tab.'
                  : 'No workspaces have been shared yet. A workspace owner or admin can add one.'
            }
          />
        ) : null}

        {!error && workspaces !== null && workspaces.length > 0 ? (
          <>
            <ul className="workspace-grid">
              {workspaces.map((workspace) => {
                const linkable = isHttpUrl(workspace.url)
                const editable = canEditWorkspace(workspace)
                const deleting = deletingId === workspace.id
                const provisioned = workspace.provisioned
                const linkedDeviceId = workspace.deviceId
                const lifecycleAllowed = canRunLifecycle(workspace)
                const deprovisionAllowed = canDeprovision(workspace)
                const deprovisionArmed = deprovision?.id === workspace.id
                const workspaceBusy = lifecycleBusyId === workspace.id
                return (
                  <li
                    className={`workspace-card${provisioned ? ' provisioned' : ''}`}
                    key={workspace.id}
                  >
                    <div className="workspace-card-head">
                      <h3 className="workspace-name" title={workspace.name}>
                        {workspace.name}
                      </h3>
                      <span className="badge workspace-kind">
                        {WORKSPACE_KIND_LABELS[workspace.kind]}
                      </span>
                      {provisioned ? (
                        <>
                          <span
                            className="badge workspace-managed"
                            title={`Overseeker manages this ${workspace.kind === 'open-terminal' ? 'Open Terminal' : 'OpenChamber'} container`}
                          >
                            Managed
                          </span>
                          {workspace.kind === 'openchamber' ? (
                            <span
                              className="badge workspace-sso"
                              title="Open signs you in to this OpenChamber automatically (single sign-on) — you do not need to enter its password"
                            >
                              Single sign-on
                            </span>
                          ) : null}
                          <span
                            className={`badge workspace-status ${workspace.status}`}
                            title={statusTitle(workspace)}
                          >
                            {STATUS_LABELS[workspace.status]}
                          </span>
                        </>
                      ) : null}
                    </div>

                    <span className="workspace-owner" title={ownerLabel(workspace, currentUserId)}>
                      {ownerLabel(workspace, currentUserId)}
                    </span>
                    {isSharedWorkspace(workspace) ? (
                      <span
                        className="badge"
                        title="The org's single shared OpenChamber — every member sees and opens it"
                      >
                        Shared workspace
                      </span>
                    ) : null}

                    <span
                      className={`workspace-url${linkable ? '' : ' invalid'}`}
                      title={
                        workspace.url ||
                        (provisioned ? 'Overseeker has not reported a URL yet' : 'No URL stored')
                      }
                    >
                      {workspace.url ||
                        (provisioned ? 'URL assigned by Overseeker' : 'No URL stored')}
                    </span>

                    {provisioned ? (
                      <span className="workspace-container" title={workspace.containerName ?? ''}>
                        {workspace.containerName ?? 'Overseeker-managed container'}
                        {workspace.httpsPort
                          ? ` · :${workspace.httpsPort}`
                          : workspace.httpPort
                            ? ` · :${workspace.httpPort}`
                            : ''}
                      </span>
                    ) : null}

                    <div className="workspace-actions">
                      {workspace.kind === 'remote-desktop' &&
                      linkedDeviceId &&
                      onOpenDeviceDesktop ? (
                        <button
                          type="button"
                          className="workspace-open"
                          title="Open this device's live desktop pane"
                          onClick={() => onOpenDeviceDesktop(linkedDeviceId)}
                        >
                          Open desktop
                        </button>
                      ) : linkable ? (
                        provisioned && workspace.kind === 'openchamber' ? (
                          // Managed OpenChamber: a token-minting POST first,
                          // then the full-page hand-off — the server signs in
                          // with the password it keeps encrypted and
                          // redirects to the OpenChamber. A bare link no
                          // longer works: the open route requires the
                          // one-time hand-off token this button fetches.
                          <button
                            type="button"
                            className="workspace-open"
                            disabled={openBusyId === workspace.id}
                            title={`Open ${workspace.name} and sign in automatically (single sign-on)`}
                            onClick={() => void handleOpenWorkspace(workspace)}
                          >
                            Open
                          </button>
                        ) : safeHttpUrl(workspace.url) ? (
                          <a
                            className="workspace-open"
                            href={safeHttpUrl(workspace.url)!}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={`Open ${workspace.name} in a new tab`}
                          >
                            Open
                          </a>
                        ) : null
                      ) : (
                        <span
                          className="badge badge-warn"
                          title={
                            provisioned
                              ? 'Overseeker will report this instance URL once it is reachable'
                              : 'The stored URL is not an http(s) link; edit it to fix the entry'
                          }
                        >
                          {provisioned ? 'no URL yet' : 'invalid URL'}
                        </span>
                      )}

                      {lifecycleAllowed ? (
                        <>
                          {(['start', 'stop', 'restart'] as const).map((action) => (
                            <button
                              key={action}
                              type="button"
                              className="ghost small"
                              disabled={lifecycleDisabled(workspace, action)}
                              title={lifecycleTitle(workspace, action)}
                              onClick={() => void handleLifecycle(workspace, action)}
                            >
                              {workspaceBusy && lifecycleAction === action
                                ? LIFECYCLE_LABELS[action].busy
                                : LIFECYCLE_LABELS[action].idle}
                            </button>
                          ))}
                        </>
                      ) : null}

                      {deprovisionAllowed ? (
                        <button
                          type="button"
                          className="ghost danger small"
                          disabled={actionsBusy}
                          title={`Remove the managed ${workspace.kind === 'open-terminal' ? 'Open Terminal' : 'OpenChamber'} container`}
                          onClick={() => {
                            setDeprovision({ id: workspace.id, purge: false })
                            setEditingId(null)
                            setConfirmingId(null)
                            setActionError('')
                            setNotice('')
                          }}
                        >
                          Deprovision
                        </button>
                      ) : null}

                      {editable && editingId !== workspace.id ? (
                        <button
                          type="button"
                          className="ghost small"
                          onClick={() => startEdit(workspace)}
                          title="Edit this workspace link"
                        >
                          Edit
                        </button>
                      ) : null}

                      {editable && confirmingId === workspace.id ? (
                        <>
                          <span className="workspace-confirm">Delete?</span>
                          <button
                            type="button"
                            className="danger small"
                            disabled={deleting}
                            onClick={() => void handleDelete(workspace)}
                          >
                            {deleting ? 'Deleting…' : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            className="ghost small"
                            disabled={deleting}
                            onClick={() => setConfirmingId(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : editable ? (
                        <button
                          type="button"
                          className="ghost danger small"
                          onClick={() => {
                            setConfirmingId(workspace.id)
                            setEditingId(null)
                            setDeprovision(null)
                            setActionError('')
                            setNotice('')
                          }}
                          title="Delete this workspace link"
                        >
                          Delete
                        </button>
                      ) : null}
                    </div>

                    {provisioned || linkable ? (
                      <span className="muted small">
                        {provisioned ? (
                          workspace.kind === 'open-terminal' ? (
                            <Hint text="Managed Open Terminal: Open goes to its URL in a new tab; the hub authenticates to the container with the API key it keeps sealed. Start/Stop toggle the container, Restart recovers a failed one, and Deprovision removes it (optionally purging its data) and its registered device." />
                          ) : (
                            <Hint text="Managed OpenChamber: Open signs you in through single sign-on with the password Overseeker keeps sealed. Start/Stop toggle the container, Restart recovers a failed one, and Deprovision removes it (optionally purging its data)." />
                          )
                        ) : workspace.kind === 'remote-desktop' ? (
                          <Hint text="Remote-desktop link: Open jumps to the linked device's live desktop pane when a device is set, or to the stored URL when not. Edit changes the stored name/URL; Delete removes the link only." />
                        ) : (
                          <Hint text="External link: Open is a plain new-tab link, and the app keeps its own login page — Overseeker neither proxies it nor shares its session. Edit changes the stored name/URL; Delete removes the link only." />
                        )}
                      </span>
                    ) : null}

                    {deprovisionArmed ? (
                      <div
                        className="workspace-deprovision"
                        role="group"
                        aria-label={`Deprovision ${workspace.name}`}
                      >
                        <p className="workspace-deprovision-warning">
                          <strong>Deprovision “{workspace.name}”?</strong> The managed{' '}
                          {workspace.kind === 'open-terminal' ? 'Open Terminal' : 'OpenChamber'}{' '}
                          container is removed and its link disappears
                          {workspace.kind === 'open-terminal'
                            ? ' (its registered device is removed too)'
                            : ''}
                          .
                        </p>
                        <label className="workspace-purge native-check-wrap">
                          <input
                            className="native-check"
                            type="checkbox"
                            checked={deprovision?.purge === true}
                            disabled={actionsBusy}
                            onChange={(event) =>
                              setDeprovision({ id: workspace.id, purge: event.target.checked })
                            }
                          />
                          <span>
                            Also purge the{' '}
                            {workspace.kind === 'open-terminal' ? 'Open Terminal' : 'OpenChamber'}{' '}
                            data
                            <span className="muted small">
                              {' '}
                              (its sessions, settings and workspaces — cannot be undone)
                            </span>
                          </span>
                        </label>
                        <div className="workspace-form-actions">
                          <button
                            type="button"
                            className="danger small"
                            disabled={actionsBusy}
                            onClick={() => void handleDeprovision(workspace)}
                          >
                            {deprovisionBusy
                              ? 'Deprovisioning…'
                              : deprovision?.purge
                                ? 'Deprovision and purge'
                                : 'Confirm deprovision'}
                          </button>
                          <button
                            type="button"
                            className="ghost small"
                            disabled={actionsBusy}
                            onClick={() => setDeprovision(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : null}

                    {editable && editingId === workspace.id ? (
                      <form
                        className="workspace-form workspace-edit"
                        onSubmit={(event) => void handleSaveEdit(event, workspace)}
                        aria-label={`Edit ${workspace.name}`}
                      >
                        <div className="field">
                          <label htmlFor={`workspace-edit-name-${workspace.id}`}>Name</label>
                          <input
                            id={`workspace-edit-name-${workspace.id}`}
                            value={editName}
                            autoComplete="off"
                            onChange={(event) => {
                              setEditName(event.target.value)
                              setEditError('')
                            }}
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`workspace-edit-url-${workspace.id}`}>URL</label>
                          <input
                            id={`workspace-edit-url-${workspace.id}`}
                            value={editUrl}
                            inputMode="url"
                            autoComplete="off"
                            onChange={(event) => {
                              setEditUrl(event.target.value)
                              setEditError('')
                            }}
                          />
                        </div>
                        <p className="muted small workspace-edit-meta">
                          Kind and scope are fixed when a workspace is added.
                        </p>
                        {editError ? <div className="error">{editError}</div> : null}
                        <div className="workspace-form-actions">
                          <button type="submit" className="primary" disabled={editBusy}>
                            {editBusy ? 'Saving…' : 'Save'}
                          </button>
                          <button
                            type="button"
                            className="ghost"
                            disabled={editBusy}
                            onClick={cancelEdit}
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    ) : null}
                  </li>
                )
              })}
            </ul>

            {!canManage ? (
              <p className="muted small">
                Shared entries are managed by workspace owners and admins; you can change your
                own personal entries. Provisioned containers can be started, stopped or
                restarted by their owner or an admin.
              </p>
            ) : (
              <p className="muted small">
                Provisioned containers are managed: OpenChamber signs you in with single
                sign-on, Open Terminal opens at its URL, and Start/Stop/Restart control the
                container. They are removed with Deprovision, not Delete; external links keep
                Edit/Delete and open at their own URL; remote-desktop links open a device’s
                desktop pane.
              </p>
            )}
          </>
        ) : null}
      </div>
    </section>
  )
}

/**
 * True for the org's shared workspace: a managed OpenChamber row with no
 * owner (org-scoped). Personal provisions and external links are not shared.
 */
function isSharedWorkspace(workspace: Workspace): boolean {
  return workspace.provisioned && workspace.kind === 'openchamber' && workspace.scope === 'org'
}

/**
 * Scope/owner label for a card.
 *
 * Org entries are shared with every member; a user entry with a known owner is
 * that member's personal link (`you` when it is the signed-in user).
 */
function ownerLabel(workspace: Workspace, currentUserId?: string): string {
  if (workspace.scope === 'org') return SCOPE_LABELS.org
  if (!workspace.ownerUserId) return SCOPE_LABELS.user
  if (currentUserId && workspace.ownerUserId === currentUserId) return 'Personal · you'
  if (workspace.ownerName) return `Personal · ${workspace.ownerName}`
  return 'Personal · another member'
}

/** True for an absolute http(s) URL (the only kind rendered as a link). */
function isHttpUrl(value: string): boolean {
  const trimmed = value.trim()
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** A missing workspaces API (older server) is a hint, not an error. */
function isWorkspaceUnavailable(err: unknown): boolean {
  return (
    err instanceof ApiError && (err.status === 404 || err.status === 405 || err.status === 501)
  )
}

function workspaceErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to see workspaces.'
    if (isWorkspaceUnavailable(err)) return 'Workspaces are not available on this server yet.'
    if (err.status === 0) return err.message
  }
  return `Could not load workspaces: ${errorMessage(err)}`
}

type WorkspaceActionVerb =
  | 'add'
  | 'provision'
  | 'update'
  | 'delete'
  | 'start'
  | 'stop'
  | 'restart'
  | 'deprovision'
  | 'open'

/** Infinitive used in the fallback "Could not …" message. */
const ACTION_VERBS: Record<WorkspaceActionVerb, string> = {
  add: 'add',
  provision: 'provision',
  update: 'save',
  delete: 'delete',
  start: 'start',
  stop: 'stop',
  restart: 'restart',
  deprovision: 'deprovision',
  open: 'open',
}

function workspaceActionErrorMessage(err: unknown, verb: WorkspaceActionVerb): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to manage workspaces.'
    if (err.status === 429) {
      return 'Too many workspace open attempts in a short window. Wait a moment, then try again.'
    }
    if (err.status === 403) {
      if (verb === 'open') {
        return 'Overseeker refused to start the sign-in hand-off. Reload the page, then try Open again.'
      }
      return verb === 'deprovision'
        ? 'Only workspace owners and admins can deprovision a workspace.'
        : 'Only workspace owners and admins — or the owner of a personal entry — can change workspaces.'
    }
    if (err.status === 404) {
      return verb === 'provision'
        ? 'Workspace provisioning is not available on this server yet.'
        : 'That workspace no longer exists. Refresh the list.'
    }
    if (err.status === 400) return err.message
    if (err.status === 409) return err.message
    if (err.status === 405 || err.status === 501) {
      return 'Workspace provisioning is not available on this server yet.'
    }
    // The server explains Docker (502) and Tailscale (503) failures in the body.
    if (err.status === 502 || err.status === 503) return err.message
  }
  return `Could not ${ACTION_VERBS[verb]} the workspace: ${errorMessage(err)}`
}

/**
 * Human-readable message for a failed single-sign-on hand-off.
 *
 * `GET /api/workspaces/:id/open` redirects a browser navigation back to the app
 * with `?open_error=<code>`; App reopens this panel with that code. The codes are
 * frozen by the server contract: `workspace_unauthorized`, `workspace_not_found`,
 * `workspace_not_managed`, `workspace_sso_unavailable`, `workspace_login_failed`,
 * `workspace_handoff_invalid`, `workspace_rate_limited` and
 * `workspace_open_failed`. An absent/unknown code reads as a generic failure.
 */
function workspaceOpenErrorMessage(rawCode: string): string {
  const code = rawCode.toLowerCase()
  switch (code) {
    case 'workspace_unauthorized':
      return 'Your session expired. Sign in again, then open the workspace.'
    case 'workspace_handoff_invalid':
      return 'That sign-in was not authorized — its one-time link may have expired or already been used. Use the Open button to start a fresh sign-in.'
    case 'workspace_rate_limited':
      return 'Too many workspace open attempts in a short window. Wait a moment, then try Open again.'
    case 'workspace_not_found':
      return 'That workspace no longer exists or is not shared with you. Refresh the list.'
    case 'workspace_not_managed':
      return 'This is an external link, not an Overseeker-managed OpenChamber. Open it directly instead.'
    case 'workspace_sso_unavailable':
      return 'Single sign-on is not available for this workspace: Overseeker has no usable stored password for it (it may have been added by URL, or the server key changed). Open it and sign in with its own password.'
    case 'workspace_login_failed':
      return 'Overseeker could not sign you in to that OpenChamber — the instance may be stopped or still starting. Start it, then try Open again; if it keeps failing, open it and sign in with its password.'
    case 'workspace_open_failed':
    default:
      return 'Overseeker could not open that workspace. Try again; if it keeps failing, open the instance directly and sign in with its password.'
  }
}

/** Insert or update one workspace in the list (used for optimistic replies). */
function mergeWorkspace(list: Workspace[] | null, update: Workspace): Workspace[] {
  if (!list) return [update]
  const index = list.findIndex((workspace) => workspace.id === update.id)
  if (index === -1) return [update, ...list]
  const previous = list[index]
  let merged: Workspace = { ...previous, ...update }
  // A list route that does not know the provisioning columns yet must not wipe
  // managed-container metadata we already learned from a provision/lifecycle
  // reply.
  if (previous.provisioned && !update.provisioned && !update.containerName) {
    merged = {
      ...merged,
      provisioned: true,
      containerName: previous.containerName,
      httpPort: update.httpPort ?? previous.httpPort,
      httpsPort: update.httpsPort ?? previous.httpsPort,
      status: update.status === 'unknown' ? previous.status : update.status,
    }
  }
  const next = list.slice()
  next[index] = merged
  return next
}

/**
 * Reconcile a fresh `GET /api/workspaces` page with what the panel already
 * knows: an entry that was provisioned in this session stays managed even if
 * the list route has not been extended with the container columns yet.
 */
function reconcileWorkspaceList(current: Workspace[] | null, incoming: Workspace[]): Workspace[] {
  if (!current || current.length === 0) return incoming
  const known = new Map(current.map((workspace) => [workspace.id, workspace]))
  return incoming.map((row) => {
    const previous = known.get(row.id)
    if (!previous?.provisioned || row.provisioned) return row
    return {
      ...row,
      provisioned: true,
      containerName: row.containerName ?? previous.containerName,
      httpPort: row.httpPort ?? previous.httpPort,
      httpsPort: row.httpsPort ?? previous.httpsPort,
      status: row.status === 'unknown' ? previous.status : row.status,
    }
  })
}

/**
 * Copy text to the clipboard, falling back to a temporary textarea when the
 * Clipboard API is unavailable (plain-HTTP contexts have no `navigator.clipboard`).
 */
async function copyText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  if (typeof document === 'undefined') throw new Error('clipboard unavailable')
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-1000px'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const copied = typeof document.execCommand === 'function' && document.execCommand('copy')
  document.body.removeChild(textarea)
  if (!copied) throw new Error('clipboard unavailable')
}
