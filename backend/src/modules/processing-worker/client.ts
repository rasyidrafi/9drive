import { acknowledgeUpload, canAcknowledgePut } from '../workers/verify-upload.js'
import { fetchInput } from '../workers/fetch-input.js'
import { HTTP } from '../../utils/http-status.js'
import type { ProcessingResources } from '../workers/host-resources.js'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { discard, jsonBody, readClaimJson, readJson } from './http.js'
import {
  MIN_PROCESSING_CONCURRENCY,
  ProcessingWorkerError,
  PROCESSING_ERROR_CODES,
  type ProcessingCapabilities,
  type ProcessingErrorCode,
  type ProcessingCompleteOptions,
  type ProcessingHeartbeatOptions,
  type ProcessingJob,
  type ProcessingRenewOptions,
  type ProcessingRenewProgress,
  type ProcessingTask,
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
} from './protocol.js'
import { openOutputSource, receiveInput, type OutputSource } from './transfer.js'
import type { RangeReadOptions } from '../media-frames/types.js'
import { receiveRange, validateRange } from './range-input.js'

export * from './protocol.js'

const ERROR_INVALID_JOB = PROCESSING_ERROR_CODES.invalidJob
const ERROR_INVALID_OUTPUT = PROCESSING_ERROR_CODES.invalidOutput
const ERROR_LEASE_LOST = PROCESSING_ERROR_CODES.leaseLost
const ERROR_INPUT_UNAVAILABLE = PROCESSING_ERROR_CODES.inputUnavailable
const ERROR_OUTPUT_FAILED = PROCESSING_ERROR_CODES.outputFailed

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
const VIDEO_OUTPUT_WINDOW = 2
const MAX_PROCESS_OUTPUT_TRANSFERS = 2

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
  code: ProcessingErrorCode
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
    tasks,
    concurrency: options.concurrency,
  }
  if (options.resources !== undefined) body.resources = options.resources
  if (options.capabilities !== undefined) body.capabilities = options.capabilities
  return jsonBody({ protocolVersion: 2, capabilities: body }, ERROR_INVALID_JOB)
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
  headers,
  source,
  signal,
  timeoutMs,
}: {
  url: string
  headers: Headers
  source: OutputSource
  signal: AbortSignal
  timeoutMs: number
}): Promise<Response> {
  const stream = source.handle.createReadStream({ autoClose: false, start: 0, end: Number(source.size) - 1 })
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT',
    credentials: 'omit',
    headers,
    body: Readable.toWeb(stream),
    duplex: 'half',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  }
  try {
    return await fetch(url, init)
  } catch {
    if (signal.aborted) throw new ProcessingWorkerError(ERROR_LEASE_LOST)
    throw new ProcessingWorkerError(ERROR_OUTPUT_FAILED)
  } finally {
    stream.destroy()
  }
}

async function outputDigest(source: OutputSource, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  let size = BigInt(0)
  try {
    const DIGEST_BUFFER_BYTES = 65536
    const buffer = Buffer.allocUnsafe(DIGEST_BUFFER_BYTES)
    while (size < source.size) {
      if (signal.aborted) throw new ProcessingWorkerError(ERROR_LEASE_LOST)
      const { bytesRead } = await source.handle.read(buffer, 0, buffer.length, Number(size))
      if (bytesRead === 0) throw new ProcessingWorkerError(ERROR_OUTPUT_FAILED)
      size += BigInt(bytesRead)
      if (size > source.size) throw new ProcessingWorkerError(ERROR_OUTPUT_FAILED)
      hash.update(buffer.subarray(0, bytesRead))
    }
    if (size !== source.size) throw new ProcessingWorkerError(ERROR_OUTPUT_FAILED)
    return hash.digest('hex')
  } catch {
    throw new ProcessingWorkerError(signal.aborted ? ERROR_LEASE_LOST : ERROR_OUTPUT_FAILED)
  }
}

function signedOutputHeaders(value: unknown): Headers {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error()
  const headers = new Headers()
  for (const [name, val] of Object.entries(value)) {
    if (typeof val !== 'string' || ['authorization', 'x-worker-lease', 'cookie', 'proxy-authorization'].includes(name.toLowerCase())) throw new Error()
    headers.set(name, val)
  }
  return headers
}

function signedOutput(value: unknown): { url: string; headers: Headers } {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error()
    const record = value as Record<string, unknown>
    if (typeof record.url !== 'string') throw new Error()
    const url = new URL(record.url)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error()
    const headers = signedOutputHeaders(record.headers)
    return { url: url.toString(), headers }
  } catch {
    throw new ProcessingWorkerError(ERROR_OUTPUT_FAILED)
  }
}

function assertOutputLease(signal: AbortSignal): void {
  if (signal.aborted) throw new ProcessingWorkerError(ERROR_LEASE_LOST)
}

type OutputTransferWaiter = {
  signal: AbortSignal
  resolve: () => void
  reject: (error: unknown) => void
  onAbort: () => void
}

let activeOutputTransfers = 0
const outputTransferWaiters: OutputTransferWaiter[] = []

function acquireOutputTransfer(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new ProcessingWorkerError(ERROR_LEASE_LOST))
  if (activeOutputTransfers < MAX_PROCESS_OUTPUT_TRANSFERS) {
    activeOutputTransfers += 1
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const waiter: OutputTransferWaiter = {
      signal,
      resolve,
      reject,
      onAbort: () => {
        const index = outputTransferWaiters.indexOf(waiter)
        if (index >= 0) outputTransferWaiters.splice(index, 1)
        reject(new ProcessingWorkerError(ERROR_LEASE_LOST))
      },
    }
    signal.addEventListener('abort', waiter.onAbort, { once: true })
    outputTransferWaiters.push(waiter)
  })
}

function releaseOutputTransfer(): void {
  for (;;) {
    const waiter = outputTransferWaiters.shift()
    if (waiter === undefined) {
      activeOutputTransfers -= 1
      return
    }
    waiter.signal.removeEventListener('abort', waiter.onAbort)
    if (waiter.signal.aborted) {
      waiter.reject(new ProcessingWorkerError(ERROR_LEASE_LOST))
      continue
    }
    waiter.resolve()
    return
  }
}

async function withOutputTransfer<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  await acquireOutputTransfer(signal)
  try {
    if (signal.aborted) throw new ProcessingWorkerError(ERROR_LEASE_LOST)
    return await operation()
  } finally {
    releaseOutputTransfer()
  }
}

export class ProcessingWorkerClient {
  private readonly base: string
  private readonly token: string
  private readonly apiTimeoutMs: number
  private readonly transferTimeoutMs: number
  private readonly completeTimeoutMs: number

  constructor(base: string, token: string, options: ProcessingClientOptions = {}) {
    this.base = parseBaseUrl(base, token)
    this.token = token
    this.apiTimeoutMs = options.apiTimeoutMs ?? API_TIMEOUT_MS
    this.transferTimeoutMs = options.transferTimeoutMs ?? TRANSFER_TIMEOUT_MS
    this.completeTimeoutMs = options.completeTimeoutMs ?? COMPLETE_TIMEOUT_MS
  }

  private async request(options: RequestOptions): Promise<Response> {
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
      if (leased && signal.aborted) throw new ProcessingWorkerError(ERROR_LEASE_LOST)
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
      code: ERROR_INPUT_UNAVAILABLE,
    })
    await discard(response)
    if (!response.ok) throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE, response.status)
  }

  async claim(signal: AbortSignal, maxInputBytes?: string): Promise<ProcessingJob | null> {
    const response = await this.request({
      path: '/claim',
      method: 'POST',
      headers: { 'Content-Type': JSON_CONTENT_TYPE },
      body: maxInputBytes === undefined ? EMPTY_JSON : JSON.stringify({ maxInputBytes }),
      signal,
      timeoutMs: this.apiTimeoutMs,
      code: ERROR_INPUT_UNAVAILABLE,
    })
    if (!response.ok) {
      await discard(response)
      throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE, response.status)
    }
    return claimFrom(await readClaimJson(response, ERROR_INPUT_UNAVAILABLE))
  }

  async renew(
    job: ProcessingJob,
    request: AbortSignal | ProcessingRenewOptions,
  ): Promise<void> {
    validateLeaseJob(job)
    const options = normalizeRenewOptions(request)
    const body = jsonBody(renewBody(options), ERROR_INVALID_JOB)
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/renew`,
      method: 'POST',
      headers: leaseHeaders(JSON_CONTENT_TYPE, job),
      body,
      signal: options.signal,
      timeoutMs: this.apiTimeoutMs,
      code: ERROR_INPUT_UNAVAILABLE,
      leased: true,
    })
    await discard(response)
    if (!response.ok) {
      throw failure(response.status, { leased: true, code: ERROR_INPUT_UNAVAILABLE })
    }
  }

  async fail(job: ProcessingJob, signal: AbortSignal): Promise<void> {
    validateLeaseJob(job)
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/fail`,
      method: 'POST',
      headers: leaseHeaders(JSON_CONTENT_TYPE, job),
      body: EMPTY_JSON,
      signal,
      timeoutMs: this.apiTimeoutMs,
      code: ERROR_INPUT_UNAVAILABLE,
      leased: true,
    })
    await discard(response)
    if (!response.ok) {
      throw failure(response.status, { leased: true, code: ERROR_INPUT_UNAVAILABLE })
    }
  }

  async complete(job: ProcessingJob, options: ProcessingCompleteOptions): Promise<void> {
    validateLeaseJob(job)
    const result = assertResultRecord(options.result)
    const body = jsonBody({ result }, ERROR_INVALID_OUTPUT)
    const response = await this.request({
      path: `/jobs/${encodeURIComponent(job.id)}/complete`,
      method: 'POST',
      headers: leaseHeaders(JSON_CONTENT_TYPE, job),
      body,
      signal: options.signal,
      timeoutMs: this.completeTimeoutMs,
      code: ERROR_OUTPUT_FAILED,
      leased: true,
    })
    await discard(response)
    if (!response.ok) {
      throw failure(response.status, { leased: true, code: ERROR_OUTPUT_FAILED })
    }
  }

  async readRange(job: ProcessingJob, options: RangeReadOptions): Promise<Buffer> {
    validateLeaseJob(job)
    validateRange(options)
    const range = `bytes=${options.start}-${options.end}`
    return await fetchInput({ range, signal: options.signal, timeoutMs: this.transferTimeoutMs }, {
      rejectTicket: status => failure(status, { leased: true, code: ERROR_INPUT_UNAVAILABLE }),
      request: headers => this.request({
        path: `/jobs/${encodeURIComponent(job.id)}/input`, method: 'GET',
        headers: { ...headers, [LEASE_HEADER]: job.leaseToken, Range: range, 'Accept-Encoding': IDENTITY_ENCODING },
        signal: options.signal, timeoutMs: this.transferTimeoutMs, code: ERROR_INPUT_UNAVAILABLE, leased: true,
      }),
      receive: async response => {
        if (response.status !== HTTP.PARTIAL_CONTENT) {
          await discard(response)
          throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE, response.status)
        }
        return await receiveRange(response, options)
      },
    })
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
    await fetchInput({ signal, timeoutMs: this.transferTimeoutMs }, {
      rejectTicket: status => failure(status, { leased: true, code: ERROR_INPUT_UNAVAILABLE }),
      request: headers => this.request({
        path: `/jobs/${encodeURIComponent(job.id)}/input`, method: 'GET',
        headers: { ...headers, [LEASE_HEADER]: job.leaseToken, 'Accept-Encoding': IDENTITY_ENCODING },
        signal, timeoutMs: this.transferTimeoutMs, code: ERROR_INPUT_UNAVAILABLE, leased: true,
      }),
      receive: response => receiveInput(response, { expected, destination }),
    })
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
    if (!isOutputName(name)) throw new ProcessingWorkerError(ERROR_INVALID_OUTPUT)
    const source = await openOutputSource(filePath)
    try {
      await this.uploadOutputSource({ job, name, signal, source })
    } catch (error) {
      if (error instanceof ProcessingWorkerError) throw error
      throw new ProcessingWorkerError(signal.aborted ? ERROR_LEASE_LOST : ERROR_OUTPUT_FAILED)
    } finally {
      await source.handle.close().catch(() => undefined)
    }
  }

  async uploadOutputs({
    job,
    outputs,
    signal,
  }: {
    job: ProcessingJob
    outputs: readonly { name: string; filePath: string }[]
    signal: AbortSignal
  }): Promise<void> {
    validateLeaseJob(job)
    for (const output of outputs) {
      if (!isOutputName(output.name)) throw new ProcessingWorkerError(ERROR_INVALID_OUTPUT)
    }
    if (job.task !== 'video.rendition') {
      for (const output of outputs) {
        assertOutputLease(signal)
        await this.uploadOutput({
          job,
          name: output.name,
          filePath: output.filePath,
          signal,
        })
      }
      return
    }
    await this.uploadVideoOutputs({ job, outputs, signal })
  }

  private async uploadVideoOutputs({
    job,
    outputs,
    signal,
  }: {
    job: ProcessingJob
    outputs: readonly { name: string; filePath: string }[]
    signal: AbortSignal
  }): Promise<void> {
    if (outputs.length === 0) return
    assertOutputLease(signal)
    const stop = new AbortController()
    const pipelineSignal = AbortSignal.any([signal, stop.signal])
    let controlTail: Promise<void> = Promise.resolve()
    const runControl = <T>(operation: () => Promise<T>): Promise<T> => {
      const next = controlTail.then(async () => {
        if (pipelineSignal.aborted) throw new ProcessingWorkerError(ERROR_LEASE_LOST)
        return await operation()
      })
      controlTail = next.then(() => undefined, () => undefined)
      return next
    }
    const runTransfer = <T>(operation: () => Promise<T>): Promise<T> =>
      withOutputTransfer(pipelineSignal, operation)
    const pending = outputs.values()
    const outcome: { failure?: { error: unknown } } = {}
    const worker = async (): Promise<void> => {
      while (!pipelineSignal.aborted) {
        const output = pending.next()
        if (output.done) return
        try {
          await this.publishVideoOutput({
            job,
            name: output.value.name,
            filePath: output.value.filePath,
            signal: pipelineSignal,
            runControl,
            runTransfer,
          })
        } catch (error) {
          outcome.failure ??= { error }
          stop.abort()
          return
        }
      }
    }
    const workers: Promise<void>[] = []
    const window = Math.min(VIDEO_OUTPUT_WINDOW, outputs.length)
    for (let index = 0; index < window; index++) workers.push(worker())
    await Promise.allSettled(workers)
    assertOutputLease(signal)
    if (outcome.failure !== undefined) throw outcome.failure.error
  }

  private async publishVideoOutput({
    job,
    name,
    filePath,
    signal,
    runControl,
    runTransfer,
  }: {
    job: ProcessingJob
    name: string
    filePath: string
    signal: AbortSignal
    runControl: <T>(operation: () => Promise<T>) => Promise<T>
    runTransfer: <T>(operation: () => Promise<T>) => Promise<T>
  }): Promise<void> {
    assertOutputLease(signal)
    if (!isOutputName(name)) throw new ProcessingWorkerError(ERROR_INVALID_OUTPUT)
    const source = await openOutputSource(filePath)
    try {
      await this.publishOutputSource({
        job,
        name,
        signal,
        source,
        runControl,
        runTransfer,
      })
    } catch (error) {
      if (error instanceof ProcessingWorkerError) throw error
      assertOutputLease(signal)
      throw new ProcessingWorkerError(ERROR_OUTPUT_FAILED)
    } finally {
      await source.handle.close().catch(() => undefined)
    }
  }

  private async uploadOutputSource({ job, name, signal, source }: {
    job: ProcessingJob; name: string; signal: AbortSignal; source: OutputSource
  }): Promise<void> {
    await this.publishOutputSource({
      job,
      name,
      signal,
      source,
      runControl: operation => operation(),
      runTransfer: operation => operation(),
    })
  }

  private async publishOutputSource({
    job,
    name,
    signal,
    source,
    runControl,
    runTransfer,
  }: {
    job: ProcessingJob
    name: string
    signal: AbortSignal
    source: OutputSource
    runControl: <T>(operation: () => Promise<T>) => Promise<T>
    runTransfer: <T>(operation: () => Promise<T>) => Promise<T>
  }): Promise<void> {
    assertOutputLease(signal)
    if (source.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProcessingWorkerError(ERROR_INVALID_OUTPUT)
    const bytes = Number(source.size)
    const digest = await outputDigest(source, signal)
    const path = `/jobs/${encodeURIComponent(job.id)}/output/${encodeURIComponent(name)}`
    const post = async (action: 'sign' | 'ack', proof: { etag?: string; lastModified?: string } = {}): Promise<Response> => await this.request({
      path, method: 'POST', headers: leaseHeaders(JSON_CONTENT_TYPE, job),
      body: jsonBody({ action, bytes, digest, verifiedEtag: proof.etag, verifiedLastModified: proof.lastModified }, ERROR_OUTPUT_FAILED),
      signal, timeoutMs: this.apiTimeoutMs, code: ERROR_OUTPUT_FAILED, leased: true,
    })
    // WHY: Reserve transfer capacity before signing so a queued PUT cannot age out its signed URL.
    const { response, headers } = await runTransfer(async () => {
      const { url, headers } = await runControl(async () => {
        const signed = await post('sign')
        if (!signed.ok) {
          await discard(signed)
          throw failure(signed.status, { leased: true, code: ERROR_OUTPUT_FAILED })
        }
        return signedOutput(await readJson(signed, ERROR_OUTPUT_FAILED))
      })
      assertOutputLease(signal)
      const response = await sendOutputStream({ url, headers, source, signal, timeoutMs: this.transferTimeoutMs })
      return { response, headers }
    })
    if (!canAcknowledgePut(response, headers)) {
      const status = response.status
      await discard(response)
      throw new ProcessingWorkerError(ERROR_OUTPUT_FAILED, status)
    }
    await discard(response)
    await source.handle.close().catch(() => undefined)
    assertOutputLease(signal)
    // WHY: Sign and ACK acquire the process budget before the per-job control lock.
    await runTransfer(() => runControl(async () => {
      const ack = await acknowledgeUpload(
        { bytes, digest, signal },
        (etag, lastModified) => post('ack', { etag, lastModified }),
      )
      await discard(ack)
      if (ack.status !== HTTP.NO_CONTENT) throw failure(ack.status, { leased: true, code: ERROR_OUTPUT_FAILED })
    }))
  }
}
