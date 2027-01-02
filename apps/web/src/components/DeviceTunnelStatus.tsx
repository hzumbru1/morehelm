import { useState } from 'react'
import { tunnelFixHintCommand } from '../device-state.js'
import { Button, Icon } from '../ui/index.js'

export function DeviceTunnelFixHint({ platform }: { platform?: string | null }) {
  const [copied, setCopied] = useState(false)
  const cmd = tunnelFixHintCommand(platform)
  if (!cmd) return null
  const copy = () => {
    void navigator.clipboard?.writeText(cmd).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    })
  }
  return (
    <div className="device-tunnel-hint">
      <span className="device-tunnel-hint-label">Restart on device:</span>
      <code className="device-tunnel-hint-code">{cmd}</code>
      <Button size="sm" variant="ghost" onClick={copy} aria-label="Copy tunnel restart command">
        <Icon name={copied ? 'check' : 'copy'} size={12} />
        <span>{copied ? 'Copied' : 'Copy'}</span>
      </Button>
    </div>
  )
}
