import { getUploadOwner, isNonEmptyUploadString, MILLISECONDS_PER_SECOND } from '@/lib/upload-checkpoints'
import { uploadApiFetch } from '@/lib/upload-request'

export const MAX_RETRIES = 3
const MAX_CANCEL_RETRIES = 5
const RETRY_BASE_DELAY_MS = 100
const RETRY_BACKOFF_CAP_MS = 2_000
const RETRY_WAIT_LIMIT_MS = 30_000
const HTTP_REQUEST_TIMEOUT = 408
const HTTP_CONFLICT = 409
export const HTTP_GONE = 410
const HTTP_TOO_EARLY = 425
const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVER_ERROR_START = 500
const RETRYABLE_HTTP_STATUSES = new Set([HTTP_REQUEST_TIMEOUT, HTTP_CONFLICT, HTTP_TOO_EARLY, HTTP_TOO_MANY_REQUESTS])

export type ResumableSession = { sessionId: string; provider: 's3'; partSize?: number }
export type UploadReply = { status: string; offset?: string | number; partSize?: number }
export type UploadRequest = { owner: string | null; signal: AbortSignal }
export type SessionRequest = UploadRequest & { sessionId: string }
export type UploadIdentityConflict = 'UPLOAD_DIGEST_MISMATCH' | 'DUPLICATE_FILE' | 'UPLOAD_IN_PROGRESS' | 'UPLOAD_REQUEST_CONFLICT' | 'DIRECT_UPLOAD_UNSUPPORTED' | 'DIRECT_UPLOAD_NETWORK' | 'DIRECT_UPLOAD_PROVIDER'

export function checkOwner(owner: string | null) {
  if (owner !== getUploadOwner()) throw new Error('Upload account changed')
}

function abortError() {
  return new DOMException('Upload canceled', 'AbortError')
}

export function checkSignal(signal: AbortSignal) {
  if (signal.aborted) throw abortError()
}

export function sessionPath(action: 'status' | 'part' | 'ack', sessionId: string) {
  return `/uploads/resumable/${action}/${encodeURIComponent(sessionId)}`
}

export function hasPartSize(size: number | undefined): size is number {
  return size !== undefined && Number.isSafeInteger(size) && size > 0
}

export function isTransient(error: unknown) {
  if (error === null || typeof error !== 'object' || isCancelPending(error) || uploadIdentityConflict(error)) return false
  if (uploadFailureCode(error) === 'DIRECT_UPLOAD_UNSUPPORTED') return false
  const { status, name } = error as { status?: unknown; name?: string }
  if (typeof status === 'number') return RETRYABLE_HTTP_STATUSES.has(status) || status >= HTTP_SERVER_ERROR_START
  return name === 'TypeError' || name === 'NetworkError' || name === 'TimeoutError'
}

function conflictCode(error: unknown) {
  if (error === null || typeof error !== 'object') return undefined
  const { status, code } = error as { status?: unknown; code?: unknown }
  return status === HTTP_CONFLICT ? code : undefined
}

export function isCancelPending(error: unknown) {
  return conflictCode(error) === 'UPLOAD_CANCEL_PENDING'
}

export function uploadIdentityConflict(error: unknown): UploadIdentityConflict | undefined {
  const code = conflictCode(error)
  return code === 'UPLOAD_DIGEST_MISMATCH' || code === 'DUPLICATE_FILE' || code === 'UPLOAD_IN_PROGRESS' || code === 'UPLOAD_REQUEST_CONFLICT' ? code : undefined
}

export function uploadFailureCode(error: unknown): UploadIdentityConflict | undefined {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'UPLOAD_PROVIDER_UNSUPPORTED' || code === 'DIRECT_STORAGE_UNSUPPORTED' ||
    code === 'DIRECT_UPLOAD_UNSUPPORTED') return 'DIRECT_UPLOAD_UNSUPPORTED'
  if (code === 'S3_MULTIPART_FAILED' || code === 'UPLOAD_PART_MISMATCH' || code === 'ACCOUNT_DISCONNECTED' ||
    code === 'DIRECT_UPLOAD_PROVIDER') return 'DIRECT_UPLOAD_PROVIDER'
  if (code === 'DIRECT_UPLOAD_NETWORK') return code
  return uploadIdentityConflict(error)
}

export function waitForRetry(index: number, { signal, error }: { signal: AbortSignal; error: unknown }) {
  const retryAfter = (error as { retryAfter?: string } | null)?.retryAfter
  const retryAt = !isNonEmptyUploadString(retryAfter) ? 0 : /^\d+$/.test(retryAfter)
    ? Number(retryAfter) * MILLISECONDS_PER_SECOND
    : Math.max(0, Date.parse(retryAfter) - Date.now())
  const delay = Math.max(Number.isFinite(retryAt) ? retryAt : 0, Math.min(RETRY_BACKOFF_CAP_MS, RETRY_BASE_DELAY_MS * 2 ** index))
  // WHY: Honor Retry-After without holding a slot indefinitely; long delays require explicit retry.
  if (delay > RETRY_WAIT_LIMIT_MS) return Promise.reject(error instanceof Error ? error : new Error('Upload retry delayed', { cause: error }))
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(abortError())
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, delay)
    const cancel = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); reject(abortError()) }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export async function retryRequest<T>(request: () => Promise<T>, { signal, retries, onRetry }: {
  signal: AbortSignal; retries: number; onRetry: () => void
}) {
  for (let attempt = 0; ; attempt++) {
    checkSignal(signal)
    try { return await request() } catch (error) {
      if (signal.aborted) throw abortError()
      if (attempt >= retries || !isTransient(error)) throw error
      onRetry()
      await waitForRetry(attempt, { signal, error })
    }
  }
}

// WHY: Upload, resume and discard share a session lock across tabs; the fallback protects in-process callers without Web Locks.
const localLocks = new Map<string, Promise<void>>()

export async function withLock<T>({ name, signal, ifAvailable = false }: {
  name: string; signal: AbortSignal; ifAvailable?: boolean
}, action: () => Promise<T>): Promise<T | undefined> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (locks?.request) {
    if (ifAvailable) return await locks.request(name, { ifAvailable: true }, async lock => lock ? await action() : undefined)
    return await locks.request(name, { signal }, action)
  }
  if (ifAvailable && localLocks.has(name)) return undefined
  const previous = localLocks.get(name) ?? Promise.resolve()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => held)
  localLocks.set(name, tail)
  void tail.then(() => { if (localLocks.get(name) === tail) localLocks.delete(name) })
  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(abortError())
      const cancel = () => { signal.removeEventListener('abort', cancel); reject(abortError()) }
      signal.addEventListener('abort', cancel, { once: true })
      void previous.then(() => { signal.removeEventListener('abort', cancel); resolve() })
    })
    checkSignal(signal)
    return await action()
  } finally { release() }
}

export function sessionLock({ owner, sessionId }: Pick<SessionRequest, 'owner' | 'sessionId'>) {
  return `9drive:upload-session:${encodeURIComponent(owner ?? '')}:${encodeURIComponent(sessionId)}`
}

export async function deleteSession({ owner, sessionId, signal, byRequest = false }: SessionRequest & { byRequest?: boolean }) {
  return await retryRequest(async () => {
    checkOwner(owner)
    const target = `${byRequest ? 'request/' : ''}${encodeURIComponent(sessionId)}`
    const reply = await uploadApiFetch<{ status?: unknown } | null>(`/uploads/resumable/${target}`, { method: 'DELETE', signal })
    checkOwner(owner)
    if (reply?.status !== 'completed' && reply?.status !== 'canceled') throw new Error('Invalid cancellation response')
    return reply.status
  }, { signal, retries: MAX_CANCEL_RETRIES, onRetry: () => undefined })
}
