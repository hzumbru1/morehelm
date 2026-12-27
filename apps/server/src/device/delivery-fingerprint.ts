/**
 * How the hub remembers what it wrote into a device's OpenCode config
 * (provider keys, MCP servers, local models) without storing it.
 *
 * The delivered text can hold a short key somebody made up, so the stored
 * value is keyed with `INSTANCE_SECRET_KEY`: a copy of the database alone
 * is not enough to guess it. It is an HMAC over the text's SHA-256, which
 * lets the plain SHA-256 values older versions stored be upgraded in place.
 */
import { createHash, createHmac } from 'node:crypto'
import type { Db } from '../db.js'
import { resolveInstanceSecretKey } from '../settings.js'

const PREFIX = 'hmac:'
const PLAIN_HASH = /^[0-9a-f]{64}$/

/** Key a plain hash. Unchanged when it is already keyed or the hub has no key. */
function keyed(stored: string): string {
  if (stored.includes('+')) return stored.split('+').map(keyed).join('+')
  const key = PLAIN_HASH.test(stored) ? resolveInstanceSecretKey() : null
  if (!key) return stored
  return PREFIX + createHmac('sha256', key).update(`delivery-fingerprint:v1:${stored}`).digest('hex')
}

/** The value to store for a delivered text. */
export function deliveryFingerprint(text: string): string {
  return keyed(createHash('sha256').update(text, 'utf8').digest('hex'))
}

/** Whether `text` is what was delivered; also reads values older versions stored. */
export function matchesDeliveryFingerprint(text: string, stored: string | null): boolean {
  if (stored === null) return false
  const [settings, ...onDevice] = keyed(stored).split('+')
  return (onDevice.length > 0 ? onDevice : [settings]).includes(deliveryFingerprint(text))
}

/**
 * A model entry on a computer can differ from the one built from the hub's
 * settings, because the hub later fills in the context sizes. Such a row
 * stores `<entry from the settings>+<entry before the last write>+<entry
 * after it>`: this returns the first, {@link matchesDeliveryFingerprint}
 * accepts either of the others, since a write whose answer got lost may or
 * may not have happened.
 */
export function deliveredSettingsFingerprint(stored: string): string {
  return keyed(stored).split('+')[0] ?? stored
}

/** Key the plain hashes older versions stored. Runs with every migration; keyed rows are left alone. */
export async function upgradeDeliveryFingerprints(db: Db): Promise<void> {
  if (!resolveInstanceSecretKey()) return
  const keys = await db.all<{ stored: string }>(
    `SELECT DISTINCT secret_sha256 AS stored FROM device_provider_credentials
      WHERE secret_sha256 NOT LIKE 'hmac:%'`,
  )
  for (const { stored } of keys) {
    await db.run('UPDATE device_provider_credentials SET secret_sha256 = $1 WHERE secret_sha256 = $2', [
      keyed(stored),
      stored,
    ])
  }
  const servers = await db.all<{ stored: string }>(
    `SELECT DISTINCT config_sha256 AS stored FROM device_mcp_servers
      WHERE config_sha256 NOT LIKE 'hmac:%'`,
  )
  for (const { stored } of servers) {
    await db.run('UPDATE device_mcp_servers SET config_sha256 = $1 WHERE config_sha256 = $2', [
      keyed(stored),
      stored,
    ])
  }
  const models = await db.all<{ stored: string }>(
    `SELECT DISTINCT delivered_sha256 AS stored FROM device_local_providers
      WHERE delivered_sha256 NOT LIKE 'hmac:%'`,
  )
  for (const { stored } of models) {
    await db.run('UPDATE device_local_providers SET delivered_sha256 = $1 WHERE delivered_sha256 = $2', [
      keyed(stored),
      stored,
    ])
  }
}
