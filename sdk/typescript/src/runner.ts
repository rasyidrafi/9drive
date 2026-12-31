import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  MIN_PROCESSING_CONCURRENCY,
  PROCESSING_HEARTBEAT_MS,
  PROCESSING_RENEW_MS,
  ProcessingWorkerError,
  assertResultRecord,
  expectedInputBytes,
  isOutputName,
  isRecord,
  normalizeConcurrency,
  normalizeTasks,
} from './protocol.ts'
import type {
  ProcessingCapabilities,
  ProcessingHeartbeatOptions,
  ProcessingJob,
  ProcessingResources,
  ProcessingTask,
} from './protocol.ts'
import { createHostResourceReporter } from './resources.ts'
import type { ProcessingResourceReporter } from './resources.ts'
import { validateRange } from './range-input.ts'
import type { RangeReadOptions } from './range-input.ts'
import { createScratchAdmission } from './scratch.ts'

const DEFAULT_CONCURRENCY = MIN_PROCESSING_CONCURRENCY
const DEFAULT_IDLE_POLL_MS = 2_000
const DEFAULT_ERROR_POLL_MS = 5_000
const DEFAULT_FAIL_TIMEOUT_MS = 15_000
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

export type ProcessingEngineOptions = {
  task: string
  input: string
  outputDir: string
  params: Record<string, unknown>
  signal: AbortSignal
  scratchOutputBytes?: bigint
  rangeInput?: { size: number; read: (options: RangeReadOptions) => Promise<Buffer> }
}

export type ProcessingExecute = (
  options: ProcessingEngineOptions,
) => Promise<Record<string, unknown>>

export type ProcessingEngine = {
  execute: ProcessingExecute
}

export type ProcessingEngineOverrides = Partial<
  Record<ProcessingTask, ProcessingEngine | ProcessingExecute>
>

export type ProcessingWorkerClientLike = {
  heartbeat(
    tasks: readonly ProcessingTask[],
    request: AbortSignal | ProcessingHeartbeatOptions,
  ): Promise<void>
  claim(signal: AbortSignal, maxInputBytes?: string): Promise<ProcessingJob | null>
  readRange?(job: ProcessingJob, options: RangeReadOptions): Promise<Buffer>
  renew(job: ProcessingJob, request: AbortSignal): Promise<void>
  downloadInput(options: {
    job: ProcessingJob
    destination: string
    signal: AbortSignal
  }): Promise<void>
  uploadOutput(options: {
    job: ProcessingJob
    name: string
    filePath: string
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
  scratchBytes?: bigint
  scratchOutputBytes?: bigint
  concurrency?: number
  resources?: ProcessingResourceSource
  capabilities?: ProcessingCapabilities
  acquireSlot?: ProcessingSlotAcquirer
}

type JobPaths = {
  input: string
  output: string
}

type ActiveCounter = {
  value: number
}

function normalizeEngine(value: unknown): ProcessingEngine | undefined {
  if (typeof value === 'function') return { execute: value as ProcessingExecute }
  if (isRecord(value) && typeof value.execute === 'function') {
    return value as unknown as ProcessingEngine
  }
  return undefined
}

function resolveEngineForTask({
  task,
  engines,
}: {
  task: ProcessingTask
  engines?: ProcessingEngineOverrides
}): ProcessingEngine {
  const engine = normalizeEngine(engines?.[task])
  if (engine === undefined) throw new ProcessingWorkerError('INVALID_JOB')
  return engine
}

export function capabilityReport({
  tasks,
  concurrency,
}: {
  tasks: readonly ProcessingTask[]
  concurrency: number
}): Record<string, unknown> {
  return {
    tasks: tasks.map(task => ({ task, concurrency })),
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return sleep(ms, undefined, { signal }).then(
    () => undefined,
    () => undefined,
  )
}

function assertLease(signal: AbortSignal): void {
  if (signal.aborted) throw new ProcessingWorkerError('LEASE_LOST')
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
    const onAbort = () => finish(() => reject(new ProcessingWorkerError('LEASE_LOST')))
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
  while (!signal.aborted) {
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

async function listOutputFiles(outputDir: string, budget?: bigint): Promise<string[]> {
  const entries = await readdir(outputDir, { withFileTypes: true })
  const names: string[] = []
  let bytes = 0n
  for (const entry of entries) {
    const info = await lstat(join(outputDir, entry.name), { bigint: true })
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      !info.isFile() ||
      !isOutputName(entry.name)
    ) {
      throw new ProcessingWorkerError('INVALID_OUTPUT')
    }
    bytes += info.size
    if (budget !== undefined && bytes > budget) throw new ProcessingWorkerError('INVALID_OUTPUT')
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

const defaultAcquireSlot: ProcessingSlotAcquirer = async () => async () => undefined

async function acquireJobSlot(
  options: ProcessingRunnerOptions,
  { job, signal }: { job: ProcessingJob; signal: AbortSignal },
): Promise<() => Promise<void>> {
  const acquire = options.acquireSlot ?? defaultAcquireSlot
  return await acquire({ task: job.task, signal, ...(job.priority === undefined ? {} : { priority: job.priority }) })
}

async function executeEngine(
  { job, engine, paths, signal, rangeInput, scratchOutputBytes }: {
    job: ProcessingJob
    engine: ProcessingEngine
    paths: JobPaths
    signal: AbortSignal
    rangeInput?: ProcessingEngineOptions['rangeInput']
    scratchOutputBytes?: bigint
  },
): Promise<Record<string, unknown>> {
  const result = await engine.execute({
    task: job.task,
    input: paths.input,
    outputDir: paths.output,
    params: job.params,
    signal,
    ...(scratchOutputBytes === undefined ? {} : { scratchOutputBytes }),
    ...(rangeInput === undefined ? {} : { rangeInput }),
  })
  return assertResultRecord(result)
}

async function runJobPhases(
  client: ProcessingWorkerClientLike,
  {
    job,
    engine,
    paths,
    signal,
    capabilities,
    scratchOutputBytes,
  }: {
    job: ProcessingJob
    engine: ProcessingEngine
    paths: JobPaths
    signal: AbortSignal
    capabilities?: ProcessingCapabilities
    scratchOutputBytes?: bigint
  },
): Promise<void> {
  let rangeInput: ProcessingEngineOptions['rangeInput']
  if (job.task === 'ai.preview' && job.params.inputMode === 'range') {
    const size = job.params.sizeBytes
    const descriptors = capabilities?.tasks
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > 10 * 1024 ** 3 ||
        !Array.isArray(descriptors) || !descriptors.some(entry => isRecord(entry) && entry.task === job.task && entry.rangeInput === true) || !client.readRange) {
      throw new ProcessingWorkerError('INVALID_JOB')
    }
    const readRange = client.readRange.bind(client)
    let requests = 0
    let bytes = 0
    rangeInput = { size, read: request => {
      validateRange(request)
      const length = request.end - request.start + 1
      if (request.total !== size || requests >= 12 || bytes + length > 8 * 1024 ** 2) throw new ProcessingWorkerError('INVALID_JOB')
      requests += 1
      bytes += length
      return readRange(job, { ...request, signal: AbortSignal.any([signal, request.signal]) })
    } }
  } else if (job.task !== 'people.grouping') {
    await client.downloadInput({ job, destination: paths.input, signal })
  }
  assertLease(signal)
  const result = await executeEngine({ job, engine, paths, signal, scratchOutputBytes, ...(rangeInput === undefined ? {} : { rangeInput }) })
  assertLease(signal)
  const names = await listOutputFiles(paths.output, scratchOutputBytes)
  if (job.task === 'people.grouping' && names.length) throw new ProcessingWorkerError('INVALID_OUTPUT')
  await uploadOutputs(client, { job, outputDir: paths.output, names, signal })
  assertLease(signal)
  await client.complete(job, { result, signal })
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
  if (signal.aborted || (error instanceof ProcessingWorkerError && error.code === 'LEASE_LOST')) {
    return
  }
  const failSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  await client.fail(job, failSignal).catch(() => undefined)
}

async function executeJob(
  client: ProcessingWorkerClientLike,
  {
    job,
    shutdown,
    options,
  }: {
    job: ProcessingJob
    shutdown: AbortSignal
    options: ProcessingRunnerOptions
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
    const engine = resolveEngineForTask({ task: job.task, engines: options.engines })
    hostSlot = await acquireJobSlot(options, { job, signal: workSignal })
    assertLease(workSignal)
    directory = await createWorkDirectory(options.workRoot)
    const paths = await prepareJobPaths(directory)
    await runJobPhases(client, { job, engine, paths, signal: workSignal,
      capabilities: options.capabilities, scratchOutputBytes: options.scratchOutputBytes })
  } catch (error) {
    if (error instanceof ProcessingWorkerError && error.code === 'LEASE_LOST') {
      leaseLost.abort()
    }
    await reportFailure(client, {
      job,
      signal: workSignal,
      error,
      timeoutMs: options.failTimeoutMs ?? DEFAULT_FAIL_TIMEOUT_MS,
    })
  } finally {
    stopRenewal.abort()
    await renewal
    if (directory !== undefined) await removeWorkDirectory(directory)
    if (hostSlot !== undefined) await hostSlot().catch(() => undefined)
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

function validateRunnerOptions(options: ProcessingRunnerOptions): {
  tasks: ProcessingTask[]
  concurrency: number
} {
  const tasks = normalizeTasks(options.tasks ?? DEFAULT_TASKS)
  const concurrency =
    options.concurrency === undefined
      ? DEFAULT_CONCURRENCY
      : normalizeConcurrency(options.concurrency)
  for (const task of tasks) resolveEngineForTask({ task, engines: options.engines })
  return { tasks, concurrency }
}

export async function runProcessingWorker(
  client: ProcessingWorkerClientLike,
  options: ProcessingRunnerOptions & { signal: AbortSignal },
): Promise<void> {
  const { tasks, concurrency } = validateRunnerOptions(options)
  const { signal } = options
  const admission = createScratchAdmission({ ...options, tasks, concurrency })
  const capabilities = options.capabilities ?? capabilityReport({ tasks, concurrency })
  const activeCount: ActiveCounter = { value: 0 }
  const heartbeat = heartbeatLoop(client, {
    tasks,
    concurrency,
    capabilities,
    resources: options.resources ?? createHostResourceReporter(),
    activeCount,
    signal,
    intervalMs: options.heartbeatMs ?? PROCESSING_HEARTBEAT_MS,
  })
  const active = new Set<Promise<void>>()
  try {
    while (!signal.aborted) {
      try {
        if (active.size >= concurrency) {
          await Promise.race(active)
          continue
        }
        signal.throwIfAborted()
        const reservation = await admission.reserve()
        if (reservation === undefined) {
          await delay(options.idlePollMs ?? DEFAULT_IDLE_POLL_MS, signal)
          continue
        }
        let started = false
        try {
          signal.throwIfAborted()
          const job = await client.claim(signal, reservation.inputLimit.toString())
          signal.throwIfAborted()
          if (job === null) {
            await delay(options.idlePollMs ?? DEFAULT_IDLE_POLL_MS, signal)
            continue
          }
          if (!reservation.useInput(expectedInputBytes(job))) {
            await reportFailure(client, { job, signal, error: new ProcessingWorkerError('INVALID_JOB'),
              timeoutMs: options.failTimeoutMs ?? DEFAULT_FAIL_TIMEOUT_MS })
            await delay(options.errorPollMs ?? DEFAULT_ERROR_POLL_MS, signal)
            continue
          }
          activeCount.value += 1
          const work = processProcessingJob(client, {
            job,
            signal,
            options: { ...options, scratchOutputBytes: admission.outputBytes },
          })
            .finally(() => {
              reservation.release()
              activeCount.value -= 1
              active.delete(work)
            })
            .catch(() => undefined)
          active.add(work)
          started = true
        } finally {
          if (!started) reservation.release()
        }
      } catch {
        await delay(options.errorPollMs ?? DEFAULT_ERROR_POLL_MS, signal)
      }
    }
  } finally {
    await Promise.allSettled([heartbeat, ...active])
  }
}
