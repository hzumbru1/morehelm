import { useEffect, useMemo, useState } from 'react'
import type { DefaultModels, DeviceProviders } from '@morehelm/shared'
import { errorMessage, getDefaultModels, getDeviceProviders, listDevices, setDefaultModel } from '../api.js'
import { checkQueue } from '../computer-models.js'
import { modelChoices } from '../default-models.js'
import { Banner, Field, SectionCard } from '../ui/index.js'

interface DefaultModelCardProps {
  /** `org` is for owners and admins; `user` is the signed-in person's own. */
  scope: 'org' | 'user'
  listings: readonly DeviceProviders[]
  /** Some computers have not answered yet. */
  loading: boolean
}

/** Which model new chats start with, for the workspace or for one person. */
export function DefaultModelCard({ scope, listings, loading }: DefaultModelCardProps) {
  const [defaults, setDefaults] = useState<DefaultModels | null>(null)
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
  }, [])

  const choices = useMemo(() => modelChoices(listings), [listings])
  const providers = [...new Set(choices.map((choice) => choice.provider))]
  const value = defaults?.[scope] ?? ''
  const nameOf = (id: string) => choices.find((choice) => choice.id === id)?.name ?? id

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

  const none =
    scope === 'org'
      ? 'No default: each computer decides'
      : defaults?.org
        ? `Workspace default (${nameOf(defaults.org)})`
        : 'No default: each computer decides'

  return (
    <SectionCard
      title="Default model"
      description={
        scope === 'org'
          ? 'What new chats start with for everyone in this workspace. People can choose their own default, or another model in any chat.'
          : 'What your new chats start with. You can still pick another model in any chat.'
      }
    >
      <Field
        label="New chats use"
        htmlFor={`default-model-${scope}`}
        hint={
          loading
            ? 'Still checking some of your computers for models…'
            : 'On a computer that does not have this model, the next default is used. Models shared with everyone work on every computer.'
        }
      >
        <select
          id={`default-model-${scope}`}
          value={value}
          disabled={!defaults || saving}
          onChange={(event) => void save(event.target.value || null)}
        >
          <option value="">{none}</option>
          {value && !choices.some((choice) => choice.id === value) ? (
            <option value={value}>{loading ? value : `${value} (not on your computers now)`}</option>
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
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {saved ? <Banner tone="ok">Saved. New chats use it from now on.</Banner> : null}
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
