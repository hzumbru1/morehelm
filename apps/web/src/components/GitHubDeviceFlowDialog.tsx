import { useEffect, useState } from 'react'
import { safeHttpUrl } from '@morehelm/shared'
import { ensureCsrfToken } from '../api.js'
import { Banner, Button, Dialog, Icon, Input } from '../ui/index.js'
import { CopyButton } from './CopyButton.js'

function readCsrfCookie(): string {
  const match = /(?:^|;\s*)morehelm_csrf=([^;]+)/.exec(document.cookie)
  return match?.[1] ? decodeURIComponent(match[1]) : ''
}

export async function oauthConnectorApiFetch<T = unknown>(
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase()
  let csrf = ''
  if (method !== 'GET' && method !== 'HEAD') {
    try {
      csrf = await ensureCsrfToken()
    } catch {
      csrf = readCsrfCookie()
    }
  }
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(csrf ? { 'x-csrf-token': csrf } : {}),
  }
  const res = await fetch(url, { ...init, method, headers, credentials: 'same-origin' })
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!res.ok) {
    throw new Error(data.error ?? data.message ?? `Request failed (${res.status})`)
  }
  return data as T
}

export interface GitHubDeviceFlowState {
  appId: string
  appName: string
  flowId: string
  userCode: string
  verificationUri: string
  interval: number
}

export async function startGitHubDeviceFlowApi(
  appId: string,
  appName: string,
): Promise<GitHubDeviceFlowState> {
  const csrf = await ensureCsrfToken().catch(() => '')
  const url =
    appId === 'quick-start'
      ? '/api/oauth-connectors/github/device/quick-start'
      : `/api/oauth-connectors/apps/${encodeURIComponent(appId)}/device/start`
  const res = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(csrf ? { 'x-csrf-token': csrf } : {}),
    },
    body: '{}',
  })
  const data = (await res.json().catch(() => ({}))) as Partial<GitHubDeviceFlowState> & {
    error?: string
    message?: string
  }
  if (!res.ok || !data.flowId || !data.userCode || !data.verificationUri || !data.appId) {
    throw new Error(data.error ?? data.message ?? `Failed to start GitHub sign-in (${res.status})`)
  }
  return {
    appId: data.appId,
    appName,
    flowId: data.flowId,
    userCode: data.userCode,
    verificationUri: data.verificationUri,
    interval: typeof data.interval === 'number' ? data.interval : 5,
  }
}

async function pollDeviceFlow(
  appId: string,
  flowId: string,
): Promise<{ status: 'pending' | 'connected' | 'denied' | 'expired'; interval?: number }> {
  const csrf = await ensureCsrfToken().catch(() => '')
  const res = await fetch(
    `/api/oauth-connectors/apps/${encodeURIComponent(appId)}/device/poll`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(csrf ? { 'x-csrf-token': csrf } : {}),
      },
      body: JSON.stringify({ flowId }),
    },
  )
  const data = (await res.json().catch(() => ({}))) as {
    status?: 'pending' | 'connected' | 'denied' | 'expired'
    interval?: number
    error?: string
    message?: string
  }
  if (!res.ok) {
    throw new Error(data.error ?? data.message ?? `Poll failed (${res.status})`)
  }
  return { status: data.status ?? 'pending', interval: data.interval }
}

export function GitHubDeviceFlowDialog({
  flow,
  onClose,
  onConnected,
}: {
  flow: GitHubDeviceFlowState | null
  onClose: () => void
  onConnected: () => void
}) {
  const [statusNote, setStatusNote] = useState('Waiting for GitHub approval…')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!flow) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let intervalSec = Math.max(5, flow.interval)
    setError('')
    setStatusNote('Waiting for GitHub approval…')

    const tick = async () => {
      try {
        const res = await pollDeviceFlow(flow.appId, flow.flowId)
        if (cancelled) return
        if (res.status === 'connected') {
          onConnected()
          return
        }
        if (res.status === 'denied') {
          setError('GitHub sign-in was cancelled or denied. Close this dialog and try again.')
          setStatusNote('')
          return
        }
        if (res.status === 'expired') {
          setError('This one-time code expired. Close this dialog to request a fresh code.')
          setStatusNote('')
          return
        }
        if (typeof res.interval === 'number' && res.interval > intervalSec) {
          intervalSec = res.interval
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Could not verify GitHub sign-in')
          setStatusNote('')
        }
        return
      }
      if (!cancelled) {
        timer = setTimeout(() => void tick(), intervalSec * 1000)
      }
    }

    timer = setTimeout(() => void tick(), intervalSec * 1000)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [flow, onConnected])

  if (!flow) return null
  const safeUri = safeHttpUrl(flow.verificationUri)

  return (
    <Dialog
      open={Boolean(flow)}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={`Sign in to ${flow.appName}`}
      description="Copy the code below, open GitHub, and authorize MoreHelm. No personal access token or callback URL needed."
      size="sm"
      footer={
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="settings-stack-sm">
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {statusNote ? <Banner>{statusNote}</Banner> : null}
        <div className="settings-inline-row">
          <Input
            readOnly
            aria-label="GitHub one-time verification code"
            className="settings-grow"
            value={flow.userCode}
          />
          <CopyButton text={flow.userCode} label="Copy code" />
        </div>
        {safeUri ? (
          <a
            href={safeUri}
            target="_blank"
            rel="noopener noreferrer"
            className="ui-btn ui-btn-primary ui-btn-md"
          >
            <Icon name="external-link" size={14} />
            Open GitHub verification page
          </a>
        ) : null}
      </div>
    </Dialog>
  )
}
