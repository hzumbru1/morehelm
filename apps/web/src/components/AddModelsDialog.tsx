import { useState } from 'react'
import type { FormEvent } from 'react'
import type {
  Device,
  DeviceLocalProvider,
  DiscoveredModelServer,
  LocalProviderKind,
} from '@morehelm/shared'
import { modelFactsLine } from '@morehelm/shared'
import {
  ApiError,
  errorMessage,
  scanDeviceLocalProviders,
  setDeviceLocalProvider,
  setProviderCredential,
} from '../api.js'
import {
  KEY_PROVIDERS,
  SERVER_KINDS,
  computerProblem,
  countModels,
  keyProviderName,
  serverName,
} from '../computer-models.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  Field,
  Input,
  ListRow,
  Select,
  Tag,
  Textarea,
} from '../ui/index.js'
import { BrandIcon } from './BrandIcon.js'
import type { ComputerState } from './ProvidersSettings.js'
import type { SharedModelDraft } from './SharedModelsPanel.js'

export type AddModelsStep =
  | { step: 'choose' }
  /** `server` is set to change a saved one, `models` to fill in what a search found. */
  | {
      step: 'server'
      deviceId?: string
      kind?: LocalProviderKind
      server?: DeviceLocalProvider
      models?: string[]
      presetId?: string
      presetAddress?: string
    }
  | { step: 'key'; provider?: string; envVar?: string }
  | { step: 'chatgpt'; deviceId?: string }

/** Human message for a failed change to a model server or API key. */
export function providerActionError(err: unknown): string {
  if (!(err instanceof ApiError)) return errorMessage(err)
  if (err.status === 401) return 'Your session expired. Sign in again.'
  if (err.status === 403 && (!err.message || /^forbidden$/i.test(err.message.trim()))) {
    return 'Only workspace owners and admins can change this.'
  }
  return [0, 400, 403, 404, 409, 422, 502, 503].includes(err.status)
    ? err.message
    : `That did not work: ${err.message}`
}

interface AddModelsDialogProps {
  step: AddModelsStep
  devices: Device[]
  computers: Record<string, ComputerState>
  onStep: (step: AddModelsStep) => void
  onClose: () => void
  onReloadComputer: (deviceId: string) => void
  /** Open the workspace sharing form, empty or filled in from a server. */
  onShare: (draft?: SharedModelDraft) => void
  /** `deviceId` is set when only that computer changed. */
  onSaved: (message: string, deviceId?: string) => void
}

/** Add models: first the choice, then only the form for that choice. */
export function AddModelsDialog(props: AddModelsDialogProps) {
  const { step, devices, onStep, onClose, onShare } = props
  const noComputer = devices.length === 0
  const title =
    step.step === 'choose'
      ? 'Add models'
      : step.step === 'key'
        ? 'Add an API key'
        : step.step === 'chatgpt'
          ? 'Use a ChatGPT sign-in'
          : step.server
            ? `Change ${serverName(step.server)}`
            : 'Add a model server'

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={title}
      description={step.step === 'choose' ? 'Where do the models come from?' : undefined}
    >
      {step.step === 'choose' ? (
        <div>
          <ListRow disabled={noComputer} onClick={() => onStep({ step: 'server' })}>
            <span className="brand-choice-row">
              <BrandIcon name="unsloth" fallback="model" size={18} framed />
              <span className="brand-choice-copy">
                <strong>A model server on a computer</strong>
                <span className="providers-choice-note">
                  {noComputer
                    ? 'Add a computer in Devices first.'
                    : 'Ollama, LM Studio, Unsloth Studio, vLLM or similar. MoreHelm can look for it.'}
                </span>
              </span>
            </span>
          </ListRow>
          <ListRow onClick={() => onShare()}>
            <span className="brand-choice-row">
              <BrandIcon name="model" fallback="model" size={18} framed />
              <span className="brand-choice-copy">
                <strong>A model for the whole workspace</strong>
                <span className="providers-choice-note">
                  Set up one model server that everyone can use from any computer.
                </span>
              </span>
            </span>
          </ListRow>
          <ListRow onClick={() => onStep({ step: 'key' })}>
            <span className="brand-choice-row">
              <BrandIcon name="claude" fallback="model" size={18} framed />
              <span className="brand-choice-copy">
                <strong>An API key</strong>
                <span className="providers-choice-note">
                  From a provider such as OpenAI or Anthropic.
                </span>
              </span>
            </span>
          </ListRow>
          <ListRow disabled={noComputer} onClick={() => onStep({ step: 'chatgpt' })}>
            <span className="brand-choice-row">
              <BrandIcon name="openai" fallback="model" size={18} framed />
              <span className="brand-choice-copy">
                <strong>A ChatGPT sign-in</strong>
                <span className="providers-choice-note">
                  {noComputer
                    ? 'Add a computer in Devices first.'
                    : 'Use your ChatGPT Plus or Pro plan on one of your computers.'}
                </span>
              </span>
            </span>
          </ListRow>
        </div>
      ) : step.step === 'server' ? (
        <ServerForm {...props} step={step} />
      ) : step.step === 'key' ? (
        <KeyForm {...props} step={step} />
      ) : (
        <ChatGptSteps {...props} deviceId={step.deviceId} />
      )}
    </Dialog>
  )
}

function ComputerSelect({
  devices,
  value,
  onChange,
}: {
  devices: Device[]
  value: string
  onChange: (deviceId: string) => void
}) {
  return (
    <Field label="Computer" htmlFor="add-models-computer">
      <Select
        id="add-models-computer"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {devices.map((device) => (
          <option key={device.id} value={device.id}>
            {device.name}
          </option>
        ))}
      </Select>
    </Field>
  )
}

/** The computer most people mean: the first connected one that is not the hub itself. */
function firstComputer(devices: Device[]): string {
  return (
    devices.find((device) => device.kind === 'open-terminal' && !device.disconnectedAt) ?? devices[0]
  )?.id ?? ''
}

function ServerForm({
  step,
  devices,
  computers,
  onStep,
  onShare,
  onSaved,
  onReloadComputer,
}: AddModelsDialogProps & { step: Extract<AddModelsStep, { step: 'server' }> }) {
  const { server } = step
  const [deviceId, setDeviceId] = useState(step.deviceId ?? firstComputer(devices))
  const [kind, setKind] = useState<LocalProviderKind>(server?.kind ?? step.kind ?? 'ollama')
  const [id, setId] = useState(
    server?.kind === 'custom' ? server.provider : (step.presetId ?? ''),
  )
  const [address, setAddress] = useState(server?.baseUrl ?? step.presetAddress ?? '')
  const [modelsText, setModelsText] = useState((step.models ?? server?.models ?? []).join('\n'))
  const [apiKey, setApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [scanError, setScanError] = useState('')
  const [notice, setNotice] = useState('')
  const [found, setFound] = useState<DiscoveredModelServer[]>([])

  const device = devices.find((row) => row.id === deviceId)
  const remote = device?.kind === 'open-terminal'
  const saved = computers[deviceId]?.servers ?? []
  const provider = kind === 'custom' ? id.trim().toLowerCase() : kind
  const listsModels = kind === 'custom' || (kind === 'unsloth' && remote)
  const next = (row: DeviceLocalProvider) =>
    !remote
      ? ' Its models are ready to choose in a chat.'
      : !row.delivered
        ? ' Choose Send to computer next to it so chats can use it.'
        : row.deliveredStale
          ? ' Choose Send again next to it so chats use the change.'
          : ''

  async function run(key: string, work: () => Promise<void>) {
    if (busy) return
    setBusy(key)
    setError('')
    setScanError('')
    setNotice('')
    try {
      await work()
    } catch (err: unknown) {
      const show = key === 'save' ? setError : setScanError
      show(providerActionError(err))
    } finally {
      setBusy(null)
    }
  }

  const scan = () =>
    void run('scan', async () => {
      setFound([])
      const result = await scanDeviceLocalProviders(deviceId)
      setFound(result.servers)
      if (result.servers.length === 0) {
        setNotice('No model server answered. Start it and scan again, or enter its address below.')
      }
    })

  const addFound = (row: DiscoveredModelServer) =>
    void run(`${row.provider}:${row.baseUrl}`, async () => {
      const added = await setDeviceLocalProvider(
        deviceId,
        row.provider,
        row.kind,
        row.baseUrl,
        (row.kind === 'unsloth' || row.kind === 'custom') && row.models.length > 0
          ? row.models.map((m) => m.id)
          : undefined,
      )
      setNotice(`Added ${row.label} to ${device?.name}.${next(added)}`)
      onReloadComputer(deviceId)
    })

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(provider)) {
      setError('Enter a short name with lowercase letters, numbers and dashes, such as llamacpp.')
      return
    }
    const baseUrl = address.trim() || SERVER_KINDS[kind].address
    if (!/^https?:\/\//.test(baseUrl)) {
      setError('Enter the address of the server, starting with http:// or https://.')
      return
    }
    void run('save', async () => {
      const row = await setDeviceLocalProvider(
        deviceId,
        provider,
        kind,
        baseUrl,
        listsModels
          ? modelsText
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
          : undefined,
        // A typed key replaces the saved one, the checkbox removes it, blank keeps it.
        apiKey.trim() || (clearApiKey ? null : undefined),
      )
      onSaved(`Saved ${serverName(row)} for ${device?.name}.${next(row)}`, deviceId)
    })
  }

  return (
    <div className="settings-stack">
      {!server && devices.length > 1 ? (
        <ComputerSelect
          devices={devices}
          value={deviceId}
          onChange={(value) => {
            setDeviceId(value)
            setFound([])
            setNotice('')
            setScanError('')
          }}
        />
      ) : null}
      {!server ? (
        <>
          <div className="settings-inline-row">
            <Button variant="primary" disabled={busy !== null} onClick={scan}>
              {busy === 'scan' ? 'Scanning…' : 'Scan for model servers'}
            </Button>
            <span className="muted small settings-grow">
              Looks on {device?.name ?? 'this computer'} and your network for Ollama, LM Studio,
              Unsloth Studio, vLLM, and Basalt / llama.cpp (:8080). Nothing is saved until you
              choose Add.
            </span>
          </div>
          {found.map((row) => {
            const existing = saved.find((item) => item.provider === row.provider)
            const added = existing?.baseUrl === row.baseUrl
            const key = `${row.provider}:${row.baseUrl}`
            return (
              <div key={key} className="settings-item-row">
                <div className="brand-row-lead">
                  <BrandIcon
                    name={row.kind}
                    fallback="model"
                    size={18}
                    framed
                  />
                  <div className="settings-item-main">
                    <div className="settings-item-title-row">
                      <strong>{row.label}</strong>
                      {row.hostLabel ? <Tag>{row.hostLabel}</Tag> : null}
                    </div>
                    <span className="muted small settings-break-all">
                      {row.baseUrl} · {countModels(row.models.length)}
                    </span>
                    {row.models.slice(0, 3).map((model) => (
                      <span key={model.id} className="muted small settings-break-all">
                        <code>{model.id}</code>
                        {modelFactsLine(model) ? ` · ${modelFactsLine(model)}` : ''}
                      </span>
                    ))}
                    {row.models.length > 3 ? (
                      <span className="muted small">and {row.models.length - 3} more</span>
                    ) : null}
                  </div>
                </div>
                <ButtonGroup>
                  <Button
                    size="sm"
                    disabled={busy !== null || added}
                    onClick={() => addFound(row)}
                  >
                    {added
                      ? 'Added'
                      : busy === key
                        ? 'Adding…'
                        : existing
                          ? 'Use this address'
                          : 'Add'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      const isDeviceLoopback =
                        row.source === 'device-loopback' && device?.kind === 'open-terminal'
                      onShare({
                        name: row.hostLabel ? `${row.label} (${row.hostLabel})` : row.label,
                        kind: row.kind,
                        baseUrl: isDeviceLoopback ? '' : row.baseUrl,
                        models: row.models.map((model) =>
                          model.id.startsWith(`${row.provider}/`)
                            ? model.id.slice(row.provider.length + 1)
                            : model.id,
                        ),
                        ...(isDeviceLoopback && device
                          ? {
                              sourceDeviceId: device.id,
                              sourceDeviceName: device.name,
                              sourcePort: row.port,
                              sourceTransport:
                                device.transport === 'tunnel' ? 'tunnel' : 'direct',
                            }
                          : {}),
                      })
                    }}
                  >
                    Share with workspace
                  </Button>
                </ButtonGroup>
              </div>
            )
          })}
        </>
      ) : null}
      {scanError ? <Banner tone="danger">{scanError}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      <form className="settings-stack" onSubmit={handleSave} aria-label="Model server">
        {!server ? <strong>Or enter it yourself</strong> : null}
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
                    disabled={server !== undefined}
                    aria-pressed={selected}
                    onClick={() => setKind(value)}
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
        {kind === 'custom' ? (
          <Field
            label="Short name"
            htmlFor="lp-provider"
            hint="Lowercase letters, numbers and dashes. It can't be changed later."
          >
            <Input
              id="lp-provider"
              value={id}
              placeholder="llamacpp"
              autoComplete="off"
              spellCheck={false}
              disabled={server !== undefined}
              onChange={(event) => setId(event.target.value)}
            />
          </Field>
        ) : null}
        <Field
          label="Address"
          htmlFor="lp-base-url"
          hint={
            kind === 'custom'
              ? `The address as ${device?.name ?? 'the computer'} sees it, usually ending in /v1.`
              : `The address as ${device?.name ?? 'the computer'} sees it. Leave empty for the usual one.`
          }
        >
          <Input
            id="lp-base-url"
            value={address}
            placeholder={SERVER_KINDS[kind].address || 'http://127.0.0.1:8080/v1'}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setAddress(event.target.value)}
          />
        </Field>
        {listsModels ? (
          <Field
            label="Models, one per line"
            htmlFor="lp-models"
            hint={
              remote
                ? 'MoreHelm can’t ask a server on another computer, so type the names it uses.'
                : 'Or save first, then choose Find models to fill this in.'
            }
          >
            <Textarea
              id="lp-models"
              value={modelsText}
              rows={3}
              placeholder={'qwen3-coder\nllama-3.1-8b'}
              spellCheck={false}
              onChange={(event) => setModelsText(event.target.value)}
            />
          </Field>
        ) : null}
        <Field
          label="API key (optional)"
          htmlFor="lp-api-key"
          hint={
            server?.hasApiKey
              ? 'A key is saved. Leave empty to keep it.'
              : 'Only if the server asks for one. Stored encrypted and never shown again.'
          }
        >
          <Input
            id="lp-api-key"
            type="password"
            value={apiKey}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </Field>
        {server?.hasApiKey ? (
          <label className="instance-toggle">
            <input
              type="checkbox"
              checked={clearApiKey}
              disabled={apiKey.trim() !== ''}
              onChange={(event) => setClearApiKey(event.target.checked)}
            />
            <span>Remove the saved API key</span>
          </label>
        ) : null}
        {!server && saved.some((row) => row.provider === provider) ? (
          <p className="muted small settings-zero-margin">
            This replaces the {serverName({ kind, provider })} server already saved for{' '}
            {device?.name}.
          </p>
        ) : null}
        {error ? <Banner tone="danger">{error}</Banner> : null}
        <ButtonGroup>
          <Button type="submit" variant="primary" disabled={busy !== null || !deviceId}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </Button>
          {!server ? (
            <Button variant="ghost" onClick={() => onStep({ step: 'choose' })}>
              Back
            </Button>
          ) : null}
        </ButtonGroup>
      </form>
    </div>
  )
}

function KeyForm({
  step,
  devices,
  computers,
  onStep,
  onSaved,
}: AddModelsDialogProps & { step: Extract<AddModelsStep, { step: 'key' }> }) {
  const initialKnown =
    !step.provider || Object.hasOwn(KEY_PROVIDERS, step.provider)
  const [choice, setChoice] = useState(initialKnown ? (step.provider ?? 'openai') : '')
  const [otherId, setOtherId] = useState(initialKnown ? '' : (step.provider ?? ''))
  const [secret, setSecret] = useState('')
  const [envVar, setEnvVar] = useState(step.envVar ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const id = choice || otherId.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      setError('Enter the provider’s short name with lowercase letters, numbers and dashes.')
      return
    }
    const variable = envVar.trim()
    if (variable !== '' && !/^[A-Z][A-Z0-9_]*$/.test(variable)) {
      setError('The variable name must look like EXAMPLE_API_KEY.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const saved = await setProviderCredential(id, secret.trim(), variable || undefined)
      const sentBefore = Object.values(computers).some((computer) =>
        computer.listed?.credentials?.some((key) => key.provider === id && key.delivered),
      )
      onSaved(
        `Saved the ${keyProviderName(saved.provider)} key.` +
          (sentBefore
            ? ' Computers that have the old key keep using it until you choose Send again there.'
            : devices.some((device) => device.kind === 'open-terminal')
              ? ' Choose Send to computer on each computer that should use it.'
              : ''),
      )
    } catch (err: unknown) {
      setError(providerActionError(err))
      setSaving(false)
    }
  }

  return (
    <form
      className="settings-stack"
      onSubmit={(event) => void handleSave(event)}
      aria-label="API key"
    >
      <div className="settings-stack-sm">
        <span className="brand-section-label">Provider</span>
        <div className="brand-picker-grid-compact" role="group" aria-label="Provider">
          {Object.entries(KEY_PROVIDERS).map(([id, name]) => {
            const selected = choice === id
            return (
              <button
                key={id}
                type="button"
                className={[
                  'brand-picker-card',
                  'brand-picker-card-compact',
                  selected ? 'brand-picker-card-active' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                aria-pressed={selected}
                onClick={() => setChoice(id)}
              >
                <BrandIcon name={id === 'google' ? 'gemini' : id} fallback="model" size={16} framed />
                <span className="brand-picker-card-body">
                  <strong className="brand-picker-card-title">{name}</strong>
                </span>
              </button>
            )
          })}
          <button
            type="button"
            className={[
              'brand-picker-card',
              'brand-picker-card-compact',
              choice === '' ? 'brand-picker-card-active' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            aria-pressed={choice === ''}
            onClick={() => setChoice('')}
          >
            <BrandIcon name="model" fallback="model" size={16} framed />
            <span className="brand-picker-card-body">
              <strong className="brand-picker-card-title">Another provider</strong>
            </span>
          </button>
        </div>
      </div>
      {choice === '' ? (
        <Field
          label="Provider's short name"
          htmlFor="providers-other"
          hint="The name OpenCode uses for it, such as fireworks or cerebras."
        >
          <Input
            id="providers-other"
            value={otherId}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setOtherId(event.target.value)}
          />
        </Field>
      ) : null}
      <Field
        label="API key"
        htmlFor="providers-secret"
        hint="Copy it from the provider's website. Stored encrypted and never shown again. It replaces a key you saved before."
      >
        <Input
          id="providers-secret"
          type="password"
          value={secret}
          autoComplete="new-password"
          spellCheck={false}
          onChange={(event) => setSecret(event.target.value)}
        />
      </Field>
      <Field
        label="Environment variable (optional)"
        htmlFor="providers-env-var"
        hint="Leave empty unless the provider needs a different name than usual."
      >
        <Input
          id="providers-env-var"
          value={envVar}
          placeholder="EXAMPLE_API_KEY"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setEnvVar(event.target.value)}
        />
      </Field>
      {error ? <Banner tone="danger">{error}</Banner> : null}
      <ButtonGroup>
        <Button
          type="submit"
          variant="primary"
          disabled={saving || !secret.trim() || (!choice && !otherId.trim())}
        >
          {saving ? 'Saving…' : 'Save key'}
        </Button>
        <Button variant="ghost" onClick={() => onStep({ step: 'choose' })}>
          Back
        </Button>
      </ButtonGroup>
    </form>
  )
}

/**
 * The sign-in lives in the computer's own OpenCode: MoreHelm can't do it for
 * the person, and can only see whether it exists on the hub's own computer.
 */
function ChatGptSteps({
  deviceId: initialDeviceId,
  devices,
  computers,
  onStep,
  onReloadComputer,
}: AddModelsDialogProps & { deviceId?: string }) {
  const [deviceId, setDeviceId] = useState(initialDeviceId ?? firstComputer(devices))
  const [checked, setChecked] = useState(false)
  const device = devices.find((row) => row.id === deviceId)
  const state = computers[deviceId]
  const chatgpt = state?.listed?.chatgpt
  const local = device?.kind === 'local'

  return (
    <div className="settings-stack">
      {devices.length > 1 ? (
        <ComputerSelect
          devices={devices}
          value={deviceId}
          onChange={(value) => {
            setDeviceId(value)
            setChecked(false)
          }}
        />
      ) : null}
      {state?.error ? <Banner tone="warn">{computerProblem(state.error)}</Banner> : null}
      {chatgpt?.connected && chatgpt.active ? (
        <>
          <Banner tone="ok">
            This computer is signed in with ChatGPT, and its OpenAI models use your plan.
          </Banner>
          <p className="muted small settings-zero-margin">
            To use another account, run <code>opencode auth switch</code> on this computer. To sign
            out, run <code>opencode auth logout</code>.
          </p>
        </>
      ) : chatgpt?.connected && chatgpt.activeKind === 'chatgpt-subscription' ? (
        <Banner tone="warn">
          This computer is signed in with ChatGPT, but its chats use the OpenAI model server saved
          for it instead. Delete that model server to use your plan, then check again.
        </Banner>
      ) : chatgpt?.connected ? (
        <Banner tone="warn">
          This computer is signed in with ChatGPT, but its chats use{' '}
          {chatgpt.activeKind === 'external' ? 'another OpenAI sign-in' : 'an OpenAI API key'}{' '}
          instead. To use your plan, run <code>opencode auth switch</code> on the computer, pick
          OpenAI and your ChatGPT account, then check again.
        </Banner>
      ) : (
        <>
          <ol className="providers-steps">
            <li>
              On {device?.name ?? 'the computer'}, open a terminal, run{' '}
              <code>opencode auth login</code> and choose <strong>OpenAI</strong>.
            </li>
            <li>
              Choose <strong>Sign in with ChatGPT</strong> and finish in the browser. If the computer
              has no browser, choose the headless sign-in and follow its steps.
            </li>
            <li>Come back here and choose Check again. Your plan&apos;s models then show in the list.</li>
          </ol>
          <p className="muted small settings-zero-margin">
            You need a ChatGPT Plus or Pro plan. The sign-in stays on that computer.
            {local ? '' : ' MoreHelm can’t see it from here, only the models it adds.'}
          </p>
        </>
      )}
      {checked && !state?.loading && !state?.error && !chatgpt?.active ? (
        <p className="muted small settings-zero-margin" role="status">
          {local
            ? chatgpt
              ? 'Checked. Chats on this computer don’t use a ChatGPT sign-in yet.'
              : 'MoreHelm couldn’t read the sign-ins on this computer just now.'
            : 'Checked. The list now shows what this computer offers.'}
        </p>
      ) : null}
      <ButtonGroup>
        <Button
          variant="primary"
          disabled={state?.loading ?? true}
          onClick={() => {
            setChecked(true)
            onReloadComputer(deviceId)
          }}
        >
          {state?.loading ? 'Checking…' : 'Check again'}
        </Button>
        <Button variant="ghost" onClick={() => onStep({ step: 'choose' })}>
          Back
        </Button>
      </ButtonGroup>
    </div>
  )
}
