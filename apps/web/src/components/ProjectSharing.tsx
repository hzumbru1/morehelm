import { useEffect, useState } from 'react'
import type { Project, ProjectShareLevel, ProjectSharing } from '@morehelm/shared'
import { errorMessage, getProjectSharing, listMembers, updateProjectSharing } from '../api.js'
import type { Member } from '../api.js'
import { Banner, Button, ButtonGroup, Dialog, Field, Select } from '../ui/index.js'

const LEVELS = (
  <>
    <option value="use">Can use</option>
    <option value="edit">Can edit</option>
  </>
)

/** Who can open a project, and what they can do. Nothing changes until Save. */
export function ProjectSharingDialog({
  project,
  onClose,
  onSaved,
}: {
  project: Project
  onClose: () => void
  onSaved: () => void
}) {
  const [sharing, setSharing] = useState<ProjectSharing | null>(null)
  const [members, setMembers] = useState<Member[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    Promise.all([getProjectSharing(project.id), listMembers()])
      .then(([loadedSharing, loadedMembers]) => {
        if (!active) return
        setSharing(loadedSharing)
        setMembers(loadedMembers)
      })
      .catch((err: unknown) => {
        if (active) setError(errorMessage(err))
      })
    return () => {
      active = false
    }
  }, [project.id])

  async function handleSave() {
    if (!sharing || busy) return
    setBusy(true)
    setError('')
    try {
      await updateProjectSharing(project.id, {
        workspace: sharing.workspace,
        people: sharing.people.map(({ userId, level }) => ({ userId, level })),
        groups: sharing.groups.map(({ groupId, level }) => ({ groupId, level })),
      })
      onSaved()
      onClose()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={`Share ${project.name}`}
      description="Chats in the project stay private to the person who started them."
      footer={
        <ButtonGroup>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!sharing || busy} onClick={() => void handleSave()}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </ButtonGroup>
      }
    >
      <div className="stack">
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {sharing ? (
          <SharingForm project={project} sharing={sharing} members={members} onChange={setSharing} />
        ) : error ? null : (
          <p className="muted small">Loading…</p>
        )}
      </div>
    </Dialog>
  )
}

function SharingForm({
  project,
  sharing,
  members,
  onChange,
}: {
  project: Project
  sharing: ProjectSharing
  members: Member[]
  onChange: (next: ProjectSharing) => void
}) {
  const { people, groups } = sharing
  const otherPeople = members.filter(
    (member) =>
      member.userId !== project.ownerUserId &&
      !people.some((person) => person.userId === member.userId),
  )
  const otherGroups = sharing.availableGroups.filter(
    (group) => !groups.some((shared) => shared.groupId === group.id),
  )

  function handleAdd(value: string) {
    const member = otherPeople.find((item) => `person:${item.userId}` === value)
    const group = otherGroups.find((item) => `group:${item.id}` === value)
    if (member) {
      onChange({ ...sharing, people: [...people, { userId: member.userId, name: member.name, level: 'use' }] })
    } else if (group) {
      onChange({ ...sharing, groups: [...groups, { groupId: group.id, name: group.name, level: 'use' }] })
    }
  }

  return (
    <>
      <p className="muted small settings-zero-margin">
        <strong>Can use</strong>: see the project and chat with its instructions and files.{' '}
        <strong>Can edit</strong>: also change them.
      </p>
      <Field label="Everyone in the workspace" htmlFor="project-share-workspace">
        <Select
          id="project-share-workspace"
          value={sharing.workspace ?? ''}
          onChange={(event) =>
            onChange({ ...sharing, workspace: (event.target.value || null) as ProjectShareLevel | null })
          }
        >
          <option value="">No access</option>
          {LEVELS}
        </Select>
      </Field>
      <Field label="Add a person or group" htmlFor="project-share-add">
        <Select
          id="project-share-add"
          value=""
          disabled={otherPeople.length + otherGroups.length === 0}
          onChange={(event) => handleAdd(event.target.value)}
        >
          <option value="">
            {otherPeople.length + otherGroups.length === 0 ? 'Nobody left to add' : 'Choose…'}
          </option>
          {otherPeople.length > 0 ? (
            <optgroup label="People">
              {otherPeople.map((member) => (
                <option key={member.userId} value={`person:${member.userId}`}>
                  {member.name} ({member.email})
                </option>
              ))}
            </optgroup>
          ) : null}
          {otherGroups.length > 0 ? (
            <optgroup label="Groups">
              {otherGroups.map((group) => (
                <option key={group.id} value={`group:${group.id}`}>
                  {group.name}
                </option>
              ))}
            </optgroup>
          ) : null}
        </Select>
      </Field>
      {people.length + groups.length > 0 ? (
        <ul className="list settings-list-flush" aria-label="People and groups with access">
          {people.map((person) => (
            <ShareRow
              key={person.userId}
              name={person.name}
              kind="Person"
              level={person.level}
              onLevel={(level) =>
                onChange({
                  ...sharing,
                  people: people.map((item) => (item === person ? { ...item, level } : item)),
                })
              }
              onRemove={() => onChange({ ...sharing, people: people.filter((item) => item !== person) })}
            />
          ))}
          {groups.map((group) => (
            <ShareRow
              key={group.groupId}
              name={group.name}
              kind="Group"
              level={group.level}
              onLevel={(level) =>
                onChange({
                  ...sharing,
                  groups: groups.map((item) => (item === group ? { ...item, level } : item)),
                })
              }
              onRemove={() => onChange({ ...sharing, groups: groups.filter((item) => item !== group) })}
            />
          ))}
        </ul>
      ) : null}
    </>
  )
}

function ShareRow({
  name,
  kind,
  level,
  onLevel,
  onRemove,
}: {
  name: string
  kind: 'Person' | 'Group'
  level: ProjectShareLevel
  onLevel: (level: ProjectShareLevel) => void
  onRemove: () => void
}) {
  return (
    <li className="settings-item-row">
      <div className="settings-item-main">
        <strong>{name}</strong>
        <span className="muted small">{kind}</span>
      </div>
      <ButtonGroup>
        <Select
          className="project-share-level"
          aria-label={`Access for ${name}`}
          value={level}
          onChange={(event) => onLevel(event.target.value as ProjectShareLevel)}
        >
          {LEVELS}
        </Select>
        <Button variant="ghost" size="sm" aria-label={`Remove ${name}`} onClick={onRemove}>
          Remove
        </Button>
      </ButtonGroup>
    </li>
  )
}
