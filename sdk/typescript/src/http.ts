import { ProcessingWorkerError } from './protocol.ts'
import type { ProcessingErrorCode } from './protocol.ts'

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
      const { value, done } = await reader.read()
      if (done) break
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

export async function readClaimJson(response: Response): Promise<unknown> {
  try {
    const body = await boundedBody(response, 64 * 1024 ** 2 + MAX_JSON_BYTES)
    const value: unknown = JSON.parse(body.toString('utf8'))
    if (body.length > MAX_JSON_BYTES && (typeof value !== 'object' || value === null || !('job' in value) ||
      typeof value.job !== 'object' || value.job === null || !('task' in value.job) ||
      value.job.task !== 'people.grouping')) throw new Error()
    return value
  } catch { throw new ProcessingWorkerError('INVALID_JOB', response.status) }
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
