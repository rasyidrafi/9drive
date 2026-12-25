import { maxImageBytes, maxVideoBytes, savesEnough } from '../compression/policy.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  CompressionWorkerError,
  outputMimeForTask,
  type CompressionJob,
  type CompressionOutputDeclaration,
  type CompressionOutputSession,
  type CompressionSkipReason,
  type CompressionTask,
} from './client.js'
import { compressImage } from './image.js'
import { compressVideo } from './video.js'

export type CompressionEngineResult = 'encoded' | 'unsupported' | 'insufficient'
export type CompressionEngine = (input: string, output: string, signal: AbortSignal) => Promise<CompressionEngineResult>

export interface CompressionWorkerClientLike {
  heartbeat(tasks: CompressionTask[], signal: AbortSignal): Promise<void>
  claim(signal: AbortSignal): Promise<CompressionJob | null>
  renew(job: CompressionJob, signal: AbortSignal): Promise<void>
  downloadInput(job: CompressionJob, destination: string, signal: AbortSignal): Promise<void>
  skip(job: CompressionJob, reason: CompressionSkipReason, signal: AbortSignal): Promise<void>
  fail(job: CompressionJob, signal: AbortSignal): Promise<void>
  openOutput(job: CompressionJob, declaration: CompressionOutputDeclaration, signal: AbortSignal): Promise<CompressionOutputSession>
  putOutput(job: CompressionJob, chunk: Buffer, start: number, total: number,
    mimeType: CompressionOutputDeclaration['mimeType'], signal: AbortSignal): Promise<number>
  uploadOutput(job: CompressionJob, filePath: string, declaration: CompressionOutputDeclaration, signal: AbortSignal): Promise<void>
  complete(job: CompressionJob, signal: AbortSignal): Promise<void>
}

export interface CompressionEngines {
  image?: CompressionEngine
  video?: CompressionEngine
}

export interface CompressionWorkerTiming {
  heartbeatMs?: number
  idlePollMs?: number
  errorPollMs?: number
  renewIntervalMs?: number
  failTimeoutMs?: number
}

export interface CompressionRunnerOptions extends CompressionWorkerTiming {
  /** Tasks to advertise and process; defaults to image compression only. */
  tasks?: CompressionTask[]
  engines?: CompressionEngines
  /** Private parent directory for per-job temporary files. */
  workRoot?: string
}

const DEFAULT_HEARTBEAT_MS = 15_000
const DEFAULT_IDLE_POLL_MS = 2_000
const DEFAULT_ERROR_POLL_MS = 5_000
const DEFAULT_RENEW_INTERVAL_MS = 15_000
const DEFAULT_FAIL_TIMEOUT_MS = 15_000
const MAX_OUTPUT_SIZE = 999_999_999_999_999_999n

const defaultEngines: CompressionEngines = { image: compressImage, video: compressVideo }

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return sleep(ms, undefined, { signal }).then(() => undefined, () => undefined)
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (run: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      run()
    }
    const onAbort = () => finish(() => reject(new CompressionWorkerError('LEASE_LOST')))
    if (signal.aborted) {
      onAbort()
      promise.catch(() => undefined)
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(value => finish(() => resolve(value)), error => finish(() => reject(error)))
  })
}

function engineFor(task: CompressionTask, engines: CompressionEngines): CompressionEngine | undefined {
  return task === 'image.compress' ? engines.image : task === 'video.compress' ? engines.video : undefined
}

function taskForJob(job: CompressionJob): CompressionTask {
  if (job.task === 'image.compress' || job.task === 'video.compress') return job.task
  throw new CompressionWorkerError('INVALID_JOB')
}

async function hashFile(path: string, expectedSize: bigint, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  let bytes = 0n
  const stream = createReadStream(path)
  try {
    for await (const chunk of stream) {
      if (signal.aborted) throw new CompressionWorkerError('LEASE_LOST')
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      bytes += BigInt(buffer.length)
      if (bytes > expectedSize) throw new CompressionWorkerError('INVALID_OUTPUT')
      hash.update(buffer)
    }
  } catch (error) {
    stream.destroy()
    if (error instanceof CompressionWorkerError) throw error
    throw new CompressionWorkerError('INVALID_OUTPUT')
  } finally {
    stream.destroy()
  }
  if (bytes !== expectedSize) throw new CompressionWorkerError('INVALID_OUTPUT')
  return hash.digest('hex')
}

/**
 * Process a single claimed job. Lease renewal fences every stage; loss of the
 * lease or shutdown cancels local work, removes the private job directory and
 * never reports a result, skip or failure. Engine errors report fail once and
 * let the scheduler perform its bounded retry.
 */
export async function processCompressionJob(
  client: CompressionWorkerClientLike,
  job: CompressionJob,
  shutdown: AbortSignal,
  options: CompressionRunnerOptions = {},
): Promise<void> {
  const task = taskForJob(job)
  const engines = options.engines ?? defaultEngines
  const engine = engineFor(task, engines)
  const leaseLost = new AbortController()
  const stopRenewal = new AbortController()
  const workSignal = AbortSignal.any([shutdown, leaseLost.signal])
  const renewSignal = AbortSignal.any([workSignal, stopRenewal.signal])

  const renewal = (async () => {
    try {
      while (!renewSignal.aborted) {
        await delay(options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS, renewSignal)
        if (renewSignal.aborted) return
        await raceAbort(client.renew(job, renewSignal), renewSignal)
      }
    } catch {
      // An uncertain or revoked renewal cannot authorize publication.
      if (!renewSignal.aborted) leaseLost.abort()
    }
  })()

  let directory: string | undefined
  try {
    if (workSignal.aborted) return
    if (!engine || BigInt(job.sizeBytes) > (task === 'image.compress' ? maxImageBytes : maxVideoBytes)) {
      await client.skip(job, 'unsupported', workSignal).catch(() => undefined)
      return
    }

    directory = await mkdtemp(join(options.workRoot ?? tmpdir(), '9drive-compression-'))
    const input = join(directory, 'input')
    const output = join(directory, 'output')
    await client.downloadInput(job, input, workSignal)
    if (workSignal.aborted) return

    const result = await raceAbort(engine(input, output, workSignal), workSignal)
    if (workSignal.aborted) return

    if (result === 'unsupported' || result === 'insufficient') {
      await client.skip(job, result, workSignal).catch(() => undefined)
      return
    }
    if (result !== 'encoded') throw new CompressionWorkerError('INVALID_OUTPUT')

    const info = await lstat(output, { bigint: true })
    const original = BigInt(job.sizeBytes)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0n || info.size > MAX_OUTPUT_SIZE) {
      throw new CompressionWorkerError('INVALID_OUTPUT')
    }
    if (!savesEnough(original, info.size)) {
      await client.skip(job, 'insufficient', workSignal).catch(() => undefined)
      return
    }
    const sha256 = await hashFile(output, info.size, workSignal)
    if (workSignal.aborted) return
    const declaration: CompressionOutputDeclaration = {
      sizeBytes: info.size.toString(),
      mimeType: outputMimeForTask(task),
      sha256,
    }
    await client.uploadOutput(job, output, declaration, workSignal)
    if (workSignal.aborted) return
    await client.complete(job, workSignal)
  } catch (error) {
    if (workSignal.aborted || (error instanceof CompressionWorkerError && error.code === 'LEASE_LOST')) return
    if (shutdown.aborted) return
    const failSignal = AbortSignal.any([shutdown, AbortSignal.timeout(options.failTimeoutMs ?? DEFAULT_FAIL_TIMEOUT_MS)])
    await client.fail(job, failSignal).catch(() => undefined)
  } finally {
    stopRenewal.abort()
    await renewal
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
  }
}

/**
 * Run one single-capacity polling worker. Heartbeats advertise only the
 * configured tasks and capacity 1; one job is processed at a time so CPU,
 * memory, child processes and temporary disk stay bounded independently of
 * thumbnail and AI workers.
 */
export async function runCompressionWorker(
  client: CompressionWorkerClientLike,
  signal: AbortSignal,
  options: CompressionRunnerOptions = {},
): Promise<void> {
  const tasks: CompressionTask[] = [...new Set<CompressionTask>(options.tasks ?? ['image.compress'])]
  if (tasks.length === 0 || tasks.some(task => task !== 'image.compress' && task !== 'video.compress')) {
    throw new CompressionWorkerError('INVALID_JOB')
  }
  const requested = options.engines ?? defaultEngines
  const engines: CompressionEngines = {}
  for (const task of tasks) {
    const engine = engineFor(task, requested)
    if (!engine) throw new CompressionWorkerError('INVALID_JOB')
    if (task === 'image.compress') engines.image = engine
    else engines.video = engine
  }

  const heartbeat = (async () => {
    while (!signal.aborted) {
      try {
        await raceAbort(client.heartbeat(tasks, signal), signal)
      } catch { /* transient; retry without logging response data */ }
      await delay(options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS, signal)
    }
  })()

  try {
    while (!signal.aborted) {
      let job: CompressionJob | null
      try {
        job = await raceAbort(client.claim(signal), signal)
      } catch {
        if (signal.aborted) break
        await delay(options.errorPollMs ?? DEFAULT_ERROR_POLL_MS, signal)
        continue
      }
      if (signal.aborted) break
      if (!job) {
        await delay(options.idlePollMs ?? DEFAULT_IDLE_POLL_MS, signal)
        continue
      }
      await processCompressionJob(client, job, signal, { ...options, engines })
    }
  } finally {
    await Promise.allSettled([heartbeat])
  }
}
