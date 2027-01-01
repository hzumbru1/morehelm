import { useState } from 'react'
import type { FormEvent } from 'react'
import type {
  LocalProviderKind,
  OrgGroup,
  OrgSharedModel,
  SharedModelVisibility,
} from '@morehelm/shared'
import { errorMessage, saveSharedModel } from '../api.js'
import { SERVER_KINDS } from '../computer-models.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  Field,
  Input,
  Select,
  Textarea,
} from '../ui/index.js'
import { BrandIcon } from './BrandIcon.js'

/** What the sharing form starts with. */
export interface SharedModelDraft {
  name: string
  kind: LocalProviderKind
  baseUrl: string
  models: string[]
  /** Set when sharing a server discovered on a paired computer's loopback. */
  sourceDeviceId?: string | null
  sourceDeviceName?: string | null
  sourcePort?: number | null
  sourceTransport?: 'tunnel' | 'direct' | null
}

export const NEW_SHARED_MODEL: SharedModelDraft = {
  name: '',
  kind: 'unsloth',
  baseUrl: SERVER_KINDS.unsloth.address,
  models: [],
}

function slugifyName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '')
}

/** One checkbox of a list whose checked values are kept as an array of ids. */
export function CheckOption({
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

export interface SharedModelDialogProps {
  /** The shared server to change, or null to add one from `draft`. */
  editing: OrgSharedModel | null
  draft: SharedModelDraft
  takenSlugs: string[]
  groups: OrgGroup[]
  onManageGroups: () => void
  onClose: () => void
  onSaved: (message: string) => void
}

export function SharedModelDialog({
  editing,
  draft,
  takenSlugs,
  groups,
  onManageGroups,
  onClose,
  onSaved,
}: SharedModelDialogProps) {
  const sourceDeviceId = editing?.sourceDevice?.deviceId ?? draft.sourceDeviceId ?? null
  const sourceDeviceName = editing?.sourceDevice?.deviceName ?? draft.sourceDeviceName ?? null
  const sourcePort = editing?.sourceDevice?.port ?? draft.sourcePort ?? null
  const sourceTransport = editing?.sourceDevice?.transport ?? draft.sourceTransport ?? null
  const isDeviceBound = sourceDeviceId !== null && sourcePort !== null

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
    if (!isDeviceBound && !cleanBaseUrl) {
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
        ...(isDeviceBound
          ? {
              sourceDeviceId,
              sourcePort,
              ...(sourceTransport === 'direct' && cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {}),
            }
          : { baseUrl: cleanBaseUrl }),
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

  const transportLabel = sourceTransport === 'tunnel' ? 'Tunnel' : 'Direct'

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={editing ? `Change ${editing.name}` : 'Share a model server'}
      description={
        isDeviceBound
          ? 'People can use its models from any computer. Requests proxy through this hub without exposing a local address.'
          : 'People can use its models from any of their computers. Only this hub needs to reach the server.'
      }
    >
      <form
        className="settings-stack"
        onSubmit={(e) => void handleSave(e)}
        aria-label="Shared model server"
      >
        {isDeviceBound ? (
          <Banner tone="accent">
            Hosted on {sourceDeviceName ?? 'paired computer'} ({transportLabel}) · port {sourcePort}
            . Only the owner of this computer can change this share.
          </Banner>
        ) : null}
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
                      if (
                        !isDeviceBound &&
                        !editing &&
                        (!baseUrl.trim() || baseUrl === SERVER_KINDS[kind].address)
                      ) {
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
        {!isDeviceBound ? (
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
        ) : null}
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
