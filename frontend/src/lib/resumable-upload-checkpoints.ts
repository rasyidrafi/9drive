import type { UploadAttempt, UploadState } from '@/lib/resumable-upload-state'
import {
  checkOwner,
  checkSignal,
  hasPartSize,
  type SessionRequest,
  type UploadRequest,
  withLock,
} from '@/lib/resumable-upload-transport'
import {
  fingerprintUpload,
  isNonEmptyUploadString,
  isUploadRequestId,
  listUploadCheckpoints,
  removeUploadCheckpoint,
  saveUploadCheckpoint,
} from '@/lib/upload-checkpoints'

type CheckpointFile = { item: UploadAttempt; file: File; mimeType: string }

async function editCheckpoint({ owner, signal }: UploadRequest, edit: () => void) {
  const name = `9drive:upload-checkpoints:${encodeURIComponent(owner ?? '')}`
  await withLock({ name, signal }, () => {
    checkOwner(owner)
    checkSignal(signal)
    edit()
    return Promise.resolve()
  })
}

function checkpointFingerprint({ item, file, mimeType, owner }: CheckpointFile & { owner: string }) {
  const { identity, folderId, targetAccountId } = item
  return fingerprintUpload({ owner, file, mimeType, identity, folderId, targetAccountId })
}

export async function recordCheckpoint({ item, file, mimeType, signal }: CheckpointFile & { signal: AbortSignal }) {
  const { session, owner } = item
  if (session?.provider !== 's3' || !hasPartSize(session.partSize) || !isNonEmptyUploadString(owner)) return
  const { sessionId, partSize } = session
  const fingerprint = checkpointFingerprint({ item, file, mimeType, owner })
  try {
    await editCheckpoint({ owner, signal }, () => {
      saveUploadCheckpoint(owner, {
        fingerprint, sessionId, partSize,
        ...(isUploadRequestId(item.requestId) && { requestId: item.requestId }),
      })
    })
  } catch {
    // WHY: A checkpoint is optional; the live transfer can continue.
  }
}

export async function removeCheckpoint({ owner, sessionId, signal = new AbortController().signal }: Omit<SessionRequest, 'signal'> & { signal?: AbortSignal }) {
  if (!isNonEmptyUploadString(owner)) return
  try {
    await editCheckpoint({ owner, signal }, () => removeUploadCheckpoint(owner, sessionId))
  } catch {
    // WHY: The server outcome is authoritative; if locking fails, try local cleanup without changing accounts.
    checkOwner(owner)
    checkSignal(signal)
    removeUploadCheckpoint(owner, sessionId)
  }
}

export function restoreSession(state: UploadState, { item, file, mimeType }: CheckpointFile) {
  const { owner } = item
  if (item.session || !isNonEmptyUploadString(owner)) return
  const savedCheckpoints = listUploadCheckpoints(owner)
  if (!savedCheckpoints.length) return
  const fingerprint = checkpointFingerprint({ item, file, mimeType, owner })
  const checkpoint = savedCheckpoints.find(
    (saved) =>
      saved.fingerprint === fingerprint &&
      !state.isSessionInUse(saved.sessionId, item),
  )
  if (checkpoint) {
    item.session = {
      provider: 's3',
      sessionId: checkpoint.sessionId,
      partSize: checkpoint.partSize,
    }
    if (isUploadRequestId(checkpoint.requestId)) item.requestId = checkpoint.requestId
  }
}
