import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { acquireHostSlot } from '../workers/host-budget.js'
import { canProcess } from '../workers/processing-capabilities.js'
import type { RangeReadOptions, ReadRange } from '../media-frames/types.js'
import { createScratchAdmission, scratchOutputLimit } from '../workers/scratch-capacity.js'
import {
  capabilityReport,
  limitCapabilities,
  resolveEngineForTask,
  type ProcessingEngine,
  type ProcessingEngineOverrides,
} from './engines.js'
import {
  MIN_PROCESSING_CONCURRENCY,
  PROCESSING_ERROR_CODES,
  PROCESSING_HEARTBEAT_MS,
  PROCESSING_RENEW_MS,
  ProcessingWorkerError,
  assertResultRecord,
  isOutputName,
  normalizeConcurrency,
  normalizeTasks,
  type ProcessingCapabilities,
  type ProcessingHeartbeatOptions,
  type ProcessingJob,
  type ProcessingTask,
} from './protocol.js'
import { failureDisposition } from './input-policy.js'
import {
  createHostResourceReporter,
  type ProcessingResources,
  type ProcessingResourceReporter,
} from '../workers/host-resources.js'

const ERROR_LEASE_LOST = PROCESSING_ERROR_CODES.leaseLost
const ERROR_INVALID_OUTPUT = PROCESSING_ERROR_CODES.invalidOutput
const DEFAULT_CONCURRENCY = MIN_PROCESSING_CONCURRENCY
const DEFAULT_IDLE_POLL_MS = 2_000
const DEFAULT_ERROR_POLL_MS = 5_000
const DEFAULT_FAIL_TIMEOUT_MS = 15_000
const MAX_RANGE_INPUT_BYTES = 10_737_418_240
const MAX_RM_RETRIES = 3
const PRIVATE_DIRECTORY_MODE = 0o700
const PROCESSING_DIRECTORY_PREFIX = '9drive-processing-'
const INPUT_FILE_NAME = 'input'
const OUTPUT_DIRECTORY_NAME = 'output'
const DEFAULT_TASKS: readonly ProcessingTask[] = [
  'image.rendition',
  'video.rendition',
  'video.frame',
]

export type ProcessingWorkerClientLike = {
  heartbeat(
    tasks: readonly ProcessingTask[],
    request: AbortSignal | ProcessingHeartbeatOptions,
  ): Promise<void>
  claim(signal: AbortSignal, maxInputBytes?: string): Promise<ProcessingJob | null>
  renew(job: ProcessingJob, request: AbortSignal): Promise<void>
  downloadInput(options: {
    job: ProcessingJob
    destination: string
    signal: AbortSignal
  }): Promise<void>
  readRange?(job: ProcessingJob, options: RangeReadOptions): Promise<Buffer>
  uploadOutput(options: {
    job: ProcessingJob
    name: string
    filePath: string
    signal: AbortSignal
  }): Promise<void>
  uploadOutputs?(options: {
    job: ProcessingJob
    outputs: readonly { name: string; filePath: string }[]
    signal: AbortSignal
  }): Promise<void>
  complete(
    job: ProcessingJob,
    options: { result: Record<string, unknown>; signal: AbortSignal },
  ): Promise<void>
  fail(job: ProcessingJob, signal: AbortSignal): Promise<void>
}

export type ProcessingWorkerTiming = {
  heartbeatMs?: number
  renewIntervalMs?: number
  idlePollMs?: number
  errorPollMs?: number
  failTimeoutMs?: number
}

export type ProcessingSlotAcquirer = (options: {
  priority?: number
  task: string
  signal: AbortSignal
}) => Promise<() => Promise<void>>

export type ProcessingResourceSource =
  | ProcessingResources
  | ProcessingResourceReporter
  | ((
      options: { activeJobs: number },
    ) => ProcessingResources | Promise<ProcessingResources | undefined> | undefined)

export type ProcessingRunnerOptions = ProcessingWorkerTiming & {
  tasks?: readonly ProcessingTask[]
  engines?: ProcessingEngineOverrides
  workRoot?: string
  concurrency?: number
  resources?: ProcessingResourceSource
  capabilities?: ProcessingCapabilities
  acquireSlot?: ProcessingSlotAcquirer
  scratchBytes?: bigint
  /* WHY: On shutdown the claim loop stops taking new work immediately while
   * in-flight jobs (driven by `signal`) finish within the stop grace window. */
  claimSignal?: AbortSignal
}

type JobPaths = {
  input: string
  output: string
}

type ActiveCounter = {
  value: number
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return sleep(ms, undefined, { signal }).then(
    () => undefined,
    () => undefined,
  )
}

function stopped(signal: AbortSignal) {
  return signal.aborted
}

function assertLease(signal: AbortSignal): void {
  if (signal.aborted) throw new ProcessingWorkerError(ERROR_LEASE_LOST)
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
    const onAbort = () => finish(() => reject(new ProcessingWorkerError(ERROR_LEASE_LOST)))
    if (signal.aborted) {
      onAbort()
      promise.catch(() => undefined)
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => finish(() => resolve(value)),
      (error: unknown) =>
        finish(() => {
          reject(
            error instanceof Error
              ? error
              : new Error('Processing operation failed', { cause: error }),
          )
        }),
    )
  })
}

async function renewLease(
  client: ProcessingWorkerClientLike,
  {
    job,
    signal,
    intervalMs,
    leaseLost,
  }: {
    job: ProcessingJob
    signal: AbortSignal
    intervalMs: number
    leaseLost: AbortController
  },
): Promise<void> {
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

async function readResources(
  source: ProcessingResourceSource,
  activeJobs: number,
): Promise<ProcessingResources | undefined> {
  if (typeof source === 'function') return await source({ activeJobs })
  return { ...source, activeJobs }
}

async function heartbeatLoop(
  client: ProcessingWorkerClientLike,
  {
    tasks,
    concurrency,
    capabilities,
    resources,
    activeCount,
    signal,
    intervalMs,
  }: {
    tasks: readonly ProcessingTask[]
    concurrency: number
    capabilities: ProcessingCapabilities
    resources: ProcessingResourceSource
    activeCount: ActiveCounter
    signal: AbortSignal
    intervalMs: number
  },
): Promise<void> {
  while (!stopped(signal)) {
    const reported = await raceAbort(
      Promise.resolve().then(() => readResources(resources, activeCount.value)),
      signal,
    ).catch(() => undefined)
    if (signal.aborted) return
    const request: ProcessingHeartbeatOptions = {
      signal,
      concurrency,
      capabilities,
    }
    if (reported !== undefined) request.resources = reported
    await raceAbort(
      Promise.resolve().then(() => client.heartbeat(tasks, request)),
      signal,
    ).catch(() => undefined)
    await delay(intervalMs, signal)
  }
}

async function createWorkDirectory(workRoot: string | undefined): Promise<string> {
  const directory = await mkdtemp(
    join(workRoot ?? tmpdir(), PROCESSING_DIRECTORY_PREFIX),
  )
  await chmod(directory, PRIVATE_DIRECTORY_MODE).catch(() => undefined)
  return directory
}

async function prepareJobPaths(directory: string): Promise<JobPaths> {
  const input = join(directory, INPUT_FILE_NAME)
  const output = join(directory, OUTPUT_DIRECTORY_NAME)
  await mkdir(output, { mode: PRIVATE_DIRECTORY_MODE })
  return { input, output }
}

async function removeWorkDirectory(directory: string): Promise<void> {
  await rm(directory, {
    recursive: true,
    force: true,
    maxRetries: MAX_RM_RETRIES,
  }).catch(() => undefined)
}

async function listOutputFiles(outputDir: string): Promise<string[]> {
  const entries = await readdir(outputDir, { withFileTypes: true })
  const names: string[] = []
  for (const entry of entries) {
    const info = await lstat(join(outputDir, entry.name))
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      !info.isFile() ||
      !isOutputName(entry.name)
    ) {
      throw new ProcessingWorkerError(ERROR_INVALID_OUTPUT)
    }
    names.push(entry.name)
  }
  names.sort((left, right) => left.localeCompare(right))
  return names
}

async function uploadOutputs(
  client: ProcessingWorkerClientLike,
  {
    job,
    outputDir,
    names,
    signal,
  }: {
    job: ProcessingJob
    outputDir: string
    names: readonly string[]
    signal: AbortSignal
  },
): Promise<void> {
  if (job.task === 'video.rendition' && client.uploadOutputs !== undefined) {
    assertLease(signal)
    await client.uploadOutputs({
      job,
      outputs: names.map(name => ({ name, filePath: join(outputDir, name) })),
      signal,
    })
    assertLease(signal)
    return
  }
  for (const name of names) {
    assertLease(signal)
    await client.uploadOutput({
      job,
      name,
      filePath: join(outputDir, name),
      signal,
    })
  }
}

async function executeEngine(
  { job, engine, paths, signal, rangeInput, scratchOutputBytes }: {
    job: ProcessingJob
    engine: ProcessingEngine
    paths: JobPaths
    signal: AbortSignal
    rangeInput?: { size: number; read: ReadRange }
    scratchOutputBytes?: bigint
  },
): Promise<Record<string, unknown>> {
  const result = await engine.execute({
    task: job.task,
    input: paths.input,
    outputDir: paths.output,
    params: job.params,
    signal,
    ...(rangeInput === undefined ? {} : { rangeInput }),
    ...(scratchOutputBytes === undefined ? {} : { scratchOutputBytes }),
  })
  return assertResultRecord(result)
}

async function acquireJobSlot(
  options: ProcessingRunnerOptions,
  { job, signal }: { job: ProcessingJob; signal: AbortSignal },
): Promise<() => Promise<void>> {
  const acquire = options.acquireSlot ?? acquireHostSlot
  return await acquire({ task: job.task, signal, ...(job.priority === undefined ? {} : { priority: job.priority }) })
}

function rangeReader(client: ProcessingWorkerClientLike, { job, signal }: {
  job: ProcessingJob; signal: AbortSignal
}): { size: number; read: ReadRange } {
  const size = job.params.sizeBytes
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > MAX_RANGE_INPUT_BYTES || client.readRange === undefined) {
    throw new ProcessingWorkerError(PROCESSING_ERROR_CODES.invalidJob)
  }
  const readRange = client.readRange.bind(client)
  return { size, read: request => {
    if (request.total !== size) throw new ProcessingWorkerError(PROCESSING_ERROR_CODES.invalidJob)
    return readRange(job, { ...request, signal: AbortSignal.any([signal, request.signal]) })
  } }
}

async function runJobPhases(
  client: ProcessingWorkerClientLike,
  {
    job,
    engine,
    paths,
    signal,
    scratchSlotBytes,
  }: {
    job: ProcessingJob
    engine: ProcessingEngine
    paths: JobPaths
    signal: AbortSignal
    scratchSlotBytes?: bigint
  },
): Promise<void> {
  let rangeInput: { size: number; read: ReadRange } | undefined
  if (job.task === 'ai.preview' && job.params.inputMode === 'range') {
    rangeInput = rangeReader(client, { job, signal })
  } else if (job.task !== 'people.grouping') {
    await client.downloadInput({ job, destination: paths.input, signal })
  }
  assertLease(signal)
  const scratchOutputBytes = job.task === 'video.rendition' && scratchSlotBytes !== undefined
    ? scratchOutputLimit(scratchSlotBytes, BigInt(job.inputBytes)) : undefined
  const result = await executeEngine({ job, engine, paths, signal,
    ...(rangeInput === undefined ? {} : { rangeInput }),
    ...(scratchOutputBytes === undefined ? {} : { scratchOutputBytes }),
  })
  assertLease(signal)
  const names = await listOutputFiles(paths.output)
  if (job.task === 'people.grouping' && names.length !== 0) throw new ProcessingWorkerError(ERROR_INVALID_OUTPUT)
  await uploadOutputs(client, { job, outputDir: paths.output, names, signal })
  assertLease(signal)
  await client.complete(job, { result, signal })
}

const ERROR_MESSAGE_MAX_LENGTH = 300

function logWorkerFailure(error: unknown) {
  const known = error instanceof ProcessingWorkerError && Object.values(PROCESSING_ERROR_CODES).includes(error.code)
  const name = error instanceof Error ? error.name : typeof error
  const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, ERROR_MESSAGE_MAX_LENGTH)
  console.warn('[processing] Job failed:', known ? error.code : 'EXECUTION_FAILED', `${name}: ${message}`)
}

async function reportFailure(
  client: ProcessingWorkerClientLike,
  {
    job,
    signal,
    error,
    timeoutMs,
  }: {
    job: ProcessingJob
    signal: AbortSignal
    error: unknown
    timeoutMs: number
  },
): Promise<void> {
  if (failureDisposition(error, signal.aborted) === 'abandon') {
    return
  }
  logWorkerFailure(error)
  const failSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  await client.fail(job, failSignal).catch(() => undefined)
}

async function handleJobError(
  client: ProcessingWorkerClientLike,
  {
    job,
    error,
    workSignal,
    leaseLost,
    options,
  }: {
    job: ProcessingJob
    error: unknown
    workSignal: AbortSignal
    leaseLost: AbortController
    options: ProcessingRunnerOptions
  },
): Promise<void> {
  if (failureDisposition(error, false) === 'abandon') {
    leaseLost.abort()
  }
  await reportFailure(client, {
    job,
    signal: workSignal,
    error,
    timeoutMs: options.failTimeoutMs ?? DEFAULT_FAIL_TIMEOUT_MS,
  })
}

async function stopJobRenewal({
  stopRenewal,
  renewal,
  directory,
  hostSlot,
}: {
  stopRenewal: AbortController
  renewal: Promise<void>
  directory?: string
  hostSlot?: () => Promise<void>
}): Promise<void> {
  stopRenewal.abort()
  await renewal
  if (directory !== undefined) await removeWorkDirectory(directory)
  if (hostSlot !== undefined) await hostSlot().catch(() => undefined)
}

async function executeJob(
  client: ProcessingWorkerClientLike,
  {
    job,
    shutdown,
    options,
    scratchSlotBytes,
  }: {
    job: ProcessingJob
    shutdown: AbortSignal
    options: ProcessingRunnerOptions
    scratchSlotBytes?: bigint
  },
): Promise<void> {
  const leaseLost = new AbortController()
  const stopRenewal = new AbortController()
  const workSignal = AbortSignal.any([shutdown, leaseLost.signal])
  const renewal = renewLease(client, {
    job,
    signal: AbortSignal.any([workSignal, stopRenewal.signal]),
    leaseLost,
    intervalMs: options.renewIntervalMs ?? PROCESSING_RENEW_MS,
  })
  let directory: string | undefined
  let hostSlot: (() => Promise<void>) | undefined
  try {
    assertLease(workSignal)
    if (options.capabilities !== undefined && !canProcess(options.capabilities, {
      task: job.task, params: job.params, inputBytes: BigInt(job.inputBytes),
    })) throw new ProcessingWorkerError(PROCESSING_ERROR_CODES.invalidJob)
    const engine = await resolveEngineForTask({ task: job.task, engines: options.engines })
    hostSlot = await acquireJobSlot(options, { job, signal: workSignal })
    assertLease(workSignal)
    directory = await createWorkDirectory(options.workRoot)
    const paths = await prepareJobPaths(directory)
    await runJobPhases(client, { job, engine, paths, signal: workSignal,
      ...(scratchSlotBytes === undefined ? {} : { scratchSlotBytes }),
    })
  } catch (error) {
    await handleJobError(client, {
      job,
      error,
      workSignal,
      leaseLost,
      options,
    })
  } finally {
    await stopJobRenewal({ stopRenewal, renewal, directory, hostSlot })
  }
}

export async function processProcessingJob(
  client: ProcessingWorkerClientLike,
  {
    job,
    signal,
    options = {},
  }: {
    job: ProcessingJob
    signal: AbortSignal
    options?: ProcessingRunnerOptions
  },
): Promise<void> {
  await executeJob(client, { job, shutdown: signal, options })
}

async function validateRunnerOptions(options: ProcessingRunnerOptions): Promise<{
  tasks: ProcessingTask[]
  concurrency: number
}> {
  const tasks = normalizeTasks([...(options.tasks ?? DEFAULT_TASKS)])
  const concurrency =
    options.concurrency === undefined
      ? DEFAULT_CONCURRENCY
      : normalizeConcurrency(options.concurrency)
  for (const task of tasks) {
    await resolveEngineForTask({ task, engines: options.engines })
  }
  return { tasks, concurrency }
}

function trackJob(
  client: ProcessingWorkerClientLike,
  {
    job,
    signal,
    options,
    active,
    activeCount,
    scratchSlotBytes,
  }: {
    job: ProcessingJob
    signal: AbortSignal
    options: ProcessingRunnerOptions
    active: Set<Promise<void>>
    activeCount: ActiveCounter
    scratchSlotBytes: bigint
  },
): void {
  activeCount.value += 1
  const work = executeJob(client, { job, shutdown: signal, options, scratchSlotBytes })
    .finally(() => {
      activeCount.value -= 1
      active.delete(work)
    })
    .catch(() => undefined)
  active.add(work)
}

type PollContext = {
  options: ProcessingRunnerOptions
  signal: AbortSignal
  claimSignal: AbortSignal
  concurrency: number
  activeCount: ActiveCounter
  admission: ReturnType<typeof createScratchAdmission>
}

async function pollOnce(client: ProcessingWorkerClientLike, context: PollContext & { active: Set<Promise<void>> }): Promise<void> {
  const { options, signal, claimSignal, concurrency, activeCount, admission, active } = context
  if (active.size >= concurrency) {
    await Promise.race(active)
    return
  }
  const capacity = await admission.claimCapacity(active.size)
  if (capacity === undefined) {
    await delay(options.idlePollMs ?? DEFAULT_IDLE_POLL_MS, claimSignal)
    return
  }
  const job = await client.claim(claimSignal, capacity.maxInputBytes)
  if (claimSignal.aborted) return
  if (job === null) {
    await delay(options.idlePollMs ?? DEFAULT_IDLE_POLL_MS, claimSignal)
    return
  }
  trackJob(client, { job, signal, options, active, activeCount, scratchSlotBytes: capacity.slotBytes })
}

async function pollJobs(client: ProcessingWorkerClientLike, context: PollContext): Promise<void> {
  const { claimSignal, options } = context
  const active = new Set<Promise<void>>()
  try {
    while (!stopped(claimSignal)) {
      try {
        await pollOnce(client, { ...context, active })
      } catch {
        await delay(options.errorPollMs ?? DEFAULT_ERROR_POLL_MS, claimSignal)
      }
    }
  } finally {
    await Promise.allSettled([...active])
  }
}

export async function runProcessingWorker(
  client: ProcessingWorkerClientLike,
  options: ProcessingRunnerOptions & { signal: AbortSignal },
): Promise<void> {
  const { tasks, concurrency } = await validateRunnerOptions(options)
  const { signal } = options
  const admission = createScratchAdmission({ workRoot: options.workRoot, budgetBytes: options.scratchBytes, concurrency })
  const { maxInputBytes } = admission
  const capabilities = options.capabilities === undefined
    ? capabilityReport({ tasks, concurrency, maxInputBytes })
    : limitCapabilities(options.capabilities, maxInputBytes)
  const activeCount: ActiveCounter = { value: 0 }
  const claimSignal = options.claimSignal ?? signal
  const heartbeat = heartbeatLoop(client, {
    tasks,
    concurrency,
    capabilities,
    resources: options.resources ?? createHostResourceReporter(),
    activeCount,
    signal: claimSignal,
    intervalMs: options.heartbeatMs ?? PROCESSING_HEARTBEAT_MS,
  })
  try {
    await pollJobs(client, { options: { ...options, capabilities }, signal, claimSignal, concurrency, activeCount, admission })
  } finally {
    await Promise.allSettled([heartbeat])
  }
}
