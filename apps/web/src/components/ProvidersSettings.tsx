import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  Device,
  DeviceLocalProvider,
  DeviceProviders,
  DiscoveredModelServer,
  HubOpenTerminalStatus,
  LocalProviderKind,
  ProviderCredential,
} from '@morehelm/shared'
import { modelFactsLine } from '@morehelm/shared'
import {
  ApiError,
  connectHubOpenTerminal,
  deleteDeviceLocalProvider,
  deleteProviderCredential,
  deliverLocalProviderToDevice,
  deliverProviderCredentialToDevice,
  discoverDeviceLocalProvider,
  errorMessage,
  getDeviceProviders,
  getHubOpenTerminalStatus,
  isOwnedDevice,
  listDeviceLocalProviders,
  listDevices,
  listProviderCredentials,
  removeDeliveredLocalProvider,
  removeDeliveredProviderCredential,
  scanDeviceLocalProviders,
  setDeviceLocalProvider,
  setProviderCredential,
} from '../api.js'
import { Banner, ButtonGroup, DataTable, EmptyState, Tag } from '../ui/index.js'
import { Hint } from './Hint.js'
import { SectionTile, TILE, formatCreatedAt } from './Settings.js'
import { SharedModelsPanel, type SharedModelDraft } from './SharedModelsPanel.js'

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
 * handed to local runs through the agent environment.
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
              <Hint text="OpenCode on the device can sign in with a ChatGPT Plus or Pro plan ('Sign in with ChatGPT') and run its models against the plan instead of an OpenAI API key. The sign-in lives in the device's own OpenCode, renews itself there, and is per-machine — MoreHelm never copies, stores or sends it, and cannot sign in for you. On this hub's own (local) device MoreHelm can see whether the sign-in exists and is the active OpenAI login; on a remote device it cannot inspect sign-ins at all, so it can only guide you and re-check discovery." />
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
                    : 'MoreHelm could not read this device’s OpenCode sign-ins just now. '
                  : 'MoreHelm cannot see a remote device’s sign-ins — the sign-in happens on the device itself. '}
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
