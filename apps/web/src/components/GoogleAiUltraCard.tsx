import { useState } from 'react'
import type { Device } from '@morehelm/shared'
import { GOOGLE_AI_PLAN_PROVIDER_ID } from '@morehelm/shared'
import { dispatchOpenDeviceTerminal } from '../device-terminal-event.js'
import { Button, ButtonGroup, Icon, StatusDot, Tag } from '../ui/index.js'
import { BrandIcon } from './BrandIcon.js'
import type { ComputerState } from './ProvidersSettings.js'

interface GoogleAiUltraCardProps {
  device: Device | null
  state?: ComputerState
  onCheckAgain: () => void
  onNotice: (message: string) => void
}

/**
 * Subscription guidance & structural status card for Google AI Ultra via OpenCode.
 *
 * Never handles credentials or OAuth tokens — it reads only the hub's
 * structural `googleAiPlan` detection (local auth listing or discovered
 * `google-ai-plan/*` models) and guides the user to run `opencode` → `/connect`.
 */
export function GoogleAiUltraCard({
  device,
  state,
  onCheckAgain,
  onNotice,
}: GoogleAiUltraCardProps) {
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)

  const plan = state?.listed?.googleAiPlan
  const signedIn = plan?.signedIn === true
  const notSignedIn = plan?.signedIn === false
  const modelCount = plan?.models ?? 0
  const loading = Boolean(state?.loading)
  const canOpenTerminal = Boolean(
    device && !device.disconnectedAt && device.capabilities.terminal === true,
  )

  const dotState = signedIn ? 'ready' : notSignedIn ? 'waiting' : 'idle'
  const tagTone = signedIn ? 'ok' : notSignedIn ? 'warn' : 'neutral'
  const tagLabel = signedIn
    ? modelCount > 0
      ? `Signed in · ${modelCount} ${modelCount === 1 ? 'model' : 'models'}`
      : 'Signed in'
    : notSignedIn
      ? 'Not signed in'
      : device
        ? 'Not detected'
        : 'Add a computer'

  async function handleCopyCommand() {
    try {
      await navigator.clipboard.writeText('opencode')
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      onNotice('Run opencode on your computer, then /connect → Google AI Ultra plan.')
    }
  }

  function handleOpenTerminal() {
    if (!device) return
    const handled = dispatchOpenDeviceTerminal(device.id)
    onNotice(
      handled
        ? `Opening Terminal on ${device.name} with opencode…`
        : `Open Terminal on ${device.name} and run opencode.`,
    )
  }

  return (
    <article
      className={signedIn ? 'subscription-card subscription-card-ready' : 'subscription-card'}
    >
      <div className="subscription-card-head">
        <div className="subscription-card-lead">
          <BrandIcon name={GOOGLE_AI_PLAN_PROVIDER_ID} fallback="gemini" size={18} framed />
          <div className="subscription-card-identity">
            <div className="subscription-card-title-row">
              <strong>Google AI Ultra (via OpenCode)</strong>
            </div>
            <span className="muted small">
              Uses your OpenCode Google sign-in on a pooled allowance
            </span>
          </div>
        </div>
        <div className="subscription-card-status">
          <StatusDot state={dotState} size="sm" />
          <Tag tone={tagTone}>{tagLabel}</Tag>
        </div>
      </div>

      <span className="muted small subscription-card-note">
        Personal Google AI Ultra (<code>@gmail.com</code>) only — Pro and Workspace/Education
        accounts aren&apos;t eligible. Google&apos;s pilot ends Jan 9, 2027.
      </span>

      {expanded ? (
        <div className="subscription-setup-box">
          <ol className="providers-steps">
            <li>
              On {device?.name ?? 'your computer'}, open a terminal and run{' '}
              <code>opencode</code> (v2.5.1 or newer).
            </li>
            <li>
              Run <code>/connect</code>, choose <strong>Google AI Ultra plan</strong>, then{' '}
              <strong>Sign in with Google</strong> with your personal account.
            </li>
            <li>
              Return here and click <strong>Check again</strong> — models appear under{' '}
              <strong>Google AI Ultra</strong>.
            </li>
          </ol>
          <span className="muted small">
            The sign-in stays in OpenCode on that computer. MoreHelm never copies or handles tokens.
          </span>
          <ButtonGroup>
            <Button variant="secondary" size="sm" onClick={() => void handleCopyCommand()}>
              <Icon name={copied ? 'check' : 'copy'} size={13} />
              {copied ? 'Copied' : 'Copy command'}
            </Button>
            {device ? (
              <Button variant="ghost" size="sm" disabled={loading} onClick={onCheckAgain}>
                <Icon name="refresh" size={13} />
                {loading ? 'Checking…' : 'Check again'}
              </Button>
            ) : null}
          </ButtonGroup>
        </div>
      ) : null}

      <div className="subscription-card-actions">
        {canOpenTerminal ? (
          <Button
            variant={signedIn ? 'ghost' : 'primary'}
            size="sm"
            onClick={handleOpenTerminal}
          >
            <Icon name="terminal" size={13} />
            Open Terminal
          </Button>
        ) : null}
        <Button
          variant={signedIn || canOpenTerminal ? 'secondary' : 'primary'}
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? 'Hide steps' : signedIn ? 'Steps' : 'Set up'}
        </Button>
        {device ? (
          <Button variant="ghost" size="sm" disabled={loading} onClick={onCheckAgain}>
            {loading ? 'Checking…' : 'Check again'}
          </Button>
        ) : null}
      </div>
    </article>
  )
}
