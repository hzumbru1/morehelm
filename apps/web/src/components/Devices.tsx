import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  Device,
  DeviceAccessLevel,
  DeviceAgentHealth,
  DeviceKind,
  DeviceSandboxBackend,
  DeviceSandboxMode,
  DeviceSandboxNetwork,
  DeviceSandboxPolicy,
  HubOpenTerminalStatus,
} from '@overseeker/shared'
import {
  connectHubOpenTerminal,
  createDeviceGrantRequest,
  deleteDevice,
  disconnectDevice,
  errorMessage,
  getDeviceHealth,
  getHubOpenTerminalStatus,
  getPairingStatus,
  mintPairingCode,
  reconnectDevice,
  updateDevice,
} from '../api.js'
import type { CreateDeviceInput, UpdateDeviceInput } from '../api.js'
import { Hint } from './Hint.js'
import { DeviceSharing } from './DeviceSharing.js'
import {
  Banner,
  Button,
  ButtonGroup,
  EmptyState,
  Field,
  FieldGrid,
  Input,
  Select,
  Tabs,
  TabsList,
  TabsTrigger,
  Tag,
} from '../ui/index.js'

interface DevicesProps {
  /** Bumped by shell shortcuts ("Add a device") to reveal the add form. */
  revealTick?: number
  devices: Device[]
  selectedId: string | null
  onSelect: (id: string) => void
  onCreate: (input: CreateDeviceInput) => Promise<void>
  /**
   * Org owner/admin: may disconnect OTHER members' devices (the admin
   * kill switch). Editing/deleting is the device owner's alone, and any
   * member may register their own device (per-user isolation, v25).
   */
  canManage?: boolean
  /** The signed-in user; devices whose ownerUserId differs are not theirs. */
  currentUserId?: string
  /** Called after a successful edit or delete so the parent can refetch devices. */
  onChanged?: () => void
  /** Re-open the first-run computer & local model setup wizard. */
  onOpenFirstRunWizard?: () => void
}

const DEVICE_KINDS: DeviceKind[] = ['open-terminal', 'local']

/** Base URLs must be absolute http(s), exactly like `POST /api/devices`. */
const BASE_URL_PATTERN = /^https?:\/\/\S+$/i

const SANDBOX_MODE_DESCRIPTIONS: Record<DeviceSandboxMode, string> = {
  none: 'Direct host access; required for local SolidWorks / Autodesk COM.',
  workspace: 'Isolated to one workspace folder (Container or OS sandbox).',
  'read-only': 'Inspect workspace files without write or network access.',
}

function sandboxBadgeInfo(sandbox?: DeviceSandboxPolicy): {
  label: string
  tone: 'ok' | 'warn'
  title: string
} {
  const mode = sandbox?.mode ?? 'none'
  if (mode === 'workspace') {
    const details = [
      `backend: ${sandbox?.backend ?? 'auto'}`,
      `network: ${sandbox?.network ?? 'none'}`,
      sandbox?.workspaceRoot ? `root: ${sandbox.workspaceRoot}` : null,
    ]
      .filter(Boolean)
      .join(', ')
    return {
      label: 'Sandboxed: Workspace',
      tone: 'ok',
      title: `${SANDBOX_MODE_DESCRIPTIONS.workspace} (${details})`,
    }
  }
  if (mode === 'read-only') {
    const details = [
      `backend: ${sandbox?.backend ?? 'auto'}`,
      `network: ${sandbox?.network ?? 'none'}`,
      sandbox?.workspaceRoot ? `root: ${sandbox.workspaceRoot}` : null,
    ]
      .filter(Boolean)
      .join(', ')
    return {
      label: 'Sandboxed: Read-only',
      tone: 'ok',
      title: `${SANDBOX_MODE_DESCRIPTIONS['read-only']} (${details})`,
    }
  }
  return {
    label: 'No Sandbox',
    tone: 'warn',
    title: SANDBOX_MODE_DESCRIPTIONS.none,
  }
}

function buildSandboxPolicy(
  mode: DeviceSandboxMode,
  backend: DeviceSandboxBackend,
  network: DeviceSandboxNetwork,
  workspaceRoot: string,
): DeviceSandboxPolicy {
  if (mode === 'none') {
    return { mode: 'none', backend: 'auto', network: 'none' }
  }
  return {
    mode,
    backend,
    network,
    workspaceRoot: workspaceRoot.trim(),
  }
}

function sandboxPoliciesMatch(
  a: DeviceSandboxPolicy | undefined,
  b: DeviceSandboxPolicy,
): boolean {
  const aMode = a?.mode ?? 'none'
  const aBackend = a?.backend ?? 'auto'
  const aNetwork = a?.network ?? 'none'
  const aRoot = (a?.workspaceRoot ?? '').trim()
  return (
    aMode === b.mode &&
    aBackend === b.backend &&
    aNetwork === b.network &&
    aRoot === (b.workspaceRoot ?? '').trim()
  )
}

function detectLikelyMac(): boolean {
  if (typeof navigator === 'undefined') return false
  return /mac/i.test(navigator.platform || navigator.userAgent || '')
}

function DeviceSandboxFields({
  idPrefix,
  isLocalDevice = false,
  mode,
  backend,
  network,
  workspaceRoot,
  onModeChange,
  onBackendChange,
  onNetworkChange,
  onWorkspaceRootChange,
}: {
  idPrefix: string
  isLocalDevice?: boolean
  mode: DeviceSandboxMode
  backend: DeviceSandboxBackend
  network: DeviceSandboxNetwork
  workspaceRoot: string
  onModeChange: (next: DeviceSandboxMode) => void
  onBackendChange: (next: DeviceSandboxBackend) => void
  onNetworkChange: (next: DeviceSandboxNetwork) => void
  onWorkspaceRootChange: (next: string) => void
}) {
  if (isLocalDevice) {
    return (
      <div className="device-sandbox-section">
        <Field
          label="Sandbox level"
          htmlFor={`${idPrefix}-sandbox-mode`}
          hint="Direct local hub devices cannot be sandboxed. Use an open-terminal device for Workspace or Read-only sandboxing."
        >
          <Select id={`${idPrefix}-sandbox-mode`} value="none" disabled>
            <option value="none">No Sandbox (Full host — required for local kind)</option>
          </Select>
        </Field>
      </div>
    )
  }

  return (
    <div className="device-sandbox-section">
      <Field
        label="Sandbox level"
        htmlFor={`${idPrefix}-sandbox-mode`}
        hint={SANDBOX_MODE_DESCRIPTIONS[mode]}
      >
        <Select
          id={`${idPrefix}-sandbox-mode`}
          value={mode}
          onChange={(event) => onModeChange(event.target.value as DeviceSandboxMode)}
        >
          <option value="none">No Sandbox (Full host)</option>
          <option value="workspace">Workspace sandbox</option>
          <option value="read-only">Read-only sandbox</option>
        </Select>
      </Field>

      {mode !== 'none' ? (
        <>
          <FieldGrid minColWidth={180}>
            <Field label="Sandbox backend" htmlFor={`${idPrefix}-sandbox-backend`}>
              <Select
                id={`${idPrefix}-sandbox-backend`}
                value={backend}
                onChange={(event) =>
                  onBackendChange(event.target.value as DeviceSandboxBackend)
                }
              >
                <option value="auto">Auto (Container, else OS-native)</option>
                <option value="container">Container (Docker / Podman)</option>
                <option value="os-native">OS-native (Seatbelt / bwrap)</option>
              </Select>
            </Field>
            <Field
              label="Sandbox network"
              htmlFor={`${idPrefix}-sandbox-network`}
              hint="None (loopback-only) is macOS Seatbelt only; Full outbound keeps filesystem isolation and works with Container and Linux bwrap."
            >
              <Select
                id={`${idPrefix}-sandbox-network`}
                value={network}
                onChange={(event) =>
                  onNetworkChange(event.target.value as DeviceSandboxNetwork)
                }
              >
                <option value="full">Full outbound (filesystem-isolated)</option>
                <option value="none">None (macOS Seatbelt loopback-only)</option>
                {network === 'allowlist' ? (
                  <option value="allowlist" disabled>
                    Allowlist (not enforced — pick Full or None)
                  </option>
                ) : null}
              </Select>
            </Field>
          </FieldGrid>

          <Field
            label="Workspace root (required)"
            htmlFor={`${idPrefix}-sandbox-root`}
            hint="Absolute workspace folder on the device (e.g. /srv/workspace or C:\Projects\workspace). Filesystem roots and bare home directories are rejected."
          >
            <Input
              id={`${idPrefix}-sandbox-root`}
              placeholder="/path/to/workspace"
              value={workspaceRoot}
              required
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => onWorkspaceRootChange(event.target.value)}
            />
          </Field>
        </>
      ) : null}
    </div>
  )
}

export function Devices({
  revealTick,
  devices,
  selectedId,
  onSelect,
  onCreate,
  canManage = false,
  currentUserId,
  onChanged,
  onOpenFirstRunWizard,
}: DevicesProps) {
  const [name, setName] = useState('')
  const [kind, setKind] = useState<DeviceKind>('open-terminal')
  const [baseUrl, setBaseUrl] = useState('')
  const [token, setToken] = useState('')
  const [sandboxMode, setSandboxMode] = useState<DeviceSandboxMode>('none')
  const [sandboxBackend, setSandboxBackend] = useState<DeviceSandboxBackend>('auto')
  const [sandboxNetwork, setSandboxNetwork] = useState<DeviceSandboxNetwork>('full')
  const [sandboxWorkspaceRoot, setSandboxWorkspaceRoot] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // The add form stays collapsed behind its button: the sidebar is narrow
  // and the form is only needed when registering a new machine.
  const [adding, setAdding] = useState(false)
  useEffect(() => {
    if (revealTick !== undefined && revealTick > 0) setAdding(true)
  }, [revealTick])

  // The add section opens on the pair-a-node wizard; the manual form is
  // one click away inside it (and stays the only path for `local` devices).
  const [addMode, setAddMode] = useState<'pair' | 'manual'>('pair')

  // Inline edit: the row is replaced by a small form prefilled from the device.
  // The token always starts blank (the API never returns it); leaving it blank
  // keeps the stored token, typing a new one replaces it.
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editBaseUrl, setEditBaseUrl] = useState('')
  const [editToken, setEditToken] = useState('')
  const [editSandboxMode, setEditSandboxMode] = useState<DeviceSandboxMode>('none')
  const [editSandboxBackend, setEditSandboxBackend] = useState<DeviceSandboxBackend>('auto')
  const [editSandboxNetwork, setEditSandboxNetwork] = useState<DeviceSandboxNetwork>('none')
  const [editSandboxWorkspaceRoot, setEditSandboxWorkspaceRoot] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState('')

  // Two-step removal: "Delete" arms the row, "Confirm" actually deletes.
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [sharingDeviceId, setSharingDeviceId] = useState<string | null>(null)
  const [rowError, setRowError] = useState<{ deviceId: string; message: string } | null>(null)

  // Inline "Request access" form state for non-owned devices.
  const [requestingDeviceId, setRequestingDeviceId] = useState<string | null>(null)
  const [requestLevel, setRequestLevel] = useState<DeviceAccessLevel>('read')
  const [requestDurationHours, setRequestDurationHours] = useState('24')
  const [requestReason, setRequestReason] = useState('')
  const [requestBusy, setRequestBusy] = useState(false)
  const [requestError, setRequestError] = useState('')
  const [requestNotice, setRequestNotice] = useState<{ deviceId: string; message: string } | null>(
    null,
  )
  const [hubTerminal, setHubTerminal] = useState<HubOpenTerminalStatus | null>(null)
  const [hubConnectBusy, setHubConnectBusy] = useState(false)
  const [hubConnectError, setHubConnectError] = useState('')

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
  }, [devices])

  async function handleConnectHubTerminal() {
    if (hubConnectBusy) return
    setHubConnectBusy(true)
    setHubConnectError('')
    try {
      const created = await connectHubOpenTerminal()
      setHubTerminal((prev) =>
        prev ? { ...prev, connected: true, deviceId: created.id } : { configured: true, connected: true, deviceId: created.id },
      )
      onSelect(created.id)
      onChanged?.()
    } catch (err) {
      setHubConnectError(errorMessage(err))
    } finally {
      setHubConnectBusy(false)
    }
  }

  // Agent health for open-terminal devices (whether OpenCode can run a turn
  // there). Probed once per device list; the server caches the probe for a
  // minute, so re-renders stay cheap. A failed probe leaves the badge off —
  // the conversation form and the server still fail fast with the reason.
  const [health, setHealth] = useState<Record<string, DeviceAgentHealth>>({})
  const shownStatus = (device: Device) => {
    const reachable = health[device.id]?.reachable
    return reachable === undefined ? device.status : reachable ? 'online' : 'offline'
  }
  useEffect(() => {
    const remote = devices.filter(
      (device) =>
        device.kind === 'open-terminal' &&
        (!device.ownerUserId || device.ownerUserId === currentUserId),
    )
    if (remote.length === 0) return
    let cancelled = false
    void Promise.all(
      remote.map(async (device) => {
        try {
          const result = await getDeviceHealth(device.id)
          if (!cancelled) {
            setHealth((current) => ({ ...current, [device.id]: result }))
          }
        } catch {
          /* badge stays hidden; creation still fails fast server-side */
        }
      }),
    )
    return () => {
      cancelled = true
    }
  }, [devices, currentUserId])

  const isRemote = kind === 'open-terminal'

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmedName = name.trim()
    if (!trimmedName || busy) return

    if (isRemote) {
      const trimmedUrl = baseUrl.trim()
      if (!BASE_URL_PATTERN.test(trimmedUrl)) {
        setError(
          'Base URL must be an http(s) URL, e.g. http://<tailnet-ip>:18080 (Open Terminal’s port).',
        )
        return
      }
      if (!token.trim()) {
        setError('A device token is required for open-terminal devices.')
        return
      }
    }

    const effectiveSandboxMode: DeviceSandboxMode = isRemote ? sandboxMode : 'none'
    if (effectiveSandboxMode !== 'none' && !sandboxWorkspaceRoot.trim()) {
      setError('Enter an absolute workspace root directory for sandboxed mode, or select No Sandbox.')
      return
    }
    if (effectiveSandboxMode !== 'none' && sandboxNetwork === 'allowlist') {
      setError("Network allowlist mode is not yet enforced; choose 'Full outbound' or 'None'.")
      return
    }

    const sandbox = buildSandboxPolicy(
      effectiveSandboxMode,
      sandboxBackend,
      sandboxNetwork,
      sandboxWorkspaceRoot,
    )

    setBusy(true)
    setError('')
    try {
      await onCreate({
        name: trimmedName,
        kind,
        baseUrl: isRemote ? baseUrl.trim() : undefined,
        token: isRemote ? token.trim() : undefined,
        sandbox,
      })
      setName('')
      setBaseUrl('')
      setToken('')
      setSandboxMode('none')
      setSandboxBackend('auto')
      setSandboxNetwork('full')
      setSandboxWorkspaceRoot('')
      setAdding(false)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  /** Open the inline edit form, prefilled from the current device values. */
  function startEdit(device: Device) {
    setEditingId(device.id)
    setEditName(device.name)
    setEditBaseUrl(device.kind === 'open-terminal' ? (device.config?.baseUrl ?? '') : '')
    setEditToken('')
    setEditSandboxMode(device.kind === 'local' ? 'none' : (device.sandbox?.mode ?? 'none'))
    setEditSandboxBackend(device.sandbox?.backend ?? 'auto')
    setEditSandboxNetwork(device.sandbox?.network ?? 'full')
    setEditSandboxWorkspaceRoot(device.sandbox?.workspaceRoot ?? '')
    setEditError('')
    setRowError(null)
    setConfirmingId(null)
  }

  function cancelEdit() {
    setEditingId(null)
    setEditName('')
    setEditBaseUrl('')
    setEditToken('')
    setEditSandboxMode('none')
    setEditSandboxBackend('auto')
    setEditSandboxNetwork('none')
    setEditSandboxWorkspaceRoot('')
    setEditError('')
  }

  /**
   * PATCH the device. Only changed values are sent (an omitted `token` keeps
   * the stored one); a blank token field is never sent as an empty value.
   */
  async function handleEditSubmit(event: FormEvent<HTMLFormElement>, device: Device) {
    event.preventDefault()
    if (editBusy) return

    const trimmedName = editName.trim()
    if (!trimmedName) {
      setEditError('Enter a device name.')
      return
    }

    const input: UpdateDeviceInput = { name: trimmedName }
    if (device.kind === 'open-terminal') {
      const currentBaseUrl = (device.config?.baseUrl ?? '').trim()
      const trimmedUrl = editBaseUrl.trim()
      if (trimmedUrl && !BASE_URL_PATTERN.test(trimmedUrl)) {
        setEditError(
          'Base URL must be an http(s) URL, e.g. http://<tailnet-ip>:18080 (Open Terminal’s port).',
        )
        return
      }
      if (currentBaseUrl && !trimmedUrl) {
        setEditError('The Base URL cannot be cleared; leave the current value or enter a new one.')
        return
      }
      if (trimmedUrl && trimmedUrl !== currentBaseUrl) input.baseUrl = trimmedUrl

      const trimmedToken = editToken.trim()
      if (trimmedToken) {
        if (!trimmedUrl && !currentBaseUrl) {
          setEditError('Set a Base URL before adding a device token.')
          return
        }
        input.token = trimmedToken
      }
    }

    const effectiveEditMode: DeviceSandboxMode = device.kind === 'local' ? 'none' : editSandboxMode
    if (effectiveEditMode !== 'none' && !editSandboxWorkspaceRoot.trim()) {
      setEditError(
        'Enter an absolute workspace root directory for sandboxed mode, or select No Sandbox.',
      )
      return
    }
    const nextSandbox = buildSandboxPolicy(
      effectiveEditMode,
      editSandboxBackend,
      editSandboxNetwork,
      editSandboxWorkspaceRoot,
    )
    if (!sandboxPoliciesMatch(device.sandbox, nextSandbox)) {
      if (effectiveEditMode !== 'none' && editSandboxNetwork === 'allowlist') {
        setEditError("Network allowlist mode is not yet enforced; choose 'Full outbound' or 'None'.")
        return
      }
      input.sandbox = nextSandbox
    }

    setEditBusy(true)
    setEditError('')
    try {
      await updateDevice(device.id, input)
      cancelEdit()
      onChanged?.()
    } catch (err) {
      setEditError(errorMessage(err))
    } finally {
      setEditBusy(false)
    }
  }

  const [severBusyId, setSeverBusyId] = useState<string | null>(null)

  /** Disconnect (sever) or reconnect a device; the hub enforces who may. */
  async function handleSever(device: Device, sever: boolean) {
    if (severBusyId !== null) return
    setSeverBusyId(device.id)
    setRowError(null)
    try {
      if (sever) await disconnectDevice(device.id)
      else await reconnectDevice(device.id)
      onChanged?.()
    } catch (err) {
      setRowError({ deviceId: device.id, message: errorMessage(err) })
    } finally {
      setSeverBusyId(null)
    }
  }

  function openRequestForm(device: Device) {
    setRequestingDeviceId(device.id)
    setRequestLevel('read')
    setRequestDurationHours('24')
    setRequestReason('')
    setRequestError('')
    setRequestNotice((current) => (current?.deviceId === device.id ? null : current))
  }

  function cancelRequestForm() {
    setRequestingDeviceId(null)
    setRequestLevel('read')
    setRequestDurationHours('24')
    setRequestReason('')
    setRequestError('')
  }

  async function handleRequestSubmit(event: FormEvent<HTMLFormElement>, device: Device) {
    event.preventDefault()
    if (requestBusy) return
    const trimmedReason = requestReason.trim()
    if (!trimmedReason) {
      setRequestError('Enter a written reason for requesting access.')
      return
    }
    const hours = Number(requestDurationHours)
    if (!Number.isFinite(hours) || hours <= 0 || hours > 720) {
      setRequestError('Enter a duration between 1 and 720 hours.')
      return
    }
    setRequestBusy(true)
    setRequestError('')
    try {
      await createDeviceGrantRequest(device.id, {
        requestedLevel: requestLevel,
        reason: trimmedReason,
        requestedDurationHours: Math.round(hours),
      })
      cancelRequestForm()
      setRequestNotice({
        deviceId: device.id,
        message: `Access request sent to ${device.ownerName ?? 'the device owner'}.`,
      })
    } catch (err) {
      setRequestError(errorMessage(err))
    } finally {
      setRequestBusy(false)
    }
  }

  /** DELETE the device after the second confirmation click. */
  async function handleDelete(device: Device) {
    if (deletingId !== null) return
    setDeletingId(device.id)
    setRowError(null)
    try {
      await deleteDevice(device.id)
      setConfirmingId(null)
      if (editingId === device.id) cancelEdit()
      onChanged?.()
    } catch (err) {
      setRowError({ deviceId: device.id, message: errorMessage(err) })
    } finally {
      setDeletingId(null)
    }
  }

  return (
    <section className="panel">
      <h2>
        Devices{' '}
        <Hint text="Machines running Open Terminal that Overseeker can control. For the hub itself, register its Open Terminal at http://127.0.0.1:18080 instead of using a direct local shell." />
      </h2>

      {hubTerminal?.configured && !hubTerminal.connected ? (
        <Banner
          tone="accent"
          action={
            <button
              type="button"
              className="primary small"
              disabled={hubConnectBusy}
              onClick={() => void handleConnectHubTerminal()}
            >
              {hubConnectBusy ? 'Connecting…' : 'Connect this hub'}
            </button>
          }
        >
          This hub&apos;s Open Terminal ({hubTerminal.name} · <code>{hubTerminal.baseUrl}</code>) is
          running and ready to connect with one click.
        </Banner>
      ) : null}
      {hubConnectError ? <Banner tone="danger">{hubConnectError}</Banner> : null}

      {devices.length === 0 ? (
        <EmptyState
          title="No devices yet"
          description="Register the hub’s Open Terminal or a remote computer to get started."
          className="compact-empty"
        />
      ) : (
        <ul className="list">
          {devices.map((device) => {
            const editing = editingId === device.id
            const confirming = confirmingId === device.id
            const deleting = deletingId === device.id
            const severBusy = severBusyId === device.id
            // Per-user isolation: a device is only usable/editable by its
            // owner. Org owners/admins additionally see other members'
            // devices (summary shape) so they can disconnect them. Devices
            // shared via a grant carry `accessLevel`.
            const sharedWithMe = Boolean(device.accessLevel)
            const mine = !sharedWithMe && (!device.ownerUserId || device.ownerUserId === currentUserId)
            const sharingOpen = mine && sharingDeviceId === device.id
            const canRequestAccess =
              !mine && !sharedWithMe && !device.disconnectedAt && (canManage || Boolean(device.requestable))
            const requestOpen = canRequestAccess && requestingDeviceId === device.id
            const sharedLabel = device.accessLevel === 'full' ? 'Full use' : 'Look'
            const sharedExpiry = device.grantExpiresAt
              ? new Date(device.grantExpiresAt).toLocaleString(undefined, {
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                })
              : null
            if (editing) {
              return (
                <li key={device.id}>
                  <form
                    className="stack device-form device-edit-form"
                    aria-label={`Edit device ${device.name}`}
                    onSubmit={(event) => void handleEditSubmit(event, device)}
                  >
                    <div className="field">
                      <label htmlFor={`edit-device-name-${device.id}`}>
                        Name{' '}
                        <Hint text="Any label you will recognise in the device list and conversation picker. It is only a display name: it does not change how Overseeker connects." />
                      </label>
                      <input
                        id={`edit-device-name-${device.id}`}
                        aria-label="Device name"
                        value={editName}
                        autoComplete="off"
                        onChange={(event) => {
                          setEditName(event.target.value)
                          setEditError('')
                        }}
                      />
                    </div>

                    {device.kind === 'open-terminal' ? (
                      <>
                        <div className="field">
                          <label htmlFor={`edit-device-base-url-${device.id}`}>
                            Base URL{' '}
                            <Hint text="The device URL the installer printed: its tailnet address and Open Terminal's port, e.g. http://100.x.y.z:18080 — not the hub's :8787 web port. It must be reachable from the Overseeker server." />
                          </label>
                          <input
                            id={`edit-device-base-url-${device.id}`}
                            placeholder="http://<tailnet-ip>:18080"
                            value={editBaseUrl}
                            inputMode="url"
                            autoComplete="off"
                            onChange={(event) => {
                              setEditBaseUrl(event.target.value)
                              setEditError('')
                            }}
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`edit-device-token-${device.id}`}>
                            Token{' '}
                            <Hint text="The stored token is never returned by the server, so this field always starts blank. Leave it blank to keep the current token, or type a new one to replace it (for example after rotating the Open Terminal key)." />
                          </label>
                          <input
                            id={`edit-device-token-${device.id}`}
                            type="password"
                            placeholder="Leave blank to keep the current token"
                            value={editToken}
                            autoComplete="off"
                            onChange={(event) => {
                              setEditToken(event.target.value)
                              setEditError('')
                            }}
                          />
                          <span className="muted small">
                            Stored server-side; never shown again.
                          </span>
                        </div>
                      </>
                    ) : null}

                    <DeviceSandboxFields
                      idPrefix={`edit-device-${device.id}`}
                      isLocalDevice={device.kind === 'local'}
                      mode={editSandboxMode}
                      backend={editSandboxBackend}
                      network={editSandboxNetwork}
                      workspaceRoot={editSandboxWorkspaceRoot}
                      onModeChange={(next) => {
                        setEditSandboxMode(next)
                        setEditError('')
                      }}
                      onBackendChange={(next) => {
                        setEditSandboxBackend(next)
                        setEditError('')
                      }}
                      onNetworkChange={(next) => {
                        setEditSandboxNetwork(next)
                        setEditError('')
                      }}
                      onWorkspaceRootChange={(next) => {
                        setEditSandboxWorkspaceRoot(next)
                        setEditError('')
                      }}
                    />

                    {editError ? <Banner tone="danger">{editError}</Banner> : null}

                    <div className="device-inline-actions">
                      <button type="submit" className="primary small" disabled={editBusy || !editName.trim()}>
                        {editBusy ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        type="button"
                        className="ghost small"
                        disabled={editBusy}
                        onClick={cancelEdit}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                </li>
              )
            }
            return (
              <li key={device.id} className="device-card">
                <div className="device-card-main">
                <button
                  type="button"
                  className={`list-item${device.id === selectedId ? ' selected' : ''}`}
                  onClick={() => onSelect(device.id)}
                >
                  <span className="title">{device.name}</span>
                  <span className="meta">
                    <span className={`dot ${shownStatus(device)}`} />
                    <span
                      className="device-status"
                      title="Health reported by the device: online, offline, or unknown when it cannot be reached"
                    >
                      {shownStatus(device)}
                    </span>
                    <span
                      className="badge"
                      title="Device kind: open-terminal runs the Open Terminal agent; local is the hub's own direct integration"
                    >
                      {device.kind}
                    </span>
                    {(() => {
                      const sb = sandboxBadgeInfo(device.sandbox)
                      return (
                        <Tag tone={sb.tone} title={sb.title}>
                          {sb.label}
                        </Tag>
                      )
                    })()}
                    {device.disconnectedAt ? (
                      <span
                        className="badge badge-warn"
                        title="Disconnected: the hub refuses all traffic to this device until its owner reconnects it"
                      >
                        disconnected
                      </span>
                    ) : null}
                    {sharedWithMe ? (
                      <span
                        className={`badge ${device.accessLevel === 'full' ? 'badge-warn' : 'badge-ok'}`}
                        title={[
                          `Shared with you (${sharedLabel})`,
                          device.ownerName ? `Owner: ${device.ownerName}` : null,
                          sharedExpiry ? `Expires: ${sharedExpiry}` : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      >
                        Shared with me: {sharedLabel}
                        {device.ownerName ? ` · ${device.ownerName}` : ''}
                        {sharedExpiry ? ` · exp ${sharedExpiry}` : ''}
                      </span>
                    ) : !mine ? (
                      <span
                        className="badge"
                        title="Owned by another member of this workspace. You can disconnect it, but not use or edit it"
                      >
                        another member’s device
                      </span>
                    ) : null}
                    {device.kind === 'open-terminal' || device.hasToken !== undefined ? (
                      <span
                        className={`badge ${device.hasToken ? 'badge-ok' : 'badge-warn'}`}
                        title={device.hasToken ? 'A device token is stored for this device' : 'No device token stored'}
                      >
                        {device.hasToken ? 'token set' : 'no token'}
                      </span>
                    ) : null}
                    {device.capabilities.terminal ? (
                      <span className="badge" title="The device reports terminal access">
                        terminal
                      </span>
                    ) : null}
                    {device.capabilities.files ? (
                      <span className="badge" title="The device reports file access">
                        files
                      </span>
                    ) : null}
                    {device.kind === 'open-terminal' && health[device.id] ? (
                      <span
                        className={`badge ${health[device.id]!.agentAvailable ? 'badge-ok' : 'badge-warn'}`}
                        title={
                          health[device.id]!.agentAvailable
                            ? 'OpenCode can run a turn on this device'
                            : (health[device.id]!.error ?? 'OpenCode is not available on this device')
                        }
                      >
                        {health[device.id]!.agentAvailable ? 'agent ready' : 'agent unavailable'}
                      </span>
                    ) : null}
                    {device.capabilities.harnesses.length > 0 ? (
                      <span className="badge" title="Agent harnesses this device can run">
                        {device.capabilities.harnesses.join(', ')}
                      </span>
                    ) : null}
                  </span>
                  {device.config?.baseUrl ? (
                    <span className="device-url" title={device.config.baseUrl}>
                      {device.config.baseUrl}
                    </span>
                  ) : null}
                  {health[device.id]?.agentAvailable === false ? (
                    <span className="device-agent-note">
                      The agent cannot run here:{' '}
                      {health[device.id]!.error ?? 'OpenCode is not available on this device'}
                    </span>
                  ) : null}
                </button>

                {mine || canRequestAccess || (canManage && !sharedWithMe) ? (
                  <div className="device-card-actions">
                    {confirming ? (
                      <>
                        <button
                          type="button"
                          className="danger small"
                          disabled={deleting}
                          title="Delete this device from the workspace"
                          onClick={() => void handleDelete(device)}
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
                    ) : (
                      <>
                        {mine ? (
                          <button
                            type="button"
                            className="ghost small"
                            title="Manage sharing grants, requests, and activity for this device"
                            onClick={() =>
                              setSharingDeviceId((current) =>
                                current === device.id ? null : device.id,
                              )
                            }
                          >
                            {sharingOpen ? 'Hide sharing' : 'Sharing'}
                          </button>
                        ) : null}
                        {mine && !device.disconnectedAt ? (
                          <>
                            <button
                              type="button"
                              className="ghost small"
                              title="Edit this device's name and Open Terminal connection settings"
                              onClick={() => startEdit(device)}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="ghost danger small"
                              title="Delete this device from the workspace (asks for confirmation)"
                              onClick={() => {
                                setConfirmingId(device.id)
                                setRowError(null)
                              }}
                            >
                              Delete
                            </button>
                          </>
                        ) : null}
                        {canRequestAccess ? (
                          <button
                            type="button"
                            className="ghost small"
                            title="Request temporary access from this device's owner"
                            onClick={() =>
                              requestOpen ? cancelRequestForm() : openRequestForm(device)
                            }
                          >
                            {requestOpen ? 'Cancel request' : 'Request access'}
                          </button>
                        ) : null}
                        {device.disconnectedAt ? (
                          mine ? (
                            <button
                              type="button"
                              className="ghost small"
                              disabled={severBusy}
                              title="Reconnect this device so the hub talks to it again"
                              onClick={() => void handleSever(device, false)}
                            >
                              {severBusy ? 'Reconnecting…' : 'Reconnect'}
                            </button>
                          ) : null
                        ) : mine || (canManage && !sharedWithMe) ? (
                          <button
                            type="button"
                            className="ghost danger small"
                            disabled={severBusy}
                            title={
                              mine
                                ? 'Disconnect this device: the hub refuses all traffic to it until you reconnect it'
                                : 'Disconnect this device (admin kill switch): the hub refuses all traffic to it until its owner reconnects it'
                            }
                            onClick={() => void handleSever(device, true)}
                          >
                            {severBusy ? 'Disconnecting…' : 'Disconnect'}
                          </button>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : null}
                </div>
                {requestNotice?.deviceId === device.id ? (
                  <Banner
                    tone="accent"
                    role="status"
                    className="device-request-notice"
                    action={
                      <button
                        type="button"
                        className="ghost small"
                        onClick={() => setRequestNotice(null)}
                      >
                        Dismiss
                      </button>
                    }
                  >
                    {requestNotice.message}
                  </Banner>
                ) : null}
                {requestOpen ? (
                  <form
                    className="stack device-form device-request-form"
                    aria-label={`Request access to ${device.name}`}
                    onSubmit={(event) => void handleRequestSubmit(event, device)}
                  >
                    <strong className="device-subhead">
                      Request access to {device.name}
                    </strong>
                    <div className="field">
                      <label htmlFor={`request-level-${device.id}`}>Access level</label>
                      <select
                        id={`request-level-${device.id}`}
                        value={requestLevel}
                        onChange={(e) => {
                          setRequestLevel(e.target.value as DeviceAccessLevel)
                          setRequestError('')
                        }}
                      >
                        <option value="read">Look (read-only files, git status, diffs)</option>
                        <option value="full">Full use (terminal, agent, edits, credentials)</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor={`request-hours-${device.id}`}>Duration (hours)</label>
                      <input
                        id={`request-hours-${device.id}`}
                        type="number"
                        min={1}
                        max={720}
                        step={1}
                        value={requestDurationHours}
                        onChange={(e) => {
                          setRequestDurationHours(e.target.value)
                          setRequestError('')
                        }}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`request-reason-${device.id}`}>Reason (required)</label>
                      <input
                        id={`request-reason-${device.id}`}
                        placeholder="e.g. Helping debug CI failure on PR #412"
                        value={requestReason}
                        onChange={(e) => {
                          setRequestReason(e.target.value)
                          setRequestError('')
                        }}
                      />
                    </div>
                    {requestError ? <Banner tone="danger">{requestError}</Banner> : null}
                    <div className="device-inline-actions">
                      <button type="submit" className="primary small" disabled={requestBusy}>
                        {requestBusy ? 'Sending…' : 'Send request'}
                      </button>
                      <button
                        type="button"
                        className="ghost small"
                        disabled={requestBusy}
                        onClick={cancelRequestForm}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : null}
                {sharingOpen ? (
                  <DeviceSharing
                    device={device}
                    currentUserId={currentUserId}
                    onClose={() => setSharingDeviceId(null)}
                    onChanged={onChanged}
                  />
                ) : null}
              </li>
            )
          })}
        </ul>
      )}

      {rowError ? (
        <div className="settings-state">
          <div className="error" role="alert">
            {rowError.message}
          </div>
          <button type="button" className="ghost small" onClick={() => setRowError(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      {currentUserId || canManage ? (
        <>
          {!adding ? (
            <ButtonGroup>
              <Button variant="primary" onClick={() => setAdding(true)}>
                Add device
              </Button>
              {onOpenFirstRunWizard ? (
                <Button variant="secondary" onClick={onOpenFirstRunWizard}>
                  Set up this computer
                </Button>
              ) : null}
            </ButtonGroup>
          ) : addMode === 'pair' ? (
            <PairNodeWizard
              onCreate={onCreate}
              onChanged={onChanged}
              onClose={() => setAdding(false)}
              onManual={() => setAddMode('manual')}
            />
          ) : (
          <form className="stack device-form" onSubmit={handleSubmit}>
            <p className="muted small">
              For the hub&apos;s own machine, choose <code>open-terminal</code> and use{' '}
              <code>http://127.0.0.1:18080</code>.
            </p>
            <div className="field">
              <label htmlFor="device-name">
                Name{' '}
                <Hint text="Any label you will recognise in the device list and conversation picker, e.g. “Windows desktop”. It is only a display name: it does not change how Overseeker connects." />
              </label>
              <input
                id="device-name"
                aria-label="New device name"
                placeholder="Device name"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="device-kind">
                Kind{' '}
                <Hint text="open-terminal: the safe choice for a remote machine or the hub itself (http://127.0.0.1:18080). local: a legacy direct hub integration; its shell is disabled unless a server administrator sets OVERSEEKER_ALLOW_LOCAL_TERMINAL=1 on a trusted single-user hub. Never enable that shell for a multi-user deployment." />
              </label>
              <select
                id="device-kind"
                value={kind}
                onChange={(event) => {
                  const nextKind = event.target.value as DeviceKind
                  setKind(nextKind)
                  if (nextKind === 'local') setSandboxMode('none')
                  setError('')
                }}
              >
                {DEVICE_KINDS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </div>

            {isRemote ? (
              <>
                <div className="field">
                  <label htmlFor="device-base-url">
                    Base URL{' '}
                    <Hint text="Use the device URL the installer printed: its tailnet address and Open Terminal's port, e.g. http://100.x.y.z:18080 — not the hub's :8787 web port. The hub's own Open Terminal answers on http://127.0.0.1:18080. It must be reachable from the Overseeker server." />
                  </label>
                  <input
                    id="device-base-url"
                    placeholder="http://<tailnet-ip>:18080"
                    value={baseUrl}
                    inputMode="url"
                    autoComplete="off"
                    onChange={(event) => setBaseUrl(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="device-token">
                    Token{' '}
                    <Hint text="The node installer prints it once: macOS/Linux ~/.overseeker/etc/open-terminal.env, Windows %USERPROFILE%\.overseeker\open-terminal.key (or the --api-key you launched Open Terminal with)." />
                  </label>
                  <input
                    id="device-token"
                    type="password"
                    placeholder="Open Terminal device token"
                    value={token}
                    autoComplete="off"
                    onChange={(event) => setToken(event.target.value)}
                  />
                  <span className="muted small">
                    Stored server-side; the token is never shown again.
                  </span>
                </div>
              </>
            ) : null}

            <DeviceSandboxFields
              idPrefix="create-device"
              isLocalDevice={!isRemote}
              mode={sandboxMode}
              backend={sandboxBackend}
              network={sandboxNetwork}
              workspaceRoot={sandboxWorkspaceRoot}
              onModeChange={(next) => {
                setSandboxMode(next)
                setError('')
              }}
              onBackendChange={(next) => {
                setSandboxBackend(next)
                setError('')
              }}
              onNetworkChange={(next) => {
                setSandboxNetwork(next)
                setError('')
              }}
              onWorkspaceRootChange={(next) => {
                setSandboxWorkspaceRoot(next)
                setError('')
              }}
            />

            {error ? <Banner tone="danger">{error}</Banner> : null}
            <div className="device-inline-actions">
              <button type="submit" className="primary" disabled={busy || !name.trim()}>
                {busy ? 'Adding…' : isRemote ? 'Add Open Terminal device' : 'Add local'}
              </button>
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => {
                  setAdding(false)
                  setError('')
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ghost"
                disabled={busy}
                onClick={() => setAddMode('pair')}
              >
                Pair a new node instead
              </button>
            </div>
          </form>
          )}
        </>
      ) : (
        <p className="muted small">
          Only workspace owners and admins can add, edit, or delete devices. You can still use
          devices shared with this workspace.
        </p>
      )}
    </section>
  )
}


/* ------------------------------------------------------------------------- */
/* Pair a new node (Devices → Add device)                                   */
/* ------------------------------------------------------------------------- */

/**
 * The pairing wizard: mint a one-time code, show the one-line install
 * command for the new machine, and poll until the node claims the code and
 * registers itself. Falls back to a pasted pairing string (from an install
 * that ran without a code) and to the manual form.
 */
function PairNodeWizard({
  onCreate,
  onChanged,
  onClose,
  onManual,
}: {
  onCreate: (input: CreateDeviceInput) => Promise<void>
  onChanged?: () => void
  onClose: () => void
  onManual: () => void
}) {
  type PairPhase = 'idle' | 'waiting' | 'connected' | 'expired'
  const [phase, setPhase] = useState<PairPhase>('idle')
  const [hubUrl, setHubUrl] = useState(() => window.location.origin)
  const [pairing, setPairing] = useState<{ pairingId: string; code: string; expiresAt: string } | null>(null)
  const [pairedName, setPairedName] = useState('')
  const [error, setError] = useState('')
  const [minting, setMinting] = useState(false)
  const [osTab, setOsTab] = useState<'unix' | 'windows'>('unix')
  const [sandboxChoice, setSandboxChoice] = useState<'workspace' | 'none'>('workspace')
  const [sandboxWorkspaceRoot, setSandboxWorkspaceRoot] = useState('')
  const [sandboxNetwork, setSandboxNetwork] = useState<'none' | 'full'>(() =>
    detectLikelyMac() ? 'none' : 'full',
  )
  const [copied, setCopied] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [pairString, setPairString] = useState('')
  const [pairStringError, setPairStringError] = useState('')
  const [pairStringBusy, setPairStringBusy] = useState(false)

  // Poll the minted code until the node claims it; refresh the device list
  // the moment it lands so the new device is right there.
  useEffect(() => {
    if (phase !== 'waiting' || !pairing) return
    let cancelled = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const status = await getPairingStatus(pairing.pairingId)
          if (cancelled) return
          if (status.status === 'claimed') {
            setPairedName(status.deviceName ?? 'New node')
            setPhase('connected')
            onChanged?.()
          } else if (status.status === 'expired') {
            setPhase('expired')
          }
        } catch {
          // A transient poll failure is fine; the next tick retries.
        }
      })()
    }, 2500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [phase, pairing, onChanged])

  // One-second tick for the expiry countdown while waiting.
  useEffect(() => {
    if (phase !== 'waiting') return
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [phase])

  async function handleMint() {
    if (minting) return
    if (sandboxChoice === 'workspace' && !sandboxWorkspaceRoot.trim()) {
      setError(
        'Enter an absolute workspace folder path for Workspace sandbox, or select No Sandbox (full machine / desktop CAD).',
      )
      return
    }
    setMinting(true)
    setError('')
    try {
      const minted = await mintPairingCode()
      setPairing(minted)
      setCopied(false)
      setPhase('waiting')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setMinting(false)
    }
  }

  function reset(next: PairPhase = 'idle') {
    setPairing(null)
    setError('')
    setCopied(false)
    setPhase(next)
  }

  /** Register a device from a pasted `overseeker-pair:` string. */
  async function handlePairString() {
    const raw = pairString.trim()
    if (!raw || pairStringBusy) return
    setPairStringBusy(true)
    setPairStringError('')
    try {
      if (!raw.startsWith('overseeker-pair:')) {
        throw new Error('That does not look like a pairing string (it starts with overseeker-pair:).')
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(atob(raw.slice('overseeker-pair:'.length)))
      } catch {
        throw new Error('The pairing string could not be decoded — copy the whole line from the installer output.')
      }
      const record = parsed as {
        name?: unknown
        baseUrl?: unknown
        token?: unknown
        sandbox?: unknown
      }
      const name = typeof record.name === 'string' ? record.name.trim() : ''
      const baseUrl = typeof record.baseUrl === 'string' ? record.baseUrl.trim() : ''
      const token = typeof record.token === 'string' ? record.token.trim() : ''
      if (!name || !BASE_URL_PATTERN.test(baseUrl) || !token) {
        throw new Error('The pairing string is missing a name, base URL or token.')
      }
      let parsedSandbox: DeviceSandboxPolicy | undefined
      if (record.sandbox && typeof record.sandbox === 'object') {
        const sb = record.sandbox as Record<string, unknown>
        const sbMode =
          sb.mode === 'workspace' || sb.mode === 'read-only' || sb.mode === 'none'
            ? sb.mode
            : undefined
        if (sbMode) {
          const sbBackend: DeviceSandboxBackend =
            sb.backend === 'container' || sb.backend === 'os-native' || sb.backend === 'auto'
              ? sb.backend
              : 'auto'
          const sbNetwork: DeviceSandboxNetwork =
            sb.network === 'full' || sb.network === 'none' ? sb.network : 'full'
          const sbRoot = typeof sb.workspaceRoot === 'string' ? sb.workspaceRoot.trim() : ''
          if (sbMode === 'none' || sbRoot) {
            parsedSandbox = buildSandboxPolicy(sbMode, sbBackend, sbNetwork, sbRoot)
          }
        }
      }
      await onCreate({
        name,
        kind: 'open-terminal',
        baseUrl,
        token,
        ...(parsedSandbox ? { sandbox: parsedSandbox } : {}),
      })
      setPairString('')
      onClose()
    } catch (err) {
      setPairStringError(errorMessage(err))
    } finally {
      setPairStringBusy(false)
    }
  }

  const hub = hubUrl.trim().replace(/\/+$/, '')
  const cleanSandboxRoot = sandboxWorkspaceRoot.trim().replace(/[\r\n]/g, '')
  const missingSandboxRoot = sandboxChoice === 'workspace' && !cleanSandboxRoot
  const unixSandboxArgs =
    sandboxChoice === 'workspace' && cleanSandboxRoot
      ? ` --sandbox workspace --sandbox-network ${sandboxNetwork} --sandbox-root '${cleanSandboxRoot.replace(/'/g, `'\\''`)}'`
      : sandboxChoice === 'none'
        ? ' --sandbox none'
        : ''
  const winSandboxArgs =
    sandboxChoice === 'workspace' && cleanSandboxRoot
      ? ` -Sandbox workspace -SandboxNetwork full -SandboxRoot '${cleanSandboxRoot.replace(/'/g, `''`)}'`
      : sandboxChoice === 'none'
        ? ' -Sandbox none'
        : ''
  const command =
    !pairing || missingSandboxRoot
      ? ''
      : osTab === 'unix'
        ? `curl -fsSL ${hub}/install.sh | bash -s -- --mode node --hub ${hub} --pair-code ${pairing.code}${unixSandboxArgs}`
        : `irm ${hub}/install.ps1 -OutFile "$env:TEMP\\overseeker-install.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\overseeker-install.ps1" -Mode node -Hub ${hub} -PairCode ${pairing.code}${winSandboxArgs}`
  const secondsLeft = pairing ? Math.max(0, Math.round((Date.parse(pairing.expiresAt) - nowTick) / 1000)) : 0
  const countdown = `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`

  const sandboxPicker = (
    <div className="device-sandbox-section">
      <div
        className="first-run-sandbox-options"
        role="radiogroup"
        aria-label="Node execution sandbox"
      >
        <button
          type="button"
          role="radio"
          aria-checked={sandboxChoice === 'workspace'}
          className={
            sandboxChoice === 'workspace'
              ? 'first-run-sandbox-choice active'
              : 'first-run-sandbox-choice'
          }
          onClick={() => {
            setSandboxChoice('workspace')
            setError('')
            setCopied(false)
          }}
        >
          <span className="first-run-sandbox-title">
            <strong>Workspace sandbox</strong>
            <Tag tone="ok">Recommended</Tag>
          </span>
          <span className="muted small first-run-sandbox-desc">
            Isolated to one workspace folder (Container or OS sandbox).
          </span>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={sandboxChoice === 'none'}
          className={
            sandboxChoice === 'none'
              ? 'first-run-sandbox-choice active'
              : 'first-run-sandbox-choice'
          }
          onClick={() => {
            setSandboxChoice('none')
            setError('')
            setCopied(false)
          }}
        >
          <span className="first-run-sandbox-title">
            <strong>No Sandbox (full machine / desktop CAD)</strong>
            <Tag tone="warn">Full host</Tag>
          </span>
          <span className="muted small first-run-sandbox-desc">
            Direct host access; required for local SolidWorks / Autodesk COM.
          </span>
        </button>
      </div>

      {sandboxChoice === 'workspace' ? (
        <FieldGrid minColWidth={180}>
          <Field
            label="Workspace folder"
            htmlFor="pair-sandbox-root"
            hint="Absolute folder on the node (e.g. /srv/workspace or C:\Projects\workspace)."
          >
            <Input
              id="pair-sandbox-root"
              placeholder="/path/to/workspace"
              value={sandboxWorkspaceRoot}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setSandboxWorkspaceRoot(event.target.value)
                setError('')
                setCopied(false)
              }}
            />
          </Field>
          <Field
            label="Sandbox network"
            htmlFor="pair-sandbox-network"
            hint="Loopback-only is macOS Seatbelt only; Full outbound works on Container, Linux bwrap, and Windows."
          >
            <Select
              id="pair-sandbox-network"
              value={osTab === 'windows' ? 'full' : sandboxNetwork}
              onChange={(event) => {
                setSandboxNetwork(event.target.value as 'none' | 'full')
                setCopied(false)
              }}
            >
              <option value="full">Full outbound (Container / Linux / Windows / macOS)</option>
              <option value="none" disabled={osTab === 'windows'}>
                None — loopback-only (macOS Seatbelt only)
              </option>
            </Select>
          </Field>
        </FieldGrid>
      ) : null}
    </div>
  )

  return (
    <div className="stack device-form pair-wizard">
      {phase === 'connected' ? (
        <>
          <p className="pair-success">
            Connected — {pairedName} is now in your device list.
          </p>
          <div className="device-inline-actions">
            <button type="button" className="primary" onClick={onClose}>
              Done
            </button>
            <button type="button" className="ghost" onClick={() => reset()}>
              Pair another node
            </button>
          </div>
        </>
      ) : phase === 'waiting' && pairing ? (
        <>
          <p className="muted small">
            Run this on the new computer — it installs Open Terminal and registers the machine
            here. The code works once and expires in {countdown}.
          </p>
          <Tabs
            value={osTab}
            onValueChange={(value) => {
              const nextOs = value as 'unix' | 'windows'
              setOsTab(nextOs)
              if (nextOs === 'windows' && sandboxNetwork === 'none') {
                setSandboxNetwork('full')
              }
              setCopied(false)
            }}
            className="pair-os-tabs"
          >
            <TabsList aria-label="Node operating system">
              <TabsTrigger value="unix">macOS / Linux</TabsTrigger>
              <TabsTrigger value="windows">Windows</TabsTrigger>
            </TabsList>
          </Tabs>
          {sandboxPicker}
          {missingSandboxRoot ? (
            <Banner tone="warn" role="alert">
              Enter an absolute workspace folder above (or switch to No Sandbox) to generate the
              sandboxed pairing command.
            </Banner>
          ) : (
            <code className="pair-command">{command}</code>
          )}
          <div className="device-inline-actions">
            <button
              type="button"
              className="ghost small"
              disabled={!command}
              onClick={() => {
                if (!command) return
                void navigator.clipboard?.writeText(command)
                setCopied(true)
              }}
            >
              {copied ? 'Copied' : 'Copy command'}
            </button>
            <span className="muted small">Waiting for the node to check in…</span>
          </div>
          <div className="pair-code-row">
            <span className="muted small">Pairing code</span>
            <code className="pair-code">{pairing.code}</code>
          </div>
          <div>
            <button type="button" className="ghost" onClick={() => reset()}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          {phase === 'expired' ? (
            <div className="error">That code expired unused — mint a fresh one.</div>
          ) : null}
          <div className="field">
            <label htmlFor="pair-hub-url">
              Hub URL{' '}
              <Hint text="The address the new computer uses to reach this hub — prefilled with the address in your browser. If the node reaches the hub at a different address (its tailnet name or IP, or its tunnel hostname), use that instead." />
            </label>
            <input
              id="pair-hub-url"
              value={hubUrl}
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setHubUrl(event.target.value)}
            />
          </div>
          {sandboxPicker}
          {error ? <Banner tone="danger">{error}</Banner> : null}
          <div className="device-inline-actions">
            <button
              type="button"
              className="primary"
              disabled={minting || !hub}
              onClick={() => void handleMint()}
            >
              {minting ? 'Creating…' : 'Create pairing code'}
            </button>
            <button type="button" className="ghost" onClick={onClose}>
              Cancel
            </button>
          </div>
        </>
      )}

      <div className="pair-string-box">
        <div className="field">
          <label htmlFor="pair-string-input">
            Have a pairing string?{' '}
            <Hint text="An install that ran without a pairing code prints a pairing string (overseeker-pair:…) in its summary. Paste it here and the device registers with the name, URL and token it carries." />
          </label>
          <input
            id="pair-string-input"
            value={pairString}
            placeholder="overseeker-pair:…"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setPairString(event.target.value)}
          />
        </div>
        {pairStringError ? <div className="error">{pairStringError}</div> : null}
        <button
          type="button"
          className="ghost small"
          disabled={!pairString.trim() || pairStringBusy}
          onClick={() => void handlePairString()}
        >
          {pairStringBusy ? 'Adding…' : 'Add from pairing string'}
        </button>
      </div>

      <button type="button" className="ghost small pair-mode-switch" onClick={onManual}>
        Add manually instead
      </button>
    </div>
  )
}
