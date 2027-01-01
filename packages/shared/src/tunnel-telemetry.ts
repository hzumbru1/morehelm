/**
 * Honest outbound-tunnel telemetry exposed on `Device.tunnelTelemetry` for
 * `transport === 'tunnel'` devices so the Devices view can explain when and
 * why a tunnel dropped, when the last heartbeat arrived, and what client
 * version/platform is connected.
 */
export interface DeviceTunnelTelemetry {
  /** Whether the tunnel WebSocket is live right now. */
  connected: boolean
  /** ISO-8601 timestamp of the most recent successful tunnel connection. */
  lastConnectedAt: string | null
  /** ISO-8601 timestamp of the most recent disconnect (null if never disconnected since hub start). */
  lastDisconnectedAt: string | null
  /** WebSocket close code of the most recent disconnect (e.g. 1001, 1006, 4003, 4004). */
  lastDisconnectCode: number | null
  /** Raw or normalized close reason from the most recent disconnect (e.g. "hub restarted", "heartbeat timeout"). */
  lastDisconnectReason: string | null
  /** ISO-8601 timestamp of the most recent ping/pong heartbeat or hello frame. */
  lastHeartbeatAt: string | null
  /** Client OS platform reported in `hello` (e.g. "win32", "darwin", "linux"). */
  platform: string | null
  /** Client hostname reported in `hello`. */
  hostname: string | null
  /** Negotiated tunnel protocol version (1 = legacy, 2 = loopback model channel). */
  protocolVersion: number | null
  /** Tunnel client version string reported in `hello` (e.g. "2.0.0"). */
  clientVersion: string | null
  /** Whether the currently connected tunnel client supports the loopback model channel. */
  supportsLoopbackModels: boolean
}
