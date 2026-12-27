import { bestEffort } from './normalize.js'
import type { SkipDetail } from '../compression/skip.js'
import { acceptsOutput, type OutputMime, maxImageBytes, maxVideoBytes, savesEnough } from '../compression/policy.js'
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
import type { DownloadInputOptions, OpenOutputOptions, PutOutputOptions, SkipOptions, UploadOutputOptions } from './client-protocol.js'
import type { CompressionEngine } from './engine.js'

export type { CompressionEngine, CompressionEngineResult } from './engine.js'

export type CompressionWorkerClientLike = {
  heartbeat(tasks: CompressionTask[], signal: AbortSignal): Promise<void>
  claim(signal: AbortSignal): Promise<CompressionJob | null>
  renew(job: CompressionJob, signal: AbortSignal): Promise<void>
  downloadInput(options: DownloadInputOptions): Promise<void>
  skip(options: SkipOptions): Promise<void>
  fail(job: CompressionJob, signal: AbortSignal): Promise<void>
  openOutput(options: OpenOutputOptions): Promise<CompressionOutputSession>
  putOutput(options: PutOutputOptions): Promise<number>
  uploadOutput(options: UploadOutputOptions): Promise<void>
  complete(job: CompressionJob & { normalized?: boolean }, signal: AbortSignal): Promise<void>
}

export type CompressionEngines = {
  image?: CompressionEngine
  video?: CompressionEngine
}

export type CompressionWorkerTiming = {
  heartbeatMs?: number
  idlePollMs?: number
  errorPollMs?: number
  renewIntervalMs?: number
  failTimeoutMs?: number
}

export type CompressionRunnerOptions = CompressionWorkerTiming & {
  tasks?: CompressionTask[]
  engines?: CompressionEngines
  workRoot?: string
}

const DEFAULT_HEARTBEAT_MS = 15_000
const DEFAULT_IDLE_POLL_MS = 2_000
const DEFAULT_ERROR_POLL_MS = 5_000
const DEFAULT_RENEW_INTERVAL_MS = 15_000
const DEFAULT_FAIL_TIMEOUT_MS = 15_000
const MAX_OUTPUT_SIZE = 999_999_999_999_999_999n
const IMAGE_TASK = 'image.compress'
const VIDEO_TASK = 'video.compress'

const defaultEngines: CompressionEngines = { image: bestEffort('image'), video: bestEffort('video') }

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
    promise.then(value => finish(() => resolve(value)), (error: unknown) => finish(() => {
      reject(error instanceof Error ? error : new Error('Compression operation failed', { cause: error }))
    }))
  })
}

function engineFor(task: CompressionTask, engines: CompressionEngines): CompressionEngine | undefined {
  return task === IMAGE_TASK ? engines.image : engines.video
}

function parseTask(task: unknown): CompressionTask {
  if (task === IMAGE_TASK || task === VIDEO_TASK) return task
  throw new CompressionWorkerError('INVALID_JOB')
}

function assertLease(signal: AbortSignal): void {
  if (signal.aborted) throw new CompressionWorkerError('LEASE_LOST')
}

async function hashFile(path: string, { expectedSize, signal }: { expectedSize: bigint; signal: AbortSignal }): Promise<string> {
  const hash = createHash('sha256')
  let bytes = BigInt(0)
  const stream = createReadStream(path)
  try {
    for await (const chunk of stream) {
      assertLease(signal)
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      bytes += BigInt(buffer.length)
      if (bytes > expectedSize) throw new CompressionWorkerError('INVALID_OUTPUT')
      hash.update(buffer)
    }
  } catch (error) {
    if (error instanceof CompressionWorkerError) throw error
    throw new CompressionWorkerError('INVALID_OUTPUT')
  } finally {
    stream.destroy()
  }
  if (bytes !== expectedSize) throw new CompressionWorkerError('INVALID_OUTPUT')
  return hash.digest('hex')
}

type JobRun = { job: CompressionJob; signal: AbortSignal }
type EncodeJob = JobRun & { task: CompressionTask; engine: CompressionEngine; directory: string }

async function renewLease(client: CompressionWorkerClientLike, { job, signal, intervalMs, leaseLost }: JobRun & {
  intervalMs: number; leaseLost: AbortController
}): Promise<void> {
  try {
    for (;;) {
      await delay(intervalMs, signal)
      assertLease(signal)
      await raceAbort(client.renew(job, signal), signal)
    }
  } catch {
    // WHY: An uncertain or revoked renewal cannot authorize publication.
    if (!signal.aborted) leaseLost.abort()
  }
}

async function declareOutput(output: string, { job, mimeType, signal }: JobRun & { mimeType: OutputMime }): Promise<CompressionOutputDeclaration | null> {
  const info = await lstat(output, { bigint: true })
  if (!info.isFile() || info.size <= BigInt(0) || info.size > MAX_OUTPUT_SIZE) {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
  if (!savesEnough(BigInt(job.sizeBytes), info.size)) return null
  const sha256 = await hashFile(output, { expectedSize: info.size, signal })
  return { sizeBytes: info.size.toString(), mimeType, sha256 }
}

async function skipJob(client: CompressionWorkerClientLike, { job, signal, reason, detail }: JobRun & { reason: CompressionSkipReason; detail?: SkipDetail }): Promise<void> {
  assertLease(signal)
  await client.skip({ job, reason, signal, detail }).catch(() => undefined)
}

function engineOutput(task: CompressionTask, result: unknown): OutputMime {
  if (result === 'encoded') return outputMimeForTask(task)
  if (result !== null && typeof result === 'object' && 'normalized' in result && acceptsOutput(task, result.normalized)) return result.normalized
  throw new CompressionWorkerError('INVALID_OUTPUT')
}

async function encodeJob(client: CompressionWorkerClientLike, { job, task, engine, directory, signal }: EncodeJob): Promise<void> {
  const input = join(directory, 'input')
  const output = join(directory, 'output')
  await client.downloadInput({ job, destination: input, signal })
  assertLease(signal)

  // WHY: Engines reap their subprocess on abort. Keep the slot and scratch files until that finishes.
  let detail: SkipDetail | undefined
  const result: unknown = await engine(input, { output, signal, onSkip: code => { detail = code } })
  assertLease(signal)
  if (result === 'unsupported' || result === 'insufficient') return await skipJob(client, { job, signal, reason: result, detail })
  const mimeType = engineOutput(task, result)
  const declaration = await declareOutput(output, { job, mimeType, signal })
  assertLease(signal)
  if (declaration === null) return await skipJob(client, { job, signal, reason: 'insufficient' })
  await client.uploadOutput({ job, filePath: output, declaration, signal })
  assertLease(signal)
  await client.complete(result === 'encoded' ? job : { ...job, normalized: true }, signal)
}

async function reportFailure(client: CompressionWorkerClientLike, { job, signal, error, timeoutMs }: JobRun & {
  error: unknown; timeoutMs: number
}): Promise<void> {
  if (signal.aborted || (error instanceof CompressionWorkerError && error.code === 'LEASE_LOST')) return
  const failSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  await client.fail(job, failSignal).catch(() => undefined)
}

function exceedsInputBudget({ task, sizeBytes }: CompressionJob): boolean {
  return BigInt(sizeBytes) > (task === IMAGE_TASK ? maxImageBytes : maxVideoBytes)
}

export async function processCompressionJob(
  client: CompressionWorkerClientLike,
  { job, signal: shutdown, options = {} }: JobRun & { options?: CompressionRunnerOptions },
): Promise<void> {
  const task = parseTask(job.task)
  const engine = engineFor(task, options.engines ?? defaultEngines)
  const leaseLost = new AbortController()
  const stopRenewal = new AbortController()
  const workSignal = AbortSignal.any([shutdown, leaseLost.signal])
  const renewal = renewLease(client, {
    job, signal: AbortSignal.any([workSignal, stopRenewal.signal]), leaseLost,
    intervalMs: options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS,
  })

  let directory: string | undefined
  try {
    assertLease(workSignal)
    if (!engine || exceedsInputBudget(job)) {
      return await skipJob(client, { job, signal: workSignal, reason: 'unsupported', detail: 'INPUT_SIZE' })
    }

    directory = await mkdtemp(join(options.workRoot ?? tmpdir(), '9drive-compression-'))
    await encodeJob(client, { job, task, signal: workSignal, engine, directory })
  } catch (error) {
    await reportFailure(client, { job, signal: workSignal, error, timeoutMs: options.failTimeoutMs ?? DEFAULT_FAIL_TIMEOUT_MS })
  } finally {
    stopRenewal.abort()
    await renewal
    if (directory !== undefined) await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
  }
}

function selectEngines(tasks: CompressionTask[], requested: CompressionEngines): CompressionEngines {
  const engines: CompressionEngines = {}
  for (const task of tasks) {
    const engine = engineFor(task, requested)
    if (!engine) throw new CompressionWorkerError('INVALID_JOB')
    if (task === IMAGE_TASK) engines.image = engine
    else engines.video = engine
  }
  return engines
}

async function sendHeartbeats(client: CompressionWorkerClientLike, { tasks, signal, intervalMs }: {
  tasks: CompressionTask[]; signal: AbortSignal; intervalMs: number
}): Promise<void> {
  while (!signal.aborted) {
    await raceAbort(Promise.resolve().then(() => client.heartbeat(tasks, signal)), signal).catch(() => undefined)
    await delay(intervalMs, signal)
  }
}

async function pollJobs(client: CompressionWorkerClientLike, { signal, options }: { signal: AbortSignal; options: CompressionRunnerOptions }): Promise<void> {
  while (!signal.aborted) {
    let job: CompressionJob | null
    try {
      job = await raceAbort(client.claim(signal), signal)
      assertLease(signal)
    } catch {
      await delay(options.errorPollMs ?? DEFAULT_ERROR_POLL_MS, signal)
      continue
    }
    if (job === null) {
      await delay(options.idlePollMs ?? DEFAULT_IDLE_POLL_MS, signal)
      continue
    }
    await processCompressionJob(client, { job, signal, options })
  }
}

export async function runCompressionWorker(
  client: CompressionWorkerClientLike,
  { signal, ...options }: CompressionRunnerOptions & { signal: AbortSignal },
): Promise<void> {
  const tasks = [...new Set((options.tasks ?? [IMAGE_TASK]).map(parseTask))]
  if (tasks.length === 0) throw new CompressionWorkerError('INVALID_JOB')
  const engines = selectEngines(tasks, options.engines ?? defaultEngines)
  const heartbeat = sendHeartbeats(client, { tasks, signal, intervalMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS })
  try {
    await pollJobs(client, { signal, options: { ...options, engines } })
  } finally {
    await Promise.allSettled([heartbeat])
  }
}
