import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const DOCTOR_PATH = fileURLToPath(new URL('../../../scripts/doctor.mjs', import.meta.url))

describe('deployment doctor CLI (scripts/doctor.mjs)', () => {
  it('fails with exit code 1 when INSTANCE_SECRET_KEY is missing and passes when valid config is provided', async () => {
    // 1. Missing INSTANCE_SECRET_KEY fails
    let failedExitCode = 0
    let failedStdout = ''
    try {
      await execFileAsync(process.execPath, [DOCTOR_PATH, '--json'], {
        env: { PATH: process.env.PATH ?? '' },
      })
    } catch (err) {
      const e = err as { code?: number; stdout?: string }
      failedExitCode = e.code ?? 1
      failedStdout = e.stdout ?? ''
    }
    expect(failedExitCode).toBe(1)
    const badReport = JSON.parse(failedStdout) as {
      ok: boolean
      checks: Array<{ id: string; status: string }>
    }
    expect(badReport.ok).toBe(false)
    expect(badReport.checks.find((c) => c.id === 'instance_secret_key')?.status).toBe('error')

    // 2. Valid 32-byte hex key + Postgres URL + HTTPS PUBLIC_URL passes
    const good = await execFileAsync(process.execPath, [DOCTOR_PATH, '--json'], {
      env: {
        PATH: process.env.PATH ?? '',
        INSTANCE_SECRET_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        DATABASE_URL: 'postgres://overseeker:secret@postgres:5432/overseeker',
        PUBLIC_URL: 'https://overseeker.example.com',
        OVERSEEKER_ALLOW_LOCAL_TERMINAL: '0',
      },
    })
    const goodReport = JSON.parse(good.stdout) as {
      ok: boolean
      errors: number
      checks: Array<{ id: string; status: string }>
    }
    expect(goodReport.ok).toBe(true)
    expect(goodReport.errors).toBe(0)
    expect(goodReport.checks.find((c) => c.id === 'instance_secret_key')?.status).toBe('ok')
    expect(goodReport.checks.find((c) => c.id === 'legal_files')?.status).toBe('ok')
  })
})
