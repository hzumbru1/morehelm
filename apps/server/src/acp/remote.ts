/**
 * Remote ACP transport: run the agent on an Open Terminal device instead of
 * the hub, through the device's native agent API
 * (`open_terminal/agents/router.py`).
 *
 * The device spawns the agent with piped stdio (never a PTY, so ACP's
 * newline-delimited JSON-RPC survives byte-for-byte) and relays JSONL lines
 * over a sequenced WebSocket:
 *
 *   POST /agents/{provider}/sessions {request_id, cwd?, …} (Bearer <redacted>,
 *   `x-user-id` = org id, `x-session-id` = conversation id)
 *   WS   /agents/sessions/{sid}/connect — first frame `{"type":"auth",…}`,
 *   then hub→device `{"type":"input","sequence":N,"data":"<jsonl line>"}` and
 *   device→hub `{"type":"output","sequence":N,"data":"<jsonl line>"}`, acked
 *   per frame, with a final `{"type":"exit","code":…, "error":…}`. The connect carries
 *   the same `x-user-id`/`x-session-id` scope headers, or the device
 *   answers 404.
 *
 * Sessions are scoped per (owner, chat): one agent turn per conversation, and
 * another org's sessions answer 404. The hub deletes the remote session when
 * the run ends, so a turn never outlives its chat run; a dropped hub socket
 * leaves the session on the device until its 1 h idle reaper (the device
 * also drops a peer-less session on the next create for the same chat).
 *
 * Reconnect: when the socket drops mid-turn — before the device sent the
 * `exit` frame — the transport re-attaches to the *same* device session
 * instead of ending the turn. The device keeps the session (and its output
 * buffer) for up to an hour, so a re-attach resumes it:
 *   - the auth frame carries `cursor` = the last output sequence the hub
 *     consumed, and the device replays every buffered output frame after
 *     it, so no agent output is lost;
 *   - input frames the hub sent but the device never acked are replayed in
 *     order on the new socket; the device de-duplicates by sequence (a
 *     frame at or below its `input_sequence` is acked, never re-written),
 *     so a replayed request can neither be lost nor run twice.
 * After {@link MAX_RECONNECT_ATTEMPTS} failed re-attaches (with backoff) the
 * run fails cleanly: the transport reports the loss through `onError` and
 * ends stdout, so the harness emits one `error` event instead of hanging.
 * A fresh prompt afterwards starts a new device session as usual.
 *
 * A dropped socket is *not* reported to `onError` listeners while a
 * re-attach is still possible: the harness treats any such error as fatal,
 * and the whole point of the retry is that the drop may be transient.
 *
 * The device resolves the working directory (home when `cwd` is omitted) and
 * returns it in the create payload; the harness uses that resolved cwd for
 * `session/new`, never the hub's cwd.
 */
import { Readable, Writable } from 'node:stream'
import WebSocket from 'ws'
import type { AcpProcess } from './acp.js'
import { normalizeDevicePath } from '../default-workspace.js'
import {
  AGENT_SESSION_OPEN_TIMEOUT_MS,
  connectOpenTerminalAgentSession,
  createOpenTerminalAgentSession,
  deleteOpenTerminalAgentSession,
  type OpenTerminalConfig,
} from '../device/open-terminal.js'
import { trackRemoteAgentDeletion } from '../device/tunnel-drain.js'

export interface RemoteAcpOptions {
  /** Device connection settings (baseUrl + bearer <redacted>, in memory only). */
  config: OpenTerminalConfig
  /** Agent provider id on the device; defaults to `opencode`. */
  provider?: string
  /** `x-user-id` scope value: the MoreHelm org id. */
  owner: string
  /** `x-session-id` scope value: the MoreHelm conversation id. */
  chat: string
  /** Idempotency key, unique per run (a fresh value for every turn). */
  requestId: string
  /** Working directory on the device; omitted to use the device user's home. */
  cwd?: string
  /** Override the WebSocket open timeout. */
  timeoutMs?: number
  /**
   * Override the reconnect budget (defaults to {@link MAX_RECONNECT_ATTEMPTS}).
   * Tests set 0 to fail fast on a dropped socket.
   */
  maxReconnectAttempts?: number
}

/** How many times a dropped agent socket is re-attached before the run fails. */
export const MAX_RECONNECT_ATTEMPTS = 3
/** Backoff between re-attaches (attempt 1, 2, 3, …). */
export const RECONNECT_DELAYS_MS = [500, 1_000, 2_000]
/**
 * Open timeout for a re-attach. The first connect may wait out a slow agent
 * start; a re-attach to a live session should answer quickly, and a
 * black-holed device must not stretch the retry budget.
 */
export const RECONNECT_OPEN_TIMEOUT_MS = 5_000

/**
 * Per-scope session release chain, keyed by device + scope (baseUrl,
 * owner, chat). The device allows only one turn per conversation: a
 * session create for a scope whose previous session still exists on the
 * device is answered 409. A run's session is deleted only at the very
 * end of its teardown — `finish()` emits `done` (and the chat layer
 * unregisters the run) before the harness has even closed the ACP
 * session, and the delete itself is fired best-effort from `kill()`
 * (see `stopRemote` below), awaited by nobody. So a back-to-back run
 * for the same conversation — a drained queue, a scheduled fire, a
 * quick follow-up prompt — could issue its create while the previous
 * session was still on the device and die at setup on the 409. (The
 * real device drops a peer-less stale session on create, but only once
 * the old socket close has been processed there too — the same race,
 * one step removed.)
 *
 * `connect` therefore registers a release entry for its session before
 * creating it and awaits the previous entry for the scope first; the
 * entry settles only once that session's delete has landed (REST calls
 * carry a default timeout, so a hung device cannot wedge the scope
 * forever). In the common case — no live predecessor — this costs
 * nothing.
 */
interface SessionRelease {
  settled: Promise<void>
  release: () => void
}

const sessionReleases = new Map<string, SessionRelease>()

function sessionScopeKey(options: RemoteAcpOptions): string {
  return `${options.config.baseUrl}\n${options.owner}\n${options.chat}`
}

function registerSessionRelease(key: string): SessionRelease {
  let release!: () => void
  const settled = new Promise<void>((resolve) => {
    release = resolve
  })
  const entry: SessionRelease = { settled, release }
  sessionReleases.set(key, entry)
  return entry
}

/** Build the `processFactory` an `AcpHarness` needs for a remote run. */
export function createRemoteAcpProcessFactory(
  options: RemoteAcpOptions,
): () => Promise<AcpProcess> {
  return () => RemoteAcpProcess.connect(options)
}

export const RemoteAcpProcess = {
  async connect(options: RemoteAcpOptions): Promise<AcpProcess> {
    const provider = options.provider ?? 'opencode'
    // Wait out the previous session for this scope (see the release
    // chain above), then register this session's own release entry
    // before creating it, so the ordering holds however this run's
    // teardown is timed.
    const scopeKey = sessionScopeKey(options)
    const prior = sessionReleases.get(scopeKey)
    if (prior) await prior.settled
    const myRelease = registerSessionRelease(scopeKey)
    let released = false
    const releaseSession = (): void => {
      if (released) return
      released = true
      if (sessionReleases.get(scopeKey) === myRelease) sessionReleases.delete(scopeKey)
      myRelease.release()
    }
    const cwd =
      typeof options.cwd === 'string' && options.cwd.length > 0
        ? normalizeDevicePath(options.cwd)
        : options.cwd
    const session = await createOpenTerminalAgentSession(options.config, {
      provider,
      requestId: options.requestId,
      cwd,
      owner: options.owner,
      chat: options.chat,
    }).catch((err: unknown) => {
      // No session was created for this scope; never hold the chain.
      releaseSession()
      throw err
    })

    const maxReconnectAttempts = options.maxReconnectAttempts ?? MAX_RECONNECT_ATTEMPTS
    let socket: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let reconnectPending = false
    let reconnectAttempts = 0
    let reconnectFailed = false

    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null
    let exitError: string | null = null
    let ended = false
    let killed = false
    const errorListeners = new Set<(err: Error) => void>()
    const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>()
    const stderrListeners = new Set<(text: string) => void>()

    /** End the stdout stream and report the exit exactly once. */
    const finish = (code: number | null): void => {
      if (ended) return
      ended = true
      exit = { code, signal: null }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      reconnectPending = false
      try {
        stdout.push(null)
      } catch {
        /* already ended */
      }
      for (const listener of exitListeners) listener(code, null)
    }

    /** Best-effort stop: delete the remote session, then drop the socket. */
    const stopRemote = (): void => {
      if (killed) return
      killed = true
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      reconnectPending = false
      const deletion = deleteOpenTerminalAgentSession(
        options.config,
        session.id,
        options.owner,
        options.chat,
      ).then(
        () => undefined,
        () => undefined,
      )
      // The next run for this scope may create again only once this
      // delete has landed on the device.
      void deletion.then(releaseSession)
      trackRemoteAgentDeletion(options.config.baseUrl, deletion)
      try {
        socket?.close()
      } catch {
        /* already gone */
      }
      // No live socket means no close event will end the stream; end it here.
      // `finish` is idempotent, so this is a no-op when the socket already
      // ended the run.
      finish(exit?.code ?? null)
    }

    const sendFrame = (frame: Record<string, unknown>): void => {
      if (!socket || socket.readyState !== WebSocket.OPEN) return
      try {
        socket.send(JSON.stringify(frame))
      } catch {
        /* socket went away; the frame stays queued for the re-attach */
      }
    }

    const stdout = new Readable({
      read() {
        /* output is pushed from socket frames */
      },
    })
    stdout.on('error', () => undefined)

    // -- relay state, kept across re-attaches --------------------------------
    //
    // Output: the last sequence the hub consumed. A re-attach authenticates
    // with this cursor, and the device replays everything after it.
    let lastOutputSequence = 0
    // Input: every line sent, keyed by sequence, until the device acks it.
    // A re-attach replays the unacked frames in order; the device drops the
    // ones it already wrote (sequence <= its input_sequence), so a replayed
    // line is never executed twice.
    let nextInputSequence = 0
    const unackedInput = new Map<number, string>()
    let pendingInput = Buffer.alloc(0)

    /** (Re-)send every input frame the device has not acked, in order. */
    const replayUnackedInput = (): void => {
      for (const sequence of [...unackedInput.keys()].sort((a, b) => a - b)) {
        const data = unackedInput.get(sequence)
        if (data !== undefined) sendFrame({ type: 'input', sequence, data })
      }
    }

    /** Give up on the turn: report the loss, then end the stream. */
    const failReconnect = (cause: unknown): void => {
      if (reconnectFailed || ended) return
      reconnectFailed = true
      const detail = cause instanceof Error ? cause.message : String(cause)
      const err = new Error(
        `connection to the device agent session was lost and could not be re-established after ${reconnectAttempts} attempt${reconnectAttempts === 1 ? '' : 's'} (${detail})`,
      )
      for (const listener of errorListeners) listener(err)
      finish(exit?.code ?? null)
    }

    /** Schedule the next re-attach, or fail the turn when the budget is spent. */
    const scheduleReconnect = (cause: unknown): void => {
      if (ended || killed || reconnectFailed || reconnectPending) return
      if (reconnectAttempts >= maxReconnectAttempts) {
        failReconnect(cause)
        return
      }
      const delay =
        RECONNECT_DELAYS_MS[Math.min(reconnectAttempts, RECONNECT_DELAYS_MS.length - 1)] ?? 500
      reconnectAttempts += 1
      reconnectPending = true
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        reconnectPending = false
        void attach().catch((err: unknown) => {
          // A failed open counts as a spent attempt; try again until the
          // budget runs out, then fail the turn.
          scheduleReconnect(err)
        })
      }, delay)
      reconnectTimer.unref?.()
    }

    /** Open a socket to the (same) device session and attach the relay. */
    const attach = async (): Promise<void> => {
      if (ended || killed) return
      const next = await connectOpenTerminalAgentSession(options.config, session.id, {
        // A re-attach must not wait out the full open timeout per attempt.
        timeoutMs:
          reconnectAttempts === 0
            ? options.timeoutMs
            : Math.min(
                options.timeoutMs ?? AGENT_SESSION_OPEN_TIMEOUT_MS,
                RECONNECT_OPEN_TIMEOUT_MS,
              ),
        owner: options.owner,
        chat: options.chat,
        cursor: lastOutputSequence,
      })
      if (ended || killed) {
        try {
          next.close()
        } catch {
          /* already gone */
        }
        return
      }
      socket = next
      // Unacked input goes out on the fresh socket before any new write can
      // overtake it: sequences must stay strictly increasing.
      replayUnackedInput()

      next.on('message', (data) => {
        let frame: unknown
        try {
          frame = JSON.parse(data.toString())
        } catch {
          return
        }
        if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return
        const record = frame as Record<string, unknown>
        if (record.type === 'output' && typeof record.data === 'string') {
          if (typeof record.sequence === 'number' && Number.isFinite(record.sequence)) {
            lastOutputSequence = Math.max(lastOutputSequence, Math.trunc(record.sequence))
            // Acknowledge promptly so the device can free its output buffer.
            sendFrame({ type: 'ack', sequence: record.sequence })
          }
          try {
            stdout.push(Buffer.from(record.data, 'utf8'))
          } catch {
            /* stream already ended */
          }
          return
        }
        if (record.type === 'ack' && typeof record.sequence === 'number') {
          unackedInput.delete(record.sequence)
          return
        }
        if (record.type === 'exit') {
          if (typeof record.error === 'string' && record.error.length > 0) {
            exitError = record.error
          }
          const code =
            typeof record.code === 'number' && Number.isFinite(record.code)
              ? Math.trunc(record.code)
              : null
          finish(code)
          return
        }
        // Anything else carries no data.
      })
      // A close before the `exit` frame means the socket dropped mid-turn:
      // re-attach to the same session. A close after `exit` (or after kill)
      // is the normal end and `finish` already ran (or is a no-op). The
      // socket's `error` event is deliberately not reported to `onError`
      // listeners: it is usually followed by `close`, and a drop that a
      // re-attach can still heal must not look fatal to the harness.
      next.on('close', () => {
        if (socket === next) socket = null
        if (!ended && !killed) scheduleReconnect(new Error('agent socket closed'))
      })
      next.on('error', (err: Error) => {
        if (!ended && !killed) scheduleReconnect(err)
      })
    }

    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        pendingInput = Buffer.concat([
          pendingInput,
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
        ])
        // The ACP client writes one JSON-RPC message per line; a chunk may
        // hold several lines or a partial one. Only complete lines go out,
        // each as its own sequenced input frame (the device validates every
        // line as JSON and requires strictly increasing sequences).
        let newline = pendingInput.indexOf(0x0a)
        let sent = false
        while (newline !== -1) {
          const line = pendingInput.subarray(0, newline).toString('utf8')
          pendingInput = pendingInput.subarray(newline + 1)
          if (line.length > 0) {
            nextInputSequence += 1
            unackedInput.set(nextInputSequence, line)
            sendFrame({ type: 'input', sequence: nextInputSequence, data: line })
            sent = true
          }
          newline = pendingInput.indexOf(0x0a)
        }
        // Writes resolve once queued; the socket send itself is fire-and-
        // forget because a failed socket ends the run through stdout EOF —
        // or, while a re-attach is pending, through the unacked replay.
        void sent
        callback()
      },
      final(callback) {
        // Flush a trailing partial line (no newline yet) before closing.
        if (pendingInput.length > 0) {
          const line = pendingInput.toString('utf8')
          pendingInput = Buffer.alloc(0)
          if (line.length > 0) {
            nextInputSequence += 1
            unackedInput.set(nextInputSequence, line)
            sendFrame({ type: 'input', sequence: nextInputSequence, data: line })
          }
        }
        callback()
      },
    })
    stdin.on('error', () => undefined)

    // The first attach: a failure here means the session cannot be used at
    // all, so the spawned agent is deleted and the error propagates (the
    // caller reports it as the run's `error` event).
    try {
      await attach()
    } catch (err) {
      await deleteOpenTerminalAgentSession(
        options.config,
        session.id,
        options.owner,
        options.chat,
      ).catch(() => undefined)
      releaseSession()
      throw err
    }

    return {
      stdin,
      stdout,
      pid: null,
      resolvedCwd: session.cwd || null,
      onError(listener) {
        errorListeners.add(listener)
      },
      onExit(listener) {
        exitListeners.add(listener)
      },
      onStderr(listener) {
        // A remote session has no stderr channel; the exit frame's `error`
        // is reported through `stderrText()` instead.
        stderrListeners.add(listener)
      },
      kill(_signal) {
        stopRemote()
      },
      async waitForExit(timeoutMs = 2_000) {
        if (ended) return true
        return await new Promise<boolean>((resolve) => {
          const onExit = (): void => {
            clearTimeout(timer)
            exitListeners.delete(onExit)
            resolve(true)
          }
          const timer = setTimeout(() => {
            exitListeners.delete(onExit)
            resolve(false)
          }, timeoutMs)
          timer.unref?.()
          exitListeners.add(onExit)
        })
      },
      stderrText() {
        return exitError ?? ''
      },
      exitInfo() {
        return exit
      },
    }
  },
}
