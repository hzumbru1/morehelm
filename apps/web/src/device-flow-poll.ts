export interface DeviceFlowPoll {
  status: 'pending' | 'connected' | 'denied' | 'expired'
  interval?: number
}

/**
 * One poll of a GitHub device sign-in. A network drop, a proxy's own error page or a
 * rate limit says nothing about the sign-in, so those count as still pending; only an
 * answer from the hub itself ends it.
 */
export async function pollDeviceFlow(send: () => Promise<Response>): Promise<DeviceFlowPoll> {
  let res: Response
  try {
    res = await send()
  } catch {
    return { status: 'pending' }
  }
  const data = (await res.json().catch(() => ({}))) as Partial<DeviceFlowPoll> & {
    error?: string
    message?: string
  }
  if (!res.ok) {
    const reason = data.error ?? data.message
    if (res.status === 429 || (res.status >= 500 && !reason)) return { status: 'pending' }
    throw new Error(reason ?? `Poll failed (${res.status})`)
  }
  return {
    status: data.status ?? 'pending',
    ...(typeof data.interval === 'number' ? { interval: data.interval } : {}),
  }
}
