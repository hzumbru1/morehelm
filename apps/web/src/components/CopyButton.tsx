import { useEffect, useRef, useState } from 'react'
import { copyText } from '../clipboard.js'
import { Button } from '../ui/index.js'

/** Copies `text` and says so on the button itself. `label` names what is copied. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  async function handleCopy() {
    try {
      await copyText(text)
      setState('copied')
    } catch {
      setState('failed')
    }
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setState('idle'), 2000)
  }

  const shown = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={state === 'idle' ? `Copy ${label}` : shown}
      onClick={() => void handleCopy()}
    >
      <span aria-live="polite">{shown}</span>
    </Button>
  )
}
