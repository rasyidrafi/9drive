import { createHash } from 'node:crypto'
import { acknowledge, storageInput, storagePut } from './storage.ts'
import { Readable } from 'node:stream'
import { discard, jsonBody, readClaimJson, readJson } from './http.ts'
import {
  MIN_PROCESSING_CONCURRENCY,
  ProcessingWorkerError,
  assertResultRecord,
  claimFrom,
  expectedInputBytes,
  failure,
  isLease,
  isOutputName,
  normalizeCapabilities,
  normalizeConcurrency,
  normalizeResources,
  normalizeTasks,
  renewBody,
  validateLeaseJob,
} from './protocol.ts'
import type {
  ProcessingCapabilities,
  ProcessingCompleteOptions,
  ProcessingHeartbeatOptions,
  ProcessingJob,
  ProcessingRenewOptions,
  ProcessingRenewProgress,
  ProcessingResources,
  ProcessingTask,
} from './protocol.ts'
import { openOutputSource, receiveInput } from './transfer.ts'
import type { OutputSource } from './transfer.ts'
import { receiveRange, validateRange } from './range-input.ts'
import type { RangeReadOptions } from './range-input.ts'

const API_TIMEOUT_MS = 15_000
const TRANSFER_TIMEOUT_MS = 1_800_000
const COMPLETE_TIMEOUT_MS = 60_000
const CONFIGURATION_ERROR = 'Invalid processing worker configuration.'
const LOCAL_HOSTS = new Set(['backend', 'localhost', '127.0.0.1', '[::1]'])
const AUTHORIZATION_PREFIX = 'Bearer '
const LEASE_HEADER = 'X-Worker-Lease'
const JSON_CONTENT_TYPE = 'application/json'
const IDENTITY_ENCODING = 'identity'
const WORKER_V2_PATH = '/worker/v2'
const PROCESSING_SUFFIX = '/processing'
const WORKER_NAMESPACE = '/worker/v2/processing'
const EMPTY_JSON = '{}'

export type ProcessingClientOptions = {
  apiTimeoutMs?: number
  transferTimeoutMs?: number
  completeTimeoutMs?: number
}

type RequestOptions = {
  path: string
  method: string
  body?: string
  headers?: Record<string, string>
  signal: AbortSignal
  timeoutMs: number
  code: 'INVALID_JOB' | 'INVALID_OUTPUT' | 'LEASE_LOST' | 'INPUT_UNAVAILABLE' | 'OUTPUT_FAILED'
  leased?: boolean
}

type NormalizedHeartbeat = {
  signal: AbortSignal
  concurrency: number
  resources?: ProcessingResources
  capabilities?: ProcessingCapabilities
}

type RenewRequest = ProcessingRenewProgress & { signal: AbortSignal }

function isAllowedBaseUrl(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))
}

function hasForbiddenUrlParts(url: URL): boolean {
  return url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
}

function namespacePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '')
  if (trimmed.endsWith(WORKER_NAMESPACE)) return trimmed
  if (trimmed.endsWith(WORKER_V2_PATH)) return `${trimmed}${PROCESSING_SUFFIX}`
  if (trimmed === '') return WORKER_NAMESPACE
  return `${trimmed}${WORKER_NAMESPACE}`
}

function parseBaseUrl(base: string, token: string): string {
  if (!isLease(token)) throw new Error(CONFIGURATION_ERROR)
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new Error(CONFIGURATION_ERROR)
  }
  if (!isAllowedBaseUrl(url) || hasForbiddenUrlParts(url)) {
    throw new Error(CONFIGURATION_ERROR)
  }
  return `${url.origin}${namespacePath(url.pathname)}`
}

function normalizeHeartbeatOptions(
  request: AbortSignal | ProcessingHeartbeatOptions,
): NormalizedHeartbeat {
  if (!('signal' in request)) {
    return { signal: request, concurrency: MIN_PROCESSING_CONCURRENCY }
  }
  return {
    signal: request.signal,
    concurrency:
      request.concurrency === undefined
        ? MIN_PROCESSING_CONCURRENCY
        : normalizeConcurrency(request.concurrency),
    ...(request.resources === undefined
      ? {}
      : { resources: normalizeResources(request.resources) }),
    ...(request.capabilities === undefined
      ? {}
      : { capabilities: normalizeCapabilities(request.capabilities) }),
  }
}

function heartbeatJson(tasks: readonly ProcessingTask[], options: NormalizedHeartbeat): string {
  const body: Record<string, unknown> = {
    protocolVersion: 2,
    capabilities: {
      tasks,
      concurrency: options.concurrency,
      ...(options.resources === undefined ? {} : { resources: options.resources }),
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    },
  }
  return jsonBody(body, 'INVALID_JOB')
}

function normalizeRenewOptions(request: AbortSignal | ProcessingRenewOptions): RenewRequest {
  if (!('signal' in request)) return { signal: request }
  return {
    signal: request.signal,
    ...(request.progressPercent === undefined
      ? {}
      : { progressPercent: request.progressPercent }),
    ...(request.etaSeconds === undefined ? {} : { etaSeconds: request.etaSeconds }),
  }
}

function leaseHeaders(contentType: string, job: ProcessingJob): Record<string, string> {
  return {
    'Content-Type': contentType,
    [LEASE_HEADER]: job.leaseToken,
  }
}

async function outputDigest({ handle, size }: OutputSource, signal: AbortSignal) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(65536)
  let offset = 0
  while (offset < Number(size)) {
    signal.throwIfAborted()
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    if (!bytesRead || offset + bytesRead > Number(size)) throw new ProcessingWorkerError('INVALID_OUTPUT')
    hash.update(buffer.subarray(0, bytesRead))
    offset += bytesRead
  }
  return hash.digest('hex')
}

export class ProcessingWorkerClient {
  base: string
  token: string
  apiTimeoutMs: number
  transferTimeoutMs: number
  completeTimeoutMs: number

  constructor(base: string, token: string, options: ProcessingClientOptions = {}) {
    this.base = parseBaseUrl(base, token)
    this.token = token
    this.apiTimeoutMs = options.apiTimeoutMs ?? API_TIMEOUT_MS
    this.transferTimeoutMs = options.transferTimeoutMs ?? TRANSFER_TIMEOUT_MS
    this.completeTimeoutMs = options.completeTimeoutMs ?? COMPLETE_TIMEOUT_MS
  }

  async request(options: RequestOptions): Promise<Response> {
    const { path, method, body, headers, signal, timeoutMs, code, leased = false } = options
    try {
      return await fetch(`${this.base}${path}`, {
        method,
        body,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        headers: {
          Authorization: `${AUTHORIZATION_PREFIX}${this.token}`,
          ...(headers ?? {}),
        },
      })
    } catch {
      if (leased && signal.aborted) throw new ProcessingWorkerError('LEASE_LOST')
      throw new ProcessingWorkerError(code)
    }
  }

  async heartbeat(
    tasks: readonly ProcessingTask[],
    request: AbortSignal | ProcessingHeartbeatOptions,
  ): Promise<void> {
    const normalizedTasks = normalizeTasks(tasks)
    const options = normalizeHeartbeatOptions(request)
    const response = await this.request({
      path: '/heartbeat',
      method: 'POST',
      headers: { 'Content-Type': JSON_CONTENT_TYPE },
      body: heartbeatJson(normalizedTasks, options),
      signal: options.signal,
      timeoutMs: this.apiTimeoutMs,
      code: 'INPUT_UNAVAILABLE',
    })
    await discard(response)
    if (!response.ok) throw new ProcessingWorkerError('INPUT_UNAVAILABLE', response.status)
  }

  async claim(signal: AbortSignal, maxInputBytes?: string): Promise<ProcessingJob | null> {
    if (maxInputBytes !== undefined && !/^(0|[1-9][0-9]{0,18})$/.test(maxInputBytes)) throw new ProcessingWorkerError('INVALID_JOB')
    const response = await this.request({
      path: '/claim',
      method: 'POST',
      headers: { 'Content-Type': JSON_CONTENT_TYPE },
      body: maxInputBytes === undefined ? EMPTY_JSON : JSON.stringify({ maxInputBytes }),
      signal,
      timeoutMs: this.apiTimeoutMs,
      code: 'INPUT_UNAVAILABLE',
    })
    if (!response.ok) {
      await discard(response)
      throw new ProcessingWorkerError('INPUT_UNAVAILABLE', response.status)
    }
    return claimFrom(await readClaimJson(response))
  }

  async renew(
    job: ProcessingJob,
    request: AbortSignal | ProcessingRenewOptions,
  ): Promise<void> {
    validateLeaseJob(job)
    const options = normalizeRenewOptions(request)
    const body = jsonBody(renewBody(options), 'INVALID_JOB')
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/renew`,
      method: 'POST',
      headers: leaseHeaders(JSON_CONTENT_TYPE, job),
      body,
      signal: options.signal,
      timeoutMs: this.apiTimeoutMs,
      code: 'INPUT_UNAVAILABLE',
      leased: true,
    })
    await discard(response)
    if (!response.ok) {
      throw failure(response.status, { leased: true, code: 'INPUT_UNAVAILABLE' })
    }
  }

  async fail(job: ProcessingJob, signal: AbortSignal): Promise<void> {
    return this.surrender(job, signal, 'fail')
  }

  async cancel(job: ProcessingJob, signal: AbortSignal): Promise<void> {
    return this.surrender(job, signal, 'cancel')
  }

  async retry(job: ProcessingJob, signal: AbortSignal): Promise<void> {
    return this.surrender(job, signal, 'retry')
  }

  private async surrender(job: ProcessingJob, signal: AbortSignal, action: 'fail' | 'cancel' | 'retry'): Promise<void> {
    validateLeaseJob(job)
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/${action}`,
      method: 'POST',
      headers: leaseHeaders(JSON_CONTENT_TYPE, job),
      body: EMPTY_JSON,
      signal,
      timeoutMs: this.apiTimeoutMs,
      code: 'INPUT_UNAVAILABLE',
      leased: true,
    })
    await discard(response)
    if (!response.ok) {
      throw failure(response.status, { leased: true, code: 'INPUT_UNAVAILABLE' })
    }
  }

  async complete(job: ProcessingJob, options: ProcessingCompleteOptions): Promise<void> {
    validateLeaseJob(job)
    const result = assertResultRecord(options.result)
    const body = jsonBody({ result }, 'INVALID_OUTPUT')
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/complete`,
      method: 'POST',
      headers: leaseHeaders(JSON_CONTENT_TYPE, job),
      body,
      signal: options.signal,
      timeoutMs: this.completeTimeoutMs,
      code: 'OUTPUT_FAILED',
      leased: true,
    })
    await discard(response)
    if (!response.ok) {
      throw failure(response.status, { leased: true, code: 'OUTPUT_FAILED' })
    }
  }

  private async inputTicket(job: ProcessingJob, signal: AbortSignal, range?: RangeReadOptions) {
    const total = expectedInputBytes(job)
    if (job.task === 'people.grouping') throw new ProcessingWorkerError('INVALID_JOB')
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/input`, method: 'GET',
      headers: { [LEASE_HEADER]: job.leaseToken, 'X-9Drive-Input': 's3', 'Accept-Encoding': IDENTITY_ENCODING,
        ...(range && { Range: `bytes=${range.start}-${range.end}` }) },
      signal, timeoutMs: this.apiTimeoutMs, code: 'INPUT_UNAVAILABLE', leased: true,
    })
    if (response.status !== 200 || response.headers.get('X-9Drive-Input') !== 's3') {
      await discard(response)
      throw failure(response.status, { leased: true, code: 'INPUT_UNAVAILABLE' })
    }
    try {
      const ticket = await readJson(response, 'INPUT_UNAVAILABLE')
      return await storageInput(ticket, { base: this.base, bytes: range ? range.end - range.start + 1 : Number(total),
        range, requireEtag: job.task !== 'people.thumbnail',
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.transferTimeoutMs)]) })
    } catch {
      throw new ProcessingWorkerError(signal.aborted ? 'LEASE_LOST' : 'INPUT_UNAVAILABLE')
    }
  }

  async readRange(job: ProcessingJob, options: RangeReadOptions): Promise<Buffer> {
    validateRange(options)
    const response = await this.inputTicket(job, options.signal, options)
    return receiveRange(response, options)
  }

  async downloadInput({ job, destination, signal }: {
    job: ProcessingJob; destination: string; signal: AbortSignal
  }): Promise<void> {
    if (job.params.inputMode === 'range') throw new ProcessingWorkerError('INVALID_JOB')
    const expected = expectedInputBytes(job)
    const response = await this.inputTicket(job, signal)
    await receiveInput(response, { expected, destination })
  }

  async uploadOutput({ job, name, filePath, signal }: {
    job: ProcessingJob; name: string; filePath: string; signal: AbortSignal
  }): Promise<void> {
    validateLeaseJob(job)
    if (job.task === 'people.grouping' || !isOutputName(name)) throw new ProcessingWorkerError('INVALID_OUTPUT')
    const source = await openOutputSource(filePath)
    try {
      const bytes = Number(source.size)
      if (!Number.isSafeInteger(bytes)) throw new ProcessingWorkerError('INVALID_OUTPUT')
      const digest = await outputDigest(source, signal)
      const post = (action: 'sign' | 'ack', verifiedEtag?: string, verifiedLastModified?: string) => this.request({
        path: `/jobs/${encodeURIComponent(job.id)}/output/${encodeURIComponent(name)}`, method: 'POST',
        headers: leaseHeaders(JSON_CONTENT_TYPE, job),
        body: jsonBody({ action, bytes, digest, verifiedEtag, verifiedLastModified }, 'INVALID_OUTPUT'),
        signal, timeoutMs: this.apiTimeoutMs, code: 'OUTPUT_FAILED', leased: true,
      })
      const grant = await post('sign')
      if (grant.status !== 200) {
        await discard(grant)
        throw failure(grant.status, { leased: true, code: 'OUTPUT_FAILED' })
      }
      const ticket = await readJson(grant, 'OUTPUT_FAILED')
      const transfer = { base: this.base, bytes, digest, signal: AbortSignal.any([signal, AbortSignal.timeout(this.transferTimeoutMs)]) }
      const stream = source.handle.createReadStream({ autoClose: false, start: 0, end: bytes - 1 })
      try {
        await storagePut(ticket, { ...transfer, body: Readable.toWeb(stream) as unknown as BodyInit })
      } finally { stream.destroy() }
      const response = await acknowledge(transfer, (etag, lastModified) => post('ack', etag, lastModified))
      await discard(response)
      if (response.status !== 204) throw failure(response.status, { leased: true, code: 'OUTPUT_FAILED' })
    } catch (error) {
      if (error instanceof ProcessingWorkerError) throw error
      throw new ProcessingWorkerError(signal.aborted ? 'LEASE_LOST' : 'OUTPUT_FAILED')
    } finally { await source.handle.close().catch(() => undefined) }
  }
}
