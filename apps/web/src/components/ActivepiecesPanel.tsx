import { useEffect, useState } from 'react'
import type {
  ActivepiecesOrgConfig,
  ActivepiecesUserConnection,
} from '@morehelm/shared'
import {
  deleteActivepiecesConnection,
  errorMessage,
  getActivepiecesStatus,
  probeActivepiecesConnection,
  saveActivepiecesConnection,
  saveActivepiecesOrgConfig,
} from '../api.js'
import { Banner, ButtonGroup, SectionCard, StatusDot, Switch } from '../ui/index.js'
import { Hint } from './Hint.js'

export interface ActivepiecesPanelProps {
  /** Org owners/admins can toggle and set the workspace Activepieces URL. */
  canManageOrg: boolean
}

export function ActivepiecesPanel({ canManageOrg }: ActivepiecesPanelProps) {
  const [orgConfig, setOrgConfig] = useState<ActivepiecesOrgConfig | null>(null)
  const [conn, setConn] = useState<ActivepiecesUserConnection | null>(null)
  const [enabledDraft, setEnabledDraft] = useState(false)
  const [baseUrlDraft, setBaseUrlDraft] = useState('')
  const [mcpUrlDraft, setMcpUrlDraft] = useState('')
  const [tokenDraft, setTokenDraft] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<'config' | 'conn' | 'probe' | 'delete' | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void getActivepiecesStatus()
      .then((res) => {
        if (cancelled) return
        setOrgConfig(res.orgConfig)
        setConn(res.connection)
        setEnabledDraft(res.orgConfig.enabled)
        setBaseUrlDraft(res.orgConfig.baseUrl ?? '')
        setMcpUrlDraft(res.connection.mcpUrl ?? '')
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function handleSaveConfig() {
    setBusy('config')
    setError('')
    setNotice('')
    try {
      const saved = await saveActivepiecesOrgConfig({
        enabled: enabledDraft,
        baseUrl: baseUrlDraft.trim() || null,
      })
      setOrgConfig(saved)
      setNotice('Activepieces workspace settings saved.')
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  async function handleSaveConnection() {
    setBusy('conn')
    setError('')
    setNotice('')
    try {
      const payload: { mcpUrl: string; token?: string | null } = {
        mcpUrl: mcpUrlDraft.trim(),
      }
      if (tokenDraft.trim().length > 0) payload.token = tokenDraft.trim()
      const saved = await saveActivepiecesConnection(payload)
      setConn(saved)
      setTokenDraft('')
      // One button: saving is only useful if the address also answers.
      await handleProbe()
    } catch (err: unknown) {
      setError(errorMessage(err))
      setTokenDraft('')
    } finally {
      setBusy(null)
    }
  }

  async function handleProbe() {
    setBusy('probe')
    setError('')
    setNotice('')
    try {
      const res = await probeActivepiecesConnection()
      setConn((prev) =>
        prev
          ? {
              ...prev,
              lastProbedAt: res.probedAt,
              lastProbeError: res.ok ? null : (res.error ?? 'probe failed'),
              tools: res.ok ? res.tools : prev.tools,
            }
          : prev,
      )
      if (res.ok) {
        setNotice(
          `Connected. ${res.tools.length} tool${res.tools.length === 1 ? '' : 's'} (${res.readCount} read only, ${res.writeCount} can change things).`,
        )
      } else {
        setError(res.error ?? 'Activepieces MCP probe failed.')
      }
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  async function handleDisconnect() {
    setBusy('delete')
    setError('')
    setNotice('')
    try {
      await deleteActivepiecesConnection()
      setConn({
        configured: false,
        mcpUrl: null,
        hasToken: false,
        lastProbedAt: null,
        lastProbeError: null,
        tools: [],
        updatedAt: null,
      })
      setMcpUrlDraft('')
      setTokenDraft('')
      setNotice('Disconnected your Activepieces MCP endpoint.')
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  if (!canManageOrg && !orgConfig?.enabled) return null

  const readTools = (conn?.tools ?? []).filter((t) => t.access === 'read')
  const writeTools = (conn?.tools ?? []).filter((t) => t.access === 'write')

  return (
    <SectionCard
      title="Activepieces"
      description="Connect 700+ apps via self-hosted Activepieces."
      actions={
        <div className="settings-inline-row">
          {conn?.configured ? (
            conn.lastProbeError ? (
              <StatusDot state="waiting" label="Not working" />
            ) : conn.lastProbedAt ? (
              <StatusDot state="ready" label="Connected" />
            ) : (
              <StatusDot state="idle" label="Not tested" />
            )
          ) : orgConfig?.enabled ? (
            <StatusDot state="idle" label="Not connected" />
          ) : null}
          <Hint text="Switch Activepieces on under Tools in a chat, or type @activepieces. It asks before making changes and manages its own accounts independently of MoreHelm." />
        </div>
      }
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      {loading ? (
        <p className="muted small settings-zero-margin">Loading Activepieces status…</p>
      ) : (
        <>
          {canManageOrg ? (
            <div className="settings-subbox">
              <Switch
                checked={enabledDraft}
                onCheckedChange={setEnabledDraft}
                label="Enable Activepieces for this workspace"
              />
              <div className="settings-inline-row">
                <input
                  type="url"
                  className="settings-grow"
                  aria-label="Workspace Activepieces base URL"
                  placeholder="http://127.0.0.1:8080"
                  value={baseUrlDraft}
                  onChange={(e) => setBaseUrlDraft(e.target.value)}
                />
                <button
                  type="button"
                  className="secondary"
                  disabled={busy !== null}
                  onClick={() => void handleSaveConfig()}
                >
                  {busy === 'config' ? 'Saving…' : 'Save workspace setting'}
                </button>
              </div>
            </div>
          ) : orgConfig?.baseUrl ? (
            <p className="muted small settings-zero-margin">
              Workspace Activepieces URL: <code>{orgConfig.baseUrl}</code>
            </p>
          ) : null}

          <div className="settings-subbox">
            <div className="settings-inline-row-between">
              <strong className="small">Your connection</strong>
              <span className="muted small">Private to you · write-only token</span>
            </div>
            <div className="ap-steps-strip" role="list" aria-label="Activepieces connection steps">
              <span className="ap-step-pill" role="listitem">
                <span className="ap-step-num" aria-hidden="true">1</span>
                <span>Open project MCP</span>
              </span>
              <span className="ap-step-pill" role="listitem">
                <span className="ap-step-num" aria-hidden="true">2</span>
                <span>Copy URL &amp; token</span>
              </span>
              <span className="ap-step-pill" role="listitem">
                <span className="ap-step-num" aria-hidden="true">3</span>
                <span>Paste &amp; connect</span>
              </span>
            </div>
            {conn?.lastProbeError && !error ? <Banner tone="warn">Last test: {conn.lastProbeError}</Banner> : null}
            <input
              type="url"
              aria-label="Your Activepieces MCP endpoint URL"
              placeholder="http://127.0.0.1:8080/api/v1/mcp/…"
              value={mcpUrlDraft}
              onChange={(e) => setMcpUrlDraft(e.target.value)}
            />
            <input
              type="password"
              aria-label="Activepieces MCP Bearer token (optional, write-only)"
              placeholder={
                conn?.hasToken ? 'Token saved (leave blank to keep)' : 'Optional Bearer token (write-only)'
              }
              value={tokenDraft}
              onChange={(e) => setTokenDraft(e.target.value)}
              autoComplete="off"
            />
            <ButtonGroup>
              <button
                type="button"
                className="primary"
                disabled={busy !== null || mcpUrlDraft.trim().length === 0}
                onClick={() => void handleSaveConnection()}
              >
                {busy === 'conn' || busy === 'probe' ? 'Connecting…' : conn?.configured ? 'Save and test' : 'Connect'}
              </button>
              {conn?.configured ? (
                <>
                  <button
                    type="button"
                    className="ghost danger"
                    disabled={busy !== null}
                    onClick={() => void handleDisconnect()}
                  >
                    Disconnect
                  </button>
                </>
              ) : null}
            </ButtonGroup>

            {conn?.tools && conn.tools.length > 0 ? (
              <div className="settings-stack-sm">
                <div className="muted small">
                  <strong>Read only ({readTools.length}):</strong>{' '}
                  {readTools.length > 0 ? readTools.map((t) => t.name).join(', ') : 'none'}
                </div>
                <div className="muted small">
                  <strong>Write / action ({writeTools.length}):</strong>{' '}
                  {writeTools.length > 0 ? writeTools.map((t) => t.name).join(', ') : 'none'}
                </div>
              </div>
            ) : null}
          </div>
        </>
      )}
    </SectionCard>
  )
}
