import { useState } from 'react'
import type { ReactNode } from 'react'
import type { ChatDefault, ConversationApprovalMode, DeviceProviders, DeviceSandboxMode, HarnessId, PlanUsage } from '@morehelm/shared'
import { OWNER_AGENTS, isOwnerAgent, modelFactsLine, modelOptionSuffix } from '@morehelm/shared'
import {
  autoNeedsConfirm,
  COMPOSER_MODES,
  composerModeSettings,
  type ComposerMode,
  type ComposerModeState,
} from '../composer-mode.js'
import { chatDefaultSource } from '../default-models.js'
import { Button, ButtonGroup, Input, Popover } from '../ui/index.js'
import { EFFORT_OPTIONS, Segmented, type ComposerEffort } from './ComposerControls.js'

export interface ComposerWhere {
  name: string
  /** Class of the status dot. */
  status: string
  sandbox: DeviceSandboxMode
  computers: readonly { id: string; name: string; status: string; current: boolean; hint: string }[]
  /** Shown above the list, e.g. that another computer means a new chat. */
  note?: ReactNode
  onPick: (id: string) => void
  folder: string
  /** Absent when the folder cannot be changed. */
  onPickFolder?: () => void
  actions: readonly { label: string; onSelect: () => void }[]
}

export interface ComposerModel {
  /** Set when the chat runs Claude or Codex, or could. */
  agent?: {
    value: HarnessId
    choose?: {
      options: readonly HarnessId[]
      onChange: (agent: HarnessId) => void
      /** What choosing does, when there is a chat to carry over. */
      note?: string
    }
  }
  /** The plan of the Claude or Codex account, as it last reported it. */
  plan?: PlanUsage | null
  providers: DeviceProviders | null
  /** New chats only: what sending without a choice uses. */
  chatDefault?: ChatDefault
  loading: boolean
  /** Chosen model id, or null for the computer's default. */
  value: string | null
  disabled: boolean
  onChange: (id: string | null) => void
  /** Absent in chats that do not send an effort. */
  effort?: { value: ComposerEffort; onChange: (effort: ComposerEffort) => void }
}

export interface ComposerModeChoice {
  state: ComposerModeState
  sandbox: DeviceSandboxMode
  computerName: string
  disabled: boolean
  onChange: (settings: { planMode: boolean; approvalMode: ConversationApprovalMode }) => void
}

export interface ComposerSetupProps {
  where: ComposerWhere
  model?: ComposerModel
  mode?: ComposerModeChoice
  disabled?: boolean
}

/** More models than this get a filter box. */
const FILTER_FROM = 8

/** The end of a path, which tells folders apart better than its start. */
function shortFolder(path: string, parts = 1): string {
  const names = path.split(/[\\/]/).filter(Boolean)
  return names.length > parts && parts > 1 ? `…/${names.slice(-parts).join('/')}` : names.slice(-parts).join('/') || path
}

function modelName(model: ComposerModel): string {
  const id = model.value ?? model.chatDefault?.model ?? model.providers?.defaultModel
  if (!id) return model.loading ? 'Loading models…' : 'Default model'
  const known = model.providers?.providers.flatMap((p) => p.models).find((m) => m.id === id)
  // Agents often name models "Provider / Model"; the menu shows the provider.
  const name = known?.name ?? id
  return name.slice(name.lastIndexOf('/') + 1).trim() || name
}

function agentLabel(id: HarnessId): string {
  return isOwnerAgent(id) ? OWNER_AGENTS[id].name : 'OpenCode'
}

/**
 * Where the agent runs, which model it uses and what it may do without
 * asking: three buttons, or one that opens all three on a small screen.
 */
export function ComposerSetup({ where, model, mode, disabled = false }: ComposerSetupProps) {
  const [open, setOpen] = useState<'where' | 'model' | 'mode' | 'all' | null>(null)
  const close = () => setOpen(null)
  const toggle = (id: Exclude<typeof open, null>) => (next: boolean) => setOpen(next ? id : null)

  const whereLabel = where.folder ? `${where.name} / ${shortFolder(where.folder)}` : where.name
  const agentName = model?.agent && model.agent.value !== 'opencode' ? `${agentLabel(model.agent.value)} · ` : ''
  const modelLabel = model && `${agentName}${modelName(model)}${model.effort ? ` · ${EFFORT_OPTIONS.find((e) => e.value === model.effort!.value)!.label}` : ''}`
  const modeLabel = mode && COMPOSER_MODES.find((m) => m.id === mode.state.mode)!.label
  const unguarded = mode?.state.mode === 'auto' && mode.sandbox === 'none'
  const dot = <span className={`dot ${where.status}`} aria-hidden="true" />

  return (
    <div className="composer-setup">
      <div className="composer-setup-wide">
        <Popover
          open={open === 'where'}
          onOpenChange={toggle('where')}
          side="top"
          ariaLabel="Choose computer"
          className="composer-popover"
          trigger={
            <ChipButton label={`Computer: ${where.name}`} title={where.folder || where.name} disabled={disabled} lead={dot}>
              {whereLabel}
            </ChipButton>
          }
        >
          <WhereSection where={where} close={close} />
        </Popover>
        {model ? (
          <Popover
            open={open === 'model'}
            onOpenChange={toggle('model')}
            side="top"
            ariaLabel="Choose model"
            className="composer-popover"
            trigger={
              <ChipButton label={`Model: ${modelLabel}`} disabled={disabled}>
                {modelLabel}
              </ChipButton>
            }
          >
            <ModelSection model={model} close={close} />
          </Popover>
        ) : null}
        {mode ? (
          <Popover
            open={open === 'mode'}
            onOpenChange={toggle('mode')}
            side="top"
            ariaLabel="Choose mode"
            className="composer-popover"
            trigger={
              <ChipButton
                label={`Mode: ${modeLabel}`}
                title={unguarded ? 'Runs anything without asking. This computer has no sandbox.' : undefined}
                disabled={disabled}
                tone={unguarded ? 'warn' : mode.state.mode === 'ask' ? undefined : 'active'}
              >
                {modeLabel}
              </ChipButton>
            }
          >
            <ModeSection mode={mode} close={close} />
          </Popover>
        ) : null}
      </div>
      <div className="composer-setup-compact">
        <Popover
          open={open === 'all'}
          onOpenChange={toggle('all')}
          side="top"
          ariaLabel="Computer, model and mode"
          className="composer-popover"
          trigger={
            <ChipButton
              label={`Setup: ${[whereLabel, modelLabel, modeLabel].filter(Boolean).join(', ')}`}
              disabled={disabled}
              lead={dot}
              tone={unguarded ? 'warn' : undefined}
            >
              {/* The mode goes first: it is the part that must not be cut off. */}
              {[modeLabel, whereLabel, modelLabel].filter(Boolean).join(' · ')}
            </ChipButton>
          }
        >
          <div className="composer-controls-stack">
            {mode ? <ModeSection mode={mode} close={close} /> : null}
            <WhereSection where={where} close={close} />
            {model ? <ModelSection model={model} close={close} /> : null}
          </div>
        </Popover>
      </div>
    </div>
  )
}

function ChipButton({
  label,
  title,
  disabled,
  tone,
  lead,
  children,
  ...trigger
}: {
  label: string
  title?: string
  disabled?: boolean
  tone?: 'active' | 'warn'
  lead?: ReactNode
  children: ReactNode
}) {
  return (
    // Radix passes the popover's ref and handlers through `trigger`.
    <button
      type="button"
      className={tone ? `composer-chip-btn ${tone}` : 'composer-chip-btn'}
      aria-label={label}
      title={title}
      disabled={disabled}
      {...trigger}
    >
      {lead}
      <span className="composer-chip-label">{children}</span>
      <span className="composer-caret" aria-hidden="true">
        ▾
      </span>
    </button>
  )
}

function WhereSection({ where, close }: { where: ComposerWhere; close: () => void }) {
  return (
    <div className="composer-controls-section">
      <div className="composer-popover-title">Computer</div>
      {where.note ? <p className="muted small composer-popover-note">{where.note}</p> : null}
      <ul className="composer-popover-list">
        {where.computers.map((computer) => (
          <li key={computer.id}>
            <button
              type="button"
              className={computer.current ? 'composer-popover-item selected' : 'composer-popover-item'}
              aria-current={computer.current || undefined}
              onClick={() => {
                close()
                if (!computer.current) where.onPick(computer.id)
              }}
            >
              <span className={`dot ${computer.status}`} aria-hidden="true" />
              <span className="composer-popover-item-name">{computer.name}</span>
              <span className="muted small">{computer.hint}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="muted small composer-popover-note">
        {where.sandbox === 'workspace'
          ? 'Sandbox: the agent can only change files in one folder.'
          : where.sandbox === 'read-only'
            ? 'Sandbox: the agent can read files but not change them.'
            : 'No sandbox: the agent can reach everything your account can on this computer.'}
      </p>
      <div className="composer-folder-row">
        <span className="composer-folder-path" title={where.folder || undefined}>
          {where.folder ? `Folder: ${shortFolder(where.folder, 2)}` : 'Default folder'}
        </span>
        {where.onPickFolder ? (
          <Button
            size="sm"
            onClick={() => {
              close()
              where.onPickFolder?.()
            }}
          >
            Change…
          </Button>
        ) : null}
      </div>
      {where.actions.length > 0 ? (
        <div className="composer-popover-foot">
          {where.actions.map((action) => (
            <Button
              key={action.label}
              variant="ghost"
              size="sm"
              onClick={() => {
                close()
                action.onSelect()
              }}
            >
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function ModelSection({ model, close }: { model: ComposerModel; close: () => void }) {
  const [filter, setFilter] = useState('')
  const groups = (model.providers?.providers ?? []).filter((provider) => provider.models.length > 0)
  const all = groups.flatMap((provider) => provider.models)
  const wanted = filter.trim().toLowerCase()
  const defaultId = model.chatDefault?.model ?? model.providers?.defaultModel ?? null
  const defaultName = all.find((m) => m.id === defaultId)?.name ?? defaultId
  const choose = (id: string | null) => {
    close()
    if (id !== model.value) model.onChange(id)
  }
  const option = (id: string | null, name: string, hint: string, title?: string) => (
    <li key={id ?? 'default'}>
      <button
        type="button"
        className={model.value === id ? 'composer-popover-item selected' : 'composer-popover-item'}
        aria-current={model.value === id || undefined}
        title={title}
        disabled={model.disabled}
        onClick={() => choose(id)}
      >
        <span className="composer-popover-item-name">{name}</span>
        {hint ? <span className="muted small">{hint}</span> : null}
      </button>
    </li>
  )

  return (
    <div className="composer-controls-section">
      {model.agent?.choose ? (
        <Segmented
          label="Agent"
          options={model.agent.choose.options.map((id) => ({
            value: id,
            label: agentLabel(id),
            hint: isOwnerAgent(id) ? `${agentLabel(id)} on your own sign-in on this computer` : 'OpenCode, with the models set up here',
          }))}
          value={model.agent.value}
          disabled={model.disabled}
          onChange={model.agent.choose.onChange}
        />
      ) : null}
      {model.agent?.choose?.note ? <div className="muted small">{model.agent.choose.note}</div> : null}
      {model.plan ? (
        <div className="muted small" role="group" aria-label="Plan left">
          {model.plan.meters.map((meter) => (
            <div key={meter.label}>
              {meter.label}: {Math.floor(100 - meter.usedPercent)}% left
              {meter.resetsAt ? `, resets ${new Date(meter.resetsAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : ''}
            </div>
          ))}
          <div>As reported {new Date(model.plan.at).toLocaleTimeString([], { timeStyle: 'short' })}.</div>
        </div>
      ) : null}
      <div className="composer-popover-title">Model</div>
      {all.length > FILTER_FROM ? (
        <Input
          type="search"
          aria-label="Filter models"
          placeholder="Filter models"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      ) : null}
      <div className="composer-model-list">
        {wanted ? null : (
          <ul className="composer-popover-list">
            {option(null, defaultName ? `Default (${defaultName})` : 'Default', model.loading ? 'Loading…' : chatDefaultSource(model.chatDefault))}
            {model.value !== null && !all.some((m) => m.id === model.value)
              ? option(model.value, model.value, 'No longer offered')
              : null}
          </ul>
        )}
        {groups.map((provider) => {
          const shown = provider.models.filter(
            (m) => !wanted || `${m.name} ${m.id} ${provider.name}`.toLowerCase().includes(wanted),
          )
          if (shown.length === 0) return null
          return (
            <div key={provider.id} role="group" aria-label={provider.name}>
              <div className="muted small composer-model-provider">{provider.name}</div>
              <ul className="composer-popover-list">
                {shown.map((m) => option(m.id, m.name, modelOptionSuffix(m).trim(), modelFactsLine(m) || undefined))}
              </ul>
            </div>
          )
        })}
      </div>
      {model.effort ? (
        <Segmented label="Thinking effort" options={EFFORT_OPTIONS} value={model.effort.value} onChange={model.effort.onChange} />
      ) : null}
    </div>
  )
}

function ModeSection({ mode, close }: { mode: ComposerModeChoice; close: () => void }) {
  const [confirming, setConfirming] = useState(false)
  const apply = (id: ComposerMode) => {
    close()
    mode.onChange(composerModeSettings(id, mode.sandbox))
  }
  return (
    <div className="composer-controls-section">
      <div className="composer-popover-title">Mode</div>
      <ul className="composer-popover-list">
        {COMPOSER_MODES.map(({ id, label, description }) => {
          const blocked = id === 'edits' || id === 'auto' ? mode.state.autoBlocked : null
          const current = mode.state.mode === id
          return (
            <li key={id}>
              <button
                type="button"
                className={current ? 'composer-popover-item selected' : 'composer-popover-item'}
                aria-current={current || undefined}
                disabled={mode.disabled || blocked !== null}
                onClick={() => {
                  if (current) close()
                  else if (id === 'auto' && autoNeedsConfirm(mode.sandbox)) setConfirming(true)
                  else apply(id)
                }}
              >
                <span className="composer-mode-copy">
                  <span>{label}</span>
                  <span className="muted small">{blocked ?? description}</span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {confirming ? (
        <div className="composer-mode-confirm" role="alert">
          <p className="small">
            {mode.computerName} has no sandbox. In Auto, the agent can run any command there without asking.
          </p>
          <ButtonGroup>
            <Button variant="primary" size="sm" onClick={() => apply('auto')}>
              Use Auto
            </Button>
            <Button size="sm" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </ButtonGroup>
        </div>
      ) : null}
    </div>
  )
}
