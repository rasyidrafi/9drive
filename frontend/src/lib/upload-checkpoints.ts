import { getStoredUser } from '@/lib/auth'

export const BYTES_PER_MIB = 1_048_576
export const MILLISECONDS_PER_SECOND = 1_000
const S3_MULTIPART_THRESHOLD_MIB = 16
export const S3_MULTIPART_THRESHOLD = S3_MULTIPART_THRESHOLD_MIB * BYTES_PER_MIB
export const CHECKPOINTS_CHANGED = '9drive:upload-checkpoints-changed'
const SECONDS_PER_DAY = 86_400
const CHECKPOINT_TTL_MS = SECONDS_PER_DAY * MILLISECONDS_PER_SECOND
const HASH_SLICE_MIB = 8
const HASH_SLICE_SIZE = HASH_SLICE_MIB * BYTES_PER_MIB
const SHA256_DIGEST_BYTES = 32
const HEX_RADIX = 16

export function isNonEmptyUploadString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export type UploadCheckpoint = { fingerprint: string; sessionId: string; partSize: number; expiresAt: number }

export function getUploadOwner() {
  try {
    const owner = getStoredUser()?.id
    return isNonEmptyUploadString(owner) ? owner : null
  } catch { return null }
}

function storageKey(owner: string) {
  return `9drive:upload-checkpoints:v1:${owner}`
}

export function notifyCheckpointChange() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHECKPOINTS_CHANGED))
}

function isIntegerAbove(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > minimum
}

function isCheckpoint(entry: unknown, now: number): entry is UploadCheckpoint {
  if (entry === null || typeof entry !== 'object') return false
  const { fingerprint, sessionId, partSize, expiresAt } = entry as Record<string, unknown>
  return typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint) &&
    isNonEmptyUploadString(sessionId) && isIntegerAbove(partSize, 0) && isIntegerAbove(expiresAt, now)
}

function validCheckpoints(parsed: unknown): UploadCheckpoint[] {
  const now = Date.now()
  if (!Array.isArray(parsed)) return []
  return parsed.filter((entry: unknown) => isCheckpoint(entry, now))
    .map(({ fingerprint, sessionId, partSize, expiresAt }) => ({ fingerprint, sessionId, partSize, expiresAt }))
}

export function listUploadCheckpoints(owner: string | null): UploadCheckpoint[] {
  if (!isNonEmptyUploadString(owner)) return []
  try { return validCheckpoints(JSON.parse(localStorage.getItem(storageKey(owner)) ?? '[]')) } catch { return [] }
}

function editCheckpoints(owner: string, edit: (entries: UploadCheckpoint[]) => UploadCheckpoint[]) {
  try {
    const entries = edit(listUploadCheckpoints(owner))
    const key = storageKey(owner)
    const value = entries.length ? JSON.stringify(entries) : null
    if (localStorage.getItem(key) === value) return
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    notifyCheckpointChange()
  } catch { return }
}

export function pruneUploadCheckpoints(owner: string | null) {
  if (!isNonEmptyUploadString(owner)) return
  const prune = () => editCheckpoints(owner, entries => entries)
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (locks?.request) {
    void locks.request(`9drive:upload-checkpoints:${encodeURIComponent(owner)}`, prune).catch(() => undefined)
  } else prune()
}

export function saveUploadCheckpoint(owner: string, entry: Omit<UploadCheckpoint, 'expiresAt'>) {
  editCheckpoints(owner, entries => [...entries.filter(saved => saved.sessionId !== entry.sessionId), {
    ...entry, expiresAt: Date.now() + CHECKPOINT_TTL_MS,
  }])
}

export function removeUploadCheckpoint(owner: string | null, sessionId: string) {
  if (isNonEmptyUploadString(owner)) editCheckpoints(owner, entries => entries.filter(entry => entry.sessionId !== sessionId))
}

// WHY: Blob reads and WebCrypto cannot be interrupted. Stop waiting without publishing a partial digest.
function awaitFingerprintOperation<T>(operation: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const abort = () => { signal.removeEventListener('abort', abort); reject(new DOMException('Aborted', 'AbortError')) }
    signal.addEventListener('abort', abort, { once: true })
    void operation.then(value => { signal.removeEventListener('abort', abort); resolve(value) }, error => {
      signal.removeEventListener('abort', abort)
      reject(error instanceof Error ? error : new Error('Upload fingerprint operation failed', { cause: error }))
    })
  })
}

type FingerprintInput = {
  owner: string
  file: File
  mimeType: string
  folderId: string | null
  targetAccountId: string | null
  shouldStop: () => boolean
  signal: AbortSignal
}

type SliceFingerprintOptions = {
  file: File
  crypto: SubtleCrypto
  stopped: () => boolean
  signal: AbortSignal
}

async function digestSlice(slice: Blob, { crypto, stopped, signal }: SliceFingerprintOptions) {
  const bytes = await awaitFingerprintOperation(slice.arrayBuffer(), signal)
  if (stopped()) return undefined
  return await awaitFingerprintOperation(crypto.digest('SHA-256', bytes), signal)
}

async function* digestFileSlices(options: SliceFingerprintOptions) {
  const { file, stopped } = options
  for (let offset = 0; offset < file.size && !stopped(); offset += HASH_SLICE_SIZE) {
    yield digestSlice(file.slice(offset, offset + HASH_SLICE_SIZE), options)
  }
}

export async function fingerprintUpload({ owner, file, mimeType, folderId, targetAccountId, shouldStop, signal }: FingerprintInput) {
  try {
    if (typeof globalThis.crypto === 'undefined' || typeof globalThis.crypto.subtle === 'undefined') return undefined
    const crypto = globalThis.crypto.subtle
    const stopped = () => signal.aborted || shouldStop()
    if (stopped()) return undefined

    const cancellable = <T>(operation: Promise<T>) => awaitFingerprintOperation(operation, signal)

    const digests = new Uint8Array((Math.ceil(file.size / HASH_SLICE_SIZE) + 1) * SHA256_DIGEST_BYTES)
    const metadata = new TextEncoder().encode(JSON.stringify([
      owner, folderId, targetAccountId, file.name, mimeType, file.size,
    ]))
    digests.set(new Uint8Array(await cancellable(crypto.digest('SHA-256', metadata))))
    let digestOffset = SHA256_DIGEST_BYTES
    for await (const sliceDigest of digestFileSlices({ file, crypto, stopped, signal })) {
      if (sliceDigest === undefined) return undefined
      digests.set(new Uint8Array(sliceDigest), digestOffset)
      digestOffset += SHA256_DIGEST_BYTES
    }
    if (digestOffset !== digests.length || stopped()) return undefined
    const digest = await cancellable(crypto.digest('SHA-256', digests))
    if (stopped()) return undefined
    return Array.from(new Uint8Array(digest), byte => byte.toString(HEX_RADIX).padStart(2, '0')).join('')
  } catch {
    return undefined
  }
}
