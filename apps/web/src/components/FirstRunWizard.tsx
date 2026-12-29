import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  Device,
  DeviceSandboxPolicy,
  DiscoveredModelServer,
  HubOpenTerminalStatus,
  LocalProviderKind,
} from '@morehelm/shared'
import {
  connectHubOpenTerminal,
  createDevice,
  deliverLocalProviderToDevice,
  errorMessage,
  getDeviceHealth,
  getHubOpenTerminalStatus,
  getPairingStatus,
  isRunnableDevice,
  listDevices,
  mintPairingCode,
  saveSharedModel,
  scanDeviceLocalProviders,
  setDeviceLocalProvider,
  updateDevice,
} from '../api.js'
import { copyText } from '../clipboard.js'
import { plainConnectError } from '../connect-error.js'
import { missingPrograms } from '../device-state.js'
import { isMoreHelmDesktop } from '../desktop-bridge.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  EmptyState,
  Field,
  Icon,
  Input,
  SectionCard,
  Select,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  Tag,
} from '../ui/index.js'

const FOLDER_NEEDED =
  'Type the full path of the folder agents can use. To give them the whole computer, open Advanced.'

const FIRST_RUN_DISMISSED_PREFIX = 'morehelm:first-run-wizard-dismissed:'

export function firstRunWizardStorageKey(userId: string): string {
  return `${FIRST_RUN_DISMISSED_PREFIX}${userId}`
}

export function isFirstRunWizardDismissed(userId: string): boolean {
  try {
    return window.localStorage.getItem(firstRunWizardStorageKey(userId)) === '1'
  } catch {
    return false
  }
}

export function markFirstRunWizardDismissed(userId: string): void {
  try {
    window.localStorage.setItem(firstRunWizardStorageKey(userId), '1')
  } catch {
    /* localStorage unavailable in private/restricted mode */
  }
}

/* ----------------------------------------------------------- Tauri IPC ---- */

interface TauriToolStatus {
  installed: boolean
  path?: string | null
}

interface TauriSandboxCapabilities {
  docker?: string | null
  podman?: string | null
  seatbelt?: boolean
  bwrap?: string | null
}

interface TauriLocalAgentStatus {
  uv: TauriToolStatus
  openTerminal: TauriToolStatus
  opencode: TauriToolStatus
  running: boolean
  healthy: boolean
  baseUrl: string
  tailscaleUrl?: string | null
  hostname: string
  hasToken: boolean
  sandboxCapabilities?: TauriSandboxCapabilities
  /** The app can run the full installer itself (Windows and macOS). */
  installer?: boolean
}

interface TauriStartLocalAgentResult {
  ok: boolean
  baseUrl: string
  token?: string
  hostname: string
  tailscaleUrl?: string | null
  installed: boolean
  running: boolean
  error?: string
}

interface TauriDetectedLocalModelServer {
  kind: string
  provider: string
  label: string
  port: number
  baseUrl: string
  reachableUrl?: string | null
  modelCount: number
  models: string[]
}

interface TauriWindow {
  __TAURI_INTERNALS__?: {
    invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
  }
  __TAURI__?: {
    core?: {
      invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>
    }
  }
}

/** True when the SPA is running inside the MoreHelm Tauri desktop shell. */
export function isTauriDesktop(): boolean {
  return isMoreHelmDesktop()
}

function formatTauriBridgeError(err: unknown): { message: string; outdatedShell: boolean } {
  const raw = errorMessage(err)
  const lower = raw.toLowerCase()
  if (
    (lower.includes('command') && (lower.includes('not found') || lower.includes('not allowed by acl'))) ||
    lower.includes('unknown command')
  ) {
    return {
      outdatedShell: true,
      message:
        'This MoreHelm app is too old to do this by itself. Choose Check for Updates in the app, or run the command below.',
    }
  }
  return { outdatedShell: false, message: raw }
}

function invokeTauri<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const w = window as unknown as TauriWindow
  const fn = w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke
  if (!fn) {
    return Promise.reject(new Error('The MoreHelm app did not answer. Close it, open it again, and try once more.'))
  }
  return fn<T>(cmd, args)
}

/* -------------------------------------------------------- Wizard types ---- */

type BuiltinLocalKind = Exclude<LocalProviderKind, 'custom'>

interface WizardModelServer {
  key: string
  kind: BuiltinLocalKind
  provider: BuiltinLocalKind
  label: string
  port: number
  baseUrl: string
  shareUrl: string
  models: string[]
  modelCount: number
  sourceLabel: string
}

export interface FirstRunWizardCompletePayload {
  deviceId?: string
  modelId?: string
}

export interface FirstRunWizardProps {
  open: boolean
  onClose: () => void
  devices: Device[]
  orgName: string
  canManageOrg: boolean
  currentUserId: string
  onDeviceCreated: (device: Device) => void
  onDevicesChanged: () => Promise<void> | void
  onComplete: (payload: FirstRunWizardCompletePayload) => void
}

type WizardStep = 1 | 2 | 3

const BUILTIN_KINDS = new Set<string>(['unsloth', 'ollama', 'lmstudio', 'vllm'])

function isBuiltinKind(value: string): value is BuiltinLocalKind {
  return BUILTIN_KINDS.has(value)
}

function normalizeUrlKey(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase()
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

function mergeDiscoveredServers(
  hubServers: DiscoveredModelServer[],
  tauriServers: TauriDetectedLocalModelServer[],
): WizardModelServer[] {
  const byKey = new Map<string, WizardModelServer>()

  for (const item of hubServers) {
    const key = `${item.kind}:${normalizeUrlKey(item.baseUrl)}`
    const modelIds = item.models
      .map((m) => {
        const prefix = `${item.provider}/`
        return m.id.startsWith(prefix) ? m.id.slice(prefix.length) : m.id
      })
      .filter(Boolean)
    byKey.set(key, {
      key,
      kind: item.kind,
      provider: item.provider,
      label: item.label,
      port: item.port,
      baseUrl: item.baseUrl,
      shareUrl: item.baseUrl,
      models: modelIds,
      modelCount: modelIds.length,
      sourceLabel: item.hostLabel || (item.source === 'loopback' ? 'This hub' : 'Network'),
    })
  }

  for (const item of tauriServers) {
    if (!isBuiltinKind(item.kind)) continue
    const key = `${item.kind}:${normalizeUrlKey(item.baseUrl)}`
    const existing = byKey.get(key)
    const cleanModels = item.models.filter(Boolean)
    if (existing) {
      if (cleanModels.length > existing.models.length) {
        existing.models = cleanModels
        existing.modelCount = Math.max(item.modelCount, cleanModels.length)
      }
      if (item.reachableUrl && existing.shareUrl === existing.baseUrl) {
        existing.shareUrl = item.reachableUrl
      }
      continue
    }
    byKey.set(key, {
      key,
      kind: item.kind,
      provider: item.kind,
      label: item.label,
      port: item.port,
      baseUrl: item.baseUrl,
      shareUrl: item.reachableUrl || item.baseUrl,
      models: cleanModels,
      modelCount: Math.max(item.modelCount, cleanModels.length),
      sourceLabel: 'This computer',
    })
  }

  return Array.from(byKey.values())
}

export function FirstRunWizard({
  open,
  onClose,
  devices,
  orgName,
  canManageOrg,
  currentUserId,
  onDeviceCreated,
  onDevicesChanged,
  onComplete,
}: FirstRunWizardProps) {
  const inTauri = useMemo(() => isTauriDesktop(), [])
  const isWindowsDesktop = useMemo(
    () =>
      typeof navigator !== 'undefined' &&
      /win/i.test(navigator.platform || navigator.userAgent || ''),
    [],
  )
  const [step, setStep] = useState<WizardStep>(1)

  // Step 1 state: sandbox choice, Tauri auto-pair & browser 1-command pair
  const [sandboxChoice, setSandboxChoice] = useState<'workspace' | 'none'>('workspace')
  const [sandboxWorkspaceRoot, setSandboxWorkspaceRoot] = useState('')
  const [sandboxNetwork, setSandboxNetwork] = useState<'none' | 'full'>(() =>
    typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '')
      ? 'none'
      : 'full',
  )
  const sandboxNetworkTouchedRef = useRef(false)
  const [agentStatus, setAgentStatus] = useState<TauriLocalAgentStatus | null>(null)
  const [agentStatusLoading, setAgentStatusLoading] = useState(false)
  const [autoPairBusy, setAutoPairBusy] = useState(false)
  const [autoPairError, setAutoPairError] = useState('')
  const [autoPairNeedsInstall, setAutoPairNeedsInstall] = useState(false)
  const [showManualPairInTauri, setShowManualPairInTauri] = useState(false)

  const [hubTerminal, setHubTerminal] = useState<HubOpenTerminalStatus | null>(null)
  const [hubConnectBusy, setHubConnectBusy] = useState(false)

  const [pairHubUrl, setPairHubUrl] = useState(() =>
    typeof window !== 'undefined' ? window.location.origin : '',
  )
  const [pairing, setPairing] = useState<{
    pairingId: string
    code: string
    expiresAt: string
  } | null>(null)
  const [pairBusy, setPairBusy] = useState(false)
  const [pairError, setPairError] = useState('')
  const [pairExpired, setPairExpired] = useState(false)
  const [pairOsTab, setPairOsTab] = useState<'unix' | 'windows'>('unix')
  const [pairCopied, setPairCopied] = useState(false)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const [pairedDevice, setPairedDevice] = useState<Device | null>(null)
  // Set when a connected computer cannot run agents yet.
  const [agentMissing, setAgentMissing] = useState('')
  // True while the app's installer window is doing the setup.
  const [installing, setInstalling] = useState(false)

  // Step 2 state: Model discovery & sharing
  const [scanningModels, setScanningModels] = useState(false)
  const [scanError, setScanError] = useState('')
  const [discoveredServers, setDiscoveredServers] = useState<WizardModelServer[]>([])
  const [modelActionBusy, setModelActionBusy] = useState<string | null>(null)
  const [modelNotice, setModelNotice] = useState('')
  const [addedServerKeys, setAddedServerKeys] = useState<Record<string, boolean>>({})
  const [sharedServerKeys, setSharedServerKeys] = useState<Record<string, boolean>>({})
  const [configuredModels, setConfiguredModels] = useState<Array<{ id: string; label: string }>>([])
  const [selectedModelId, setSelectedModelId] = useState('')

  const scannedStepDeviceRef = useRef<string | null>(null)

  const runnableDevices = useMemo(
    () => devices.filter((device) => isRunnableDevice(device, currentUserId)),
    [devices, currentUserId],
  )
  const activeDevice = pairedDevice ?? runnableDevices[0] ?? null

  // A computer that paired but cannot run agents is not set up.
  const agentIsMissing = useCallback(async (device: Device) => {
    const health = await getDeviceHealth(device.id).catch(() => null)
    const missing = !!health && !health.agentAvailable && /not installed/i.test(health.error ?? '')
    setAgentMissing(missing ? device.name : '')
    if (missing) {
      setInstalling(false)
      setShowManualPairInTauri(true)
    }
    return missing
  }, [])

  useEffect(() => {
    if (open && step === 1 && activeDevice) void agentIsMissing(activeDevice)
    // Once per computer: its object changes on every refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step, activeDevice?.id, agentIsMissing])

  // Reset transient state each time the wizard opens cleanly.
  useEffect(() => {
    if (!open) return
    setStep(1)
    setAutoPairError('')
    setAutoPairNeedsInstall(false)
    setShowManualPairInTauri(false)
    setAgentMissing('')
    setInstalling(false)
    setPairError('')
    setPairExpired(false)
    setPairCopied(false)
    setScanError('')
    setModelNotice('')
    scannedStepDeviceRef.current = null
    if (runnableDevices.length > 0 && !pairedDevice) {
      setPairedDevice(runnableDevices[0] ?? null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Load Tauri local agent status & hub Open Terminal status when open on Step 1.
  useEffect(() => {
    if (!open || step !== 1) return
    let cancelled = false

    if (inTauri) {
      setAgentStatusLoading(true)
      void invokeTauri<TauriLocalAgentStatus>('check_local_agent_status')
        .then((status) => {
          if (cancelled) return
          setAgentStatus(status)
          if (!sandboxNetworkTouchedRef.current && status.sandboxCapabilities) {
            // macOS Seatbelt supports loopback-only `network: 'none'`; Container & Linux bwrap require `'full'`.
            setSandboxNetwork(status.sandboxCapabilities.seatbelt ? 'none' : 'full')
          }
        })
        .catch((err: unknown) => {
          if (cancelled) return
          setAgentStatus(null)
          const formatted = formatTauriBridgeError(err)
          setAutoPairError(formatted.message)
          if (formatted.outdatedShell) {
            setAutoPairNeedsInstall(true)
            setShowManualPairInTauri(true)
          }
        })
        .finally(() => {
          if (!cancelled) setAgentStatusLoading(false)
        })
    }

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
  }, [open, step, inTauri])

  // Poll minted pairing code while waiting on Step 1.
  useEffect(() => {
    if (!open || step !== 1 || !pairing) return
    let cancelled = false
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const status = await getPairingStatus(pairing.pairingId)
          if (cancelled) return
          if (status.status === 'claimed') {
            const latest = await listDevices().catch(() => [] as Device[])
            if (cancelled) return
            const claimed =
              (status.deviceId ? latest.find((d) => d.id === status.deviceId) : undefined) ??
              latest.find((d) => isRunnableDevice(d, currentUserId)) ??
              null
            window.clearInterval(timer)
            const missing = claimed ? await agentIsMissing(claimed) : false
            if (claimed) setPairedDevice(claimed)
            setInstalling(false)
            setPairing(null)
            if (!missing) setStep(2)
            // Last: it re-renders the app, which restarts this effect and cancels this run.
            await onDevicesChanged()
          } else if (status.status === 'expired') {
            setInstalling(false)
            setPairing(null)
            setPairExpired(true)
          }
        } catch {
          /* retry on next poll interval */
        }
      })()
    }, 2500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [open, step, pairing, onDevicesChanged, currentUserId, agentIsMissing])

  // Countdown tick while waiting for a browser pairing command to complete.
  useEffect(() => {
    if (!open || !pairing) return
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, pairing])

  const runModelDiscovery = useCallback(async () => {
    setScanningModels(true)
    setScanError('')
    try {
      const targetDevice = pairedDevice ?? runnableDevices[0] ?? null
      const [hubResult, tauriResult] = await Promise.all([
        targetDevice
          ? scanDeviceLocalProviders(targetDevice.id).catch((err: unknown) => {
              if (!inTauri) {
                setScanError(errorMessage(err))
              }
              return null
            })
          : Promise.resolve(null),
        inTauri
          ? invokeTauri<TauriDetectedLocalModelServer[]>('detect_local_model_servers').catch(
              () => [] as TauriDetectedLocalModelServer[],
            )
          : Promise.resolve([] as TauriDetectedLocalModelServer[]),
      ])
      const merged = mergeDiscoveredServers(hubResult?.servers ?? [], tauriResult)
      setDiscoveredServers(merged)
    } catch (err: unknown) {
      setScanError(errorMessage(err))
    } finally {
      setScanningModels(false)
    }
  }, [pairedDevice, runnableDevices, inTauri])

  // Automatically trigger model discovery once when entering Step 2.
  useEffect(() => {
    if (!open || step !== 2) return
    const key = activeDevice?.id ?? 'no-device'
    if (scannedStepDeviceRef.current === key) return
    scannedStepDeviceRef.current = key
    void runModelDiscovery()
  }, [open, step, activeDevice?.id, runModelDiscovery])

  function handleDismiss() {
    markFirstRunWizardDismissed(currentUserId)
    onClose()
  }

  // Windows and macOS: the app runs the real installer, which pairs this computer itself.
  async function handleInstallTauri() {
    if (autoPairBusy) return
    setAutoPairBusy(true)
    setAutoPairError('')
    setPairExpired(false)
    try {
      const minted = await mintPairingCode()
      // The app asks for the folder itself: a page may not hand it a path.
      const started = await invokeTauri<boolean>('install_local_agent', {
        pairCode: minted.code,
        sandboxMode: sandboxChoice,
        sandboxNetwork:
          sandboxChoice === 'workspace' ? (isWindowsDesktop ? 'full' : sandboxNetwork) : 'none',
      })
      if (started) {
        setPairing(minted)
        setInstalling(true)
      }
    } catch (err: unknown) {
      setAutoPairError(formatTauriBridgeError(err).message)
      setShowManualPairInTauri(true)
    } finally {
      setAutoPairBusy(false)
    }
  }

  async function handleAutoConnectTauri() {
    if (autoPairBusy) return
    const trimmedRoot = sandboxWorkspaceRoot.trim()
    if (sandboxChoice === 'workspace' && !trimmedRoot) {
      setAutoPairError(FOLDER_NEEDED)
      return
    }
    const sandboxPolicy: DeviceSandboxPolicy =
      sandboxChoice === 'workspace'
        ? {
            mode: 'workspace',
            backend: 'auto',
            network: sandboxNetwork,
            workspaceRoot: trimmedRoot,
          }
        : {
            mode: 'none',
            backend: 'auto',
            network: 'none',
          }

    setAutoPairBusy(true)
    setAutoPairError('')
    setAutoPairNeedsInstall(false)
    try {
      // The app only starts what is already installed, so check before claiming anything.
      const status = await invokeTauri<TauriLocalAgentStatus>('check_local_agent_status')
      setAgentStatus(status)
      // A folder sandbox is a container on Windows, and elsewhere when one is
      // available and the network is allowed (the app's `auto` backend).
      const caps = status.sandboxCapabilities
      const inContainer =
        sandboxChoice === 'workspace' &&
        (/win/i.test(navigator.platform) ||
          (sandboxNetwork === 'full' && !!(caps?.docker || caps?.podman)))
      const missing = missingPrograms(status, !inContainer)
      if (missing.length > 0) {
        setAutoPairNeedsInstall(true)
        setShowManualPairInTauri(true)
        setAutoPairError(
          `Not installed on this computer yet: ${missing.join(' and ')}. The setup command below installs everything.`,
        )
        return
      }
      const result = await invokeTauri<TauriStartLocalAgentResult>('start_local_agent', {
        sandbox: sandboxPolicy,
      })
      if (!result.installed) {
        setAutoPairNeedsInstall(true)
        setShowManualPairInTauri(true)
        setAutoPairError(result.error || 'Open Terminal is not installed on this computer yet.')
        return
      }
      if (!result.ok || !result.token) {
        setAutoPairError(result.error || 'This computer did not connect. Try again.')
        return
      }

      const normalizedTarget = normalizeUrlKey(result.baseUrl)
      const existing = devices.find(
        (d) =>
          d.kind === 'open-terminal' &&
          !d.disconnectedAt &&
          isRunnableDevice(d, currentUserId) &&
          d.config?.baseUrl &&
          normalizeUrlKey(d.config.baseUrl) === normalizedTarget,
      )
      if (existing) {
        const updated = await updateDevice(existing.id, { sandbox: sandboxPolicy })
        await onDevicesChanged()
        setPairedDevice(updated)
        if (!(await agentIsMissing(updated))) setStep(2)
        return
      }

      const created = await createDevice({
        name: result.hostname || 'This computer',
        kind: 'open-terminal',
        baseUrl: result.baseUrl,
        token: result.token,
        sandbox: sandboxPolicy,
      })
      onDeviceCreated(created)
      setPairedDevice(created)
      if (!(await agentIsMissing(created))) setStep(2)
    } catch (err: unknown) {
      const formatted = formatTauriBridgeError(err)
      setAutoPairError(formatted.message)
      if (formatted.outdatedShell) {
        setAutoPairNeedsInstall(true)
        setShowManualPairInTauri(true)
      }
    } finally {
      setAutoPairBusy(false)
    }
  }

  async function handleConnectHubTerminal() {
    if (hubConnectBusy) return
    setHubConnectBusy(true)
    setPairError('')
    try {
      const created = await connectHubOpenTerminal()
      onDeviceCreated(created)
      setPairedDevice(created)
      if (!(await agentIsMissing(created))) setStep(2)
    } catch (err: unknown) {
      setPairError(errorMessage(err))
    } finally {
      setHubConnectBusy(false)
    }
  }

  async function handleMintPairingCode() {
    if (pairBusy) return
    if (sandboxChoice === 'workspace' && !sandboxWorkspaceRoot.trim()) {
      setPairError(FOLDER_NEEDED)
      return
    }
    setPairBusy(true)
    setPairError('')
    setPairExpired(false)
    try {
      const minted = await mintPairingCode()
      setPairing(minted)
      setPairCopied(false)
    } catch (err: unknown) {
      setPairError(errorMessage(err))
    } finally {
      setPairBusy(false)
    }
  }

  async function handleAddModelToDevice(server: WizardModelServer) {
    if (!activeDevice || modelActionBusy !== null) return
    const busyKey = `device:${server.key}`
    setModelActionBusy(busyKey)
    setScanError('')
    setModelNotice('')
    try {
      const explicitModels =
        server.kind === 'unsloth' && server.models.length > 0 ? server.models : undefined
      await setDeviceLocalProvider(
        activeDevice.id,
        server.provider,
        server.kind,
        server.baseUrl,
        explicitModels,
      )
      if (activeDevice.kind === 'open-terminal') {
        await deliverLocalProviderToDevice(activeDevice.id, server.provider).catch(() => {
          /* delivery can be retried in Settings if the device is temporarily unreachable */
        })
      }
      setAddedServerKeys((prev) => ({ ...prev, [server.key]: true }))
      const addedOptions = server.models.map((m) => ({
        id: `${server.provider}/${m}`,
        label: `${server.label}: ${m}`,
      }))
      if (addedOptions.length > 0) {
        setConfiguredModels((prev) => {
          const seen = new Set(prev.map((item) => item.id))
          const next = [...prev]
          for (const opt of addedOptions) {
            if (!seen.has(opt.id)) {
              seen.add(opt.id)
              next.push(opt)
            }
          }
          return next
        })
        setSelectedModelId((current) => current || addedOptions[0]!.id)
      }
      setModelNotice(`Added ${server.label} to ${activeDevice.name}.`)
    } catch (err: unknown) {
      setScanError(errorMessage(err))
    } finally {
      setModelActionBusy(null)
    }
  }

  async function handleShareModelWorkspace(server: WizardModelServer) {
    if (!canManageOrg || modelActionBusy !== null) return
    const busyKey = `share:${server.key}`
    setModelActionBusy(busyKey)
    setScanError('')
    setModelNotice('')
    try {
      const hostHint = slugify(activeDevice?.name || agentStatus?.hostname || 'hub')
      const slug = slugify(`${server.kind}-${hostHint}`) || server.kind
      const displayName = activeDevice?.name
        ? `${activeDevice.name} ${server.label}`
        : server.label
      await saveSharedModel(slug, {
        name: displayName,
        kind: server.kind,
        baseUrl: server.shareUrl,
        models: server.models,
        visibility: 'all',
        allowedGroupIds: [],
        enabled: true,
      })
      setSharedServerKeys((prev) => ({ ...prev, [server.key]: true }))
      const sharedOptions = server.models.map((m) => ({
        id: `shared-${slug}/${m}`,
        label: `${displayName} (shared): ${m}`,
      }))
      if (sharedOptions.length > 0) {
        setConfiguredModels((prev) => {
          const seen = new Set(prev.map((item) => item.id))
          const next = [...prev]
          for (const opt of sharedOptions) {
            if (!seen.has(opt.id)) {
              seen.add(opt.id)
              next.push(opt)
            }
          }
          return next
        })
        setSelectedModelId((current) => current || sharedOptions[0]!.id)
      }
      setModelNotice(`Everyone in ${orgName} can now use ${server.label}.`)
    } catch (err: unknown) {
      setScanError(errorMessage(err))
    } finally {
      setModelActionBusy(null)
    }
  }

  function handleFinish() {
    markFirstRunWizardDismissed(currentUserId)
    onComplete({
      ...(activeDevice ? { deviceId: activeDevice.id } : {}),
      ...(selectedModelId ? { modelId: selectedModelId } : {}),
    })
  }

  const cleanHub = pairHubUrl.trim().replace(/\/+$/, '')
  const cleanSandboxRoot = sandboxWorkspaceRoot.trim().replace(/[\r\n]/g, '')
  const missingSandboxRootForPair = sandboxChoice === 'workspace' && !cleanSandboxRoot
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
  const pairCommand =
    !pairing || missingSandboxRootForPair
      ? ''
      : pairOsTab === 'unix'
        ? `curl -fsSL ${cleanHub}/install.sh | bash -s -- --mode node --hub ${cleanHub} --pair-code ${pairing.code}${unixSandboxArgs}`
        : `irm ${cleanHub}/install.ps1 -OutFile "$env:TEMP\\morehelm-install.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\morehelm-install.ps1" -Mode node -Hub ${cleanHub} -PairCode ${pairing.code} -AcceptAll${winSandboxArgs}`
  const secondsLeft = pairing
    ? Math.max(0, Math.round((Date.parse(pairing.expiresAt) - nowTick) / 1000))
    : 0
  const countdown = `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`

  const wholeComputer = sandboxChoice === 'none'
  // The Windows command always allows the internet. In the desktop app the choice is also for this computer.
  const shownNetwork = !inTauri && pairOsTab === 'windows' ? 'full' : sandboxNetwork
  const autoPairMessage = plainConnectError(autoPairError)

  function handleAccessChanged() {
    setAutoPairError('')
    setPairError('')
    setPairCopied(false)
  }

  async function handleCopyPairCommand() {
    setPairError('')
    try {
      await copyText(pairCommand)
      setPairCopied(true)
    } catch {
      setPairError('Your browser blocked the copy. Select the command and copy it yourself.')
    }
  }

  const showPairingFlow = !inTauri || showManualPairInTauri || autoPairNeedsInstall
  // The app's installer asks for the folder in its own window.
  const useInstaller = !!agentStatus?.installer
  const appPicksFolder = useInstaller && !showPairingFlow
  const hasContainer = !!(
    agentStatus?.sandboxCapabilities?.docker || agentStatus?.sandboxCapabilities?.podman
  )

  const footer =
    step === 1 ? (
      <ButtonGroup align="between" className="first-run-footer-group">
        <Button variant="ghost" onClick={handleDismiss}>
          Skip for now
        </Button>
        {activeDevice && !agentMissing ? (
          <Button variant="secondary" onClick={() => setStep(2)}>
            Next: Find models
          </Button>
        ) : null}
      </ButtonGroup>
    ) : step === 2 ? (
      <ButtonGroup align="between" className="first-run-footer-group">
        <Button variant="ghost" onClick={() => setStep(1)}>
          Back
        </Button>
        <ButtonGroup>
          <Button
            variant="secondary"
            disabled={scanningModels}
            onClick={() => void runModelDiscovery()}
          >
            {scanningModels ? 'Looking…' : 'Look again'}
          </Button>
          <Button variant="primary" onClick={() => setStep(3)}>
            Continue
          </Button>
        </ButtonGroup>
      </ButtonGroup>
    ) : (
      <ButtonGroup align="between" className="first-run-footer-group">
        <Button variant="ghost" onClick={() => setStep(2)}>
          Back
        </Button>
        <Button variant="primary" onClick={handleFinish}>
          Start chatting
        </Button>
      </ButtonGroup>
    )

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleDismiss()
      }}
      title="Set up this computer"
      description="Three short steps, then you can chat with an agent."
      ariaLabel="First-run setup wizard"
      size="md"
      footer={footer}
    >
      <div className="first-run-wizard">
        <ol className="first-run-steps" aria-label="Setup steps">
          <li
            className={
              step === 1
                ? 'first-run-step active'
                : step > 1
                  ? 'first-run-step completed'
                  : 'first-run-step'
            }
          >
            <span className="first-run-step-num" aria-hidden="true">
              {step > 1 ? '✓' : '1'}
            </span>
            <span>Connect this computer</span>
          </li>
          <li
            className={
              step === 2
                ? 'first-run-step active'
                : step > 2
                  ? 'first-run-step completed'
                  : 'first-run-step'
            }
          >
            <span className="first-run-step-num" aria-hidden="true">
              {step > 2 ? '✓' : '2'}
            </span>
            <span>Find models</span>
          </li>
          <li className={step === 3 ? 'first-run-step active' : 'first-run-step'}>
            <span className="first-run-step-num" aria-hidden="true">
              3
            </span>
            <span>Start chatting</span>
          </li>
        </ol>

        {step === 1 ? (
          <div className="first-run-section">
            {agentMissing ? (
              <Banner tone="warn" role="alert">
                <strong>{agentMissing}</strong> is online, but the agent is not installed. Set it up
                again below, then remove the old entry in Devices.
              </Banner>
            ) : activeDevice ? (
              <Banner tone="ok">
                <strong>{activeDevice.name}</strong> is set up. Go to the next step, or connect
                another computer below.
              </Banner>
            ) : null}

            {!inTauri && hubTerminal?.configured && !hubTerminal.connected ? (
              <Banner
                tone="accent"
                action={
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={hubConnectBusy}
                    onClick={() => void handleConnectHubTerminal()}
                  >
                    {hubConnectBusy ? 'Connecting…' : 'Connect'}
                  </Button>
                }
              >
                <strong>{hubTerminal.name}</strong>, the computer MoreHelm runs on, is ready to
                connect. The folder below does not apply to it. Agents get the access chosen when
                MoreHelm was installed.
              </Banner>
            ) : null}

            <div className="first-run-card">
              <p className="muted small settings-zero-margin">
                {useInstaller
                  ? 'Installs Open Terminal and OpenCode in one step.'
                  : inTauri
                    ? 'Pick a folder and connect this computer.'
                    : 'Choose a workspace folder, then run one setup command.'}
              </p>

              {wholeComputer ? (
                <div className="first-run-tags">
                  <Tag tone="warn">
                    <Icon name="shield" size={12} />
                    <span>Whole computer</span>
                  </Tag>
                </div>
              ) : appPicksFolder ? (
                <div className="first-run-tags">
                  <Tag tone="accent">
                    <Icon name="folder" size={12} />
                    <span>Folder chosen next</span>
                  </Tag>
                  <Tag tone={shownNetwork === 'none' ? 'ok' : 'neutral'}>
                    <Icon name={shownNetwork === 'none' ? 'shield' : 'globe'} size={12} />
                    <span>{shownNetwork === 'none' ? 'Offline by default' : 'Internet allowed'}</span>
                  </Tag>
                </div>
              ) : (
                <>
                  <Field
                    label="Workspace folder"
                    htmlFor="first-run-sandbox-root"
                    hint="Agents can only modify files inside this folder."
                  >
                    <Input
                      id="first-run-sandbox-root"
                      placeholder="/srv/projects or C:\\Projects"
                      value={sandboxWorkspaceRoot}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        setSandboxWorkspaceRoot(event.target.value)
                        handleAccessChanged()
                      }}
                    />
                  </Field>
                  <div className="first-run-tags">
                    <Tag tone="accent">
                      <Icon name="folder" size={12} />
                      <span>Sandboxed to folder</span>
                    </Tag>
                    <Tag tone={shownNetwork === 'none' ? 'ok' : 'neutral'}>
                      <Icon name={shownNetwork === 'none' ? 'shield' : 'globe'} size={12} />
                      <span>
                        {shownNetwork === 'none' ? 'Offline by default' : 'Internet allowed'}
                      </span>
                    </Tag>
                  </div>
                </>
              )}

              <details className="first-run-advanced">
                <summary>Advanced</summary>
                <div className="first-run-section">
                  <Switch
                    label="Let agents use the whole computer"
                    description="Agents can read and change anything your account can. Required by desktop CAD apps such as SolidWorks and Autodesk."
                    checked={wholeComputer}
                    onCheckedChange={(checked) => {
                      setSandboxChoice(checked ? 'none' : 'workspace')
                      handleAccessChanged()
                    }}
                  />
                  {wholeComputer ? null : (
                    <Field
                      label="Can agents use the internet?"
                      htmlFor="first-run-sandbox-network"
                      hint="Allow internet access for online models, Linux, and Windows. Blocking internet (Mac only) also blocks other devices on your network."
                    >
                      <Select
                        id="first-run-sandbox-network"
                        value={shownNetwork}
                        onChange={(event) => {
                          sandboxNetworkTouchedRef.current = true
                          setSandboxNetwork(event.target.value as 'none' | 'full')
                          handleAccessChanged()
                        }}
                      >
                        <option value="full">Yes</option>
                        <option value="none" disabled={!inTauri && pairOsTab === 'windows'}>
                          No (Mac only)
                        </option>
                      </Select>
                    </Field>
                  )}
                  {useInstaller && isWindowsDesktop && !wholeComputer && !hasContainer ? (
                    <p className="muted small settings-zero-margin">
                      On Windows, folder sandboxing needs Docker Desktop or Podman. Without one,
                      enable whole-computer access above.
                    </p>
                  ) : null}
                  {(useInstaller && isWindowsDesktop) || (pairing && pairOsTab === 'windows') ? (
                    <p className="muted small settings-zero-margin">
                      Windows setup configures Open Terminal, OpenCode, and Firewall rules with one
                      upfront administrator prompt.
                    </p>
                  ) : useInstaller ? (
                    <p className="muted small settings-zero-margin">
                      Installs under your user account with no administrator password required.
                    </p>
                  ) : null}
                  {showPairingFlow && !pairing ? (
                    <Field
                      label="MoreHelm address"
                      htmlFor="first-run-hub-url"
                      hint="The computer you connect uses this address to reach MoreHelm."
                    >
                      <Input
                        id="first-run-hub-url"
                        value={pairHubUrl}
                        inputMode="url"
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => setPairHubUrl(event.target.value)}
                      />
                    </Field>
                  ) : null}
                  {agentStatusLoading ? (
                    <p className="muted small settings-zero-margin">Checking this computer…</p>
                  ) : agentStatus ? (
                    <div className="first-run-tags">
                      <Tag tone={agentStatus.openTerminal.installed ? 'ok' : 'warn'}>
                        Open Terminal: {agentStatus.openTerminal.installed ? 'installed' : 'missing'}
                      </Tag>
                      <Tag tone={agentStatus.healthy ? 'ok' : 'neutral'}>
                        {agentStatus.healthy ? 'running' : 'stopped'}
                      </Tag>
                      <Tag tone={agentStatus.opencode.installed ? 'ok' : 'neutral'}>
                        OpenCode: {agentStatus.opencode.installed ? 'ready' : 'not found'}
                      </Tag>
                      <Tag tone={agentStatus.uv.installed ? 'ok' : 'neutral'}>
                        uv: {agentStatus.uv.installed ? 'ready' : 'not found'}
                      </Tag>
                      {agentStatus.sandboxCapabilities ? (
                        <Tag
                          tone={
                            agentStatus.sandboxCapabilities.docker ||
                            agentStatus.sandboxCapabilities.podman ||
                            agentStatus.sandboxCapabilities.seatbelt ||
                            agentStatus.sandboxCapabilities.bwrap
                              ? 'ok'
                              : 'warn'
                          }
                        >
                          Sandbox:{' '}
                          {agentStatus.sandboxCapabilities.docker
                            ? 'Docker'
                            : agentStatus.sandboxCapabilities.podman
                              ? 'Podman'
                              : agentStatus.sandboxCapabilities.seatbelt
                                ? 'macOS Seatbelt'
                                : agentStatus.sandboxCapabilities.bwrap
                                  ? 'Linux bwrap'
                                  : 'none detected'}
                        </Tag>
                      ) : null}
                    </div>
                  ) : null}
                  {autoPairMessage !== autoPairError ? (
                    <p className="muted small settings-zero-margin settings-break-all">
                      What went wrong: {autoPairError}
                    </p>
                  ) : null}
                </div>
              </details>

              {inTauri ? (
                <>
                  {autoPairError ? (
                    <Banner tone={autoPairNeedsInstall ? 'warn' : 'danger'} role="alert">
                      {autoPairMessage}
                    </Banner>
                  ) : null}
                  {installing && pairing ? (
                    <Banner tone="accent" role="status">
                      {isWindowsDesktop
                        ? 'Setup is running in the PowerShell window. Accept the single upfront administrator prompt if Windows asks. The next step opens by itself.'
                        : 'Setup is running on this computer (installing Open Terminal and OpenCode). The next step opens by itself.'}
                    </Banner>
                  ) : null}
                  {pairExpired && !showPairingFlow ? (
                    <Banner tone="warn" role="alert">
                      {isWindowsDesktop
                        ? 'Setup did not finish in time. Check the PowerShell window, then try again. What is already installed is kept.'
                        : 'Setup did not finish in time. Try again, or check ~/Library/Caches/dev.morehelm.desktop/setup/install.log — what is already installed is kept.'}
                    </Banner>
                  ) : null}
                  <ButtonGroup>
                    <Button
                      variant="primary"
                      disabled={autoPairBusy || agentStatusLoading}
                      onClick={() =>
                        void (useInstaller ? handleInstallTauri() : handleAutoConnectTauri())
                      }
                    >
                      {autoPairBusy
                        ? useInstaller
                          ? 'Starting setup…'
                          : 'Connecting…'
                        : useInstaller
                          ? 'Set up this computer'
                          : 'Connect this computer'}
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={autoPairBusy}
                      onClick={() => setShowManualPairInTauri((shown) => !shown)}
                    >
                      {showManualPairInTauri ? 'Hide the command' : 'Connect a different computer'}
                    </Button>
                  </ButtonGroup>
                </>
              ) : null}

              {showPairingFlow ? (
                <>
                  {inTauri ? (
                    <p className="muted small settings-zero-margin">
                      Get a command and run it on the computer you want to connect.
                    </p>
                  ) : null}
                  {pairExpired ? (
                    <Banner tone="warn">That command ran out of time. Get a new one.</Banner>
                  ) : null}
                  {pairError ? (
                    <Banner tone="danger" role="alert">
                      {pairError}
                    </Banner>
                  ) : null}

                  {pairing ? (
                    <div className="settings-stack-sm">
                      <Tabs
                        value={pairOsTab}
                        onValueChange={(value) => {
                          setPairOsTab(value as 'unix' | 'windows')
                          setPairCopied(false)
                        }}
                      >
                        <TabsList aria-label="Operating system">
                          <TabsTrigger value="unix">Mac or Linux</TabsTrigger>
                          <TabsTrigger value="windows">Windows</TabsTrigger>
                        </TabsList>
                      </Tabs>
                      {missingSandboxRootForPair ? (
                        <Banner tone="warn" role="alert">
                          {FOLDER_NEEDED}
                        </Banner>
                      ) : (
                        <>
                          <p className="muted small settings-zero-margin">
                            Open the {pairOsTab === 'unix' ? 'Terminal' : 'PowerShell'} app on the
                            computer you want to connect. Paste this command and press Enter.
                            {pairOsTab === 'windows'
                              ? ' Windows will ask once up front for administrator permission if needed.'
                              : ''}{' '}
                            The next step opens by itself.
                            {pairOsTab === 'windows' && !wholeComputer && sandboxNetwork === 'none'
                              ? ' On Windows, agents can always use the internet.'
                              : ''}
                          </p>
                          <code className="settings-code-block">{pairCommand}</code>
                        </>
                      )}
                      <ButtonGroup>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={!pairCommand}
                          onClick={() => void handleCopyPairCommand()}
                        >
                          {pairCopied ? 'Copied' : 'Copy command'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setPairing(null)
                            setPairCopied(false)
                          }}
                        >
                          Cancel
                        </Button>
                      </ButtonGroup>
                      <div className="first-run-tags">
                        <Tag tone="accent">Waiting for the computer…</Tag>
                        <Tag tone="neutral">Time left {countdown}</Tag>
                        <Tag tone="neutral">Code: {pairing.code}</Tag>
                      </div>
                    </div>
                  ) : (
                    <ButtonGroup>
                      <Button
                        variant="primary"
                        disabled={pairBusy || !cleanHub}
                        onClick={() => void handleMintPairingCode()}
                      >
                        {pairBusy ? 'Getting it…' : 'Get the command'}
                      </Button>
                    </ButtonGroup>
                  )}
                </>
              ) : null}
            </div>
          </div>
        ) : step === 2 ? (
          <div className="first-run-section">
            <SectionCard
              layer="02"
              title="Models on your computers"
              description="MoreHelm looks for models in Ollama, LM Studio, Unsloth Studio and vLLM. Add the ones you want to use."
            >
              {scanError ? (
                <Banner tone="danger" role="alert">
                  {scanError}
                </Banner>
              ) : null}
              {modelNotice ? (
                <Banner tone="ok" role="status">
                  {modelNotice}
                </Banner>
              ) : null}

              {scanningModels ? (
                <p className="muted small settings-zero-margin">
                  Looking for models…
                </p>
              ) : discoveredServers.length === 0 ? (
                <EmptyState
                  title="No models found"
                  description="Open Ollama, LM Studio, Unsloth Studio or vLLM, then choose Look again. Or continue, and use the online models set up in Settings."
                />
              ) : (
                <div className="settings-stack-sm">
                  {discoveredServers.map((server) => {
                    const added = Boolean(addedServerKeys[server.key])
                    const shared = Boolean(sharedServerKeys[server.key])
                    const previewModels = server.models.slice(0, 4)
                    const extraCount = Math.max(0, server.models.length - previewModels.length)
                    return (
                      <div key={server.key} className="first-run-server-row">
                        <div className="settings-item-main">
                          <div className="settings-item-title-row">
                            <strong>{server.label}</strong>
                            <Tag tone={server.modelCount > 0 ? 'ok' : 'neutral'}>
                              {server.modelCount} model{server.modelCount === 1 ? '' : 's'}
                            </Tag>
                            <Tag tone="neutral">{server.sourceLabel}</Tag>
                            {added ? <Tag tone="ok">Added</Tag> : null}
                            {shared ? <Tag tone="accent">Shared</Tag> : null}
                          </div>
                          <div className="muted small settings-break-all">
                            <code>{server.baseUrl}</code>
                            {previewModels.length > 0
                              ? ` · ${previewModels.join(', ')}${extraCount > 0 ? ` (+${extraCount} more)` : ''}`
                              : ' · No models loaded yet'}
                          </div>
                        </div>
                        <ButtonGroup>
                          {activeDevice ? (
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={added || modelActionBusy !== null}
                              onClick={() => void handleAddModelToDevice(server)}
                            >
                              {modelActionBusy === `device:${server.key}`
                                ? 'Adding…'
                                : added
                                  ? 'Added'
                                  : `Add to ${activeDevice.name}`}
                            </Button>
                          ) : null}
                          {canManageOrg ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={shared || modelActionBusy !== null}
                              onClick={() => void handleShareModelWorkspace(server)}
                            >
                              {modelActionBusy === `share:${server.key}`
                                ? 'Sharing…'
                                : shared
                                  ? 'Shared'
                                  : 'Share with everyone'}
                            </Button>
                          ) : null}
                        </ButtonGroup>
                      </div>
                    )
                  })}
                </div>
              )}
            </SectionCard>
          </div>
        ) : (
          <div className="first-run-section">
            <SectionCard
              layer="02"
              title="You are ready"
              description={
                configuredModels.length > 0
                  ? 'Your first chat opens with this computer and model already picked.'
                  : 'Your first chat opens with this computer already picked.'
              }
            >
              <div className="first-run-summary-list">
                <div className="first-run-summary-row">
                  <span className="muted small">Computer</span>
                  {activeDevice ? (
                    <div className="first-run-tags">
                      <strong>{activeDevice.name}</strong>
                      <Tag tone="ok">Connected</Tag>
                    </div>
                  ) : (
                    <Tag tone="neutral">Not connected yet</Tag>
                  )}
                </div>

                <div className="first-run-summary-row">
                  <span className="muted small">Models</span>
                  <Tag tone={configuredModels.length > 0 ? 'ok' : 'neutral'}>
                    {configuredModels.length > 0
                      ? `${configuredModels.length} added`
                      : 'Chosen by this computer'}
                  </Tag>
                </div>
              </div>

              {configuredModels.length > 0 ? (
                <Field label="Model for your first chat" htmlFor="first-run-model-select">
                  <Select
                    id="first-run-model-select"
                    value={selectedModelId}
                    onChange={(event) => setSelectedModelId(event.target.value)}
                  >
                    {configuredModels.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
            </SectionCard>
          </div>
        )}
      </div>
    </Dialog>
  )
}
