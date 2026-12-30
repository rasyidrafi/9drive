import { videoTimeoutMs } from '../compression/video-policy.js'
import type { StageReport } from './stage-report.js'
import type { EncodeProgress } from './video-progress.js'
import {
  CompressionWorkerError,
  assertSkipReason,
  claimFrom,
  declarationFor,
  discard,
  expectedInputBytes,
  failure,
  isClipBytes,
  isFailureCode,
  isLease,
  isTask,
  outputMimeForTask,
  parseOutputSession,
  readJson,
  readOutputJson,
  validatePutOutput,
  type CompressionFailureCode,
  type CompressionJob,
  type CompressionOutputDeclaration,
  type CompressionOutputMime,
  type CompressionOutputSession,
  type CompressionSkipReason,
  type CompressionTask,
  type CompressionWorkerErrorCode,
  type DownloadInputOptions,
  type FailOptions,
  type OpenOutputOptions,
  type PutOutputOptions,
  type SkipOptions,
  type UploadOutputOptions,
} from './client-protocol.js'
import { downloadDirect, uploadDirect, verifyDirect, type TicketRequest } from './client-direct.js'
import { uploadOutputFile } from './client-transfer.js'

export { CompressionWorkerError, outputMimeForTask }
export type {
  CompressionFailureCode,
  CompressionJob,
  CompressionOutputDeclaration,
  CompressionOutputMime,
  CompressionOutputSession,
  CompressionSkipReason,
  CompressionTask,
  CompressionWorkerErrorCode,
}

const API_TIMEOUT_MS = 15_000
const TRANSFER_TIMEOUT_MS = 1_800_000
// WHY: /complete runs provider validation on the backend (bounded at 30 minutes); the worker must wait beyond that bound instead of aborting the request early.
const responseGraceMs = 60_000
const COMPLETE_TIMEOUT_MS = videoTimeoutMs + responseGraceMs
const MAX_STALLED_UPLOAD_ATTEMPTS = 5
const RETRY_DELAY_MS = 100
const CONFIGURATION_ERROR = 'Invalid compression worker configuration.'
const LOCAL_HOSTS = new Set(['backend', 'localhost', '127.0.0.1', '[::1]'])
const MAX_WORKER_CONCURRENCY = 4

export type CompressionHeartbeatOptions = { signal: AbortSignal; concurrency?: number; resources?: import('../workers/host-resources.js').ProcessingResources; capabilities?: Record<string, unknown> }

export type CompressionClientOptions = {
  apiTimeoutMs?: number
  transferTimeoutMs?: number
  completeTimeoutMs?: number
  maxStalledUploadAttempts?: number
  retryDelayMs?: number
}

type RequestOptions = {
  path: string
  init: RequestInit
  signal: AbortSignal
  timeoutMs: number
  code: CompressionWorkerErrorCode
}

function isAllowedBaseUrl(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))
}

function hasForbiddenUrlParts(url: URL): boolean {
  return url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
}

function parseBaseUrl(base: string, token: string): string {
  if (!isLease(token)) throw new Error(CONFIGURATION_ERROR)
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new Error(CONFIGURATION_ERROR)
  }
  if (!isAllowedBaseUrl(url) || hasForbiddenUrlParts(url)) throw new Error(CONFIGURATION_ERROR)
  return url.toString().replace(/\/+$/, '')
}

export function isCompressionConcurrency(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 1 && value <= MAX_WORKER_CONCURRENCY
}

function heartbeatOptions(request: AbortSignal | CompressionHeartbeatOptions): CompressionHeartbeatOptions {
  if (!('signal' in request)) return { signal: request }
  if (request.concurrency !== undefined && !isCompressionConcurrency(request.concurrency)) {
    throw new CompressionWorkerError('INVALID_JOB')
  }
  return request
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

// WHY: A clip ticket must sign the exact byte length over HTTPS with no embedded credentials, mirroring the direct-part approvals.
function signedClipTicket(url: URL | null): url is URL {
  return url !== null && url.protocol === 'https:' && url.username === '' && url.password === '' &&
    url.searchParams.has('X-Amz-Signature') &&
    url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('content-length') === true
}

export class CompressionWorkerClient {
  private readonly base: string
  private readonly apiTimeoutMs: number
  private readonly transferTimeoutMs: number
  private readonly completeTimeoutMs: number
  private readonly maxStalledUploadAttempts: number
  private readonly retryDelayMs: number

  constructor(base: string, private readonly token: string, options: CompressionClientOptions = {}) {
    this.base = parseBaseUrl(base, token)
    this.apiTimeoutMs = options.apiTimeoutMs ?? API_TIMEOUT_MS
    this.transferTimeoutMs = options.transferTimeoutMs ?? TRANSFER_TIMEOUT_MS
    this.completeTimeoutMs = options.completeTimeoutMs ?? COMPLETE_TIMEOUT_MS
    this.maxStalledUploadAttempts = options.maxStalledUploadAttempts ?? MAX_STALLED_UPLOAD_ATTEMPTS
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS
  }

  private async request({ path, init, signal, timeoutMs, code }: RequestOptions): Promise<Response> {
    try {
      return await fetch(`${this.base}${path}`, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        headers: { Authorization: `Bearer ${this.token}`, ...init.headers },
      })
    } catch {
      // WHY: Fetch errors may include URLs or credentials; expose only a static code.
      throw new CompressionWorkerError(code)
    }
  }

  async heartbeat(tasks: CompressionTask[], request: AbortSignal | CompressionHeartbeatOptions): Promise<void> {
    if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > 2 || tasks.some(task => !isTask(task))) {
      throw new CompressionWorkerError('INVALID_JOB')
    }
    const { signal, concurrency, resources, capabilities } = heartbeatOptions(request)
    const body = { protocolVersion: 2, capabilities: { tasks, concurrency: concurrency ?? 1, resources, capabilities } }
    const response = await this.request({
      path: '/heartbeat',
      init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      signal, timeoutMs: this.apiTimeoutMs, code: 'INPUT_UNAVAILABLE',
    })
    await discard(response)
    if (!response.ok) throw new CompressionWorkerError('INPUT_UNAVAILABLE', response.status)
  }

  async claim(signal: AbortSignal, maxInputBytes?: string): Promise<CompressionJob | null> {
    const response = await this.request({
      path: '/claim',
      init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(maxInputBytes === undefined ? {} : { maxInputBytes }) },
      signal, timeoutMs: this.apiTimeoutMs, code: 'INPUT_UNAVAILABLE',
    })
    if (!response.ok) {
      await discard(response)
      throw new CompressionWorkerError('INPUT_UNAVAILABLE', response.status)
    }
    const job = claimFrom(await readJson(response, 'INPUT_UNAVAILABLE'))
    // WHY: Only an API that advertises the clip capability may ask the worker to spend time encoding review clips.
    if (job?.task === 'video.compress' && response.headers.get('X-Review-Clip-Seconds') === '5') job.clips = true
    if (job && response.headers.get('X-Compression-Stages') === '1') job.stages = true
    return job
  }

  async renew(job: CompressionJob & { progress?: EncodeProgress; stage?: StageReport }, signal: AbortSignal): Promise<void> {
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/renew`,
      init: { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Worker-Lease': job.leaseToken }, body: JSON.stringify({ ...job.progress, stage: job.stages ? job.stage : undefined }) },
      signal, timeoutMs: this.apiTimeoutMs, code: 'INPUT_UNAVAILABLE',
    })
    await discard(response)
    if (!response.ok) throw failure(response.status, { leased: true, code: 'INPUT_UNAVAILABLE' })
  }

  private async ticket({ job, signal }: Pick<DownloadInputOptions, 'job' | 'signal'>, request: TicketRequest) {
    const code = request.action === 'input' ? 'INPUT_UNAVAILABLE' : 'OUTPUT_FAILED'
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/direct`,
      init: { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Worker-Lease': job.leaseToken }, body: JSON.stringify(request) },
      signal, timeoutMs: this.apiTimeoutMs, code,
    })
    if (!response.ok) {
      await discard(response)
      throw failure(response.status, { leased: true, code })
    }
    return await readJson(response, code)
  }

  // WHY: Stream source bytes into a new private file; enforce the declared length without buffering the whole input, and remove partial files on failure or cancellation.
  async downloadInput({ job, destination, signal, onBytes }: DownloadInputOptions): Promise<void> {
    const expected = expectedInputBytes(job)
    if (!job.directS3 || !await downloadDirect({ expected, destination, onBytes, signal, timeoutMs: this.transferTimeoutMs,
      ticket: request => this.ticket({ job, signal }, request),
    })) throw new CompressionWorkerError('INPUT_UNAVAILABLE')
  }

  async skip({ job, reason, signal, detail }: SkipOptions): Promise<void> {
    assertSkipReason(reason)
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/skip`,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Lease': job.leaseToken },
        body: JSON.stringify({ reason, detail }),
      },
      signal, timeoutMs: this.apiTimeoutMs, code: 'INPUT_UNAVAILABLE',
    })
    await discard(response)
    if (!response.ok) throw failure(response.status, { leased: true, code: 'INPUT_UNAVAILABLE' })
  }

  async fail({ job, signal, code }: FailOptions): Promise<void> {
    // WHY: Only allowlisted codes cross the wire; unknown values fall back to the pre-code contract instead of leaking free text.
    const failureCode = isFailureCode(code) ? code : undefined
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/fail`,
      init: { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Worker-Lease': job.leaseToken }, body: failureCode === undefined ? '{}' : JSON.stringify({ code: failureCode }) },
      signal, timeoutMs: this.apiTimeoutMs, code: 'INPUT_UNAVAILABLE',
    })
    await discard(response)
    if (!response.ok) throw failure(response.status, { leased: true, code: 'INPUT_UNAVAILABLE' })
  }

  async openOutput({ job, declaration, signal }: OpenOutputOptions): Promise<CompressionOutputSession> {
    const { total } = declarationFor(job, declaration)
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/output`,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Lease': job.leaseToken },
        body: JSON.stringify({ sizeBytes: declaration.sizeBytes, mimeType: declaration.mimeType, sha256: declaration.sha256 }),
      },
      signal, timeoutMs: this.apiTimeoutMs, code: 'OUTPUT_FAILED',
    })
    if (!response.ok) {
      await discard(response)
      throw failure(response.status, { leased: true, code: 'OUTPUT_FAILED' })
    }
    return parseOutputSession(await readOutputJson(response), total)
  }

  async putOutput({ job, chunk, start, total, mimeType, signal }: PutOutputOptions): Promise<number> {
    validatePutOutput({ chunk, start, total, mimeType })
    if (!job.directS3) throw new CompressionWorkerError('OUTPUT_FAILED')
    const next = await uploadDirect({ chunk, start, total, signal, timeoutMs: this.transferTimeoutMs,
      ticket: request => this.ticket({ job, signal }, request),
    })
    if (next === null) throw new CompressionWorkerError('OUTPUT_FAILED')
    return next
  }

  async complete(job: CompressionJob & { normalized: boolean; sourceDigest: string; outputDigest: string; repaired: boolean; partialFrames?: number }, signal: AbortSignal): Promise<void> {
    if (!job.directS3 || !await verifyDirect({ digest: job.outputDigest, signal, timeoutMs: this.transferTimeoutMs,
      ticket: request => this.ticket({ job, signal }, request),
    })) throw new CompressionWorkerError('OUTPUT_FAILED')
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/complete`,
      init: { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Worker-Lease': job.leaseToken }, body: JSON.stringify({ normalized: job.normalized, sourceDigest: job.sourceDigest, outputDigest: job.outputDigest, repaired: job.repaired, partialFrames: job.partialFrames }) },
      signal, timeoutMs: this.completeTimeoutMs, code: 'OUTPUT_FAILED',
    })
    await discard(response)
    if (!response.ok) throw failure(response.status, { leased: true, code: 'OUTPUT_FAILED' })
  }

  private async clipTicket(options: { job: CompressionJob; side: 'original' | 'output'; bytes: Buffer; signal: AbortSignal }) {
    const { job, side, bytes, signal } = options
    const plan = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/clip/${side}`,
      init: { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Worker-Lease': job.leaseToken }, body: JSON.stringify({ sizeBytes: String(bytes.length) }) },
      signal, timeoutMs: this.apiTimeoutMs, code: 'OUTPUT_FAILED',
    })
    if (!plan.ok) { await discard(plan); throw failure(plan.status, { leased: true, code: 'OUTPUT_FAILED' }) }
    const planned: unknown = await readJson(plan, 'OUTPUT_FAILED')
    const url = record(planned) && typeof planned.ticket === 'string' ? URL.parse(planned.ticket) : null
    if (!signedClipTicket(url)) throw new CompressionWorkerError('OUTPUT_FAILED')
    return url
  }

  // WHY: Clip bytes go straight to S3 via a signed single-part ticket; the API never relays them. Any failure is best-effort and swallowed by the runner.
  async uploadClip(job: CompressionJob, options: { side: 'original' | 'output'; bytes: Buffer; signal: AbortSignal }): Promise<void> {
    const { bytes, signal } = options
    if (!isClipBytes(bytes)) throw new CompressionWorkerError('OUTPUT_FAILED')
    const url = await this.clipTicket({ job, side: options.side, bytes, signal })
    const stored = await fetch(url, { method: 'PUT', body: new Uint8Array(bytes), decompress: false, credentials: 'omit', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.transferTimeoutMs)]) }).catch(() => null)
    if (!stored?.ok) throw new CompressionWorkerError('OUTPUT_FAILED')
    await discard(stored)
    await this.clipAck({ job, side: options.side, signal })
  }

  private async clipAck(options: { job: CompressionJob; side: 'original' | 'output'; signal: AbortSignal }) {
    const { job, side, signal } = options
    const ack = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/clip/${side}`,
      init: { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Worker-Lease': job.leaseToken }, body: '{}' },
      signal, timeoutMs: this.apiTimeoutMs, code: 'OUTPUT_FAILED',
    })
    if (!ack.ok) { await discard(ack); throw failure(ack.status, { leased: true, code: 'OUTPUT_FAILED' }) }
    await discard(ack)
  }

  // WHY: Upload bounded chunks after declaring exact length, type and SHA-256; partial offsets advance from fresh reads, lost or rejected requests reconcile through POST /output, and stalled attempts stay bounded.
  async uploadOutput({ job, filePath, declaration, signal, onBytes }: UploadOutputOptions): Promise<void> {
    await uploadOutputFile({
      client: this, job, filePath, declaration, signal, onBytes,
      maxStalledUploadAttempts: this.maxStalledUploadAttempts, retryDelayMs: this.retryDelayMs,
    })
  }
}
