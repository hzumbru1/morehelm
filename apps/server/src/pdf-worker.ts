/**
 * Worker-thread offload for PDFKit document/slide exports with bounded
 * concurrency and a hard timeout so CPU-intensive PDF generation can never
 * stall the Fastify HTTP event loop (e.g., `/api/health`) or hang indefinitely.
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { markdownToPdfDirect, slidesToPdfDirect } from './artifact-export.js'
import { HttpError } from './tenancy.js'

export type PdfExportKind = 'document' | 'slides'

export const PDF_WORKER_TIMEOUT_MS = 10_000
const MAX_CONCURRENT_PDF_WORKERS = 2

interface PdfWorkerInput {
  kind: PdfExportKind
  content: string
}

type PdfWorkerResponse =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; message: string }

let pdfWorkersInFlight = 0
const pdfWorkerWaiters: Array<() => void> = []

async function withPdfWorkerSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (pdfWorkersInFlight >= MAX_CONCURRENT_PDF_WORKERS) {
    await new Promise<void>((resolve) => pdfWorkerWaiters.push(resolve))
  } else {
    pdfWorkersInFlight += 1
  }
  try {
    return await fn()
  } finally {
    const next = pdfWorkerWaiters.shift()
    if (next) next()
    else pdfWorkersInFlight -= 1
  }
}

function resolveWorkerExecArgv(workerFilename: string): string[] {
  if (!workerFilename.endsWith('.ts')) return []

  // When running under `tsx` (production Docker, `npm start`, `npm run dev`),
  // carry forward its `--require` / `--import` loader flags cleanly without
  // forwarding CLI flags like `--eval` or `--watch`.
  const forwarded: string[] = []
  let hasTsxLoader = false
  for (let i = 0; i < process.execArgv.length; i += 1) {
    const arg = process.execArgv[i]!
    if ((arg === '--import' || arg === '--require' || arg === '-r') && i + 1 < process.execArgv.length) {
      const value = process.execArgv[i + 1]!
      if (value.includes('tsx')) {
        forwarded.push(arg, value)
        if (arg === '--import') hasTsxLoader = true
      }
      i += 1
    } else if (arg.startsWith('--import=') && arg.includes('tsx')) {
      forwarded.push(arg)
      hasTsxLoader = true
    } else if (arg.startsWith('--require=') && arg.includes('tsx')) {
      forwarded.push(arg)
    }
  }
  if (hasTsxLoader) return forwarded

  // Under Vitest (or plain Node on .ts), resolve the local tsx ESM loader.
  try {
    const req = createRequire(workerFilename)
    const tsxLoaderPath = req.resolve('tsx')
    return ['--import', pathToFileURL(tsxLoaderPath).href]
  } catch {
    return forwarded
  }
}

/**
 * Render a document or slide deck PDF inside a dedicated Node `worker_threads`
 * worker with a bounded concurrency slot and a hard timeout (default 10s).
 * Terminates the worker cleanly and throws HTTP 504 on timeout.
 */
export function renderPdfInWorker(
  kind: PdfExportKind,
  content: string,
  options: { timeoutMs?: number } = {},
): Promise<Buffer> {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : PDF_WORKER_TIMEOUT_MS

  return withPdfWorkerSlot(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        const workerFilename = import.meta.filename
        const execArgv = resolveWorkerExecArgv(workerFilename)
        const worker = new Worker(workerFilename, {
          workerData: { kind, content } satisfies PdfWorkerInput,
          execArgv,
        })

        let settled = false
        const finish = (err: unknown, buf?: Buffer) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          worker.removeAllListeners()
          if (err) {
            reject(err)
          } else {
            resolve(buf!)
          }
        }

        const timer = setTimeout(() => {
          void worker.terminate().catch(() => undefined)
          finish(new HttpError(504, 'PDF export timed out'))
        }, timeoutMs)
        timer.unref?.()

        worker.once('message', (msg: PdfWorkerResponse) => {
          if (msg && msg.ok && msg.bytes instanceof Uint8Array) {
            finish(null, Buffer.from(msg.bytes.buffer, msg.bytes.byteOffset, msg.bytes.byteLength))
          } else {
            finish(new Error(msg && !msg.ok ? msg.message : 'PDF worker returned invalid output'))
          }
        })

        worker.once('error', (err) => {
          finish(err)
        })

        worker.once('exit', (code) => {
          if (!settled) {
            finish(new Error(`PDF worker exited unexpectedly with code ${code}`))
          }
        })
      }),
  )
}

if (!isMainThread && parentPort) {
  const port = parentPort
  const data = workerData as PdfWorkerInput | undefined
  void (async () => {
    try {
      if (!data || (data.kind !== 'document' && data.kind !== 'slides') || typeof data.content !== 'string') {
        port.postMessage({ ok: false, message: 'invalid PDF worker input' } satisfies PdfWorkerResponse)
        return
      }
      const pdf =
        data.kind === 'slides'
          ? await slidesToPdfDirect(data.content)
          : await markdownToPdfDirect(data.content)
      const arrayBuf = new ArrayBuffer(pdf.byteLength)
      const bytes = new Uint8Array(arrayBuf)
      bytes.set(pdf)
      port.postMessage({ ok: true, bytes } satisfies PdfWorkerResponse, [arrayBuf])
    } catch (err) {
      port.postMessage({
        ok: false,
        message: err instanceof Error ? err.message : 'PDF generation failed',
      } satisfies PdfWorkerResponse)
    }
  })()
}
