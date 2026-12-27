import { Readable } from 'node:stream'
import { discard, jsonBody, readJson } from './http.ts'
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
const OCTET_STREAM = 'application/octet-stream'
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

async function sendOutputStream({
  url,
  token,
  job,
  source,
  signal,
  timeoutMs,
}: {
  url: string
  token: string
  job: ProcessingJob
  source: OutputSource
  signal: AbortSignal
  timeoutMs: number
}): Promise<Response> {
  const stream = source.handle.createReadStream({ autoClose: false })
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT',
    headers: {
      Authorization: `${AUTHORIZATION_PREFIX}${token}`,
      [LEASE_HEADER]: job.leaseToken,
      'Content-Type': OCTET_STREAM,
      'Content-Length': source.size.toString(),
      'Accept-Encoding': IDENTITY_ENCODING,
    },
    body: Readable.toWeb(stream) as unknown as BodyInit,
    duplex: 'half',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  }
  try {
    return await fetch(url, init)
  } catch {
    if (signal.aborted) throw new ProcessingWorkerError('LEASE_LOST')
    throw new ProcessingWorkerError('OUTPUT_FAILED')
  } finally {
    stream.destroy()
  }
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
    return claimFrom(await readJson(response, 'INPUT_UNAVAILABLE'))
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

  async readRange(job: ProcessingJob, options: RangeReadOptions): Promise<Buffer> {
    validateLeaseJob(job)
    validateRange(options)
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/input`, method: 'GET',
      headers: { [LEASE_HEADER]: job.leaseToken, Range: `bytes=${options.start}-${options.end}` },
      signal: options.signal, timeoutMs: this.transferTimeoutMs, code: 'INPUT_UNAVAILABLE', leased: true,
    })
    if (response.status !== 206) {
      await discard(response)
      throw failure(response.status, { leased: true, code: 'INPUT_UNAVAILABLE' })
    }
    return await receiveRange(response, options)
  }

  async downloadInput({
    job,
    destination,
    signal,
  }: {
    job: ProcessingJob
    destination: string
    signal: AbortSignal
  }): Promise<void> {
    const expected = expectedInputBytes(job)
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/input`,
      method: 'GET',
      headers: {
        [LEASE_HEADER]: job.leaseToken,
        'Accept-Encoding': IDENTITY_ENCODING,
      },
      signal,
      timeoutMs: this.transferTimeoutMs,
      code: 'INPUT_UNAVAILABLE',
      leased: true,
    })
    await receiveInput(response, { expected, destination })
  }

  async uploadOutput({
    job,
    name,
    filePath,
    signal,
  }: {
    job: ProcessingJob
    name: string
    filePath: string
    signal: AbortSignal
  }): Promise<void> {
    validateLeaseJob(job)
    if (!isOutputName(name)) throw new ProcessingWorkerError('INVALID_OUTPUT')
    const source = await openOutputSource(filePath)
    try {
      if (signal.aborted) throw new ProcessingWorkerError('LEASE_LOST')
      const url = `${this.base}/jobs/${encodeURIComponent(job.id)}/output/${encodeURIComponent(name)}`
      const response = await sendOutputStream({
        url,
        token: this.token,
        job,
        source,
        signal,
        timeoutMs: this.transferTimeoutMs,
      })
      if (!response.ok) {
        const status = response.status
        await discard(response)
        throw failure(status, { leased: true, code: 'OUTPUT_FAILED' })
      }
      await discard(response)
    } finally {
      await source.handle.close().catch(() => undefined)
    }
  }
}
