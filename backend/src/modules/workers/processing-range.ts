import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { MAX_VIDEO_BYTES, MAX_VIDEO_RANGE_BYTES, MAX_VIDEO_REQUESTS } from '../media-frames/budget.js'
import type { ReadRange } from '../media-frames/types.js'

export type RangeSource = { size: number; read: ReadRange }
type Producer = RangeSource & { check: () => Promise<void>; signal: AbortSignal }
// WHY: Only the API instance producing AI input owns the authorized provider reader.
const readers = new Map<string, Producer & { bytes: number; requests: number; tickets: Set<string> }>()

export function registerRange(id: string, producer: Producer) {
  readers.set(id, { ...producer, bytes: 0, requests: 0, tickets: new Set() })
}

export function discardRange(id: string) {
  readers.delete(id)
}

function invalid(): never {
  throw new HttpError(HTTP.RANGE_NOT_SATISFIABLE, 'INVALID_RANGE', 'Preview range unavailable.')
}

type RangeRequest = { header: string; signal: AbortSignal; offer?: () => Promise<boolean> }

function reserve(id: string, request: RangeRequest) {
  const source = readers.get(id)
  const match = /^bytes=(\d{1,11})-(\d{1,11})$/.exec(request.header)
  if (!source || !match) invalid()
  const start = Number(match[1])
  const end = Number(match[2])
  const length = end - start + 1
  // WHY: A failed signed GET may retry the exact range once through the relay without consuming a second budget slot.
  if (!request.offer && source.tickets.delete(request.header)) return { start, end, length, source }
  if (length < 1 || length > MAX_VIDEO_RANGE_BYTES || end >= source.size ||
    source.requests >= MAX_VIDEO_REQUESTS || source.bytes + length > MAX_VIDEO_BYTES) invalid()
  source.requests++
  source.bytes += length
  return { start, end, length, source }
}

export async function readProcessingRange(id: string, request: RangeRequest) {
  const { start, end, length, source } = reserve(id, request)
  const signal = AbortSignal.any([request.signal, source.signal])
  signal.throwIfAborted()
  await source.check()
  if (await request.offer?.()) {
    source.tickets.add(request.header)
    return null
  }
  const bytes = await source.read({ start, end, total: source.size, signal })
  signal.throwIfAborted()
  if (readers.get(id) !== source || bytes.length !== length) invalid()
  await source.check()
  return { bytes, contentRange: `bytes ${start}-${end}/${source.size}` }
}
