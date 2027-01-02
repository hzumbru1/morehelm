import { useEffect, useState } from 'react'
import type {
  DeviceSandboxBackend,
  DeviceSandboxMode,
  DeviceSandboxNetwork,
  DeviceSandboxPolicy,
} from '@morehelm/shared'
import {
  errorMessage,
  getPairingStatus,
  mintPairingCode,
} from '../api.js'
import type { CreateDeviceInput } from '../api.js'
import { onlyThisComputer } from '../device-state.js'
import {
  buildPairNodeCommand,
  defaultPairTransport,
  isHttpsTunnelHubUrl,
} from '../device-tunnel-commands.js'
import type { NodePairTransport } from '../device-tunnel-commands.js'
import { CopyButton } from './CopyButton.js'
import {
  Banner,
  Field,
  Input,
  Select,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
} from '../ui/index.js'

/** Base URLs must be absolute http(s), exactly like `POST /api/devices`. */
export const BASE_URL_PATTERN = /^https?:\/\/\S+$/i

export const WHOLE_COMPUTER = 'Agents can read and change anything your account can on this computer.'
export const FOLDER_MISSING =
  'Enter the full path of the folder agents can use, or choose the whole computer in Advanced.'

export function buildSandboxPolicy(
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

export function detectLikelyMac(): boolean {
  if (typeof navigator === 'undefined') return false
  return /mac/i.test(navigator.platform || navigator.userAgent || '')
}

/** The main question about access, or a warning when there is no limit to ask about. */
export function AgentFolderField({
  id,
  mode,
  value,
  required,
  onChange,
}: {
  id: string
  mode: DeviceSandboxMode
  value: string
  required?: boolean
  onChange: (next: string) => void
}) {
  if (mode === 'none') {
    return (
      <Banner tone="warn">
        <strong>Whole computer.</strong> {WHOLE_COMPUTER} To limit them to one folder, open Advanced.
      </Banner>
    )
  }
  return (
    <Field
      label="Which folder can agents use?"
      htmlFor={id}
      hint={
        mode === 'read-only'
          ? 'Agents can read files here, but cannot change them.'
          : 'Agents can only change files in this folder. They may still be able to read other files on this computer.'
      }
    >
      <Input
        id={id}
        placeholder="Full path, such as /srv/projects or C:\Projects"
        value={value}
        required={required}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  )
}

export function InternetAccessField({
  id,
  value,
  windows = false,
  onChange,
}: {
  id: string
  value: DeviceSandboxNetwork
  windows?: boolean
  onChange: (next: DeviceSandboxNetwork) => void
}) {
  return (
    <Field
      label="Internet access"
      htmlFor={id}
      hint="Blocking the internet only works on a Mac. Allow it on Windows and Linux."
    >
      <Select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value as DeviceSandboxNetwork)}
      >
        <option value="full">Agents can use the internet</option>
        <option value="none" disabled={windows}>
          Agents cannot use the internet (Mac only)
        </option>
        {value === 'allowlist' ? (
          <option value="allowlist" disabled>
            Only some sites (does not work yet)
          </option>
        ) : null}
      </Select>
    </Field>
  )
}

/**
 * The pairing wizard: mint a one-time code, show the one-line install
 * command for the new machine, and poll until the node claims the code and
 * registers itself. Falls back to a pasted pairing string (from an install
 * that ran without a code) and to the manual form.
 */
export function PairNodeWizard({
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
  const [transport, setTransport] = useState<NodePairTransport>(() =>
    defaultPairTransport(window.location.origin),
  )
  const [includeCfAccess, setIncludeCfAccess] = useState(false)
  const [sandboxChoice, setSandboxChoice] = useState<'workspace' | 'none'>('workspace')
  const [sandboxWorkspaceRoot, setSandboxWorkspaceRoot] = useState('')
  const [sandboxNetwork, setSandboxNetwork] = useState<'none' | 'full'>(() =>
    detectLikelyMac() ? 'none' : 'full',
  )
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [pairString, setPairString] = useState('')
  const [pairStringError, setPairStringError] = useState('')
  const [pairStringBusy, setPairStringBusy] = useState(false)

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

  useEffect(() => {
    if (phase !== 'waiting') return
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [phase])

  async function handleMint() {
    if (minting) return
    if (sandboxChoice === 'workspace' && !sandboxWorkspaceRoot.trim()) {
      setError(FOLDER_MISSING)
      return
    }
    setMinting(true)
    setError('')
    try {
      const minted = await mintPairingCode()
      setPairing(minted)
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
    setPhase(next)
  }

  /** Register a device from a pasted `morehelm-pair:` string. */
  async function handlePairString() {
    const raw = pairString.trim()
    if (!raw || pairStringBusy) return
    setPairStringBusy(true)
    setPairStringError('')
    try {
      if (!raw.startsWith('morehelm-pair:')) {
        throw new Error('That does not look like a pairing string (it starts with morehelm-pair:).')
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(atob(raw.slice('morehelm-pair:'.length)))
      } catch {
        throw new Error('MoreHelm could not read that pairing string. Copy the whole line the installer shows.')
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
  const command =
    !pairing || missingSandboxRoot
      ? ''
      : buildPairNodeCommand({
          os: osTab,
          hubUrl: hub,
          pairCode: pairing.code,
          transport,
          sandboxChoice,
          sandboxRoot: cleanSandboxRoot,
          sandboxNetwork,
          includeCfAccessPlaceholders: transport === 'tunnel' && includeCfAccess,
        })
  const tunnelNeedsHttps = transport === 'tunnel' && Boolean(hub) && !isHttpsTunnelHubUrl(hub)
  const secondsLeft = pairing ? Math.max(0, Math.round((Date.parse(pairing.expiresAt) - nowTick) / 1000)) : 0
  const countdown = `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`

  const [hubUrlUpFront] = useState(() => onlyThisComputer(hubUrl))
  const hubUrlField = (
    <Field
      label="Hub URL"
      htmlFor="pair-hub-url"
      hint={
        onlyThisComputer(hubUrl)
          ? 'This address only opens on the computer MoreHelm runs on. To add another computer, enter the address it can use, such as https://hub.example.com or http://100.64.0.1:8787.'
          : 'The address the new computer uses to open MoreHelm.'
      }
    >
      <Input
        id="pair-hub-url"
        value={hubUrl}
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setHubUrl(event.target.value)}
      />
    </Field>
  )

  const accessFields = (
    <>
      {tunnelNeedsHttps ? (
        <Banner tone="warn">
          Outbound Tunnel requires an <code>https://</code> hub address (such as Cloudflare Tunnel).
          Enter your HTTPS hub URL or switch to Direct in Advanced.
        </Banner>
      ) : null}
      <AgentFolderField
        id="pair-sandbox-root"
        mode={sandboxChoice}
        value={sandboxWorkspaceRoot}
        onChange={(next) => {
          setSandboxWorkspaceRoot(next)
          setError('')
        }}
      />
      {phase !== 'waiting' && hubUrlUpFront ? hubUrlField : null}
      <details className="disclosure">
        <summary>Advanced</summary>
        <div className="stack">
          <Field
            label="Connection"
            htmlFor="pair-transport"
            hint={
              transport === 'tunnel'
                ? 'Computer connects out over HTTPS — no client VPN or inbound firewall rules.'
                : 'Hub connects directly to the computer over Tailscale or LAN.'
            }
          >
            <Select
              id="pair-transport"
              value={transport}
              onChange={(event) => setTransport(event.target.value as NodePairTransport)}
            >
              <option value="tunnel">Outbound Tunnel (HTTPS / Cloudflare — no VPN or firewall)</option>
              <option value="direct">Direct (Tailscale or LAN)</option>
            </Select>
          </Field>
          {transport === 'tunnel' ? (
            <Switch
              label="Hub is behind Cloudflare Access"
              description="Include CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET placeholders (Service Token — no Access bypasses)."
              checked={includeCfAccess}
              onCheckedChange={setIncludeCfAccess}
            />
          ) : null}
          <Switch
            label="Give agents the whole computer"
            description="They can then read and change anything your account can. Desktop apps such as SolidWorks and Autodesk need this."
            checked={sandboxChoice === 'none'}
            onCheckedChange={(whole) => {
              setSandboxChoice(whole ? 'none' : 'workspace')
              setError('')
            }}
          />
          {sandboxChoice === 'workspace' ? (
            <InternetAccessField
              id="pair-sandbox-network"
              value={osTab === 'windows' ? 'full' : sandboxNetwork}
              windows={osTab === 'windows'}
              onChange={(next) => {
                setSandboxNetwork(next as 'none' | 'full')
              }}
            />
          ) : null}
          {phase !== 'waiting' && !hubUrlUpFront ? hubUrlField : null}
        </div>
      </details>
    </>
  )

  return (
    <div className="stack device-form pair-wizard">
      {phase === 'connected' ? (
        <>
          <p className="pair-success">
            Connected. {pairedName} is now in your device list.
          </p>
          <div className="device-inline-actions">
            <button type="button" className="primary" onClick={onClose}>
              Done
            </button>
            <button type="button" className="ghost" onClick={() => reset()}>
              Add another computer
            </button>
          </div>
        </>
      ) : phase === 'waiting' && pairing ? (
        <>
          <p className="muted small">
            Run this command on the new computer to add it here. It works once and expires in{' '}
            {countdown}.
          </p>
          <Tabs
            value={osTab}
            onValueChange={(value) => {
              const nextOs = value as 'unix' | 'windows'
              setOsTab(nextOs)
              if (nextOs === 'windows' && sandboxNetwork === 'none') {
                setSandboxNetwork('full')
              }
            }}
            className="pair-os-tabs"
          >
            <TabsList aria-label="The new computer runs">
              <TabsTrigger value="unix">macOS / Linux</TabsTrigger>
              <TabsTrigger value="windows">Windows</TabsTrigger>
            </TabsList>
          </Tabs>
          {accessFields}
          {missingSandboxRoot ? (
            <Banner tone="warn" role="alert">
              {FOLDER_MISSING}
            </Banner>
          ) : (
            <code className="pair-command">{command}</code>
          )}
          {osTab === 'unix' && sandboxChoice === 'workspace' && sandboxNetwork === 'none' ? (
            <p className="muted small">
              Agents cannot use the internet with this command, which only works on a Mac. For Linux,
              allow internet access in Advanced.
            </p>
          ) : null}
          <div className="device-inline-actions">
            {command ? <CopyButton key={command} text={command} label="command" /> : null}
            <span className="muted small">Waiting for the new computer…</span>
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
            <div className="error">That code expired before it was used. Create a new one.</div>
          ) : null}
          {accessFields}
          {error ? <Banner tone="danger">{error}</Banner> : null}
          <div className="device-inline-actions">
            <button
              type="button"
              className="primary"
              disabled={minting || !hub || tunnelNeedsHttps}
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

      <details className="disclosure pair-string-box">
        <summary>Have a pairing string?</summary>
        <Field
          label="Pairing string"
          htmlFor="pair-string-input"
          hint="The installer shows this when it ran without a pairing code. It starts with morehelm-pair: and adds the computer for you."
        >
          <Input
            id="pair-string-input"
            value={pairString}
            placeholder="morehelm-pair:…"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setPairString(event.target.value)}
          />
        </Field>
        {pairStringError ? <div className="error">{pairStringError}</div> : null}
        <button
          type="button"
          className="ghost small"
          disabled={!pairString.trim() || pairStringBusy}
          onClick={() => void handlePairString()}
        >
          {pairStringBusy ? 'Adding…' : 'Add from pairing string'}
        </button>
      </details>

      <button type="button" className="ghost small pair-mode-switch" onClick={onManual}>
        Add manually instead
      </button>
    </div>
  )
}
