import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { getStoredUser } from '@/lib/auth'

export const BYTES_PER_MIB = 1_048_576
export const MILLISECONDS_PER_SECOND = 1_000
export const CHECKPOINTS_CHANGED = '9drive:upload-checkpoints-changed'
const SECONDS_PER_DAY = 86_400
export const CHECKPOINT_TTL_MS = SECONDS_PER_DAY * MILLISECONDS_PER_SECOND

export function isNonEmptyUploadString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export type UploadCheckpoint = { fingerprint: string; sessionId: string; partSize: number; expiresAt: number; requestId?: string }
export type UploadIdentity = { sha256: string; allowDuplicate: boolean }

const UPLOAD_REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isUploadRequestId(value: unknown): value is string {
  return typeof value === 'string' && UPLOAD_REQUEST_ID_PATTERN.test(value)
}

export function getUploadOwner() {
  try {
    const owner = getStoredUser()?.id
    return isNonEmptyUploadString(owner) ? owner : null
  } catch { return null }
}

function storageKey(owner: string) {
  return `9drive:upload-checkpoints:sha256:${owner}`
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
    .map((entry) => {
      const { fingerprint, sessionId, partSize, expiresAt, requestId } = entry
      return {
        fingerprint, sessionId, partSize, expiresAt,
        // WHY: Legacy checkpoints predate requestId; ignore malformed values rather than guessing a request identity.
        ...(isUploadRequestId(requestId) && { requestId }),
      }
    })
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

type FingerprintInput = {
  owner: string
  file: File
  identity: UploadIdentity
  mimeType: string
  folderId: string | null
  targetAccountId: string | null
}

export function fingerprintUpload({ owner, file, identity, mimeType, folderId, targetAccountId }: FingerprintInput) {
  // WHY: A checkpoint must not bypass a different duplicate decision.
  const metadata = JSON.stringify([
    owner, folderId, targetAccountId, file.name, mimeType, file.size, identity.sha256, identity.allowDuplicate,
  ])
  return bytesToHex(sha256(new TextEncoder().encode(metadata)))
}
