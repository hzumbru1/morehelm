/**
 * RunRegistry.cancelAll settlement wait (audit K-c follow-up).
 *
 * `finishRun` flips a run's finished flag and unregisters it in the
 * same breath, but the harness's async teardown (ACP session close,
 * remote session release) settles later — `hasSettled()` is the only
 * proof it completed. `cancelAll` therefore has to wait on the run
 * descriptors it captured at call time, which close over the live
 * state and stay readable after unregister; keying the wait on
 * registry membership instead lets it return the moment a run
 * finishes, with the device teardown still in flight and the shutdown
 * grace bounding nothing.
 */
import { describe, expect, it } from 'vitest'
import type { ActiveRun } from '../src/runs.js'
import { RunRegistry } from '../src/runs.js'

interface FakeRunState {
  finished: boolean
  settled: boolean
  recorded: boolean
  cancelCalls: number
}

/** Register a run whose lifecycle the test drives through `onCancel`. */
function fakeRun(
  registry: RunRegistry,
  conversationId: string,
  onCancel: (state: FakeRunState, run: ActiveRun) => void,
): FakeRunState {
  const state: FakeRunState = { finished: false, settled: false, recorded: false, cancelCalls: 0 }
  const run: ActiveRun = {
    conversationId,
    orgId: 'org-1',
    userId: 'user-1',
    userName: 'Test User',
    deviceId: 'device-1',
    deviceName: 'laptop',
    conversationTitle: 'Chat',
    model: null,
    harness: 'mock',
    scheduledTaskName: null,
    startedAt: new Date().toISOString(),
    pendingApprovals: () => [],
    isFinished: () => state.finished,
    outcome: () => null,
    answerPermission: () => false,
    cancel: () => {
      state.cancelCalls += 1
      onCancel(state, run)
    },
    hasSettled: () => state.settled,
    hasRecorded: () => state.recorded,
  }
  registry.register(run)
  return state
}

describe('RunRegistry.cancelAll', () => {
  it('waits for a harness settlement that lags behind finish and unregister', async () => {
    const registry = new RunRegistry()
    // Stage 4's probe shape: the terminal event lands at ~20 ms (the
    // run finishes and unregisters, exactly as finishRun does), but
    // the harness teardown only settles at ~600 ms.
    const state = fakeRun(registry, 'conv-lagging', (s, run) => {
      setTimeout(() => {
        s.finished = true
        s.recorded = true
        registry.unregisterIf('conv-lagging', run)
      }, 20)
      setTimeout(() => {
        s.settled = true
      }, 600)
    })

    const started = Date.now()
    const result = await registry.cancelAll(10_000)
    const elapsed = Date.now() - started

    // The wait must not end at unregister: when cancelAll returns, the
    // teardown has actually completed.
    expect(state.settled).toBe(true)
    expect(elapsed).toBeGreaterThanOrEqual(400)
    expect(elapsed).toBeLessThan(5_000)
    expect(result).toEqual({ cancelled: 1, settled: 1 })
  })

  it('is still bounded by the grace for a run that never settles', async () => {
    const registry = new RunRegistry()
    const state = fakeRun(registry, 'conv-stuck', () => {
      /* cancel ignored: the run never finishes and never settles */
    })

    const started = Date.now()
    const result = await registry.cancelAll(300)
    const elapsed = Date.now() - started

    expect(state.cancelCalls).toBe(1)
    expect(elapsed).toBeGreaterThanOrEqual(250)
    expect(elapsed).toBeLessThan(3_000)
    // The counts are honest, and separate: cancel was delivered to the
    // run, but it never finished and settled inside the grace, so the
    // settled count stays at zero.
    expect(result).toEqual({ cancelled: 1, settled: 0 })
  })

  it('waits for a run that already finished but has not settled, without cancelling it', async () => {
    const registry = new RunRegistry()
    const state = fakeRun(registry, 'conv-finished-unsettled', () => {})
    // The terminal event already landed before shutdown began — the run
    // is finished, so there is nothing to cancel — but its harness
    // teardown is still in flight and only settles at ~300 ms.
    state.finished = true
    state.recorded = true
    setTimeout(() => {
      state.settled = true
    }, 300)

    const started = Date.now()
    const result = await registry.cancelAll(10_000)
    const elapsed = Date.now() - started

    expect(state.cancelCalls).toBe(0)
    // The wait covered the finished run's teardown: nothing was
    // cancelled, and the settled count includes it.
    expect(state.settled).toBe(true)
    expect(elapsed).toBeGreaterThanOrEqual(200)
    expect(elapsed).toBeLessThan(5_000)
    expect(result).toEqual({ cancelled: 0, settled: 1 })
  })

  it('bounds the wait for a finished run whose teardown never settles', async () => {
    const registry = new RunRegistry()
    const state = fakeRun(registry, 'conv-finished-stuck', () => {})
    state.finished = true
    state.recorded = true
    /* settled stays false: the teardown hangs */

    const started = Date.now()
    const result = await registry.cancelAll(300)
    const elapsed = Date.now() - started

    expect(state.cancelCalls).toBe(0)
    expect(elapsed).toBeGreaterThanOrEqual(250)
    expect(elapsed).toBeLessThan(3_000)
    expect(result).toEqual({ cancelled: 0, settled: 0 })
  })

  it('does not cancel or wait for a run that already finished', async () => {
    const registry = new RunRegistry()
    const state = fakeRun(registry, 'conv-done', () => {})
    state.finished = true
    state.settled = true
    state.recorded = true

    const started = Date.now()
    const result = await registry.cancelAll(10_000)

    expect(state.cancelCalls).toBe(0)
    expect(result).toEqual({ cancelled: 0, settled: 0 })
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('returns zero counts promptly when no run is live', async () => {
    const registry = new RunRegistry()
    const started = Date.now()
    await expect(registry.cancelAll(10_000)).resolves.toEqual({ cancelled: 0, settled: 0 })
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('waits for a finished, settled run whose durable row has not landed', async () => {
    const registry = new RunRegistry()
    const state = fakeRun(registry, 'conv-unrecorded', () => {})
    // The Qwen B1 shape: the terminal event landed AND the harness
    // settled, but the finishing chain has not written the durable
    // finished_runs row yet — it lands at ~300 ms. Before the wait
    // covered hasRecorded(), this run was in neither the cancel set
    // nor the wait set and cancelAll returned immediately, leaving
    // the row to die with the process.
    state.finished = true
    state.settled = true
    setTimeout(() => {
      state.recorded = true
    }, 300)

    const started = Date.now()
    const result = await registry.cancelAll(10_000)
    const elapsed = Date.now() - started

    expect(state.cancelCalls).toBe(0)
    expect(state.recorded).toBe(true)
    expect(elapsed).toBeGreaterThanOrEqual(200)
    expect(elapsed).toBeLessThan(5_000)
    // Awaited-to-record is not cancelled — and it does count as
    // settled once its row is durable.
    expect(result).toEqual({ cancelled: 0, settled: 1 })
  })

  it('bounds the wait for a finished run whose row never lands', async () => {
    const registry = new RunRegistry()
    const state = fakeRun(registry, 'conv-never-recorded', () => {})
    state.finished = true
    state.settled = true
    /* recorded stays false: the finishing chain is wedged */

    const started = Date.now()
    const result = await registry.cancelAll(300)
    const elapsed = Date.now() - started

    expect(state.cancelCalls).toBe(0)
    expect(elapsed).toBeGreaterThanOrEqual(250)
    expect(elapsed).toBeLessThan(3_000)
    expect(result).toEqual({ cancelled: 0, settled: 0 })
  })
})
