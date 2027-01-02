import { describe, expect, it } from 'vitest'
import {
  assertSafeUnsandboxedRecursiveDelete,
  buildMkdirCommand,
  buildRecursiveDeleteCommand,
  buildRenameCommand,
  buildSandboxDirResolveCommand,
  buildSandboxTargetCheckCommand,
  buildSymlinkCheckCommand,
  isCanonicalInsideRoot,
  normalizeCanonicalPath,
} from '../src/device/file-ops-shell.js'
import { buildDeviceMcpCommand } from '../src/mcp-check.js'

function decodeEncodedCommand(cmdLine: string): string {
  const m = /-EncodedCommand\s+([A-Za-z0-9+/=]+)/.exec(cmdLine)
  expect(m).not.toBeNull()
  return Buffer.from(m![1]!, 'base64').toString('utf16le')
}

describe('Pre-release known-issue fixes', () => {
  describe('assertSafeUnsandboxedRecursiveDelete', () => {
    it('blocks top-level directories, user home directories, and system trees on POSIX and Windows', () => {
      const blocked = [
        '/Users',
        '/Users/alice',
        '/Users/alice/../alice',
        '/Users/alice/.',
        '/home',
        '/home/alice',
        '/etc/ssh',
        '/usr/local',
        '/System/Library',
        '/var/log',
        'C:\\Users',
        'C:\\Users\\alice',
        'C:\\Users\\alice\\..\\alice',
        'C:\\Windows',
        'C:\\Windows\\System32',
        'C:\\Program Files\\MoreHelm',
        'C:\\ProgramData\\App',
      ]
      for (const path of blocked) {
        expect(() => assertSafeUnsandboxedRecursiveDelete(path), `expected ${path} to be blocked`).toThrow()
      }
      // Drive-less POSIX paths targeting a Windows device must be rejected.
      expect(() => assertSafeUnsandboxedRecursiveDelete('/Windows/System32', true)).toThrow()
      expect(() => assertSafeUnsandboxedRecursiveDelete('/Users/alice/projects/tmp', true)).toThrow()
    })

    it('allows deeper user workspace subdirectories on POSIX and Windows', () => {
      const allowed = [
        '/Users/alice/projects/tmp',
        '/home/alice/work/old-build',
        'C:\\Users\\alice\\projects\\tmp',
        'D:\\builds\\artifact-cache',
      ]
      for (const path of allowed) {
        expect(() => assertSafeUnsandboxedRecursiveDelete(path), `expected ${path} to be allowed`).not.toThrow()
      }
    })
  })

  describe('unsandboxed delete on folders that hold user data', () => {
    it('allows projects on external drives and under /root, but not the drive itself', () => {
      for (const path of ['/Volumes/Work/project/old-build', '/root/project/old-build', '/opt/team/app/cache', '/var/www/site/cache']) {
        expect(() => assertSafeUnsandboxedRecursiveDelete(path), `expected ${path} to be allowed`).not.toThrow()
      }
      for (const path of ['/Volumes/Work', '/root', '/opt/team', '/var/lib', '/private/etc', '/private/etc/ssh']) {
        expect(() => assertSafeUnsandboxedRecursiveDelete(path), `expected ${path} to be blocked`).toThrow()
      }
    })
  })

  describe('Windows file-ops shell builders', () => {
    it('emits UTF-16LE PowerShell scripts using $env:MH_* for mkdir, rename, delete, symlink, and sandbox resolve', () => {
      const mkdirPs = decodeEncodedCommand(buildMkdirCommand(true))
      expect(mkdirPs).toContain('New-Item -ItemType Directory -Path $env:MH_TARGET')
      expect(mkdirPs).not.toContain('mkdir --')

      const renamePs = decodeEncodedCommand(buildRenameCommand(true))
      expect(renamePs).toContain('Move-Item -LiteralPath $env:MH_SRC -Destination $env:MH_DST')
      expect(renamePs).not.toContain('mv --')

      const deletePs = decodeEncodedCommand(buildRecursiveDeleteCommand(true))
      expect(deletePs).toContain('function Remove-SafeTree')
      expect(deletePs).toContain('[System.IO.Directory]::Delete($item.FullName, $false)')
      expect(deletePs).not.toContain('Remove-Item -LiteralPath $env:MH_TARGET -Recurse')
      expect(deletePs).not.toContain('rm -rf')

      const symPs = decodeEncodedCommand(buildSymlinkCheckCommand(true))
      expect(symPs).toContain('ReparsePoint')
      expect(symPs).not.toContain('Test-Path')

      const dirPs = decodeEncodedCommand(buildSandboxDirResolveCommand(true))
      expect(dirPs).toContain('Resolve-Real $env:MH_ROOT')
      expect(dirPs).toContain('Resolve-Real $env:MH_DIR')
      expect(dirPs).toContain('for ($i = 0; $i -lt $parts.Length; $i++)')

      const targetPs = decodeEncodedCommand(buildSandboxTargetCheckCommand(true))
      expect(targetPs).toContain('Resolve-Real $env:MH_TARGET')

      expect(isCanonicalInsideRoot(normalizeCanonicalPath('C:\\Work\\Sub\\File.txt', true), normalizeCanonicalPath('c:\\work', true), true)).toBe(true)
      expect(isCanonicalInsideRoot(normalizeCanonicalPath('C:\\Work2\\File.txt', true), normalizeCanonicalPath('C:\\Work', true), true)).toBe(false)
    })
  })

  describe('Windows MCP launcher embedded-quote preservation', () => {
    it('uses Invoke-Native ProcessStartInfo quoting for native Windows executables', () => {
      const built = buildDeviceMcpCommand(['tool.exe', '--query', 'say "hello world"'], {}, true)
      const ps = decodeEncodedCommand(built.command)
      expect(ps).toContain('function Invoke-Native')
      expect(ps).toContain('Invoke-Native $exe.Source $a')
      expect(ps).toContain('WildcardPattern')
      expect(ps).toContain(`-match '[\\r\\n&|<>^%"\`!]'`)
      expect(built.env.MH_MCP_A1).toBe('say "hello world"')
    })
  })
})
