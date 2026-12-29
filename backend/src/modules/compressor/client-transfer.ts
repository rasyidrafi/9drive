import { workerCapacityCode } from '../workers/capacity.js'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  CompressionWorkerError,
  declarationFor,
  discard,
  failure,
  retryableUploadFailure,
  type CompressionJob,
  type CompressionOutputDeclaration,
  type CompressionOutputMime,
  type CompressionOutputSession,
  type OpenOutputOptions,
  type PutOutputOptions,
  type UploadOutputOptions,
} from './client-protocol.js'

const HTTP_OK = 200
const PRIVATE_FILE_MODE = 0o600
const ZERO_BYTES = 0n
const MAX_RETRY_DELAY_MS = 2_000

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

function isIdentityLength(response: Response, expected: bigint): boolean {
  const encoding = response.headers.get('content-encoding')
  const declared = response.headers.get('content-length')
  if (encoding !== null && encoding.toLowerCase() !== 'identity') return false
  if (declared === null) return true
  return /^[0-9]+$/.test(declared) && BigInt(declared) === expected
}

export async function verifyOutputBody(response: Response, { expected, digest }: { expected: bigint; digest: string }): Promise<boolean> {
  if (response.status !== HTTP_OK || !response.body || !isIdentityLength(response, expected)) {
    await discard(response)
    return false
  }
  const reader = response.body.getReader()
  const hash = createHash('sha256')
  let received = ZERO_BYTES
  try {
    for (;;) {
      const item = await reader.read()
      if (item.done) break
      const value: unknown = item.value
      if (!(value instanceof Uint8Array)) return false
      received += BigInt(value.byteLength)
      if (received > expected) return false
      hash.update(value)
    }
    return received === expected && hash.digest('hex') === digest
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

type InputWriteState = { handle: FileHandle; expected: bigint; received: bigint; position: number }

async function writeInputChunk(state: InputWriteState, buffer: Buffer): Promise<void> {
  state.received += BigInt(buffer.length)
  if (state.received > state.expected) throw new CompressionWorkerError('INPUT_UNAVAILABLE')
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await state.handle.write(buffer, offset, buffer.length - offset, state.position)
    if (bytesWritten <= 0) throw new CompressionWorkerError('INPUT_UNAVAILABLE')
    offset += bytesWritten
    state.position += bytesWritten
    if (!Number.isSafeInteger(state.position)) throw new CompressionWorkerError('INPUT_UNAVAILABLE')
  }
}

async function streamInputBody(body: ReadableStream<Uint8Array>, { handle, expected, destination, onBytes }: {
  handle: FileHandle
  expected: bigint
  destination: string
  onBytes?: (bytes: number) => void
}): Promise<void> {
  const reader = body.getReader()
  const state: InputWriteState = { handle, expected, received: ZERO_BYTES, position: 0 }
  let complete = false
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.byteLength === 0) continue
      await writeInputChunk(state, Buffer.from(value))
      onBytes?.(state.position)
    }
    if (state.received !== expected) throw new CompressionWorkerError('INPUT_UNAVAILABLE')
    complete = true
  } catch (error) {
    if (error instanceof CompressionWorkerError) throw error
    const capacity = workerCapacityCode(error)
    if (capacity) throw new CompressionWorkerError(capacity)
    throw new CompressionWorkerError('INPUT_UNAVAILABLE')
  } finally {
    await reader.cancel().catch(() => undefined)
    await handle.close().catch(() => undefined)
    if (!complete) await unlink(destination).catch(() => undefined)
  }
}

export async function receiveInput(response: Response, { expected, destination, onBytes }: {
  expected: bigint
  destination: string
  onBytes?: (bytes: number) => void
}): Promise<void> {
  if (response.status !== HTTP_OK) {
    await discard(response)
    throw failure(response.status, { leased: true, code: 'INPUT_UNAVAILABLE' })
  }
  const body = response.body
  if (body === null || !isIdentityLength(response, expected)) {
    await discard(response)
    throw new CompressionWorkerError('INPUT_UNAVAILABLE')
  }
  let handle: FileHandle
  try {
    handle = await open(destination, 'wx', PRIVATE_FILE_MODE)
  } catch (error) {
    await discard(response)
    const capacity = workerCapacityCode(error)
    if (capacity) throw new CompressionWorkerError(capacity)
    throw new CompressionWorkerError('INPUT_UNAVAILABLE')
  }
  await streamInputBody(body, { handle, expected, destination, onBytes })
}

type UploadSessionClient = {
  openOutput(options: OpenOutputOptions): Promise<CompressionOutputSession>
  putOutput(options: PutOutputOptions): Promise<number>
}

type UploadContext = {
  onBytes?: (bytes: number) => void
  client: UploadSessionClient
  job: CompressionJob
  declaration: CompressionOutputDeclaration
  signal: AbortSignal
  maxStalledUploadAttempts: number
  retryDelayMs: number
  mimeType: CompressionOutputMime
  total: number
}
type UploadProgress = { current: number; chunkSize: number; stalled: number }

async function pauseUpload({ attempt, retryDelayMs, signal }: {
  attempt: number
  retryDelayMs: number
  signal: AbortSignal
}): Promise<void> {
  if (isAborted(signal)) throw new CompressionWorkerError('LEASE_LOST')
  const delay = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2 ** Math.max(0, attempt - 1))
  if (delay <= 0) return
  try {
    await sleep(delay, undefined, { signal })
  } catch {
    throw new CompressionWorkerError('LEASE_LOST')
  }
  if (isAborted(signal)) throw new CompressionWorkerError('LEASE_LOST')
}

function rethrowIfLeaseLost(error: CompressionWorkerError, signal: AbortSignal): void {
  if (error.code === 'LEASE_LOST') throw error
  if (isAborted(signal)) throw new CompressionWorkerError('LEASE_LOST')
}

async function openSessionWithRetry(context: UploadContext, progress: UploadProgress): Promise<CompressionOutputSession> {
  for (;;) {
    if (isAborted(context.signal)) throw new CompressionWorkerError('LEASE_LOST')
    try {
      return await context.client.openOutput({ job: context.job, declaration: context.declaration, signal: context.signal })
    } catch (error) {
      if (!(error instanceof CompressionWorkerError)) throw error
      rethrowIfLeaseLost(error, context.signal)
      if (!retryableUploadFailure(error)) throw error
      progress.stalled++
      if (progress.stalled >= context.maxStalledUploadAttempts) throw error
      await pauseUpload({ attempt: progress.stalled, retryDelayMs: context.retryDelayMs, signal: context.signal })
    }
  }
}

async function recoverPutFailure(error: unknown, { context, progress }: {
  context: UploadContext
  progress: UploadProgress
}): Promise<void> {
  if (!(error instanceof CompressionWorkerError)) throw error
  rethrowIfLeaseLost(error, context.signal)
  if (!retryableUploadFailure(error)) throw error
  progress.stalled++
  if (progress.stalled >= context.maxStalledUploadAttempts) throw error
  await pauseUpload({ attempt: progress.stalled, retryDelayMs: context.retryDelayMs, signal: context.signal })
  const reconciled = await openSessionWithRetry(context, progress)
  if (reconciled.offset < progress.current) throw new CompressionWorkerError('INVALID_OUTPUT')
  if (reconciled.offset > progress.current) progress.stalled = 0
  progress.current = reconciled.offset
  progress.chunkSize = reconciled.chunkSize
}

async function readOutputChunk(handle: FileHandle, { offset, length }: { offset: number; length: number }): Promise<Buffer> {
  const chunk = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(chunk, filled, length - filled, offset + filled)
    if (bytesRead <= 0) throw new CompressionWorkerError('INVALID_OUTPUT')
    filled += bytesRead
  }
  return chunk
}

async function handleUploadProgress({ next, length, context, progress }: {
  next: number
  length: number
  context: UploadContext
  progress: UploadProgress
}): Promise<void> {
  const current = progress.current
  if (next < current || next > current + length) throw new CompressionWorkerError('INVALID_OUTPUT')
  if (next > current) {
    progress.current = next
    progress.stalled = 0
    return
  }
  progress.stalled++
  if (progress.stalled >= context.maxStalledUploadAttempts) {
    throw new CompressionWorkerError('OUTPUT_FAILED')
  }
  await pauseUpload({ attempt: progress.stalled, retryDelayMs: context.retryDelayMs, signal: context.signal })
}

async function uploadChunks({ handle, context, totalBig }: {
  handle: FileHandle
  context: UploadContext
  totalBig: bigint
}): Promise<void> {
  const progress: UploadProgress = { current: 0, chunkSize: 0, stalled: 0 }
  const session = await openSessionWithRetry(context, progress)
  progress.stalled = 0
  progress.current = session.offset
  progress.chunkSize = session.chunkSize
  while (progress.current < context.total) {
    context.onBytes?.(progress.current)
    if (isAborted(context.signal)) throw new CompressionWorkerError('LEASE_LOST')
    const length = Math.min(progress.chunkSize, context.total - progress.current)
    const chunk = await readOutputChunk(handle, { offset: progress.current, length })
    let next: number
    try {
      const { job, total, mimeType, signal } = context
      next = await context.client.putOutput({ job, chunk, start: progress.current, total, mimeType, signal })
    } catch (error) {
      await recoverPutFailure(error, { context, progress })
      continue
    }
    await handleUploadProgress({ next, length, context, progress })
  }
  const after = await handle.stat({ bigint: true })
  if (!after.isFile() || after.size !== totalBig) throw new CompressionWorkerError('INVALID_OUTPUT')
}

async function openOutputSource(filePath: string, totalBig: bigint): Promise<FileHandle> {
  let handle: FileHandle | undefined
  try {
    handle = await open(filePath, 'r')
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.size !== totalBig || info.size <= ZERO_BYTES) {
      throw new CompressionWorkerError('INVALID_OUTPUT')
    }
    return handle
  } catch (error) {
    await handle?.close().catch(() => undefined)
    if (workerCapacityCode(error)) throw error
    if (error instanceof CompressionWorkerError) throw error
    throw new CompressionWorkerError('INVALID_OUTPUT')
  }
}

export type UploadOutputFileOptions = UploadOutputOptions & {
  client: UploadSessionClient
  maxStalledUploadAttempts: number
  retryDelayMs: number
}

export async function uploadOutputFile({
  client, job, filePath, declaration, signal, onBytes, maxStalledUploadAttempts, retryDelayMs,
}: UploadOutputFileOptions): Promise<void> {
  const { total: totalBig, mimeType } = declarationFor(job, declaration)
  const total = Number(totalBig)
  const handle = await openOutputSource(filePath, totalBig)
  const context: UploadContext = {
    client, job, declaration, signal, onBytes, maxStalledUploadAttempts, retryDelayMs, mimeType, total,
  }
  try {
    await uploadChunks({ handle, context, totalBig })
  } finally {
    await handle.close().catch(() => undefined)
  }
}
