import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  Device,
  DeviceAccessLevel,
  DeviceActivityEntry,
  DeviceGrant,
  DeviceGrantEndReason,
  DeviceGrantRequest,
  DeviceSharingDisclosure,
} from '@overseeker/shared'
import {
  createDeviceGrant,
  errorMessage,
  getDeviceActivity,
  getDeviceSharingDisclosure,
  getTotpStatus,
  listDeviceGrants,
  listMembers,
  resolveDeviceGrantRequest,
  revokeDeviceGrant,
  setDeviceRequestable,
  updateDeviceGrant,
} from '../api.js'
import type { AccountTotpStatus, Member } from '../api.js'
import { Banner, EmptyState, Tabs, TabsContent, TabsList, TabsTrigger, Tag } from '../ui/index.js'

interface DeviceSharingProps {
  device: Device
  currentUserId?: string
  onClose: () => void
  onChanged?: () => void
}

type SharingTab = 'access' | 'requests' | 'activity'
type ExpiryPreset = '24h' | '7d' | '30d' | 'custom'

const LEVEL_LABELS: Record<DeviceAccessLevel, string> = {
  read: 'Look',
  full: 'Full use',
}

const END_REASON_LABELS: Record<DeviceGrantEndReason, string> = {
  revoked: 'revoked',
  expired: 'expired',
  downgraded: 'downgraded',
  offboarded: 'offboarded',
  device_disconnected: 'device_disconnected',
  device_deleted: 'device_deleted',
}

function presetExpiryIso(preset: '24h' | '7d' | '30d'): string {
  const hours = preset === '24h' ? 24 : preset === '7d' ? 24 * 7 : 24 * 30
  return new Date(Date.now() + hours * 3_600_000).toISOString()
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatMetadata(meta: Record<string, unknown> | null): string {
  if (!meta) return ''
  const entries = Object.entries(meta).filter(([, value]) => value !== undefined && value !== null)
  if (entries.length === 0) return ''
  return entries
    .map(([key, value]) => {
      const rendered = typeof value === 'string' ? value : JSON.stringify(value)
      return `${key}: ${rendered}`
    })
    .join(' · ')
}

export function DeviceSharing({
  device,
  currentUserId,
  onClose,
  onChanged,
}: DeviceSharingProps) {
  const [tab, setTab] = useState<SharingTab>('access')
  const [grants, setGrants] = useState<DeviceGrant[]>([])
  const [requests, setRequests] = useState<DeviceGrantRequest[]>([])
  const [members, setMembers] = useState<Member[]>([])
  const [membersError, setMembersError] = useState('')
  const [totpStatus, setTotpStatus] = useState<AccountTotpStatus | null>(null)
  const [totpStatusError, setTotpStatusError] = useState('')
  const [requestable, setRequestable] = useState<boolean>(Boolean(device.requestable))
  const [requestableBusy, setRequestableBusy] = useState(false)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [actionBusyId, setActionBusyId] = useState<string | null>(null)

  // Activity tab state
  const [activity, setActivity] = useState<DeviceActivityEntry[]>([])
  const [activityLoaded, setActivityLoaded] = useState(false)
  const [activityLoading, setActivityLoading] = useState(false)
  const [activityError, setActivityError] = useState('')

  // Disclosure state (fetched when Full use is selected or approving a Full use request)
  const [disclosure, setDisclosure] = useState<DeviceSharingDisclosure | null>(null)
  const [disclosureLoading, setDisclosureLoading] = useState(false)
  const [disclosureError, setDisclosureError] = useState('')
  const disclosureAttemptedRef = useRef(false)

  // Grant form state
  const [granteeUserId, setGranteeUserId] = useState('')
  const [level, setLevel] = useState<DeviceAccessLevel>('read')
  const [reason, setReason] = useState('')
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('24h')
  const [customExpiry, setCustomExpiry] = useState(() => presetExpiryIso('24h'))
  const [password, setPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [grantBusy, setGrantBusy] = useState(false)
  const [grantError, setGrantError] = useState('')

  // Inline approval state for Full use requests
  const [approvingReq, setApprovingReq] = useState<DeviceGrantRequest | null>(null)
  const [approveExpiry, setApproveExpiry] = useState('')
  const [approvePassword, setApprovePassword] = useState('')
  const [approveTotpCode, setApproveTotpCode] = useState('')
  const [approveError, setApproveError] = useState('')

  useEffect(() => {
    setRequestable(Boolean(device.requestable))
  }, [device.requestable])

  useEffect(() => {
    disclosureAttemptedRef.current = false
    setDisclosure(null)
    setDisclosureError('')
  }, [device.id])

  const loadGrantsAndMembers = useCallback(async () => {
    setLoading(true)
    setError('')
    setMembersError('')
    setTotpStatusError('')
    try {
      let nextMembersError = ''
      let nextTotpStatusError = ''
      const [grantsRes, membersRes, totpRes] = await Promise.all([
        listDeviceGrants(device.id),
        listMembers().catch((err: unknown) => {
          nextMembersError = errorMessage(err)
          return [] as Member[]
        }),
        getTotpStatus().catch((err: unknown) => {
          nextTotpStatusError = errorMessage(err)
          return null
        }),
      ])
      setGrants(grantsRes.grants)
      setRequests(grantsRes.requests)
      setRequestable(grantsRes.requestable)
      setMembers(membersRes.filter((m) => m.userId !== currentUserId))
      setMembersError(nextMembersError)
      setTotpStatus(totpRes)
      setTotpStatusError(nextTotpStatusError)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [device.id, currentUserId])

  useEffect(() => {
    void loadGrantsAndMembers()
  }, [loadGrantsAndMembers])

  const loadDisclosure = useCallback(async (force = false) => {
    if (disclosureLoading) return
    if (!force && (disclosure || disclosureAttemptedRef.current)) return
    disclosureAttemptedRef.current = true
    setDisclosureLoading(true)
    setDisclosureError('')
    try {
      const data = await getDeviceSharingDisclosure(device.id)
      setDisclosure(data)
    } catch (err) {
      setDisclosureError(errorMessage(err))
    } finally {
      setDisclosureLoading(false)
    }
  }, [device.id, disclosure, disclosureLoading])

  useEffect(() => {
    if (level === 'full' || approvingReq?.requestedLevel === 'full') {
      void loadDisclosure()
    }
  }, [level, approvingReq, loadDisclosure])

  const loadActivity = useCallback(async () => {
    setActivityLoading(true)
    setActivityError('')
    try {
      const res = await getDeviceActivity(device.id)
      setActivity(res.entries)
      setActivityLoaded(true)
    } catch (err) {
      setActivityError(errorMessage(err))
    } finally {
      setActivityLoading(false)
    }
  }, [device.id])

  useEffect(() => {
    if (tab === 'activity' && !activityLoaded && !activityLoading) {
      void loadActivity()
    }
  }, [tab, activityLoaded, activityLoading, loadActivity])

  async function handleToggleRequestable() {
    if (requestableBusy) return
    const next = !requestable
    setRequestableBusy(true)
    setError('')
    try {
      const res = await setDeviceRequestable(device.id, next)
      setRequestable(res.requestable)
      onChanged?.()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setRequestableBusy(false)
    }
  }

  async function handleCreateGrant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (grantBusy) return
    const trimmedReason = reason.trim()
    if (!granteeUserId) {
      setGrantError('Select a workspace member.')
      return
    }
    if (!trimmedReason) {
      setGrantError('Enter a written reason for granting access.')
      return
    }

    let expiresAt: string
    if (expiryPreset === 'custom') {
      const parsed = new Date(customExpiry.trim())
      if (!customExpiry.trim() || Number.isNaN(parsed.getTime())) {
        setGrantError('Enter a valid ISO expiry date/time.')
        return
      }
      expiresAt = parsed.toISOString()
    } else {
      expiresAt = presetExpiryIso(expiryPreset)
    }

    if (level === 'full' && !totpStatusError && !totpStatus?.ssoOnly && !password) {
      setGrantError('Enter your current password to grant Full use.')
      return
    }

    setGrantBusy(true)
    setGrantError('')
    try {
      await createDeviceGrant(device.id, {
        granteeUserId,
        level,
        reason: trimmedReason,
        expiresAt,
        password: level === 'full' && password ? password : undefined,
        totpCode: level === 'full' && totpCode.trim() ? totpCode.trim() : undefined,
      })
      setGranteeUserId('')
      setReason('')
      setLevel('read')
      setExpiryPreset('24h')
      setActivityLoaded(false)
      await loadGrantsAndMembers()
      onChanged?.()
    } catch (err) {
      setGrantError(errorMessage(err))
    } finally {
      setPassword('')
      setTotpCode('')
      setGrantBusy(false)
    }
  }

  async function handleRevoke(grant: DeviceGrant) {
    if (actionBusyId !== null) return
    setActionBusyId(grant.id)
    setError('')
    try {
      await revokeDeviceGrant(device.id, grant.id)
      setActivityLoaded(false)
      await loadGrantsAndMembers()
      onChanged?.()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setActionBusyId(null)
    }
  }

  async function handleDowngrade(grant: DeviceGrant) {
    if (actionBusyId !== null) return
    setActionBusyId(grant.id)
    setError('')
    try {
      await updateDeviceGrant(device.id, grant.id, { level: 'read' })
      setActivityLoaded(false)
      await loadGrantsAndMembers()
      onChanged?.()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setActionBusyId(null)
    }
  }

  function startApproveRequest(req: DeviceGrantRequest) {
    if (req.requestedLevel === 'full') {
      setApprovingReq(req)
      setApproveExpiry(
        new Date(Date.now() + req.requestedDurationHours * 3_600_000).toISOString(),
      )
      setApprovePassword('')
      setApproveTotpCode('')
      setApproveError('')
    } else {
      void handleResolveRequest(req, 'approve')
    }
  }

  async function handleResolveRequest(
    req: DeviceGrantRequest,
    decision: 'approve' | 'deny',
    opts?: { expiresAt?: string; password?: string; totpCode?: string },
  ) {
    if (actionBusyId !== null) return
    setActionBusyId(req.id)
    setError('')
    setApproveError('')
    try {
      await resolveDeviceGrantRequest(device.id, req.id, {
        decision,
        expiresAt: opts?.expiresAt,
        password: opts?.password,
        totpCode: opts?.totpCode,
      })
      setApprovingReq(null)
      setActivityLoaded(false)
      await loadGrantsAndMembers()
      onChanged?.()
    } catch (err) {
      const msg = errorMessage(err)
      if (approvingReq?.id === req.id) setApproveError(msg)
      else setError(msg)
    } finally {
      setApprovePassword('')
      setApproveTotpCode('')
      setActionBusyId(null)
    }
  }

  async function handleConfirmFullApprove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!approvingReq) return
    const parsed = new Date(approveExpiry.trim())
    if (!approveExpiry.trim() || Number.isNaN(parsed.getTime())) {
      setApproveError('Enter a valid ISO expiry date/time.')
      return
    }
    if (!totpStatusError && !totpStatus?.ssoOnly && !approvePassword) {
      setApproveError('Enter your current password to approve Full use.')
      return
    }
    await handleResolveRequest(approvingReq, 'approve', {
      expiresAt: parsed.toISOString(),
      password: approvePassword || undefined,
      totpCode: approveTotpCode.trim() || undefined,
    })
  }

  const activeGrants = grants.filter((g) => !g.endedAt)
  const endedGrants = grants.filter((g) => Boolean(g.endedAt))
  const pendingRequests = requests.filter((r) => r.status === 'pending')

  return (
    <div
      className="device-sharing-panel"
      role="region"
      aria-label={`Sharing settings for ${device.name}`}
    >
      <div className="device-sharing-head">
        <div>
          <strong className="device-sharing-title">Sharing: {device.name}</strong>
          <p className="muted small device-sharing-sub">
            Grant temporary access, review requests, and inspect device activity.
          </p>
        </div>
        <button type="button" className="ghost small" onClick={onClose}>
          Close
        </button>
      </div>

      {/* Requestable toggle */}
      <label
        className={
          requestableBusy
            ? 'device-sharing-toggle device-sharing-toggle-busy'
            : 'device-sharing-toggle'
        }
      >
        <input
          type="checkbox"
          checked={requestable}
          disabled={requestableBusy}
          onChange={() => void handleToggleRequestable()}
        />
        <span>Allow workspace members to request access</span>
      </label>

      {/* Tabs */}
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as SharingTab)}
        className="device-sharing-tabs"
      >
        <TabsList aria-label="Device sharing sections">
          <TabsTrigger value="access">Access ({activeGrants.length})</TabsTrigger>
          <TabsTrigger value="requests">
            Requests{pendingRequests.length > 0 ? ` (${pendingRequests.length})` : ''}
          </TabsTrigger>
          <TabsTrigger value="activity">Activity</TabsTrigger>
        </TabsList>

        {error ? (
          <Banner tone="danger" role="alert" className="device-sharing-banner">
            {error}
          </Banner>
        ) : null}

        <TabsContent value="access" className="device-sharing-tab-body">
          {loading ? (
            <p className="muted small">Loading sharing details…</p>
          ) : (
            <div className="stack device-sharing-section">
              {/* Grant Form */}
              <form
                className="stack device-sharing-card"
                onSubmit={(event) => void handleCreateGrant(event)}
              >
                <strong className="device-subhead">Grant access</strong>

                <div className="field">
                  <label htmlFor={`grant-member-${device.id}`}>Member</label>
                  <select
                    id={`grant-member-${device.id}`}
                    value={granteeUserId}
                    onChange={(e) => {
                      setGranteeUserId(e.target.value)
                      setGrantError('')
                    }}
                  >
                    <option value="">Select a workspace member…</option>
                    {members.map((member) => (
                      <option key={member.userId} value={member.userId}>
                        {member.name} ({member.email})
                      </option>
                    ))}
                  </select>
                  {membersError ? (
                    <span className="error small" role="alert">
                      Could not load workspace members: {membersError}
                    </span>
                  ) : null}
                </div>

                <div className="field">
                  <label htmlFor={`grant-level-${device.id}`}>Access level</label>
                  <select
                    id={`grant-level-${device.id}`}
                    value={level}
                    onChange={(e) => {
                      setLevel(e.target.value as DeviceAccessLevel)
                      setGrantError('')
                    }}
                  >
                    <option value="read">Look (read-only files, git status, diffs)</option>
                    <option value="full">Full use (terminal, agent, edits, credentials)</option>
                  </select>
                  {membersError ? (
                    <span className="error small" role="alert">
                      Could not load workspace members: {membersError}
                    </span>
                  ) : null}
                </div>

                {level === 'read' ? (
                  <Banner tone="warn" role="status">
                    <strong>Look warning:</strong> Look lets this person browse and read files,
                    directories, git status, and diffs through the hub — including SSH keys, config
                    files, credentials, and sign-ins stored on this machine. Copying a credential
                    outlasts grant expiry or revocation.
                  </Banner>
                ) : (
                  <Banner tone="danger" role="alert">
                    <strong className="device-sharing-alert-title">
                      Full use is the same as sitting at this machine signed in as you.
                    </strong>
                    <DisclosureSummary
                      disclosure={disclosure}
                      loading={disclosureLoading}
                      error={disclosureError}
                      onRetry={() => void loadDisclosure(true)}
                    />
                  </Banner>
                )}

                <div className="field">
                  <label htmlFor={`grant-reason-${device.id}`}>Written reason (required)</label>
                  <input
                    id={`grant-reason-${device.id}`}
                    placeholder="e.g. Debugging CI build failure for PR #412"
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value)
                      setGrantError('')
                    }}
                  />
                </div>

                <div className="field">
                  <label htmlFor={`grant-expiry-${device.id}`}>Expires</label>
                  <div className="device-inline-actions">
                    {(['24h', '7d', '30d', 'custom'] as ExpiryPreset[]).map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={expiryPreset === preset ? 'primary small' : 'ghost small'}
                        onClick={() => {
                          setExpiryPreset(preset)
                          if (preset !== 'custom') setCustomExpiry(presetExpiryIso(preset))
                          setGrantError('')
                        }}
                      >
                        {preset === 'custom' ? 'Custom ISO' : preset}
                      </button>
                    ))}
                  </div>
                  {expiryPreset === 'custom' ? (
                    <input
                      id={`grant-expiry-${device.id}`}
                      value={customExpiry}
                      placeholder="2026-01-15T12:00:00.000Z"
                      className="device-sharing-mono-input"
                      onChange={(e) => {
                        setCustomExpiry(e.target.value)
                        setGrantError('')
                      }}
                    />
                  ) : null}
                </div>

                {level === 'full' ? (
                  <div className="stack device-sharing-reauth">
                    {totpStatusError ? (
                      <p className="muted small device-sharing-copy" role="alert">
                        Could not check 2FA/SSO status ({totpStatusError}). Enter your password if your
                        account uses one.
                      </p>
                    ) : null}
                    {totpStatus?.ssoOnly ? (
                      <p className="muted small device-sharing-copy">
                        SSO-only account: the server will verify your recent sign-in.
                      </p>
                    ) : (
                      <div className="field">
                        <label htmlFor={`grant-password-${device.id}`}>
                          Current password
                          {totpStatusError ? ' (if applicable)' : ' (required for Full use)'}
                        </label>
                        <input
                          id={`grant-password-${device.id}`}
                          type="password"
                          autoComplete="current-password"
                          placeholder="Confirm your password"
                          value={password}
                          onChange={(e) => {
                            setPassword(e.target.value)
                            setGrantError('')
                          }}
                        />
                      </div>
                    )}
                    {totpStatus?.enabled || totpStatusError ? (
                      <div className="field">
                        <label htmlFor={`grant-totp-${device.id}`}>
                          Authenticator code
                          {totpStatus?.enabled ? '' : ' (required if 2FA is active)'}
                        </label>
                        <input
                          id={`grant-totp-${device.id}`}
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          placeholder="6-digit code"
                          value={totpCode}
                          onChange={(e) => {
                            setTotpCode(e.target.value)
                            setGrantError('')
                          }}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {grantError ? <Banner tone="danger">{grantError}</Banner> : null}

                <div>
                  <button
                    type="submit"
                    className={level === 'full' ? 'danger small' : 'primary small'}
                    disabled={grantBusy}
                  >
                    {grantBusy
                      ? 'Granting…'
                      : level === 'full'
                        ? 'Grant Full use'
                        : 'Grant Look access'}
                  </button>
                </div>
              </form>

              {/* Active grants */}
              <div>
                <h4 className="device-sharing-group-heading">
                  Active grants ({activeGrants.length})
                </h4>
                {activeGrants.length === 0 ? (
                  <EmptyState
                    title="No active grants"
                    description="No one else currently has access to this device."
                    className="compact-empty"
                  />
                ) : (
                  <ul className="list device-sharing-list">
                    {activeGrants.map((grant) => (
                      <li key={grant.id} className="device-sharing-item">
                        <div className="device-sharing-item-row">
                          <div className="device-sharing-item-main">
                            <strong className="device-sharing-item-name">
                              {grant.granteeName ?? grant.granteeEmail ?? grant.granteeUserId}
                            </strong>
                            {grant.granteeEmail && grant.granteeName ? (
                              <span className="muted small device-sharing-item-email">
                                {grant.granteeEmail}
                              </span>
                            ) : null}
                          </div>
                          <Tag tone={grant.level === 'full' ? 'warn' : 'ok'}>
                            {LEVEL_LABELS[grant.level]}
                          </Tag>
                        </div>
                        <p className="small device-sharing-reason">{grant.reason}</p>
                        <div className="device-sharing-item-row">
                          <span className="muted small">
                            Expires {formatTimestamp(grant.expiresAt)}
                          </span>
                          <div className="device-inline-actions">
                            {grant.level === 'full' ? (
                              <button
                                type="button"
                                className="ghost small"
                                disabled={actionBusyId === grant.id}
                                onClick={() => void handleDowngrade(grant)}
                              >
                                Downgrade to Look
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="ghost danger small"
                              disabled={actionBusyId === grant.id}
                              onClick={() => void handleRevoke(grant)}
                            >
                              {actionBusyId === grant.id ? 'Revoking…' : 'Revoke'}
                            </button>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Historical grants */}
              {endedGrants.length > 0 ? (
                <div>
                  <h4 className="device-sharing-group-heading">
                    Past grants ({endedGrants.length})
                  </h4>
                  <ul className="list device-sharing-list">
                    {endedGrants.map((grant) => (
                      <li key={grant.id} className="device-sharing-item device-sharing-item-ended">
                        <div className="device-sharing-item-row">
                          <strong className="device-sharing-item-name muted">
                            {grant.granteeName ?? grant.granteeEmail ?? grant.granteeUserId}
                          </strong>
                          <div className="device-inline-actions">
                            <Tag tone="neutral">{LEVEL_LABELS[grant.level]}</Tag>
                            <Tag tone="warn">
                              {grant.endReason ? END_REASON_LABELS[grant.endReason] : 'ended'}
                            </Tag>
                          </div>
                        </div>
                        <p className="small muted device-sharing-reason">{grant.reason}</p>
                        <span className="muted small">
                          Ended {grant.endedAt ? formatTimestamp(grant.endedAt) : '—'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          )}
        </TabsContent>

        <TabsContent value="requests" className="device-sharing-tab-body">
          {loading ? (
            <p className="muted small">Loading sharing details…</p>
          ) : (
            <div className="stack device-sharing-section">
              {pendingRequests.length === 0 ? (
                <EmptyState
                  title="No pending requests"
                  description="No pending access requests for this device."
                  className="compact-empty"
                />
              ) : (
                <ul className="list device-sharing-list">
                  {pendingRequests.map((req) => (
                    <li key={req.id} className="device-sharing-item">
                      <div className="device-sharing-item-row">
                        <strong className="device-sharing-item-name">
                          {req.requesterName ?? req.requesterEmail ?? req.requesterUserId}
                        </strong>
                        <Tag tone={req.requestedLevel === 'full' ? 'warn' : 'ok'}>
                          {LEVEL_LABELS[req.requestedLevel]} · {req.requestedDurationHours}h
                        </Tag>
                      </div>
                      <p className="small device-sharing-reason">{req.reason}</p>
                      {req.requestedLevel === 'read' ? (
                        <Banner tone="warn" role="status" className="device-sharing-banner">
                          <strong>Look warning:</strong> Look (read) access lets this person read
                          files including SSH keys, config files, and credentials on this machine.
                          Copying a credential outlasts grant expiry or revocation.
                        </Banner>
                      ) : null}
                      <div className="device-sharing-item-row">
                        <span className="muted small">
                          Requested {formatTimestamp(req.createdAt)}
                        </span>
                        <div className="device-inline-actions">
                          <button
                            type="button"
                            className="primary small"
                            disabled={actionBusyId === req.id}
                            onClick={() => startApproveRequest(req)}
                          >
                            {req.requestedLevel === 'read' ? 'Approve Look' : 'Approve'}
                          </button>
                          <button
                            type="button"
                            className="ghost danger small"
                            disabled={actionBusyId === req.id}
                            onClick={() => void handleResolveRequest(req, 'deny')}
                          >
                            Deny
                          </button>
                        </div>
                      </div>

                      {approvingReq?.id === req.id ? (
                        <form
                          className="stack device-sharing-approve-form"
                          onSubmit={(event) => void handleConfirmFullApprove(event)}
                        >
                          <strong className="device-sharing-danger-title">
                            Full use is the same as sitting at this machine signed in as you.
                          </strong>
                          <div className="device-sharing-danger-copy">
                            <DisclosureSummary
                              disclosure={disclosure}
                              loading={disclosureLoading}
                              error={disclosureError}
                              onRetry={() => void loadDisclosure(true)}
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`approve-expiry-${req.id}`}>Grant expiry (ISO)</label>
                            <input
                              id={`approve-expiry-${req.id}`}
                              value={approveExpiry}
                              className="device-sharing-mono-input"
                              onChange={(e) => {
                                setApproveExpiry(e.target.value)
                                setApproveError('')
                              }}
                            />
                          </div>
                          {totpStatusError ? (
                            <p className="muted small device-sharing-copy" role="alert">
                              Could not check 2FA/SSO status ({totpStatusError}). Enter your
                              password if your account uses one.
                            </p>
                          ) : null}
                          {!totpStatus?.ssoOnly ? (
                            <div className="field">
                              <label htmlFor={`approve-pw-${req.id}`}>
                                Current password{totpStatusError ? ' (if applicable)' : ''}
                              </label>
                              <input
                                id={`approve-pw-${req.id}`}
                                type="password"
                                autoComplete="current-password"
                                value={approvePassword}
                                onChange={(e) => {
                                  setApprovePassword(e.target.value)
                                  setApproveError('')
                                }}
                              />
                            </div>
                          ) : null}
                          {totpStatus?.enabled || totpStatusError ? (
                            <div className="field">
                              <label htmlFor={`approve-totp-${req.id}`}>
                                Authenticator code
                                {totpStatus?.enabled ? '' : ' (required if 2FA is active)'}
                              </label>
                              <input
                                id={`approve-totp-${req.id}`}
                                inputMode="numeric"
                                autoComplete="one-time-code"
                                placeholder="6-digit code"
                                value={approveTotpCode}
                                onChange={(e) => {
                                  setApproveTotpCode(e.target.value)
                                  setApproveError('')
                                }}
                              />
                            </div>
                          ) : null}
                          {approveError ? <Banner tone="danger">{approveError}</Banner> : null}
                          <div className="device-inline-actions">
                            <button
                              type="submit"
                              className="danger small"
                              disabled={actionBusyId === req.id}
                            >
                              Confirm Full use approval
                            </button>
                            <button
                              type="button"
                              className="ghost small"
                              disabled={actionBusyId === req.id}
                              onClick={() => {
                                setApprovingReq(null)
                                setApprovePassword('')
                                setApproveTotpCode('')
                                setApproveError('')
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </TabsContent>

        <TabsContent value="activity" className="device-sharing-tab-body">
          <div className="stack device-sharing-section">
            <div className="device-sharing-activity-bar">
              <button
                type="button"
                className="ghost small"
                disabled={activityLoading}
                onClick={() => void loadActivity()}
              >
                {activityLoading ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
            {activityError ? <Banner tone="danger">{activityError}</Banner> : null}
            {activityLoading && !activityLoaded ? (
              <p className="muted small">Loading activity…</p>
            ) : activity.length === 0 ? (
              <EmptyState
                title="No activity yet"
                description="No recorded activity for this device yet."
                className="compact-empty"
              />
            ) : (
              <ul className="list device-sharing-list">
                {activity.map((entry) => {
                  const metaText = formatMetadata(entry.metadata)
                  return (
                    <li key={entry.id} className="device-sharing-item device-sharing-activity-item">
                      <div className="device-sharing-item-row">
                        <span>
                          <strong>{entry.actorName ?? entry.actorEmail ?? 'System'}</strong>{' '}
                          <code className="device-sharing-code">{entry.action}</code>
                        </span>
                        <span className="muted small">{formatTimestamp(entry.createdAt)}</span>
                      </div>
                      {metaText ? (
                        <div className="muted small device-sharing-activity-meta">{metaText}</div>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  )
}

function DisclosureSummary({
  disclosure,
  loading,
  error,
  onRetry,
}: {
  disclosure: DeviceSharingDisclosure | null
  loading: boolean
  error: string
  onRetry: () => void
}) {
  if (loading) return <span>Loading delivered integrations…</span>
  if (error) {
    return (
      <span>
        Could not load disclosure: {error}{' '}
        <button type="button" className="ghost small" onClick={onRetry}>
          Retry
        </button>
      </span>
    )
  }
  if (!disclosure) return null

  const { deliveredMcpServers, deliveredProviders, localProviders } = disclosure
  const nothing =
    deliveredMcpServers.length === 0 &&
    deliveredProviders.length === 0 &&
    localProviders.length === 0

  if (nothing) {
    return (
      <span>
        No hub-delivered MCP servers or provider credentials are currently on this device. Any
        local files, SSH keys, or sign-ins already on the machine remain accessible.
      </span>
    )
  }

  return (
    <div className="device-sharing-disclosure">
      {deliveredMcpServers.length > 0 ? (
        <div>
          Delivered MCP servers:{' '}
          <strong className="device-sharing-mono">{deliveredMcpServers.join(', ')}</strong>
        </div>
      ) : null}
      {deliveredProviders.length > 0 ? (
        <div>
          Delivered provider credentials:{' '}
          <strong className="device-sharing-mono">{deliveredProviders.join(', ')}</strong>
        </div>
      ) : null}
      {localProviders.length > 0 ? (
        <div>
          Local providers:{' '}
          <strong className="device-sharing-mono">{localProviders.join(', ')}</strong>
        </div>
      ) : null}
      <div className="small device-sharing-disclosure-note">
        Metadata only — no secret values are shown or copied by this panel.
      </div>
    </div>
  )
}
