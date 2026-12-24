import { apiBlob, apiFetch } from '@/lib/api'
import {
  fingerprintUpload, getUploadOwner, listUploadCheckpoints, notifyCheckpointChange,
  removeUploadCheckpoint, S3_MULTIPART_THRESHOLD, saveUploadCheckpoint,
} from '@/lib/upload-checkpoints'

const GOOGLE_CHUNK_SIZE = 5 * 1024 * 1024 // A multiple of Drive's 256 KiB chunk unit.

type ResumableSession = { sessionId: string; provider: 'google_drive' | 's3'; partSize?: number }
type UploadAttempt = {
  file: File
  folderId: string | null
  targetAccountId: string | null
  owner: string | null
  session?: ResumableSession
  cancelRequested?: boolean
}
type UploadReply = { status: string; offset?: string | number; partSize?: number }

function uploadMimeType(file: File) {
  const imageExtension = /\.(heic|heif|avif)$/i.exec(file.name)?.[1].toLowerCase()
  return file.type || (imageExtension ? `image/${imageExtension}` : 'application/octet-stream')
}

function readOffset(reply: UploadReply, fileSize: number) {
  const rawOffset = reply.offset
  const offset = typeof rawOffset === 'string' && /^\d+$/.test(rawOffset) ? Number(rawOffset) : rawOffset
  if (reply.status !== 'uploading' || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= fileSize) {
    throw new Error('Invalid upload status or offset')
  }
  return offset
}

function checkOwner(owner: string | null) {
  if (owner !== getUploadOwner()) throw new Error('Upload account changed')
}

function sessionPath(action: 'status' | 'chunk', sessionId: string) {
  return `/uploads/resumable/${action}/${encodeURIComponent(sessionId)}`
}

async function abortSession(owner: string | null, sessionId: string) {
  checkOwner(owner)
  // DELETE may return 204; still use the authenticated request/refresh path.
  await apiBlob(`/uploads/resumable/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
  removeUploadCheckpoint(owner, sessionId)
}

async function uploadResumable(
  attempt: UploadAttempt,
  onProgress: (percent: number) => void,
  onMultipart: () => void,
  sessionInUse: (sessionId: string) => boolean,
) {
  const { file, folderId, targetAccountId, owner } = attempt
  const reportOffset = (offset: number) => onProgress(Math.min(99, Math.round(offset / file.size * 100)))
  const shouldStop = () => !!attempt.cancelRequested || getUploadOwner() !== owner
  const mimeType = uploadMimeType(file)
  const getFingerprint = () => owner && file.size > S3_MULTIPART_THRESHOLD
    ? fingerprintUpload(owner, file, mimeType, folderId, targetAccountId, shouldStop)
    : undefined

  checkOwner(owner)
  let fingerprint: string | undefined
  if (!attempt.session && file.size > S3_MULTIPART_THRESHOLD && listUploadCheckpoints(owner).length) {
    fingerprint = await getFingerprint()
    // Re-read after hashing: the user could have discarded the checkpoint meanwhile.
    const checkpoint = fingerprint && listUploadCheckpoints(owner).find(saved =>
      saved.fingerprint === fingerprint && saved.partSize < file.size && !sessionInUse(saved.sessionId),
    )
    if (checkpoint) attempt.session = { provider: 's3', sessionId: checkpoint.sessionId, partSize: checkpoint.partSize }
  }

  let offset = 0

  if (!attempt.session) {
    checkOwner(owner)
    const session = await apiFetch<ResumableSession>('/uploads/resumable/init', {
      method: 'POST',
      body: JSON.stringify({
        fileName: file.name,
        mimeType,
        sizeBytes: String(file.size),
        folderId: folderId || undefined,
        targetAccountId: targetAccountId || undefined,
      }),
    })
    if (typeof session.sessionId !== 'string' || !session.sessionId ||
        (session.provider !== 'google_drive' && session.provider !== 's3') ||
        (session.provider === 's3' && session.partSize !== undefined &&
          (!Number.isSafeInteger(session.partSize) || session.partSize <= 0 || session.partSize >= file.size))) {
      throw new Error('Invalid upload session')
    }
    attempt.session = session
    if (session.provider === 's3' && session.partSize) {
      onMultipart()
      fingerprint ??= await getFingerprint()
      if (owner && fingerprint && !shouldStop()) {
        saveUploadCheckpoint(owner, { fingerprint, sessionId: session.sessionId, partSize: session.partSize })
      }
    }
  } else {
    const { sessionId, provider, partSize } = attempt.session
    if (provider === 's3' && partSize) onMultipart()
    checkOwner(owner)
    const reply = await apiFetch<UploadReply>(sessionPath('status', sessionId))
    if (reply.status === 'completed') return true
    offset = readOffset(reply, file.size)
    if (provider === 's3' && partSize && (offset % partSize !== 0 || (reply.partSize !== undefined && reply.partSize !== partSize))) {
      throw new Error('Invalid S3 multipart status')
    }
    reportOffset(offset)
  }

  const { sessionId, provider, partSize } = attempt.session
  const chunkSize = provider === 'google_drive' ? GOOGLE_CHUNK_SIZE : partSize
  const wholeFile = chunkSize === undefined
  if (!file.size || (wholeFile && offset !== 0)) throw new Error('Invalid upload size or offset')

  while (!attempt.cancelRequested) {
    checkOwner(owner)
    const end = chunkSize === undefined ? file.size : Math.min(offset + chunkSize, file.size)
    const reply = await apiFetch<UploadReply>(sessionPath('chunk', sessionId), {
      method: 'PUT',
      headers: {
        'Content-Range': `bytes ${offset}-${end - 1}/${file.size}`,
        'Content-Type': 'application/octet-stream',
      },
      // File/Blob bodies can be replayed after auth refresh. The browser sets Content-Length.
      body: wholeFile ? file : file.slice(offset, end),
    })

    if (reply.status === 'completed') return true
    if (wholeFile) throw new Error('S3 upload did not complete')
    const nextOffset = readOffset(reply, file.size)
    if (provider === 's3'
      ? nextOffset !== end || (reply.partSize !== undefined && reply.partSize !== partSize)
      : nextOffset <= offset || nextOffset > end) throw new Error('Upload offset did not match the chunk')
    offset = nextOffset
    reportOffset(offset)
  }
  return false
}

export type UploadProgressStatus = 'uploading' | 'done' | 'error' | 'partial' | 'canceled'
export type UploadProgressFile = {
  preview?: File
  queued?: boolean
  name: string
  size: number
  percent: number
  status: Exclude<UploadProgressStatus, 'partial'> | 'canceling'
  canCancel?: boolean
}
export type UploadProgressState = { open: boolean; fileName: string; percent: number; status: UploadProgressStatus; files: UploadProgressFile[] }

export const initialUploadProgress: UploadProgressState = { open: false, fileName: '', percent: 0, status: 'uploading', files: [] }

type Batch = {
  owner: string | null
  progress: UploadProgressState
  failed: Map<number, UploadAttempt>
  running: Map<number, UploadAttempt>
}

export function createUploadActions(publish: (progress: UploadProgressState, owner: string | null) => void, onCommitted: () => void) {
  let current: Batch | undefined
  const running = new Set<UploadAttempt>()
  const discarding = new Set<string>()
  const sessionActive = (sessionId: string) => Array.from(running).some(attempt => attempt.session?.sessionId === sessionId)
  const sessionInUse = (sessionId: string) => discarding.has(sessionId) || sessionActive(sessionId)

  function updateFile(batch: Batch, index: number, change: Partial<Pick<UploadProgressFile, 'status' | 'percent' | 'canCancel' | 'queued'>>) {
    if (current !== batch || batch.owner !== getUploadOwner()) return
    const files = [...batch.progress.files]
    files[index] = { ...files[index], ...change }
    const working = files.some(file => file.status === 'uploading' || file.status === 'canceling')
    const done = files.filter(file => file.status === 'done').length
    const failed = files.some(file => file.status === 'error')
    const status = working ? 'uploading' : done === files.length ? 'done' : done ? 'partial' : failed ? 'error' : 'canceled'
    const average = Math.round(files.reduce((sum, file) => sum + file.percent, 0) / files.length)
    batch.progress = { ...batch.progress, files, status, percent: status === 'done' ? 100 : Math.min(99, average) }
    publish(batch.progress, batch.owner)
  }

  async function runUpload(batch: Batch, index: number, attempt: UploadAttempt) {
    running.add(attempt)
    batch.running.set(index, attempt)
    if (batch.progress.files[index].queued) updateFile(batch, index, { queued: false })
    try {
      const completed = await uploadResumable(
        attempt,
        percent => updateFile(batch, index, { percent }),
        () => updateFile(batch, index, { canCancel: true }),
        sessionInUse,
      ).catch(error => {
        if (!attempt.cancelRequested) throw error
        return false
      })
      if (!completed) {
        // Stop after the in-flight part before sending DELETE. If the final part
        // has already completed, that completion wins over cancellation.
        if (attempt.session) await abortSession(attempt.owner, attempt.session.sessionId)
        updateFile(batch, index, { status: 'canceled', canCancel: false })
        return false
      }
      if (attempt.session?.partSize) removeUploadCheckpoint(attempt.owner, attempt.session.sessionId)
      updateFile(batch, index, { percent: 100, status: 'done', canCancel: false })
      return true
    } catch {
      // Do not retain failed File handles for a closed or replaced batch.
      if (current === batch && batch.owner === getUploadOwner()) batch.failed.set(index, attempt)
      updateFile(batch, index, { status: 'error', canCancel: attempt.session?.provider === 's3' && !!attempt.session.partSize })
      return false
    } finally {
      attempt.cancelRequested = false
      batch.running.delete(index)
      running.delete(attempt)
      if (attempt.session?.partSize) notifyCheckpointChange()
    }
  }

  async function uploadFiles(files: File[], folderId: string | null, targetAccountId?: string | null) {
    if (!files.length) return
    current?.failed.clear()
    const batch: Batch = {
      owner: getUploadOwner(),
      progress: {
        open: true,
        fileName: files.length === 1 ? files[0].name : `${files.length} files`,
        percent: 0,
        status: 'uploading',
        files: files.map((file, index) => ({
          name: file.name, size: file.size, percent: 0, status: 'uploading', queued: index > 0,
          preview: /^image\/(jpeg|png|webp|gif|avif)$/i.test(file.type) ? file : undefined,
        })),
      },
      failed: new Map(),
      running: new Map(),
    }
    current = batch
    publish(batch.progress, batch.owner)

    let committed = false
    for (const [index, file] of files.entries()) {
      if (batch.owner !== getUploadOwner()) break
      if (await runUpload(batch, index, { file, folderId: folderId || null, targetAccountId: targetAccountId || null, owner: batch.owner })) committed = true
    }
    if (committed && batch.owner === getUploadOwner()) onCommitted()
  }

  async function retryFailedUpload(index: number) {
    const batch = current
    const attempt = batch?.failed.get(index)
    if (!batch || !attempt || batch.owner !== getUploadOwner()) return
    // Remove while active so double clicks can't send the same session twice.
    batch.failed.delete(index)
    updateFile(batch, index, { status: 'uploading' })
    if (await runUpload(batch, index, attempt) && batch.owner === getUploadOwner()) onCommitted()
  }

  async function cancelUpload(index: number) {
    const batch = current
    if (!batch || batch.owner !== getUploadOwner() || !batch.progress.files[index]?.canCancel) return
    const active = batch.running.get(index)
    if (active) {
      active.cancelRequested = true
      updateFile(batch, index, { status: 'canceling', canCancel: false })
      return
    }

    const failed = batch.failed.get(index)
    if (!failed?.session?.partSize || sessionInUse(failed.session.sessionId)) return
    const { sessionId } = failed.session
    batch.failed.delete(index)
    discarding.add(sessionId)
    updateFile(batch, index, { status: 'canceling', canCancel: false })
    try {
      await abortSession(batch.owner, sessionId)
      updateFile(batch, index, { status: 'canceled' })
    } catch {
      if (current === batch && batch.owner === getUploadOwner()) batch.failed.set(index, failed)
      updateFile(batch, index, { status: 'error', canCancel: true })
    } finally {
      discarding.delete(sessionId)
      notifyCheckpointChange()
    }
  }

  function getSavedUploadCount() {
    return listUploadCheckpoints(getUploadOwner()).filter(saved => !sessionActive(saved.sessionId)).length
  }

  async function discardSavedUploads() {
    const owner = getUploadOwner()
    const saved = listUploadCheckpoints(owner).filter(entry => !sessionInUse(entry.sessionId))
    for (const { sessionId } of saved) discarding.add(sessionId)
    let discarded = true
    for (const { sessionId } of saved) {
      try {
        await abortSession(owner, sessionId)
      } catch {
        discarded = false
      } finally {
        discarding.delete(sessionId)
      }
    }
    return discarded
  }

  function dismissUploadProgress() {
    if (!current) return
    const batch = current
    current = undefined
    batch.failed.clear()
    const files = batch.progress.files.map(file => ({ ...file, preview: undefined }))
    publish({ ...batch.progress, open: false, files }, batch.owner)
  }

  return { uploadFiles, retryFailedUpload, cancelUpload, dismissUploadProgress, getSavedUploadCount, discardSavedUploads }
}
