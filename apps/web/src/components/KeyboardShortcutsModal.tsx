import { Button, Dialog } from '../ui/index.js'

interface KeyboardShortcutsModalProps {
  open: boolean
  onClose: () => void
}

const SHORTCUTS: Array<{ keys: string; description: string }> = [
  { keys: 'Cmd/Ctrl + K', description: 'Open command palette' },
  { keys: 'Cmd/Ctrl + Shift + N', description: 'New conversation' },
  { keys: 'Cmd/Ctrl + B', description: 'Toggle sidebar' },
  { keys: 'Cmd/Ctrl + .', description: 'Toggle workspace panel' },
  { keys: 'Cmd/Ctrl + ,', description: 'Open Settings' },
  { keys: '?', description: 'Toggle keyboard shortcuts' },
  { keys: 'Enter', description: 'Send message' },
  { keys: 'Shift + Enter', description: 'Add newline in composer' },
  { keys: 'Escape', description: 'Stop the run, or close a modal, menu, or drawer' },
  { keys: 'Cmd/Ctrl + Enter', description: 'Accept the edit on screen' },
  { keys: 'Cmd/Ctrl + Backspace', description: 'Reject the edit on screen' },
]

/** Compact cheat sheet modal listing MoreHelm's keyboard shortcuts. */
export function KeyboardShortcutsModal({ open, onClose }: KeyboardShortcutsModalProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
      title="Keyboard shortcuts"
      ariaLabel="Keyboard shortcuts"
      size="sm"
      footer={
        <Button
          variant="secondary"
          size="sm"
          aria-label="Close keyboard shortcuts"
          onClick={onClose}
        >
          Close
        </Button>
      }
    >
      <div className="shortcuts-list">
        {SHORTCUTS.map((item) => (
          <div key={item.keys} className="shortcuts-row">
            <span className="small">{item.description}</span>
            <kbd className="shortcuts-kbd">{item.keys}</kbd>
          </div>
        ))}
      </div>
      <p className="muted small shortcuts-note">
        Press <kbd className="shortcuts-kbd">?</kbd> outside text inputs or terminals to toggle this
        sheet. Chat shortcuts work when you are not typing.
      </p>
    </Dialog>
  )
}
