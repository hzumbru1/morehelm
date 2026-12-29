import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  LocalProviderKind,
  OrgGroup,
  OrgSharedModel,
  SharedModelVisibility,
} from '@morehelm/shared'
import {
  createOrgGroup,
  deleteOrgGroup,
  deleteSharedModel,
  discoverSharedModel,
  errorMessage,
  listMembers,
  listOrgGroups,
  listSharedModels,
  saveSharedModel,
  setOrgGroupMembers,
  type Member,
} from '../api.js'
import { SERVER_KINDS, countModels } from '../computer-models.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  Field,
  Input,
  SectionCard,
  Select,
  Tag,
  Textarea,
} from '../ui/index.js'
import { ConfirmButton } from './ConfirmButton.js'
import { BrandIcon } from './BrandIcon.js'
import { Hint } from './Hint.js'

/** What the sharing form starts with. */
export interface SharedModelDraft {
  name: string
  kind: LocalProviderKind
  baseUrl: string
  models: string[]
}

export const NEW_SHARED_MODEL: SharedModelDraft = {
  name: '',
  kind: 'unsloth',
  baseUrl: SERVER_KINDS.unsloth.address,
  models: [],
}

interface SharedModelsPanelProps {
  refreshKey: number
  /** Set to open the form for a new shared server. */
  draft: SharedModelDraft | null
  onDraftClose: () => void
  onChanged: () => void
  /** Said at the top of the page, since the form closes when it saves. */
  onSaved: (message: string) => void
}

function slugifyName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '')
}

/** Model servers everyone allowed can use from any computer, and who that is. */
export function SharedModelsPanel({
  refreshKey,
  draft,
  onDraftClose,
  onChanged,
  onSaved,
}: SharedModelsPanelProps) {
  const [models, setModels] = useState<OrgSharedModel[]>([])
  const [canManage, setCanManage] = useState(false)
  const [groups, setGroups] = useState<OrgGroup[]>([])
  const [members, setMembers] = useState<Member[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [editing, setEditing] = useState<OrgSharedModel | null>(null)
  const [showGroups, setShowGroups] = useState(false)

  const load = useCallback(async () => {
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
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [])

  useEffect(() => {
    setError('')
    void load()
  }, [load, refreshKey])

  async function act(key: string, work: () => Promise<string>) {
    if (busyKey) return
    setBusyKey(key)
    setError('')
    setNotice('')
    try {
      setNotice(await work())
      await load()
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  const groupNameById = new Map(groups.map((g) => [g.id, g.displayName]))

  function closeForm() {
    setEditing(null)
    onDraftClose()
  }

  return (
    <>
      {models.length > 0 || groups.length > 0 || error || notice ? (
        <SectionCard
          title="Shared with the workspace"
          description="Hub-proxied model servers available on any computer."
          actions={
            <div className="settings-inline-row">
              <Hint text="MoreHelm proxies each request through this hub so the server API key never leaves this hub." />
              {canManage ? (
                <Button variant="ghost" onClick={() => setShowGroups(true)}>
                  Groups ({groups.length})
                </Button>
              ) : null}
            </div>
          }
        >
          {error ? <Banner tone="danger">{error}</Banner> : null}
          {notice ? <Banner tone="ok">{notice}</Banner> : null}
          {models.length === 0 && !error ? (
            <p className="muted small settings-zero-margin">Nothing is shared yet.</p>
          ) : null}
          <div className="settings-stack-sm">
            {models.map((row) => (
              <div key={row.slug} className="settings-item-row">
                <div className="brand-row-lead">
                  <BrandIcon
                    name={row.kind === 'custom' ? row.name : row.kind}
                    fallback="model"
                    size={18}
                    framed
                  />
                  <div className="settings-item-main">
                    <div className="settings-item-title-row">
                      <strong>{row.name}</strong>
                      {row.enabled ? null : <Tag tone="warn">Off</Tag>}
                      <Tag>
                        {row.visibility === 'all'
                          ? 'Everyone'
                          : row.allowedGroupIds.map((gid) => groupNameById.get(gid) ?? gid).join(', ') ||
                            'Some groups'}
                      </Tag>
                    </div>
                    <span className="muted small settings-break-all">
                      {row.kind === 'custom' ? 'Model server' : SERVER_KINDS[row.kind].name}
                      {row.baseUrl ? ` at ${row.baseUrl}` : ''}
                      {row.hasApiKey ? ' · API key saved' : ''}
                    </span>
                    <span className="muted small settings-break-all">
                      {row.models.length > 0
                        ? `${countModels(row.models.length)}: ${row.models.slice(0, 3).join(', ')}${row.models.length > 3 ? ` and ${row.models.length - 3} more` : ''}`
                        : canManage
                          ? 'No models yet. Choose Find models.'
                          : 'No models yet.'}
                    </span>
                  </div>
                </div>
                {canManage ? (
                  <ButtonGroup>
                    <Button
                      variant={row.models.length > 0 ? 'ghost' : 'secondary'}
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void act(`find:${row.slug}`, async () => {
                          const res = await discoverSharedModel(row.slug, true)
                          if (res.error) throw new Error(res.error)
                          return res.models.length > 0
                            ? `Found and saved ${countModels(res.models.length)} from ${row.name}.`
                            : `${row.name} answered but lists no models yet.`
                        })
                      }
                    >
                      {busyKey === `find:${row.slug}` ? 'Looking…' : 'Find models'}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() => setEditing(row)}
                    >
                      Edit
                    </Button>
                    <ConfirmButton
                      label="Stop sharing"
                      busyLabel="Stopping…"
                      busy={busyKey === `delete:${row.slug}`}
                      disabled={busyKey !== null}
                      onConfirm={() =>
                        void act(`delete:${row.slug}`, async () => {
                          await deleteSharedModel(row.slug)
                          return `${row.name} is no longer shared.`
                        })
                      }
                    />
                  </ButtonGroup>
                ) : null}
              </div>
            ))}
          </div>
        </SectionCard>
      ) : null}

      {draft || editing ? (
        <SharedModelDialog
          editing={editing}
          draft={editing ?? draft!}
          takenSlugs={models.map((row) => row.slug)}
          groups={groups}
          onManageGroups={() => setShowGroups(true)}
          onClose={closeForm}
          onSaved={(message) => {
            closeForm()
            setNotice('')
            void load()
            onChanged()
            onSaved(message)
          }}
        />
      ) : null}

      {showGroups ? (
        <GroupsDialog
          groups={groups}
          members={members}
          onClose={() => setShowGroups(false)}
          onChanged={async () => {
            await load()
            onChanged()
          }}
        />
      ) : null}
    </>
  )
}

interface SharedModelDialogProps {
  /** The shared server to change, or null to add one from `draft`. */
  editing: OrgSharedModel | null
  draft: SharedModelDraft
  takenSlugs: string[]
  groups: OrgGroup[]
  onManageGroups: () => void
  onClose: () => void
  onSaved: (message: string) => void
}

function SharedModelDialog({
  editing,
  draft,
  takenSlugs,
  groups,
  onManageGroups,
  onClose,
  onSaved,
}: SharedModelDialogProps) {
  const [slug, setSlug] = useState(editing?.slug ?? '')
  const [name, setName] = useState(draft.name)
  const [kind, setKind] = useState(draft.kind)
  const [baseUrl, setBaseUrl] = useState(draft.baseUrl)
  const [modelsText, setModelsText] = useState(draft.models.join('\n'))
  const [apiKey, setApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [visibility, setVisibility] = useState<SharedModelVisibility>(editing?.visibility ?? 'all')
  const [allowedGroupIds, setAllowedGroupIds] = useState(editing?.allowedGroupIds ?? [])
  const [enabled, setEnabled] = useState(editing?.enabled ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function handleSave(e: FormEvent) {
    e.preventDefault()
    if (saving) return
    const cleanSlug = editing?.slug ?? slugifyName(slug || name)
    if (!cleanSlug) {
      setError('Enter a name with letters or numbers.')
      return
    }
    // Saving under a taken id would silently replace that server.
    if (!editing && takenSlugs.includes(cleanSlug)) {
      setError(`"${cleanSlug}" is already shared. Choose another name, or edit the shared one.`)
      return
    }
    const cleanName = name.trim() || cleanSlug
    const cleanBaseUrl = baseUrl.trim()
    if (!cleanBaseUrl) {
      setError('Enter the address of the model server.')
      return
    }
    const allowed = allowedGroupIds.filter((id) => groups.some((group) => group.id === id))
    if (visibility === 'groups' && allowed.length === 0) {
      setError('Choose at least one group, or let everyone use it.')
      return
    }
    const parsedModels = modelsText
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean)

    setSaving(true)
    setError('')
    try {
      await saveSharedModel(cleanSlug, {
        name: cleanName,
        kind,
        baseUrl: cleanBaseUrl,
        models: parsedModels,
        ...(clearApiKey ? { apiKey: null } : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        visibility,
        allowedGroupIds: visibility === 'groups' ? allowed : [],
        enabled,
      })
      onSaved(
        parsedModels.length > 0
          ? `Saved ${cleanName}. ${enabled ? 'People can choose its models on any computer.' : 'It is off, so nobody can choose it yet.'}`
          : `Saved ${cleanName}. Choose Find models next to it to list what it offers.`,
      )
    } catch (err) {
      setError(errorMessage(err))
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={editing ? `Change ${editing.name}` : 'Share a model server'}
      description="People can use its models from any of their computers. Only this hub needs to reach the server."
    >
      <form
        className="settings-stack"
        onSubmit={(e) => void handleSave(e)}
        aria-label="Shared model server"
      >
        <Field label="Name" htmlFor="shared-model-name" hint="What people see in the model list.">
          <Input
            id="shared-model-name"
            placeholder="Office Ollama"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <div className="settings-stack-sm">
          <span className="brand-section-label">Type of server</span>
          <div className="brand-picker-grid-compact" role="group" aria-label="Type of server">
            {(Object.entries(SERVER_KINDS) as Array<[LocalProviderKind, { name: string; address: string }]>).map(
              ([value, option]) => {
                const selected = kind === value
                return (
                  <button
                    key={value}
                    type="button"
                    className={[
                      'brand-picker-card',
                      'brand-picker-card-compact',
                      selected ? 'brand-picker-card-active' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    aria-pressed={selected}
                    onClick={() => {
                      // Follow the type only while the address is still a usual one.
                      if (!editing && (!baseUrl.trim() || baseUrl === SERVER_KINDS[kind].address)) {
                        setBaseUrl(option.address)
                      }
                      setKind(value)
                    }}
                  >
                    <BrandIcon name={value} fallback="model" size={16} framed />
                    <span className="brand-picker-card-body">
                      <strong className="brand-picker-card-title">{option.name}</strong>
                    </span>
                  </button>
                )
              },
            )}
          </div>
        </div>
        <Field
          label="Address"
          htmlFor="shared-model-baseurl"
          hint="The address as this hub sees it. For a server on the hub itself, start with http://127.0.0.1."
        >
          <Input
            id="shared-model-baseurl"
            placeholder="http://127.0.0.1:8888"
            value={baseUrl}
            spellCheck={false}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </Field>
        <Field
          label="API key (optional)"
          htmlFor="shared-model-apikey"
          hint={
            editing?.hasApiKey
              ? 'A key is saved. Leave empty to keep it.'
              : 'Only if the server asks for one. Stored encrypted on this hub and never sent to a computer.'
          }
        >
          <Input
            id="shared-model-apikey"
            type="password"
            autoComplete="new-password"
            value={apiKey}
            disabled={clearApiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
        </Field>
        {editing?.hasApiKey ? (
          <label className="instance-toggle">
            <input
              type="checkbox"
              checked={clearApiKey}
              onChange={(e) => {
                setClearApiKey(e.target.checked)
                if (e.target.checked) setApiKey('')
              }}
            />
            <span>Remove the saved API key</span>
          </label>
        ) : null}
        <Field label="Who can use it" htmlFor="shared-model-visibility">
          <Select
            id="shared-model-visibility"
            value={visibility}
            onChange={(e) => setVisibility(e.target.value as SharedModelVisibility)}
          >
            <option value="all">Everyone in the workspace</option>
            <option value="groups">Only some groups</option>
          </Select>
        </Field>
        {visibility === 'groups' ? (
          <div className="settings-inline-row" role="group" aria-label="Groups that can use it">
            {groups.map((group) => (
              <CheckOption
                key={group.id}
                label={group.displayName}
                value={group.id}
                selected={allowedGroupIds}
                onChange={setAllowedGroupIds}
              />
            ))}
            <Button variant={groups.length > 0 ? 'ghost' : 'secondary'} size="sm" onClick={onManageGroups}>
              {groups.length > 0 ? 'Manage groups' : 'Create a group'}
            </Button>
          </div>
        ) : null}
        <Field
          label="Models, one per line (optional)"
          htmlFor="shared-model-models"
          hint="Leave empty, save, then choose Find models to fill this in."
        >
          <Textarea
            id="shared-model-models"
            rows={3}
            value={modelsText}
            spellCheck={false}
            onChange={(e) => setModelsText(e.target.value)}
          />
        </Field>
        <Field
          label="Short name (optional)"
          htmlFor="shared-model-slug"
          hint={`Model names start with shared-${editing?.slug || slugifyName(slug || name) || 'name'}. It can't be changed later.`}
        >
          <Input
            id="shared-model-slug"
            placeholder={slugifyName(name)}
            value={slug}
            disabled={editing !== null}
            onChange={(e) => setSlug(e.target.value)}
            onBlur={() => setSlug(slugifyName(slug))}
          />
        </Field>
        <label className="instance-toggle">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>On. People can choose these models in a chat.</span>
        </label>
        {error ? <Banner tone="danger">{error}</Banner> : null}
        <ButtonGroup>
          <Button type="submit" variant="primary" disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </ButtonGroup>
      </form>
    </Dialog>
  )
}

/** One checkbox of a list whose checked values are kept as an array of ids. */
function CheckOption({
  label,
  value,
  selected,
  onChange,
}: {
  label: string
  value: string
  selected: string[]
  onChange: (next: string[]) => void
}) {
  const checked = selected.includes(value)
  return (
    <label className="instance-toggle">
      <input
        type="checkbox"
        checked={checked}
        onChange={() =>
          onChange(checked ? selected.filter((id) => id !== value) : [...selected, value])
        }
      />
      <span>{label}</span>
    </label>
  )
}

interface GroupsDialogProps {
  groups: OrgGroup[]
  members: Member[]
  onClose: () => void
  onChanged: () => Promise<void>
}

/** Workspace groups, used to choose who can use a shared server. */
function GroupsDialog({ groups, members, onClose, onChanged }: GroupsDialogProps) {
  const [newName, setNewName] = useState('')
  const [newMembers, setNewMembers] = useState<string[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingMembers, setEditingMembers] = useState<string[]>([])
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function act(key: string, work: () => Promise<string>) {
    if (busyKey) return
    setBusyKey(key)
    setError('')
    setNotice('')
    try {
      setNotice(await work())
      await onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title="Groups"
      description="Use a group to share models with some people instead of everyone."
    >
      <div className="settings-stack">
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {notice ? <Banner tone="ok">{notice}</Banner> : null}
        {groups.map((group) => {
          const synced = group.externalId !== null || group.mappedRole !== null
          const isEditing = editingId === group.id
          return (
            <div key={group.id} className="settings-subbox">
              <div className="settings-inline-row-between">
                <div className="settings-item-title-row">
                  <strong>{group.displayName}</strong>
                  <span className="muted small">
                    {group.memberUserIds.length === 1
                      ? '1 person'
                      : `${group.memberUserIds.length} people`}
                  </span>
                  {synced ? <Tag>Managed by your sign-in provider</Tag> : null}
                </div>
                {synced ? null : (
                  <ButtonGroup>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-expanded={isEditing}
                      disabled={busyKey !== null}
                      onClick={() => {
                        setEditingId(isEditing ? null : group.id)
                        setEditingMembers(group.memberUserIds)
                      }}
                    >
                      People
                    </Button>
                    <ConfirmButton
                      label="Delete"
                      busyLabel="Deleting…"
                      busy={busyKey === `delete:${group.id}`}
                      disabled={busyKey !== null}
                      onConfirm={() =>
                        void act(`delete:${group.id}`, async () => {
                          await deleteOrgGroup(group.id)
                          return `Deleted ${group.displayName}.`
                        })
                      }
                    />
                  </ButtonGroup>
                )}
              </div>
              {isEditing ? (
                <>
                  <div className="settings-inline-row">
                    {members.map((member) => (
                      <CheckOption
                        key={member.userId}
                        label={`${member.name} (${member.email})`}
                        value={member.userId}
                        selected={editingMembers}
                        onChange={setEditingMembers}
                      />
                    ))}
                  </div>
                  <ButtonGroup>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void act(`members:${group.id}`, async () => {
                          await setOrgGroupMembers(group.id, editingMembers)
                          setEditingId(null)
                          return `Saved who is in ${group.displayName}.`
                        })
                      }
                    >
                      {busyKey === `members:${group.id}` ? 'Saving…' : 'Save people'}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setEditingId(null)}>
                      Cancel
                    </Button>
                  </ButtonGroup>
                </>
              ) : null}
            </div>
          )
        })}

        <form
          className="settings-stack"
          onSubmit={(e) => {
            e.preventDefault()
            void act('create', async () => {
              const res = await createOrgGroup({
                displayName: newName.trim(),
                memberUserIds: newMembers,
              })
              setNewName('')
              setNewMembers([])
              return `Created ${res.group.displayName}.`
            })
          }}
        >
          <Field label="New group" htmlFor="org-group-name">
            <Input
              id="org-group-name"
              placeholder="Engineering"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </Field>
          {members.length > 0 ? (
            <div className="settings-inline-row" role="group" aria-label="People in the new group">
              {members.map((member) => (
                <CheckOption
                  key={member.userId}
                  label={member.name}
                  value={member.userId}
                  selected={newMembers}
                  onChange={setNewMembers}
                />
              ))}
            </div>
          ) : null}
          <ButtonGroup>
            <Button type="submit" disabled={busyKey !== null || !newName.trim()}>
              {busyKey === 'create' ? 'Creating…' : 'Create group'}
            </Button>
          </ButtonGroup>
        </form>
      </div>
    </Dialog>
  )
}
