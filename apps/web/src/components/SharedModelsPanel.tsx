import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  LocalProviderKind,
  OrgGroup,
  OrgSharedModel,
  SharedModelVisibility,
} from '@overseeker/shared'
import {
  createOrgGroup,
  deleteOrgGroup,
  deleteSharedModel,
  discoverSharedModel,
  listMembers,
  listOrgGroups,
  listSharedModels,
  saveSharedModel,
  setOrgGroupMembers,
  type Member,
} from '../api.js'
import { Banner, ButtonGroup, EmptyState, SectionCard, Tag } from '../ui/index.js'

export interface SharedModelDraft {
  slug: string
  name: string
  kind: LocalProviderKind
  baseUrl: string
  models: string[]
}

interface SharedModelsPanelProps {
  refreshKey?: number
  prefill?: SharedModelDraft | null
  onPrefillConsumed?: () => void
  onChanged?: () => void
}

const DEFAULT_BASE_URLS: Readonly<Record<LocalProviderKind, string>> = {
  ollama: 'http://127.0.0.1:11434',
  lmstudio: 'http://127.0.0.1:1234',
  vllm: 'http://127.0.0.1:8000',
  unsloth: 'http://127.0.0.1:8888',
  custom: '',
}

function slugifyName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

export function SharedModelsPanel({
  refreshKey = 0,
  prefill,
  onPrefillConsumed,
  onChanged,
}: SharedModelsPanelProps) {
  const [models, setModels] = useState<OrgSharedModel[]>([])
  const [canManage, setCanManage] = useState(false)
  const [groups, setGroups] = useState<OrgGroup[]>([])
  const [members, setMembers] = useState<Member[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(null)

  // Shared endpoint form state
  const [slug, setSlug] = useState('')
  const [name, setName] = useState('')
  const [kind, setKind] = useState<LocalProviderKind>('unsloth')
  const [baseUrl, setBaseUrl] = useState(DEFAULT_BASE_URLS.unsloth)
  const [modelsText, setModelsText] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [visibility, setVisibility] = useState<SharedModelVisibility>('all')
  const [allowedGroupIds, setAllowedGroupIds] = useState<string[]>([])
  const [enabled, setEnabled] = useState(true)
  const [editingSlug, setEditingSlug] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  // Inline workspace groups manager state
  const [showGroups, setShowGroups] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [newGroupMembers, setNewGroupMembers] = useState<string[]>([])
  const [groupSaving, setGroupSaving] = useState(false)
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [editingGroupMembers, setEditingGroupMembers] = useState<string[]>([])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await listSharedModels()
      setModels(res.models)
      setCanManage(res.canManage)
      if (res.canManage) {
        const [grpRes, memberRows] = await Promise.all([
          listOrgGroups().catch(() => ({ groups: [] })),
          listMembers().catch(() => [] as Member[]),
        ])
        setGroups(grpRes.groups)
        setMembers(memberRows)
      }
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load shared models')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  useEffect(() => {
    if (!prefill) return
    setEditingSlug(null)
    setSlug(slugifyName(prefill.slug || prefill.name || prefill.kind))
    setName(prefill.name)
    setKind(prefill.kind)
    setBaseUrl(prefill.baseUrl)
    setModelsText(prefill.models.join('\n'))
    setApiKey('')
    setClearApiKey(false)
    setVisibility('all')
    setAllowedGroupIds([])
    setEnabled(true)
    setNotice(
      `Loaded "${prefill.name}" into the workspace-shared model form — choose All members or specific groups and save.`,
    )
    setError('')
    onPrefillConsumed?.()
  }, [prefill, onPrefillConsumed])

  function resetForm() {
    setEditingSlug(null)
    setSlug('')
    setName('')
    setKind('unsloth')
    setBaseUrl(DEFAULT_BASE_URLS.unsloth)
    setModelsText('')
    setApiKey('')
    setClearApiKey(false)
    setVisibility('all')
    setAllowedGroupIds([])
    setEnabled(true)
  }

  function startEdit(row: OrgSharedModel) {
    setEditingSlug(row.slug)
    setSlug(row.slug)
    setName(row.name)
    setKind(row.kind)
    setBaseUrl(row.baseUrl)
    setModelsText(row.models.join('\n'))
    setApiKey('')
    setClearApiKey(false)
    setVisibility(row.visibility)
    setAllowedGroupIds(row.allowedGroupIds)
    setEnabled(row.enabled)
    setNotice('')
    setError('')
  }

  function toggleAllowedGroup(groupId: string) {
    setAllowedGroupIds((curr) =>
      curr.includes(groupId) ? curr.filter((id) => id !== groupId) : [...curr, groupId],
    )
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    const cleanSlug = (editingSlug ?? slugifyName(slug || name)).trim()
    if (!cleanSlug) {
      setError('Enter a short lowercase slug (for example: unsloth-hub or eng-vllm).')
      return
    }
    const cleanName = name.trim() || cleanSlug
    const cleanBaseUrl = baseUrl.trim()
    if (!cleanBaseUrl) {
      setError('Enter the model server base URL reachable from this hub.')
      return
    }
    if (visibility === 'groups' && allowedGroupIds.length === 0) {
      setError('Select at least one workspace group when visibility is restricted to groups.')
      return
    }
    const parsedModels = modelsText
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean)

    setSaving(true)
    setError('')
    setNotice('')
    try {
      await saveSharedModel(cleanSlug, {
        name: cleanName,
        kind,
        baseUrl: cleanBaseUrl,
        models: parsedModels,
        ...(clearApiKey ? { apiKey: null } : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        visibility,
        allowedGroupIds: visibility === 'groups' ? allowedGroupIds : [],
        enabled,
      })
      setNotice(
        `Saved shared model "${cleanName}" (provider shared-${cleanSlug}). Authorized members can select it from any paired device.`,
      )
      resetForm()
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save shared model')
    } finally {
      setSaving(false)
    }
  }

  async function handleDiscover(targetSlug: string) {
    setBusyKey(`discover:${targetSlug}`)
    setError('')
    setNotice('')
    try {
      const res = await discoverSharedModel(targetSlug, true)
      if (res.error) {
        setError(res.error)
      } else {
        setNotice(
          res.models.length > 0
            ? `Discovered and saved ${res.models.length} model${res.models.length === 1 ? '' : 's'} on shared-${targetSlug}.`
            : `Connected to shared-${targetSlug}, but it reported no loaded models yet.`,
        )
        await load()
        onChanged?.()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Discovery failed')
    } finally {
      setBusyKey(null)
    }
  }

  async function handleDelete(targetSlug: string) {
    setBusyKey(`delete:${targetSlug}`)
    setError('')
    setNotice('')
    try {
      await deleteSharedModel(targetSlug)
      setConfirmDeleteSlug(null)
      if (editingSlug === targetSlug) resetForm()
      setNotice(`Removed shared model endpoint shared-${targetSlug}.`)
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove shared model')
    } finally {
      setBusyKey(null)
    }
  }

  async function handleCreateGroup(e: FormEvent) {
    e.preventDefault()
    if (groupSaving) return
    const displayName = newGroupName.trim()
    if (!displayName) {
      setError('Enter a name for the new workspace group.')
      return
    }
    setGroupSaving(true)
    setError('')
    setNotice('')
    try {
      const res = await createOrgGroup({ displayName, memberUserIds: newGroupMembers })
      setNewGroupName('')
      setNewGroupMembers([])
      setNotice(`Created workspace group "${res.group.displayName}".`)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create workspace group')
    } finally {
      setGroupSaving(false)
    }
  }

  async function handleSaveGroupMembers(groupId: string) {
    setBusyKey(`group:${groupId}`)
    setError('')
    setNotice('')
    try {
      const res = await setOrgGroupMembers(groupId, editingGroupMembers)
      setEditingGroupId(null)
      setNotice(`Updated members of "${res.group.displayName}".`)
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update group membership')
    } finally {
      setBusyKey(null)
    }
  }

  async function handleDeleteGroup(groupId: string, label: string) {
    setBusyKey(`del-group:${groupId}`)
    setError('')
    setNotice('')
    try {
      await deleteOrgGroup(groupId)
      if (editingGroupId === groupId) setEditingGroupId(null)
      setNotice(`Deleted workspace group "${label}".`)
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete group')
    } finally {
      setBusyKey(null)
    }
  }

  const groupNameById = new Map(groups.map((g) => [g.id, g.displayName]))

  return (
    <SectionCard
      title="Workspace shared models"
      description="Share hub-reachable model servers (Unsloth Studio, Ollama, LM Studio, vLLM, or OpenAI-compatible APIs) across every device in the workspace. Traffic is proxied through the hub using short-lived run grants so upstream API keys never leave the hub."
      actions={
        canManage ? (
          <button
            type="button"
            className="ghost small"
            onClick={() => setShowGroups((open) => !open)}
          >
            {showGroups ? 'Hide workspace groups' : `Manage groups (${groups.length})`}
          </button>
        ) : undefined
      }
    >
      <div className="settings-stack">
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {notice ? <Banner tone="ok">{notice}</Banner> : null}

        {loading ? (
          <p className="muted small settings-zero-margin">Loading shared models…</p>
        ) : models.length === 0 ? (
          <EmptyState
            title="No workspace-shared models yet"
            description={
              canManage
                ? 'Share a hub-hosted Unsloth Studio, Ollama, LM Studio, vLLM, or API endpoint below so every paired device (such as a laptop or desktop) can run its models.'
                : 'No shared models have been published to your account yet.'
            }
          />
        ) : (
          <div className="settings-stack-sm">
            {models.map((row) => (
              <div key={row.slug} className="settings-item-row">
                <div className="settings-item-main">
                  <div className="settings-item-title-row">
                    <strong>{row.name}</strong>
                    <code className="small">shared-{row.slug}</code>
                    <Tag tone="neutral">{row.kind}</Tag>
                    {row.enabled ? (
                      <Tag tone="ok">enabled</Tag>
                    ) : (
                      <Tag tone="warn">disabled</Tag>
                    )}
                    {row.visibility === 'all' ? (
                      <Tag tone="accent">all members</Tag>
                    ) : (
                      <Tag tone="accent">
                        groups ({row.allowedGroupIds.length})
                      </Tag>
                    )}
                    {row.hasApiKey ? <Tag tone="ok">API key sealed</Tag> : null}
                  </div>
                  <div className="muted small">
                    {canManage && row.baseUrl ? (
                      <>
                        <code>{row.baseUrl}</code> ·{' '}
                      </>
                    ) : null}
                    {row.models.length > 0
                      ? `${row.models.length} model${row.models.length === 1 ? '' : 's'}: ${row.models.slice(0, 4).join(', ')}${row.models.length > 4 ? ` (+${row.models.length - 4} more)` : ''}`
                      : 'No models listed yet — click Discover'}
                    {canManage && row.visibility === 'groups' && row.allowedGroupIds.length > 0 ? (
                      <>
                        {' · '}Groups:{' '}
                        {row.allowedGroupIds
                          .map((gid) => groupNameById.get(gid) ?? gid)
                          .join(', ')}
                      </>
                    ) : null}
                  </div>
                </div>
                {canManage ? (
                  <ButtonGroup>
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busyKey !== null}
                      onClick={() => void handleDiscover(row.slug)}
                    >
                      {busyKey === `discover:${row.slug}` ? 'Discovering…' : 'Discover'}
                    </button>
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busyKey !== null}
                      onClick={() => startEdit(row)}
                    >
                      Edit
                    </button>
                    {confirmDeleteSlug === row.slug ? (
                      <>
                        <span className="member-confirm">Remove?</span>
                        <button
                          type="button"
                          className="danger small"
                          disabled={busyKey !== null}
                          onClick={() => void handleDelete(row.slug)}
                        >
                          {busyKey === `delete:${row.slug}` ? 'Removing…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          className="ghost small"
                          disabled={busyKey !== null}
                          onClick={() => setConfirmDeleteSlug(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ghost danger small"
                        disabled={busyKey !== null}
                        onClick={() => setConfirmDeleteSlug(row.slug)}
                      >
                        Remove
                      </button>
                    )}
                  </ButtonGroup>
                ) : null}
              </div>
            ))}
          </div>
        )}

        {canManage && showGroups ? (
          <div className="settings-subbox settings-stack">
            <div className="settings-inline-row-between">
              <strong>Workspace groups (shared model access)</strong>
              <span className="muted small">
                Manual groups work alongside SCIM-synced groups from Entra ID / Okta.
              </span>
            </div>

            {groups.length === 0 ? (
              <p className="muted small settings-zero-margin">
                No workspace groups yet. Create one below to restrict shared models to specific teams.
              </p>
            ) : (
              <div className="settings-stack-sm">
                {groups.map((group) => {
                  const isScim = group.externalId !== null || group.mappedRole !== null
                  const isEditing = editingGroupId === group.id
                  return (
                    <div key={group.id} className="settings-subbox settings-stack-sm">
                      <div className="settings-item-row">
                        <div className="settings-item-main">
                          <div className="settings-item-title-row">
                            <strong>{group.displayName}</strong>
                            {isScim ? <Tag tone="neutral">SCIM-managed</Tag> : <Tag tone="accent">manual</Tag>}
                            <span className="muted small">
                              {group.memberUserIds.length} member
                              {group.memberUserIds.length === 1 ? '' : 's'}
                            </span>
                          </div>
                        </div>
                        {!isScim ? (
                          <ButtonGroup>
                            <button
                              type="button"
                              className="ghost small"
                              disabled={busyKey !== null}
                              onClick={() => {
                                if (isEditing) {
                                  setEditingGroupId(null)
                                } else {
                                  setEditingGroupId(group.id)
                                  setEditingGroupMembers(group.memberUserIds)
                                }
                              }}
                            >
                              {isEditing ? 'Close' : 'Members'}
                            </button>
                            <button
                              type="button"
                              className="ghost danger small"
                              disabled={busyKey !== null}
                              onClick={() => void handleDeleteGroup(group.id, group.displayName)}
                            >
                              Delete
                            </button>
                          </ButtonGroup>
                        ) : null}
                      </div>

                      {isEditing ? (
                        <div className="settings-stack-sm">
                          <div className="settings-inline-row">
                            {members.map((member) => {
                              const checked = editingGroupMembers.includes(member.userId)
                              return (
                                <label key={member.userId} className="instance-toggle">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() =>
                                      setEditingGroupMembers((curr) =>
                                        curr.includes(member.userId)
                                          ? curr.filter((id) => id !== member.userId)
                                          : [...curr, member.userId],
                                      )
                                    }
                                  />
                                  <span>
                                    {member.name} ({member.email})
                                  </span>
                                </label>
                              )
                            })}
                          </div>
                          <ButtonGroup>
                            <button
                              type="button"
                              className="primary small"
                              disabled={busyKey !== null}
                              onClick={() => void handleSaveGroupMembers(group.id)}
                            >
                              {busyKey === `group:${group.id}` ? 'Saving…' : 'Save members'}
                            </button>
                            <button
                              type="button"
                              className="ghost small"
                              onClick={() => setEditingGroupId(null)}
                            >
                              Cancel
                            </button>
                          </ButtonGroup>
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}

            <form className="member-form" onSubmit={handleCreateGroup}>
              <div className="field">
                <label htmlFor="org-group-name">New group name</label>
                <input
                  id="org-group-name"
                  placeholder="Engineering"
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                />
              </div>
              {members.length > 0 ? (
                <div className="field field-wide">
                  <label>Initial members</label>
                  <div className="settings-inline-row">
                    {members.map((member) => {
                      const checked = newGroupMembers.includes(member.userId)
                      return (
                        <label key={member.userId} className="instance-toggle">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setNewGroupMembers((curr) =>
                                curr.includes(member.userId)
                                  ? curr.filter((id) => id !== member.userId)
                                  : [...curr, member.userId],
                              )
                            }
                          />
                          <span>{member.name}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              ) : null}
              <div className="member-form-actions">
                <button type="submit" className="secondary" disabled={groupSaving}>
                  {groupSaving ? 'Creating…' : 'Create group'}
                </button>
              </div>
            </form>
          </div>
        ) : null}

        {canManage ? (
          <form
            className="member-form"
            onSubmit={handleSave}
            aria-label="Configure workspace shared model"
          >
            <div className="field">
              <label htmlFor="shared-model-name">Display name</label>
              <input
                id="shared-model-name"
                placeholder="Mac Mini Unsloth"
                value={name}
                onChange={(e) => {
                  const next = e.target.value
                  setName(next)
                  if (!editingSlug && !slug) setSlug(slugifyName(next))
                }}
              />
            </div>

            <div className="field">
              <label htmlFor="shared-model-slug">Slug (provider id: shared-&lt;slug&gt;)</label>
              <input
                id="shared-model-slug"
                placeholder="unsloth-hub"
                value={slug}
                disabled={editingSlug !== null}
                onChange={(e) => setSlug(slugifyName(e.target.value))}
              />
            </div>

            <div className="field">
              <label htmlFor="shared-model-kind">Server kind</label>
              <select
                id="shared-model-kind"
                value={kind}
                onChange={(e) => {
                  const next = e.target.value as LocalProviderKind
                  setKind(next)
                  if (!editingSlug && DEFAULT_BASE_URLS[next]) {
                    setBaseUrl(DEFAULT_BASE_URLS[next])
                  }
                }}
              >
                <option value="unsloth">Unsloth Studio</option>
                <option value="ollama">Ollama</option>
                <option value="lmstudio">LM Studio</option>
                <option value="vllm">vLLM</option>
                <option value="custom">Custom OpenAI-compatible</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="shared-model-visibility">Who can use these models</label>
              <select
                id="shared-model-visibility"
                value={visibility}
                onChange={(e) => {
                  const next = e.target.value as SharedModelVisibility
                  setVisibility(next)
                  if (next === 'groups') setShowGroups(true)
                }}
              >
                <option value="all">All members (public)</option>
                <option value="groups">Selected groups only</option>
              </select>
            </div>

            <div className="field field-wide">
              <label htmlFor="shared-model-baseurl">Upstream base URL (reachable from hub)</label>
              <input
                id="shared-model-baseurl"
                placeholder="http://127.0.0.1:8888"
                value={baseUrl}
                spellCheck={false}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
              <span className="muted small">
                For a model running on the hub host (e.g. Mac mini Unsloth Studio), use{' '}
                <code>http://127.0.0.1:8888</code>; remote devices connect via the hub proxy.
              </span>
            </div>

            <div className="field field-wide">
              <label htmlFor="shared-model-models">Model IDs (one per line, or click Discover after saving)</label>
              <textarea
                id="shared-model-models"
                rows={3}
                placeholder="unsloth/Qwen3-32B"
                value={modelsText}
                spellCheck={false}
                onChange={(e) => setModelsText(e.target.value)}
              />
            </div>

            <div className="field field-wide">
              <label htmlFor="shared-model-apikey">
                Upstream API key (optional, sealed on hub — never sent to devices)
              </label>
              <input
                id="shared-model-apikey"
                type="password"
                autoComplete="new-password"
                placeholder={editingSlug ? 'Leave blank to keep stored key' : 'Optional Bearer token'}
                value={apiKey}
                disabled={clearApiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
              {editingSlug ? (
                <label className="instance-toggle">
                  <input
                    type="checkbox"
                    checked={clearApiKey}
                    onChange={(e) => {
                      setClearApiKey(e.target.checked)
                      if (e.target.checked) setApiKey('')
                    }}
                  />
                  <span>Clear stored API key</span>
                </label>
              ) : null}
            </div>

            {visibility === 'groups' ? (
              <div className="field field-wide">
                <label>Allowed workspace groups</label>
                {groups.length === 0 ? (
                  <p className="muted small settings-zero-margin">
                    No groups exist yet — create a group above first, or switch visibility to All
                    workspace members.
                  </p>
                ) : (
                  <div className="settings-inline-row">
                    {groups.map((group) => (
                      <label key={group.id} className="instance-toggle">
                        <input
                          type="checkbox"
                          checked={allowedGroupIds.includes(group.id)}
                          onChange={() => toggleAllowedGroup(group.id)}
                        />
                        <span>{group.displayName}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            <div className="field field-wide">
              <label className="instance-toggle">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                <span>Enabled (visible to authorized members in the chat model picker)</span>
              </label>
            </div>

            <div className="member-form-actions">
              <ButtonGroup>
                <button type="submit" className="primary" disabled={saving}>
                  {saving
                    ? 'Saving…'
                    : editingSlug
                      ? 'Save shared model'
                      : 'Add shared model'}
                </button>
                {editingSlug ? (
                  <button type="button" className="ghost" onClick={resetForm}>
                    Cancel edit
                  </button>
                ) : null}
              </ButtonGroup>
            </div>
          </form>
        ) : null}
      </div>
    </SectionCard>
  )
}
