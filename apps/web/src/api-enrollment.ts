/** Reusable enrollment keys (`/api/devices/enrollment-keys`). */
import { request } from './api.js'

export interface EnrollmentKey {
  id: string
  name: string
  createdAt: string
  expiresAt: string
  maxUses: number
  uses: number
  revokedAt?: string
}

export interface CreatedEnrollmentKey {
  id: string
  key: string
  expiresAt: string
  maxUses: number
}

const PATH = '/api/devices/enrollment-keys'

export const listEnrollmentKeys = (): Promise<{ keys: EnrollmentKey[] }> => request(PATH)

export const createEnrollmentKey = (input: {
  name: string
  expiresInHours: number
  maxUses: number
  password?: string
  totpCode?: string
}): Promise<CreatedEnrollmentKey> => request(PATH, { method: 'POST', body: JSON.stringify(input) })

export const revokeEnrollmentKey = (id: string): Promise<unknown> =>
  request(`${PATH}/${encodeURIComponent(id)}`, { method: 'DELETE' })
