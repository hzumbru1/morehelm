/**
 * Test-only mock SMTP capture server.
 *
 * A tiny TCP server that speaks just enough SMTP for nodemailer to deliver
 * one message: greeting, EHLO/HELO (advertising `AUTH PLAIN LOGIN`), AUTH
 * PLAIN / AUTH LOGIN (accepts anything, records the username), MAIL FROM,
 * RCPT TO, DATA (captures the message), RSET, NOOP and QUIT. No TLS — the
 * tests use TLS mode `none` (or an env `SMTP_URL` without `smtps://`).
 *
 * Nothing here is production code: it exists only so the email tests can
 * prove the send path against a local throwaway server instead of a real
 * mailbox or real credentials.
 */
import { createServer, type Server, type Socket } from 'node:net'

/** One message captured by the mock server. */
export interface CapturedSmtpMessage {
  /** Envelope sender (`MAIL FROM`). */
  from: string
  /** Envelope recipients (`RCPT TO`). */
  to: string[]
  /** Full DATA content (headers + body), CRLF line endings. */
  data: string
  /** Username presented by AUTH, or null when no AUTH was attempted. */
  authUsername: string | null
}

/** A running mock SMTP server. */
export interface MockSmtpServer {
  /** Loopback port the server listens on. */
  port: number
  /** Messages captured so far, in arrival order. */
  messages: CapturedSmtpMessage[]
  /** Usernames accepted by AUTH, in order. */
  authAttempts: string[]
  /** Stop listening and drop open connections. */
  close(): Promise<void>
}

/**
 * Start a mock SMTP server on 127.0.0.1 (ephemeral port). The caller owns
 * `close()` — the tests do this in `afterEach`.
 */
export function startMockSmtpServer(): Promise<MockSmtpServer> {
  const messages: CapturedSmtpMessage[] = []
  const authAttempts: string[] = []
  const sockets = new Set<Socket>()

  const server: Server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    socket.setEncoding('utf8')

    let buffer = ''
    let inData = false
    let dataLines: string[] = []
    let from = ''
    let to: string[] = []
    let authUsername: string | null = null
    // AUTH LOGIN is a two-step challenge: username, then password.
    let authLoginStep: 'username' | 'password' | null = null
    // AUTH PLAIN without an initial response: the next line is the blob.
    let authPlainPending = false

    const send = (line: string): void => {
      socket.write(`${line}\r\n`)
    }

    const finishMessage = (): void => {
      messages.push({ from, to: [...to], data: dataLines.join('\r\n'), authUsername })
      from = ''
      to = []
      dataLines = []
    }

    const handleLine = (line: string): void => {
      if (inData) {
        if (line === '.') {
          inData = false
          finishMessage()
          send('250 OK: message accepted')
        } else {
          // Dot-stuffed lines are unstuffed (`.` at the start is an escape).
          dataLines.push(line.startsWith('..') ? line.slice(1) : line)
        }
        return
      }

      if (authPlainPending) {
        authPlainPending = false
        try {
          const decoded = Buffer.from(line.trim(), 'base64').toString('utf8')
          authUsername = decoded.split('\0')[1] ?? null
        } catch {
          authUsername = null
        }
        if (authUsername !== null) authAttempts.push(authUsername)
        send('235 Authentication successful')
        return
      }

      if (authLoginStep === 'username') {
        try {
          authUsername = Buffer.from(line.trim(), 'base64').toString('utf8')
        } catch {
          authUsername = line.trim()
        }
        authAttempts.push(authUsername)
        authLoginStep = 'password'
        send('334 UGFzc3dvcmQ6')
        return
      }
      if (authLoginStep === 'password') {
        authLoginStep = null
        send('235 Authentication successful')
        return
      }

      const [verbRaw, ...rest] = line.split(' ')
      const verb = (verbRaw ?? '').toUpperCase()
      const arg = rest.join(' ').trim()

      if (verb === 'EHLO' || verb === 'HELO') {
        send('250-localhost greets you')
        send('250 AUTH PLAIN LOGIN')
      } else if (verb === 'AUTH') {
        const [mechanismRaw, initialRaw] = arg.split(/\s+/)
        const mechanism = (mechanismRaw ?? '').toUpperCase()
        if (mechanism === 'PLAIN') {
          if (initialRaw) {
            try {
              const decoded = Buffer.from(initialRaw, 'base64').toString('utf8')
              authUsername = decoded.split('\0')[1] ?? null
            } catch {
              authUsername = null
            }
            if (authUsername !== null) authAttempts.push(authUsername)
            send('235 Authentication successful')
          } else {
            authPlainPending = true
            send('334 ')
          }
        } else if (mechanism === 'LOGIN') {
          authLoginStep = 'username'
          send('334 VXNlcm5hbWU6')
        } else {
          send('504 Unrecognized authentication type')
        }
      } else if (verb === 'MAIL') {
        const match = /^FROM:\s*<([^>]*)>/i.exec(arg)
        from = match?.[1] ?? ''
        send('250 OK')
      } else if (verb === 'RCPT') {
        const match = /^TO:\s*<([^>]*)>/i.exec(arg)
        if (match?.[1]) to.push(match[1])
        send('250 OK')
      } else if (verb === 'DATA') {
        if (from === '' || to.length === 0) {
          send('503 No sender or recipient yet')
        } else {
          inData = true
          dataLines = []
          send('354 End data with <CR><LF>.<CR><LF>')
        }
      } else if (verb === 'RSET') {
        from = ''
        to = []
        dataLines = []
        inData = false
        send('250 OK')
      } else if (verb === 'NOOP') {
        send('250 OK')
      } else if (verb === 'QUIT') {
        send('221 Bye')
        socket.end()
      } else if (verb === '') {
        // Ignore blank lines (nodemailer does not send them, but be lenient).
      } else {
        send('500 Command not recognized')
      }
    }

    socket.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        handleLine(line)
        index = buffer.indexOf('\n')
      }
    })

    send('220 localhost Overseeker mock SMTP')
  })

  return new Promise((resolvePromise, rejectPromise) => {
    server.on('error', rejectPromise)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        rejectPromise(new Error('mock SMTP server did not bind to a port'))
        return
      }
      resolvePromise({
        port: address.port,
        messages,
        authAttempts,
        close: async () => {
          for (const socket of sockets) socket.destroy()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}
