import { workerCapacityCode } from '../workers/capacity.js'
import { validate, VideoQualityError } from '../compression/validate.js'
import { bestEffort, localAsset } from './normalize.js'
import { supportsCompression } from '../compression/capabilities.js'
import type { SkipDetail } from '../compression/skip.js'
import { acceptsOutput, type OutputMime, maxImageInputBytes, maxVideoBytes, savesEnough } from '../compression/policy.js'
import { acquireHostSlot, type HostSlotRelease } from '../workers/host-budget.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, open, rm } from 'node:fs/promises'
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
import type { DownloadInputOptions, OpenOutputOptions, PutOutputOptions, SkipOptions, UploadOutputOptions } from './client-protocol.js'
import type { CompressionEngine } from './engine.js'
import { StageReporter, type StageReport } from './stage-report.js'
import type { EncodeProgress } from './video-progress.js'
import { createHostResourceReporter } from '../workers/host-resources.js'
import { createScratchAdmission } from '../workers/scratch-capacity.js'
import { missingPngEnd, recoverCompressionInput } from './recover-input.js'
import { parseGifStream } from '../compression/validate-image-gif.js'
import { identifyRecoveryCandidate } from '../recovery/presentation.js'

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
  complete(job: CompressionJob & { normalized: boolean; sourceDigest: string; outputDigest: string; repaired: boolean; partialFrames?: number }, signal: AbortSignal): Promise<void>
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

// WHY: A permissive decoder can silently discard an incomplete GIF frame.
const GIF_SIGNATURE_BYTES = 6
async function requiresGifRecovery(path: string, signal: AbortSignal): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    const head = Buffer.alloc(GIF_SIGNATURE_BYTES)
    const read = await file.read(head, 0, head.length, 0)
    if (read.bytesRead !== head.length || !['GIF87a', 'GIF89a'].includes(head.toString('ascii'))) return false
    try {
      await parseGifStream(createReadStream(path, { signal }) as AsyncIterable<Buffer>)
      return false
    } catch (error) {
      signal.throwIfAborted()
      if (workerCapacityCode(error)) throw error
      return true
    }
  } finally {
    await file.close()
  }
}

type EngineContext = EncodeJob & { input: string; output: string; recoverFirst?: boolean }
type EngineOptions = Parameters<CompressionEngine>[1]

async function initialEngine({ input, task, engine, signal, recoverFirst }: EngineContext, options: EngineOptions) {
  try {
    if (recoverFirst || (task === IMAGE_TASK && (await missingPngEnd(input) || await requiresGifRecovery(input, signal)))) {
      return { result: 'unsupported' as const }
    }
    return { result: await engine(input, options) }
  } catch (error) {
    assertLease(signal)
    if (workerCapacityCode(error)) throw error
    return { result: 'unsupported' as const, error: error instanceof Error ? error : new Error('Compression engine failed', { cause: error }) }
  }
}

async function insufficientOutput(output: string, sizeBytes: string): Promise<boolean> {
  const info = await lstat(output, { bigint: true })
  return info.isFile() && info.size > BigInt(0) && !savesEnough(BigInt(sizeBytes), info.size)
}

async function exhaustedRecovery(input: string, { task, signal }: EngineContext): Promise<boolean> {
  const identity = await identifyRecoveryCandidate(await localAsset(input, 'application/octet-stream'), signal)
  return identity.attempt && (task === IMAGE_TASK ? identity.detectedKind === 'image' : identity.format === 'bmff')
}

async function recoveryDetail({ result, detail, context }: { result: unknown; detail: SkipDetail | undefined; context: EngineContext }): Promise<SkipDetail | undefined> {
  if (result !== 'unsupported' || ![undefined, 'DECODE_FAILED', 'RECOVERY_FAILED', 'NORMALIZATION_FAILED'].includes(detail)) return detail
  return await exhaustedRecovery(context.input, context) ? 'RECOVERY_EXHAUSTED' : detail
}

function shouldRecover(result: unknown, detail: SkipDetail | undefined) {
  return (result === 'unsupported' || result === 'insufficient') && detail !== 'INSUFFICIENT_DISK_SPACE' && detail !== 'WORKER_CAPACITY'
}

// WHY: Release the private download after verifying the repaired source. This keeps scratch
// WHY: within two files and preserves the original digest for publication.
async function releaseDownload({ input, job, signal }: EngineContext) {
  const digest = await hashFile(input, { expectedSize: BigInt(job.sizeBytes), signal })
  await rm(input)
  return digest
}

async function runEngine(context: EngineContext) {
  // WHY: Engines reap their subprocess on abort. Keep the slot and scratch files until that finishes.
  const { input, output, job, task, engine, directory, signal, report } = context
  let detail: SkipDetail | undefined
  const repair = { inline: false }
  const engineOptions = { output, signal, onSkip: (code: SkipDetail) => { detail = code },
    onRemux: (bytes: number) => { repair.inline = true; report.remuxed(bytes) },
    onProgress: (value: EncodeProgress | undefined) => { report.begin({ name: 'encoding' }); report.latest = value } }
  let partialFrames: number | undefined
  let sourcePath = input
  let stagedDigest: string | undefined
  const initial = await initialEngine(context, engineOptions)
  let result = initial.result
  if (result !== 'unsupported' && result !== 'insufficient' && await insufficientOutput(output, job.sizeBytes)) result = 'insufficient'
  if (shouldRecover(result, detail)) {
    const recovered = join(directory, 'recovered')
    await rm(output, { force: true })
    if (await recoverCompressionInput(input, { output: recovered, task, signal, onPartial: frames => { partialFrames = frames } })) {
      stagedDigest = await releaseDownload(context)
      detail = undefined
      sourcePath = recovered
      result = await engine(recovered, engineOptions)
    } else if (initial.error !== undefined) throw initial.error
    detail = await recoveryDetail({ result, detail, context: { ...context, input: sourcePath } })
  }
  return { result, detail, sourcePath, stagedDigest, partialFrames, repaired: repair.inline || sourcePath !== input }
}

type EngineAttempt = Awaited<ReturnType<typeof runEngine>>

type AttemptContext = EncodeJob & { input: string; output: string; attempt: EngineAttempt; higherQuality?: boolean }

async function retryQuality(client: CompressionWorkerClientLike, context: AttemptContext) {
  const { attempt, output, signal, report } = context
  await rm(output, { force: true })
  report.begin({ name: 'encoding' })
  const retry = await context.engine(attempt.sourcePath, { output, signal, higherQuality: true,
    onProgress: value => { report.latest = value }, onSkip: code => { attempt.detail = code } })
  return await finishAttempt(client, { ...context, higherQuality: true, attempt: { ...attempt, result: retry } })
}

async function finishAttempt(client: CompressionWorkerClientLike, context: AttemptContext): Promise<{ validationError: unknown } | null> {
  const { job, task, signal, report, input, output, attempt } = context
  const { result, detail, sourcePath } = attempt
  report.begin({ name: 'hashing' })
  if (result === 'unsupported' || result === 'insufficient') {
    await skipJob(client, { job, signal, reason: result, detail })
    return null
  }
  const declaration = await declareOutput(output, { job, mimeType: engineOutput(task, result), signal })
  assertLease(signal)
  if (declaration === null) {
    await skipJob(client, { job, signal, reason: 'insufficient' })
    return null
  }
  const normalized = result !== 'encoded'
  const verification = await verifyCandidate({ job, signal, input, output, sourcePath, declaration, normalized, stagedDigest: attempt.stagedDigest })
  if ('validationError' in verification) {
    if (verification.validationError instanceof VideoQualityError && normalized && !context.higherQuality) {
      return await retryQuality(client, context)
    }
    if (sourcePath !== input) throw verification.validationError
    return verification
  }
  await publishOutput(client, { ...context, declaration, normalized, sourceDigest: verification.sourceDigest })
  return null
}

async function verifyCandidate({ job, signal, input, output, sourcePath, declaration, normalized, stagedDigest }: JobRun & {
  stagedDigest?: string
  input: string; output: string; sourcePath: string; declaration: CompressionOutputDeclaration; normalized: boolean
}): Promise<{ sourceDigest: string } | { validationError: unknown }> {
  const sourceDigest = stagedDigest ?? await hashFile(input, { expectedSize: BigInt(job.sizeBytes), signal })
  const source = await localAsset(sourcePath, job.mimeType === 'application/octet-stream'
    ? (job.task === IMAGE_TASK ? 'image/unknown' : 'video/unknown') : job.mimeType)
  const candidate = await localAsset(output, declaration.mimeType)
  try {
    await validate({ source, output: candidate, expectedHash: declaration.sha256, signal, normalized })
    return { sourceDigest }
  } catch (error) {
    assertLease(signal)
    if (workerCapacityCode(error)) throw error
    return { validationError: error }
  }
}

async function publishOutput(client: CompressionWorkerClientLike, { job, signal, report, output, attempt, declaration, normalized, sourceDigest }: EncodeJob & {
  input: string; output: string; attempt: EngineAttempt; declaration: CompressionOutputDeclaration; normalized: boolean; sourceDigest: string
}) {
  assertLease(signal)
  report.begin({ name: 'upload', bytes: 0 })
  await client.uploadOutput({ job, filePath: output, declaration, signal, onBytes: report.transferred })
  assertLease(signal)
  report.begin({ name: 'finishing' })
  await client.complete({ ...job, normalized, sourceDigest, outputDigest: declaration.sha256,
    repaired: attempt.repaired, partialFrames: attempt.partialFrames }, signal)
}

async function encodeJob(client: CompressionWorkerClientLike, context: EncodeJob): Promise<void> {
  const { job, directory, signal, report } = context
  const input = join(directory, 'input')
  const output = join(directory, 'output')
  report.begin({ name: 'download', bytes: 0 })
  await client.downloadInput({ job, destination: input, signal, onBytes: report.transferred })
  report.begin({ name: 'processing' })
  assertLease(signal)
  const attempt = await runEngine({ ...context, input, output })
  const failure = await finishAttempt(client, { ...context, input, output, attempt })
  if (failure === null) return
  const recovered = await runEngine({ ...context, input, output, recoverFirst: true })
  if (recovered.sourcePath === input) {
    if (recovered.result === 'unsupported' && recovered.detail === 'RECOVERY_EXHAUSTED') {
      return await skipJob(client, { job, signal, reason: 'unsupported', detail: recovered.detail })
    }
    throw failure.validationError
  }
  const secondFailure = await finishAttempt(client, { ...context, input, output, attempt: recovered })
  if (secondFailure !== null) throw secondFailure.validationError
}

function failureCode(error: unknown) {
  if (error instanceof CompressionWorkerError) return error.code
  if (error instanceof VideoQualityError) return 'VIDEO_QUALITY'
  if (error instanceof Error && error.message === 'Unsafe or unsupported compression output') return 'VALIDATION_FAILED'
  return 'WORKER_FAILED'
}

async function reportFailure(client: CompressionWorkerClientLike, { job, signal, error, timeoutMs, stage }: JobRun & {
  error: unknown; timeoutMs: number; stage: StageReport['name']
}): Promise<void> {
  if (signal.aborted || (error instanceof CompressionWorkerError && error.code === 'LEASE_LOST')) return
  const failSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const detail = workerCapacityCode(error)
  if (detail) return await skipJob(client, { job, signal: failSignal, reason: 'unsupported', detail })
  console.warn('[compression] Attempt failed', stage, failureCode(error))
  await client.fail(job, failSignal).catch(() => undefined)
}

function exceedsInputBudget({ task, sizeBytes }: CompressionJob): boolean {
  return BigInt(sizeBytes) > (task === IMAGE_TASK ? maxImageInputBytes : maxVideoBytes)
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
    await reportFailure(client, { job, signal: workSignal, error, stage: report.sample().name, timeoutMs: options.failTimeoutMs ?? DEFAULT_FAIL_TIMEOUT_MS })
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
  return { ...capabilities, maxInputBytes: { [IMAGE_TASK]: cap(IMAGE_TASK, maxImageInputBytes), [VIDEO_TASK]: cap(VIDEO_TASK, maxVideoBytes) } }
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
