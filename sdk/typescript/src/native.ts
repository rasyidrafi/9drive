import { createHash } from 'node:crypto'
import { acknowledge, storageInput, storagePut, validWebp, verifyStored } from './storage.ts'
import { isRecord } from './protocol.ts'

/** Native v2 clients for the media, compression and AI credential planes. */
export const MEDIA_TASKS = ['image.thumbnail', 'video.thumbnail'] as const
export const COMPRESSION_TASKS = ['image.compress', 'video.compress'] as const
export const AI_TASKS = ['image.ocr', 'image.caption', 'image.classification', 'image.object_detection', 'image.embedding', 'face.analysis'] as const
export const AI_SCHEMA_VERSION = 4
export type MediaTask = (typeof MEDIA_TASKS)[number]
export type CompressionTask = (typeof COMPRESSION_TASKS)[number]
export type AiTask = (typeof AI_TASKS)[number]
export type WorkerLease = { id: string; leaseToken: string }
export type NativeJob = WorkerLease & { task: string; [key: string]: unknown }
export type AiGrant = { task: AiTask; modelId: string; modelRevision: string }
export type AiProfileDigestLookup = (grant: AiGrant) => string | undefined
export type NativeNamespace = 'media' | 'compression' | 'ai'

const HEADER = /^[!-~]{1,2048}$/
const ID = /^[A-Za-z0-9_-]{1,128}$/
const MODEL_PART = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}(?![\s\S])/
const DIGEST = /^[0-9a-f]{64}(?![\s\S])/
const LOST = new Set([401, 403, 404, 409, 410])

export class NativeWorkerError extends Error {
  readonly code: 'INVALID_REQUEST' | 'REQUEST_FAILED' | 'LEASE_LOST'
  readonly status: number | undefined
  constructor(code: NativeWorkerError['code'], status?: number) {
    super(code)
    this.code = code
    this.status = status
    this.name = 'NativeWorkerError'
  }
}

function baseUrl(base: string, namespace: NativeNamespace, allowInsecureAi: boolean): string {
  try {
    const url = new URL(base)
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'https:' || (url.protocol === 'http:' && (namespace !== 'ai' || allowInsecureAi) && ['localhost', '127.0.0.1', '[::1]', 'backend', ...(namespace === 'ai' && allowInsecureAi ? ['frontend'] : [])].includes(url.hostname)))) throw new Error()
    const path = url.pathname.replace(/\/+$/, '')
    const suffix = `/worker/v2/${namespace}`
    if (/\/worker\/v2\/(media|compression|processing|ai)$/.test(path) && !path.endsWith(suffix)) throw new Error()
    url.pathname = path.endsWith(suffix) ? path : `${path.replace(/\/worker\/v2$/, '')}${suffix}`
    return url.toString().replace(/\/+$/, '')
  } catch { throw new Error('Invalid worker configuration') }
}

function credential(value: string): string {
  if (!HEADER.test(value)) throw new NativeWorkerError('INVALID_REQUEST')
  return value
}

async function boundedJson(response: Response): Promise<unknown> {
  if (response.status === 204) return {}
  const reader = response.body?.getReader()
  if (!reader) throw new NativeWorkerError('REQUEST_FAILED')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > 65_536) throw new NativeWorkerError('REQUEST_FAILED')
      chunks.push(part.value)
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
  } catch { throw new NativeWorkerError('REQUEST_FAILED') }
  finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
}

/** Low-level client: returned transfer responses must be consumed or cancelled by the caller. */
export class NativeWorkerClient {
  private readonly base: string
  private token: string
  private readonly profileDigestFor: AiProfileDigestLookup | undefined
  readonly namespace: NativeNamespace
  constructor(base: string, namespace: NativeNamespace, token: string, options: { allowInsecureAi?: boolean; profileDigestFor?: AiProfileDigestLookup } = {}) {
    this.namespace = namespace
    this.profileDigestFor = options.profileDigestFor
    this.base = baseUrl(base, namespace, options.allowInsecureAi === true)
    this.token = credential(token)
  }
  /** Replace the AI credential with the returned session token, or rotate a bearer. */
  setToken(token: string): void { this.token = credential(token) }

  private jobPath(job: WorkerLease, action: string): string {
    if (!ID.test(job.id)) throw new NativeWorkerError('INVALID_REQUEST')
    credential(job.leaseToken)
    return `/jobs/${job.id}/${action}`
  }

  private async request(path: string, options: { method: string; signal: AbortSignal; body?: BodyInit; headers?: Record<string, string>; job?: WorkerLease }): Promise<Response> {
    let response: Response
    try {
      response = await fetch(this.base + path, {
        method: options.method, body: options.body, redirect: 'error',
        signal: options.signal,
        headers: { Authorization: `Bearer ${this.token}`, ...options.headers,
          ...(this.namespace === 'ai' ? { 'X-AI-Schema-Version': String(AI_SCHEMA_VERSION) } : {}),
          ...(options.job ? { 'X-Worker-Lease': credential(options.job.leaseToken) } : {}) },
      })
    } catch { throw new NativeWorkerError('REQUEST_FAILED') }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new NativeWorkerError(options.job && LOST.has(response.status) ? 'LEASE_LOST' : 'REQUEST_FAILED', response.status)
    }
    return response
  }

  private async json(path: string, body: unknown, signal: AbortSignal, job?: WorkerLease): Promise<unknown> {
    const response = await this.request(path, { method: 'POST', signal, job, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return boundedJson(response)
  }

  heartbeat(capabilities: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    return this.json('/heartbeat', { protocolVersion: 2, capabilities,
      ...(this.namespace === 'ai' ? { aiSchemaVersion: AI_SCHEMA_VERSION } : {}) }, signal)
  }
  async claim(signal: AbortSignal, waitSeconds = 0): Promise<NativeJob | null> {
    if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 20 || (this.namespace !== 'ai' && waitSeconds !== 0)) throw new NativeWorkerError('INVALID_REQUEST')
    const value = await this.json('/claim', this.namespace === 'ai' ? { waitSeconds } : {}, signal)
    if (typeof value !== 'object' || value === null || !('job' in value)) throw new NativeWorkerError('REQUEST_FAILED')
    const job = value.job
    if (job === null) return null
    if (typeof job !== 'object' || job === null || !('id' in job) || typeof job.id !== 'string' || !ID.test(job.id) || !('leaseToken' in job) || typeof job.leaseToken !== 'string' || !HEADER.test(job.leaseToken) || !('task' in job) || typeof job.task !== 'string') throw new NativeWorkerError('REQUEST_FAILED')
    const tasks: readonly string[] = this.namespace === 'media' ? MEDIA_TASKS : this.namespace === 'compression' ? COMPRESSION_TASKS : AI_TASKS
    if (!tasks.includes(job.task)) throw new NativeWorkerError('REQUEST_FAILED')
    if (this.namespace === 'ai') this.validateAiClaim(job as NativeJob)
    return job as NativeJob
  }
  private validateAiClaim(job: NativeJob): void {
    if (job.schemaVersion !== AI_SCHEMA_VERSION || !AI_TASKS.includes(job.task as AiTask)) throw new NativeWorkerError('REQUEST_FAILED')
    const { task, modelId, modelRevision, profileDigest } = job
    if (task !== 'image.embedding' && task !== 'face.analysis') {
      if (Object.hasOwn(job, 'profileDigest')) throw new NativeWorkerError('REQUEST_FAILED')
      return
    }
    if (typeof modelId !== 'string' || !MODEL_PART.test(modelId) ||
        typeof modelRevision !== 'string' || !MODEL_PART.test(modelRevision) ||
        typeof profileDigest !== 'string' || !DIGEST.test(profileDigest) ||
        profileDigest !== this.profileDigestFor?.({ task, modelId, modelRevision })) {
      throw new NativeWorkerError('REQUEST_FAILED')
    }
  }
  renew(job: WorkerLease, signal: AbortSignal, progress: { progressPercent?: number; etaSeconds?: number } = {}): Promise<unknown> { return this.json(this.jobPath(job, 'renew'), progress, signal, job) }
  cancel(job: WorkerLease, signal: AbortSignal): Promise<unknown> { return this.json(this.jobPath(job, 'cancel'), {}, signal, job) }
  retry(job: WorkerLease, signal: AbortSignal): Promise<unknown> { return this.json(this.jobPath(job, 'retry'), {}, signal, job) }
  fail(job: WorkerLease, body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> { return this.json(this.jobPath(job, 'fail'), body, signal, job) }
  complete(job: WorkerLease, body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (this.namespace === 'ai' && (body.schemaVersion !== AI_SCHEMA_VERSION || !Object.hasOwn(body, 'schemaVersion') || !Object.hasOwn(body, 'result') || Object.keys(body).length !== 2)) throw new NativeWorkerError('INVALID_REQUEST')
    return this.json(this.jobPath(job, 'complete'), body, signal, job)
  }
  skip(job: WorkerLease, body: { reason: string; detail?: string }, signal: AbortSignal): Promise<unknown> {
    if (this.namespace !== 'compression') throw new NativeWorkerError('INVALID_REQUEST')
    return this.json(this.jobPath(job, 'skip'), body, signal, job)
  }
  openOutput(job: WorkerLease, declaration: { sizeBytes: string; mimeType: string; sha256: string }, signal: AbortSignal): Promise<unknown> {
    if (this.namespace !== 'compression') throw new NativeWorkerError('INVALID_REQUEST')
    return this.json(this.jobPath(job, 'output'), declaration, signal, job)
  }
  private async transfer<T>(run: () => Promise<T>): Promise<T> {
    try { return await run() }
    catch (error) {
      if (error instanceof NativeWorkerError) throw error
      throw new NativeWorkerError('REQUEST_FAILED')
    }
  }

  async putOutput(job: WorkerLease, options: { chunk: Uint8Array; start: number; total: number; signal: AbortSignal }): Promise<unknown> {
    const { chunk, start, total, signal } = options
    if (this.namespace !== 'compression' || !Number.isSafeInteger(start) || !Number.isSafeInteger(total) ||
        start < 0 || !chunk.length || chunk.length > 16 * 1024 ** 2 || start + chunk.length > total) throw new NativeWorkerError('INVALID_REQUEST')
    const path = this.jobPath(job, 'direct')
    return this.transfer(async () => {
      const ticket = await this.json(path, { action: 'part', offset: String(start) }, signal, job)
      await storagePut(ticket, { base: this.base, signal, bytes: chunk.length, body: new Uint8Array(chunk), multipart: true })
      const receipt = await this.json(path, { action: 'ack', offset: String(start) }, signal, job)
      if (!isRecord(receipt) || receipt.offset !== String(start + chunk.length)) throw new NativeWorkerError('REQUEST_FAILED')
      return receipt
    })
  }

  async verifyOutput(job: WorkerLease, proof: { bytes: number; digest: string }, signal: AbortSignal): Promise<void> {
    if (this.namespace !== 'compression' || !Number.isSafeInteger(proof.bytes) || proof.bytes <= 0 ||
      !DIGEST.test(proof.digest)) throw new NativeWorkerError('INVALID_REQUEST')
    await this.transfer(async () => {
      const ticket = await this.json(this.jobPath(job, 'direct'), { action: 'verify' }, signal, job)
      if (!isRecord(ticket) || ticket.sizeBytes !== String(proof.bytes) || ticket.sha256 !== proof.digest) throw new NativeWorkerError('REQUEST_FAILED')
      await verifyStored(ticket, { ...proof, base: this.base, signal })
    })
  }

  input(job: NativeJob, signal: AbortSignal, range?: { start: number; end: number }): Promise<Response> {
    if (range && (this.namespace !== 'media' || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
      range.start < 0 || range.end < range.start)) throw new NativeWorkerError('INVALID_REQUEST')
    if (this.namespace === 'ai') {
      this.validateAiClaim(job)
      return this.frames(job, signal).then(frames => {
        if (frames.length !== 1) throw new NativeWorkerError('INVALID_REQUEST')
        return new Response(new Uint8Array(frames[0]), { headers: { 'Content-Type': 'image/webp' } })
      })
    }
    const total = Number(job.sizeBytes)
    if (typeof job.sizeBytes !== 'string' || !Number.isSafeInteger(total) || total < 1 ||
        (range && range.end >= total)) throw new NativeWorkerError('INVALID_REQUEST')
    return this.transfer(async () => {
      const ticket = this.namespace === 'compression'
        ? await this.json(this.jobPath(job, 'direct'), { action: 'input' }, signal, job)
        : await boundedJson(await this.request(this.jobPath(job, 'input'), { method: 'GET', signal, job,
          headers: { 'X-9Drive-Input': 's3', ...(range && { Range: `bytes=${range.start}-${range.end}` }) } }))
      return storageInput(ticket, { base: this.base, signal, requireEtag: true, range: range && { ...range, total },
        bytes: range ? range.end - range.start + 1 : total })
    })
  }

  async frames(job: NativeJob, signal: AbortSignal): Promise<Buffer[]> {
    if (this.namespace !== 'ai') throw new NativeWorkerError('INVALID_REQUEST')
    this.validateAiClaim(job)
    return this.transfer(async () => {
      const body = await boundedJson(await this.request(this.jobPath(job, 'input'), { method: 'GET', signal, job }))
      if (!isRecord(body) || Object.keys(body).length !== 1 || !Array.isArray(body.frames) || !body.frames.length ||
          body.frames.length > (job.task === 'face.analysis' ? 12 : 4)) throw new NativeWorkerError('REQUEST_FAILED')
      const frames: Buffer[] = []
      let total = 0
      for (const item of body.frames) {
        if (!isRecord(item) || Object.keys(item).length !== 4 || typeof item.bytes !== 'number' ||
            !Number.isSafeInteger(item.bytes) || item.bytes <= 0 || item.bytes > 2 * 1024 ** 2 ||
            item.mimeType !== 'image/webp' || typeof item.sha256 !== 'string' || !DIGEST.test(item.sha256)) throw new NativeWorkerError('REQUEST_FAILED')
        total += item.bytes
        if (total > 8_912_896) throw new NativeWorkerError('REQUEST_FAILED')
        const data = await verifyStored(item, { base: this.base, signal, bytes: item.bytes, digest: item.sha256, preview: true })
        if (!data || !validWebp(data)) throw new NativeWorkerError('REQUEST_FAILED')
        frames.push(data)
      }
      return frames
    })
  }

  async mediaResult(job: WorkerLease, output: Uint8Array, signal: AbortSignal): Promise<void> {
    if (this.namespace !== 'media' || !output.length || output.length > 2 * 1024 ** 2 ||
        !validWebp(Buffer.from(output))) throw new NativeWorkerError('INVALID_REQUEST')
    const path = this.jobPath(job, 'result')
    const bytes = output.byteLength
    const digest = createHash('sha256').update(output).digest('hex')
    await this.transfer(async () => {
      const ticket = await this.json(path, { action: 'sign', bytes, digest }, signal, job)
      await storagePut(ticket, { base: this.base, signal, bytes, body: new Uint8Array(output) })
      const response = await acknowledge({ base: this.base, bytes, digest, signal }, (verifiedEtag, verifiedLastModified) =>
        this.request(path, { method: 'POST', signal, job, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'ack', bytes, digest, verifiedEtag, verifiedLastModified }) }))
      await response.body?.cancel().catch(() => undefined)
      if (response.status !== 204) throw new NativeWorkerError('REQUEST_FAILED')
    })
  }
  register(enrollmentToken: string, grants: AiGrant[], signal: AbortSignal): Promise<unknown> {
    if (this.namespace !== 'ai') throw new NativeWorkerError('INVALID_REQUEST')
    return this.json('/register', { enrollmentToken, protocolVersion: 2, aiSchemaVersion: AI_SCHEMA_VERSION, grants }, signal)
  }
  session(signal: AbortSignal): Promise<unknown> {
    if (this.namespace !== 'ai') throw new NativeWorkerError('INVALID_REQUEST')
    return this.json('/session', {}, signal)
  }
  taxonomy(signal: AbortSignal): Promise<Response> {
    if (this.namespace !== 'ai') throw new NativeWorkerError('INVALID_REQUEST')
    return this.request('/taxonomy', { method: 'GET', signal })
  }
}
