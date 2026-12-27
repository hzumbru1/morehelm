import { useState } from 'react'
import type { FormEvent } from 'react'
import type { McpServer } from '@morehelm/shared'
import { ApiError, errorMessage, saveMcpServer } from '../api.js'
import { Banner, Button, ButtonGroup, Dialog, Field, Input, Select, Switch } from '../ui/index.js'

/** Human message for a failed MCP save/delete/deliver/remove. */
function mcpActionErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to manage MCP servers.'
    if (err.status === 403) {
      return err.message && !/^forbidden$/i.test(err.message.trim())
        ? err.message
        : 'MCP servers can only be managed by workspace owners and admins.'
    }
    if (
      err.status === 400 ||
      err.status === 404 ||
      err.status === 409 ||
      err.status === 422 ||
      err.status === 502 ||
      err.status === 503 ||
      err.status === 0
    ) {
      return err.message
    }
  }
  return `Could not save the MCP server: ${errorMessage(err)}`
}

/**
 * Split a command line on whitespace, honouring double quotes and backslash
 * escapes. Null on unbalanced quotes.
 */
function splitCommandLine(value: string): string[] | null {
  const words: string[] = []
  let current = ''
  let quoted = false
  let hasCurrent = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string
    if (quoted) {
      if (ch === '"') quoted = false
      else if (ch === '\\' && i + 1 < value.length) {
        current += value[i + 1] as string
        i++
      } else current += ch
      hasCurrent = true
    } else if (ch === '"') {
      quoted = true
      hasCurrent = true
    } else if (ch === '\\' && i + 1 < value.length) {
      current += value[i + 1] as string
      i++
      hasCurrent = true
    } else if (ch === ' ' || ch === '\t') {
      if (hasCurrent) {
        words.push(current)
        current = ''
        hasCurrent = false
      }
    } else {
      current += ch
      hasCurrent = true
    }
  }
  if (quoted) return null
  if (hasCurrent) words.push(current)
  return words
}

/** Parse `KEY=value` lines into a record; null on a malformed line. */
export function parseKeyValueLines(value: string): Record<string, string> | null {
  const out: Record<string, string> = {}
  for (const raw of value.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const eq = line.indexOf('=')
    if (eq <= 0) return null
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
  }
  return out
}

/** Parse `Name: value` lines into a record; null on a malformed line. */
export function parseHeaderLines(value: string): Record<string, string> | null {
  const out: Record<string, string> = {}
  for (const raw of value.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const colon = line.indexOf(':')
    if (colon <= 0) return null
    out[line.slice(0, colon).trim()] = line.slice(colon + 1).trim()
  }
  return out
}

interface McpServerDialogProps {
  /** The server to change, or null to add one. */
  server: McpServer | null
  onClose: () => void
  onSaved: (notice: string) => void
}

/** Add an MCP server by its command or address, or change a saved one. */
export function McpServerDialog({ server, onClose, onSaved }: McpServerDialogProps) {
  const [name, setName] = useState(server?.name ?? '')
  const [type, setType] = useState<'local' | 'remote'>(server?.type ?? 'local')
  const [command, setCommand] = useState(
    (server?.command ?? []).map((word) => (/\s/.test(word) ? `"${word}"` : word)).join(' '),
  )
  const [url, setUrl] = useState(server?.url ?? '')
  const [secrets, setSecrets] = useState('')
  const [enabled, setEnabled] = useState(server?.enabled ?? true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const slug = name.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      setError('Use lowercase letters, digits and dashes for the name, such as filesystem.')
      return
    }
    const input: Parameters<typeof saveMcpServer>[1] = { type, enabled }
    if (type === 'local') {
      const words = splitCommandLine(command)
      if (!words?.length) {
        setError('Enter the command that starts the server, such as npx -y @playwright/mcp.')
        return
      }
      input.command = words
    } else {
      if (!/^https?:\/\//.test(url.trim())) {
        setError('Enter the server address, such as https://example.com/mcp.')
        return
      }
      input.url = url.trim()
    }
    if (secrets.trim() !== '') {
      const parsed = type === 'local' ? parseKeyValueLines(secrets) : parseHeaderLines(secrets)
      if (parsed === null) {
        setError(type === 'local' ? 'Write one KEY=value per line.' : 'Write one Name: value per line.')
        return
      }
      if (type === 'local') input.environment = parsed
      else input.headers = parsed
    }
    setSaving(true)
    setError('')
    try {
      const saved = await saveMcpServer(slug, input)
      onSaved(server ? `Saved ${saved.displayName ?? saved.name}.` : `Added ${saved.name}. Choose Turn on to use it.`)
    } catch (err: unknown) {
      setError(mcpActionErrorMessage(err))
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
      title={server ? `Edit ${server.displayName ?? server.name}` : 'Add an MCP server'}
      description="People in this workspace can then turn it on for their own computers."
      footer={
        <ButtonGroup align="end">
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="mcp-server-form" disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </ButtonGroup>
      }
    >
      <form id="mcp-server-form" className="settings-stack" onSubmit={(e) => void handleSave(e)}>
        {error ? <Banner tone="danger">{error}</Banner> : null}
        <Field label="Name" htmlFor="mcp-name" hint="Lowercase letters, digits and dashes. It can't be changed later.">
          <Input
            id="mcp-name"
            placeholder="filesystem"
            value={name}
            disabled={server !== null}
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="Where it runs" htmlFor="mcp-type">
          <Select
            id="mcp-type"
            value={type}
            disabled={server !== null}
            onChange={(e) => {
              setType(e.target.value === 'remote' ? 'remote' : 'local')
              setSecrets('')
            }}
          >
            <option value="local">On each person&apos;s computer (a command)</option>
            <option value="remote">On the internet (a web address)</option>
          </Select>
        </Field>
        {type === 'local' ? (
          <Field label="Command" htmlFor="mcp-command" hint="Put quotes around a part that contains spaces.">
            <Input
              id="mcp-command"
              placeholder="npx -y @playwright/mcp"
              value={command}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setCommand(e.target.value)}
            />
          </Field>
        ) : (
          <Field label="Address" htmlFor="mcp-url">
            <Input
              id="mcp-url"
              placeholder="https://example.com/mcp"
              value={url}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setUrl(e.target.value)}
            />
          </Field>
        )}
        <Field
          label={type === 'local' ? 'Shared settings (optional)' : 'Shared headers (optional)'}
          htmlFor="mcp-secrets"
          hint={
            `One ${type === 'local' ? 'KEY=value' : 'Name: value'} per line, used for everyone. Stored encrypted and never shown again.` +
            (server ? ' Leave empty to keep what is saved.' : ' People can add their own key instead.')
          }
        >
          <textarea
            id="mcp-secrets"
            rows={3}
            placeholder={type === 'local' ? 'API_TOKEN=…' : 'Authorization: Bearer …'}
            value={secrets}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setSecrets(e.target.value)}
          />
        </Field>
        <Switch
          id="mcp-enabled"
          checked={enabled}
          onCheckedChange={setEnabled}
          label="Available"
          description="Turn this off to stop everyone using it without deleting it."
        />
      </form>
    </Dialog>
  )
}
