import { workerCapacityCode } from '../workers/capacity.js'
import { isProfileId } from '../compression/profile-id.js'
import type { SkipDetail } from '../compression/skip.js'
import { acceptsOutput, isOutputMime, savesEnough, type OutputMime } from '../compression/policy.js'

const MAX_JSON_BYTES = 65_536
const MAX_CHUNK_BYTES = 67_108_864
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const STATUS_REQUEST_TIMEOUT = 408
const STATUS_UNAUTHORIZED = 401
const STATUS_FORBIDDEN = 403
const STATUS_NOT_FOUND = 404
const STATUS_CONFLICT = 409
const STATUS_GONE = 410
const STATUS_TOO_EARLY = 425
const STATUS_TOO_MANY_REQUESTS = 429
const SERVER_ERROR_MIN = 500
const LEASE_LOST_STATUSES = new Set([STATUS_UNAUTHORIZED, STATUS_FORBIDDEN, STATUS_NOT_FOUND, STATUS_CONFLICT, STATUS_GONE])
const PUT_LEASE_LOST_STATUSES = new Set([STATUS_UNAUTHORIZED, STATUS_FORBIDDEN, STATUS_NOT_FOUND, STATUS_GONE])
const RETRYABLE_UPLOAD_STATUSES = new Set([STATUS_REQUEST_TIMEOUT, STATUS_CONFLICT, STATUS_TOO_EARLY, STATUS_TOO_MANY_REQUESTS])

export type CompressionTask = 'image.compress' | 'video.compress'
export type CompressionSkipReason = 'unsupported' | 'insufficient'
export type CompressionOutputMime = OutputMime
export type CompressionJob = { profileId?: string; id: string; task: CompressionTask; mimeType: string; sizeBytes: string; leaseToken: string; directS3?: true; stages?: true; clips?: true }
export type CompressionOutputDeclaration = { sizeBytes: string; mimeType: CompressionOutputMime; sha256: string }
export type CompressionOutputSession = { offset: number; chunkSize: number }

type JobRequest = { job: CompressionJob; signal: AbortSignal }
export type DownloadInputOptions = JobRequest & { destination: string; onBytes?: (bytes: number) => void }
export type SkipOptions = JobRequest & { reason: CompressionSkipReason; detail?: SkipDetail }
export type OpenOutputOptions = JobRequest & { declaration: CompressionOutputDeclaration }
export type PutOutputOptions = JobRequest & { chunk: Buffer; start: number; total: number; mimeType: CompressionOutputMime }
export type UploadOutputOptions = OpenOutputOptions & { filePath: string; onBytes?: (bytes: number) => void }
export type UploadClipOptions = { job: CompressionJob; side: 'original' | 'output'; bytes: Buffer; signal: AbortSignal }
export type CompressionWorkerErrorCode = 'INVALID_JOB' | 'INVALID_OUTPUT' | 'LEASE_LOST' | 'INPUT_UNAVAILABLE' | 'OUTPUT_FAILED' | 'INSUFFICIENT_DISK_SPACE' | 'WORKER_CAPACITY'

// WHY: The fail wire contract carries only stable codes. LEASE_LOST is never reported (the scheduler owns lease recovery), and WORKER_FAILED is the documented fallback for old workers that send no code.
export type CompressionFailureCode = Exclude<CompressionWorkerErrorCode, 'LEASE_LOST'> | 'WORKER_FAILED'
export const FAILURE_CODES = ['INVALID_JOB', 'INVALID_OUTPUT', 'INPUT_UNAVAILABLE', 'OUTPUT_FAILED', 'INSUFFICIENT_DISK_SPACE', 'WORKER_CAPACITY', 'WORKER_FAILED'] as const satisfies readonly CompressionFailureCode[]

export function isFailureCode(value: unknown): value is CompressionFailureCode {
  return typeof value === 'string' && (FAILURE_CODES as readonly string[]).includes(value)
}

export type FailOptions = { job: CompressionJob; signal: AbortSignal; code?: CompressionFailureCode }

// WHY: The review-clip byte bound is shared by the worker client (pre-flight) and the API clip planner; both enforce it before any S3 traffic.
export const clipLimit = 4_194_304
const CLIP_MIN_BYTES = 32
const FTYP_OFFSET = 4
const FTYP = 'ftyp'

export function isClipBytes(bytes: unknown): bytes is Buffer {
  return Buffer.isBuffer(bytes) && bytes.length >= CLIP_MIN_BYTES && bytes.length <= clipLimit &&
    bytes.toString('latin1', FTYP_OFFSET, FTYP_OFFSET + FTYP.length) === FTYP
}

export class CompressionWorkerError extends Error {
  constructor(public readonly code: CompressionWorkerErrorCode, public readonly status?: number) {
    super(code)
    this.name = 'CompressionWorkerError'
  }
}

export function isInsufficientDiskSpace(error: unknown): boolean {
  return workerCapacityCode(error) === 'INSUFFICIENT_DISK_SPACE'
}

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/
const INPUT_SIZE = /^[1-9][0-9]{0,29}$/
// WHY: Matches the backend's declaration validation.
const OUTPUT_SIZE = /^[1-9][0-9]{0,17}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const OFFSET = /^[0-9]{1,30}$/
const MIME_TYPE = /^[\x21-\x7e]{1,191}$/
const HEADER_VALUE = /^[^\s\x00-\x1f\x7f]{1,2048}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJobId(value: unknown): value is string {
  return typeof value === 'string' && JOB_ID.test(value)
}

export function isLease(value: unknown): value is string {
  return typeof value === 'string' && HEADER_VALUE.test(value)
}

export function isTask(value: unknown): value is CompressionTask {
  return value === 'image.compress' || value === 'video.compress'
}

export function assertSkipReason(value: unknown): asserts value is CompressionSkipReason {
  if (value !== 'unsupported' && value !== 'insufficient') throw new CompressionWorkerError('INVALID_JOB')
}

export function outputMimeForTask(task: CompressionTask): CompressionOutputMime {
  switch (task) {
    case 'image.compress':
      return 'image/webp'
    case 'video.compress':
      return 'video/mp4'
    default:
      throw new CompressionWorkerError('INVALID_JOB')
  }
}

function claimProfile(task: unknown, profileId: unknown) {
  if (profileId === undefined) return {}
  if (task !== 'video.compress' || !isProfileId(profileId)) throw new CompressionWorkerError('INVALID_JOB')
  return { profileId }
}

function parseCompressionJob(value: unknown): CompressionJob {
  if (!isRecord(value)) throw new CompressionWorkerError('INVALID_JOB')
  const { id, task, mimeType, sizeBytes, leaseToken, profileId } = value
  if (!isJobId(id) || !isTask(task) || typeof mimeType !== 'string' || !MIME_TYPE.test(mimeType) ||
      typeof sizeBytes !== 'string' || !INPUT_SIZE.test(sizeBytes) || !isLease(leaseToken)) {
    throw new CompressionWorkerError('INVALID_JOB')
  }
  return { id, task, mimeType, sizeBytes, leaseToken, ...claimProfile(task, profileId), ...(value.directS3 === true ? { directS3: true } : {}) }
}

export function claimFrom(value: unknown): CompressionJob | null {
  if (!isRecord(value) || !('job' in value)) throw new CompressionWorkerError('INVALID_JOB')
  const raw = value.job
  if (raw === null) return null
  return parseCompressionJob(raw)
}

function parseDeclaration(value: unknown): CompressionOutputDeclaration {
  if (!isRecord(value)) throw new CompressionWorkerError('INVALID_OUTPUT')
  const { sizeBytes, mimeType, sha256 } = value
  if (typeof sizeBytes !== 'string' || !OUTPUT_SIZE.test(sizeBytes) ||
      !isOutputMime(mimeType) ||
      typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
  return { sizeBytes, mimeType, sha256 }
}

export function declarationFor(job: CompressionJob, declaration: unknown): { total: bigint; mimeType: CompressionOutputMime } {
  if (!isTask(job.task) || !INPUT_SIZE.test(job.sizeBytes)) throw new CompressionWorkerError('INVALID_OUTPUT')
  const normalized = parseDeclaration(declaration)
  const { mimeType } = normalized
  if (!acceptsOutput(job.task, mimeType)) throw new CompressionWorkerError('INVALID_OUTPUT')
  const total = BigInt(normalized.sizeBytes)
  if (!savesEnough(BigInt(job.sizeBytes), total) || total > MAX_SAFE_BIGINT) {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
  return { total, mimeType }
}

export function expectedInputBytes(job: CompressionJob): bigint {
  if (!isTask(job.task) || !INPUT_SIZE.test(job.sizeBytes) || !isJobId(job.id) || !isLease(job.leaseToken)) {
    throw new CompressionWorkerError('INVALID_JOB')
  }
  const expected = BigInt(job.sizeBytes)
  if (expected > MAX_SAFE_BIGINT) throw new CompressionWorkerError('INVALID_JOB')
  return expected
}

export function failure(status: number, { leased, code }: { leased: boolean; code: CompressionWorkerErrorCode }): CompressionWorkerError {
  if (leased && LEASE_LOST_STATUSES.has(status)) return new CompressionWorkerError('LEASE_LOST', status)
  return new CompressionWorkerError(code, status)
}

export function putOutputFailure(status: number): CompressionWorkerError {
  return PUT_LEASE_LOST_STATUSES.has(status)
    ? new CompressionWorkerError('LEASE_LOST', status)
    : new CompressionWorkerError('OUTPUT_FAILED', status)
}

export function retryableUploadFailure(error: CompressionWorkerError): boolean {
  if (error.code === 'LEASE_LOST' || error.code === 'INVALID_OUTPUT' || error.code === 'INVALID_JOB') return false
  if (error.code !== 'OUTPUT_FAILED') return false
  if (error.status === undefined) return true
  return RETRYABLE_UPLOAD_STATUSES.has(error.status) || error.status >= SERVER_ERROR_MIN
}

export async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined)
}

async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  if (response.body === null) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      const value: unknown = result.value
      if (!(value instanceof Uint8Array)) throw new CompressionWorkerError('INVALID_JOB')
      size += value.byteLength
      if (size > limit) throw new CompressionWorkerError('INVALID_JOB')
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, size)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function readJson(response: Response, code: CompressionWorkerErrorCode): Promise<unknown> {
  let body: Buffer
  try {
    body = await boundedBody(response, MAX_JSON_BYTES)
  } catch {
    throw new CompressionWorkerError(code, response.status)
  }
  try {
    return JSON.parse(body.toString('utf8')) as unknown
  } catch {
    throw new CompressionWorkerError(code, response.status)
  }
}

export async function readOutputJson(response: Response): Promise<unknown> {
  try {
    return await readJson(response, 'INVALID_OUTPUT')
  } catch {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
}

function parseOffset(value: unknown, limit: bigint): bigint {
  if (typeof value !== 'string' || !OFFSET.test(value)) throw new CompressionWorkerError('INVALID_OUTPUT')
  const offset = BigInt(value)
  if (offset > limit || offset > MAX_SAFE_BIGINT) throw new CompressionWorkerError('INVALID_OUTPUT')
  return offset
}

export function parseOutputSession(value: unknown, total: bigint): CompressionOutputSession {
  if (!isRecord(value)) throw new CompressionWorkerError('INVALID_OUTPUT')
  const offset = parseOffset(value.offset, total)
  const chunkSize = value.chunkSize
  if (typeof chunkSize !== 'number' || !Number.isSafeInteger(chunkSize) ||
      chunkSize <= 0 || chunkSize > MAX_CHUNK_BYTES) {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
  return { offset: Number(offset), chunkSize }
}

export function parseOutputOffset(value: unknown, total: number): number {
  if (!isRecord(value)) throw new CompressionWorkerError('INVALID_OUTPUT')
  return Number(parseOffset(value.offset, BigInt(total)))
}

function isPutChunkValid(chunk: Buffer): boolean {
  return Buffer.isBuffer(chunk) && chunk.length > 0
}

function isPutRangeValid({ start, total, length }: { start: number; total: number; length: number }): boolean {
  return Number.isSafeInteger(start) && Number.isSafeInteger(total) &&
    start >= 0 && total > 0 && start + length <= total
}

function isPutMimeValid(mimeType: CompressionOutputMime): boolean {
  return typeof mimeType === 'string' && MIME_TYPE.test(mimeType)
}

export function validatePutOutput({ chunk, start, total, mimeType }: {
  chunk: Buffer
  start: number
  total: number
  mimeType: CompressionOutputMime
}): void {
  if (!isPutChunkValid(chunk) || !isPutRangeValid({ start, total, length: chunk.length }) ||
      !isPutMimeValid(mimeType)) {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
}
