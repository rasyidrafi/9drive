import { ProcessingWorkerError, type ProcessingErrorCode } from './protocol.js'

const MAX_JSON_BYTES = 65_536
const ZERO_BYTES = 0

export async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined)
}

async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  if (response.body === null) return Buffer.alloc(ZERO_BYTES)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      const value: unknown = result.value
      if (!(value instanceof Uint8Array)) throw new ProcessingWorkerError('INVALID_JOB')
      size += value.byteLength
      if (size > limit) throw new ProcessingWorkerError('INVALID_JOB')
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, size)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function readJson(
  response: Response,
  code: ProcessingErrorCode,
): Promise<unknown> {
  let body: Buffer
  try {
    body = await boundedBody(response, MAX_JSON_BYTES)
  } catch {
    throw new ProcessingWorkerError(code, response.status)
  }
  try {
    return JSON.parse(body.toString('utf8')) as unknown
  } catch {
    throw new ProcessingWorkerError(code, response.status)
  }
}

export function jsonBody(value: unknown, code: ProcessingErrorCode): string {
  try {
    const body: unknown = JSON.stringify(value)
    if (typeof body !== 'string') throw new ProcessingWorkerError(code)
    return body
  } catch (error) {
    if (error instanceof ProcessingWorkerError) throw error
    throw new ProcessingWorkerError(code)
  }
}
