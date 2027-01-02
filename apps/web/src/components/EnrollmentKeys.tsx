import { useCallback, useEffect, useState } from 'react'
import type { Device } from '@morehelm/shared'
import { disconnectDevice, errorMessage } from '../api.js'
import { createEnrollmentKey, listEnrollmentKeys, revokeEnrollmentKey } from '../api-enrollment.js'
import type { EnrollmentKey } from '../api-enrollment.js'
import { onlyThisComputer } from '../device-state.js'
import { buildJoinFile, joinHubProblem, keyState } from '../join-file.js'
import { Banner, Button, ButtonGroup, Field, FieldGrid, FoldedSection, Input, Select, SettingsItemRow, Tag } from '../ui/index.js'
import { CopyButton } from './CopyButton.js'
import { ReauthFields } from './ReauthFields.js'

const FILE_NAME = 'morehelm-join.json'

function downloadJoinFile(text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = FILE_NAME
  link.click()
  URL.revokeObjectURL(url)
}

/** Create, list and revoke the keys that add several computers with one join file. */
export function EnrollmentKeys({ devices, onChanged }: { devices: Device[]; onChanged?: () => void }) {
  const [open, setOpen] = useState(false)
  const [keys, setKeys] = useState<EnrollmentKey[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('')
  const [hours, setHours] = useState(24)
  const [uses, setUses] = useState('5')
  const [password, setPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [hubUrl, setHubUrl] = useState(() => window.location.origin)
  const [cfId, setCfId] = useState('')
  const [cfSecret, setCfSecret] = useState('')
  // Held only until the page is left: the hub can't show a key again.
  const [created, setCreated] = useState<{ key: string; expiresAt: string } | null>(null)

  const load = useCallback(async () => {
    try {
      setKeys((await listEnrollmentKeys()).keys)
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [])
  useEffect(() => {
    if (open) void load()
  }, [open, load])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
      await load()
    }
  }

  const hubProblem = joinHubProblem(hubUrl)

  return (
    <FoldedSection
      id="enrollment-keys"
      title="Add several computers with one key"
      className="enrollment-keys"
      open={open}
      onOpenChange={setOpen}
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}

      {created ? (
        <Banner tone="warn">
          <p>
            <strong>Save this now. It is shown once.</strong> Anyone with this file can add their own computer to your
            workspace, as yours, until the key expires, is used up or is revoked.
          </p>
          <p className="muted small">
            On each computer run the installer with <code>--mode node --join-file {FILE_NAME}</code> (Windows:{' '}
            <code>-Mode node -JoinFile {FILE_NAME}</code>).
            {cfSecret.trim() ? ' The file also holds your Cloudflare Access token; revoke that in Cloudflare.' : ''}
          </p>
          <ButtonGroup>
            <Button
              variant="primary"
              disabled={hubProblem !== null}
              onClick={() =>
                downloadJoinFile(
                  buildJoinFile({
                    hubUrl,
                    enrollmentKey: created.key,
                    expiresAt: created.expiresAt,
                    cfAccessClientId: cfId,
                    cfAccessClientSecret: cfSecret,
                  }),
                )
              }
            >
              Download join file
            </Button>
            <CopyButton text={created.key} label="enrollment key" />
            <Button variant="ghost" onClick={() => setCreated(null)}>
              Done
            </Button>
          </ButtonGroup>
        </Banner>
      ) : null}

      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault()
          void run(async () => {
            const result = await createEnrollmentKey({
              name: name.trim(),
              expiresInHours: hours,
              maxUses: Number(uses),
              password,
              totpCode: totpCode.trim() || undefined,
            })
            setCreated(result)
            setName('')
            setPassword('')
            setTotpCode('')
          })
        }}
      >
        <FieldGrid>
          <Field label="Key name" htmlFor="enrollment-name">
            <Input id="enrollment-name" value={name} maxLength={80} required onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Expires after" htmlFor="enrollment-hours">
            <Select id="enrollment-hours" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
              <option value={1}>1 hour</option>
              <option value={24}>24 hours</option>
              <option value={168}>7 days</option>
            </Select>
          </Field>
          <Field label="Computers it can add" htmlFor="enrollment-uses">
            <Input id="enrollment-uses" type="number" min={1} max={50} value={uses} required onChange={(e) => setUses(e.target.value)} />
          </Field>
        </FieldGrid>
        <Field label="Hub address in the file" htmlFor="enrollment-hub">
          <Input id="enrollment-hub" value={hubUrl} inputMode="url" onChange={(e) => setHubUrl(e.target.value)} />
        </Field>
        {hubProblem ? <Banner tone="warn">{hubProblem}</Banner> : null}
        {onlyThisComputer(hubUrl) ? (
          <Banner tone="warn">Only this computer can reach that address. Enter the one other computers use.</Banner>
        ) : null}
        <details className="disclosure">
          <summary>Hub behind Cloudflare Access</summary>
          <p className="muted small">Added to the file only. The hub never receives or stores this token.</p>
          <FieldGrid>
            <Field label="Client ID" htmlFor="enrollment-cf-id">
              <Input id="enrollment-cf-id" value={cfId} autoComplete="off" onChange={(e) => setCfId(e.target.value)} />
            </Field>
            <Field label="Client secret" htmlFor="enrollment-cf-secret">
              <Input id="enrollment-cf-secret" type="password" value={cfSecret} autoComplete="off" onChange={(e) => setCfSecret(e.target.value)} />
            </Field>
          </FieldGrid>
        </details>
        <ReauthFields
          idPrefix="enrollment-reauth"
          action="create a key that adds computers"
          password={password}
          onPassword={setPassword}
          totpCode={totpCode}
          onTotpCode={setTotpCode}
        />
        <ButtonGroup>
          <Button variant="primary" type="submit" disabled={busy}>
            {busy ? 'Working…' : 'Create key'}
          </Button>
        </ButtonGroup>
      </form>

      {keys.map((key) => {
        const state = keyState(key)
        const joined = devices.filter((d) => d.enrollmentKeyId === key.id && !d.disconnectedAt)
        return (
          <SettingsItemRow
            key={key.id}
            title={key.name}
            detail={`${key.uses} of ${key.maxUses} used · expires ${new Date(key.expiresAt).toLocaleString()}`}
            status={<Tag tone={state === 'active' ? 'accent' : 'neutral'}>{state}</Tag>}
            control={
              <ButtonGroup>
                {state === 'active' ? (
                  <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run(async () => void (await revokeEnrollmentKey(key.id)))}>
                    Revoke
                  </Button>
                ) : null}
                {joined.length > 0 ? (
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await revokeEnrollmentKey(key.id)
                        for (const device of joined) await disconnectDevice(device.id)
                        onChanged?.()
                      })
                    }
                  >
                    Revoke and disconnect {joined.length}
                  </Button>
                ) : null}
              </ButtonGroup>
            }
          />
        )
      })}
    </FoldedSection>
  )
}
