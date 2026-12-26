import { abortable } from './abortable.js'
import type { RangeReadOptions, ReadRange } from './types.js'

const BYTES_PER_KIB = 1024
const BYTES_PER_MIB = BYTES_PER_KIB * BYTES_PER_KIB
const MAX_VIDEO_MIB = 8
export const MAX_VIDEO_BYTES = MAX_VIDEO_MIB * BYTES_PER_MIB
export const MAX_VIDEO_REQUESTS = 12
export const MAX_VIDEO_RANGE_BYTES = BYTES_PER_MIB

// WHY: Sequential AVIO reads refill a window instead of spending a request per callback.
const READAHEAD_KIB = 512
const READAHEAD_BYTES = READAHEAD_KIB * BYTES_PER_KIB

export class BudgetExceeded extends Error {
  readonly code = 'BUDGET_EXCEEDED'

  constructor() {
    super('BUDGET_EXCEEDED')
    this.name = 'BudgetExceeded'
  }
}

type ByteRange = {
  start: number
  end: number
}

type CachedRange = ByteRange & { data: Buffer }

type VideoBudget = {
  total: number
  read: ReadRange
  cached: CachedRange[]
  bytesRequested: number
  requests: number
}

function insertCachedRange(cached: CachedRange[], range: CachedRange): void {
  const next = cached.findIndex((entry) => entry.start >= range.start)
  cached.splice(next < 0 ? cached.length : next, 0, range)
}

function validateRequest(
  { start, end, total: requestTotal, signal }: RangeReadOptions,
  total: number,
): number {
  if (!Number.isSafeInteger(requestTotal) || requestTotal !== total) {
    throw new RangeError('INVALID_TOTAL')
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end >= total
  ) {
    throw new RangeError('INVALID_RANGE')
  }
  signal.throwIfAborted()
  const length = end - start + 1
  if (length > MAX_VIDEO_RANGE_BYTES) throw new BudgetExceeded()
  return length
}

function reserveFetch(budget: VideoBudget, { start, end }: ByteRange): ByteRange {
  const nextCachedStart = budget.cached.find((range) => range.start > start)?.start ?? budget.total
  const boundary = Math.min(end, nextCachedStart - 1)
  const required = boundary - start + 1
  const remainingBytes = MAX_VIDEO_BYTES - budget.bytesRequested
  if (budget.requests >= MAX_VIDEO_REQUESTS || remainingBytes < required) throw new BudgetExceeded()

  const preferred = Math.max(required, READAHEAD_BYTES)
  const fetchEnd = Math.min(
    budget.total - 1,
    nextCachedStart - 1,
    start + MAX_VIDEO_RANGE_BYTES - 1,
    start + remainingBytes - 1,
    start + preferred - 1,
  )
  const fetchLength = fetchEnd - start + 1
  if (fetchLength < required || fetchLength <= 0) throw new BudgetExceeded()

  // WHY: Charge before dispatch so failed, truncated and aborted reads count.
  budget.requests += 1
  budget.bytesRequested += fetchLength
  return { start, end: fetchEnd }
}

function cacheResponse(cached: CachedRange[], range: CachedRange): void {
  if (!Buffer.isBuffer(range.data) || range.data.length !== range.end - range.start + 1) {
    throw new Error('RANGE_LENGTH_MISMATCH')
  }
  insertCachedRange(cached, range)
}

async function readCachedRange(budget: VideoBudget, request: RangeReadOptions): Promise<Buffer> {
  const length = validateRequest(request, budget.total)
  const { start, end, signal } = request
  const chunks: Buffer[] = []
  const { read, total, cached } = budget
  let offset = start
  while (offset <= end) {
    signal.throwIfAborted()
    const hit = cached.find((range) => range.start <= offset && offset <= range.end)
    if (!hit) {
      const fetch = reserveFetch(budget, { start: offset, end })
      const data = await abortable(signal, () => read({ ...fetch, total, signal }))
      signal.throwIfAborted()
      cacheResponse(cached, { ...fetch, data })
      continue
    }
    const stop = Math.min(end, hit.end)
    const begin = offset - hit.start
    chunks.push(hit.data.subarray(begin, begin + (stop - offset + 1)))
    offset = stop + 1
  }
  if (chunks.length === 1) return chunks[0]
  return Buffer.concat(chunks, length)
}

export function videoBudget({ total, read }: { total: number; read: ReadRange }): ReadRange {
  if (!Number.isSafeInteger(total) || total <= 0) throw new RangeError('INVALID_TOTAL')
  if (typeof read !== 'function') throw new TypeError('INVALID_READER')

  const budget: VideoBudget = { total, read, cached: [], bytesRequested: 0, requests: 0 }
  return (request) => readCachedRange(budget, request)
}
