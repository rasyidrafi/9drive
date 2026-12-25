import { savesEnough } from '../compression/policy.js'
import { open, unlink } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

const MAX_JSON_BYTES = 64 * 1024
const MAX_CHUNK_BYTES = 64 * 1024 * 1024
const API_TIMEOUT_MS = 15_000
const TRANSFER_TIMEOUT_MS = 30 * 60_000
// /complete runs provider validation on the backend (bounded at 30 minutes);
// the worker must wait beyond that bound instead of aborting the request early.
const COMPLETE_TIMEOUT_MS = 31 * 60_000
const MAX_STALLED_UPLOAD_ATTEMPTS = 5
const RETRY_DELAY_MS = 100
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

export type CompressionTask = 'image.compress' | 'video.compress'
export type CompressionSkipReason = 'unsupported' | 'insufficient'
export type CompressionOutputMime = 'image/webp' | 'video/mp4'

export interface CompressionJob {
  id: string
  task: CompressionTask
  mimeType: string
  sizeBytes: string
  leaseToken: string
}

export interface CompressionOutputDeclaration {
  sizeBytes: string
  mimeType: CompressionOutputMime
  sha256: string
}

export interface CompressionOutputSession {
  offset: number
  chunkSize: number
}

export type CompressionWorkerErrorCode =
  | 'INVALID_JOB'
  | 'INVALID_OUTPUT'
  | 'LEASE_LOST'
  | 'INPUT_UNAVAILABLE'
  | 'OUTPUT_FAILED'

export class CompressionWorkerError extends Error {
  constructor(public readonly code: CompressionWorkerErrorCode, public readonly status?: number) {
    super(code)
    this.name = 'CompressionWorkerError'
  }
}

export interface CompressionClientOptions {
  apiTimeoutMs?: number
  transferTimeoutMs?: number
  completeTimeoutMs?: number
  maxStalledUploadAttempts?: number
  retryDelayMs?: number
}

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/
const INPUT_SIZE = /^[1-9][0-9]{0,29}$/
// Matches the backend's declaration validation.
const OUTPUT_SIZE = /^[1-9][0-9]{0,17}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const OFFSET = /^[0-9]{1,30}$/
const MIME_TYPE = /^[\x21-\x7e]{1,191}$/
const HEADER_VALUE = /^[^\s\x00-\x1f\x7f]{1,2048}$/

function isTask(value: unknown): value is CompressionTask {
  return value === 'image.compress' || value === 'video.compress'
}

function isJobId(value: unknown): value is string {
  return typeof value === 'string' && JOB_ID.test(value)
}

function isLease(value: unknown): value is string {
  return typeof value === 'string' && HEADER_VALUE.test(value)
}

export function outputMimeForTask(task: CompressionTask): CompressionOutputMime {
  if (task === 'image.compress') return 'image/webp'
  if (task === 'video.compress') return 'video/mp4'
  throw new CompressionWorkerError('INVALID_JOB')
}

function claimFrom(value: unknown): CompressionJob | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('job' in value)) {
    throw new CompressionWorkerError('INVALID_JOB')
  }
  const job = (value as { job?: unknown }).job
  if (job === null) return null
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    throw new CompressionWorkerError('INVALID_JOB')
  }
  const raw = job as Record<string, unknown>
  if (!isJobId(raw.id) || !isTask(raw.task) || typeof raw.mimeType !== 'string' || !MIME_TYPE.test(raw.mimeType) ||
      typeof raw.sizeBytes !== 'string' || !INPUT_SIZE.test(raw.sizeBytes) || !isLease(raw.leaseToken)) {
    throw new CompressionWorkerError('INVALID_JOB')
  }
  return {
    id: raw.id,
    task: raw.task,
    mimeType: raw.mimeType,
    sizeBytes: raw.sizeBytes,
    leaseToken: raw.leaseToken,
  }
}

function declarationFor(job: CompressionJob, declaration: CompressionOutputDeclaration): { total: bigint; mimeType: CompressionOutputMime } {
  if (!declaration || typeof declaration !== 'object' || Array.isArray(declaration)) {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
  if (!isTask(job.task) || !INPUT_SIZE.test(job.sizeBytes)) {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
  const mimeType = outputMimeForTask(job.task)
  if (declaration.mimeType !== mimeType || typeof declaration.sizeBytes !== 'string' || !OUTPUT_SIZE.test(declaration.sizeBytes) ||
      typeof declaration.sha256 !== 'string' || !SHA256_HEX.test(declaration.sha256)) {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
  const total = BigInt(declaration.sizeBytes)
  if (!savesEnough(BigInt(job.sizeBytes), total) || total > MAX_SAFE_BIGINT) {
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
  return { total, mimeType }
}

function failure(status: number, leased: boolean, code: CompressionWorkerErrorCode): CompressionWorkerError {
  if (leased && [401, 403, 404, 409, 410].includes(status)) {
    return new CompressionWorkerError('LEASE_LOST', status)
  }
  return new CompressionWorkerError(code, status)
}

async function discard(response: Response) {
  await response.body?.cancel().catch(() => undefined)
}

async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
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

function retryableUploadFailure(error: CompressionWorkerError): boolean {
  if (error.code === 'LEASE_LOST' || error.code === 'INVALID_OUTPUT' || error.code === 'INVALID_JOB') return false
  if (error.code !== 'OUTPUT_FAILED') return false
  if (error.status === undefined) return true
  return error.status === 408 || error.status === 409 || error.status === 425 || error.status === 429 || error.status >= 500
}

export class CompressionWorkerClient {
  private readonly base: string
  private readonly apiTimeoutMs: number
  private readonly transferTimeoutMs: number
  private readonly completeTimeoutMs: number
  private readonly maxStalledUploadAttempts: number
  private readonly retryDelayMs: number

  constructor(base: string, private readonly token: string, options: CompressionClientOptions = {}) {
    let url: URL
    try { url = new URL(base) } catch { throw new Error('Invalid compression worker configuration.') }
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['backend', 'localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) || url.username || url.password || url.search || url.hash ||
        !isLease(token)) {
      throw new Error('Invalid compression worker configuration.')
    }
    this.base = url.toString().replace(/\/+$/, '')
    this.apiTimeoutMs = options.apiTimeoutMs ?? API_TIMEOUT_MS
    this.transferTimeoutMs = options.transferTimeoutMs ?? TRANSFER_TIMEOUT_MS
    this.completeTimeoutMs = options.completeTimeoutMs ?? COMPLETE_TIMEOUT_MS
    this.maxStalledUploadAttempts = options.maxStalledUploadAttempts ?? MAX_STALLED_UPLOAD_ATTEMPTS
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS
  }

  private async request(path: string, init: RequestInit, signal: AbortSignal, timeoutMs: number,
    code: CompressionWorkerErrorCode): Promise<Response> {
    try {
      return await fetch(`${this.base}${path}`, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        headers: { Authorization: `Bearer ${this.token}`, ...init.headers },
      })
    } catch {
      // Fetch errors may include URLs or credentials; expose only a static code.
      throw new CompressionWorkerError(code)
    }
  }

  private async json(response: Response, code: CompressionWorkerErrorCode): Promise<unknown> {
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

  private async pause(attempt: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new CompressionWorkerError('LEASE_LOST')
    const delay = Math.min(2_000, this.retryDelayMs * 2 ** Math.max(0, attempt - 1))
    if (delay <= 0) return
    try {
      await sleep(delay, undefined, { signal })
    } catch {
      throw new CompressionWorkerError('LEASE_LOST')
    }
    if (signal.aborted) throw new CompressionWorkerError('LEASE_LOST')
  }

  async heartbeat(tasks: CompressionTask[], signal: AbortSignal): Promise<void> {
    if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > 2 || tasks.some(task => !isTask(task))) {
      throw new CompressionWorkerError('INVALID_JOB')
    }
    const response = await this.request('/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks, capacity: 1 }),
    }, signal, this.apiTimeoutMs, 'INPUT_UNAVAILABLE')
    await discard(response)
    if (!response.ok) throw new CompressionWorkerError('INPUT_UNAVAILABLE', response.status)
  }

  async claim(signal: AbortSignal): Promise<CompressionJob | null> {
    const response = await this.request('/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }, signal, this.apiTimeoutMs, 'INPUT_UNAVAILABLE')
    if (!response.ok) {
      await discard(response)
      throw new CompressionWorkerError('INPUT_UNAVAILABLE', response.status)
    }
    return claimFrom(await this.json(response, 'INPUT_UNAVAILABLE'))
  }

  async renew(job: CompressionJob, signal: AbortSignal): Promise<void> {
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Compression-Lease': job.leaseToken },
      body: '{}',
    }, signal, this.apiTimeoutMs, 'INPUT_UNAVAILABLE')
    await discard(response)
    if (!response.ok) throw failure(response.status, true, 'INPUT_UNAVAILABLE')
  }

  /**
   * Stream the source bytes into a new private file. The declared length is
   * enforced without buffering the whole input; a partial file is removed on
   * every failure or cancellation.
   */
  async downloadInput(job: CompressionJob, destination: string, signal: AbortSignal): Promise<void> {
    if (!isTask(job.task) || !INPUT_SIZE.test(job.sizeBytes) || !isJobId(job.id) || !isLease(job.leaseToken)) {
      throw new CompressionWorkerError('INVALID_JOB')
    }
    const expected = BigInt(job.sizeBytes)
    if (expected > MAX_SAFE_BIGINT) throw new CompressionWorkerError('INVALID_JOB')
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/input`, {
      method: 'GET',
      headers: { 'X-Compression-Lease': job.leaseToken, 'Accept-Encoding': 'identity' },
    }, signal, this.transferTimeoutMs, 'INPUT_UNAVAILABLE')
    if (response.status !== 200) {
      await discard(response)
      throw failure(response.status, true, 'INPUT_UNAVAILABLE')
    }
    const encoding = response.headers.get('content-encoding')
    const declared = response.headers.get('content-length')
    if ((encoding !== null && encoding.toLowerCase() !== 'identity') ||
        (declared !== null && (!/^[0-9]+$/.test(declared) || BigInt(declared) !== expected)) ||
        !response.body) {
      await discard(response)
      throw new CompressionWorkerError('INPUT_UNAVAILABLE')
    }
    let handle
    try {
      handle = await open(destination, 'wx', 0o600)
    } catch {
      await discard(response)
      throw new CompressionWorkerError('INPUT_UNAVAILABLE')
    }
    const reader = response.body.getReader()
    let received = 0n
    let position = 0
    let complete = false
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        const buffer = Buffer.from(value)
        received += BigInt(buffer.length)
        if (received > expected) throw new CompressionWorkerError('INPUT_UNAVAILABLE')
        let offset = 0
        while (offset < buffer.length) {
          const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position)
          if (bytesWritten <= 0) throw new CompressionWorkerError('INPUT_UNAVAILABLE')
          offset += bytesWritten
          position += bytesWritten
          if (!Number.isSafeInteger(position)) throw new CompressionWorkerError('INPUT_UNAVAILABLE')
        }
      }
      if (received !== expected) throw new CompressionWorkerError('INPUT_UNAVAILABLE')
      complete = true
    } catch (error) {
      if (error instanceof CompressionWorkerError) throw error
      throw new CompressionWorkerError('INPUT_UNAVAILABLE')
    } finally {
      await reader.cancel().catch(() => undefined)
      await handle.close().catch(() => undefined)
      if (!complete) await unlink(destination).catch(() => undefined)
    }
  }

  async skip(job: CompressionJob, reason: CompressionSkipReason, signal: AbortSignal): Promise<void> {
    if (reason !== 'unsupported' && reason !== 'insufficient') throw new CompressionWorkerError('INVALID_JOB')
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/skip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Compression-Lease': job.leaseToken },
      body: JSON.stringify({ reason }),
    }, signal, this.apiTimeoutMs, 'INPUT_UNAVAILABLE')
    await discard(response)
    if (!response.ok) throw failure(response.status, true, 'INPUT_UNAVAILABLE')
  }

  async fail(job: CompressionJob, signal: AbortSignal): Promise<void> {
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/fail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Compression-Lease': job.leaseToken },
      body: '{}',
    }, signal, this.apiTimeoutMs, 'INPUT_UNAVAILABLE')
    await discard(response)
    if (!response.ok) throw failure(response.status, true, 'INPUT_UNAVAILABLE')
  }

  async openOutput(job: CompressionJob, declaration: CompressionOutputDeclaration, signal: AbortSignal): Promise<CompressionOutputSession> {
    const { total } = declarationFor(job, declaration)
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/output`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Compression-Lease': job.leaseToken },
      body: JSON.stringify({
        sizeBytes: declaration.sizeBytes,
        mimeType: declaration.mimeType,
        sha256: declaration.sha256,
      }),
    }, signal, this.apiTimeoutMs, 'OUTPUT_FAILED')
    if (!response.ok) {
      await discard(response)
      throw failure(response.status, true, 'OUTPUT_FAILED')
    }
    let value: unknown
    try {
      value = await this.json(response, 'INVALID_OUTPUT')
    } catch {
      throw new CompressionWorkerError('INVALID_OUTPUT')
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CompressionWorkerError('INVALID_OUTPUT')
    const raw = value as Record<string, unknown>
    if (typeof raw.offset !== 'string' || !OFFSET.test(raw.offset) ||
        typeof raw.chunkSize !== 'number' || !Number.isSafeInteger(raw.chunkSize) ||
        raw.chunkSize <= 0 || raw.chunkSize > MAX_CHUNK_BYTES) {
      throw new CompressionWorkerError('INVALID_OUTPUT')
    }
    const offset = BigInt(raw.offset)
    if (offset > total || offset > MAX_SAFE_BIGINT) throw new CompressionWorkerError('INVALID_OUTPUT')
    return { offset: Number(offset), chunkSize: raw.chunkSize }
  }

  async putOutput(job: CompressionJob, chunk: Buffer, start: number, total: number,
    mimeType: CompressionOutputMime, signal: AbortSignal): Promise<number> {
    if (!Buffer.isBuffer(chunk) || chunk.length === 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(total) ||
        start < 0 || total <= 0 || start + chunk.length > total || typeof mimeType !== 'string' || !MIME_TYPE.test(mimeType)) {
      throw new CompressionWorkerError('INVALID_OUTPUT')
    }
    const range = `bytes ${start}-${start + chunk.length - 1}/${total}`
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/output`, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
        'Content-Range': range,
        'X-Compression-Lease': job.leaseToken,
      },
      body: new Uint8Array(chunk),
    }, signal, this.transferTimeoutMs, 'OUTPUT_FAILED')
    if (!response.ok) {
      const status = response.status
      await discard(response)
      if (status === 401 || status === 403 || status === 404 || status === 410) {
        throw new CompressionWorkerError('LEASE_LOST', status)
      }
      throw new CompressionWorkerError('OUTPUT_FAILED', status)
    }
    let value: unknown
    try {
      value = await this.json(response, 'INVALID_OUTPUT')
    } catch {
      throw new CompressionWorkerError('INVALID_OUTPUT')
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CompressionWorkerError('INVALID_OUTPUT')
    const raw = value as Record<string, unknown>
    if (typeof raw.offset !== 'string' || !OFFSET.test(raw.offset)) throw new CompressionWorkerError('INVALID_OUTPUT')
    const offset = BigInt(raw.offset)
    if (offset > BigInt(total) || offset > MAX_SAFE_BIGINT) throw new CompressionWorkerError('INVALID_OUTPUT')
    return Number(offset)
  }

  async complete(job: CompressionJob, signal: AbortSignal): Promise<void> {
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Compression-Lease': job.leaseToken },
      body: '{}',
    }, signal, this.completeTimeoutMs, 'OUTPUT_FAILED')
    await discard(response)
    if (!response.ok) throw failure(response.status, true, 'OUTPUT_FAILED')
  }

  /**
   * Upload a local output file in bounded chunks, declaring its exact length,
   * type and SHA-256 first. A partial PUT offset is accepted as progress and
   * the next request reads a fresh chunk from the new file offset. Lost or
   * rejected requests reconcile the durable offset with POST /output before
   * retrying, and stalled attempts are bounded.
   */
  async uploadOutput(job: CompressionJob, filePath: string,
    declaration: CompressionOutputDeclaration, signal: AbortSignal): Promise<void> {
    const { total: totalBig, mimeType } = declarationFor(job, declaration)
    const total = Number(totalBig)
    let handle
    try {
      handle = await open(filePath, 'r')
      const info = await handle.stat({ bigint: true })
      if (!info.isFile() || info.size !== totalBig || info.size <= 0n) {
        throw new CompressionWorkerError('INVALID_OUTPUT')
      }
    } catch (error) {
      await handle?.close().catch(() => undefined)
      if (error instanceof CompressionWorkerError) throw error
      throw new CompressionWorkerError('INVALID_OUTPUT')
    }
    try {
      let stalled = 0
      let session: CompressionOutputSession | undefined
      while (!session) {
        if (signal.aborted) throw new CompressionWorkerError('LEASE_LOST')
        try {
          session = await this.openOutput(job, declaration, signal)
        } catch (error) {
          if (!(error instanceof CompressionWorkerError)) throw error
          if (error.code === 'LEASE_LOST' || signal.aborted) {
            throw error.code === 'LEASE_LOST' ? error : new CompressionWorkerError('LEASE_LOST')
          }
          if (!retryableUploadFailure(error)) throw error
          stalled++
          if (stalled >= this.maxStalledUploadAttempts) throw error
          await this.pause(stalled, signal)
        }
      }
      let current = session.offset
      let chunkSize = session.chunkSize
      stalled = 0
      while (current < total) {
        if (signal.aborted) throw new CompressionWorkerError('LEASE_LOST')
        const length = Math.min(chunkSize, total - current)
        const chunk = Buffer.allocUnsafe(length)
        let filled = 0
        while (filled < length) {
          const { bytesRead } = await handle.read(chunk, filled, length - filled, current + filled)
          if (bytesRead <= 0) throw new CompressionWorkerError('INVALID_OUTPUT')
          filled += bytesRead
        }
        let next: number
        try {
          next = await this.putOutput(job, chunk, current, total, mimeType, signal)
        } catch (error) {
          if (!(error instanceof CompressionWorkerError)) throw error
          if (error.code === 'LEASE_LOST' || signal.aborted) {
            throw error.code === 'LEASE_LOST' ? error : new CompressionWorkerError('LEASE_LOST')
          }
          if (!retryableUploadFailure(error)) throw error
          stalled++
          if (stalled >= this.maxStalledUploadAttempts) throw error
          await this.pause(stalled, signal)
          let reconciled: CompressionOutputSession | undefined
          while (!reconciled) {
            try {
              reconciled = await this.openOutput(job, declaration, signal)
            } catch (reconcileError) {
              if (!(reconcileError instanceof CompressionWorkerError)) throw reconcileError
              if (reconcileError.code === 'LEASE_LOST' || signal.aborted) {
                throw reconcileError.code === 'LEASE_LOST' ? reconcileError : new CompressionWorkerError('LEASE_LOST')
              }
              if (!retryableUploadFailure(reconcileError)) throw reconcileError
              stalled++
              if (stalled >= this.maxStalledUploadAttempts) throw reconcileError
              await this.pause(stalled, signal)
            }
          }
          if (reconciled.offset < current) throw new CompressionWorkerError('INVALID_OUTPUT')
          if (reconciled.offset > current) stalled = 0
          current = reconciled.offset
          chunkSize = reconciled.chunkSize
          continue
        }
        if (next < current || next > current + length) throw new CompressionWorkerError('INVALID_OUTPUT')
        if (next > current) {
          current = next
          stalled = 0
        } else {
          stalled++
          if (stalled >= this.maxStalledUploadAttempts) throw new CompressionWorkerError('OUTPUT_FAILED')
          await this.pause(stalled, signal)
        }
      }
      const after = await handle.stat({ bigint: true })
      if (!after.isFile() || after.size !== totalBig) throw new CompressionWorkerError('INVALID_OUTPUT')
    } finally {
      await handle.close().catch(() => undefined)
    }
  }
}
