/**
 * Runs the Windows file-operation and MCP launcher scripts in real Windows
 * PowerShell. Reading the script text cannot show exit codes or junction handling.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as ops from '../src/device/file-ops-shell.js'
import { buildDeviceMcpCommand } from '../src/mcp-check.js'

function run(line: string, env: Record<string, string>, input = '') {
  const [bin = '', ...args] = line.split(' ')
  return spawnSync(bin, args, { encoding: 'utf8', env: { ...process.env, ...env }, input })
}

describe.skipIf(process.platform !== 'win32')('Windows device scripts in real PowerShell', () => {
  let dir = ''
  beforeAll(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mh-winops-')))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('lets an upload through when the destination does not exist yet', () => {
    const res = run(ops.buildSymlinkCheckCommand(true), { MH_TARGET: join(dir, 'new.txt') })
    expect(res.status, res.stderr).toBe(0)
    writeFileSync(join(dir, 'old.txt'), 'x')
    expect(run(ops.buildSymlinkCheckCommand(true), { MH_TARGET: join(dir, 'old.txt') }).status).toBe(0)
    const target = run(ops.buildSandboxTargetCheckCommand(true), { MH_TARGET: join(dir, 'old.txt') })
    expect(target.status, target.stderr).toBe(0)
    expect(target.stdout.trim().toLowerCase()).toBe(join(dir, 'old.txt').toLowerCase())
  })

  it('makes and renames folders and reports conflicts', () => {
    const a = join(dir, 'a [1] & $x')
    const b = join(dir, 'b')
    const made = run(ops.buildMkdirCommand(true), { MH_TARGET: a })
    expect(made.status, made.stderr).toBe(0)
    expect(existsSync(a)).toBe(true)
    expect(run(ops.buildMkdirCommand(true), { MH_TARGET: a }).status).toBe(17)
    const moved = run(ops.buildRenameCommand(true), { MH_SRC: a, MH_DST: b })
    expect(moved.status, moved.stderr).toBe(0)
    expect(existsSync(b)).toBe(true)
    expect(run(ops.buildRenameCommand(true), { MH_SRC: a, MH_DST: b }).status).toBe(44)
  })

  it('resolves a junction to where it points and never deletes through it', () => {
    const outside = join(dir, 'outside')
    const root = join(dir, 'root')
    const sub = join(root, 'sub')
    mkdirSync(outside)
    mkdirSync(join(sub, 'deep'), { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'keep')
    symlinkSync(outside, join(sub, 'link'), 'junction')

    const res = run(ops.buildSandboxDirResolveCommand(true), { MH_ROOT: root, MH_DIR: join(sub, 'link') })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout.trim().split(/\r?\n/).map((l) => l.toLowerCase())).toEqual([root.toLowerCase(), outside.toLowerCase()])

    const del = run(ops.buildRecursiveDeleteCommand(true), { MH_TARGET: sub })
    expect(del.status, del.stderr).toBe(0)
    expect(existsSync(sub)).toBe(false)
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
  })

  const echo = "let i='';process.stdin.on('data',(d)=>i+=d).on('end',()=>console.log(JSON.stringify({a:process.argv.slice(2),i})))"

  it('passes MCP arguments and stdin to a program and a .cmd shim', () => {
    const script = join(dir, 'echo.js')
    const shim = join(dir, 'shim.cmd')
    writeFileSync(script, echo)
    writeFileSync(shim, `@"${process.execPath}" "${script}" %*\r\n`)
    for (const [argv, values] of [
      [[process.execPath, script], ['say "hi"', 'a b', '']],
      [[shim], ['a b', 'plain']],
    ] as const) {
      const built = buildDeviceMcpCommand([...argv, ...values], {}, true)
      const res = run(built.command, built.env, 'ping')
      expect(res.status, res.stderr).toBe(0)
      expect(JSON.parse(res.stdout.trim())).toEqual({ a: values, i: 'ping' })
    }
  })

  it('keeps an MCP command with many arguments under the cmd.exe line limit', () => {
    const built = buildDeviceMcpCommand(['npx', ...Array<string>(30).fill('x')], {}, true)
    expect(built.command.length).toBeLessThan(8191)
  })
})
