import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { Conversation, Device, DeviceProviders, HarnessId, Project } from '@overseeker/shared'
import { modelFactsLine, modelOptionSuffix } from '@overseeker/shared'
import {
  conversationExportUrl,
  errorMessage,
  getDeviceProviders,
  listMembers,
  shareConversation,
  unshareConversation,
} from '../api.js'
import type { Member } from '../api.js'
import { Hint } from './Hint.js'
import { Banner, EmptyState } from '../ui/index.js'

/** Harnesses offered when creating a conversation (e.g. opencode or mock). */
const ALL_HARNESSES: HarnessId[] = ['opencode']

interface ConversationListProps {
  conversations: Conversation[]
  devices: Device[]
  /** Projects for the assignment picker and the per-row badge. */
  projects: Project[]
  selectedId: string | null
  onSelect: (id: string) => void
  onCreate: (input: {
    deviceId: string
    harness: HarnessId
    title?: string
    model?: string
    /** Working directory on the device (absolute path); absent means the default workspace folder. */
    cwd?: string
    /** Project to create the conversation in; absent means ungrouped. */
    projectId?: string
  }) => Promise<void>
  /** True when the list shows archived conversations instead of active ones. */
  archivedView: boolean
  onShowArchivedChange: (archived: boolean) => void
  /** Archive a conversation (creator only — per-user visibility). */
  onArchive: (id: string) => Promise<void>
  /** Restore an archived conversation (creator only). */
  onRestore: (id: string) => Promise<void>
  /** Permanently delete a conversation (creator or org owner/admin, server-enforced). */
  onDelete: (id: string) => Promise<void>
  /** The signed-in user's id, so Delete is only offered where the server will allow it. */
  currentUserId: string
  /** True when the signed-in user is an org owner/admin (may delete others' conversations). */
  canDeleteAny: boolean
}

export function ConversationList({
  conversations,
  devices,
  projects,
  selectedId,
  onSelect,
  onCreate,
  archivedView,
  onShowArchivedChange,
  onArchive,
  onRestore,
  onDelete,
  currentUserId,
  canDeleteAny,
}: ConversationListProps) {
  const [deviceId, setDeviceId] = useState('')
  const [harness, setHarness] = useState<HarnessId>('opencode')
  const [title, setTitle] = useState('')
  const [model, setModel] = useState('')
  const [cwd, setCwd] = useState('')
  const [projectId, setProjectId] = useState('')
  const [providers, setProviders] = useState<DeviceProviders | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  /** Conversation whose per-row actions strip is open (null = none). */
  const [openActionsId, setOpenActionsId] = useState<string | null>(null)
  /** Conversation whose delete confirmation is showing (second step). */
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  /** Conversation whose share panel is open (creator only). */
  const [shareOpenId, setShareOpenId] = useState<string | null>(null)
  /** Org roster for the share panel, loaded lazily on first open. */
  const [members, setMembers] = useState<Member[] | null>(null)
  /** Local share state after a toggle, keyed by conversation id. */
  const [shareOverrides, setShareOverrides] = useState<Record<string, string[]>>({})
  const [shareBusy, setShareBusy] = useState(false)

  useEffect(() => {
    if (shareOpenId === null || members !== null) return
    let cancelled = false
    listMembers()
      .then((roster) => {
        if (!cancelled) setMembers(roster)
      })
      .catch(() => {
        if (!cancelled) setMembers([])
      })
    return () => {
      cancelled = true
    }
  }, [shareOpenId, members])

  async function toggleShare(conversationId: string, userId: string, shared: boolean) {
    if (shareBusy) return
    setShareBusy(true)
    setActionError('')
    try {
      const result = shared
        ? await unshareConversation(conversationId, userId)
        : await shareConversation(conversationId, userId)
      setShareOverrides((current) => ({ ...current, [conversationId]: result.sharedWithUserIds }))
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setShareBusy(false)
    }
  }

  // Conversations can only be created on the signed-in user's own devices.
  const ownDevices = devices.filter(
    (device) => !device.ownerUserId || device.ownerUserId === currentUserId,
  )

  async function runRowAction(id: string, action: (id: string) => Promise<void>): Promise<void> {
    if (actionBusy) return
    setActionBusy(true)
    setActionError('')
    try {
      await action(id)
      setOpenActionsId(null)
      setConfirmDeleteId(null)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setActionBusy(false)
    }
  }

  // Always offer every harness: capability lists are advisory (open-terminal
  // devices advertise none) and the server accepts the full set.
  const harnesses = ALL_HARNESSES

  // Keep the device selection valid as devices load or disappear.
  useEffect(() => {
    if (ownDevices.length === 0) {
      setDeviceId('')
    } else if (!ownDevices.some((device) => device.id === deviceId)) {
      setDeviceId(ownDevices[0]!.id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devices, deviceId])

  // Models for the chosen device, so the picker only offers what the
  // device's agent can actually run. The selection resets when the device
  // changes because model ids are per-device.
  useEffect(() => {
    if (harness !== 'opencode' || !deviceId) {
      setProviders(null)
      setModelsError('')
      setModelsLoading(false)
      return
    }
    let cancelled = false
    setModelsLoading(true)
    setModelsError('')
    setModel('')
    setCwd('')
    getDeviceProviders(deviceId)
      .then((listed) => {
        if (!cancelled) setProviders(listed)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setProviders(null)
          setModelsError(errorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [deviceId, harness])

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !deviceId) return
    setBusy(true)
    setError('')
    try {
      const trimmedTitle = title.trim()
      const trimmedCwd = cwd.trim()
      await onCreate({
        deviceId,
        harness,
        title: trimmedTitle.length > 0 ? trimmedTitle : undefined,
        model: model.length > 0 ? model : undefined,
        cwd: trimmedCwd.length > 0 ? trimmedCwd : undefined,
        projectId: projectId.length > 0 ? projectId : undefined,
      })
      setTitle('')
      setModel('')
      setCwd('')
      setProjectId('')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const selectedDeviceKind = devices.find((device) => device.id === deviceId)?.kind

  return (
    <section className="panel">
      <h2>Conversations</h2>

      <div className="segmented" role="group" aria-label="Conversation list view">
        <button
          type="button"
          className={!archivedView ? 'selected' : ''}
          aria-pressed={!archivedView}
          onClick={() => onShowArchivedChange(false)}
        >
          Active
        </button>
        <button
          type="button"
          className={archivedView ? 'selected' : ''}
          aria-pressed={archivedView}
          onClick={() => onShowArchivedChange(true)}
        >
          Archived
        </button>
      </div>

      {conversations.length === 0 ? (
        <EmptyState
          title={archivedView ? 'No archived conversations' : 'No conversations yet'}
          className="compact-empty"
        />
      ) : (
        <ul className="list">
          {conversations.map((conversation) => {
            const mayDelete = canDeleteAny || conversation.userId === currentUserId
            return (
              <li key={conversation.id}>
                <div className="conversation-row">
                  <button
                    type="button"
                    className={`list-item has-chevron${conversation.id === selectedId ? ' selected' : ''}`}
                    onClick={() => onSelect(conversation.id)}
                  >
                    <span className="title">{conversation.title}</span>
                    <span className="meta">
                      <span className="badge">{conversation.harness}</span>
                      {conversation.archivedAt ? <span className="badge">archived</span> : null}
                      {conversation.coldArchivedAt ? (
                        <span
                          className="badge"
                          title="Retention compressed this chat to save space. Nothing was deleted — opening it restores everything, attachments and checkpoints included."
                        >
                          compressed
                        </span>
                      ) : null}
                      {conversation.sharedWithMe ? (
                        <span
                          className="badge"
                          title="Shared with you by its creator — view only; fork it to continue"
                        >
                          shared with you
                        </span>
                      ) : (conversation.sharedWithUserIds?.length ?? 0) > 0 ? (
                        <span className="badge" title="You share this conversation (view only)">
                          shared
                        </span>
                      ) : null}
                      {projectName(projects, conversation.projectId) ? (
                        <span className="badge">{projectName(projects, conversation.projectId)}</span>
                      ) : null}
                      {deviceName(devices, conversation.deviceId)}
                    </span>
                    <span className="row-chevron" aria-hidden="true">
                      ›
                    </span>
                  </button>
                  <button
                    type="button"
                    className="ghost conversation-actions-toggle"
                    aria-label={`Actions for ${conversation.title}`}
                    aria-expanded={openActionsId === conversation.id}
                    onClick={() => {
                      setOpenActionsId(openActionsId === conversation.id ? null : conversation.id)
                      setConfirmDeleteId(null)
                      setActionError('')
                    }}
                  >
                    ⋯
                  </button>
                </div>
                {openActionsId === conversation.id ? (
                  <div className="conversation-actions">
                    {confirmDeleteId === conversation.id ? (
                      <>
                        <p className="small">
                          Delete “{conversation.title}” permanently? Its messages, checkpoints,
                          run history, attachments and queued prompts are deleted with it. Stored
                          artifacts (documents, sheets and slides) are kept in the library,
                          unlinked from this conversation. A scheduled task bound to it is
                          disabled. This cannot be undone.
                        </p>
                        <div className="conversation-actions-row">
                          <button
                            type="button"
                            className="danger"
                            disabled={actionBusy}
                            onClick={() => void runRowAction(conversation.id, onDelete)}
                          >
                            {actionBusy ? 'Deleting…' : 'Delete permanently'}
                          </button>
                          <button
                            type="button"
                            className="ghost"
                            disabled={actionBusy}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="conversation-actions-row">
                          {conversation.userId === currentUserId ? (
                            conversation.archivedAt ? (
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => void runRowAction(conversation.id, onRestore)}
                              >
                                Restore
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => void runRowAction(conversation.id, onArchive)}
                              >
                                Archive
                              </button>
                            )
                          ) : null}
                          {conversation.userId === currentUserId ? (
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() =>
                                setShareOpenId(
                                  shareOpenId === conversation.id ? null : conversation.id,
                                )
                              }
                            >
                              Share…
                            </button>
                          ) : null}
                          <a
                            className="button ghost"
                            href={conversationExportUrl(conversation.id)}
                            download
                            title="Download this conversation as a Markdown (.md) file"
                          >
                            Export (.md)
                          </a>
                          {mayDelete ? (
                            <button
                              type="button"
                              className="danger"
                              disabled={actionBusy}
                              onClick={() => setConfirmDeleteId(conversation.id)}
                            >
                              Delete…
                            </button>
                          ) : null}
                        </div>
                        {shareOpenId === conversation.id &&
                        conversation.userId === currentUserId ? (
                          <div className="conversation-share-panel">
                            <p className="small conversation-share-copy">
                              Sharing is view-only: they can read this conversation, and
                              continuing it forks a copy onto their own device.
                            </p>
                            {members === null ? (
                              <p className="small muted">Loading members…</p>
                            ) : (
                              members
                                .filter((member) => member.userId !== currentUserId)
                                .map((member) => {
                                  const sharedIds =
                                    shareOverrides[conversation.id] ??
                                    conversation.sharedWithUserIds ??
                                    []
                                  const shared = sharedIds.includes(member.userId)
                                  return (
                                    <label key={member.userId} className="small share-row">
                                      <input
                                        type="checkbox"
                                        checked={shared}
                                        disabled={shareBusy}
                                        onChange={() =>
                                          void toggleShare(conversation.id, member.userId, shared)
                                        }
                                      />{' '}
                                      {member.name} ({member.email})
                                    </label>
                                  )
                                })
                            )}
                          </div>
                        ) : null}
                      </>
                    )}
                    {actionError ? <Banner tone="danger">{actionError}</Banner> : null}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}

      {!archivedView ? (
      <form className="stack sidebar-section-form" onSubmit={handleCreate}>
        <div className="field">
          <label htmlFor="conv-device">Device</label>
          <select
            id="conv-device"
            value={deviceId}
            disabled={devices.length === 0}
            onChange={(event) => setDeviceId(event.target.value)}
          >
            {ownDevices.length === 0 ? <option value="">Add a device first</option> : null}
            {ownDevices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
              </option>
            ))}
          </select>
        </div>
        {harness === 'opencode' ? (
          <div className="field">
            <label htmlFor="conv-model">Model</label>
            <select
              id="conv-model"
              value={model}
              disabled={devices.length === 0 || modelsLoading}
              onChange={(event) => setModel(event.target.value)}
            >
              <option value="">
                {modelsLoading
                  ? 'Loading models…'
                  : `Device default${providers?.defaultModel ? ` (${providers.defaultModel})` : ''}`}
              </option>
              {(providers?.providers ?? []).map((provider) => (
                <optgroup key={provider.id} label={provider.name}>
                  {provider.models.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.name}
                      {modelOptionSuffix(candidate)}
                      {providers?.defaultModel === candidate.id ? ' (default)' : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {(() => {
              const chosen = (providers?.providers ?? [])
                .flatMap((provider) => provider.models)
                .find((candidate) => candidate.id === (model || providers?.defaultModel))
              return chosen ? (
                <span className="muted small">
                  {modelFactsLine(chosen) || "The server didn't report facts for this model"}
                </span>
              ) : null
            })()}
            {modelsError ? (
              <span className="muted small">
                Could not list this device&apos;s models ({modelsError}); the conversation will
                use the device default.
              </span>
            ) : providers?.error ? (
              <span className="muted small">
                {providers.error}; the conversation will use the device default.
              </span>
            ) : null}
            {(providers?.warnings ?? []).map((warning) => (
              <span key={warning} className="muted small">
                {warning}
              </span>
            ))}
            {(providers?.providers ?? [])
              .filter((provider) => !provider.available && provider.error)
              .map((provider) => (
                <span key={provider.id} className="muted small">
                  {provider.name}: {provider.error}
                </span>
              ))}
          </div>
        ) : null}
        <button
          type="button"
          className="advanced-toggle"
          aria-expanded={showAdvanced}
          onClick={() => setShowAdvanced((value) => !value)}
        >
          {showAdvanced ? '▾' : '▸'} Advanced
        </button>
        {showAdvanced ? (
          <>
        <div className="field">
          <label htmlFor="conv-harness">Harness</label>
          <select
            id="conv-harness"
            value={harness}
            disabled={devices.length === 0}
            onChange={(event) => setHarness(event.target.value as HarnessId)}
          >
            {harnesses.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="conv-title">Title (optional)</label>
          <input
            id="conv-title"
            value={title}
            placeholder="New conversation"
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        {projects.length > 0 ? (
          <div className="field">
            <label htmlFor="conv-project">
              Project (optional){' '}
              <Hint text="The project's instructions and files apply to every run in it." />
            </label>
            <select
              id="conv-project"
              value={projectId}
              disabled={devices.length === 0}
              onChange={(event) => setProjectId(event.target.value)}
            >
              <option value="">No project</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {harness === 'opencode' &&
        (selectedDeviceKind === 'open-terminal' || selectedDeviceKind === 'local') ? (
          <div className="field">
            <label htmlFor="conv-cwd">
              Working directory (optional){' '}
              <Hint
                text={
                  selectedDeviceKind === 'local'
                    ? "Absolute path on this machine — a local device's runs execute on the hub itself, e.g. /Users/you/projects. The server checks it exists before creating the conversation; leave it blank to use the default workspace folder (~/.overseeker/workspace on this machine, created on first use)."
                    : "Absolute path on the device, e.g. /Users/you/projects. The server checks it exists before creating the conversation; leave it blank to use the device's default workspace folder (.overseeker/workspace in the device user's home, created on first use)."
                }
              />
            </label>
            <input
              id="conv-cwd"
              value={cwd}
              placeholder="Default workspace folder (default)"
              autoComplete="off"
              spellCheck={false}
              disabled={devices.length === 0}
              onChange={(event) => setCwd(event.target.value)}
            />
          </div>
        ) : null}
          </>
        ) : null}
        {harness === 'opencode'
          ? (() => {
              const agent = (providers?.providers ?? []).find(
                (provider) => provider.id === 'opencode',
              )
              if (agent && !agent.available) {
                return (
                  <div className="error">
                    OpenCode is not available on this device
                    {agent.error ? `: ${agent.error}` : ''}. Creating the conversation will
                    fail until the device can run it.
                  </div>
                )
              }
              return null
            })()
          : null}
        {error ? <div className="error">{error}</div> : null}
        <button type="submit" className="primary" disabled={busy || !deviceId}>
          {busy ? 'Creating…' : 'New conversation'}
        </button>
      </form>
      ) : null}
    </section>
  )
}

function deviceName(devices: Device[], deviceId: string): string {
  return devices.find((device) => device.id === deviceId)?.name ?? 'unknown device'
}

function projectName(projects: Project[], projectId: string | undefined): string | null {
  if (!projectId) return null
  return projects.find((project) => project.id === projectId)?.name ?? null
}
