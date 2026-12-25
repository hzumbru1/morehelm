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
  return stored !== null && deliveryFingerprint(text) === keyed(stored)
}

/** Key the plain hashes older versions stored. Runs with every migration; keyed rows are left alone. */
export async function upgradeDeliveryFingerprints(db: Db): Promise<void> {
  if (!resolveInstanceSecretKey()) return
  for (const [table, column] of [
    ['device_provider_credentials', 'secret_sha256'],
    ['device_mcp_servers', 'config_sha256'],
    ['device_local_providers', 'delivered_sha256'],
  ]) {
    const rows = await db.all<{ stored: string }>(
      `SELECT DISTINCT ${column} AS stored FROM ${table} WHERE ${column} NOT LIKE '${PREFIX}%'`,
    )
    for (const { stored } of rows) {
      await db.run(`UPDATE ${table} SET ${column} = $1 WHERE ${column} = $2`, [keyed(stored), stored])
    }
  }
}
