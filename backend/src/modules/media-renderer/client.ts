import { MediaWorkerError, type MediaClaim } from './types.js'

const MAX_JSON_BYTES = 64 * 1024
const MAX_RANGE_BYTES = 16 * 1024 * 1024
const API_TIMEOUT_MS = 15_000
const TRANSFER_TIMEOUT_MS = 45_000

function failure(status: number, code: 'INPUT_UNAVAILABLE' | 'RESULT_FAILED', leased: boolean) {
  if (leased && [401, 403, 404, 409, 410].includes(status)) return new MediaWorkerError('LEASE_LOST')
  return new MediaWorkerError(code)
}

async function discard(response: Response) {
  await response.body?.cancel().catch(() => undefined)
}

// Reject, rather than buffer, an overlong response even if a peer ignores
// Range or omits/lies about Content-Length.
async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new MediaWorkerError('INPUT_UNAVAILABLE')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new MediaWorkerError('INPUT_UNAVAILABLE')
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, size)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function claimFrom(value: unknown): MediaClaim | null {
  if (!value || typeof value !== 'object' || !('job' in value)) throw new MediaWorkerError('INVALID_JOB')
  const job = value.job
  if (job === null) return null
  if (!job || typeof job !== 'object') throw new MediaWorkerError('INVALID_JOB')
  const j = job as Record<string, unknown>
  if (typeof j.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(j.id) ||
      typeof j.lease !== 'string' || !/^[^\s\x00-\x1f\x7f]{1,2048}$/.test(j.lease) ||
      typeof j.task !== 'string' || typeof j.mimeType !== 'string' || j.mimeType.length > 128 ||
      typeof j.sizeBytes !== 'string' || typeof j.profileVersion !== 'number' || !Number.isInteger(j.profileVersion) ||
      typeof j.expiresAt !== 'string' || !Number.isFinite(Date.parse(j.expiresAt))) {
    throw new MediaWorkerError('INVALID_JOB')
  }
  return j as unknown as MediaClaim
}

export class MediaWorkerClient {
  private readonly base: string

  constructor(base: string, private readonly token: string) {
    const url = new URL(base)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        !/^[^\s\x00-\x1f\x7f]{1,2048}$/.test(token)) {
      throw new Error('Invalid media worker configuration')
    }
    this.base = url.toString().replace(/\/+$/, '')
  }

  private async request(path: string, init: RequestInit, signal: AbortSignal, timeout = API_TIMEOUT_MS) {
    try {
      return await fetch(`${this.base}${path}`, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        headers: { Authorization: `Bearer ${this.token}`, ...init.headers },
      })
    } catch {
      throw new MediaWorkerError('INPUT_UNAVAILABLE')
    }
  }

  private async json(path: string, payload: unknown, signal: AbortSignal, lease?: string): Promise<unknown> {
    const response = await this.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(lease ? { 'X-Media-Lease': lease } : {}) },
      body: JSON.stringify(payload),
    }, signal)
    if (!response.ok) {
      await discard(response)
      throw failure(response.status, 'INPUT_UNAVAILABLE', !!lease)
    }
    try {
      const body = await boundedBody(response, MAX_JSON_BYTES)
      return JSON.parse(body.toString('utf8')) as unknown
    } catch {
      throw new MediaWorkerError('INPUT_UNAVAILABLE')
    }
  }

  async heartbeat(formats: string[], signal: AbortSignal, capacity = 1): Promise<void> {
    const response = await this.request('/heartbeat', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capacity, formats }),
    }, signal)
    await discard(response)
    if (!response.ok) throw new MediaWorkerError('INPUT_UNAVAILABLE')
  }

  async claim(signal: AbortSignal): Promise<MediaClaim | null> {
    return claimFrom(await this.json('/claim', {}, signal))
  }

  async renew(job: MediaClaim, signal: AbortSignal): Promise<string> {
    const value = await this.json(`/jobs/${encodeURIComponent(job.id)}/renew`, {}, signal, job.lease)
    if (!value || typeof value !== 'object' || !('expiresAt' in value) ||
        typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt))) {
      throw new MediaWorkerError('LEASE_LOST')
    }
    return value.expiresAt
  }

  async readRange(job: MediaClaim, start: number, end: number, total: number, signal: AbortSignal): Promise<Buffer> {
    if (![start, end, total].every(Number.isSafeInteger) || start < 0 || end < start || end >= total) {
      throw new MediaWorkerError('INVALID_JOB')
    }
    const length = end - start + 1
    if (length > MAX_RANGE_BYTES) throw new MediaWorkerError('INPUT_TOO_LARGE')
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/input`, {
      // Node fetch adds Accept-Encoding: identity to ranged requests. Still
      // reject any encoded response below rather than accepting transformed bytes.
      method: 'GET', headers: { 'X-Media-Lease': job.lease, Range: `bytes=${start}-${end}` },
    }, signal, TRANSFER_TIMEOUT_MS)
    if (response.status !== 206) {
      await discard(response)
      throw failure(response.status, 'INPUT_UNAVAILABLE', true)
    }
    const range = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '')
    const declared = response.headers.get('content-length')
    const encoding = response.headers.get('content-encoding')
    if (!range || Number(range[1]) !== start || Number(range[2]) !== end || Number(range[3]) !== total ||
        (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== length)) ||
        (encoding !== null && encoding.toLowerCase() !== 'identity')) {
      await discard(response)
      throw new MediaWorkerError('INPUT_UNAVAILABLE')
    }
    try {
      const bytes = await boundedBody(response, length)
      if (bytes.length !== length) throw new MediaWorkerError('INPUT_UNAVAILABLE')
      return bytes
    } catch {
      throw new MediaWorkerError('INPUT_UNAVAILABLE')
    }
  }

  async result(job: MediaClaim, output: Buffer, signal: AbortSignal): Promise<void> {
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/result`, {
      method: 'PUT', headers: { 'X-Media-Lease': job.lease, 'Content-Type': 'image/webp' },
      body: new Uint8Array(output),
    }, signal, TRANSFER_TIMEOUT_MS)
    await discard(response)
    if (!response.ok) throw failure(response.status, 'RESULT_FAILED', true)
  }

  async fail(job: MediaClaim, code: string, signal: AbortSignal): Promise<void> {
    const response = await this.request(`/jobs/${encodeURIComponent(job.id)}/fail`, {
      method: 'POST', headers: { 'X-Media-Lease': job.lease, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    }, signal)
    await discard(response)
    if (!response.ok) throw failure(response.status, 'INPUT_UNAVAILABLE', true)
  }
}
