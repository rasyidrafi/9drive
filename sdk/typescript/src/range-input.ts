import { ProcessingWorkerError } from './protocol.ts'

export type RangeReadOptions = { start: number; end: number; total: number; signal: AbortSignal }

export function validateRange({ start, end, total }: RangeReadOptions): void {
  if (![start, end, total].every(Number.isSafeInteger) || start < 0 || end < start || end >= total || end - start + 1 > 1024 * 1024) {
    throw new ProcessingWorkerError('INVALID_JOB')
  }
}

export async function receiveRange(response: Response, options: RangeReadOptions): Promise<Buffer> {
  const length = options.end - options.start + 1
  const declared = response.headers.get('content-length')
  const encoding = response.headers.get('content-encoding')
  if (!response.body || response.status !== 206 || response.headers.get('content-range') !== `bytes ${options.start}-${options.end}/${options.total}` ||
      (declared !== null && declared !== String(length)) || (encoding !== null && encoding.toLowerCase() !== 'identity')) {
    await response.body?.cancel().catch(() => undefined)
    throw new ProcessingWorkerError('INPUT_UNAVAILABLE')
  }
  const reader = response.body.getReader()
  const bytes = Buffer.allocUnsafe(length)
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > length) throw new ProcessingWorkerError('INPUT_UNAVAILABLE')
      bytes.set(value, size - value.byteLength)
    }
    if (size !== length) throw new ProcessingWorkerError('INPUT_UNAVAILABLE')
    options.signal.throwIfAborted()
    return bytes
  } catch {
    throw new ProcessingWorkerError(options.signal.aborted ? 'LEASE_LOST' : 'INPUT_UNAVAILABLE')
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
