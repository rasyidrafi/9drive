import { abortable } from './abortable.js'
import type { ReadRange } from './types.js'

/** Provider traffic ceilings for one video attempt, including probing and fallback. */
export const MAX_VIDEO_BYTES = 8 * 1024 * 1024
export const MAX_VIDEO_REQUESTS = 12
export const MAX_VIDEO_RANGE_BYTES = 1024 * 1024

// Small sequential AVIO reads refill a bounded window so they do not consume
// one provider request per AVIO callback.
const READAHEAD_BYTES = 512 * 1024

export class BudgetExceeded extends Error {
  readonly code = 'BUDGET_EXCEEDED'

  constructor() {
    super('BUDGET_EXCEEDED')
    this.name = 'BudgetExceeded'
  }
}

interface CachedRange {
  start: number
  end: number
  data: Buffer
}

/**
 * Wrap a provider reader with a per-attempt, non-overlapping byte cache and
 * hard traffic caps. Cache hits are always free; every provider span is
 * charged before dispatch, including spans whose read fails or is aborted.
 */
export function videoBudget(total: number, read: ReadRange): ReadRange {
  if (!Number.isSafeInteger(total) || total <= 0) throw new RangeError('INVALID_TOTAL')
  if (typeof read !== 'function') throw new TypeError('INVALID_READER')

  const cached: CachedRange[] = []
  let bytesRequested = 0
  let requests = 0

  const covering = (offset: number): CachedRange | undefined => {
    for (const range of cached) {
      if (range.start <= offset && offset <= range.end) return range
    }
    return undefined
  }

  const nextCachedStart = (offset: number): number => {
    for (const range of cached) {
      if (range.start > offset) return range.start
    }
    return total
  }

  const insert = (range: CachedRange) => {
    let at = 0
    while (at < cached.length && cached[at].start < range.start) at++
    cached.splice(at, 0, range)
  }

  return async (start: number, end: number, requestTotal: number, signal: AbortSignal): Promise<Buffer> => {
    if (!Number.isSafeInteger(requestTotal) || requestTotal !== total) {
      throw new RangeError('INVALID_TOTAL')
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || end < start || end >= total) {
      throw new RangeError('INVALID_RANGE')
    }
    signal.throwIfAborted()

    const length = end - start + 1
    if (length > MAX_VIDEO_RANGE_BYTES) throw new BudgetExceeded()

    const chunks: Buffer[] = []
    let offset = start
    while (offset <= end) {
      signal.throwIfAborted()
      const hit = covering(offset)
      if (hit) {
        const stop = Math.min(end, hit.end)
        const begin = offset - hit.start
        chunks.push(hit.data.subarray(begin, begin + (stop - offset + 1)))
        offset = stop + 1
        continue
      }

      const boundary = Math.min(end, nextCachedStart(offset) - 1)
      const required = boundary - offset + 1
      const remainingBytes = MAX_VIDEO_BYTES - bytesRequested
      if (requests >= MAX_VIDEO_REQUESTS || remainingBytes < required) {
        throw new BudgetExceeded()
      }

      const preferred = Math.max(required, READAHEAD_BYTES)
      const fetchEnd = Math.min(
        total - 1,
        nextCachedStart(offset) - 1,
        offset + MAX_VIDEO_RANGE_BYTES - 1,
        offset + remainingBytes - 1,
        offset + preferred - 1,
      )
      const fetchLength = fetchEnd - offset + 1
      if (fetchLength < required || fetchLength <= 0) throw new BudgetExceeded()

      // Charge before dispatch so failed, truncated and aborted reads count.
      requests += 1
      bytesRequested += fetchLength
      const raw = await abortable(signal, () => read(offset, fetchEnd, total, signal))
      signal.throwIfAborted()

      if (!Buffer.isBuffer(raw) || raw.length !== fetchLength) {
        throw new Error('RANGE_LENGTH_MISMATCH')
      }

      insert({ start: offset, end: fetchEnd, data: raw })
    }

    if (chunks.length === 1) return chunks[0]
    return Buffer.concat(chunks, length)
  }
}
