import { createHash } from 'node:crypto'
import type { ReadableStreamDefaultReader } from 'node:stream/web'
import { z } from 'zod'
import { HTTP } from '../../utils/http-status.js'

const MAX_BYTES = 8_388_608
const MAX_ETAG = 1024
const MAX_DATE_MS = 8_640_000_000_000_000
const SECOND_MS = 1000
const CLAIM_LIMIT = 32_768
const TIMEOUT_MS = 30_000
const IDLE_MS = 5_000
const ERROR_MS = 10_000
const LOG_INTERVAL_MS = 60_000
const PATH_WITH_BUCKET = 7
const PATH_SEGMENTS = 6
const hex = z.string().regex(/^[a-f0-9]{64}$/)
const claimSchema = z.object({ job: z.object({ lease: hex, bytes: z.int().positive().max(MAX_BYTES), digest: hex,
  url: z.string(), ifMatch: z.string().max(MAX_ETAG).regex(/^"[^"\x00-\x1f\x7f]+"$/).optional(),
  verifiedModifiedMs: z.int().positive().max(MAX_DATE_MS).multipleOf(SECOND_MS).optional() }).nullable() })
type Job = NonNullable<z.infer<typeof claimSchema>['job']>
type CopyOptions = { endpoint: string; token: string; signal: AbortSignal; fetcher?: typeof fetch }
type Stage = 'claim-transport' | 'claim-status' | 'claim-shape' | 'storage-transport' | 'storage-status' |
  'source-mime' | 'source-encoding' | 'source-length' | 'source-etag' | 'source-modified' | 'source-digest' |
  'copy-transport' | 'copy-status'

class WorkerFailure extends Error {
  constructor(readonly stage: Stage, readonly status?: number) { super('Replica worker failure') }
}

async function classify<T>(stage: Stage, operation: () => Promise<T>): Promise<T> {
  try { return await operation() } catch (error) {
    if (error instanceof WorkerFailure) throw error
    throw new WorkerFailure(stage)
  }
}

export function replicaEndpoint(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  if (!/^http:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(value)) throw new Error('Invalid replica endpoint')
  const url = new URL(value)
  if (url.port === '') throw new Error('Invalid replica endpoint')
  return url.origin
}

function single(params: URLSearchParams, key: string): string | null {
  const values = params.getAll(key)
  return values.length === 1 ? values[0] : null
}

function keyParts(path: string): string[] {
  const parts = path.split('/')
  if (parts.length === PATH_WITH_BUCKET && /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(parts[1])) parts.splice(1, 1)
  if (parts.length !== PATH_SEGMENTS) throw new Error('Invalid storage key')
  return parts
}

function validateKey(path: string, digest: string): void {
  const [, root, kind, id, generation, filename] = keyParts(path)
  if (root !== '.9drive-private' ||
      !/^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/.test(id)) throw new Error('Invalid storage key')
  const thumbnail = kind === 'thumb' && /^[a-f0-9]{64}$/.test(generation) && filename === `${digest}.webp`
  const processing = kind === 'processing' && generation === 'thumbnail.webp' && filename === digest
  if (!thumbnail && !processing) throw new Error('Invalid storage key')
}

function validateVersion(params: URLSearchParams): string | null {
  const versions = [...params.keys()].filter(key => key.toLowerCase() === 'versionid')
  const version = single(params, 'versionId')
  if (versions.length > 1 || (versions.length === 1 && (versions[0] !== 'versionId' || version === '' || version === 'null'))) {
    throw new Error('Invalid storage version')
  }
  return version
}

function validatePin(params: URLSearchParams, job: Pick<Job, 'ifMatch' | 'verifiedModifiedMs'>): void {
  const version = validateVersion(params)
  const signed = single(params, 'X-Amz-SignedHeaders')?.split(';') ?? []
  if (!signed.includes('host')) throw new Error('Missing signed host')
  if (job.ifMatch !== undefined && !signed.includes('if-match')) throw new Error('Unsigned condition')
  // WHY: A grant rebound to the object's exact modification time carries neither pin; grants with no binding at all stay invalid.
  if (version === null && job.ifMatch === undefined && job.verifiedModifiedMs === undefined) throw new Error('Missing storage pin')
}

function requireSigned(params: URLSearchParams): void {
  const required = ['X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Expires']
  if (required.some(key => { const value = single(params, key); return value === null || value === '' }) ||
      single(params, 'X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256') throw new Error('Invalid signature')
}

function parseJob(value: unknown): Job | null {
  const { job } = claimSchema.parse(value)
  if (job === null) return null
  const url = new URL(job.url)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') throw new Error('Invalid storage grant')
  validateKey(decodeURIComponent(url.pathname), job.digest)
  requireSigned(url.searchParams)
  validatePin(url.searchParams, job)
  return job
}

function ignoreCancellation(): void {
  // WHY: Rejected response bodies must not produce unhandled cancellation errors.
}

function discard(response: Response): void {
  if (response.body !== null) void response.body.cancel().catch(ignoreCancellation)
}

async function collect(reader: ReadableStreamDefaultReader<Uint8Array>, options: { limit: number; signal: AbortSignal; overflow?: Stage }): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const result = await reader.read()
    options.signal.throwIfAborted()
    if (result.done) break
    size += result.value.length
    if (size > options.limit) throw new WorkerFailure(options.overflow ?? 'claim-shape')
    chunks.push(result.value)
  }
  return Buffer.concat(chunks, size)
}

async function bounded(response: Response, options: { limit: number; signal: AbortSignal; overflow?: Stage }): Promise<Uint8Array> {
  const { signal } = options
  if (signal.aborted) { discard(response); signal.throwIfAborted() }
  if (response.body === null) throw new Error('Missing body')
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
  const onAbort = () => { void reader.cancel().catch(ignoreCancellation) }
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  try {
    return await collect(reader, options)
  } finally {
    signal.removeEventListener('abort', onAbort)
    void reader.cancel().catch(ignoreCancellation)
    reader.releaseLock()
  }
}

function checkResponse(response: Response, { status, signal, stage }: { status: number; signal: AbortSignal; stage: Stage }): void {
  if (signal.aborted || response.status !== status) {
    discard(response)
    signal.throwIfAborted()
    throw new WorkerFailure(stage, response.status)
  }
}

function generationFailure(headers: Headers, job: Job): Stage | null {
  if (job.ifMatch === undefined) {
    if (job.verifiedModifiedMs === undefined) return null
    // WHY: Grants rebound by exact modification time have no ETag to compare; the exact date binds the read and length plus SHA-256 still verify the body.
    return headers.get('last-modified') === new Date(job.verifiedModifiedMs).toUTCString() ? null : 'source-modified'
  }
  const etag = headers.get('etag')
  if (etag === null || etag === job.ifMatch) return null
  if (etag !== '""') return 'source-etag'
  // WHY: Some gateways lose the ETag after publication. The exact verified date and full digest must still match.
  if (job.verifiedModifiedMs === undefined ||
      headers.get('last-modified') !== new Date(job.verifiedModifiedMs).toUTCString()) return 'source-modified'
  return null
}

function validateSource(response: Response, job: Job): void {
  const headers = response.headers
  const encoding = headers.get('content-encoding')
  const length = headers.get('content-length')
  const stage = headers.get('content-type')?.toLowerCase() !== 'image/webp' ? 'source-mime' :
    encoding !== null && encoding.toLowerCase() !== 'identity' ? 'source-encoding' :
    length !== null && length !== String(job.bytes) ? 'source-length' :
    generationFailure(headers, job)
  if (stage !== null) {
    discard(response)
    throw new WorkerFailure(stage)
  }
}

async function claimJob({ endpoint, token, signal, fetcher }: Required<CopyOptions>): Promise<Job | null> {
  const response = await fetcher(`${endpoint}/claim`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Length': '0' },
    redirect: 'error', signal })
  checkResponse(response, { status: HTTP.OK, signal, stage: 'claim-status' })
  return await classify('claim-shape', async () => {
    const value: unknown = JSON.parse(new TextDecoder().decode(await bounded(response, { limit: CLAIM_LIMIT, signal })))
    return parseJob(value)
  })
}

async function readSource(job: Job, { signal, fetcher }: Required<CopyOptions>): Promise<Uint8Array> {
  signal.throwIfAborted()
  const response = await fetcher(job.url, { method: 'GET', headers: { 'Accept-Encoding': 'identity',
    ...(job.ifMatch === undefined ? {} : { 'If-Match': job.ifMatch }) },
    credentials: 'omit', decompress: false, redirect: 'error', signal })
  checkResponse(response, { status: HTTP.OK, signal, stage: 'storage-status' })
  validateSource(response, job)
  const bytes = await bounded(response, { limit: job.bytes, signal, overflow: 'source-length' })
  if (bytes.length !== job.bytes) throw new WorkerFailure('source-length')
  if (createHash('sha256').update(bytes).digest('hex') !== job.digest) throw new WorkerFailure('source-digest')
  return bytes
}

async function uploadCopy({ job, bytes, options }: { job: Job; bytes: Uint8Array; options: Required<CopyOptions> }): Promise<void> {
  const { endpoint, token, signal, fetcher } = options
  signal.throwIfAborted()
  const response = await fetcher(`${endpoint}/copy`, { method: 'POST', headers: { Authorization: `Bearer ${token}`,
    'X-Worker-Lease': job.lease, 'Content-Type': 'image/webp', 'Content-Length': String(bytes.length) },
    body: bytes, redirect: 'error', signal })
  checkResponse(response, { status: HTTP.NO_CONTENT, signal, stage: 'copy-status' })
  discard(response)
}

export async function copyReplicaOnce(options: CopyOptions): Promise<boolean> {
  const request = { ...options, fetcher: options.fetcher ?? fetch, signal: AbortSignal.any([options.signal, AbortSignal.timeout(TIMEOUT_MS)]) }
  request.signal.throwIfAborted()
  const job = await classify('claim-transport', () => claimJob(request))
  request.signal.throwIfAborted()
  if (job === null) return false
  const bytes = await classify('storage-transport', () => readSource(job, request))
  await classify('copy-transport', () => uploadCopy({ job, bytes, options: request }))
  return true
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>(resolve => {
    const timer = setTimeout(done, ms)
    function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
  })
}

function reportFailure(error: unknown, { signal, lastLogged }: { signal: AbortSignal; lastLogged: Map<Stage, number> }) {
  if (signal.aborted || !(error instanceof WorkerFailure)) return
  const now = Date.now()
  if (now - (lastLogged.get(error.stage) ?? -Infinity) < LOG_INTERVAL_MS) return
  lastLogged.set(error.stage, now)
  if (error.status === undefined) console.warn('Replica worker:', error.stage)
  else console.warn('Replica worker:', error.stage, error.status)
}

export async function runReplicaWorker({ endpoint, token, signal }: { endpoint: string | undefined; token: string; signal: AbortSignal }): Promise<void> {
  if (endpoint === undefined) return
  const lastLogged = new Map<Stage, number>()
  while (!signal.aborted) {
    try {
      if (!await copyReplicaOnce({ endpoint, token, signal })) await pause(IDLE_MS, signal)
    } catch (error) {
      reportFailure(error, { signal, lastLogged })
      await pause(ERROR_MS, signal)
    }
  }
}
