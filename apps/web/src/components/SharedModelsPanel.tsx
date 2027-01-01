import { useCallback, useEffect, useState } from 'react'
import type { OrgGroup, OrgSharedModel } from '@morehelm/shared'
import {
  createOrgGroup,
  deleteOrgGroup,
  deleteSharedModel,
  discoverSharedModel,
  errorMessage,
  listMembers,
  listOrgGroups,
  listSharedModels,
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
  Tag,
} from '../ui/index.js'
import { ConfirmButton } from './ConfirmButton.js'
import { BrandIcon } from './BrandIcon.js'
import { Hint } from './Hint.js'
import {
  CheckOption,
  NEW_SHARED_MODEL,
  SharedModelDialog,
  type SharedModelDraft,
} from './SharedModelDialog.js'

export { NEW_SHARED_MODEL }
export type { SharedModelDraft }

interface SharedModelsPanelProps {
  refreshKey: number
  /** Set to open the form for a new shared server. */
  draft: SharedModelDraft | null
  onDraftClose: () => void
  onChanged: () => void
  /** Said at the top of the page, since the form closes when it saves. */
  onSaved: (message: string) => void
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
                      {row.sourceDevice && !row.sourceDevice.online ? (
                        <Tag tone="warn">Offline</Tag>
                      ) : null}
                      <Tag>
                        {row.visibility === 'all'
                          ? 'Everyone'
                          : row.allowedGroupIds.map((gid) => groupNameById.get(gid) ?? gid).join(', ') ||
                            'Some groups'}
                      </Tag>
                    </div>
                    <span className="muted small settings-break-all">
                      {row.kind === 'custom' ? 'Model server' : SERVER_KINDS[row.kind].name}
                      {row.sourceDevice
                        ? ` · Hosted on ${row.sourceDevice.deviceName ?? 'removed device'} (${row.sourceDevice.transport === 'tunnel' ? 'Tunnel' : 'Direct'})`
                        : row.baseUrl
                          ? ` at ${row.baseUrl}`
                          : ''}
                      {row.hasApiKey ? ' · API key saved' : ''}
                    </span>
                    {row.sourceDevice && !row.sourceDevice.online ? (
                      <span className="muted small">
                        {row.sourceDevice.disconnected
                          ? row.sourceDevice.deviceName
                            ? `${row.sourceDevice.deviceName} is disconnected. Reconnect it to use these models.`
                            : 'Hosting computer is no longer connected.'
                          : `${row.sourceDevice.deviceName ?? 'Hosting computer'} is offline. Reconnect its outbound tunnel to use these models.`}
                      </span>
                    ) : null}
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
