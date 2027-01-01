import { useEffect, useMemo, useState } from 'react'
import type { DefaultModelSettings, DeviceProviders } from '@morehelm/shared'
import { firstConcreteAllowedModel, isModelAllowedByPolicy } from '@morehelm/shared'
import { errorMessage, getDefaultModels, getDeviceProviders, listDevices, setDefaultModel } from '../api.js'
import { checkQueue } from '../computer-models.js'
import { modelChoices } from '../default-models.js'
import { Banner, Field, SectionCard, StatusDot } from '../ui/index.js'
import { Hint } from './Hint.js'

interface DefaultModelCardProps {
  /** `org` is for owners and admins; `user` is the signed-in person's own. */
  scope: 'org' | 'user'
  listings: readonly DeviceProviders[]
  /** Some computers have not answered yet. */
  loading: boolean
  /** Bumped when the shared models may have changed. */
  refreshKey?: number
}

/** Which model new chats start with, for the workspace or for one person. */
export function DefaultModelCard({ scope, listings, loading, refreshKey }: DefaultModelCardProps) {
  const [defaults, setDefaults] = useState<DefaultModelSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    let cancelled = false
    getDefaultModels()
      .then((loaded) => {
        if (!cancelled) setDefaults(loaded)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  const allowed = (id: string) => isModelAllowedByPolicy(id, defaults)
  const all = useMemo(() => modelChoices(listings, defaults?.shared ?? []), [listings, defaults?.shared])
  const choices = all.filter((choice) => allowed(choice.id))
  const providers = [...new Set(choices.map((choice) => choice.provider))]
  const value = defaults?.[scope] ?? ''
  const nameOf = (id: string) => all.find((choice) => choice.id === id)?.name ?? id

  async function save(model: string | null) {
    setSaving(true)
    setSaved(false)
    setError('')
    try {
      setDefaults(await setDefaultModel(scope, model))
      setSaved(true)
      window.dispatchEvent(new CustomEvent('morehelm:default-model-changed'))
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const firstAllowed = firstConcreteAllowedModel(defaults)
  const noDefault = firstAllowed
    ? `No default: the first allowed model (${nameOf(firstAllowed)})`
    : 'No default: each computer decides'
  const none =
    scope === 'user' && defaults?.org
      ? `Workspace default (${nameOf(defaults.org)}${allowed(defaults.org) ? '' : ', not allowed now'})`
      : noDefault

  return (
    <SectionCard
      title="Default model"
      description={
        scope === 'org'
          ? 'Starting model for new workspace chats.'
          : 'Your starting model for new chats.'
      }
      actions={
        <div className="settings-inline-row">
          {loading ? <StatusDot state="working" label="Checking computers…" /> : null}
          <Hint
            text={
              scope === 'org'
                ? 'Members can still pick their own default or another model in any chat. On a computer without this model, the next default is used; shared workspace models work everywhere.'
                : 'You can still switch models inside any chat. On a computer without this model, the next available default is used.'
            }
          />
        </div>
      }
    >
      <Field label="New chats use" htmlFor={`default-model-${scope}`}>
        <select
          id={`default-model-${scope}`}
          value={value}
          disabled={!defaults || saving}
          onChange={(event) => void save(event.target.value || null)}
        >
          <option value="">{none}</option>
          {value && !choices.some((choice) => choice.id === value) ? (
            <option value={value}>
              {!allowed(value)
                ? `${nameOf(value)} (not allowed now)`
                : loading
                  ? value
                  : `${value} (not on your computers now)`}
            </option>
          ) : null}
          {providers.map((provider) => (
            <optgroup key={provider} label={provider}>
              {choices
                .filter((choice) => choice.provider === provider)
                .map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.where ? `${choice.name} (${choice.where})` : choice.name}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      </Field>
      {value && !allowed(value) ? (
        <Banner tone="warn">
          The workspace rules no longer allow {nameOf(value)}, so new chats skip it. Choose another model
          {scope === 'org' ? ', or allow it again under Governance.' : ', or ask an owner or admin to allow it again.'}
        </Banner>
      ) : null}
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {saved ? <Banner tone="ok">Saved. This applies to new chats from now on.</Banner> : null}
    </SectionCard>
  )
}

/** The person's own default, with the models of every computer they can use. */
export function MyDefaultModel() {
  const [listings, setListings] = useState<DeviceProviders[]>([])
  const [waiting, setWaiting] = useState(1)

  useEffect(() => {
    const leaving = new AbortController()
    const check = checkQueue(3, async (id) => {
      if (leaving.signal.aborted) return
      const listed = await getDeviceProviders(id, leaving.signal).catch(() => null)
      if (leaving.signal.aborted) return
      if (listed) setListings((all) => [...all.filter((row) => row.deviceId !== id), listed])
      setWaiting((left) => left - 1)
    })
    listDevices()
      .then((devices) => {
        if (leaving.signal.aborted) return
        const connected = devices.filter((device) => !device.disconnectedAt)
        setListings([])
        setWaiting(connected.length)
        for (const device of connected) check(device.id)
      })
      .catch(() => {
        if (!leaving.signal.aborted) setWaiting(0)
      })
    return () => leaving.abort()
  }, [])

  return <DefaultModelCard scope="user" listings={listings} loading={waiting > 0} />
}
