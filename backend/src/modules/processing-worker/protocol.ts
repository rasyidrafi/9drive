import type { ProcessingResources } from '../workers/host-resources.js'

export const PROCESSING_TASKS = [
  'image.rendition',
  'video.rendition',
  'video.frame',
  'ai.preview',
  'people.thumbnail',
  'people.grouping',
] as const

export type ProcessingTask = (typeof PROCESSING_TASKS)[number]

export const MIN_PROCESSING_CONCURRENCY = 1
export const MAX_PROCESSING_CONCURRENCY = 8
export const PROCESSING_LEASE_MS = 120_000
export const PROCESSING_HEARTBEAT_MS = 15_000
export const PROCESSING_RENEW_MS = 40_000

export type ProcessingCapabilities = Record<string, unknown>

export type ProcessingJob = {
  id: string
  task: ProcessingTask
  leaseToken: string
  params: Record<string, unknown>
  inputBytes: string
  priority?: number
}

export type ProcessingHeartbeatOptions = {
  signal: AbortSignal
  concurrency?: number
  resources?: ProcessingResources
  capabilities?: ProcessingCapabilities
}

export type ProcessingRenewProgress = {
  progressPercent?: number
  etaSeconds?: number
}

export type ProcessingRenewOptions = ProcessingRenewProgress & {
  signal: AbortSignal
}

export type ProcessingCompleteOptions = {
  result: Record<string, unknown>
  signal: AbortSignal
}

export const PROCESSING_ERROR_CODES = {
  invalidJob: 'INVALID_JOB',
  invalidOutput: 'INVALID_OUTPUT',
  leaseLost: 'LEASE_LOST',
  inputUnavailable: 'INPUT_UNAVAILABLE',
  outputFailed: 'OUTPUT_FAILED',
} as const

export type ProcessingErrorCode =
  (typeof PROCESSING_ERROR_CODES)[keyof typeof PROCESSING_ERROR_CODES]

const INVALID_JOB_CODE: ProcessingErrorCode = PROCESSING_ERROR_CODES.invalidJob
const INVALID_OUTPUT_CODE: ProcessingErrorCode = PROCESSING_ERROR_CODES.invalidOutput
const LEASE_LOST_CODE: ProcessingErrorCode = PROCESSING_ERROR_CODES.leaseLost

export class ProcessingWorkerError extends Error {
  constructor(
    public readonly code: ProcessingErrorCode,
    public readonly status?: number,
  ) {
    super(code)
    this.name = 'ProcessingWorkerError'
  }
}

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/
const INPUT_BYTES = /^[1-9][0-9]{0,29}$/
const OUTPUT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,190}$/
const HEADER_VALUE = /^[^\s\x00-\x1f\x7f]{1,2048}$/
const MAX_INPUT_BYTES = BigInt(Number.MAX_SAFE_INTEGER)
const MAX_PROGRESS_PERCENT = 100
const MAX_ETA_SECONDS = 604_800
const MAX_HOST_ID_LENGTH = 128
const STATUS_UNAUTHORIZED = 401
const STATUS_FORBIDDEN = 403
const STATUS_NOT_FOUND = 404
const STATUS_CONFLICT = 409
const STATUS_GONE = 410
const LEASE_LOST_STATUSES = new Set([
  STATUS_UNAUTHORIZED,
  STATUS_FORBIDDEN,
  STATUS_NOT_FOUND,
  STATUS_CONFLICT,
  STATUS_GONE,
])
const RESOURCE_KEYS = new Set([
  'cpuPercent',
  'memoryBytes',
  'memoryLimitBytes',
  'gpuMemoryBytes',
  'activeJobs',
  'hostId',
])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isProcessingTask(value: unknown): value is ProcessingTask {
  return typeof value === 'string' && (PROCESSING_TASKS as readonly string[]).includes(value)
}

export function isProcessingConcurrency(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_PROCESSING_CONCURRENCY &&
    value <= MAX_PROCESSING_CONCURRENCY
  )
}

export function isLease(value: unknown): value is string {
  return typeof value === 'string' && HEADER_VALUE.test(value)
}

export function isJobId(value: unknown): value is string {
  return typeof value === 'string' && JOB_ID.test(value)
}

export function isOutputName(value: unknown): value is string {
  return typeof value === 'string' && OUTPUT_NAME.test(value)
}

export function normalizeTasks(value: unknown): ProcessingTask[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PROCESSING_TASKS.length) {
    throw new ProcessingWorkerError(INVALID_JOB_CODE)
  }
  const tasks: ProcessingTask[] = []
  for (const entry of value) {
    if (!isProcessingTask(entry) || tasks.includes(entry)) {
      throw new ProcessingWorkerError(INVALID_JOB_CODE)
    }
    tasks.push(entry)
  }
  return tasks
}

export function normalizeConcurrency(value: unknown): number {
  if (!isProcessingConcurrency(value)) throw new ProcessingWorkerError(INVALID_JOB_CODE)
  return value
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isHostId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_HOST_ID_LENGTH
  )
}

function validateResourceValue(key: string, value: unknown): void {
  const valid =
    key === 'cpuPercent'
      ? typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= MAX_PROGRESS_PERCENT
      : key === 'hostId'
        ? isHostId(value)
        : isNonNegativeInteger(value)
  if (!valid) throw new ProcessingWorkerError(INVALID_JOB_CODE)
}

function validateResourceEntries(entries: [string, unknown][], result: ProcessingResources): void {
  for (const [key, value] of entries) {
    if (!RESOURCE_KEYS.has(key)) throw new ProcessingWorkerError(INVALID_JOB_CODE)
    validateResourceValue(key, value)
    switch (key) {
      case 'cpuPercent':
        result.cpuPercent = value as number
        break
      case 'memoryBytes':
        result.memoryBytes = value as number
        break
      case 'memoryLimitBytes':
        result.memoryLimitBytes = value as number
        break
      case 'gpuMemoryBytes':
        result.gpuMemoryBytes = value as number
        break
      case 'activeJobs':
        result.activeJobs = value as number
        break
      case 'hostId':
        result.hostId = value as string
        break
      default:
        throw new ProcessingWorkerError(INVALID_JOB_CODE)
    }
  }
}

export function normalizeResources(value: unknown): ProcessingResources {
  if (!isRecord(value)) throw new ProcessingWorkerError(INVALID_JOB_CODE)
  const result: ProcessingResources = {}
  validateResourceEntries(Object.entries(value), result)
  return result
}

export function normalizeCapabilities(value: unknown): ProcessingCapabilities {
  if (!isRecord(value)) throw new ProcessingWorkerError(INVALID_JOB_CODE)
  return value
}

function isProgressPercent(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_PROGRESS_PERCENT
  )
}

function isEtaSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_ETA_SECONDS
  )
}

export function renewBody(progress: ProcessingRenewProgress): ProcessingRenewProgress {
  const body: ProcessingRenewProgress = {}
  if (progress.progressPercent !== undefined) {
    if (!isProgressPercent(progress.progressPercent)) throw new ProcessingWorkerError(INVALID_JOB_CODE)
    body.progressPercent = progress.progressPercent
  }
  if (progress.etaSeconds !== undefined) {
    if (!isEtaSeconds(progress.etaSeconds)) throw new ProcessingWorkerError(INVALID_JOB_CODE)
    body.etaSeconds = progress.etaSeconds
  }
  return body
}

const MAX_JOB_PRIORITY = 4

function validJobPriority(value: Record<string, unknown>): boolean {
  const priority = value.priority
  return !('priority' in value) ||
    (typeof priority === 'number' && Number.isInteger(priority) && priority >= 0 && priority <= MAX_JOB_PRIORITY)
}

export function parseProcessingJob(value: unknown): ProcessingJob {
  if (!isRecord(value)) throw new ProcessingWorkerError(INVALID_JOB_CODE)
  const { id, task, leaseToken, params, inputBytes, priority } = value
  if (
    !isJobId(id) ||
    !isProcessingTask(task) ||
    !isLease(leaseToken) ||
    !isRecord(params) ||
    typeof inputBytes !== 'string' ||
    !INPUT_BYTES.test(inputBytes) ||
    !validJobPriority(value)
  ) {
    throw new ProcessingWorkerError(INVALID_JOB_CODE)
  }
  return { id, task, leaseToken, params, inputBytes, ...(priority === undefined ? {} : { priority: priority as number }) }
}

export function claimFrom(value: unknown): ProcessingJob | null {
  if (!isRecord(value) || !('job' in value)) throw new ProcessingWorkerError(INVALID_JOB_CODE)
  const raw = value.job
  if (raw === null) return null
  return parseProcessingJob(raw)
}

export function validateLeaseJob(job: ProcessingJob): void {
  if (!isJobId(job.id) || !isProcessingTask(job.task) || !isLease(job.leaseToken)) {
    throw new ProcessingWorkerError(INVALID_JOB_CODE)
  }
}

export function expectedInputBytes(job: ProcessingJob): bigint {
  validateLeaseJob(job)
  if (!INPUT_BYTES.test(job.inputBytes)) {
    throw new ProcessingWorkerError(INVALID_JOB_CODE)
  }
  const expected = BigInt(job.inputBytes)
  if (expected > MAX_INPUT_BYTES) throw new ProcessingWorkerError(INVALID_JOB_CODE)
  return expected
}

export function failure(
  status: number,
  { leased, code }: { leased: boolean; code: ProcessingErrorCode },
): ProcessingWorkerError {
  if (leased && LEASE_LOST_STATUSES.has(status)) {
    return new ProcessingWorkerError(LEASE_LOST_CODE, status)
  }
  return new ProcessingWorkerError(code, status)
}

export function assertResultRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new ProcessingWorkerError(INVALID_OUTPUT_CODE)
  return value
}
