import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  ChatDefault,
  ConversationApprovalMode,
  DeviceProviders,
  DeviceSandboxMode,
  HarnessId,
  PlanUsage,
  ProviderModel,
} from '@morehelm/shared'
import {
  EFFORT_LEVEL_META,
  OWNER_AGENTS,
  isOwnerAgent,
  modelFactsLine,
  modelOptionSuffix,
} from '@morehelm/shared'
import { resolveComposerEffortState } from '../composer-effort.js'
import {
  autoNeedsConfirm,
  COMPOSER_MODES,
  composerModeSettings,
  type ComposerMode,
  type ComposerModeState,
} from '../composer-mode.js'
import { chatDefaultSource } from '../default-models.js'
import { dotToStatusDotState } from '../device-state.js'
import { readFavoriteModels, toggleFavoriteModel } from '../ux-wave2.js'
import { BrandIcon } from './BrandIcon.js'
import { Button, ButtonGroup, Icon, Input, MeterBar, Popover, StatusDot, type IconName } from '../ui/index.js'
import { Segmented, type ComposerEffort } from './ComposerControls.js'
import { EffortControl } from './EffortControl.js'

export interface ComposerWhere {
  name: string
  /** Canonical status or legacy dot class. */
  status: string
  sandbox: DeviceSandboxMode
  computers: readonly { id: string; name: string; status: string; current: boolean; hint: string }[]
  /** Shown above the list, e.g. that another device means a new chat. */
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
  /** Chosen model id, or null for the device's default. */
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

const FILTER_FROM = 4

const MODE_ICON: Record<ComposerMode, IconName> = {
  ask: 'shield',
  edits: 'edit',
  plan: 'book-open',
  auto: 'sparkles',
}

/** The end of a path, which tells folders apart better than its start. */
function shortFolder(path: string, parts = 1): string {
  const names = path.split(/[\\/]/).filter(Boolean)
  return names.length > parts && parts > 1
    ? `…/${names.slice(-parts).join('/')}`
    : names.slice(-parts).join('/') || path
}

function activeModelId(model: ComposerModel): string | null {
  return model.value ?? model.chatDefault?.model ?? model.providers?.defaultModel ?? null
}

function activeModel(model: ComposerModel): ProviderModel | null {
  const id = activeModelId(model)
  if (!id) return null
  return model.providers?.providers.flatMap((p) => p.models).find((m) => m.id === id) ?? null
}

function modelName(model: ComposerModel): string {
  const id = activeModelId(model)
  if (!id) return model.loading ? 'Loading models…' : 'Default model'
  const known = activeModel(model)
  // Agents often name models "Provider / Model"; the menu shows the provider.
  const name = known?.name ?? id
  return name.slice(name.lastIndexOf('/') + 1).trim() || name
}

function activeModelBrand(model: ComposerModel): string {
  const id = activeModelId(model)
  if (id) {
    const provider = model.providers?.providers.find((p) => p.models.some((m) => m.id === id))
    if (provider) return provider.id || provider.name
    return id
  }
  if (model.agent && model.agent.value !== 'opencode') return model.agent.value
  return 'model'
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
  const effortShort = model?.effort
    ? EFFORT_LEVEL_META[
        resolveComposerEffortState({
          harness: model.agent?.value ?? 'opencode',
          model: activeModel(model),
          requested: model.effort.value,
        }).effective
      ].label
    : ''
  const modelLabel =
    model && `${agentName}${modelName(model)}${effortShort ? ` · ${effortShort}` : ''}`
  const modeLabel = mode && COMPOSER_MODES.find((m) => m.id === mode.state.mode)!.label
  const unguarded = mode?.state.mode === 'auto' && mode.sandbox === 'none'
  const dotState = dotToStatusDotState(where.status)
  const dot = <StatusDot state={dotState} size="sm" />
  const modeIconName: IconName = unguarded
    ? 'alert-circle'
    : mode
      ? MODE_ICON[mode.state.mode]
      : 'shield'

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
            <ChipButton
              label={`Computer: ${where.name}`}
              title={where.folder || where.name}
              disabled={disabled}
              lead={dot}
              extraClass="composer-device-chip"
            >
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
            className="composer-popover composer-model-popover composer-model-popover-only"
            trigger={
              <ChipButton
                label={`Model: ${modelLabel}`}
                disabled={disabled}
                lead={<BrandIcon name={activeModelBrand(model)} fallback="model" size={14} />}
                extraClass="composer-model-chip"
              >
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
            className="composer-popover composer-mode-popover"
            trigger={
              <ChipButton
                label={`Mode: ${modeLabel}`}
                title={
                  unguarded
                    ? 'Runs anything without asking. This device has no sandbox.'
                    : undefined
                }
                disabled={disabled}
                tone={unguarded ? 'warn' : mode.state.mode === 'ask' ? undefined : 'active'}
                lead={<Icon name={modeIconName} size={14} />}
                extraClass="composer-mode-chip"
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
          className="composer-popover composer-model-popover"
          trigger={
            <ChipButton
              label={`Setup: ${[whereLabel, modelLabel, modeLabel].filter(Boolean).join(', ')}`}
              disabled={disabled}
              lead={dot}
              tone={unguarded ? 'warn' : undefined}
              extraClass="composer-compact-chip"
            >
              {/* Mode goes first so safety posture is never cut off on mobile. */}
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
  extraClass,
  children,
  ...trigger
}: {
  label: string
  title?: string
  disabled?: boolean
  tone?: 'active' | 'warn'
  lead?: ReactNode
  extraClass?: string
  children: ReactNode
}) {
  const cls = ['composer-chip-btn', tone ?? '', extraClass ?? ''].filter(Boolean).join(' ')
  return (
    // Radix passes the popover's ref and handlers through `trigger`.
    <button
      type="button"
      className={cls}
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
      <div className="composer-popover-title">Device</div>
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
              <StatusDot state={dotToStatusDotState(computer.status)} size="sm" />
              <span className="composer-popover-item-name">{computer.name}</span>
              {computer.hint ? <span className="muted small">{computer.hint}</span> : null}
            </button>
          </li>
        ))}
      </ul>
      <p className="muted small composer-popover-note">
        {where.sandbox === 'workspace'
          ? 'Sandboxed to one folder.'
          : where.sandbox === 'read-only'
            ? 'Read-only sandbox.'
            : 'No sandbox: full account access on this device.'}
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
  const [selectedProvider, setSelectedProvider] = useState<string>('all')
  const [favorites, setFavorites] = useState<string[]>(() => readFavoriteModels())

  const groups = useMemo(
    () => (model.providers?.providers ?? []).filter((provider) => provider.models.length > 0),
    [model.providers],
  )
  const all = useMemo(() => groups.flatMap((provider) => provider.models), [groups])
  const favoriteModels = useMemo(() => {
    const favSet = new Set(favorites)
    return groups.flatMap((provider) =>
      provider.models
        .filter((m) => favSet.has(m.id))
        .map((m) => ({ model: m, providerId: provider.id, providerName: provider.name })),
    )
  }, [groups, favorites])

  const wanted = filter.trim().toLowerCase()
  const defaultId = model.chatDefault?.model ?? model.providers?.defaultModel ?? null
  const defaultName = all.find((m) => m.id === defaultId)?.name ?? defaultId

  const choose = (id: string | null) => {
    close()
    if (id !== model.value) model.onChange(id)
  }

  const handleToggleFav = (id: string) => {
    setFavorites((current) => toggleFavoriteModel(id, current))
  }

  const renderModelRow = (
    id: string | null,
    name: string,
    hint: string,
    options: { title?: string; brandKey?: string; allowFavorite?: boolean } = {},
  ) => {
    const isFav = id !== null && favorites.includes(id)
    return (
      <li key={id ?? 'default'} className="composer-model-row">
        <button
          type="button"
          className={model.value === id ? 'composer-popover-item selected' : 'composer-popover-item'}
          aria-current={model.value === id || undefined}
          title={options.title}
          disabled={model.disabled}
          onClick={() => choose(id)}
        >
          {options.brandKey ? (
            <BrandIcon name={options.brandKey} fallback="model" size={14} />
          ) : null}
          <span className="composer-popover-item-name">{name}</span>
          {hint ? <span className="muted small composer-model-hint">{hint}</span> : null}
        </button>
        {options.allowFavorite && id !== null ? (
          <button
            type="button"
            className={isFav ? 'composer-model-fav-btn active' : 'composer-model-fav-btn'}
            aria-label={isFav ? `Remove ${name} from favorites` : `Star ${name} as favorite`}
            aria-pressed={isFav}
            title={isFav ? 'Remove from favorites' : 'Add to favorites'}
            onClick={() => handleToggleFav(id)}
          >
            <Icon name="star" size={13} />
          </button>
        ) : null}
      </li>
    )
  }

  const showProviderRail = groups.length > 1 || favoriteModels.length > 0

  return (
    <div className="composer-controls-section composer-model-section">
      {model.agent?.choose ? (
        <Segmented
          label="Agent"
          options={model.agent.choose.options.map((id) => ({
            value: id,
            label: agentLabel(id),
            hint: isOwnerAgent(id)
              ? `${agentLabel(id)} on your local sign-in`
              : 'OpenCode with configured providers',
          }))}
          value={model.agent.value}
          disabled={model.disabled}
          onChange={model.agent.choose.onChange}
        />
      ) : null}
      {model.plan && model.plan.meters.length > 0 ? (
        <div className="composer-plan-meters" role="group" aria-label="Plan usage limits">
          {model.plan.meters.map((meter) => {
            const remaining = Math.max(0, Math.min(100, Math.floor(100 - meter.usedPercent)))
            const resetDetail = meter.resetsAt
              ? `Resets ${new Date(meter.resetsAt).toLocaleString([], {
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                })}`
              : undefined
            return (
              <MeterBar
                key={meter.label}
                mode="remaining"
                value={remaining}
                label={meter.label}
                valueText={`${remaining}% left`}
                detail={resetDetail}
              />
            )
          })}
          <span className="muted small">
            Updated {new Date(model.plan.at).toLocaleTimeString([], { timeStyle: 'short' })}
          </span>
        </div>
      ) : null}

      <div className="composer-model-head">
        <span className="composer-popover-title">Model</span>
        {all.length > FILTER_FROM || groups.length > 1 ? (
          <Input
            type="search"
            aria-label="Filter models"
            placeholder="Search models…"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className="composer-model-search"
          />
        ) : null}
      </div>

      {showProviderRail ? (
        <div className="composer-provider-pills" role="tablist" aria-label="Filter by provider">
          <button
            type="button"
            role="tab"
            aria-selected={selectedProvider === 'all'}
            className={
              selectedProvider === 'all' ? 'composer-provider-pill active' : 'composer-provider-pill'
            }
            onClick={() => setSelectedProvider('all')}
          >
            All
          </button>
          {favoriteModels.length > 0 ? (
            <button
              type="button"
              role="tab"
              aria-selected={selectedProvider === 'favorites'}
              className={
                selectedProvider === 'favorites'
                  ? 'composer-provider-pill active'
                  : 'composer-provider-pill'
              }
              onClick={() => setSelectedProvider('favorites')}
            >
              <Icon name="star" size={12} />
              <span>Favorites</span>
              <span className="composer-provider-pill-count">{favoriteModels.length}</span>
            </button>
          ) : null}
          {groups.map((provider) => (
            <button
              key={provider.id}
              type="button"
              role="tab"
              aria-selected={selectedProvider === provider.id}
              className={
                selectedProvider === provider.id
                  ? 'composer-provider-pill active'
                  : 'composer-provider-pill'
              }
              onClick={() => setSelectedProvider(provider.id)}
            >
              <BrandIcon name={provider.id || provider.name} fallback="model" size={13} />
              <span>{provider.name}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="composer-model-list">
        {!wanted && selectedProvider === 'all' ? (
          <ul className="composer-popover-list">
            {renderModelRow(
              null,
              defaultName ? `Default (${defaultName})` : 'Default',
              model.loading ? 'Loading…' : chatDefaultSource(model.chatDefault),
            )}
            {model.value !== null && !all.some((m) => m.id === model.value)
              ? renderModelRow(model.value, model.value, 'No longer offered')
              : null}
          </ul>
        ) : null}

        {selectedProvider === 'favorites' ? (
          favoriteModels.length > 0 ? (
            <ul className="composer-popover-list">
              {favoriteModels
                .filter(
                  ({ model: m, providerName }) =>
                    !wanted || `${m.name} ${m.id} ${providerName}`.toLowerCase().includes(wanted),
                )
                .map(({ model: m, providerId, providerName }) =>
                  renderModelRow(m.id, m.name, modelOptionSuffix(m).trim(), {
                    title: modelFactsLine(m) || undefined,
                    brandKey: providerId || providerName,
                    allowFavorite: true,
                  }),
                )}
            </ul>
          ) : (
            <p className="muted small composer-popover-note">Star any model to pin it here.</p>
          )
        ) : (
          <>
            {selectedProvider === 'all' && !wanted && favoriteModels.length > 0 ? (
              <div role="group" aria-label="Favorites">
                <div className="muted small composer-model-provider">
                  <Icon name="star" size={12} />
                  <span>Favorites</span>
                </div>
                <ul className="composer-popover-list">
                  {favoriteModels.map(({ model: m, providerId, providerName }) =>
                    renderModelRow(m.id, m.name, modelOptionSuffix(m).trim(), {
                      title: modelFactsLine(m) || undefined,
                      brandKey: providerId || providerName,
                      allowFavorite: true,
                    }),
                  )}
                </ul>
              </div>
            ) : null}
            {groups
              .filter((provider) => selectedProvider === 'all' || provider.id === selectedProvider)
              .map((provider) => {
                const shown = provider.models.filter(
                  (m) =>
                    !wanted ||
                    `${m.name} ${m.id} ${provider.name}`.toLowerCase().includes(wanted),
                )
                if (shown.length === 0) return null
                return (
                  <div key={provider.id} role="group" aria-label={provider.name}>
                    <div className="muted small composer-model-provider">
                      <BrandIcon name={provider.id || provider.name} fallback="model" size={13} />
                      <span>{provider.name}</span>
                    </div>
                    <ul className="composer-popover-list">
                      {shown.map((m) =>
                        renderModelRow(m.id, m.name, modelOptionSuffix(m).trim(), {
                          title: modelFactsLine(m) || undefined,
                          allowFavorite: true,
                        }),
                      )}
                    </ul>
                  </div>
                )
              })}
          </>
        )}
      </div>

      {model.effort ? (
        <div className="composer-model-effort">
          <EffortControl
            harness={model.agent?.value ?? 'opencode'}
            model={activeModel(model)}
            value={model.effort.value}
            disabled={model.disabled}
            onChange={model.effort.onChange}
          />
        </div>
      ) : null}
    </div>
  )
}

function ModeSection({ mode, close }: { mode: ComposerModeChoice; close: () => void }) {
  const [confirming, setConfirming] = useState(false)
  const [hoveredMode, setHoveredMode] = useState<ComposerMode | null>(null)
  const previewId = hoveredMode ?? mode.state.mode
  const previewMeta = COMPOSER_MODES.find((item) => item.id === previewId)!
  const previewBlocked =
    previewId === 'edits' || previewId === 'auto' ? mode.state.autoBlocked : null

  const apply = (id: ComposerMode) => {
    close()
    mode.onChange(composerModeSettings(id, mode.sandbox))
  }

  return (
    <div className="composer-controls-section">
      <div className="composer-popover-title">Approval mode</div>
      <div
        className="composer-mode-segmented"
        role="radiogroup"
        aria-label="Approval mode"
        onMouseLeave={() => setHoveredMode(null)}
      >
        {COMPOSER_MODES.map(({ id, label }) => {
          const blocked = id === 'edits' || id === 'auto' ? mode.state.autoBlocked : null
          const current = mode.state.mode === id
          const warnAuto = id === 'auto' && autoNeedsConfirm(mode.sandbox)
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={current}
              disabled={mode.disabled || blocked !== null}
              className={[
                'composer-mode-seg-btn',
                current ? 'selected' : '',
                warnAuto ? 'warn' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onMouseEnter={() => setHoveredMode(id)}
              onFocus={() => setHoveredMode(id)}
              onClick={() => {
                if (current) close()
                else if (id === 'auto' && autoNeedsConfirm(mode.sandbox)) setConfirming(true)
                else apply(id)
              }}
            >
              <Icon name={warnAuto ? 'alert-circle' : MODE_ICON[id]} size={13} />
              <span>{label}</span>
            </button>
          )
        })}
      </div>
      <p className="muted small composer-mode-preview" aria-live="polite">
        <strong>{previewMeta.label}:</strong> {previewBlocked ?? previewMeta.description}
      </p>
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
