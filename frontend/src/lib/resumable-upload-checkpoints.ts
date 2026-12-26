import type { UploadJob, UploadState } from '@/lib/resumable-upload-state'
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
  getUploadOwner,
  isNonEmptyUploadString,
  listUploadCheckpoints,
  removeUploadCheckpoint,
  S3_MULTIPART_THRESHOLD,
  saveUploadCheckpoint,
} from '@/lib/upload-checkpoints'

type CheckpointFile = { file: File; mimeType: string }

export function canRestoreSession(
  owner: string | null,
  { session, file }: { session: UploadJob['item']['session']; file: File },
): owner is string {
  return (
    !session &&
    isNonEmptyUploadString(owner) &&
    file.size > S3_MULTIPART_THRESHOLD &&
    listUploadCheckpoints(owner).length > 0
  )
}

async function editCheckpoint({ owner, signal }: UploadRequest, edit: () => void) {
  const name = `9drive:upload-checkpoints:${encodeURIComponent(owner ?? '')}`
  await withLock({ name, signal }, () => {
    checkOwner(owner)
    checkSignal(signal)
    edit()
    return Promise.resolve()
  })
}

export function startCheckpoint(
  state: UploadState,
  { job, file, mimeType }: CheckpointFile & { job: UploadJob },
) {
  const { batch, item } = job
  const { session, owner } = item
  const partSize = session?.partSize
  if (!isNonEmptyUploadString(owner) || !session || !hasPartSize(partSize) || item.hashTask) return
  const controller = new AbortController()
  item.hashController = controller
  const task = (async () => {
    const shouldStop = () => item.cancelRequested || item.finished || !state.isCurrent(batch)
    const fingerprint =
      item.fingerprint ??
      (await fingerprintUpload({
        owner,
        file,
        mimeType,
        folderId: item.folderId,
        targetAccountId: item.targetAccountId,
        shouldStop,
        signal: controller.signal,
      }))
    if (!isNonEmptyUploadString(fingerprint) || controller.signal.aborted || shouldStop()) return
    item.fingerprint = fingerprint
    await editCheckpoint({ owner, signal: controller.signal }, () => {
      if (!shouldStop() && item.session === session) {
        saveUploadCheckpoint(owner, { fingerprint, sessionId: session.sessionId, partSize })
      }
    })
  })()
    .catch(() => {
      /* WHY: A checkpoint is optional; the live transfer can continue. */
    })
    .finally(() => {
      if (item.hashTask === task) item.hashTask = undefined
      if (item.hashController === controller) item.hashController = undefined
    })
  item.hashTask = task
}

export async function removeCheckpoint({ owner, sessionId, signal }: SessionRequest) {
  try {
    await editCheckpoint({ owner, signal }, () => removeUploadCheckpoint(owner, sessionId))
  } catch {
    // WHY: The server outcome is authoritative; if locking fails, try local cleanup without changing accounts.
    checkOwner(owner)
    checkSignal(signal)
    removeUploadCheckpoint(owner, sessionId)
  }
}

export async function restoreSession(
  state: UploadState,
  input: CheckpointFile & {
    job: UploadJob
    owner: string
    signal: AbortSignal
    assertUpload: () => void
  },
) {
  const {
    job: { item },
    owner,
    file,
    mimeType,
    signal,
    assertUpload,
  } = input
  const fingerprint = await fingerprintUpload({
    owner,
    file,
    mimeType,
    folderId: item.folderId,
    targetAccountId: item.targetAccountId,
    shouldStop: () => getUploadOwner() !== owner,
    signal,
  })
  item.fingerprint = fingerprint
  assertUpload()
  if (!isNonEmptyUploadString(fingerprint)) return
  const checkpoint = listUploadCheckpoints(owner).find(
    (saved) =>
      saved.fingerprint === fingerprint &&
      saved.partSize < file.size &&
      !state.isSessionInUse(saved.sessionId, item),
  )
  if (checkpoint)
    item.session = {
      provider: 's3',
      sessionId: checkpoint.sessionId,
      partSize: checkpoint.partSize,
    }
}
