/**
 * Conversation-scoped Bearer token leases for hub-internal MCP servers and
 * shared-model proxies.
 *
 * Keeps `mcpSignature` and `envSignature` stable across follow-up turns of a
 * warm ACP session (avoiding cold session restarts and context resets on every
 * prompt) while active grants are still armed ONLY during an active run and
 * deleted (`revoke()`) the moment each turn ends.
 *
 * Any ACP pool invalidation epoch bump (conversation/device/user/org/global
 * disposal, offboarding, backup restore, or idle TTL expiry) rotates the lease
 * immediately to a fresh 256-bit cryptographic random token.
 */
import { randomBytes } from 'node:crypto'
import type { AcpCheckoutEpochs } from './session-pool.js'

const MAX_LEASE_ENTRIES = 500

export interface SessionGrantLeaseScope {
  orgId: string
  userId: string
  conversationId: string
  deviceId: string
  slot: string
  prefix?: string
}

interface LeaseEntry {
  token: string
  prefix: string
  epochs: AcpCheckoutEpochs
  lastUsedAt: number
}

function epochsEqual(a: AcpCheckoutEpochs, b: AcpCheckoutEpochs): boolean {
  return (
    a.global === b.global &&
    a.org === b.org &&
    a.user === b.user &&
    a.device === b.device &&
    a.conversation === b.conversation
  )
}

function leaseKey(scope: SessionGrantLeaseScope): string {
  return `${scope.orgId}\0${scope.userId}\0${scope.conversationId}\0${scope.deviceId}\0${scope.slot}`
}

/** Accept an optional leased token only when it has full entropy and expected prefix. */
export function acceptLeasedGrantToken(token: string | undefined, prefix = ''): string | null {
  if (typeof token !== 'string' || token.length < 32 || token.length > 256) return null
  if (prefix && !token.startsWith(prefix)) return null
  return token
}

export class SessionGrantLeaseStore {
  private readonly entries = new Map<string, LeaseEntry>()

  lease(
    scope: SessionGrantLeaseScope,
    currentEpochs: AcpCheckoutEpochs,
    nowMs: number,
    idleTtlMs: number,
  ): string {
    const key = leaseKey(scope)
    const prefix = scope.prefix ?? ''
    const existing = this.entries.get(key)
    if (
      existing &&
      existing.prefix === prefix &&
      epochsEqual(existing.epochs, currentEpochs) &&
      (idleTtlMs <= 0 || nowMs - existing.lastUsedAt < idleTtlMs)
    ) {
      existing.lastUsedAt = nowMs
      this.entries.delete(key)
      this.entries.set(key, existing)
      return existing.token
    }

    const token = prefix
      ? `${prefix}${randomBytes(32).toString('hex')}`
      : randomBytes(32).toString('base64url')
    this.entries.delete(key)
    this.entries.set(key, {
      token,
      prefix,
      epochs: { ...currentEpochs },
      lastUsedAt: nowMs,
    })
    while (this.entries.size > MAX_LEASE_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    return token
  }

  clear(): void {
    this.entries.clear()
  }
}
