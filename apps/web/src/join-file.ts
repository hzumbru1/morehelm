/** The `morehelm-join.json` the installers read (`--join-file` / `-JoinFile`). */

export interface JoinFileInput {
  hubUrl: string
  enrollmentKey: string
  expiresAt: string
  cfAccessClientId?: string
  cfAccessClientSecret?: string
}

const cleanHub = (hubUrl: string): string => hubUrl.trim().replace(/\/+$/, '')

export function buildJoinFile(input: JoinFileInput): string {
  const id = input.cfAccessClientId?.trim()
  const secret = input.cfAccessClientSecret?.trim()
  return `${JSON.stringify(
    {
      version: 1,
      hubUrl: cleanHub(input.hubUrl),
      enrollmentKey: input.enrollmentKey,
      expiresAt: input.expiresAt,
      ...(id && secret ? { cfAccessClientId: id, cfAccessClientSecret: secret } : {}),
    },
    null,
    2,
  )}\n`
}

// The same address rules the installers enforce.
const HUB = /^https?:\/\/(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(:[0-9]+)?$/
const PLAIN_HTTP_OK =
  /^(localhost|127\.0\.0\.1|\[::1\]|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+|[A-Za-z0-9.-]+\.ts\.net)$/

/** Why the installers would refuse this hub address, or null when they accept it. */
export function joinHubProblem(hubUrl: string): string | null {
  const match = HUB.exec(cleanHub(hubUrl))
  if (!match) return 'Enter the hub address only, like https://hub.example.com.'
  if (cleanHub(hubUrl).startsWith('http://') && !PLAIN_HTTP_OK.test(match[1]!)) {
    return 'Use https://. Plain http only works for this computer or a Tailscale address.'
  }
  return null
}

export type EnrollmentKeyState = 'active' | 'used up' | 'expired' | 'revoked'

export function keyState(
  key: { expiresAt: string; uses: number; maxUses: number; revokedAt?: string },
  now: number = Date.now(),
): EnrollmentKeyState {
  if (key.revokedAt) return 'revoked'
  if (Date.parse(key.expiresAt) <= now) return 'expired'
  return key.uses >= key.maxUses ? 'used up' : 'active'
}
