import { apiFetch } from '@/lib/api'
import { canRestoreSession, restoreSession, startCheckpoint } from '@/lib/resumable-upload-checkpoints'
import type { UploadJob, UploadState } from '@/lib/resumable-upload-state'
import {
  checkOwner, checkSignal, hasPartSize, HTTP_GONE, isCancelPending, isTransient, MAX_RETRIES,
  type ResumableSession, retryRequest, sessionLock, sessionPath, type UploadReply, waitForRetry, withLock,
} from '@/lib/resumable-upload-transport'
import { BYTES_PER_MIB, isNonEmptyUploadString } from '@/lib/upload-checkpoints'

// WHY: Google Drive requires non-final chunks to be multiples of 256 KiB.
const GOOGLE_CHUNK_MIB = 5
const GOOGLE_CHUNK_SIZE = GOOGLE_CHUNK_MIB * BYTES_PER_MIB

type InitReply = { sessionId?: unknown; provider?: unknown; partSize?: unknown }
type TransferInput = {
  job: UploadJob; file: File; mimeType: string; signal: AbortSignal; assertUpload: () => void; retrying: () => void
}
type ChunkTransfer = TransferInput & { session: ResumableSession; resumed: boolean }
type Chunk = { start: number; end: number; multipart: boolean }
type ServerPosition = { completed: true } | { completed: false; offset: number }

function uploadMimeType(file: File) {
  const imageExtension = /\.(heic|heif|avif)$/i.exec(file.name)?.[1].toLowerCase()
  if (isNonEmptyUploadString(file.type)) return file.type
  return imageExtension === undefined ? 'application/octet-stream' : `image/${imageExtension}`
}

function validSession(session: InitReply | null | undefined, fileSize: number): session is ResumableSession {
  if (session == null || !isNonEmptyUploadString(session.sessionId)) return false
  if (session.provider === 'google_drive') return true
  if (session.provider !== 's3') return false
  const { partSize } = session
  return partSize === undefined || (typeof partSize === 'number' && hasPartSize(partSize) && partSize < fileSize)
}

function optionalId(value: string | null) {
  return isNonEmptyUploadString(value) ? value : undefined
}

async function initSession({ job: { item }, file, mimeType, signal, assertUpload, retrying }: TransferInput) {
  // WHY: Drain init even on cancellation so the newly created session can be deleted.
  const session = await retryRequest(() => {
    assertUpload()
    return apiFetch<InitReply | null | undefined>('/uploads/resumable/init', {
      method: 'POST', body: JSON.stringify({
        fileName: file.name, mimeType, sizeBytes: String(file.size),
        folderId: optionalId(item.folderId), targetAccountId: optionalId(item.targetAccountId),
      }),
    })
  }, { signal, retries: MAX_RETRIES, onRetry: retrying })
  if (!validSession(session, file.size)) throw new Error('Invalid upload session')
  item.session = session
  assertUpload()
  return session
}

function checkpointNewSession(state: UploadState, input: ChunkTransfer) {
  const { resumed, session } = input
  // WHY: Hash in parallel with the first PUT, but publish only a complete file fingerprint.
  if (!resumed && session.provider === 's3' && hasPartSize(session.partSize)) startCheckpoint(state, input)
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
  if (canRestoreSession(owner, { session: item.session, file })) await restoreSession(state, { ...input, owner })
  const existingSession = item.session
  const session = existingSession ?? await initSession(input)
  const chunkTransfer = { ...input, session, resumed: existingSession !== undefined }
  checkpointNewSession(state, chunkTransfer)
  return await transferLocked(state, chunkTransfer)
}

async function transferLocked(state: UploadState, input: ChunkTransfer) {
  const { job, session, signal } = input
  const name = sessionLock({ owner: job.item.owner, sessionId: session.sessionId })
  return await withLock({ name, signal }, () => transferChunks(state, input)) === true
}

function validateMultipartOffset(reply: UploadReply, { offset, session }: { offset: number; session: ResumableSession }) {
  const { partSize } = session
  if (session.provider !== 's3' || !hasPartSize(partSize)) return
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
    return apiFetch<UploadReply>(sessionPath('status', session.sessionId), { signal })
  }, { signal, retries: MAX_RETRIES, onRetry: retrying })
  checkOwner(job.item.owner)
  if (reply.status === 'completed') return { completed: true }
  if (reply.status === 'failed') throw Object.assign(new Error('Upload session expired'), { status: HTTP_GONE })
  assertUpload()
  const offset = readOffset(reply, input)
  state.setBytes(job, { value: offset })
  return { completed: false, offset }
}

function sendChunk(state: UploadState, { input, chunk }: { input: ChunkTransfer; chunk: Chunk }) {
  const { job, session, file, signal } = input
  const { start, end, multipart } = chunk
  return apiFetch<UploadReply>(sessionPath('chunk', session.sessionId), {
    method: 'PUT', signal,
    headers: { 'Content-Range': `bytes ${start}-${end - 1}/${file.size}`, 'Content-Type': 'application/octet-stream' },
    body: multipart ? file.slice(start, end) : file,
    onUploadProgress: loaded => {
      if (!state.isCurrent(job.batch) || signal.aborted || !Number.isFinite(loaded)) return
      const transferred = Math.max(0, Math.min(end - start, loaded))
      state.setBytes(job, { value: start + transferred, measureSpeed: true })
      if (end === file.size && transferred === end - start) state.updateFile(job, { status: 'finalizing' })
    },
  })
}

function acceptChunk(state: UploadState, { input, chunk, reply }: { input: ChunkTransfer; chunk: Chunk; reply: UploadReply }): ServerPosition {
  const { job, assertUpload, session } = input
  checkOwner(job.item.owner)
  // WHY: A successful final response wins even if cancellation was requested meanwhile.
  if (reply.status === 'completed') return { completed: true }
  assertUpload()
  if (!chunk.multipart) throw new Error('S3 upload did not complete')
  const offset = readOffset(reply, input)
  if (session.provider === 's3' ? offset !== chunk.end : offset <= chunk.start || offset > chunk.end) {
    throw new Error('Upload offset did not match the chunk')
  }
  state.setBytes(job, { value: offset })
  return { completed: false, offset }
}

async function recoverChunk(state: UploadState, { input, start, failures, error }: {
  input: ChunkTransfer; start: number; failures: number; error: unknown
}) {
  input.assertUpload()
  if (isCancelPending(error)) throw error
  state.setBytes(input.job, { value: start })
  input.retrying()
  // WHY: A lost response is ambiguous; always consult the server before a replay.
  const position = await queryStatus(state, input)
  if (position.completed) return position
  if (!isTransient(error) || failures >= MAX_RETRIES) throw error
  await waitForRetry(failures, { signal: input.signal, error })
  return position
}

function validateInitialPosition(position: ServerPosition, chunkSize: number | undefined) {
  if (!position.completed && chunkSize === undefined && position.offset !== 0) throw new Error('Invalid upload offset')
}

function nextChunk({ start, chunkSize, fileSize }: { start: number; chunkSize: number | undefined; fileSize: number }): Chunk {
  const end = chunkSize === undefined ? fileSize : Math.min(start + chunkSize, fileSize)
  return { start, end, multipart: chunkSize !== undefined }
}

async function transferChunks(state: UploadState, input: ChunkTransfer) {
  const { job, file, session, resumed, assertUpload } = input
  assertUpload()
  let position: ServerPosition = resumed ? await queryStatus(state, input) : { completed: false, offset: 0 }
  const chunkSize = session.provider === 'google_drive' ? GOOGLE_CHUNK_SIZE : session.partSize
  validateInitialPosition(position, chunkSize)
  let failures = 0
  while (!position.completed) {
    assertUpload()
    const chunk = nextChunk({ start: position.offset, chunkSize, fileSize: file.size })
    state.updateFile(job, { status: 'uploading', bytesPerSecond: undefined })
    let reply: UploadReply
    try {
      reply = await sendChunk(state, { input, chunk })
    } catch (error) {
      position = await recoverChunk(state, { input, start: chunk.start, failures, error })
      failures++
      continue
    }
    position = acceptChunk(state, { input, chunk, reply })
    failures = 0
  }
  return true
}
