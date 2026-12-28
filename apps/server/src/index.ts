/**
 * MoreHelm server entry point: opens Postgres (a `pg` pool when
 * `DATABASE_URL` is a `postgres://` URL, otherwise the embedded PGlite
 * `:memory:` database), builds the app, listens on :8787 (override with
 * PORT/HOST) and shuts down gracefully on signals.
 *
 * Boot order is `createDb` (opens the driver, then applies the schema via
 * `migrate()`) → `buildApp` (routes/plugins are only constructed here) →
 * one-shot audit-retention pass → scheduled retention timer → `listen`.
 *
 * Built-in TLS (`TLS_ENABLED`/`TLS_CERT_FILE`/`TLS_KEY_FILE`, see src/tls.ts)
 * is resolved before the app is built and fails fast on a misconfigured
 * setup; when enabled the hub serves HTTPS on the same port and logs the
 * certificate's SHA-256 fingerprint (never the cert or key) so the operator
 * can compare it before trusting a self-signed certificate. Plain HTTP
 * (loopback, `tailscale serve`, reverse proxy) is unchanged when TLS is off.
 *
 * Audit retention (`AUDIT_RETENTION_DAYS`, see `src/audit.ts`): after the schema
 * exists, the effective window is resolved from the stored Settings → Instance
 * `auditRetentionDays` (instance admin, 0..3650) falling back to
 * `AUDIT_RETENTION_DAYS` (see `resolveEffectiveAuditRetentionDays` in
 * settings.ts), and `pruneAudit` deletes `audit_events` rows older than it
 * **once per process start** and then on a daily schedule (see
 * `startAuditRetentionScheduler` in audit.ts, which re-resolves the window on
 * every tick so a saved setting applies without a restart). The default `0`
 * disables pruning, and the pass is best-effort: a failure is logged at error
 * level and the server still starts and listens.
 *
 * Run with `npm run dev:server` (tsx watch) or `npm start -w apps/server`.
 */
import './legacy-env.js'
import { createDb, DEFAULT_DATABASE_URL } from './db.js'
import { pruneAudit, startAuditRetentionScheduler } from './audit.js'
import { startUpgradeCheckScheduler } from './upgrade-check.js'
import { resolveEffectiveAuditRetentionDays } from './settings.js'
import { buildApp } from './app.js'
import {
  assessPlainHttpExposure,
  assertProductionDeployment,
  resolveTrustProxy,
  trustProxyExposureWarning,
} from './deployment.js'
import { loadTlsCredentials, resolveTlsConfig } from './tls.js'

assertProductionDeployment(process.env)
const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST ?? '127.0.0.1'
const DATABASE_URL = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL

// Built-in TLS is opt-in and off by default (see src/tls.ts). Resolving and
// loading the credentials here fails fast — before the database opens — when
// TLS is enabled but a file is missing, unreadable, or not valid PEM.
const tlsConfig = resolveTlsConfig(process.env)
const tlsCredentials = tlsConfig.enabled ? loadTlsCredentials(tlsConfig) : null

// `createDb` is async: it opens the driver and applies the schema before the
// first request can arrive. Top-level await keeps the listen/shutdown ordering
// simple (this file is an ESM entry point).
const trustProxy = resolveTrustProxy(process.env, HOST)
const db = await createDb(DATABASE_URL)
const app = buildApp(db, {
  logger: true,
  trustProxy,
  tls: tlsCredentials ? { key: tlsCredentials.key, cert: tlsCredentials.cert } : undefined,
  // The scheduled-task scheduler runs inside buildApp (it needs the chat
  // routes' run starter and the run registry); it ticks every 30 s by
  // default (`SCHEDULED_TASKS_INTERVAL_MS`, `0` disables) and stops when
  // the app closes. See docs/scheduled-tasks.md.
  scheduledTasksScheduler: true,
  // The offline-queue drain loop also runs inside buildApp (same run
  // starter + registry); it ticks every 30 s by default
  // (`OFFLINE_QUEUE_INTERVAL_MS`, `0` disables) and stops when the app
  // closes. See docs/offline-queue.md.
  offlineQueueScheduler: true,
  // Embedded PGlite belongs to this process alone, so a reply left unfinished
  // by the last one is settled at boot without waiting (interrupted-runs.ts).
  ...(DATABASE_URL.startsWith('postgres') ? {} : { interruptedRunStaleMs: 0 }),
  // Periodic conversation retention (#32): boot pass + 24h interval.
  // Archival only — inactive chats are compressed, never deleted (#74),
  // and orgs without a window are not visited at all.
  // (`CONVERSATION_RETENTION_INTERVAL_MS`, `0` disables), stopped on app close.
  conversationRetentionScheduler: true,
  // Periodic device-grant expiry sweeper (schema v44): ends expired grants
  // through the same teardown path as revocation.
  deviceGrantExpirySweeper: true,
  // Settings → Instance → "Restart hub": the route answers, then this
  // graceful shutdown runs and the supervisor (launchd KeepAlive / Docker
  // restart policy) relaunches the hub on the current code. `shutdown` is
  // the same path SIGINT/SIGTERM take (a hoisted function declaration
  // further down this file).
  system: {
    onRestart: () => {
      void shutdown('ui-restart')
    },
  },
})

// A TLS hub with a plain-HTTP PUBLIC_URL still serves HTTPS, but the session
// cookie would not get the Secure attribute — warn once so the operator sets
// PUBLIC_URL to the https:// origin (see docs/tls-and-csrf.md).
if (tlsCredentials && !(process.env.PUBLIC_URL ?? '').trim().toLowerCase().startsWith('https://')) {
  app.log.warn(
    'TLS is enabled but PUBLIC_URL is not an https:// origin; set PUBLIC_URL to the https:// hub origin so session cookies get the Secure attribute',
  )
}

// An acknowledged TRUST_PROXY=1 deployment on a non-loopback bind is the
// operator's explicit choice (resolveTrustProxy refused it otherwise), but
// it is never silent: per-address rate limits and audit IPs rest entirely
// on forwarded headers there (C15).
const trustProxyWarning = trustProxyExposureWarning(process.env, HOST)
if (trustProxyWarning) app.log.warn(trustProxyWarning)

// Audit retention: one best-effort prune after the schema exists and before the
// first request. `pruneAudit` never throws (it reports 0 on a database error)
// and treats a missing, `0`, negative or non-numeric window as "keep every
// row", so this call can never block boot; the extra try/catch is belt and
// braces so a future change to that contract cannot take the server down.
await pruneExpiredAuditEvents()

// Scheduled retention: the same window, re-resolved on every tick, enforced
// continuously while the server runs (default: once a day, override with
// `AUDIT_RETENTION_INTERVAL_MS`). The timer is unref'd and stopped on
// shutdown, so it never keeps the process alive on its own.
const stopAuditRetentionScheduler = startAuditRetentionScheduler(db, {
  onPrune: (deleted, retentionDays) => {
    app.log.info(
      { retentionDays, deletedAuditRows: deleted },
      'scheduled audit retention pruned audit events older than the retention window',
    )
  },
})

// Scheduled upgrade checks: off by default (`UPGRADE_CHECK_INTERVAL_MS=0`),
// opt in with an interval in ms. A scheduled check only records the latest
// versions (see src/upgrade-check.ts) — it never pulls, installs or
// restarts anything. The timer is unref'd and stopped on shutdown.
const stopUpgradeCheckScheduler = startUpgradeCheckScheduler(db, {
  onCheck: (result) => {
    const updates = result.components
      .filter((component) => component.upToDate === false)
      .map((component) => component.component)
    app.log.info(
      { updatesAvailable: updates },
      'scheduled upgrade check completed',
    )
  },
})

/**
 * Apply the effective audit-retention window once at startup and log the
 * outcome.
 *
 * The window is the stored Settings → Instance `auditRetentionDays` when the
 * instance admin saved one, otherwise `AUDIT_RETENTION_DAYS` (parsed by
 * `resolveAuditRetentionDays`, where an unset/empty/non-numeric value means `0`
 * = disabled). `pruneAudit` itself ignores `NaN`/negative values instead of
 * treating them as "delete everything".
 */
async function pruneExpiredAuditEvents(): Promise<void> {
  try {
    const retentionDays = await resolveEffectiveAuditRetentionDays(db)
    const deleted = await pruneAudit(db, retentionDays)
    if (Number.isFinite(retentionDays) && retentionDays > 0) {
      app.log.info(
        { retentionDays, deletedAuditRows: deleted },
        'pruned audit events older than the retention window',
      )
    }
  } catch (err) {
    app.log.error(err, 'audit retention pass failed; continuing startup')
  }
}

let shuttingDown = false

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  app.log.info({ signal }, 'shutting down')
  try {
    stopAuditRetentionScheduler()
  } catch (err) {
    app.log.error(err, 'error while stopping the audit retention scheduler')
  }
  try {
    stopUpgradeCheckScheduler()
  } catch (err) {
    app.log.error(err, 'error while stopping the upgrade check scheduler')
  }
  try {
    await app.close()
  } catch (err) {
    app.log.error(err, 'error while closing the server')
    exitCode = 1
  }
  try {
    await db.close()
  } catch (err) {
    app.log.error(err, 'error while closing the database')
    exitCode = 1
  }
  process.exit(exitCode)
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal)
  })
}

try {
  await app.listen({ port: PORT, host: HOST })
  // Never log DATABASE_URL: postgres URLs commonly contain credentials.
  // Never log the certificate or key — only the fingerprint, so the operator
  // can compare it with `openssl x509 -fingerprint -sha256` before trusting
  // a self-signed certificate (see docs/tls-and-csrf.md).
  const scheme = tlsCredentials ? 'https' : 'http'
  // D-9b: plain HTTP on a non-loopback, non-tailnet interface exposes
  // credentials and session cookies in the clear. Warn loudly at startup
  // (the same assessment Settings → Instance shows); never refuse to
  // serve — the production invariant in deployment.ts already hard-fails
  // the one shape that must never run.
  const exposure = assessPlainHttpExposure({
    host: HOST,
    tlsEnabled: tlsCredentials !== null,
    trustProxy,
  })
  if (exposure.warning) {
    app.log.warn({ host: HOST }, `plain-HTTP exposure: ${exposure.warning}`)
  }
  app.log.info(
    {
      database: DATABASE_URL.startsWith('postgres') ? 'postgres' : 'pglite',
      ...(tlsCredentials ? { tlsFingerprintSha256: tlsCredentials.fingerprint } : {}),
    },
    `morehelm server listening on ${scheme}://${HOST}:${PORT}`,
  )
} catch (err) {
  app.log.error(err, 'failed to start the server')
  try {
    await db.close()
  } catch {
    /* ignore */
  }
  process.exit(1)
}
