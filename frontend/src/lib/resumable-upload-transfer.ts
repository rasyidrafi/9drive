import { API_URL } from '@/lib/api'
import { recordCheckpoint, restoreSession } from '@/lib/resumable-upload-checkpoints'
import {
  bindInitRequestId,
  initRequestFingerprint,
  savedInitRequestId,
} from '@/lib/resumable-upload-init-requests'
import type { UploadAttempt, UploadJob, UploadState } from '@/lib/resumable-upload-state'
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
type ChunkTarget = { url: URL; headers: Headers }
type ChunkRun = {
  chunk: Chunk
  blob: Blob
  sha256?: string
  body?: string
  target?: ChunkTarget
  phase: 'prepare' | 'put' | 'ack'
  recovered: boolean
}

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
  const fingerprint = item.initFingerprint
  if (isNonEmptyUploadString(fingerprint)) {
    const bound = bindInitRequestId({
      owner: item.owner, fingerprint, requestId: item.requestId,
      fresh: item.initRequestFresh === true, retiredRequestId: item.initRetiredRequestId, signal,
    })
    const requestId = typeof bound === 'string' ? bound : await bound
    if (requestId !== item.requestId) {
      item.requestId = requestId
      item.initRequestFresh = false
      item.initRetiredRequestId = undefined
    }
  }
  assertUpload()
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

function rememberInitFingerprint({ item, file, mimeType }: { item: UploadAttempt; file: File; mimeType: string }) {
  const { owner } = item
  if (isNonEmptyUploadString(owner)) {
    item.initFingerprint = initRequestFingerprint({
      owner, file, mimeType, identity: item.identity, folderId: item.folderId, targetAccountId: item.targetAccountId,
    })
  }
}

function adoptStoredInitRequest({ item, existingSession }: { item: UploadAttempt; existingSession: ResumableSession | undefined }) {
  if (existingSession !== undefined || item.initRequestFresh === true) return
  const { initFingerprint: fingerprint, owner } = item
  if (!isNonEmptyUploadString(fingerprint)) return
  if (!isNonEmptyUploadString(owner)) return
  const saved = savedInitRequestId({ owner, fingerprint })
  if (isNonEmptyUploadString(saved)) item.requestId = saved
}

export async function transfer(state: UploadState, job: UploadJob) {
  const { item } = job
  const { file, controller, owner } = item
  if (file === undefined || controller === undefined) throw new Error('Upload attempt is missing its file or controller')
  const { signal } = controller
  const mimeType = uploadMimeType(file)
  const assertUpload = () => { checkOwner(owner); checkSignal(signal) }
  const retrying = () => state.updateFile(job, { status: 'retrying', bytesPerSecond: undefined })
  assertUpload()
  if (!file.size) throw new Error('Invalid upload size')
  rememberInitFingerprint({ item, file, mimeType })
  const input = { job, file, mimeType, signal, assertUpload, retrying }
  if (!item.initUncertain) restoreSession(state, { item, file, mimeType })
  const existingSession = item.session
  adoptStoredInitRequest({ item, existingSession })
  const initialized = existingSession !== undefined ? { session: existingSession, resumed: true } : await initSession(input)
  return await transferLocked(state, { ...input, ...initialized, saveCheckpoint: existingSession === undefined })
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

async function fetchStatus(state: UploadState, input: ChunkTransfer): Promise<ServerPosition> {
  const { job, session, signal, assertUpload } = input
  assertUpload()
  const reply = await uploadApiFetch<UploadReply>(sessionPath('status', session.sessionId), { signal })
  checkOwner(job.item.owner)
  if (reply.status === 'completed') return { completed: true }
  if (reply.status === 'failed') throw Object.assign(new Error('Upload session expired'), { status: HTTP_GONE })
  assertUpload()
  const offset = readOffset(reply, input)
  state.setBytes(job, { value: offset })
  return { completed: false, offset }
}

async function queryStatus(state: UploadState, input: ChunkTransfer): Promise<ServerPosition> {
  return await retryRequest(async () => {
    input.assertUpload()
    return await fetchStatus(state, input)
  }, { signal: input.signal, retries: MAX_RETRIES, onRetry: input.retrying })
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

function createChunkRun(file: File, chunk: Chunk): ChunkRun {
  return {
    chunk,
    blob: file.slice(chunk.start, chunk.end),
    phase: 'prepare',
    recovered: false,
  }
}

async function preparePartBody(run: ChunkRun): Promise<{ sha256: string; body: string }> {
  const { sha256, body } = run
  if (isNonEmptyUploadString(sha256) && isNonEmptyUploadString(body)) return { sha256, body }
  const { start, end } = run.chunk
  const digest = await partDigest(run.blob)
  const prepared = JSON.stringify({ offset: start, bytes: end - start, sha256: digest })
  run.sha256 = digest
  run.body = prepared
  return { sha256: digest, body: prepared }
}

async function prepareChunk(run: ChunkRun, input: ChunkTransfer) {
  const { sha256, body } = await preparePartBody(run)
  input.assertUpload()
  const part = await uploadApiFetch<{ url?: unknown; headers?: unknown } | null>(
    sessionPath('part', input.session.sessionId),
    { method: 'POST', signal: input.signal, body },
  )
  input.assertUpload()
  const { url, headers } = directTarget(part, sha256)
  run.target = { url, headers }
  run.phase = 'put'
}

async function putChunk({ state, input, run }: { state: UploadState; input: ChunkTransfer; run: ChunkRun }) {
  const { job, file, signal, assertUpload } = input
  const target = run.target
  if (!target) throw new Error('Missing direct upload target')
  assertUpload()
  let response: Response
  try {
    // WHY: fetch doesn't expose upload progress. Allow slow, healthy large parts more time without dropping no-redirect/CORS isolation.
    const timeoutMs = Math.min(MAX_PUT_TIMEOUT_MS, PUT_GRACE_MS + Math.ceil(run.blob.size * MILLISECONDS_PER_SECOND / MIN_PUT_BYTES_PER_SECOND))
    response = await withUploadDeadline({ signal, timeoutMs }, putSignal => fetch(target.url.href, {
      method: 'PUT', body: run.blob, headers: target.headers, signal: putSignal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    }))
  } catch (error) {
    checkSignal(signal)
    throw Object.assign(new Error('Direct upload could not reach storage; check network and storage CORS configuration', { cause: error }), { name: 'NetworkError', code: 'DIRECT_UPLOAD_NETWORK' })
  }
  if (!response.ok) throw Object.assign(new Error(`Direct storage upload failed (HTTP ${response.status})`), { status: response.status, code: 'DIRECT_UPLOAD_PROVIDER' })
  assertUpload()
  if (state.isCurrent(job.batch)) {
    state.setBytes(job, { value: run.chunk.end, measureSpeed: true, finalizing: run.chunk.end === file.size })
  }
  run.phase = 'ack'
}

async function acknowledgeChunk(run: ChunkRun, input: ChunkTransfer) {
  input.assertUpload()
  const { body } = run
  if (run.phase !== 'ack' || !isNonEmptyUploadString(body)) throw new Error('Missing prepared acknowledgement')
  return await uploadApiFetch<UploadReply>(sessionPath('ack', input.session.sessionId), { method: 'POST', signal: input.signal, body })
}

async function advanceChunk({ state, input, run }: { state: UploadState; input: ChunkTransfer; run: ChunkRun }) {
  if (run.phase === 'prepare') await prepareChunk(run, input)
  if (run.phase === 'put') await putChunk({ state, input, run })
  if (run.phase === 'ack') return await acknowledgeChunk(run, input)
  throw new Error('Invalid upload phase')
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

function isProviderPartRejection(error: unknown) {
  return error !== null && typeof error === 'object' &&
    (error as { code?: unknown }).code === 'UPLOAD_PART_MISMATCH'
}

function canRetryStatusError(error: unknown, used: number) {
  return !isProviderPartRejection(error) && isTransient(error) && used < MAX_RETRIES
}

async function reconcileStatusWithinBudget(state: UploadState, { input, failures }: { input: ChunkTransfer; failures: number }) {
  let used = failures
  for (;;) {
    input.assertUpload()
    try {
      return { position: await fetchStatus(state, input), failures: used }
    } catch (error) {
      input.assertUpload()
      if (!canRetryStatusError(error, used)) throw error
      input.retrying()
      await waitForRetry(used, { signal: input.signal, error })
      used++
    }
  }
}

function isNonTransportRejection(error: unknown) {
  return isCancelPending(error) || uploadIdentityConflict(error) !== undefined || uploadFailureCode(error) === 'DIRECT_UPLOAD_UNSUPPORTED'
}

function canRetryChunkError(error: unknown, failures: number) {
  const retryable = isTransient(error) || expiredTicket(error)
  return retryable && failures < MAX_RETRIES
}

function prepareRetryPhase(run: ChunkRun) {
  if (run.phase === 'put') {
    run.phase = 'prepare'
    run.target = undefined
    return
  }
  if (run.phase === 'ack') run.recovered = true
}

async function recoverChunk(state: UploadState, { input, run, failures, error }: {
  input: ChunkTransfer; run: ChunkRun; failures: number; error: unknown
}): Promise<{ position: ServerPosition; failures: number }> {
  input.assertUpload()
  if (isNonTransportRejection(error)) throw error
  const start = run.chunk.start
  state.setBytes(input.job, { value: start })
  input.retrying()
  // WHY: A lost response is ambiguous; always consult the server before a replay, sharing one retry budget across status and phase retries.
  const reconciled = await reconcileStatusWithinBudget(state, { input, failures })
  const { position } = reconciled
  let nextFailures = reconciled.failures
  if (position.completed) return { position, failures: nextFailures }
  if (position.offset > start) return { position, failures: 0 }
  if (position.offset < start) throw new Error('Resumable upload offset went backwards')
  // WHY: Explicit provider-part rejection, including a missing part, is not transport; fail with resumable status instead of rewriting.
  if (isProviderPartRejection(error)) throw error
  if (!canRetryChunkError(error, nextFailures)) throw error
  await waitForRetry(nextFailures, { signal: input.signal, error })
  nextFailures++
  prepareRetryPhase(run)
  return { position, failures: nextFailures }
}

function nextChunk({ start, chunkSize, fileSize }: { start: number; chunkSize: number; fileSize: number }): Chunk {
  return { start, end: Math.min(start + chunkSize, fileSize) }
}

function chunkSizeOf(session: ResumableSession) {
  const { partSize } = session
  if (!hasPartSize(partSize)) {
    throw Object.assign(new Error('Direct S3 uploads are not supported by this upload session'), { code: 'DIRECT_UPLOAD_UNSUPPORTED' })
  }
  return partSize
}

async function initialPosition(state: UploadState, input: ChunkTransfer): Promise<ServerPosition> {
  if (!input.resumed) return { completed: false, offset: 0 }
  return await queryStatus(state, input)
}

function ensureChunkRun({ file, run, offset, chunkSize }: { file: File; run: ChunkRun | undefined; offset: number; chunkSize: number }) {
  if (run !== undefined && run.chunk.start === offset) return run
  return createChunkRun(file, nextChunk({ start: offset, chunkSize, fileSize: file.size }))
}

async function sendChunkWithRecovery(
  state: UploadState,
  { input, run, failures }: { input: ChunkTransfer; run: ChunkRun; failures: number },
): Promise<{ position: ServerPosition; failures: number }> {
  let reply: UploadReply
  try {
    reply = await advanceChunk({ state, input, run })
  } catch (error) {
    return await recoverChunk(state, { input, run, failures, error })
  }
  return { position: acceptChunk({ input, chunk: run.chunk, reply }), failures: 0 }
}

async function transferChunks(state: UploadState, input: ChunkTransfer) {
  const { file, assertUpload } = input
  assertUpload()
  let position = await initialPosition(state, input)
  const chunkSize = chunkSizeOf(input.session)
  let failures = 0
  let run: ChunkRun | undefined
  while (!position.completed) {
    assertUpload()
    run = ensureChunkRun({ file, run, offset: position.offset, chunkSize })
    state.updateFile(input.job, { status: 'uploading' })
    const outcome = await sendChunkWithRecovery(state, { input, run, failures })
    position = outcome.position
    failures = outcome.failures
    if (run.recovered && !position.completed && state.isCurrent(input.job.batch)) {
      state.setBytes(input.job, { value: run.chunk.end })
    }
    if (position.completed) break
    if (position.offset !== run.chunk.start) run = undefined
  }
  return true
}
