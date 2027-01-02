import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { DeviceFileEntry } from '../api.js'
import { errorMessage } from '../api.js'
import { createDeviceFolder, deleteDeviceItem, renameDeviceItem } from '../device-file-ops.js'
import { Banner, Button, Dialog, Field, Input } from '../ui/index.js'

export type FileDialogState =
  | { kind: 'mkdir' }
  | { kind: 'rename'; entry: DeviceFileEntry }
  | { kind: 'delete'; entry: DeviceFileEntry }
  | null

interface FilesActionDialogsProps {
  deviceId: string
  currentDirectory: string
  dialog: FileDialogState
  onClose: () => void
  onCreatedFolder: () => void
  onRenamed: (fromPath: string, toPath: string) => void
  onDeleted: (deletedPath: string) => void
}

export function FilesActionDialogs({
  deviceId,
  currentDirectory,
  dialog,
  onClose,
  onCreatedFolder,
  onRenamed,
  onDeleted,
}: FilesActionDialogsProps) {
  const [nameInput, setNameInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setError('')
    setBusy(false)
    if (dialog?.kind === 'rename') {
      setNameInput(dialog.entry.name)
    } else {
      setNameInput('')
    }
  }, [dialog])

  async function handleMkdirSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = nameInput.trim()
    if (!trimmed) {
      setError('Enter a folder name.')
      return
    }
    setBusy(true)
    setError('')
    try {
      await createDeviceFolder(deviceId, currentDirectory, trimmed)
      onClose()
      onCreatedFolder()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleRenameSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (dialog?.kind !== 'rename') return
    const trimmed = nameInput.trim()
    if (!trimmed) {
      setError('Enter a new name.')
      return
    }
    if (trimmed === dialog.entry.name) {
      onClose()
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await renameDeviceItem(deviceId, dialog.entry.path, trimmed)
      onClose()
      onRenamed(dialog.entry.path, result.path)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleConfirmDelete() {
    if (dialog?.kind !== 'delete') return
    setBusy(true)
    setError('')
    try {
      await deleteDeviceItem(deviceId, dialog.entry.path, dialog.entry.type === 'directory')
      onClose()
      onDeleted(dialog.entry.path)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Dialog
        open={dialog?.kind === 'mkdir'}
        onOpenChange={(open) => {
          if (!open && !busy) onClose()
        }}
        title="New folder"
        description={`Create a folder in ${currentDirectory}`}
        size="sm"
        dismissible={!busy}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="files-mkdir-form"
              disabled={busy || nameInput.trim().length === 0}
            >
              {busy ? 'Creating…' : 'Create'}
            </Button>
          </>
        }
      >
        <form id="files-mkdir-form" className="files-dialog-form" onSubmit={handleMkdirSubmit}>
          {error ? <Banner tone="danger">{error}</Banner> : null}
          <Field label="Folder name" htmlFor="files-mkdir-name">
            <Input
              id="files-mkdir-name"
              value={nameInput}
              onChange={(event) => setNameInput(event.target.value)}
              placeholder="new-folder"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              disabled={busy}
            />
          </Field>
        </form>
      </Dialog>

      <Dialog
        open={dialog?.kind === 'rename'}
        onOpenChange={(open) => {
          if (!open && !busy) onClose()
        }}
        title="Rename item"
        description={dialog?.kind === 'rename' ? `Rename ${dialog.entry.name}` : undefined}
        size="sm"
        dismissible={!busy}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="files-rename-form"
              disabled={busy || nameInput.trim().length === 0}
            >
              {busy ? 'Renaming…' : 'Rename'}
            </Button>
          </>
        }
      >
        <form id="files-rename-form" className="files-dialog-form" onSubmit={handleRenameSubmit}>
          {error ? <Banner tone="danger">{error}</Banner> : null}
          <Field label="New name" htmlFor="files-rename-name">
            <Input
              id="files-rename-name"
              value={nameInput}
              onChange={(event) => setNameInput(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              autoFocus
              disabled={busy}
            />
          </Field>
        </form>
      </Dialog>

      <Dialog
        open={dialog?.kind === 'delete'}
        onOpenChange={(open) => {
          if (!open && !busy) onClose()
        }}
        title={dialog?.kind === 'delete' && dialog.entry.type === 'directory' ? 'Delete folder' : 'Delete file'}
        description={
          dialog?.kind === 'delete' ? `Are you sure you want to delete "${dialog.entry.name}"?` : undefined
        }
        size="sm"
        dismissible={!busy}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button variant="danger" disabled={busy} onClick={handleConfirmDelete}>
              {busy ? 'Deleting…' : 'Delete'}
            </Button>
          </>
        }
      >
        <div className="files-dialog-form">
          {error ? <Banner tone="danger">{error}</Banner> : null}
          {dialog?.kind === 'delete' && dialog.entry.type === 'directory' ? (
            <Banner tone="warn">
              This will permanently delete the folder and all of its contents.
            </Banner>
          ) : (
            <p className="muted small">This action cannot be undone.</p>
          )}
        </div>
      </Dialog>
    </>
  )
}
