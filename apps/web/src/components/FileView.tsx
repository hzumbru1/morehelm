import { useState } from 'react'
import { ApiError, errorMessage, type DeviceFileContent } from '../api.js'
import { saveDeviceFile } from '../code-api.js'
import { Banner, Button, ButtonGroup, Textarea } from '../ui/index.js'

// Unsaved text outlives picking another file or closing the pane.
const drafts = new Map<string, { text: string; version: string }>()
window.addEventListener('beforeunload', (event) => {
  if (drafts.size > 0) event.preventDefault()
})

interface FileViewProps {
  deviceId: string
  file: DeviceFileContent
  onSaved: (file: DeviceFileContent) => void
  onReload: () => void
}

/** A file's text, with editing when the whole file arrived. */
export function FileView({ deviceId, file, onSaved, onReload }: FileViewProps) {
  const key = `${deviceId}\0${file.path}`
  const [draft, setDraft] = useState(() => drafts.get(key) ?? null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [stale, setStale] = useState(false)

  const change = (next: { text: string; version: string } | null) => {
    if (next) drafts.set(key, next)
    else drafts.delete(key)
    setDraft(next)
  }
  const discard = () => {
    change(null)
    setError('')
    setStale(false)
  }

  async function save() {
    if (!draft || busy) return
    setBusy(true)
    setError('')
    // A text box only keeps plain newlines; a Windows file keeps its own.
    const content = file.content.includes('\r\n') ? draft.text.replace(/\r?\n/g, '\r\n') : draft.text
    try {
      const { version } = await saveDeviceFile(deviceId, { path: file.path, content, version: draft.version })
      discard()
      onSaved({ ...file, content, version })
    } catch (err: unknown) {
      setStale(err instanceof ApiError && err.status === 409)
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const version = file.truncated ? undefined : file.version

  return (
    <>
      <ButtonGroup className="file-actions">
        {draft ? (
          <>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={discard}>
              Discard changes
            </Button>
          </>
        ) : version ? (
          <Button size="sm" variant="ghost" onClick={() => change({ text: file.content, version })}>
            Edit
          </Button>
        ) : null}
      </ButtonGroup>
      {error ? (
        <Banner tone="danger" role="alert">
          {stale
            ? 'The file changed since you opened it. Copy anything you want to keep, then reload to see the new text.'
            : error}
          {stale ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                discard()
                onReload()
              }}
            >
              Discard and reload
            </Button>
          ) : null}
        </Banner>
      ) : null}
      {draft ? (
        <Textarea
          className="file-editor"
          aria-label={`Edit ${file.path}`}
          spellCheck={false}
          value={draft.text}
          onChange={(event) => change({ ...draft, text: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 's' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void save()
            }
          }}
        />
      ) : (
        <pre className="file-content">{file.content}</pre>
      )}
    </>
  )
}
