import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { ScimGroupSummary, ScimTokenSummary } from '@overseeker/shared'
import {
  createScimToken,
  errorMessage,
  listScimGroups,
  listScimTokens,
  revokeScimToken,
  updateScimGroupRole,
} from '../api.js'
import { Banner, ButtonGroup, DataTable, EmptyState, SectionCard, Tag } from '../ui/index.js'
import { ReauthFields } from './ReauthFields.js'

/**
 * SCIM 2.0 Provisioning & Deprovisioning admin panel:
 * - Copyable SCIM 2.0 Base URL for Okta, Microsoft Entra ID, and Google Workspace
 * - Create / copy-once / revoke per-org SCIM bearer tokens
 * - Map SCIM-synced IdP groups to Overseeker workspace roles (`admin` / `member`)
 */
export function ScimProvisioningPanel({ refreshKey = 0 }: { refreshKey?: number }) {
  const [endpointUrl, setEndpointUrl] = useState('')
  const [tokens, setTokens] = useState<ScimTokenSummary[]>([])
  const [groups, setGroups] = useState<ScimGroupSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [newTokenName, setNewTokenName] = useState('')
  const [reauthPassword, setReauthPassword] = useState('')
  const [reauthTotp, setReauthTotp] = useState('')
  const [revealedToken, setRevealedToken] = useState<{ name: string; bearerToken: string } | null>(
    null,
  )

  async function reload() {
    setLoading(true)
    setError('')
    try {
      const [tokRes, grpRes] = await Promise.all([listScimTokens(), listScimGroups()])
      setEndpointUrl(tokRes.endpointUrl)
      setTokens(tokRes.tokens)
      setGroups(grpRes)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reload()
  }, [refreshKey])

  async function handleCopy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      setNotice(`Copied ${label} to clipboard.`)
    } catch {
      setNotice(`Copy failed — select and copy ${label} manually.`)
    }
  }

  async function handleCreateToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const name = newTokenName.trim()
    if (!name) {
      setError('Enter a name for this SCIM token (e.g. "Okta Production").')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const created = await createScimToken(name, { password: reauthPassword, totpCode: reauthTotp })
      setRevealedToken({ name: created.token.name, bearerToken: created.bearerToken })
      setNewTokenName('')
      setReauthPassword('')
      setReauthTotp('')
      setNotice(`Created SCIM token "${created.token.name}". Copy it now — it will not be shown again.`)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleRevoke(token: ScimTokenSummary) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await revokeScimToken(token.id)
      setNotice(`Revoked SCIM token "${token.name}".`)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleMapGroup(group: ScimGroupSummary, rawValue: string) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    const mappedRole = rawValue === 'admin' || rawValue === 'member' ? rawValue : null
    try {
      await updateScimGroupRole(group.id, mappedRole)
      setNotice(
        mappedRole
          ? `Mapped SCIM group "${group.displayName}" to ${mappedRole} and reconciled members.`
          : `Cleared role override for SCIM group "${group.displayName}".`,
      )
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const displayEndpoint =
    endpointUrl ||
    (typeof window !== 'undefined' ? `${window.location.origin}/api/scim/v2` : '/api/scim/v2')

  return (
    <SectionCard
      title="SCIM 2.0 user & group provisioning"
      description="Connect Okta, Microsoft Entra ID, Google Workspace, or any RFC 7643/7644 SCIM 2.0 identity provider to automatically create accounts, sync groups, and immediately revoke sessions when users are deactivated or removed."
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      <div className="settings-subbox">
        <strong className="small">SCIM 2.0 Base URL</strong>
        <div className="settings-inline-row">
          <input
            type="text"
            readOnly
            value={displayEndpoint}
            aria-label="SCIM 2.0 Base URL"
            className="settings-mono-input"
          />
          <button
            type="button"
            className="ghost"
            onClick={() => void handleCopy(displayEndpoint, 'SCIM Base URL')}
          >
            Copy
          </button>
        </div>
        <span className="muted small">
          Authentication mode: <strong>HTTP Header / OAuth Bearer Token</strong>. Supports{' '}
          <code>/Users</code>, <code>/Groups</code>, <code>/ServiceProviderConfig</code>, and{' '}
          <code>application/scim+json</code>.
        </span>
      </div>

      {revealedToken ? (
        <Banner tone="accent">
          <div className="settings-stack-sm">
            <strong className="small">
              New bearer token for “{revealedToken.name}” (shown once)
            </strong>
            <div className="settings-inline-row">
              <input
                type="text"
                readOnly
                value={revealedToken.bearerToken}
                aria-label="New SCIM bearer token"
                className="settings-mono-input"
              />
              <ButtonGroup>
                <button
                  type="button"
                  className="primary"
                  onClick={() => void handleCopy(revealedToken.bearerToken, 'SCIM bearer token')}
                >
                  Copy token
                </button>
                <button type="button" className="secondary" onClick={() => setRevealedToken(null)}>
                  Dismiss
                </button>
              </ButtonGroup>
            </div>
          </div>
        </Banner>
      ) : null}

      <form className="member-form" onSubmit={handleCreateToken}>
        <div className="field field-wide">
          <label htmlFor="scim-token-name">New bearer token</label>
          <input
            id="scim-token-name"
            type="text"
            value={newTokenName}
            onChange={(e) => setNewTokenName(e.target.value)}
            placeholder="Token label (e.g. Okta Production)"
            maxLength={100}
          />
          <span className="muted small">
            A token works only while the person who created it stays an owner or admin here.
            Demoting or removing them pauses provisioning until a remaining owner or admin mints
            a replacement and updates the identity provider.
          </span>
        </div>
        <ReauthFields
          idPrefix="scim-token-reauth"
          action="create a SCIM token, which can provision and deprovision people"
          password={reauthPassword}
          onPassword={setReauthPassword}
          totpCode={reauthTotp}
          onTotpCode={setReauthTotp}
        />
        <div className="member-form-actions">
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Working…' : 'Create bearer token'}
          </button>
        </div>
      </form>

      <div className="settings-stack-sm">
        <strong className="small">Bearer tokens ({tokens.length})</strong>
        {loading && tokens.length === 0 ? (
          <p className="muted small settings-zero-margin">Loading SCIM tokens…</p>
        ) : tokens.length === 0 ? (
          <EmptyState
            title="No SCIM tokens created yet"
            description="Mint a bearer token above and paste it into your identity provider."
          />
        ) : (
          <DataTable ariaLabel="SCIM bearer tokens">
            <thead>
              <tr>
                <th scope="col">Token</th>
                <th scope="col">Prefix</th>
                <th scope="col">Status</th>
                <th scope="col">Created</th>
                <th scope="col">Last used</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id} className={t.revokedAt ? 'scim-token-revoked' : undefined}>
                  <td>
                    <strong>{t.name}</strong>
                  </td>
                  <td>
                    <code className="small">{t.tokenPrefix}…</code>
                  </td>
                  <td>
                    {t.revokedAt ? (
                      <Tag tone="neutral">Revoked</Tag>
                    ) : (
                      <Tag tone="ok">Active</Tag>
                    )}
                  </td>
                  <td className="member-created">{new Date(t.createdAt).toLocaleString()}</td>
                  <td className="member-created">
                    {t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : 'Never used'}
                  </td>
                  <td className="member-actions">
                    {!t.revokedAt ? (
                      <button
                        type="button"
                        className="ghost danger small"
                        disabled={busy}
                        onClick={() => void handleRevoke(t)}
                      >
                        Revoke
                      </button>
                    ) : (
                      <span className="muted small">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </div>

      <div className="settings-stack-sm">
        <strong className="small">Synced SCIM groups ({groups.length})</strong>
        <p className="muted small settings-zero-margin">
          An admin-mapped group grants admin to its members and takes it back when they leave
          the group. It never touches an admin you appointed by hand in Members, an owner, or an
          instance admin — a group sync can only undo what a group granted. Demoting somebody
          yourself, here in Members or through your provider, also removes them from the
          admin-mapped groups, so the next sync doesn&apos;t quietly promote them again unless
          your provider puts them back.
        </p>
        {groups.length === 0 ? (
          <EmptyState
            title="No synced SCIM groups yet"
            description="Groups pushed from your identity provider will appear here for role mapping."
          />
        ) : (
          <DataTable ariaLabel="Synced SCIM groups">
            <thead>
              <tr>
                <th scope="col">Group</th>
                <th scope="col">Members</th>
                <th scope="col">External ID</th>
                <th scope="col">Role mapping</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.id}>
                  <td>
                    <strong>{g.displayName}</strong>
                  </td>
                  <td>
                    {g.memberCount} member{g.memberCount === 1 ? '' : 's'}
                  </td>
                  <td>
                    {g.externalId ? (
                      <code className="small">{g.externalId}</code>
                    ) : (
                      <span className="muted small">—</span>
                    )}
                  </td>
                  <td>
                    <select
                      className="scim-role-select"
                      aria-label={`Role mapping for ${g.displayName}`}
                      value={g.mappedRole ?? ''}
                      disabled={busy}
                      onChange={(e) => void handleMapGroup(g, e.target.value)}
                    >
                      <option value="">No role override</option>
                      <option value="member">Member</option>
                      <option value="admin">Admin</option>
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </div>
    </SectionCard>
  )
}
