import { API_URL } from '@/lib/api'
import { recordCheckpoint, restoreSession } from '@/lib/resumable-upload-checkpoints'
import type { UploadJob, UploadState } from '@/lib/resumable-upload-state'
import {
  checkOwner, checkSignal, hasPartSize, HTTP_GONE, isCancelPending, isTransient, MAX_RETRIES,
  type ResumableSession, retryRequest, sessionLock, sessionPath, uploadFailureCode, uploadIdentityConflict,
  type UploadReply, waitForRetry, withLock,
} from '@/lib/resumable-upload-transport'
import { isNonEmptyUploadString, MILLISECONDS_PER_SECOND } from '@/lib/upload-checkpoints'
import { uploadApiFetch, withUploadDeadline } from '@/lib/upload-request'

type InitReply = { sessionId?: unknown; provider?: unknown; partSize?: unknown; offset?: unknown }
const EXPIRED_TICKET_STATUS = 403
const HTTP_REQUEST_TIMEOUT = 408
const HTTP_SERVER_ERROR_START = 500
const PUT_GRACE_MS = 60_000
const MIN_PUT_BYTES_PER_SECOND = 65_536
const MAX_PUT_TIMEOUT_MS = 720_000
const AMBIGUOUS_INIT_ERRORS = new Set(['TypeError', 'SyntaxError', 'NetworkError', 'TimeoutError'])

type TransferInput = {
  job: UploadJob; file: File; mimeType: string; signal: AbortSignal; assertUpload: () => void; retrying: () => void
}
type ChunkTransfer = TransferInput & { session: ResumableSession; resumed: boolean }
type Chunk = { start: number; end: number }
type ServerPosition = { completed: true } | { completed: false; offset: number }

function uploadMimeType(file: File) {
  const imageExtension = /\.(heic|heif|avif)$/i.exec(file.name)?.[1].toLowerCase()
  if (isNonEmptyUploadString(file.type)) return file.type
  return imageExtension === undefined ? 'application/octet-stream' : `image/${imageExtension}`
}

function validSession(session: InitReply | null | undefined): session is ResumableSession {
  if (session == null || !isNonEmptyUploadString(session.sessionId)) return false
  return session.provider === 's3' && typeof session.partSize === 'number' && hasPartSize(session.partSize)
}

function optionalId(value: string | null) {
  return isNonEmptyUploadString(value) ? value : undefined
}

function initMayHaveSucceeded(error: unknown) {
  const { name, status, code } = (error ?? {}) as { name?: string; status?: number; code?: string }
  if (code === 'UPLOAD_REQUEST_CONFLICT') return false
  if (status !== undefined) {
    return status >= HTTP_SERVER_ERROR_START || status === HTTP_REQUEST_TIMEOUT || code === 'UPLOAD_SESSION_BUSY' ? true : undefined
  }
  return name !== undefined && AMBIGUOUS_INIT_ERRORS.has(name) ? true : undefined
}

async function initSession({ job: { item }, file, mimeType, signal, assertUpload, retrying }: TransferInput) {
  // WHY: Drain the bounded init even on user cancellation so a known session can be deleted.
  const reply = await retryRequest(async () => {
    assertUpload()
    try {
      return await uploadApiFetch<InitReply | null | undefined>('/uploads/resumable/init', {
        method: 'POST', body: JSON.stringify({
          requestId: item.requestId, fileName: file.name, mimeType, sizeBytes: String(file.size),
          folderId: optionalId(item.folderId), targetAccountId: optionalId(item.targetAccountId),
          sha256: item.identity.sha256, allowDuplicate: item.identity.allowDuplicate,
        }),
      })
    } catch (error) {
      item.initUncertain = initMayHaveSucceeded(error) ?? item.initUncertain
      throw error
    }
  }, { signal, retries: MAX_RETRIES, onRetry: retrying })
  const offset = reply?.offset
  if (!validSession(reply)) {
    if (reply && isNonEmptyUploadString(reply.sessionId) && reply.provider === 's3') {
      item.session = { sessionId: reply.sessionId, provider: reply.provider }
    }
    throw Object.assign(new Error('Direct S3 uploads are not supported by this upload session'), { code: 'DIRECT_UPLOAD_UNSUPPORTED' })
  }
  item.session = reply
  item.initUncertain = false
  assertUpload()
  return { session: reply, resumed: typeof offset === 'number' && offset > 0 }
}

export async function transfer(state: UploadState, job: UploadJob) {
  const { item } = job
  const { file, controller, owner } = item
  if (!file || !controller) throw new Error('Upload attempt is missing its file or controller')
  const { signal } = controller
  const mimeType = uploadMimeType(file)
  const assertUpload = () => { checkOwner(owner); checkSignal(signal) }
  const retrying = () => state.updateFile(job, { status: 'retrying', bytesPerSecond: undefined })
  assertUpload()
  if (!file.size) throw new Error('Invalid upload size')
  const input = { job, file, mimeType, signal, assertUpload, retrying }
  if (!item.initUncertain) restoreSession(state, { item, file, mimeType })
  const existingSession = item.session
  const initialized = existingSession ? { session: existingSession, resumed: true } : await initSession(input)
  return await transferLocked(state, { ...input, ...initialized, saveCheckpoint: !existingSession })
}

async function transferLocked(state: UploadState, input: ChunkTransfer & { saveCheckpoint: boolean }) {
  const { job: { item }, session, signal, file, mimeType, saveCheckpoint } = input
  const name = sessionLock({ owner: item.owner, sessionId: session.sessionId })
  return await withLock({ name, signal }, async () => {
    if (saveCheckpoint) await recordCheckpoint({ item, file, mimeType, signal })
    return await transferChunks(state, input)
  }) === true
}

function validateMultipartOffset(reply: UploadReply, { offset, session }: { offset: number; session: ResumableSession }) {
  const { partSize } = session
  if (!hasPartSize(partSize)) return
  if (offset % partSize !== 0 || (reply.partSize !== undefined && reply.partSize !== partSize)) {
    throw new Error('Invalid S3 multipart status')
  }
}

function readOffset(reply: UploadReply, { file, session }: ChunkTransfer) {
  const rawOffset = reply.offset
  const offset = typeof rawOffset === 'string' && /^\d+$/.test(rawOffset) ? Number(rawOffset) : rawOffset
  if (reply.status !== 'uploading' || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= file.size) {
    throw new Error('Invalid upload status or offset')
  }
  validateMultipartOffset(reply, { offset, session })
  return offset
}

async function queryStatus(state: UploadState, input: ChunkTransfer): Promise<ServerPosition> {
  const { job, session, signal, assertUpload, retrying } = input
  const reply = await retryRequest(() => {
    assertUpload()
    return uploadApiFetch<UploadReply>(sessionPath('status', session.sessionId), { signal })
  }, { signal, retries: MAX_RETRIES, onRetry: retrying })
  checkOwner(job.item.owner)
  if (reply.status === 'completed') return { completed: true }
  if (reply.status === 'failed') throw Object.assign(new Error('Upload session expired'), { status: HTTP_GONE })
  assertUpload()
  const offset = readOffset(reply, input)
  state.setBytes(job, { value: offset })
  return { completed: false, offset }
}

async function partDigest(blob: Blob) {
  const HEX_RADIX = 16
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return Array.from(new Uint8Array(digest), byte => byte.toString(HEX_RADIX).padStart(2, '0')).join('')
}

function invalidTicket(): never {
  throw Object.assign(new Error('Storage must support signed HTTPS S3 uploads with checksums.'), { code: 'DIRECT_UPLOAD_UNSUPPORTED' })
}

function signedUrl(value: unknown) {
  if (typeof value !== 'string' || !URL.canParse(value)) invalidTicket()
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) invalidTicket()
  if ((url.searchParams.get('X-Amz-Signature') ?? '') === '') invalidTicket()
  return url
}

function checkStorageOrigin(url: URL) {
  const origin = typeof location === 'undefined' ? undefined : location.origin
  const apiOrigin = URL.canParse(API_URL) ? new URL(API_URL).origin : origin
  if (url.origin === apiOrigin || url.origin === origin) invalidTicket()
}

function checksumHeader(values: unknown, sha256: string) {
  if (values === null || typeof values !== 'object' || Array.isArray(values)) invalidTicket()
  const entries = Object.entries(values)
  const header = 'x-amz-checksum-sha256'
  if (entries.length !== 1 || entries[0][0].toLowerCase() !== header) invalidTicket()
  const checksum = btoa(sha256.replace(/../g, pair => String.fromCharCode(Number.parseInt(pair, 16))))
  if (entries[0][1] !== checksum) invalidTicket()
  return new Headers({ [header]: checksum })
}

function directTarget(part: { url?: unknown; headers?: unknown } | null, sha256: string) {
  if (part === null) invalidTicket()
  const url = signedUrl(part.url)
  checkStorageOrigin(url)
  const signed = url.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
  if (!signed.includes('x-amz-checksum-sha256') || !signed.includes('content-length')) invalidTicket()
  return { url, headers: checksumHeader(part.headers, sha256) }
}

async function sendChunk(state: UploadState, { input, chunk }: { input: ChunkTransfer; chunk: Chunk }) {
  const { job, session, file, signal, assertUpload } = input
  const { start, end } = chunk
  const blob = file.slice(start, end)
  const sha256 = await partDigest(blob)
  const body = JSON.stringify({ offset: start, bytes: end - start, sha256 })
  assertUpload()
  const part = await uploadApiFetch<{ url?: unknown; headers?: unknown } | null>(sessionPath('part', session.sessionId), { method: 'POST', signal, body })
  assertUpload()
  const { url, headers } = directTarget(part, sha256)
  let response: Response
  try {
    // WHY: fetch doesn't expose upload progress. Allow slow, healthy large parts more time without dropping no-redirect/CORS isolation.
    const timeoutMs = Math.min(MAX_PUT_TIMEOUT_MS, PUT_GRACE_MS + Math.ceil(blob.size * MILLISECONDS_PER_SECOND / MIN_PUT_BYTES_PER_SECOND))
    response = await withUploadDeadline({ signal, timeoutMs }, putSignal => fetch(url.href, {
      method: 'PUT', body: blob, headers, signal: putSignal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    }))
  } catch (error) {
    checkSignal(signal)
    throw Object.assign(new Error('Direct upload could not reach storage; check network and storage CORS configuration', { cause: error }), { name: 'NetworkError', code: 'DIRECT_UPLOAD_NETWORK' })
  }
  if (!response.ok) throw Object.assign(new Error(`Direct storage upload failed (HTTP ${response.status})`), { status: response.status, code: 'DIRECT_UPLOAD_PROVIDER' })
  assertUpload()
  if (state.isCurrent(job.batch)) {
    state.setBytes(job, { value: end, measureSpeed: true, finalizing: end === file.size })
  }
  return await uploadApiFetch<UploadReply>(sessionPath('ack', session.sessionId), { method: 'POST', signal, body })
}

function acceptChunk({ input, chunk, reply }: { input: ChunkTransfer; chunk: Chunk; reply: UploadReply }): ServerPosition {
  const { job, assertUpload } = input
  checkOwner(job.item.owner)
  // WHY: A successful final response wins even if cancellation was requested meanwhile.
  if (reply.status === 'completed') return { completed: true }
  assertUpload()
  const offset = readOffset(reply, input)
  if (offset !== chunk.end) {
    throw new Error('Upload offset did not match the chunk')
  }
  return { completed: false, offset }
}

function expiredTicket(error: unknown) {
  return error !== null && typeof error === 'object' &&
    (error as { code?: unknown }).code === 'DIRECT_UPLOAD_PROVIDER' &&
    (error as { status?: unknown }).status === EXPIRED_TICKET_STATUS
}

async function recoverChunk(state: UploadState, { input, start, failures, error }: {
  input: ChunkTransfer; start: number; failures: number; error: unknown
}) {
  input.assertUpload()
  if (isCancelPending(error) || uploadIdentityConflict(error) || uploadFailureCode(error) === 'DIRECT_UPLOAD_UNSUPPORTED') throw error
  state.setBytes(input.job, { value: start })
  input.retrying()
  // WHY: A lost response is ambiguous; always consult the server before a replay.
  const position = await queryStatus(state, input)
  if (position.completed) return position
  if (position.offset > start) return position
  if (position.offset < start) throw new Error('Resumable upload offset went backwards')
  if ((!isTransient(error) && !expiredTicket(error)) || failures >= MAX_RETRIES) throw error
  await waitForRetry(failures, { signal: input.signal, error })
  return position
}

function nextChunk({ start, chunkSize, fileSize }: { start: number; chunkSize: number; fileSize: number }): Chunk {
  return { start, end: Math.min(start + chunkSize, fileSize) }
}

async function transferChunks(state: UploadState, input: ChunkTransfer) {
  const { job, file, session, resumed, assertUpload } = input
  assertUpload()
  let position: ServerPosition = resumed ? await queryStatus(state, input) : { completed: false, offset: 0 }
  const chunkSize = session.partSize
  if (!hasPartSize(chunkSize)) throw Object.assign(new Error('Direct S3 uploads are not supported by this upload session'), { code: 'DIRECT_UPLOAD_UNSUPPORTED' })
  let failures = 0
  while (!position.completed) {
    assertUpload()
    const chunk = nextChunk({ start: position.offset, chunkSize, fileSize: file.size })
    state.updateFile(job, { status: 'uploading' })
    let reply: UploadReply
    try {
      reply = await sendChunk(state, { input, chunk })
    } catch (error) {
      position = await recoverChunk(state, { input, start: chunk.start, failures, error })
      failures = !position.completed && position.offset === chunk.start ? failures + 1 : 0
      continue
    }
    position = acceptChunk({ input, chunk, reply })
    failures = 0
  }
  return true
}
