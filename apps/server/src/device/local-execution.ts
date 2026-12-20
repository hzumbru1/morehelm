/**
 * The hub-host (`kind: 'local'`) execution gate (#49).
 *
 * A local device is not a tenant sandbox: its terminal, agent runs,
 * provider discovery, filesystem stats, checkpoint restores and local
 * endpoint probes all execute as the hub's OS account. The gate therefore
 * requires BOTH the operator's explicit opt-in
 * (`OVERSEEKER_ALLOW_LOCAL_TERMINAL=1`) AND an instance admin — an org
 * admin or member who happens to own a pre-existing local device row gets
 * nothing, even when the operator enabled the flag for themselves.
 *
 * `loadDeviceForUse` (src/device-access.ts) applies this check centrally,
 * so every device-use surface inherits it; the explicit checks at device
 * creation and in the chat run resolver stay as defense in depth. This
 * module is separate from `device/local.ts` so the access layer does not
 * pull in node-pty just to ask whether local execution is allowed.
 *
 * TESTS: there is no `NODE_ENV === 'test'` blanket bypass. The Vitest
 * config deliberately sets `OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION=1`
 * because most suites use local devices as fixtures, and that switch is
 * honored only under `NODE_ENV === 'test'`. A suite that wants production
 * behavior deletes that one variable (see
 * test/mcp-consent-local-gate.test.ts) — the gate it then observes is the
 * real one, not a test-shaped approximation.
 */

export const ALLOW_LOCAL_TERMINAL_ENV = 'OVERSEEKER_ALLOW_LOCAL_TERMINAL'
/** Test-only fixture switch; honored only when `NODE_ENV === 'test'` (see above). */
export const TEST_ALLOW_LOCAL_EXECUTION_ENV = 'OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION'
export const LOCAL_EXECUTION_DISABLED =
  'local hub-host device access is disabled; set OVERSEEKER_ALLOW_LOCAL_TERMINAL=1 as an instance admin on a trusted single-user hub, or register an Open Terminal device'

/** True only for the exact, deliberate operator opt-in value `1`. */
export function isLocalTerminalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ALLOW_LOCAL_TERMINAL_ENV] === '1'
}

/**
 * True when hub-host `kind: 'local'` device use is permitted for the
 * caller: the operator opt-in plus `instanceAdmin: true`, or the explicit
 * test-fixture switch under `NODE_ENV === 'test'` (an explicit
 * `OVERSEEKER_ALLOW_LOCAL_TERMINAL=0` still wins over the test switch, so
 * a suite can force the gate shut either way).
 */
export function isLocalExecutionAllowed(options: {
  instanceAdmin: boolean
  env?: NodeJS.ProcessEnv
}): boolean {
  const env = options.env ?? process.env
  const flag = env[ALLOW_LOCAL_TERMINAL_ENV]
  if (
    env.NODE_ENV === 'test' &&
    env[TEST_ALLOW_LOCAL_EXECUTION_ENV] === '1' &&
    flag !== '0'
  ) {
    return true
  }
  return flag === '1' && options.instanceAdmin === true
}
