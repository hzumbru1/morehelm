/** Calls behind the code tools. */
import type { GitCompare, GitRefs } from '@morehelm/shared'
import { request } from './api.js'

const device = (id: string) => `/api/devices/${encodeURIComponent(id)}`

export function saveDeviceFile(
  deviceId: string,
  input: { path: string; content: string; version: string },
): Promise<{ version: string }> {
  return request(`${device(deviceId)}/files/content`, { method: 'PUT', body: JSON.stringify(input) })
}

const query = (params: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => Boolean(e[1]))).toString()

export function getGitRefs(deviceId: string, path?: string): Promise<GitRefs> {
  return request(`${device(deviceId)}/git/refs?${query({ path })}`)
}

export function getGitCompare(
  deviceId: string,
  opts: { path?: string; base?: string; commit?: string },
): Promise<GitCompare> {
  return request(`${device(deviceId)}/git/compare?${query(opts)}`)
}

export function switchGitBranch(
  deviceId: string,
  input: { path?: string; name: string; create?: boolean },
): Promise<{ ok: true }> {
  return request(`${device(deviceId)}/git/branch`, { method: 'POST', body: JSON.stringify(input) })
}

export function writeCommitMessage(conversationId: string, stageAll: boolean): Promise<{ message: string }> {
  return request(`/api/conversations/${encodeURIComponent(conversationId)}/commit-message`, {
    method: 'POST',
    body: JSON.stringify({ stageAll }),
  })
}
