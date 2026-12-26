import { runUploadJob } from '@/lib/resumable-upload-runner'
import {
  type Batch, getUploadEntry, initialUploadProgress, resolveUploadWork, stopWatchingIfIdle,
  type UploadAttempt, type UploadJob, type UploadProgressFile, type UploadState,
} from '@/lib/resumable-upload-state'
import { getUploadOwner, isNonEmptyUploadString, type UploadIdentity } from '@/lib/upload-checkpoints'

const MAX_CONCURRENT_UPLOADS = 3
const CANCEL_ALL_TIMEOUT_MS = 10_000

type UploadDestination = { folderId: string | null; targetAccountId?: string | null }
export type UploadFilesOptions = UploadDestination & { files: File[]; identities: UploadIdentity[] }

function pump(state: UploadState, batch: Batch) {
  if (!state.isCurrent(batch)) return
  while (batch.running.size < MAX_CONCURRENT_UPLOADS && batch.queue.length) {
    const index = batch.queue.shift()
    if (index === undefined) break
    const item = getUploadEntry(batch.items, index)
    const job = { batch, index, item }
    batch.running.set(index, item)
    item.controller = new AbortController()
    item.sampleBytes = item.bytes
    item.sampleTime = Date.now()
    state.updateFile(job, { queued: false, status: item.mode === 'cancel' ? 'canceling' : 'preparing' })
    void runUploadJob(state, job).finally(() => {
      batch.running.delete(index)
      item.controller = undefined
      resolveUploadWork(item)
      pump(state, batch)
      stopWatchingIfIdle(batch)
    })
  }
}

function enqueue(state: UploadState, { batch, index, item, mode }: UploadJob & { mode: UploadAttempt['mode'] }) {
  item.mode = mode
  item.cancelRequested = mode === 'cancel'
  const promise = new Promise<void>(resolve => { item.resolve = resolve })
  item.work = promise
  batch.queue.push(index)
  state.watchOwner(batch)
  return promise
}

function createAttempt(
  file: File,
  { owner, folderId, targetAccountId, identity }: UploadDestination & Pick<UploadAttempt, 'owner' | 'identity'>,
): UploadAttempt {
  return {
    file, owner, identity: { ...identity },
    folderId: isNonEmptyUploadString(folderId) ? folderId : null,
    targetAccountId: isNonEmptyUploadString(targetAccountId) ? targetAccountId : null,
    cancelRequested: false, committed: false,
    bytes: 0, sampleBytes: 0, sampleTime: Date.now(), mode: 'upload',
  }
}

function appendProgress(batch: Batch, files: File[]) {
  const progressFiles: UploadProgressFile[] = files.map(file => ({
    name: file.name, size: file.size, percent: 0, status: 'preparing', queued: true, canCancel: true,
    preview: /^image\/(jpeg|png|webp|gif|avif)$/i.test(file.type) ? file : undefined,
  }))
  const allFiles = [...batch.progress.files, ...progressFiles]
  batch.progress = {
    ...batch.progress, open: true, fileName: allFiles.length === 1 ? allFiles[0].name : `${allFiles.length} files`,
    files: allFiles, status: 'uploading',
  }
}

export async function queueUploads(state: UploadState, { files, identities, folderId, targetAccountId }: UploadFilesOptions) {
  if (identities.length !== files.length) throw new Error('Upload identities must align with files')
  if (!files.length) return
  const owner = getUploadOwner()
  const items = files.map((file, index) => createAttempt(file, {
    folderId, targetAccountId, owner, identity: getUploadEntry(identities, index),
  }))
  if (state.current && state.current.owner !== owner) state.abandon(state.current)
  const batch: Batch = state.current ?? {
    owner, progress: { ...initialUploadProgress, files: [] }, items: [], queue: [], running: new Map(), abandoned: false,
  }
  state.current = batch
  const first = batch.items.length
  batch.items.push(...items)
  appendProgress(batch, files)
  const promises = items.map((item, index) => enqueue(state, { batch, index: first + index, mode: 'upload', item }))
  // WHY: Appending changes the byte-weighted denominator before a transfer starts.
  state.updateFile({ batch, index: first }, {})
  pump(state, batch)
  await Promise.all(promises)
}

function isFailed(file: UploadProgressFile) {
  return file.status === 'error' || file.status === 'cancel_failed'
}

function isRetryable(file: UploadProgressFile) {
  return isFailed(file) && file.canRetry !== false
}

function selectJob(state: UploadState, index: number) {
  const batch = state.activeBatch()
  if (!batch || !Number.isInteger(index) || index < 0) return undefined
  const file = batch.progress.files.at(index)
  const item = batch.items.at(index)
  return file && item ? { batch, index, item, file } : undefined
}

function requeue(state: UploadState, { job, mode }: { job: UploadJob; mode: UploadAttempt['mode'] }) {
  const promise = enqueue(state, { ...job, mode })
  state.updateFile(job, { status: mode === 'cancel' ? 'canceling' : 'preparing', queued: true, canCancel: mode === 'upload' })
  pump(state, job.batch)
  return promise
}

export async function retryFailedUpload(state: UploadState, index: number) {
  const job = selectJob(state, index)
  if (!job || !isRetryable(job.file)) return
  if (job.batch.running.has(index)) {
    await job.item.work
    return await retryFailedUpload(state, index)
  }
  await requeue(state, { job, mode: job.file.status === 'cancel_failed' ? 'cancel' : 'upload' })
}

export async function retryFailedUploads(state: UploadState) {
  const batch = state.activeBatch()
  if (!batch) return
  await Promise.all(batch.progress.files.flatMap((file, index) => isRetryable(file) ? [retryFailedUpload(state, index)] : []))
}

function abortRunningUpload(state: UploadState, job: UploadJob) {
  const { item } = job
  item.cancelRequested = true
  item.controller?.abort()
  state.updateFile(job, { status: 'canceling', canCancel: false, bytesPerSecond: undefined })
}

function cancelQueuedUpload(state: UploadState, { job, queuedAt }: { job: UploadJob; queuedAt: number }) {
  const { batch, item } = job
  item.cancelRequested = true
  if (item.session) {
    item.mode = 'cancel'
    state.updateFile(job, { status: 'canceling', canCancel: false })
  } else {
    batch.queue.splice(queuedAt, 1)
    state.finish(job, 'canceled')
    resolveUploadWork(item)
    stopWatchingIfIdle(batch)
  }
}

export async function cancelUpload(state: UploadState, index: number) {
  const job = selectJob(state, index)
  if (job?.file.canCancel !== true) return
  const { batch, item, file } = job
  if (batch.running.has(index)) {
    if (isFailed(file)) {
      await item.work
      return await cancelUpload(state, index)
    }
    abortRunningUpload(state, job)
    return
  }
  const queuedAt = batch.queue.indexOf(index)
  if (queuedAt !== -1) cancelQueuedUpload(state, { job, queuedAt })
  else if (item.session) await requeue(state, { job, mode: 'cancel' })
}

export async function cancelAllUploads(state: UploadState) {
  const batch = state.activeBatch()
  if (!batch) return
  // WHY: Logout waits for already-canceling work too, but an unresponsive init cannot block it forever.
  // WHY: The owner-change guard stops all further requests after timeout and logout.
  const inFlight = batch.items.map(item => item.work).filter(work => work !== undefined)
  const requests = batch.progress.files.flatMap((file, index) =>
    file.canCancel === true && file.status !== 'cancel_pending' ? [cancelUpload(state, index)] : [],
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all([...inFlight, ...requests]),
      new Promise<void>(resolve => { timer = setTimeout(resolve, CANCEL_ALL_TIMEOUT_MS) }),
    ])
  } finally { if (timer !== undefined) clearTimeout(timer) }
}
