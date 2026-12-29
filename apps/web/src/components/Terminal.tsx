import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import type { Device, TerminalClientFrame, TerminalServerFrame } from '@morehelm/shared'
import { ensureCsrfToken, errorMessage, terminalSocketUrl } from '../api.js'
import { getXtermTheme, subscribeThemeChange } from '../theme/themeEngine.js'
import { addTerminal, closeTerminal, MAX_TERMINALS, type TerminalTabList } from '../terminal-tabs.js'
import { Banner, Tag } from '../ui/index.js'

const MAX_RETRIES = 8

interface TerminalPanelProps {
  device: Device
  /** Tab buttons rendered by the shell at the start of the pane header. */
  tabs?: ReactNode
  /** A line to type once the shell opens; returns it only the first time. */
  takeInput?: () => string
  onClose: () => void
}

interface ShellProps extends TerminalPanelProps {
  /** The strip that picks between shells, shown under the header. */
  strip: ReactNode
  hidden: boolean
}

type Status = 'connecting' | 'open' | 'closed' | 'error'

/**
 * Several shells on one device. All stay mounted, so switching tabs keeps each
 * one running; closing a tab or the pane ends its shell.
 */
export function TerminalPanel(props: TerminalPanelProps) {
  return <Shells key={props.device.id} {...props} />
}

function Shells(props: TerminalPanelProps) {
  const [list, setList] = useState<TerminalTabList>({ ids: [1], active: 1 })
  const strip = (
    <div className="terminal-tabs" role="group" aria-label="Terminals">
      {list.ids.map((id) => (
        <span key={id} className="terminal-tab">
          <button
            type="button"
            className={id === list.active ? 'primary small' : 'ghost small'}
            aria-pressed={id === list.active}
            onClick={() => setList({ ...list, active: id })}
          >
            Terminal {id}
          </button>
          {list.ids.length > 1 ? (
            <button
              type="button"
              className="ghost small"
              aria-label={`Close terminal ${id}`}
              title={`Close terminal ${id}`}
              onClick={() => setList(closeTerminal(list, id))}
            >
              ×
            </button>
          ) : null}
        </span>
      ))}
      <button
        type="button"
        className="ghost small"
        aria-label="New terminal"
        title="New terminal"
        disabled={list.ids.length >= MAX_TERMINALS}
        onClick={() => setList(addTerminal(list))}
      >
        +
      </button>
    </div>
  )
  return (
    <>
      {list.ids.map((id) => (
        <Shell key={id} {...props} strip={strip} hidden={id !== list.active} />
      ))}
    </>
  )
}

function Shell({ device, tabs, takeInput, onClose, strip, hidden }: ShellProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const disposedRef = useRef(false)
  const retriesRef = useRef(0)
  const [status, setStatus] = useState<Status>('connecting')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  const send = useCallback((frame: TerminalClientFrame) => {
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame))
  }, [])

  // Create the xterm instance once per device; reconnects keep the same screen.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    // A phone-width drawer needs smaller glyphs to stay readable and to fit
    // enough columns without horizontal scrolling.
    const compact = window.matchMedia('(max-width: 760px)').matches

    const term = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontFamily:
        "'Roboto Mono Variable', 'Roboto Mono', 'Symbols Nerd Font Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: compact ? 12 : 13,
      scrollback: 2000,
      theme: getXtermTheme(),
    })
    const fit = new FitAddon()
    term.loadAddon(fit)

    host.innerHTML = ''
    term.open(host)
    termRef.current = term
    fitRef.current = fit

    const dataDisposable = term.onData((data) => send({ type: 'input', data }))

    const fitAndResize = () => {
      if (disposedRef.current) return
      try {
        fit.fit()
      } catch {
        /* container not laid out yet */
      }
      send({ type: 'resize', cols: term.cols, rows: term.rows })
    }

    const observer = new ResizeObserver(fitAndResize)
    observer.observe(host)
    const raf = requestAnimationFrame(fitAndResize)
    const unsubTheme = subscribeThemeChange(() => {
      if (!disposedRef.current) {
        term.options.theme = getXtermTheme()
      }
    })

    return () => {
      unsubTheme()
      cancelAnimationFrame(raf)
      observer.disconnect()
      dataDisposable.dispose()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [device.id, send])

  // One WebSocket per connection attempt; auto-reconnects with backoff on drop.
  useEffect(() => {
    disposedRef.current = false
    let exited = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let ws: WebSocket | undefined

    setStatus('connecting')
    setError('')

    // The hub requires the CSRF token on browser WebSocket handshakes
    // (`?csrfToken=` — handshakes cannot carry headers). Fetch it first so
    // the socket URL is populated; if the fetch fails the handshake is
    // rejected and the retry loop below reports it like any other drop.
    void (async () => {
      try {
        await ensureCsrfToken()
      } catch {
        /* handshake will fail closed; retry loop handles it */
      }
      if (disposedRef.current) return

      let created: WebSocket
      try {
        created = new WebSocket(terminalSocketUrl(device.id))
      } catch (err) {
        setStatus('error')
        setError(errorMessage(err))
        return
      }
      ws = created
      wsRef.current = created

      created.onopen = () => {
        retriesRef.current = 0
        setStatus('open')
        setError('')
        try {
          fitRef.current?.fit()
        } catch {
          /* ignore */
        }
        const term = termRef.current
        if (term) send({ type: 'resize', cols: term.cols, rows: term.rows })
        const line = takeInput?.()
        if (line) send({ type: 'input', data: line })
      }

      created.onmessage = (message: MessageEvent) => {
        let frame: TerminalServerFrame
        try {
          frame = JSON.parse(String(message.data)) as TerminalServerFrame
        } catch {
          return
        }
        switch (frame.type) {
          case 'output':
            termRef.current?.write(frame.data)
            break
          case 'error':
            setStatus('error')
            setError(frame.message)
            termRef.current?.write(`\r\n[error] ${frame.message}\r\n`)
            break
          case 'exit':
            exited = true
            setStatus('closed')
            termRef.current?.write(`\r\n[process exited with code ${frame.code}]\r\n`)
            break
        }
      }

      created.onerror = () => {
        setError('terminal connection error')
      }

      created.onclose = () => {
        wsRef.current = null
        if (disposedRef.current) return
        if (exited) {
          setStatus('closed')
          return
        }
        if (retriesRef.current >= MAX_RETRIES) {
          setStatus('error')
          setError(`terminal disconnected; reconnect attempts exhausted`)
          return
        }
        retriesRef.current += 1
        setStatus('closed')
        const delay = Math.min(500 * retriesRef.current, 5000)
        retryTimer = setTimeout(() => {
          setAttempt((value) => value + 1)
        }, delay)
      }
    })()

    return () => {
      disposedRef.current = true
      if (retryTimer) clearTimeout(retryTimer)
      wsRef.current = null
      try {
        ws?.close(1000, 'client closed')
      } catch {
        /* already closed */
      }
    }
  }, [device.id, attempt, send])

  function reconnect() {
    retriesRef.current = 0
    setAttempt((value) => value + 1)
  }

  const statusTone =
    status === 'open' ? 'ok' : status === 'connecting' ? 'warn' : 'danger'

  return (
    <div className="drawer terminal-drawer" hidden={hidden}>
      <div className="drawer-header">
        {tabs}
        <strong>Terminal</strong>
        <span className="muted small">{device.name}</span>
        <Tag tone={statusTone}>{statusLabel(status)}</Tag>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={reconnect} disabled={status === 'connecting'}>
          Reconnect
        </button>
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>
      {strip}
      {error ? (
        <Banner tone="danger" className="pane-banner">
          {error}
        </Banner>
      ) : null}
      <div className="terminal-host" ref={hostRef} />
    </div>
  )
}

function statusLabel(status: Status): string {
  switch (status) {
    case 'connecting':
      return 'connecting…'
    case 'open':
      return 'connected'
    case 'closed':
      return 'disconnected'
    case 'error':
      return 'error'
  }
}
