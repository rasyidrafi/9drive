import { acknowledgeUpload, canAcknowledgePut } from '../workers/verify-upload.js'
import { animationDelaysMs } from '../media-frames/animation-timing.js'
import { createHash } from 'node:crypto'
import { extractCaptureDate } from '../media-frames/capture-date.js'
import type { MediaDimensions } from '../media-frames/dimensions.js'
import { fetchInput } from '../workers/fetch-input.js'
import { HTTP } from '../../utils/http-status.js'
import type { RangeReadOptions } from '../media-frames/types.js'
import type { ProcessingResources } from '../workers/host-resources.js'
import { claimFrom, renewedExpiry, responseFailure, workerBase } from './client-protocol.js'
import { MediaWorkerError, type MediaClaim } from './types.js'

const MAX_JSON_BYTES = 65_536
const MAX_RANGE_BYTES = 16_777_216
const API_TIMEOUT_MS = 15_000
const TRANSFER_TIMEOUT_MS = 45_000

type RequestOptions = RequestInit & { signal: AbortSignal; timeoutMs?: number; decompress?: false }
type JsonOptions = { payload: unknown; signal: AbortSignal; lease?: string }
type HeartbeatOptions = { formats: string[]; signal: AbortSignal; capacity?: number; resources?: ProcessingResources }
type ResultOptions = { output: Buffer; signal: AbortSignal; dimensions?: MediaDimensions }
type FailureOptions = { code: string; signal: AbortSignal }

async function discard(response: Response) {
  await response.body?.cancel().catch(() => undefined)
}

// WHY: Even a peer omitting or lying about Content-Length cannot exceed the buffer limit.
async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new MediaWorkerError('INPUT_UNAVAILABLE')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      const value: unknown = result.value
      if (!(value instanceof Uint8Array)) throw new MediaWorkerError('INPUT_UNAVAILABLE', undefined, true)
      size += value.byteLength
      if (size > limit) throw new MediaWorkerError('INPUT_UNAVAILABLE', undefined, true)
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, size)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function hasExactContentRange(headers: Headers, { start, end, total }: { start: number; end: number; total: number }) {
  const range = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(headers.get('content-range') ?? '')
  return range !== null && Number(range[1]) === start && Number(range[2]) === end && Number(range[3]) === total
}

async function readExactRange(response: Response, length: number) {
  const declared = response.headers.get('content-length')
  const encoding = response.headers.get('content-encoding')
  // WHY: Range offsets refer to original bytes, not an encoded response representation.
  if ((declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== length)) ||
      (encoding !== null && encoding.toLowerCase() !== 'identity')) {
    await discard(response)
    throw new MediaWorkerError('INPUT_UNAVAILABLE', undefined, true)
  }
  try {
    const bytes = await boundedBody(response, length)
    if (bytes.length !== length) throw new MediaWorkerError('INPUT_UNAVAILABLE')
    return bytes
  } catch (error) {
    if (error instanceof MediaWorkerError && error.permanent) throw error
    throw new MediaWorkerError('INPUT_UNAVAILABLE')
  }
}

function uploadHeaders(value: unknown): Headers {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error()
  const headers = new Headers()
  for (const [name, header] of Object.entries(value)) {
    if (typeof header !== 'string' || ['authorization', 'x-worker-lease', 'cookie', 'proxy-authorization'].includes(name.toLowerCase())) throw new Error()
    headers.set(name, header)
  }
  return headers
}

async function signedUpload(response: Response): Promise<{ url: URL; headers: Headers }> {
  try {
    const value: unknown = JSON.parse((await boundedBody(response, MAX_JSON_BYTES)).toString('utf8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error()
    const record = value as Record<string, unknown>
    if (typeof record.url !== 'string') throw new Error()
    const url = new URL(record.url)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error()
    return { url, headers: uploadHeaders(record.headers) }
  } catch {
    throw new MediaWorkerError('RESULT_FAILED')
  }
}

async function uploadResult(signed: Response, { output, signal }: ResultOptions): Promise<void> {
  const { url, headers } = await signedUpload(signed)
  let uploaded: Response
  try {
    uploaded = await fetch(url, { method: 'PUT', credentials: 'omit', headers, body: new Uint8Array(output), redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)]) })
  } catch {
    throw new MediaWorkerError('RESULT_FAILED')
  }
  await discard(uploaded)
  if (!canAcknowledgePut(uploaded, headers)) throw new MediaWorkerError('RESULT_FAILED')
}

export class MediaWorkerClient {
  private readonly metadata = new WeakMap<MediaClaim, string>()
  private readonly base: string

  constructor(base: string, private readonly token: string) {
    this.base = workerBase(base, token)
  }

  private async request(path: string, { signal, timeoutMs = API_TIMEOUT_MS, ...init }: RequestOptions) {
    try {
      return await fetch(`${this.base}${path}`, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        headers: { Authorization: `Bearer ${this.token}`, ...init.headers },
      })
    } catch {
      throw new MediaWorkerError('INPUT_UNAVAILABLE')
    }
  }

  private async json(path: string, { payload, signal, lease }: JsonOptions): Promise<unknown> {
    const response = await this.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(lease === undefined ? {} : { 'X-Worker-Lease': lease }) },
      body: JSON.stringify(payload), signal,
    })
    if (!response.ok) {
      await discard(response)
      throw responseFailure(response.status, { code: 'INPUT_UNAVAILABLE', leased: lease !== undefined })
    }
    try {
      const body = await boundedBody(response, MAX_JSON_BYTES)
      return JSON.parse(body.toString('utf8')) as unknown
    } catch {
      throw new MediaWorkerError('INPUT_UNAVAILABLE')
    }
  }

  async heartbeat({ formats, signal, capacity = 1, resources }: HeartbeatOptions): Promise<void> {
    const response = await this.request('/heartbeat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 2, capabilities: { concurrency: capacity, formats, resources } }), signal,
    })
    await discard(response)
    if (!response.ok) throw new MediaWorkerError('INPUT_UNAVAILABLE')
  }

  async claim(signal: AbortSignal): Promise<MediaClaim | null> {
    return claimFrom(await this.json('/claim', { payload: {}, signal }))
  }

  async renew(job: MediaClaim, signal: AbortSignal): Promise<string> {
    const value = await this.json(`/jobs/${encodeURIComponent(job.id)}/renew`, { payload: {}, signal, lease: job.lease })
    return renewedExpiry(value)
  }

  async readRange(job: MediaClaim, { start, end, total, signal }: RangeReadOptions): Promise<Buffer> {
    if (![start, end, total].every(Number.isSafeInteger) || start < 0 || end < start || end >= total) {
      throw new MediaWorkerError('INVALID_JOB')
    }
    const length = end - start + 1
    if (length > MAX_RANGE_BYTES) throw new MediaWorkerError('INPUT_TOO_LARGE')
    const range = `bytes=${start}-${end}`
    const input = await fetchInput({ range, signal, timeoutMs: TRANSFER_TIMEOUT_MS }, {
      rejectTicket: status => responseFailure(status, { code: 'INPUT_UNAVAILABLE', leased: true }),
      request: headers => this.request(`/jobs/${encodeURIComponent(job.id)}/input`, {
        method: 'GET', headers: { ...headers, 'X-Worker-Lease': job.lease, Range: range, 'Accept-Encoding': 'identity' },
        decompress: false, signal, timeoutMs: TRANSFER_TIMEOUT_MS,
      }),
      receive: async response => {
        if (response.status !== HTTP.PARTIAL_CONTENT) {
          await discard(response)
          throw new MediaWorkerError('INPUT_UNAVAILABLE', response.status, true)
        }
        if (!hasExactContentRange(response.headers, { start, end, total })) {
          await discard(response)
          throw new MediaWorkerError('INPUT_UNAVAILABLE', undefined, true)
        }
        return await readExactRange(response, length)
      },
    }).catch(error => {
      if (error instanceof MediaWorkerError) throw error
      throw new MediaWorkerError('INPUT_UNAVAILABLE')
    })
    if (job.task === 'image.thumbnail' && length === total) {
      this.metadata.set(job, JSON.stringify({ capturedAt: await extractCaptureDate(input), delays: await animationDelaysMs(job.mimeType, input) }))
    }
    return input
  }

  async result(job: MediaClaim, { output, signal, dimensions }: ResultOptions): Promise<void> {
    const capture = this.metadata.get(job)
    const path = `/jobs/${encodeURIComponent(job.id)}/result`
    const bytes = output.length
    const digest = createHash('sha256').update(output).digest('hex')
    const post = (action: 'sign' | 'ack', proof: { etag?: string; lastModified?: string } = {}) => this.request(path, {
      method: 'POST', headers: {
        'X-Worker-Lease': job.lease, 'Content-Type': 'application/json',
        ...(capture !== undefined && { 'X-9Drive-Capture': capture }),
        ...(dimensions && { 'X-9Drive-Dimensions': `${dimensions.width}x${dimensions.height}` }),
      },
      body: JSON.stringify({ action, bytes, digest, verifiedEtag: proof.etag, verifiedLastModified: proof.lastModified }), signal,
    })
    const signed = await post('sign')
    if (!signed.ok) {
      await discard(signed)
      throw responseFailure(signed.status, { code: 'RESULT_FAILED', leased: true })
    }
    await uploadResult(signed, { output, signal })
    const ack = await acknowledgeUpload({ bytes, digest, signal }, (etag, lastModified) => post('ack', { etag, lastModified }))
    await discard(ack)
    if (ack.status !== HTTP.NO_CONTENT) throw responseFailure(ack.status, { code: 'RESULT_FAILED', leased: true })
  }

  async fail(job: MediaClaim, { code, signal }: FailureOptions): Promise<void> {
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/fail`, {
      method: 'POST', headers: { 'X-Worker-Lease': job.lease, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }), signal,
    })
    await discard(response)
    if (!response.ok) throw responseFailure(response.status, { code: 'INPUT_UNAVAILABLE', leased: true })
  }
}
