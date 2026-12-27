import { useState } from 'react'
import { Button } from '../ui/index.js'

interface ConfirmButtonProps {
  label: string
  /** Shown on the second button while the action runs. */
  busyLabel: string
  busy: boolean
  disabled: boolean
  onConfirm: () => void
}

/** A small button that asks once more before it removes something. */
export function ConfirmButton({ label, busyLabel, busy, disabled, onConfirm }: ConfirmButtonProps) {
  const [asking, setAsking] = useState(false)
  if (!asking && !busy) {
    return (
      <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </Button>
    )
  }
  return (
    <>
      <Button
        variant="danger"
        size="sm"
        disabled={disabled}
        onClick={() => {
          setAsking(false)
          onConfirm()
        }}
      >
        {busy ? busyLabel : `Yes, ${label.charAt(0).toLowerCase()}${label.slice(1)}`}
      </Button>
      <Button variant="ghost" size="sm" autoFocus disabled={disabled} onClick={() => setAsking(false)}>
        Cancel
      </Button>
    </>
  )
}
