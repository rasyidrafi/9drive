import { getStoredUser } from '@/lib/auth'

export const S3_MULTIPART_THRESHOLD = 16 * 1024 * 1024
export const CHECKPOINTS_CHANGED = '9drive:upload-checkpoints-changed'
const CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000
const HASH_SLICE_SIZE = 8 * 1024 * 1024

export type UploadCheckpoint = { fingerprint: string; sessionId: string; partSize: number; expiresAt: number }

export function getUploadOwner() {
  try { return getStoredUser()?.id || null } catch { return null }
}

function storageKey(owner: string) {
  return `9drive:upload-checkpoints:v1:${owner}`
}

export function notifyCheckpointChange() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHECKPOINTS_CHANGED))
}

function validCheckpoints(parsed: unknown): UploadCheckpoint[] {
  const now = Date.now()
  return Array.isArray(parsed) ? parsed.filter(entry =>
    typeof entry?.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(entry.fingerprint) &&
    typeof entry.sessionId === 'string' && entry.sessionId.length > 0 &&
    Number.isSafeInteger(entry.partSize) && entry.partSize > 0 &&
    Number.isSafeInteger(entry.expiresAt) && entry.expiresAt > now,
  ).map(({ fingerprint, sessionId, partSize, expiresAt }) => ({ fingerprint, sessionId, partSize, expiresAt })) : []
}

export function listUploadCheckpoints(owner: string | null): UploadCheckpoint[] {
  if (!owner) return []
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
  } catch {
    // Storage may be restricted, unavailable or at quota. In-memory retry still works.
  }
}

export function pruneUploadCheckpoints(owner: string | null) {
  if (!owner) return
  const prune = () => editCheckpoints(owner, entries => entries)
  // Serialize this read/modify/write with saves and removals from other tabs.
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (locks?.request) {
    void locks.request(`9drive:upload-checkpoints:${encodeURIComponent(owner)}`, prune).catch(() => {})
  } else prune()
}

export function saveUploadCheckpoint(owner: string, entry: Omit<UploadCheckpoint, 'expiresAt'>) {
  editCheckpoints(owner, entries => [...entries.filter(saved => saved.sessionId !== entry.sessionId), {
    ...entry, expiresAt: Date.now() + CHECKPOINT_TTL_MS,
  }])
}

export function removeUploadCheckpoint(owner: string | null, sessionId: string) {
  if (owner) editCheckpoints(owner, entries => entries.filter(entry => entry.sessionId !== sessionId))
}

export async function fingerprintUpload(
  owner: string, file: File, mimeType: string, folderId: string | null, targetAccountId: string | null,
  shouldStop: () => boolean, signal?: AbortSignal,
) {
  try {
    const crypto = globalThis.crypto?.subtle
    if (!crypto || signal?.aborted || shouldStop()) return undefined

    // WebCrypto and Blob reads cannot themselves be interrupted. Stop waiting
    // for them on cancellation, and never start another slice or publish a digest.
    const cancellable = <T>(operation: Promise<T>) => {
      if (!signal) return operation
      return new Promise<T>((resolve, reject) => {
        if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'))
        const abort = () => { signal.removeEventListener('abort', abort); reject(new DOMException('Aborted', 'AbortError')) }
        signal.addEventListener('abort', abort, { once: true })
        void operation.then(value => { signal.removeEventListener('abort', abort); resolve(value) }, error => {
          signal.removeEventListener('abort', abort); reject(error)
        })
      })
    }

    // Hash every byte, not samples or just metadata. Fixed slices bound memory even
    // for multi-GiB browser files; only the final digest is ever written to storage.
    const digests = new Uint8Array((Math.ceil(file.size / HASH_SLICE_SIZE) + 1) * 32)
    const metadata = new TextEncoder().encode(JSON.stringify([
      owner, folderId, targetAccountId, file.name, mimeType, file.size,
    ]))
    digests.set(new Uint8Array(await cancellable(crypto.digest('SHA-256', metadata))))
    for (let offset = 0, index = 1; offset < file.size; offset += HASH_SLICE_SIZE, index++) {
      if (signal?.aborted || shouldStop()) return undefined
      const bytes = await cancellable(file.slice(offset, offset + HASH_SLICE_SIZE).arrayBuffer())
      if (signal?.aborted || shouldStop()) return undefined
      digests.set(new Uint8Array(await cancellable(crypto.digest('SHA-256', bytes))), index * 32)
    }
    if (signal?.aborted || shouldStop()) return undefined
    const digest = await cancellable(crypto.digest('SHA-256', digests))
    if (signal?.aborted || shouldStop()) return undefined
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    // Insecure contexts and files the browser can no longer read cannot be checkpointed.
    return undefined
  }
}
