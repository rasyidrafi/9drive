import { HTTP } from '../../utils/http-status.js'
import { MAX_VIDEO_RANGE_BYTES } from '../media-frames/budget.js'
import type { RangeReadOptions } from '../media-frames/types.js'
import { ProcessingWorkerError, PROCESSING_ERROR_CODES } from './protocol.js'

const unavailable = () => new ProcessingWorkerError(PROCESSING_ERROR_CODES.inputUnavailable)

export function validateRange({ start, end, total }: RangeReadOptions): void {
  if (![start, end, total].every(Number.isSafeInteger) || start < 0 || end < start || end >= total || end - start + 1 > MAX_VIDEO_RANGE_BYTES) {
    throw new ProcessingWorkerError(PROCESSING_ERROR_CODES.invalidJob)
  }
}

function matchesRange(response: Response, { start, end, total }: RangeReadOptions) {
  const declared = response.headers.get('content-length')
  const encoding = response.headers.get('content-encoding')
  return response.status === HTTP.PARTIAL_CONTENT &&
    response.headers.get('content-range') === `bytes ${start}-${end}/${total}` &&
    (declared === null || declared === String(end - start + 1)) &&
    (encoding === null || encoding.toLowerCase() === 'identity')
}

async function fillRange(reader: Pick<ReadableStreamDefaultReader<unknown>, 'read'>, bytes: Buffer): Promise<void> {
  let size = 0
  for (;;) {
    const result = await reader.read()
    if (result.done) break
    const value: unknown = result.value
    if (!(value instanceof Uint8Array)) throw unavailable()
    size += value.byteLength
    if (size > bytes.length) throw unavailable()
    bytes.set(value, size - value.byteLength)
  }
  if (size !== bytes.length) throw unavailable()
}

export async function receiveRange(response: Response, options: RangeReadOptions): Promise<Buffer> {
  if (!response.body || !matchesRange(response, options)) {
    await response.body?.cancel().catch(() => undefined)
    throw unavailable()
  }
  const reader = response.body.getReader()
  const bytes = Buffer.allocUnsafe(options.end - options.start + 1)
  try {
    await fillRange(reader, bytes)
    options.signal.throwIfAborted()
    return bytes
  } catch {
    if (options.signal.aborted) throw new ProcessingWorkerError(PROCESSING_ERROR_CODES.leaseLost)
    throw unavailable()
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
