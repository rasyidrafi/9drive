import { checkOwner, checkSignal, withLock } from '@/lib/resumable-upload-transport'
import {
  fingerprintUpload,
  getUploadOwner,
  isNonEmptyUploadString,
  isUploadRequestId,
  CHECKPOINT_TTL_MS,
  type UploadIdentity,
} from '@/lib/upload-checkpoints'

// WHY: Retention matches the one-day checkpoint TTL and stays shorter than the server's 48h reservation expiry.
// WHY: Recovery is bounded by this client TTL; stale server holds expire independently.
const INIT_REQUEST_TTL_MS = CHECKPOINT_TTL_MS
const MAX_INIT_REQUESTS_PER_OWNER = 32

type InitRequestEntry = { fingerprint: string; requestId: string; expiresAt: number }
type BindInitRequest = {
  owner: string | null
  fingerprint: string
  requestId: string
  fresh: boolean
  retiredRequestId?: string
  signal: AbortSignal
}

export function initRequestFingerprint(input: {
  owner: string
  file: File
  mimeType: string
  identity: UploadIdentity
  folderId: string | null
  targetAccountId: string | null
}) {
  return fingerprintUpload(input)
}

function storageKey(owner: string) {
  return `9drive:upload-init-requests:${encodeURIComponent(owner)}`
}

function isInitRequestEntry(value: unknown, now: number): value is InitRequestEntry {
  if (value === null || typeof value !== 'object') return false
  const { fingerprint, requestId, expiresAt } = value as Record<string, unknown>
  return typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint) &&
    isUploadRequestId(requestId) &&
    typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt > now
}

function listInitRequests(owner: string): InitRequestEntry[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey(owner)) ?? '[]')
    const now = Date.now()
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry: unknown) => isInitRequestEntry(entry, now))
      .map(({ fingerprint, requestId, expiresAt }) => ({ fingerprint, requestId, expiresAt }))
  } catch {
    return []
  }
}

function saveInitRequests(owner: string, entries: InitRequestEntry[]): boolean {
  try {
    const key = storageKey(owner)
    // WHY: Bound storage per owner; entries are appended in recency order, so keep the newest bindings.
    const bounded = entries.slice(-MAX_INIT_REQUESTS_PER_OWNER)
    const value = bounded.length ? JSON.stringify(bounded) : null
    if (localStorage.getItem(key) === value) return true
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    return true
  } catch {
    // WHY: Optional local durability must not block a live upload; the in-memory request key still deduplicates retries.
    return false
  }
}

function withInitBinding(entries: InitRequestEntry[], { fingerprint, requestId }: { fingerprint: string; requestId: string }): InitRequestEntry[] {
  return [
    ...entries.filter(entry => entry.fingerprint !== fingerprint),
    { fingerprint, requestId, expiresAt: Date.now() + INIT_REQUEST_TTL_MS },
  ]
}

function newerBinding({ existing, retiredRequestId, requestId }: {
  existing: InitRequestEntry | undefined; retiredRequestId: string | undefined; requestId: string
}) {
  if (existing === undefined) return undefined
  if (existing.requestId === retiredRequestId || existing.requestId === requestId) return undefined
  return existing
}

function storedRequestId(owner: string, fingerprint: string) {
  return listInitRequests(owner).find(entry => entry.fingerprint === fingerprint)?.requestId
}

function persistedRequestId({ owner, fingerprint, requestId }: { owner: string; fingerprint: string; requestId: string }) {
  const saved = storedRequestId(owner, fingerprint)
  return isNonEmptyUploadString(saved) ? saved : requestId
}

function bindInitRequestSync(input: BindInitRequest) {
  const { owner, fingerprint, requestId, fresh, retiredRequestId } = input
  if (!isNonEmptyUploadString(owner)) return requestId
  const entries = listInitRequests(owner)
  const existing = entries.find(entry => entry.fingerprint === fingerprint)
  if (!fresh) {
    if (existing !== undefined) return existing.requestId
    saveInitRequests(owner, withInitBinding(entries, { fingerprint, requestId }))
    return requestId
  }
  // WHY: Rotation may replace only the retired binding; never overwrite a newer concurrent binding for this fingerprint.
  const newer = newerBinding({ existing, retiredRequestId, requestId })
  if (newer !== undefined) return newer.requestId
  if (existing?.requestId === requestId) return requestId
  if (!saveInitRequests(owner, withInitBinding(entries, { fingerprint, requestId }))) return requestId
  return persistedRequestId({ owner, fingerprint, requestId })
}

function forgetInitRequestSync(owner: string, requestId: string) {
  const entries = listInitRequests(owner)
  if (!entries.some(entry => entry.requestId === requestId)) return
  saveInitRequests(owner, entries.filter(entry => entry.requestId !== requestId))
}

// WHY: Bind before the init request leaves the browser so a lost response, reload or second tab replays the same key.
export function bindInitRequestId(input: BindInitRequest): string | Promise<string> {
  if (!isNonEmptyUploadString(input.owner)) return input.requestId
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks?.request) return bindInitRequestSync(input)
  const { owner, signal } = input
  return withLock({ name: storageKey(owner), signal }, () => {
    checkOwner(owner)
    checkSignal(signal)
    return Promise.resolve(bindInitRequestSync(input))
  }).then(
    bound => bound ?? input.requestId,
    () => {
      checkOwner(owner)
      checkSignal(signal)
      return bindInitRequestSync(input)
    },
  )
}

export function savedInitRequestId({ owner, fingerprint }: { owner: string | null; fingerprint: string }) {
  if (!isNonEmptyUploadString(owner)) return undefined
  return listInitRequests(owner).find(entry => entry.fingerprint === fingerprint)?.requestId
}

// WHY: Removal is fenced by the exact request identity; an old tab must not delete a newer binding or guess from sessionId.
export async function forgetInitRequest({ owner, requestId }: { owner: string | null; requestId: string }): Promise<void> {
  if (!isNonEmptyUploadString(owner) || !isUploadRequestId(requestId)) return
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks?.request) {
    if (getUploadOwner() === owner) forgetInitRequestSync(owner, requestId)
    return
  }
  try {
    await withLock({ name: storageKey(owner), signal: new AbortController().signal }, () => {
      checkOwner(owner)
      forgetInitRequestSync(owner, requestId)
      return Promise.resolve()
    })
  } catch {
    // WHY: Cleanup is best effort after owner changes or lock failure; never mutate after the owner has changed.
    if (getUploadOwner() === owner) forgetInitRequestSync(owner, requestId)
  }
}
