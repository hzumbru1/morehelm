import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { OrgGovernancePolicy, SiemDeliveryStats } from '@morehelm/shared'
import {
  errorMessage,
  getDeviceProviders,
  getOrgGovernance,
  archiveOrgRetention,
  getSiemDelivery,
  getSsoReadiness,
  listDevices,
  updateOrgGovernance,
} from '../api.js'
import type { OrgGovernancePatch, SsoReadiness } from '../api.js'
import { Banner, ButtonGroup, SectionCard, Switch } from '../ui/index.js'
import { Hint } from './Hint.js'

function parseModelList(raw: string): string[] | null {
  const items = raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean)
  return items.length > 0 ? Array.from(new Set(items)) : null
}

/**
 * Org Governance Pack admin panel:
 * mandatory org instructions, feature toggles, allowed models, per-user token
 * cap, conversation retention (cold archival), and SIEM audit webhook delivery.
 */
export function OrgGovernancePanel({ refreshKey = 0 }: { refreshKey?: number }) {
  const [policy, setPolicy] = useState<OrgGovernancePolicy | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [mandatoryInstructions, setMandatoryInstructions] = useState('')
  const [allowComputerUse, setAllowComputerUse] = useState(true)
  const [allowEphemeralChats, setAllowEphemeralChats] = useState(true)
  const [allowOrgArtifactLinks, setAllowOrgArtifactLinks] = useState(true)
  const [requireSsoLogin, setRequireSsoLogin] = useState(false)
  const [requireSandboxedDevices, setRequireSandboxedDevices] = useState(false)
  const [allowAutoApproveUnsandboxed, setAllowAutoApproveUnsandboxed] = useState(true)
  const [allowedModelsText, setAllowedModelsText] = useState('')
  const [blockedModelsText, setBlockedModelsText] = useState('')
  const [discoveredProviders, setDiscoveredProviders] = useState<
    Array<{ id: string; name: string; count: number }>
  >([])
  const [perUserLimitText, setPerUserLimitText] = useState('')
  const [retentionDaysText, setRetentionDaysText] = useState('')
  const [siemWebhookUrl, setSiemWebhookUrl] = useState('')
  const [siemWebhookSecret, setSiemWebhookSecret] = useState('')
  const [clearSiemSecret, setClearSiemSecret] = useState(false)
  const [ssoReadiness, setSsoReadiness] = useState<SsoReadiness | null>(null)
  const [siemDelivery, setSiemDelivery] = useState<SiemDeliveryStats | null>(null)

  function hydrate(next: OrgGovernancePolicy) {
    setPolicy(next)
    setMandatoryInstructions(next.mandatoryInstructions)
    setAllowComputerUse(next.allowComputerUse)
    setAllowEphemeralChats(next.allowEphemeralChats)
    setAllowOrgArtifactLinks(next.allowOrgArtifactLinks)
    setRequireSsoLogin(next.requireSsoLogin)
    setRequireSandboxedDevices(next.requireSandboxedDevices ?? false)
    setAllowAutoApproveUnsandboxed(next.allowAutoApproveUnsandboxed ?? true)
    setAllowedModelsText(next.allowedModels ? next.allowedModels.join(', ') : '')
    setBlockedModelsText(next.blockedModels ? next.blockedModels.join(', ') : '')
    setPerUserLimitText(
      next.perUserMonthlyTokenLimit !== null ? String(next.perUserMonthlyTokenLimit) : '',
    )
    setRetentionDaysText(
      next.conversationRetentionDays !== null ? String(next.conversationRetentionDays) : '',
    )
    setSiemWebhookUrl(next.siemWebhookUrl ?? '')
    setSiemWebhookSecret('')
    setClearSiemSecret(false)
  }

  async function reload() {
    setLoading(true)
    setError('')
    try {
      const next = await getOrgGovernance()
      hydrate(next)
      // Best-effort: an older hub has no readiness route, and the save
      // still refuses with the same list, so a failure here only costs
      // the admin the advance warning.
      setSsoReadiness(await getSsoReadiness().catch(() => null))
      // Best-effort: delivery health shouldn't block editing the policy.
      setSiemDelivery(await getSiemDelivery().catch(() => null))
      // Best-effort provider discovery so admins can one-click disable noisy providers (e.g. opencode/*).
      void listDevices()
        .then(async (devs) => {
          const connected = devs.filter((d) => !d.disconnectedAt).slice(0, 3)
          const catalogs = await Promise.all(
            connected.map((d) =>
              getDeviceProviders(d.id, undefined, undefined, { includeBlocked: true }).catch(
                () => null,
              ),
            ),
          )
          const byId = new Map<string, { id: string; name: string; models: Set<string> }>()
          for (const cat of catalogs) {
            if (!cat) continue
            for (const p of cat.providers) {
              if (!p.id || p.models.length === 0) continue
              const cur = byId.get(p.id) ?? { id: p.id, name: p.name || p.id, models: new Set() }
              for (const m of p.models) cur.models.add(m.id)
              byId.set(p.id, cur)
            }
          }
          setDiscoveredProviders(
            Array.from(byId.values())
              .map((p) => ({ id: p.id, name: p.name, count: p.models.size }))
              .sort((a, b) => a.name.localeCompare(b.name)),
          )
        })
        .catch(() => {})
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reload()
  }, [refreshKey])

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      let perUserLimit: number | null = null
      if (perUserLimitText.trim()) {
        const parsed = Number.parseInt(perUserLimitText.trim(), 10)
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new Error('Per-user monthly token limit must be a positive integer or blank.')
        }
        perUserLimit = parsed
      }

      let retentionDays: number | null = null
      if (retentionDaysText.trim()) {
        const parsed = Number.parseInt(retentionDaysText.trim(), 10)
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
          throw new Error('Conversation retention must be between 1 and 3650 days, or blank.')
        }
        retentionDays = parsed
      }

      const patch: OrgGovernancePatch = {
        mandatoryInstructions,
        allowComputerUse,
        allowEphemeralChats,
        allowOrgArtifactLinks,
        requireSsoLogin,
        requireSandboxedDevices,
        allowAutoApproveUnsandboxed,
        allowedModels: parseModelList(allowedModelsText),
        blockedModels: parseModelList(blockedModelsText),
        perUserMonthlyTokenLimit: perUserLimit,
        conversationRetentionDays: retentionDays,
        siemWebhookUrl: siemWebhookUrl.trim() ? siemWebhookUrl.trim() : null,
      }
      if (clearSiemSecret) {
        patch.siemWebhookSecret = null
      } else if (siemWebhookSecret.trim()) {
        patch.siemWebhookSecret = siemWebhookSecret.trim()
      }

      const updated = await updateOrgGovernance(patch)
      if (updated.currentSessionRevoked) {
        // This browser signed in with a password, so requiring SSO
        // signed it out with everybody else. Go to the sign-in page,
        // which explains why, instead of sitting in an app whose every
        // call now fails.
        window.location.assign('/?sso_required=1')
        return
      }
      hydrate(updated)
      window.dispatchEvent(new CustomEvent('morehelm:governance-changed', { detail: updated }))
      setSsoReadiness(await getSsoReadiness().catch(() => null))
      // A repointed or cleared webhook drops its old backlog on save,
      // so the delivery line has to be re-read or it keeps describing
      // a queue that no longer exists.
      setSiemDelivery(await getSiemDelivery().catch(() => null))
      // Best-effort provider discovery so admins can one-click disable noisy providers (e.g. opencode/*).
      void listDevices()
        .then(async (devs) => {
          const connected = devs.filter((d) => !d.disconnectedAt).slice(0, 3)
          const catalogs = await Promise.all(
            connected.map((d) =>
              getDeviceProviders(d.id, undefined, undefined, { includeBlocked: true }).catch(
                () => null,
              ),
            ),
          )
          const byId = new Map<string, { id: string; name: string; models: Set<string> }>()
          for (const cat of catalogs) {
            if (!cat) continue
            for (const p of cat.providers) {
              if (!p.id || p.models.length === 0) continue
              const cur = byId.get(p.id) ?? { id: p.id, name: p.name || p.id, models: new Set() }
              for (const m of p.models) cur.models.add(m.id)
              byId.set(p.id, cur)
            }
          }
          setDiscoveredProviders(
            Array.from(byId.values())
              .map((p) => ({ id: p.id, name: p.name, count: p.models.size }))
              .sort((a, b) => a.name.localeCompare(b.name)),
          )
        })
        .catch(() => {})
      setNotice(
        updated.ssoSessionsRevoked
          ? `Saved workspace governance policy. Single sign-on is now required, and ${updated.ssoSessionsRevoked} password session${updated.ssoSessionsRevoked === 1 ? ' was' : 's were'} signed out.`
          : 'Saved workspace governance policy.',
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function handleArchiveNow() {
    if (archiving) return
    setArchiving(true)
    setError('')
    setNotice('')
    try {
      const result = await archiveOrgRetention()
      setNotice(
        result.archivedConversations === 0
          ? 'No conversations have been inactive long enough to compress.'
          : `Archived and compressed ${result.archivedConversations} inactive conversation${result.archivedConversations === 1 ? '' : 's'}. Nothing was deleted; opening one restores it.`,
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setArchiving(false)
    }
  }

  if (loading && !policy) {
    return <p className="muted small settings-zero-margin">Loading governance policy…</p>
  }

  return (
    <SectionCard
      id="workspace-governance"
      title="Workspace governance & guardrails"
      description="Server-enforced policies for every workspace member."
    >
      <form className="settings-stack" onSubmit={handleSave}>
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {notice ? <Banner tone="ok">{notice}</Banner> : null}

        <div className="field">
          <label htmlFor="governance-mandatory-instructions">
            Mandatory org instructions (non-overridable)
          </label>
          <span className="muted small">
            Prepended automatically to every standard and ephemeral conversation prompt in this
            workspace. Leave blank to disable.
          </span>
          <textarea
            id="governance-mandatory-instructions"
            rows={4}
            value={mandatoryInstructions}
            onChange={(e) => setMandatoryInstructions(e.target.value)}
            placeholder="Example: Never include customer PII or production credentials in outputs or external requests."
            maxLength={8000}
          />
        </div>

        <fieldset className="settings-fieldset">
          <legend>Feature controls</legend>
          <Switch
            checked={allowComputerUse}
            onCheckedChange={setAllowComputerUse}
            label="Allow desktop Computer Use mode in chats"
          />
          <Switch
            checked={allowEphemeralChats}
            onCheckedChange={setAllowEphemeralChats}
            label="Allow ephemeral / temporary conversations"
          />
          <Switch
            checked={allowOrgArtifactLinks}
            onCheckedChange={setAllowOrgArtifactLinks}
            label="Allow org-internal shareable artifact links"
          />
          <Switch
            checked={requireSsoLogin}
            onCheckedChange={setRequireSsoLogin}
            label="Require SSO login (disable password login for this workspace)"
          />
          {ssoReadiness && !policy?.requireSsoLogin ? (
            <SsoReadinessNote readiness={ssoReadiness} armed={requireSsoLogin} />
          ) : null}
          <Switch
            checked={requireSandboxedDevices}
            onCheckedChange={setRequireSandboxedDevices}
            label="Require sandboxed devices"
            description="Block chats on computers marked Whole computer in Devices. Members must limit agents to one folder first."
          />
          <Switch
            checked={allowAutoApproveUnsandboxed}
            onCheckedChange={setAllowAutoApproveUnsandboxed}
            label="Allow auto-approve on unsandboxed devices"
            description="When disabled, Auto (all) conversations ask for approval on computers marked Whole computer in Devices."
          />
        </fieldset>

        <div className="field">
          <label htmlFor="governance-blocked-models">Disabled models &amp; providers</label>
          <span className="muted small">
            Comma- or newline-separated model IDs or provider wildcards (e.g.{' '}
            <code>opencode/*</code>, <code>ollama-cloud/*</code>). Disabled models are hidden from
            the chat picker and rejected by the hub.
          </span>
          <input
            id="governance-blocked-models"
            type="text"
            value={blockedModelsText}
            onChange={(e) => setBlockedModelsText(e.target.value)}
            placeholder="None disabled (e.g. opencode/*)"
          />
          {(() => {
            const activeRules = new Set(parseModelList(blockedModelsText) ?? [])
            const quickTargets = [
              { rule: 'opencode/*', label: 'OpenCode built-in / free (opencode/*)' },
              ...discoveredProviders
                .filter((p) => p.id !== 'opencode')
                .map((p) => ({
                  rule: `${p.id}/*`,
                  label: `${p.name} (${p.count})`,
                })),
            ]
            const toggleRule = (rule: string) => {
              const next = new Set(parseModelList(blockedModelsText) ?? [])
              if (next.has(rule)) next.delete(rule)
              else next.add(rule)
              setBlockedModelsText(Array.from(next).join(', '))
            }
            return (
              <div className="governance-model-chips" aria-label="Quick-disable provider rules">
                {quickTargets.map((item) => {
                  const blocked = activeRules.has(item.rule)
                  return (
                    <button
                      key={item.rule}
                      type="button"
                      aria-pressed={blocked}
                      className={
                        blocked ? 'governance-model-chip active' : 'governance-model-chip'
                      }
                      onClick={() => toggleRule(item.rule)}
                    >
                      {blocked ? `Disabled: ${item.label}` : `Disable ${item.label}`}
                    </button>
                  )
                })}
              </div>
            )
          })()}
        </div>

        <div className="field">
          <label htmlFor="governance-allowed-models">Allowed models</label>
          <span className="muted small">
            Comma- or newline-separated model IDs or provider wildcards (e.g.{' '}
            <code>anthropic/*</code>, <code>anthropic/claude-sonnet-4</code>). Leave blank to allow
            any model that is not disabled above.
          </span>
          <input
            id="governance-allowed-models"
            type="text"
            value={allowedModelsText}
            onChange={(e) => setAllowedModelsText(e.target.value)}
            placeholder="All non-disabled models allowed"
          />
        </div>

        <div className="governance-limits-grid">
          <div className="field">
            <label htmlFor="governance-per-user-limit">Per-user monthly token limit</label>
            <span className="muted small">
              Blank = unlimited (subject to workspace quota). When set, each member runs one active
              turn at a time so usage is recorded before the next turn.
            </span>
            <input
              id="governance-per-user-limit"
              type="number"
              min={1}
              step={1}
              value={perUserLimitText}
              onChange={(e) => setPerUserLimitText(e.target.value)}
              placeholder="Unlimited"
            />
          </div>

          <div id="workspace-retention" className="field">
            <label htmlFor="governance-retention-days">
              Compress inactive conversations after (days)
            </label>
            <span className="muted small settings-inline-row">
              <span>1–3650 days · never deletes chats or artifacts.</span>
              <Hint text="Off by default. Inactive conversations older than this window are archived and gzip-compressed daily. Artifacts and cross-chat memories stay intact, compressed chats remain listed by title, and opening one restores it completely." />
            </span>
            <input
              id="governance-retention-days"
              type="number"
              min={1}
              max={3650}
              step={1}
              value={retentionDaysText}
              onChange={(e) => setRetentionDaysText(e.target.value)}
              placeholder="Off"
            />
          </div>
        </div>

        <fieldset id="workspace-siem" className="settings-fieldset">
          <legend>SIEM audit webhook</legend>
          <div className="muted small settings-inline-row">
            <span>Durable outbox with ordered retry and HMAC signing.</span>
            <Hint text="Point this to an organization SIEM collector. Audit events wait in a durable 500-event outbox across outages and hub restarts with rate-limited backoff. Events queued under a signing secret are never sent unsigned." />
          </div>
          <div className="field">
            <label htmlFor="governance-siem-url">Webhook URL (HTTP/HTTPS)</label>
            <input
              id="governance-siem-url"
              type="url"
              value={siemWebhookUrl}
              onChange={(e) => setSiemWebhookUrl(e.target.value)}
              placeholder="https://siem.example.com/ingest/morehelm"
            />
          </div>
          <div className="field">
            <label htmlFor="governance-siem-secret">
              HMAC-SHA256 signing secret{' '}
              {policy?.hasSiemWebhookSecret ? '(configured — leave blank to keep)' : '(optional)'}
            </label>
            <input
              id="governance-siem-secret"
              type="password"
              value={siemWebhookSecret}
              onChange={(e) => {
                setSiemWebhookSecret(e.target.value)
                if (e.target.value) setClearSiemSecret(false)
              }}
              placeholder={
                policy?.hasSiemWebhookSecret ? 'Leave blank to keep existing secret' : 'Optional shared secret'
              }
              autoComplete="new-password"
            />
          </div>
          {siemDelivery ? (
            <p className="muted small settings-zero-margin" role="status">
              Delivery: {siemDelivery.queued} queued
              {siemDelivery.oldestQueuedAt
                ? ` (oldest ${new Date(siemDelivery.oldestQueuedAt).toLocaleString()})`
                : ''}
              {' · '}
              {siemDelivery.droppedCount} dropped
              {siemDelivery.lastFailureAt
                ? ` · last failure ${siemDelivery.lastFailureReason ?? 'unknown'} at ${new Date(siemDelivery.lastFailureAt).toLocaleString()}`
                : ''}
              {siemDelivery.lastSuccessAt
                ? ` · last success ${new Date(siemDelivery.lastSuccessAt).toLocaleString()}`
                : ''}
              . Dropped events are the ones that overflowed the 500-event cap during an outage, or
              whose webhook was repointed or cleared before they landed.
            </p>
          ) : null}
          {policy?.hasSiemWebhookSecret ? (
            <Switch
              checked={clearSiemSecret}
              onCheckedChange={(checked) => {
                setClearSiemSecret(checked)
                if (checked) setSiemWebhookSecret('')
              }}
              label="Clear stored SIEM signing secret on save"
            />
          ) : null}
        </fieldset>

        <ButtonGroup>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save governance policy'}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={archiving || !policy?.conversationRetentionDays}
            onClick={() => void handleArchiveNow()}
            title={
              policy?.conversationRetentionDays
                ? `Archive and compress conversations inactive for more than ${policy.conversationRetentionDays} days. Nothing is deleted, and opening a chat restores it.`
                : 'Save a retention window first — retention is off by default'
            }
          >
            {archiving ? 'Compressing…' : 'Compress inactive conversations now'}
          </button>
          {policy?.updatedAt ? (
            <span className="muted small settings-right-meta">
              Last updated {new Date(policy.updatedAt).toLocaleString()}
            </span>
          ) : null}
        </ButtonGroup>
      </form>
    </SectionCard>
  )
}

/**
 * What requiring SSO would do, shown beside the toggle rather than
 * after the save. The server refuses the save while anybody would lose their
 * way in, and this is the same list.
 */
function SsoReadinessNote({ readiness, armed }: { readiness: SsoReadiness; armed: boolean }) {
  if (!readiness.configured) {
    return (
      <p className="muted small settings-zero-margin">
        Single sign-on isn&apos;t configured on this hub yet, so this can&apos;t be turned on.
      </p>
    )
  }
  const blocked = readiness.blockedMembers
  if (blocked.length > 0) {
    return (
      <Banner tone="danger">
        <div className="settings-stack-sm">
          <span>
            This can&apos;t be turned on yet: {blocked.length} member
            {blocked.length === 1 ? '' : 's'} would have no way to sign in. Members with a
            password link their identity provider account in Account settings while their
            password still works.
          </span>
          <span className="small">
            {blocked
              .map(
                (m) =>
                  `${m.email}${m.reason === 'other_issuer' ? ' (bound to a different issuer — needs an administrator)' : ''}`,
              )
              .join(', ')}
          </span>
        </div>
      </Banner>
    )
  }
  if (!armed) {
    return (
      <p className="muted small settings-zero-margin">
        Everyone in this workspace can sign in through the identity provider, so this is safe
        to turn on.
      </p>
    )
  }
  return (
    <Banner tone="warn">
      <div className="settings-stack-sm">
        <span>
          Saving this signs out {readiness.sessionsToRevoke} password session
          {readiness.sessionsToRevoke === 1 ? '' : 's'} right away, including yours if you
          signed in with a password. Everyone can sign back in through the identity provider.
        </span>
        {readiness.pendingPasswordInvites > 0 ? (
          <span className="small">
            {readiness.pendingPasswordInvites} pending password invite
            {readiness.pendingPasswordInvites === 1 ? '' : 's'} will stop being acceptable while
            this is on. Provision those people through your identity provider instead.
          </span>
        ) : null}
      </div>
    </Banner>
  )
}
