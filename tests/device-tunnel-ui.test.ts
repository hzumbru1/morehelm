import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildPairNodeCommand,
  buildTunnelCredentialsCommand,
  defaultPairTransport,
  isHttpsTunnelHubUrl,
} from '../apps/web/src/device-tunnel-commands.ts'
import { deviceState } from '../apps/web/src/device-state.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('defaultPairTransport chooses tunnel for public HTTPS hubs and direct for HTTP/loopback', () => {
  assert.equal(defaultPairTransport('https://hub.example.com'), 'tunnel')
  assert.equal(defaultPairTransport('https://hub.example.com:8443/'), 'tunnel')
  assert.equal(defaultPairTransport('http://100.64.0.1:8787'), 'direct')
  assert.equal(defaultPairTransport('http://192.168.1.20:8787'), 'direct')
  assert.equal(defaultPairTransport('http://127.0.0.1:8787'), 'direct')
  assert.equal(defaultPairTransport('https://127.0.0.1:8787'), 'direct')
  assert.equal(defaultPairTransport('http://localhost:8787'), 'direct')
})

test('isHttpsTunnelHubUrl accepts HTTPS and loopback URLs, rejects plain HTTP LAN/tailnet', () => {
  assert.equal(isHttpsTunnelHubUrl('https://hub.example.com'), true)
  assert.equal(isHttpsTunnelHubUrl('http://127.0.0.1:8787'), true)
  assert.equal(isHttpsTunnelHubUrl('http://localhost:8787'), true)
  assert.equal(isHttpsTunnelHubUrl('http://100.64.0.1:8787'), false)
  assert.equal(isHttpsTunnelHubUrl('http://192.168.1.20:8787'), false)
  assert.equal(isHttpsTunnelHubUrl('not-a-url'), false)
})

test('buildPairNodeCommand generates quoted macOS/Linux and Windows commands with transport flag', () => {
  const unixTunnel = buildPairNodeCommand({
    os: 'unix',
    hubUrl: 'https://hub.example.com/',
    pairCode: 'PAIR-1234',
    transport: 'tunnel',
    sandboxChoice: 'workspace',
    sandboxRoot: "/srv/alice's work",
    sandboxNetwork: 'full',
  })
  assert.match(unixTunnel, /^curl -fsSL 'https:\/\/hub\.example\.com\/install\.sh' \| bash -s --/)
  assert.match(unixTunnel, /--mode node --hub 'https:\/\/hub\.example\.com' --pair-code 'PAIR-1234' --transport tunnel/)
  assert.match(unixTunnel, /--sandbox workspace --sandbox-network full --sandbox-root '\/srv\/alice'\\''s work'/)

  const winTunnel = buildPairNodeCommand({
    os: 'windows',
    hubUrl: 'https://hub.example.com/',
    pairCode: 'PAIR-1234',
    transport: 'tunnel',
    sandboxChoice: 'none',
  })
  assert.match(winTunnel, /^irm 'https:\/\/hub\.example\.com\/install\.ps1' -OutFile "\$env:TEMP\\morehelm-install\.ps1";/)
  assert.match(winTunnel, /-Mode node -Hub 'https:\/\/hub\.example\.com' -PairCode 'PAIR-1234' -Transport tunnel -Sandbox none/)

  const unixDirect = buildPairNodeCommand({
    os: 'unix',
    hubUrl: 'http://100.64.0.1:8787',
    pairCode: 'PAIR-9999',
    transport: 'direct',
    sandboxChoice: 'none',
  })
  assert.match(unixDirect, /--transport direct --sandbox none/)
})

test('buildTunnelCredentialsCommand generates migration/rotation commands with optional CF Access placeholders', () => {
  const unix = buildTunnelCredentialsCommand({
    os: 'unix',
    hubUrl: 'https://hub.example.com/',
    deviceId: 'dev_abc123',
    tunnelToken: 'tok_secret_value',
  })
  assert.match(unix, /--mode node --hub 'https:\/\/hub\.example\.com' --transport tunnel --device-id 'dev_abc123' --tunnel-token 'tok_secret_value'/)
  assert.doesNotMatch(unix, /CF_ACCESS_CLIENT_ID/)

  const unixCf = buildTunnelCredentialsCommand({
    os: 'unix',
    hubUrl: 'https://hub.example.com',
    deviceId: 'dev_abc123',
    tunnelToken: 'tok_secret_value',
    includeCfAccessPlaceholders: true,
  })
  assert.match(unixCf, /CF_ACCESS_CLIENT_ID='<client-id>'/)
  assert.match(unixCf, /CF_ACCESS_CLIENT_SECRET='<client-secret>'/)
  assert.match(unixCf, /CF-Access-Client-Id/)
  assert.match(unixCf, /CF-Access-Client-Secret/)

  const win = buildTunnelCredentialsCommand({
    os: 'windows',
    hubUrl: 'https://hub.example.com',
    deviceId: 'dev_abc123',
    tunnelToken: "tok'quote",
    includeCfAccessPlaceholders: true,
  })
  assert.match(win, /\$env:CF_ACCESS_CLIENT_ID = '<client-id>'/)
  assert.match(win, /\$env:CF_ACCESS_CLIENT_SECRET = '<client-secret>'/)
  assert.match(win, /-Transport tunnel -DeviceId 'dev_abc123' -TunnelToken 'tok''quote'/)
  assert.match(win, /-Headers @\{/)
})

test('deviceState gives tunnel-specific offline guidance without mentioning firewalls', () => {
  const tunnelOffline = deviceState({
    kind: 'open-terminal',
    status: 'offline',
    transport: 'tunnel',
    tunnelConnected: false,
  })
  assert.equal(tunnelOffline.dot, 'offline')
  assert.equal(tunnelOffline.label, 'Offline')
  assert.match(tunnelOffline.next, /outbound tunnel/i)
  assert.doesNotMatch(tunnelOffline.next, /firewall/i)

  const directOffline = deviceState({
    kind: 'open-terminal',
    status: 'offline',
    transport: 'direct',
  })
  assert.match(directOffline.next, /firewall/i)
})

test('DeviceTunnelModal, Devices.tsx, and api.ts meet Task 9 UI contract and primitive rules', () => {
  const modalPath = resolve(REPO_ROOT, 'apps/web/src/components/DeviceTunnelModal.tsx')
  assert.equal(existsSync(modalPath), true, 'DeviceTunnelModal.tsx must exist')
  const modalSource = readFileSync(modalPath, 'utf8')
  const modalLines = modalSource.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length
  assert.ok(modalLines <= 260, `DeviceTunnelModal.tsx is ${modalLines} lines (must be <= 260)`)
  assert.match(modalSource, /import\s+\{[^}]*\bDialog\b[^}]*\}\s+from\s+'\.\.\/ui\/index\.js'/)
  assert.doesNotMatch(modalSource, /modal-backdrop/)
  assert.doesNotMatch(modalSource, /role="dialog"/)
  assert.match(modalSource, /enableDeviceTunnel/)
  assert.match(modalSource, /rotateDeviceTunnelToken/)
  assert.match(modalSource, /setTunnelToken\(''\)/)

  const apiSource = readFileSync(resolve(REPO_ROOT, 'apps/web/src/api.ts'), 'utf8')
  assert.match(apiSource, /export function enableDeviceTunnel\(/)
  assert.match(apiSource, /\/enable-tunnel/)
  assert.match(apiSource, /export function rotateDeviceTunnelToken\(/)
  assert.match(apiSource, /\/rotate-tunnel-token/)

  const devicesSource = readFileSync(resolve(REPO_ROOT, 'apps/web/src/components/Devices.tsx'), 'utf8')
  assert.match(devicesSource, /DeviceTunnelModal/)
  assert.match(devicesSource, /PairNodeWizard/)
  assert.match(devicesSource, /Switch to Tunnel/)
  assert.match(devicesSource, /Rotate tunnel key/)
  assert.match(devicesSource, /device\.transport === 'tunnel'/)

  const pairSource = readFileSync(resolve(REPO_ROOT, 'apps/web/src/components/PairNodeWizard.tsx'), 'utf8')
  assert.match(pairSource, /defaultPairTransport/)
  assert.match(pairSource, /buildPairNodeCommand/)
  assert.match(pairSource, /pair-transport/)
})
