import { useState } from 'react'
import type { FormEvent } from 'react'
import type { McpServer } from '@morehelm/shared'
import { deleteUserMcpCredential, errorMessage, saveUserMcpCredential } from '../api.js'
import { Banner, Button, ButtonGroup, Dialog, Field, Input } from '../ui/index.js'
import { parseHeaderLines, parseKeyValueLines } from './McpServerDialog.js'

export interface DeviceSyncPendingItem {
  deviceId: string
  deviceName: string
  reason: string
}

interface DeviceSyncPayload {
  updated: string[]
  pending: DeviceSyncPendingItem[]
}

function extractDeviceSync(res: unknown): DeviceSyncPayload | null {
  if (!res || typeof res !== 'object' || !('deviceSync' in res)) return null
  const raw = (res as { deviceSync?: unknown }).deviceSync
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as { updated?: unknown; pending?: unknown }
  const updated = Array.isArray(rec.updated)
    ? rec.updated.filter((x): x is string => typeof x === 'string')
    : []
  const pending: DeviceSyncPendingItem[] = Array.isArray(rec.pending)
    ? rec.pending
        .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object')
        .map((x) => ({
          deviceId: typeof x.deviceId === 'string' ? x.deviceId : '',
          deviceName: typeof x.deviceName === 'string' ? x.deviceName : 'device',
          reason: typeof x.reason === 'string' ? x.reason : 'sync pending',
        }))
    : []
  return { updated, pending }
}

interface McpKeyDialogProps {
  server: McpServer
  hasKey: boolean
  onClose: () => void
  /** `pending` lists computers that could not be updated yet and still hold the old key. */
  onSaved: (notice: string, pending: DeviceSyncPendingItem[]) => void
}

/** Save or remove your own key for one MCP server. */
export function McpKeyDialog({ server, hasKey, onClose, onSaved }: McpKeyDialogProps) {
  const fields = server.userConfig ?? []
  const [values, setValues] = useState<Record<string, string>>({})
  const [lines, setLines] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const label = server.displayName ?? server.name

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true)
    setError('')
    try {
      onSaved(done, extractDeviceSync(await action())?.pending ?? [])
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    let map: Record<string, string> | null
    if (fields.length > 0) {
      const missing = fields.find((f) => f.required && !values[f.key]?.trim())
      if (missing) {
        setError(`${missing.label} is needed.`)
        return
      }
      map = Object.fromEntries(
        fields
          .filter((f) => values[f.key]?.trim())
          .map((f) => [f.targetKey ?? f.key, values[f.key]!.trim()]),
      )
    } else {
      map = server.type === 'remote' ? parseHeaderLines(lines) : parseKeyValueLines(lines)
    }
    if (!map || Object.keys(map).length === 0) {
      setError(server.type === 'remote' && fields.length === 0 ? 'Write one Name: value per line.' : 'Enter a value to save.')
      return
    }
    const payload = server.type === 'remote' ? { headers: map } : { environment: map }
    void run(() => saveUserMcpCredential(server.name, payload), `Saved your key for ${label}.`)
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
      title={`Your key for ${label}`}
      description="Stored encrypted on the hub. Other members and admins can't see it."
      footer={
        <ButtonGroup align="end">
          {hasKey ? (
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => void run(() => deleteUserMcpCredential(server.name), `Removed your key for ${label}.`)}
            >
              Remove key
            </Button>
          ) : null}
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="mcp-key-form" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </ButtonGroup>
      }
    >
      <form id="mcp-key-form" className="settings-stack" onSubmit={handleSave}>
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {hasKey ? <Banner tone="accent">You already have a key saved. Saving a new one replaces it.</Banner> : null}
        {fields.length > 0 ? (
          fields.map((field) => (
            <Field key={field.key} label={field.label} hint={field.description} htmlFor={`mcp-key-${field.key}`}>
              <Input
                id={`mcp-key-${field.key}`}
                type={field.sensitive ? 'password' : 'text'}
                autoComplete="off"
                value={values[field.key] ?? ''}
                onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
              />
            </Field>
          ))
        ) : (
          <Field
            label={server.type === 'remote' ? 'Headers' : 'Settings'}
            hint={`One ${server.type === 'remote' ? 'Name: value' : 'KEY=value'} per line. The server's own guide says which it needs.`}
            htmlFor="mcp-key-lines"
          >
            <textarea
              id="mcp-key-lines"
              rows={3}
              value={lines}
              spellCheck={false}
              autoComplete="off"
              placeholder={server.type === 'remote' ? 'Authorization: Bearer …' : 'API_TOKEN=…'}
              onChange={(e) => setLines(e.target.value)}
            />
          </Field>
        )}
      </form>
    </Dialog>
  )
}
