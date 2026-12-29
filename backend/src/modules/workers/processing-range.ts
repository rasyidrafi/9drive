import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { MAX_VIDEO_BYTES, MAX_VIDEO_RANGE_BYTES, MAX_VIDEO_REQUESTS } from '../media-frames/limits.js'

export type RangeSource = { size: number }
type Producer = RangeSource & { check: () => Promise<void>; signal: AbortSignal }
// WHY: The API instance producing AI input owns the range budget and authorization.
const readers = new Map<string, Producer & { bytes: number; requests: number }>()

export function registerRange(id: string, producer: Producer) {
  readers.set(id, { ...producer, bytes: 0, requests: 0 })
}

export function discardRange(id: string) {
  readers.delete(id)
}

function invalid(): never {
  throw new HttpError(HTTP.RANGE_NOT_SATISFIABLE, 'INVALID_RANGE', 'Preview range unavailable.')
}

type RangeRequest = { header: string; signal: AbortSignal; offer: () => Promise<void> }

function reserve(id: string, request: RangeRequest) {
  const source = readers.get(id)
  const match = /^bytes=(\d{1,11})-(\d{1,11})$/.exec(request.header)
  if (!source || !match) invalid()
  const start = Number(match[1])
  const end = Number(match[2])
  const length = end - start + 1
  if (length < 1 || length > MAX_VIDEO_RANGE_BYTES || end >= source.size ||
    source.requests >= MAX_VIDEO_REQUESTS || source.bytes + length > MAX_VIDEO_BYTES) invalid()
  source.requests++
  source.bytes += length
  return source
}

export async function readProcessingRange(id: string, request: RangeRequest) {
  const source = reserve(id, request)
  const signal = AbortSignal.any([request.signal, source.signal])
  signal.throwIfAborted()
  await source.check()
  signal.throwIfAborted()
  if (readers.get(id) !== source) invalid()
  await request.offer()
}
