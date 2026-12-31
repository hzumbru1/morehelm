import { useEffect, useRef, useState } from 'react'
import type { Device } from '@morehelm/shared'
import {
  enableDeviceTunnel,
  errorMessage,
  rotateDeviceTunnelToken,
} from '../api.js'
import {
  buildTunnelCredentialsCommand,
  isHttpsTunnelHubUrl,
} from '../device-tunnel-commands.js'
import type { NodeInstallOs } from '../device-tunnel-commands.js'
import { CopyButton } from './CopyButton.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  Field,
  Input,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
} from '../ui/index.js'

export interface DeviceTunnelModalProps {
  device: Device | null
  mode: 'enable' | 'rotate'
  onClose: () => void
  onUpdated?: () => void
}

export function DeviceTunnelModal({
  device,
  mode,
  onClose,
  onUpdated,
}: DeviceTunnelModalProps) {
  const [hubUrl, setHubUrl] = useState(() =>
    typeof window !== 'undefined' ? window.location.origin : '',
  )
  const [osTab, setOsTab] = useState<NodeInstallOs>('unix')
  const [includeCfAccess, setIncludeCfAccess] = useState(false)
  const [tunnelToken, setTunnelToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const requestSeqRef = useRef(0)

  useEffect(() => {
    requestSeqRef.current += 1
    setTunnelToken('')
    setError('')
    setBusy(false)
    setIncludeCfAccess(false)
    if (device && typeof window !== 'undefined') {
      setHubUrl(window.location.origin)
    }
  }, [device?.id, mode])

  function handleClose() {
    requestSeqRef.current += 1
    setTunnelToken('')
    setError('')
    setBusy(false)
    onClose()
  }

  async function handleConfirm() {
    if (!device || busy) return
    const seq = ++requestSeqRef.current
    setBusy(true)
    setError('')
    try {
      const res =
        mode === 'enable'
          ? await enableDeviceTunnel(device.id)
          : await rotateDeviceTunnelToken(device.id)
      if (seq !== requestSeqRef.current) return
      setTunnelToken(res.tunnelToken)
      onUpdated?.()
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      setError(errorMessage(err))
    } finally {
      if (seq === requestSeqRef.current) setBusy(false)
    }
  }

  const isEnable = mode === 'enable'
  const title = device
    ? isEnable
      ? `Switch ${device.name} to Outbound Tunnel`
      : `Rotate tunnel key for ${device.name}`
    : ''
  const description = isEnable
    ? 'Connect out to this hub over HTTPS with no inbound firewall rules or client VPN.'
    : 'Issue a fresh one-time tunnel key and immediately disconnect the previous key.'

  const normalizedHub = hubUrl.trim().replace(/\/+$/, '')
  const hubHttpsOk = !normalizedHub || isHttpsTunnelHubUrl(normalizedHub)
  const command =
    device && tunnelToken && normalizedHub
      ? buildTunnelCredentialsCommand({
          os: osTab,
          hubUrl: normalizedHub,
          deviceId: device.id,
          tunnelToken,
          includeCfAccessPlaceholders: includeCfAccess,
        })
      : ''

  return (
    <Dialog
      open={Boolean(device)}
      onOpenChange={(open) => {
        if (!open) handleClose()
      }}
      title={title}
      description={description}
      size="md"
      footer={
        tunnelToken ? (
          <ButtonGroup align="end">
            <Button variant="primary" onClick={handleClose}>
              Done
            </Button>
          </ButtonGroup>
        ) : (
          <ButtonGroup align="end">
            <Button variant="ghost" disabled={busy} onClick={handleClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={busy || !normalizedHub || !hubHttpsOk}
              onClick={() => void handleConfirm()}
            >
              {busy
                ? isEnable
                  ? 'Switching…'
                  : 'Rotating…'
                : isEnable
                  ? 'Switch to Tunnel'
                  : 'Rotate tunnel key'}
            </Button>
          </ButtonGroup>
        )
      }
    >
      <div className="stack">
        {!tunnelToken ? (
          <>
            {isEnable ? (
              <Banner tone="accent">
                Keeps this computer&apos;s device ID, chat history, projects, scheduled tasks, and
                sharing grants intact. Run the generated command on the computer once to start the
                outbound tunnel.
              </Banner>
            ) : (
              <Banner tone="warn">
                The existing tunnel connection will be disconnected immediately (code 4003) until
                you apply the new key on this computer.
              </Banner>
            )}
            {device?.disconnectedAt ? (
              <Banner tone="warn">
                This device is currently disconnected. Remember to click Reconnect on its card so
                the hub accepts its new tunnel connection.
              </Banner>
            ) : null}
          </>
        ) : (
          <Banner tone="warn">
            <strong>Shown once.</strong> Copy and run this command on {device?.name}. The tunnel key
            is cleared as soon as you close this dialog.
          </Banner>
        )}

        <Field
          label="Hub URL"
          htmlFor="tunnel-modal-hub-url"
          hint="The HTTPS address this computer uses to reach MoreHelm (for example, your Cloudflare Tunnel URL)."
        >
          <Input
            id="tunnel-modal-hub-url"
            value={hubUrl}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setHubUrl(event.target.value)}
          />
        </Field>

        {!hubHttpsOk ? (
          <Banner tone="warn">
            Outbound Tunnel requires an <code>https://</code> hub address (such as Cloudflare
            Tunnel). Plain HTTP is only allowed on loopback for local testing.
          </Banner>
        ) : null}

        {tunnelToken ? (
          <>
            <Tabs
              value={osTab}
              onValueChange={(value) => setOsTab(value as NodeInstallOs)}
              className="pair-os-tabs"
            >
              <TabsList aria-label="Operating system">
                <TabsTrigger value="unix">macOS / Linux</TabsTrigger>
                <TabsTrigger value="windows">Windows</TabsTrigger>
              </TabsList>
            </Tabs>

            <Switch
              label="Hub is behind Cloudflare Access"
              description="Include CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET placeholders (Service Token — no Access bypass rules needed)."
              checked={includeCfAccess}
              onCheckedChange={setIncludeCfAccess}
            />

            {command ? (
              <>
                <code className="pair-command">{command}</code>
                <div className="device-inline-actions">
                  <CopyButton key={command} text={command} label="tunnel setup command" />
                </div>
              </>
            ) : (
              <Banner tone="warn">Enter a Hub URL above to generate the command.</Banner>
            )}

            <details className="disclosure">
              <summary>Cloudflare Access Service Token setup</summary>
              <p className="muted small">
                In Cloudflare Zero Trust, create a Service Token and allow it in your Access policy
                for this hub. Replace <code>&lt;client-id&gt;</code> and{' '}
                <code>&lt;client-secret&gt;</code> before running the command. The installer saves
                them with owner-only permissions in <code>etc/tunnel.env</code>.
              </p>
            </details>
          </>
        ) : null}

        {error ? <Banner tone="danger">{error}</Banner> : null}
      </div>
    </Dialog>
  )
}
