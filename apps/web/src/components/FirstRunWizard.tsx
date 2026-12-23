import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  Device,
  DeviceSandboxPolicy,
  DiscoveredModelServer,
  HubOpenTerminalStatus,
  LocalProviderKind,
} from '@overseeker/shared'
import {
  connectHubOpenTerminal,
  createDevice,
  deliverLocalProviderToDevice,
  errorMessage,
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
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  EmptyState,
  Field,
  Input,
  SectionCard,
  Select,
  Tabs,
  TabsList,
  TabsTrigger,
  Tag,
} from '../ui/index.js'

const FIRST_RUN_DISMISSED_PREFIX = 'overseeker:first-run-wizard-dismissed:'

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

/** True when the SPA is running inside the Overseeker Tauri desktop shell. */
export function isTauriDesktop(): boolean {
  if (typeof window === 'undefined') return false
  const w = window as unknown as TauriWindow
  return Boolean(w.__TAURI_INTERNALS__?.invoke || w.__TAURI__?.core?.invoke)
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
        'This desktop app version predates automatic local setup. Install Overseeker Desktop v0.3.1+ from GitHub Releases (or use Check for Updates), or use the 1-command pairing option below.',
    }
  }
  return { outdatedShell: false, message: raw }
}

function invokeTauri<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const w = window as unknown as TauriWindow
  const fn = w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke
  if (!fn) {
    return Promise.reject(new Error('Desktop bridge is unavailable in this window.'))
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

  // Reset transient state each time the wizard opens cleanly.
  useEffect(() => {
    if (!open) return
    setStep(1)
    setAutoPairError('')
    setAutoPairNeedsInstall(false)
    setShowManualPairInTauri(false)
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
            setPairing(null)
            await onDevicesChanged()
            const latest = await listDevices().catch(() => [] as Device[])
            if (cancelled) return
            const claimed =
              (status.deviceId ? latest.find((d) => d.id === status.deviceId) : undefined) ??
              latest.find((d) => isRunnableDevice(d, currentUserId)) ??
              null
            if (claimed) setPairedDevice(claimed)
            setStep(2)
          } else if (status.status === 'expired') {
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
  }, [open, step, pairing, onDevicesChanged, currentUserId])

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

  async function handleAutoConnectTauri() {
    if (autoPairBusy) return
    const trimmedRoot = sandboxWorkspaceRoot.trim()
    if (sandboxChoice === 'workspace' && !trimmedRoot) {
      setAutoPairError(
        'Enter an absolute workspace folder path for Workspace sandbox, or select No Sandbox (full machine / desktop CAD).',
      )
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
      const result = await invokeTauri<TauriStartLocalAgentResult>('start_local_agent', {
        sandbox: sandboxPolicy,
      })
      if (!result.installed) {
        setAutoPairNeedsInstall(true)
        setShowManualPairInTauri(true)
        setAutoPairError(
          result.error ||
            'Open Terminal is not installed on this computer yet. Run the 1-command installer below to install and connect it.',
        )
        return
      }
      if (!result.ok || !result.token) {
        setAutoPairError(result.error || 'Could not start the local agent on this computer.')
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
        setStep(2)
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
      setStep(2)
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
      setStep(2)
    } catch (err: unknown) {
      setPairError(errorMessage(err))
    } finally {
      setHubConnectBusy(false)
    }
  }

  async function handleMintPairingCode() {
    if (pairBusy) return
    if (sandboxChoice === 'workspace' && !sandboxWorkspaceRoot.trim()) {
      setPairError(
        'Enter an absolute workspace folder path for Workspace sandbox, or select No Sandbox (full machine / desktop CAD).',
      )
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
      setModelNotice(
        `Shared ${server.label} across ${orgName} (provider shared-${slug}).`,
      )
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
        : `irm ${cleanHub}/install.ps1 -OutFile "$env:TEMP\\overseeker-install.ps1"; powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\overseeker-install.ps1" -Mode node -Hub ${cleanHub} -PairCode ${pairing.code}${winSandboxArgs}`
  const secondsLeft = pairing
    ? Math.max(0, Math.round((Date.parse(pairing.expiresAt) - nowTick) / 1000))
    : 0
  const countdown = `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`

  const showPairingFlow = !inTauri || showManualPairInTauri || autoPairNeedsInstall

  const footer =
    step === 1 ? (
      <ButtonGroup align="between" className="first-run-footer-group">
        <Button variant="ghost" onClick={handleDismiss}>
          Skip for now
        </Button>
        {activeDevice ? (
          <Button variant="secondary" onClick={() => setStep(2)}>
            Next: Discover models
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
            {scanningModels ? 'Scanning…' : 'Scan again'}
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
      description={`Connect a computer and discover local models for ${orgName}.`}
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
            <span>Connect computer</span>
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
            <span>Discover models</span>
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
            <SectionCard
              layer="02"
              title="Execution sandbox"
              description="Choose how tightly the local agent is isolated on this computer. You can change this later under Devices."
            >
              <div
                className="first-run-sandbox-options"
                role="radiogroup"
                aria-label="Execution sandbox level"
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
                    setAutoPairError('')
                    setPairError('')
                    setPairCopied(false)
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
                    setAutoPairError('')
                    setPairError('')
                    setPairCopied(false)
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
                <>
                  <Field
                    label="Workspace folder"
                    htmlFor="first-run-sandbox-root"
                    hint="Absolute folder the agent may access (e.g. /srv/workspace or C:\Projects\workspace)."
                  >
                    <Input
                      id="first-run-sandbox-root"
                      placeholder="/path/to/workspace"
                      value={sandboxWorkspaceRoot}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => {
                        setSandboxWorkspaceRoot(event.target.value)
                        setAutoPairError('')
                        setPairError('')
                        setPairCopied(false)
                      }}
                    />
                  </Field>
                  <Field
                    label="Sandbox network"
                    htmlFor="first-run-sandbox-network"
                    hint="Loopback-only uses macOS Seatbelt to block internet/LAN access. Full outbound keeps filesystem isolation and works with Container (Docker/Podman), Linux bwrap, and Windows."
                  >
                    <Select
                      id="first-run-sandbox-network"
                      value={!inTauri && pairOsTab === 'windows' ? 'full' : sandboxNetwork}
                      onChange={(event) => {
                        sandboxNetworkTouchedRef.current = true
                        setSandboxNetwork(event.target.value as 'none' | 'full')
                        setAutoPairError('')
                        setPairError('')
                        setPairCopied(false)
                      }}
                    >
                      <option value="full">
                        Full outbound (Container / Linux / Windows / macOS)
                      </option>
                      <option value="none" disabled={!inTauri && pairOsTab === 'windows'}>
                        None — loopback-only (macOS Seatbelt only)
                      </option>
                    </Select>
                  </Field>
                </>
              ) : null}
            </SectionCard>

            {inTauri ? (
              <SectionCard
                layer="02"
                title="Connect this computer automatically"
                description="Starts Open Terminal silently in the background using a bearer token stored in your OS keychain — no terminal windows or config files."
              >
                {agentStatusLoading ? (
                  <p className="muted small settings-zero-margin">Checking local agent tools…</p>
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

                {autoPairError ? (
                  <Banner tone={autoPairNeedsInstall ? 'warn' : 'danger'} role="alert">
                    {autoPairError}
                  </Banner>
                ) : null}

                <ButtonGroup>
                  <Button
                    variant="primary"
                    disabled={autoPairBusy}
                    onClick={() => void handleAutoConnectTauri()}
                  >
                    {autoPairBusy ? 'Connecting…' : 'Connect this computer automatically'}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={autoPairBusy}
                    onClick={() => setShowManualPairInTauri((shown) => !shown)}
                  >
                    {showManualPairInTauri
                      ? 'Hide 1-command installer'
                      : 'Pair a different computer'}
                  </Button>
                </ButtonGroup>
              </SectionCard>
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
                    {hubConnectBusy ? 'Connecting…' : 'Connect this hub'}
                  </Button>
                }
              >
                This hub&apos;s Open Terminal ({hubTerminal.name} · <code>{hubTerminal.baseUrl}</code>
                ) is running and ready to pair in one click.
              </Banner>
            ) : null}

            {showPairingFlow ? (
              <SectionCard
                layer="02"
                title={inTauri ? 'Install & pair with one command' : 'Connect this computer with one command'}
                description="Generate a single-use pairing code, run the command on the machine you want to connect, and this wizard advances automatically."
              >
                {pairExpired ? (
                  <Banner tone="warn">That pairing code expired unused — generate a fresh one.</Banner>
                ) : null}
                {pairError ? (
                  <Banner tone="danger" role="alert">
                    {pairError}
                  </Banner>
                ) : null}

                {pairing ? (
                  <div className="settings-stack-sm">
                    <div className="first-run-tags">
                      <Tag tone="accent">Waiting for computer…</Tag>
                      <Tag tone="neutral">Expires in {countdown}</Tag>
                      <Tag tone="neutral">Code: {pairing.code}</Tag>
                    </div>
                    <Tabs
                      value={pairOsTab}
                      onValueChange={(value) => {
                        const nextOs = value as 'unix' | 'windows'
                        setPairOsTab(nextOs)
                        if (nextOs === 'windows' && sandboxNetwork === 'none') {
                          setSandboxNetwork('full')
                        }
                        setPairCopied(false)
                      }}
                    >
                      <TabsList aria-label="Operating system">
                        <TabsTrigger value="unix">macOS / Linux</TabsTrigger>
                        <TabsTrigger value="windows">Windows</TabsTrigger>
                      </TabsList>
                    </Tabs>
                    {missingSandboxRootForPair ? (
                      <Banner tone="warn" role="alert">
                        Enter an absolute workspace folder above (or switch to No Sandbox) to
                        generate the sandboxed pairing command.
                      </Banner>
                    ) : (
                      <code className="settings-code-block">{pairCommand}</code>
                    )}
                    <ButtonGroup>
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={!pairCommand}
                        onClick={() => {
                          if (!pairCommand) return
                          void navigator.clipboard?.writeText(pairCommand)
                          setPairCopied(true)
                        }}
                      >
                        {pairCopied ? 'Copied command' : 'Copy command'}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setPairing(null)
                          setPairCopied(false)
                        }}
                      >
                        Cancel code
                      </Button>
                    </ButtonGroup>
                  </div>
                ) : (
                  <div className="settings-stack-sm">
                    <Field
                      label="Hub URL"
                      htmlFor="first-run-hub-url"
                      hint="The address your computer uses to reach this hub."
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
                    <ButtonGroup>
                      <Button
                        variant="primary"
                        disabled={pairBusy || !cleanHub}
                        onClick={() => void handleMintPairingCode()}
                      >
                        {pairBusy ? 'Generating…' : 'Generate pairing command'}
                      </Button>
                    </ButtonGroup>
                  </div>
                )}
              </SectionCard>
            ) : null}

            {activeDevice ? (
              <Banner tone="ok">
                Ready to continue with <strong>{activeDevice.name}</strong>.
              </Banner>
            ) : null}
          </div>
        ) : step === 2 ? (
          <div className="first-run-section">
            <SectionCard
              layer="02"
              title="Discovered local model servers"
              description="Scans Unsloth Studio (:8888), Ollama (:11434), LM Studio (:1234), and vLLM (:8000) so you can attach them to this device or share them across your workspace."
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
                  Scanning for local model servers…
                </p>
              ) : discoveredServers.length === 0 ? (
                <EmptyState
                  title="No local model servers found"
                  description="Start Unsloth Studio, Ollama, LM Studio, or vLLM and click Scan again, or continue now to use cloud API providers configured in Settings."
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
                            {added ? <Tag tone="ok">Added to device</Tag> : null}
                            {shared ? <Tag tone="accent">Shared</Tag> : null}
                          </div>
                          <div className="muted small settings-break-all">
                            <code>{server.baseUrl}</code>
                            {previewModels.length > 0
                              ? ` · ${previewModels.join(', ')}${extraCount > 0 ? ` (+${extraCount} more)` : ''}`
                              : ' · Ready (no loaded models reported yet)'}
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
                                  : 'Add to this device'}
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
                                  : 'Share across workspace'}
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
              title="You’re ready to start chatting"
              description="Overseeker will open New Chat with your computer and model preselected."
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
                  <span className="muted small">Models configured</span>
                  <Tag tone={configuredModels.length > 0 ? 'ok' : 'neutral'}>
                    {configuredModels.length > 0
                      ? `${configuredModels.length} ready`
                      : 'Device default'}
                  </Tag>
                </div>
              </div>

              {configuredModels.length > 0 ? (
                <Field label="Preselected model for New Chat" htmlFor="first-run-model-select">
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
