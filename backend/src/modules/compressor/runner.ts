import { bestEffort } from './normalize.js'
import { supportsCompression } from '../compression/capabilities.js'
import { createClip } from './review-clip.js'
import type { SkipDetail } from '../compression/skip.js'
import { acceptsOutput, type OutputMime, maxImageBytes, maxVideoBytes, savesEnough } from '../compression/policy.js'
import { acquireHostSlot, type HostSlotRelease } from '../workers/host-budget.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  CompressionWorkerError,
  isCompressionConcurrency,
  outputMimeForTask,
  type CompressionHeartbeatOptions,
  type CompressionJob,
  type CompressionOutputDeclaration,
  type CompressionOutputSession,
  type CompressionSkipReason,
  type CompressionTask,
} from './client.js'
import { isInsufficientDiskSpace } from './client-protocol.js'
import type { DownloadInputOptions, OpenOutputOptions, PutOutputOptions, SkipOptions, UploadOutputOptions } from './client-protocol.js'
import type { CompressionEngine } from './engine.js'
import { StageReporter, type StageReport } from './stage-report.js'
import type { EncodeProgress } from './video-progress.js'
import { createHostResourceReporter } from '../workers/host-resources.js'
import { createScratchAdmission } from '../workers/scratch-capacity.js'

export type { CompressionEngine, CompressionEngineResult } from './engine.js'

export type CompressionWorkerClientLike = {
  heartbeat(tasks: CompressionTask[], request: AbortSignal | CompressionHeartbeatOptions): Promise<void>
  claim(signal: AbortSignal, maxInputBytes?: string): Promise<CompressionJob | null>
  renew(job: CompressionJob & { progress?: EncodeProgress; stage?: StageReport }, signal: AbortSignal): Promise<void>
  downloadInput(options: DownloadInputOptions): Promise<void>
  skip(options: SkipOptions): Promise<void>
  fail(job: CompressionJob, signal: AbortSignal): Promise<void>
  openOutput(options: OpenOutputOptions): Promise<CompressionOutputSession>
  putOutput(options: PutOutputOptions): Promise<number>
  uploadOutput(options: UploadOutputOptions): Promise<void>
  uploadClip?(job: CompressionJob, options: { side: 'original' | 'output'; bytes: Buffer; signal: AbortSignal }): Promise<void>
  complete(job: CompressionJob & { normalized?: boolean }, signal: AbortSignal): Promise<void>
}

export type CompressionEngines = {
  image?: CompressionEngine
  videos?: ReadonlyMap<string, CompressionEngine>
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
  concurrency?: number
  capabilities?: Record<string, unknown>
  scratchBytes?: bigint
}

const DEFAULT_HEARTBEAT_MS = 15_000
const DEFAULT_CONCURRENCY = 1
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
type Report = StageReporter
type EncodeJob = JobRun & { task: CompressionTask; engine: CompressionEngine; directory: string; report: Report }

async function renewLease(client: CompressionWorkerClientLike, { job, signal, intervalMs, leaseLost, report }: JobRun & {
  intervalMs: number; leaseLost: AbortController; report: Report
}): Promise<void> {
  try {
    for (;;) {
      const wake = new AbortController()
      report.wake = () => wake.abort()
      await delay(report.renewAfter(intervalMs), AbortSignal.any([signal, wake.signal]))
      report.wake = undefined
      assertLease(signal)
      const progress = report.latest
      report.latest = undefined
      await raceAbort(client.renew({ ...job, progress, stage: report.sample() }, signal), signal)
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

async function encodeJob(client: CompressionWorkerClientLike, { job, task, engine, directory, signal, report }: EncodeJob): Promise<void> {
  const input = join(directory, 'input')
  const output = join(directory, 'output')
  report.begin({ name: 'download', bytes: 0 })
  await client.downloadInput({ job, destination: input, signal, onBytes: report.transferred })
  report.begin({ name: 'processing' })
  assertLease(signal)

  // WHY: Engines reap their subprocess on abort. Keep the slot and scratch files until that finishes.
  let detail: SkipDetail | undefined
  const result: unknown = await engine(input, { output, signal, onSkip: code => { detail = code },
    onRemux: report.remuxed,
    onProgress: value => { report.begin({ name: 'encoding' }); report.latest = value } })
  report.begin({ name: 'hashing' })
  assertLease(signal)
  if (result === 'unsupported' || result === 'insufficient') return await skipJob(client, { job, signal, reason: result, detail })
  const mimeType = engineOutput(task, result)
  const declaration = await declareOutput(output, { job, mimeType, signal })
  assertLease(signal)
  if (declaration === null) return await skipJob(client, { job, signal, reason: 'insufficient' })
  report.begin({ name: 'upload', bytes: 0 })
  await client.uploadOutput({ job, filePath: output, declaration, signal, onBytes: report.transferred })
  report.begin({ name: 'finishing' })
  await finishJob(client, { job, signal, input, output, normalized: result !== 'encoded' })
}

async function finishJob(client: CompressionWorkerClientLike, { job, signal, input, output, normalized }: JobRun & {
  input: string; output: string; normalized: boolean
}) {
  if (job.clips && client.uploadClip) {
    await client.uploadClip(job, { side: 'original', bytes: await createClip(input, signal), signal })
    await client.uploadClip(job, { side: 'output', bytes: await createClip(output, signal), signal })
  }
  assertLease(signal)
  await client.complete(normalized ? { ...job, normalized: true } : job, signal)
}

async function reportFailure(client: CompressionWorkerClientLike, { job, signal, error, timeoutMs }: JobRun & {
  error: unknown; timeoutMs: number
}): Promise<void> {
  if (signal.aborted || (error instanceof CompressionWorkerError && error.code === 'LEASE_LOST')) return
  const failSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  if (isInsufficientDiskSpace(error)) return await skipJob(client, { job, signal: failSignal, reason: 'unsupported', detail: 'INSUFFICIENT_DISK_SPACE' })
  await client.fail(job, failSignal).catch(() => undefined)
}

function exceedsInputBudget({ task, sizeBytes }: CompressionJob): boolean {
  return BigInt(sizeBytes) > (task === IMAGE_TASK ? maxImageBytes : maxVideoBytes)
}

function invalidJob(job: CompressionJob, { task, options }: { task: CompressionTask; options: CompressionRunnerOptions }): boolean {
  return Boolean(options.tasks && !options.tasks.includes(task)) || !supportsCompression(options.capabilities, {
    task, profileId: job.profileId, mimeType: job.mimeType, originalBytes: BigInt(job.sizeBytes),
  })
}

async function cleanupJob({ directory, hostSlot }: { directory: string | undefined; hostSlot: HostSlotRelease | undefined }): Promise<void> {
  if (directory !== undefined) await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
  if (hostSlot !== undefined) await hostSlot().catch(() => undefined)
}

function startJobRenewal(client: CompressionWorkerClientLike, { job, shutdown, options }: {
  job: CompressionJob; shutdown: AbortSignal; options: CompressionRunnerOptions
}) {
  const leaseLost = new AbortController()
  const stopRenewal = new AbortController()
  const workSignal = AbortSignal.any([shutdown, leaseLost.signal])
  const report = new StageReporter()
  const renewal = renewLease(client, {
    job, signal: AbortSignal.any([workSignal, stopRenewal.signal]), leaseLost, report,
    intervalMs: options.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS,
  })
  return { workSignal, report, renewal, stopRenewal }
}

function selectedEngine(job: CompressionJob, engines: CompressionEngines = defaultEngines) {
  return job.profileId === undefined ? engineFor(job.task, engines) : engines.videos?.get(job.profileId)
}

export async function processCompressionJob(
  client: CompressionWorkerClientLike,
  { job, signal: shutdown, options = {} }: JobRun & { options?: CompressionRunnerOptions },
): Promise<void> {
  const task = parseTask(job.task)
  const engine = selectedEngine(job, options.engines)
  const { workSignal, report, renewal, stopRenewal } = startJobRenewal(client, { job, shutdown, options })

  let directory: string | undefined
  let hostSlot: HostSlotRelease | undefined
  try {
    assertLease(workSignal)
    if (invalidJob(job, { task, options })) throw new CompressionWorkerError('INVALID_JOB')
    if (!engine || exceedsInputBudget(job)) {
      return await skipJob(client, { job, signal: workSignal, reason: 'unsupported', detail: 'INPUT_SIZE' })
    }

    hostSlot = await acquireHostSlot({ task, signal: workSignal })
    assertLease(workSignal)
    directory = await mkdtemp(join(options.workRoot ?? tmpdir(), '9drive-compression-'))
    await encodeJob(client, { job, task, signal: workSignal, engine, directory, report })
  } catch (error) {
    await reportFailure(client, { job, signal: workSignal, error, timeoutMs: options.failTimeoutMs ?? DEFAULT_FAIL_TIMEOUT_MS })
  } finally {
    stopRenewal.abort()
    await renewal
    await cleanupJob({ directory, hostSlot })
  }
}

function selectEngines(tasks: CompressionTask[], requested: CompressionEngines): CompressionEngines {
  const engines: CompressionEngines = { videos: requested.videos }
  for (const task of tasks) {
    const engine = engineFor(task, requested)
    if (!engine) throw new CompressionWorkerError('INVALID_JOB')
    if (task === IMAGE_TASK) engines.image = engine
    else engines.video = engine
  }
  return engines
}

function resolveConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CONCURRENCY
  if (!isCompressionConcurrency(value)) throw new CompressionWorkerError('INVALID_JOB')
  return value
}

function scratchCapabilities(capabilities: Record<string, unknown> | undefined, maxInputBytes: bigint): Record<string, unknown> {
  const previous = capabilities?.maxInputBytes
  const limits = previous !== null && typeof previous === 'object' && !Array.isArray(previous)
    ? new Map(Object.entries(previous as Record<string, unknown>)) : undefined
  const cap = (task: string, policy: bigint) => {
    const configured = limits?.get(task)
    if (limits !== undefined && configured === undefined) return undefined
    if (configured !== undefined && (typeof configured !== 'string' || !/^[1-9][0-9]{0,17}$/.test(configured))) return configured
    const original = configured === undefined ? policy : BigInt(configured)
    const policyLimit = original < policy ? original : policy
    return (policyLimit < maxInputBytes ? policyLimit : maxInputBytes).toString()
  }
  if (previous !== undefined && limits === undefined) return { ...capabilities }
  return { ...capabilities, maxInputBytes: { [IMAGE_TASK]: cap(IMAGE_TASK, maxImageBytes), [VIDEO_TASK]: cap(VIDEO_TASK, maxVideoBytes) } }
}

async function sendHeartbeats(client: CompressionWorkerClientLike, { tasks, signal, intervalMs, concurrency, active, capabilities, admission }: {
  tasks: CompressionTask[]; signal: AbortSignal; intervalMs: number; concurrency?: number; active: Set<Promise<void>>; capabilities?: Record<string, unknown>
  admission: ReturnType<typeof createScratchAdmission>
}): Promise<void> {
  const report = createHostResourceReporter()
  while (!signal.aborted) {
    await raceAbort(Promise.resolve().then(async () => {
      const resources = await report({ activeJobs: active.size })
      // WHY: The scheduler counts active leases separately. Report disk per slot even while all slots are busy.
      const limit = await admission.claimLimit(0)
      await client.heartbeat(tasks, { signal, concurrency, resources, capabilities: scratchCapabilities(capabilities, BigInt(limit ?? '0')) })
    }), signal).catch(() => undefined)
    await delay(intervalMs, signal)
  }
}

async function pollOnce(client: CompressionWorkerClientLike, { signal, options, concurrency, active, admission }: {
  signal: AbortSignal; options: CompressionRunnerOptions; concurrency: number; active: Set<Promise<void>>; admission: ReturnType<typeof createScratchAdmission>
}): Promise<void> {
  if (active.size >= concurrency) {
    await Promise.race(active)
    return
  }
  const limit = await admission.claimLimit(active.size)
  if (limit === undefined) {
    await delay(options.idlePollMs ?? DEFAULT_IDLE_POLL_MS, signal)
    return
  }
  const job = await raceAbort(client.claim(signal, limit), signal)
  assertLease(signal)
  if (job === null) {
    await delay(options.idlePollMs ?? DEFAULT_IDLE_POLL_MS, signal)
    return
  }
  const work = processCompressionJob(client, { job, signal, options })
    .catch(() => undefined)
    .finally(() => { active.delete(work) })
  active.add(work)
}

async function pollJobs(client: CompressionWorkerClientLike, context: {
  signal: AbortSignal; options: CompressionRunnerOptions; concurrency: number; active: Set<Promise<void>>; admission: ReturnType<typeof createScratchAdmission>
}): Promise<void> {
  const { signal, options, active } = context
  try {
    while (!signal.aborted) {
      try {
        await pollOnce(client, context)
      } catch {
        await delay(options.errorPollMs ?? DEFAULT_ERROR_POLL_MS, signal)
      }
    }
  } finally {
    await Promise.allSettled(active)
  }
}

export async function runCompressionWorker(
  client: CompressionWorkerClientLike,
  { signal, ...options }: CompressionRunnerOptions & { signal: AbortSignal },
): Promise<void> {
  const tasks = [...new Set((options.tasks ?? [IMAGE_TASK]).map(parseTask))]
  if (tasks.length === 0) throw new CompressionWorkerError('INVALID_JOB')
  const concurrency = resolveConcurrency(options.concurrency)
  const engines = selectEngines(tasks, options.engines ?? defaultEngines)
  const admission = createScratchAdmission({ compression: tasks.includes(VIDEO_TASK), workRoot: options.workRoot, budgetBytes: options.scratchBytes, concurrency })
  const capabilities = scratchCapabilities(options.capabilities, admission.maxInputBytes)
  const active = new Set<Promise<void>>()
  const heartbeat = sendHeartbeats(client, {
    tasks, signal, intervalMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS, concurrency: options.concurrency, active, capabilities, admission,
  })
  try {
    await pollJobs(client, { signal, options: { ...options, tasks, engines, capabilities }, concurrency, active, admission })
  } finally {
    await Promise.allSettled([heartbeat])
  }
}
