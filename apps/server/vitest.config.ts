/**
 * Vitest configuration for the server suite.
 *
 * Every suite opens its own embedded in-memory Postgres (PGlite, see
 * `src/db.ts`). PGlite boots a wasm Postgres per instance, so the first
 * instance in each parallel worker can take several seconds when all suites
 * run together — well past Vitest's 5s default. The raised timeout keeps the
 * full run stable without weakening assertions; individual slow tests still
 * carry their own explicit timeouts.
 */
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Most suites deliberately create several accounts. Production closes
    // anonymous registration after bootstrap; security tests override this
    // explicitly when verifying the closed-registration path.
    env: {
      ALLOW_REGISTRATION: 'true',
      // Test-only key for device/workspace credential sealing. Tests for a
      // missing/rotated key explicitly remove or replace it.
      INSTANCE_SECRET_KEY: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
      // Most suites use kind:'local' devices as fixtures, so the hub-host
      // gate gets this explicit test switch (#49) — honored only under
      // NODE_ENV=test. There is no blanket test bypass in the gate itself:
      // a suite proving production behavior deletes this one variable.
      OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION: '1',
    },
  },
})
