import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import {
  compileSchedulePreset,
  type Conversation,
  type Device,
  type DeviceProviders,
  type Project,
  type SchedulePresetId,
  type ScheduledTask,
  type ScheduledTaskRun,
} from '@morehelm/shared'
import {
  createScheduledTask,
  createTaskWebhook,
  deleteTaskWebhook,
  deleteScheduledTask,
  errorMessage,
  getDeviceProviders,
  listScheduledTaskRuns,
  listScheduledTasks,
  runScheduledTaskNow,
  updateScheduledTask,
  type CreateScheduledTaskInput,
} from '../api.js'
import { copyText } from '../clipboard.js'
import { listingFor } from '../default-models.js'
import { Hint } from './Hint.js'
import { formatElapsed, formatRelativeTime } from './MissionControl.js'
import {
  Banner,
  Button,
  ButtonGroup,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  EmptyState,
  Icon,
  SettingsItemRow,
  StatusDot,
  Switch,
  Tag,
} from '../ui/index.js'

interface ScheduledTasksProps {
  devices: Device[]
  projects: Project[]
  conversations: Conversation[]
  onClose: () => void
  /** Deep-link into a conversation (also closes the panel, via the shell). */
  onOpenConversation: (conversationId: string) => void
}

/** How often the task list refetches while the panel is open. */
const POLL_MS = 20_000

/**
 * Automations: the signed-in user's hub-side scheduled and webhook-triggered
 * prompts. Each automation fires its prompt unattended on a cron schedule (in
 * the chosen timezone) or via webhook through the normal chat machinery — into
 * a fresh conversation, or into one bound conversation.
 */
export function ScheduledTasks({
  devices,
  projects,
  conversations,
  onClose,
  onOpenConversation,
}: ScheduledTasksProps) {
  const [tasks, setTasks] = useState<ScheduledTask[] | null>(null)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<ScheduledTask | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [runsByTask, setRunsByTask] = useState<Record<string, ScheduledTaskRun[]>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const load = async () => {
    try {
      setTasks(await listScheduledTasks())
      setError('')
    } catch (err: unknown) {
      setError(errorMessage(err))
    }
  }

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => void load(), POLL_MS)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Tick once a second so next-run countdowns move between polls.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const loadRuns = async (taskId: string) => {
    try {
      const runs = await listScheduledTaskRuns(taskId)
      setRunsByTask((current) => ({ ...current, [taskId]: runs }))
    } catch (err: unknown) {
      setActionError(errorMessage(err))
    }
  }

  const toggleHistory = (taskId: string) => {
    if (expandedId === taskId) {
      setExpandedId(null)
      return
    }
    setExpandedId(taskId)
    void loadRuns(taskId)
  }

  const runNow = async (task: ScheduledTask) => {
    setBusyId(task.id)
    setActionError('')
    try {
      const run = await runScheduledTaskNow(task.id)
      await load()
      if (expandedId === task.id) await loadRuns(task.id)
      if (run.status === 'failed' || run.status === 'skipped') {
        setActionError(`"${task.name}" ${run.status}: ${run.error ?? 'see the task history'}`)
      }
    } catch (err: unknown) {
      setActionError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const toggleEnabled = async (task: ScheduledTask) => {
    setBusyId(task.id)
    setActionError('')
    try {
      await updateScheduledTask(task.id, { enabled: !task.enabled })
      await load()
    } catch (err: unknown) {
      setActionError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (task: ScheduledTask) => {
    setBusyId(task.id)
    setActionError('')
    try {
      await deleteScheduledTask(task.id)
      setConfirmDeleteId(null)
      if (expandedId === task.id) setExpandedId(null)
      await load()
    } catch (err: unknown) {
      setActionError(errorMessage(err))
    } finally {
      setBusyId(null)
    }
  }

  const formOpen = creating || editing !== null

  return (
    <section className="drawer scheduled-drawer" aria-label="Automations">
      <div className="drawer-header view-header">
        <strong>
          Automations{' '}
          <Hint text="Run prompts on a schedule or via webhook on any paired computer. Runs use your normal quota, approval, and notification settings." />
        </strong>
        <span className="muted small">
          {tasks === null ? 'loading…' : `${tasks.length} automation${tasks.length === 1 ? '' : 's'}`}
        </span>
        <span className="spacer" />
        {!formOpen ? (
          <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
            <Icon name="plus" size={14} />
            <span>New automation</span>
          </Button>
        ) : null}
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="scheduled-body">
        {error ? (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        ) : null}
        {actionError ? (
          <Banner tone="danger" role="alert">
            {actionError}
          </Banner>
        ) : null}

        {formOpen ? (
          <TaskForm
            key={editing?.id ?? 'new'}
            devices={devices}
            projects={projects}
            conversations={conversations}
            initial={editing ?? undefined}
            onCancel={() => {
              setCreating(false)
              setEditing(null)
            }}
            onSaved={() => {
              setCreating(false)
              setEditing(null)
              void load()
            }}
          />
        ) : null}

        {!formOpen && tasks !== null && tasks.length === 0 ? (
          <EmptyState
            title="No automations yet"
            description="Create one to run a prompt on a schedule or trigger it from a webhook."
          />
        ) : null}

        {!formOpen && tasks !== null ? (
          <ul className="scheduled-list">
            {tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                now={now}
                busy={busyId === task.id}
                expanded={expandedId === task.id}
                runs={runsByTask[task.id]}
                confirmingDelete={confirmDeleteId === task.id}
                onToggleEnabled={() => void toggleEnabled(task)}
                onRunNow={() => void runNow(task)}
                onToggleHistory={() => toggleHistory(task.id)}
                onEdit={() => setEditing(task)}
                onRequestDelete={() => setConfirmDeleteId(task.id)}
                onConfirmDelete={() => void remove(task)}
                onCancelDelete={() => setConfirmDeleteId(null)}
                onOpenConversation={onOpenConversation}
                onChanged={() => void load()}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  )
}

function TaskRow({
  task,
  now,
  busy,
  expanded,
  runs,
  confirmingDelete,
  onToggleEnabled,
  onRunNow,
  onToggleHistory,
  onEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  onOpenConversation,
  onChanged,
}: {
  task: ScheduledTask
  now: number
  busy: boolean
  expanded: boolean
  runs: ScheduledTaskRun[] | undefined
  confirmingDelete: boolean
  onToggleEnabled: () => void
  onRunNow: () => void
  onToggleHistory: () => void
  onEdit: () => void
  onRequestDelete: () => void
  onConfirmDelete: () => void
  onCancelDelete: () => void
  onOpenConversation: (conversationId: string) => void
  onChanged: () => void
}) {
  const [webhookOpen, setWebhookOpen] = useState(false)
  const scheduleMeta = `${describeSchedule(task.cron, task.timezone, task.runOnce)} · ${task.deviceName ?? 'device'} · ${
    task.conversationId
      ? `into “${task.conversationTitle ?? 'a conversation'}”`
      : task.projectName
        ? `fresh chat in ${task.projectName}`
        : 'fresh chat each run'
  }`
  const timingMeta = `${
    task.enabled
      ? task.nextRunAt
        ? `next run ${formatCountdown(task.nextRunAt, now)} (${new Date(task.nextRunAt).toLocaleString()})`
        : task.cron === NEVER_CRON
          ? task.hasWebhook
            ? 'runs when its webhook is called'
            : 'webhook only — create a webhook in the menu'
          : 'enabled, no upcoming run'
      : 'paused'
  }${task.lastRunAt ? ` · last ran ${formatRelativeTime(task.lastRunAt)}` : ' · never ran'}`

  return (
    <li className={`scheduled-row${task.enabled ? '' : ' disabled'}`}>
      <SettingsItemRow
        icon="clock"
        title={task.name}
        active={task.enabled}
        tone={task.lastOutcome === 'failed' ? 'warn' : task.enabled ? 'ok' : 'default'}
        status={
          <span className="settings-inline-row">
            <StatusDot
              state={task.enabled ? 'ready' : 'idle'}
              label={task.enabled ? 'Active' : 'Paused'}
            />
            {task.hasWebhook ? <Tag tone="accent">Webhook</Tag> : null}
            {task.lastOutcome ? (
              <Tag
                tone={
                  task.lastOutcome === 'completed'
                    ? 'ok'
                    : task.lastOutcome === 'failed'
                      ? 'warn'
                      : 'neutral'
                }
                title={task.lastError ?? undefined}
              >
                last: {task.lastOutcome}
              </Tag>
            ) : null}
          </span>
        }
        detail={
          <div className="scheduled-detail-lines">
            <span>{scheduleMeta}</span>
            <span>{timingMeta}</span>
            {task.lastError ? (
              <span className="scheduled-error">Last error: {task.lastError}</span>
            ) : null}
          </div>
        }
        control={
          <>
            <Switch
              checked={task.enabled}
              disabled={busy}
              ariaLabel={`Enable ${task.name}`}
              onCheckedChange={() => onToggleEnabled()}
            />
            <Button variant="secondary" size="sm" disabled={busy} onClick={onRunNow}>
              <Icon name="play" size={13} />
              <span>Run now</span>
            </Button>
          </>
        }
        overflow={
          <DropdownMenu
            align="end"
            ariaLabel={`Actions for ${task.name}`}
            trigger={
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                aria-label={`More actions for ${task.name}`}
              >
                <Icon name="more-horizontal" size={15} />
              </Button>
            }
          >
            <DropdownMenuItem onClick={onToggleHistory}>
              <Icon name="clock" size={14} />
              <span>{expanded ? 'Hide history' : 'Run history'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => setWebhookOpen((open) => !open)}>
              <Icon name="globe" size={14} />
              <span>{webhookOpen ? 'Hide webhook' : task.hasWebhook ? 'Webhook (on)…' : 'Webhook…'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onEdit}>
              <Icon name="edit" size={14} />
              <span>Edit automation</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem danger onClick={onRequestDelete}>
              <Icon name="trash" size={14} />
              <span>Delete automation</span>
            </DropdownMenuItem>
          </DropdownMenu>
        }
      />
      {confirmingDelete ? (
        <Banner
          tone="danger"
          action={
            <ButtonGroup>
              <Button variant="danger" size="sm" disabled={busy} onClick={onConfirmDelete}>
                Delete
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={onCancelDelete}>
                Cancel
              </Button>
            </ButtonGroup>
          }
        >
          Delete automation <strong>{task.name}</strong>?
        </Banner>
      ) : null}
      {webhookOpen ? <WebhookPanel task={task} onChanged={onChanged} /> : null}
      {expanded ? (
        <div className="scheduled-history">
          {runs === undefined ? (
            <p className="empty-hint">Loading history…</p>
          ) : runs.length === 0 ? (
            <p className="empty-hint">No runs yet.</p>
          ) : (
            <ul className="scheduled-runs">
              {runs.map((run) => (
                <li key={run.id} className="scheduled-run">
                  <Tag
                    tone={
                      run.status === 'completed'
                        ? 'ok'
                        : run.status === 'failed'
                          ? 'warn'
                          : 'neutral'
                    }
                  >
                    {run.status}
                  </Tag>
                  <span className="muted small">
                    {run.kind === 'webhook'
                      ? 'webhook'
                      : run.kind === 'manual'
                      ? 'run now'
                      : run.kind === 'catch_up'
                        ? 'catch-up'
                        : 'scheduled'}{' '}
                    · {formatRelativeTime(run.firedAt)} ({new Date(run.firedAt).toLocaleString()})
                  </span>
                  {run.error ? <span className="scheduled-error small">{run.error}</span> : null}
                  {run.conversationId ? (
                    <button
                      type="button"
                      className="ghost small"
                      onClick={() => onOpenConversation(run.conversationId!)}
                    >
                      Open conversation
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </li>
  )
}

/** Create, replace or remove one automation's webhook. The secret shows once. */
function WebhookPanel({ task, onChanged }: { task: ScheduledTask; onChanged: () => void }) {
  const [made, setMade] = useState<{ path: string; secret: string } | null>(null)
  const [copiedField, setCopiedField] = useState<'url' | 'secret' | null>(null)
  const [error, setError] = useState('')
  const act = async (work: () => Promise<{ path: string; secret: string } | null>) => {
    setError('')
    setCopiedField(null)
    try {
      setMade(await work())
      onChanged()
    } catch (err: unknown) {
      setError(errorMessage(err))
    }
  }
  const copyField = async (field: 'url' | 'secret', value: string) => {
    try {
      await copyText(value)
      setCopiedField(field)
      window.setTimeout(() => setCopiedField((cur) => (cur === field ? null : cur)), 2000)
    } catch {
      setError('Could not copy automatically — select and copy manually.')
    }
  }
  const url = made ? `${window.location.origin}${made.path}` : ''
  return (
    <div className="scheduled-history settings-stack-sm">
      <div className="muted small settings-inline-row">
        <span>Trigger this automation from external services.</span>
        <Hint text="Incoming webhook payloads are given to the agent as data only; they cannot change the device, folder, model, or approval policy." />
      </div>
      {error ? (
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      ) : null}
      {made ? (
        <Banner tone="warn" role="status">
          <div className="settings-stack-sm">
            <strong>Copy this secret now — it won&apos;t be shown again.</strong>
            <div className="code-copy-box">
              <code className="code-copy-value">{url}</code>
              <Button
                variant="ghost"
                size="sm"
                aria-label="Copy webhook URL"
                onClick={() => void copyField('url', url)}
              >
                <Icon name={copiedField === 'url' ? 'check' : 'copy'} size={14} />
              </Button>
            </div>
            <div className="code-copy-box">
              <code className="code-copy-value">{made.secret}</code>
              <Button
                variant="ghost"
                size="sm"
                aria-label="Copy webhook secret"
                onClick={() => void copyField('secret', made.secret)}
              >
                <Icon name={copiedField === 'secret' ? 'check' : 'copy'} size={14} />
              </Button>
            </div>
            <span className="muted small">
              Send as <code>Authorization: Bearer SECRET</code> or use as a GitHub webhook signing
              secret.
            </span>
          </div>
        </Banner>
      ) : null}
      <ButtonGroup>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void act(() => createTaskWebhook(task.id))}
        >
          {task.hasWebhook ? 'Replace secret' : 'Create webhook'}
        </Button>
        {task.hasWebhook ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void act(async () => (await deleteTaskWebhook(task.id), null))}
          >
            Remove webhook
          </Button>
        ) : null}
      </ButtonGroup>
    </div>
  )
}

/** A date that never comes (30 February): a task only its webhook or Run now starts. */
const NEVER_CRON = '0 0 30 2 *'

/** `2026-03-09T14:30` to the cron fields of that minute; the hub turns the task off after it fires. */
function onceCron(at: string): string {
  const match = /^\d{4}-(\d\d)-(\d\d)T(\d\d):(\d\d)$/.exec(at)
  if (!match) throw new Error('pick a date and time')
  const ahead = new Date(at).getTime() - Date.now()
  if (ahead < 0 || ahead > 364 * 86_400_000) throw new Error('pick a time within the next year')
  return `${Number(match[4])} ${Number(match[3])} ${Number(match[2])} ${Number(match[1])} *`
}

/** `in 3h 04m` / `due now` for a future ISO instant. */
function formatCountdown(iso: string, now: number): string {
  const diff = Date.parse(iso) - now
  if (Number.isNaN(diff)) return iso
  if (diff <= 0) return 'due now'
  return `in ${formatElapsed(diff)}`
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** Friendly one-line description of a stored cron expression. */
export function describeSchedule(cron: string, timezone: string, runOnce = false): string {
  if (cron === NEVER_CRON) return 'No schedule'
  const once = runOnce ? /^(\d+) (\d+) (\d+) (\d+) \*$/.exec(cron) : null
  if (once) {
    const [, minute, hour, day, month] = once
    return `Once on ${month!.padStart(2, '0')}-${day!.padStart(2, '0')} at ${hour!.padStart(2, '0')}:${minute!.padStart(2, '0')} (${timezone})`
  }
  const inferred = inferPreset(cron)
  switch (inferred.preset) {
    case 'hourly':
      return `Hourly (${timezone})`
    case 'daily':
      return `Daily at ${inferred.time} (${timezone})`
    case 'weekdays':
      return `Weekdays at ${inferred.time} (${timezone})`
    case 'weekly':
      return `Weekly on ${WEEKDAY_NAMES[inferred.weekday ?? 1]} at ${inferred.time} (${timezone})`
    default:
      return `Cron ${cron} (${timezone})`
  }
}

interface InferredPreset {
  preset: SchedulePresetId
  time: string
  weekday: number
  cron: string
}

/** Recover the preset a stored cron expression came from, for the edit form. */
function inferPreset(cron: string): InferredPreset {
  const fallback: InferredPreset = { preset: 'custom', time: '09:00', weekday: 1, cron }
  if (cron === '0 * * * *') return { ...fallback, preset: 'hourly' }
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(cron)
  if (!match) return fallback
  const time = `${match[2]!.padStart(2, '0')}:${match[1]!.padStart(2, '0')}`
  if (match[3] === '*') return { ...fallback, preset: 'daily', time }
  if (match[3] === '1-5') return { ...fallback, preset: 'weekdays', time }
  return { ...fallback, preset: 'weekly', time, weekday: Number(match[3]) }
}

/* ------------------------------------------------------------ task form -- */

function TaskForm({
  devices,
  projects,
  conversations,
  initial,
  onCancel,
  onSaved,
}: {
  devices: Device[]
  projects: Project[]
  conversations: Conversation[]
  initial?: ScheduledTask
  onCancel: () => void
  onSaved: () => void
}) {
  const inferred = inferPreset(initial?.cron ?? '0 9 * * *')
  // A saved one-off has no year in its cron, so editing shows it as that cron.
  const [at, setAt] = useState('')
  const [name, setName] = useState(initial?.name ?? '')
  const [prompt, setPrompt] = useState(initial?.prompt ?? '')
  const [preset, setPreset] = useState<SchedulePresetId | 'once' | 'never'>(
    initial?.cron === NEVER_CRON ? 'never' : inferred.preset,
  )
  const [time, setTime] = useState(inferred.time)
  const [weekday, setWeekday] = useState(inferred.weekday)
  const [cronRaw, setCronRaw] = useState(initial?.cron ?? '0 9 * * *')
  const [timezone, setTimezone] = useState(
    initial?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
  )
  const [boundConversationId, setBoundConversationId] = useState(initial?.conversationId ?? '')
  const [deviceId, setDeviceId] = useState(initial?.deviceId ?? devices[0]?.id ?? '')
  const [model, setModel] = useState(initial?.model ?? '')
  const [cwd, setCwd] = useState(initial?.cwd ?? '')
  const [projectId, setProjectId] = useState(initial?.projectId ?? '')
  const [planMode, setPlanMode] = useState(initial?.planMode ?? false)
  const [enabled, setEnabled] = useState(initial?.enabled ?? true)
  const [listing, setListing] = useState<DeviceProviders | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const boundConversation = conversations.find((c) => c.id === boundConversationId)
  const effectiveDeviceId = boundConversation ? boundConversation.deviceId : deviceId
  const providers = listingFor(listing, effectiveDeviceId)

  // Keep the device selection valid as devices load or disappear (fresh mode).
  useEffect(() => {
    if (boundConversationId) return
    if (devices.length === 0) {
      setDeviceId('')
    } else if (!devices.some((device) => device.id === deviceId)) {
      setDeviceId(devices[0]!.id)
    }
  }, [devices, deviceId, boundConversationId])

  // Models for the chosen device, mirroring the conversation form: the
  // picker only offers what the device's agent can actually run.
  useEffect(() => {
    if (!effectiveDeviceId || boundConversationId) {
      setListing(null)
      setModelsError('')
      setModelsLoading(false)
      return
    }
    let cancelled = false
    setModelsLoading(true)
    setModelsError('')
    getDeviceProviders(effectiveDeviceId)
      .then((listed) => {
        if (!cancelled) setListing(listed)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setListing(null)
          setModelsError(errorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [effectiveDeviceId, boundConversationId])

  // Before the list arrives nothing is sent, and the hub fills in the default.
  const newTaskDefault = initial ? undefined : providers?.chatDefault

  let compiledCron = ''
  let cronError = ''
  try {
    compiledCron =
      preset === 'once'
        ? onceCron(at)
        : preset === 'never'
          ? NEVER_CRON
          : compileSchedulePreset(preset, { time, weekday, cron: cronRaw })
  } catch (err: unknown) {
    cronError = errorMessage(err)
  }

  const runOnce = preset === 'once' || (preset === 'custom' && initial?.runOnce === true)
  const nextPreview = cronError || !compiledCron ? null : describeSchedule(compiledCron, timezone, runOnce)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || cronError || !compiledCron || !effectiveDeviceId) return
    setBusy(true)
    setError('')
    try {
      const input: CreateScheduledTaskInput = {
        name: name.trim(),
        prompt: prompt.trim(),
        deviceId: effectiveDeviceId,
        cron: compiledCron,
        runOnce,
        timezone: timezone.trim(),
        enabled,
        conversationId: boundConversationId || null,
        ...(boundConversationId
          ? {}
          : {
              // The first allowed model is not saved, so the task follows a change of rules.
              model: model || (newTaskDefault?.source !== 'rules' && newTaskDefault?.model) || null,
              cwd: cwd.trim() || null,
              projectId: projectId || null,
              planMode,
            }),
      }
      if (initial) await updateScheduledTask(initial.id, input)
      else await createScheduledTask(input)
      onSaved()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="scheduled-form" onSubmit={(event) => void handleSubmit(event)}>
      <h3 className="scheduled-form-title">{initial ? `Edit “${initial.name}”` : 'New automation'}</h3>
      {error ? (
        <div className="error" role="alert">
          {error}
        </div>
      ) : null}

      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} />
      </label>
      <label>
        Prompt
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          required
          rows={3}
          placeholder="The prompt the agent runs, unattended, at each fire"
        />
      </label>

      <div className="scheduled-form-grid">
        <label>
          Schedule
          <select
            value={preset}
            onChange={(e) => setPreset(e.target.value as SchedulePresetId | 'once' | 'never')}
          >
            <option value="hourly">Hourly</option>
            <option value="daily">Daily</option>
            <option value="weekdays">Weekdays (Mon–Fri)</option>
            <option value="weekly">Weekly</option>
            <option value="custom">Custom cron…</option>
            <option value="once">Once, at a set time</option>
            <option value="never">No schedule (webhook only)</option>
          </select>
        </label>
        {preset === 'daily' || preset === 'weekdays' || preset === 'weekly' ? (
          <label>
            Time
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} required />
          </label>
        ) : null}
        {preset === 'once' ? (
          <label>
            Run at
            <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} required />
          </label>
        ) : null}
        {preset === 'weekly' ? (
          <label>
            Day
            <select value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
              {WEEKDAY_NAMES.map((label, index) => (
                <option key={label} value={index}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {preset === 'custom' ? (
          <label>
            Cron (5 fields)
            <input
              value={cronRaw}
              onChange={(e) => setCronRaw(e.target.value)}
              placeholder="0 9 * * *"
              required
            />
          </label>
        ) : null}
        <label>
          Timezone
          <input
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
            placeholder="America/New_York"
            required
          />
        </label>
      </div>
      <p className="muted small">
        {cronError
          ? `Schedule problem: ${cronError}`
          : nextPreview
            ? `${nextPreview} — cron \`${compiledCron}\`, evaluated in ${timezone || 'the chosen timezone'}.`
            : ''}
      </p>

      <label>
        Run into
        <select
          value={boundConversationId}
          onChange={(e) => setBoundConversationId(e.target.value)}
        >
          <option value="">A fresh conversation each time</option>
          {conversations.map((conversation) => (
            <option key={conversation.id} value={conversation.id}>
              Existing: {conversation.title}
            </option>
          ))}
        </select>
      </label>

      {boundConversation ? (
        <p className="muted small">
          Fires run in “{boundConversation.title}” with that conversation&apos;s own device, model
          and settings; the target fields below do not apply.
        </p>
      ) : (
        <>
          <div className="scheduled-form-grid">
            <label>
              Device
              <select
                value={deviceId}
                onChange={(e) => {
                  setDeviceId(e.target.value)
                  setModel('')
                }}
                required
              >
                {devices.length === 0 ? (
                  <option value="" disabled>
                    Add a device first
                  </option>
                ) : null}
                {devices.map((device) => (
                  <option key={device.id} value={device.id}>
                    {device.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Model
              <select value={model} onChange={(e) => setModel(e.target.value)} disabled={modelsLoading}>
                <option value="">
                  {modelsLoading
                    ? 'Loading models…'
                    : newTaskDefault?.model
                      ? `Default (${newTaskDefault.model})`
                      : initial || newTaskDefault
                        ? 'Device default'
                        : 'Default'}
                </option>
                {(providers?.providers ?? []).map((provider) => (
                  <optgroup key={provider.id} label={provider.name}>
                    {provider.models.map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <label>
              Project (optional)
              <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">No project</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Working directory (optional)
              <input
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="Device user's home"
              />
            </label>
          </div>
          {modelsError ? (
            <p className="muted small">
              Could not list this device&apos;s models ({modelsError}); the default model will be
              used unless you pick one after fixing that.
            </p>
          ) : null}
          <label className="scheduled-toggle">
            <input
              type="checkbox"
              checked={planMode}
              onChange={(e) => setPlanMode(e.target.checked)}
            />{' '}
            Plan mode (the agent plans before it acts)
          </label>
        </>
      )}

      <label className="scheduled-toggle">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />{' '}
        Enabled (fires on schedule)
      </label>

      <div className="scheduled-form-actions">
        <button type="submit" disabled={busy || Boolean(cronError) || !effectiveDeviceId}>
          {busy ? 'Saving…' : initial ? 'Save task' : 'Create task'}
        </button>
        <button type="button" className="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  )
}
