import { constants } from 'node:fs'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { discard } from './http.js'
import {
  PROCESSING_ERROR_CODES,
  ProcessingWorkerError,
  failure,
} from './protocol.js'

const ERROR_INPUT_UNAVAILABLE = PROCESSING_ERROR_CODES.inputUnavailable
const ERROR_INVALID_OUTPUT = PROCESSING_ERROR_CODES.invalidOutput

const PRIVATE_FILE_MODE = 0o600
const ZERO_BYTES = 0n
const MAX_OUTPUT_BYTES = BigInt('999999999999999999')
const HTTP_OK = 200

function isIdentityLength(response: Response, expected: bigint): boolean {
  const encoding = response.headers.get('content-encoding')
  const declared = response.headers.get('content-length')
  if (encoding !== null && encoding.toLowerCase() !== 'identity') return false
  if (declared === null) return true
  return /^[0-9]+$/.test(declared) && BigInt(declared) === expected
}

type InputWriteState = {
  handle: FileHandle
  expected: bigint
  received: bigint
  position: number
}

async function writeInputChunk(state: InputWriteState, buffer: Buffer): Promise<void> {
  state.received += BigInt(buffer.length)
  if (state.received > state.expected) throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE)
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await state.handle.write(
      buffer,
      offset,
      buffer.length - offset,
      state.position,
    )
    if (bytesWritten <= 0) throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE)
    offset += bytesWritten
    state.position += bytesWritten
    if (!Number.isSafeInteger(state.position)) {
      throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE)
    }
  }
}

async function streamInputBody(
  body: ReadableStream<Uint8Array>,
  {
    handle,
    expected,
    destination,
  }: { handle: FileHandle; expected: bigint; destination: string },
): Promise<void> {
  const reader = body.getReader()
  const state: InputWriteState = { handle, expected, received: ZERO_BYTES, position: 0 }
  let complete = false
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.byteLength === 0) continue
      await writeInputChunk(state, Buffer.from(value))
    }
    if (state.received !== expected) {
      throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE)
    }
    complete = true
  } catch (error) {
    if (error instanceof ProcessingWorkerError) throw error
    throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE)
  } finally {
    await reader.cancel().catch(() => undefined)
    await handle.close().catch(() => undefined)
    if (!complete) await unlink(destination).catch(() => undefined)
  }
}

export async function receiveInput(
  response: Response,
  { expected, destination }: { expected: bigint; destination: string },
): Promise<void> {
  if (response.status !== HTTP_OK) {
    await discard(response)
    throw failure(response.status, { leased: true, code: ERROR_INPUT_UNAVAILABLE })
  }
  const body = response.body
  if (body === null || !isIdentityLength(response, expected)) {
    await discard(response)
    throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE)
  }
  let handle: FileHandle
  try {
    handle = await open(destination, 'wx', PRIVATE_FILE_MODE)
  } catch {
    await discard(response)
    throw new ProcessingWorkerError(ERROR_INPUT_UNAVAILABLE)
  }
  await streamInputBody(body, { handle, expected, destination })
}

export type OutputSource = {
  handle: FileHandle
  size: bigint
}

export async function openOutputSource(filePath: string): Promise<OutputSource> {
  let handle: FileHandle | undefined
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.size <= ZERO_BYTES || info.size > MAX_OUTPUT_BYTES) {
      throw new ProcessingWorkerError(ERROR_INVALID_OUTPUT)
    }
    return { handle, size: info.size }
  } catch (error) {
    await handle?.close().catch(() => undefined)
    if (error instanceof ProcessingWorkerError) throw error
    throw new ProcessingWorkerError(ERROR_INVALID_OUTPUT)
  }
}
