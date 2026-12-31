import { onSessionChange } from '@/lib/auth'
import type { ResumableSession, UploadIdentityConflict } from '@/lib/resumable-upload-transport'
import { getUploadOwner, MILLISECONDS_PER_SECOND, type UploadIdentity } from '@/lib/upload-checkpoints'

const COMPLETE_PERCENT = 100
const MAX_INCOMPLETE_PERCENT = COMPLETE_PERCENT - 1
const PROGRESS_PUBLISH_INTERVAL_MS = 125

export type UploadAttempt = {
  file?: File
  identity: UploadIdentity
  requestId: string
  initFingerprint?: string
  initRequestFresh?: boolean
  initRetiredRequestId?: string
  initUncertain?: boolean
  folderId: string | null
  targetAccountId: string | null
  owner: string | null
  session?: ResumableSession
  controller?: AbortController
  cancelRequested: boolean
  committed: boolean
  bytes: number
  sampleBytes: number
  sampleTime: number
  mode: 'upload' | 'cancel'
  resolve?: () => void
  work?: Promise<void>
}

export type UploadProgressStatus = 'uploading' | 'done' | 'error' | 'partial' | 'canceled' | 'cancel_pending'
export type UploadProgressFile = {
  preview?: File
  queued?: boolean
  name: string
  size: number
  percent: number
  status: Exclude<UploadProgressStatus, 'partial'> | 'preparing' | 'retrying' | 'finalizing' | 'canceling' | 'cancel_failed'
  canCancel?: boolean
  canRetry?: boolean
  errorCode?: UploadIdentityConflict
  bytesPerSecond?: number
}
export type UploadProgressState = { open: boolean; fileName: string; percent: number; status: UploadProgressStatus; files: UploadProgressFile[] }
export type PublishUpload = (progress: UploadProgressState, owner: string | null) => void

export const initialUploadProgress: UploadProgressState = { open: false, fileName: '', percent: 0, status: 'uploading', files: [] }

export type Batch = {
  owner: string | null
  open: boolean
  files: UploadProgressFile[]
  totalBytes: number
  bytes: number
  counts: Map<UploadProgressFile['status'], number>
  pendingCount: number
  pendingDigests: Map<string, Set<number>>
  publishTimer?: ReturnType<typeof setTimeout>
  items: UploadAttempt[]
  queue: Set<number>
  running: Map<number, UploadAttempt>
  abandoned: boolean
  unwatch?: () => void
}
export type UploadPosition = { batch: Batch; index: number }
export type UploadJob = UploadPosition & { item: UploadAttempt }

export function createBatch(owner: string | null): Batch {
  return {
    owner, open: false, files: [], items: [], counts: new Map(), totalBytes: 0, bytes: 0, pendingCount: 0,
    pendingDigests: new Map(), queue: new Set(), running: new Map(), abandoned: false,
  }
}

export function getUploadEntry<T>(entries: T[], index: number): T {
  const entry = entries.at(index)
  if (entry === undefined) throw new Error('Missing upload batch entry')
  return entry
}

export function isPending(file: UploadProgressFile) {
  return file.queued === true || file.status === 'preparing' || file.status === 'uploading' || file.status === 'retrying' ||
    file.status === 'finalizing' || file.status === 'canceling'
}

function batchStatus({ counts, files, pendingCount }: Batch): UploadProgressStatus {
  if (pendingCount > 0) return 'uploading'
  const done = counts.get('done') ?? 0
  if (done === files.length) return 'done'
  if (done > 0) return 'partial'
  if ((counts.get('error') ?? 0) + (counts.get('cancel_failed') ?? 0) > 0) return 'error'
  return (counts.get('cancel_pending') ?? 0) > 0 ? 'cancel_pending' : 'canceled'
}

function changeStatusCount(batch: Batch, { status, delta }: { status: UploadProgressFile['status']; delta: number }) {
  batch.counts.set(status, (batch.counts.get(status) ?? 0) + delta)
}

function changePending({ batch, index }: UploadPosition, pending: boolean) {
  const digest = getUploadEntry(batch.items, index).identity.sha256
  const indices = batch.pendingDigests.get(digest)
  if (pending) {
    batch.pendingCount++
    if (indices) indices.add(index)
    else batch.pendingDigests.set(digest, new Set([index]))
  } else {
    batch.pendingCount--
    indices?.delete(index)
    if (indices?.size === 0) batch.pendingDigests.delete(digest)
  }
}

function sampleSpeed(item: UploadAttempt, measureSpeed: boolean) {
  const now = Date.now()
  const elapsed = now - item.sampleTime
  const delta = item.bytes - item.sampleBytes
  if (!measureSpeed || elapsed > 0) {
    item.sampleBytes = item.bytes
    item.sampleTime = now
  }
  return measureSpeed && elapsed > 0 && delta >= 0 ? delta * MILLISECONDS_PER_SECOND / elapsed : undefined
}

export function watchUploadOwner(changed: () => void) {
  const off = onSessionChange(changed)
  if (typeof window !== 'undefined') window.addEventListener('storage', changed)
  return () => {
    off()
    if (typeof window !== 'undefined') window.removeEventListener('storage', changed)
  }
}

export function resolveUploadWork(item: UploadAttempt) {
  item.resolve?.()
  item.resolve = undefined
  item.work = undefined
}

export function stopWatchingIfIdle(batch: Batch) {
  if (batch.queue.size || batch.running.size) return
  batch.unwatch?.()
  batch.unwatch = undefined
}

export class UploadState {
  current?: Batch
  readonly discarding = new Set<string>()
  private readonly publish: PublishUpload
  private readonly onCommitted: () => void

  constructor(publish: PublishUpload, onCommitted: () => void) {
    this.publish = publish
    this.onCommitted = onCommitted
  }

  isCurrent(batch: Batch) {
    return this.current === batch && !batch.abandoned && batch.owner === getUploadOwner()
  }

  activeBatch() {
    const batch = this.current
    return batch && this.isCurrent(batch) ? batch : undefined
  }

  private publishProgress(batch: Batch) {
    if (batch.publishTimer !== undefined) clearTimeout(batch.publishTimer)
    batch.publishTimer = undefined
    if (!this.isCurrent(batch)) return
    const status = batchStatus(batch)
    const percent = batch.totalBytes ? Math.round(batch.bytes / batch.totalBytes * COMPLETE_PERCENT) : 0
    // WHY: Never mutate published React snapshots. Copy once per publication, not per byte sample.
    this.publish({
      open: batch.open, files: [...batch.files], status,
      fileName: batch.files.length === 1 ? batch.files[0].name : `${batch.files.length} files`,
      percent: status === 'done' ? COMPLETE_PERCENT : Math.min(MAX_INCOMPLETE_PERCENT, percent),
    }, batch.owner)
  }

  appendFiles(batch: Batch, files: UploadProgressFile[]) {
    batch.open = true
    for (const file of files) {
      const index = batch.files.length
      batch.files.push(file)
      batch.totalBytes += file.size
      changeStatusCount(batch, { status: file.status, delta: 1 })
      if (isPending(file)) changePending({ batch, index }, true)
    }
    this.publishProgress(batch)
  }

  findPendingMatch(digest: string) {
    const batch = this.activeBatch()
    const index = batch?.pendingDigests.get(digest)?.values().next().value
    return batch && index !== undefined ? batch.files.at(index)?.name : undefined
  }

  private scheduleProgress(batch: Batch) {
    batch.publishTimer ??= setTimeout(() => this.publishProgress(batch), PROGRESS_PUBLISH_INTERVAL_MS)
  }

  updateFile(position: UploadPosition, change: Partial<UploadProgressFile>) {
    this.updateProgress(position, { change, coalesce: false })
  }

  private updateProgress({ batch, index }: UploadPosition, { change, coalesce }: { change: Partial<UploadProgressFile>; coalesce: boolean }) {
    if (!this.isCurrent(batch)) return
    const previous = getUploadEntry(batch.files, index)
    if (Object.entries(change).every(([key, value]) => Reflect.get(previous, key) === value)) return
    const next = { ...previous, ...change }
    batch.files.splice(index, 1, next)
    if (next.status !== previous.status) {
      changeStatusCount(batch, { status: previous.status, delta: -1 })
      changeStatusCount(batch, { status: next.status, delta: 1 })
    }
    const pending = isPending(next)
    if (pending !== isPending(previous)) changePending({ batch, index }, pending)
    if (!coalesce) this.publishProgress(batch)
    else this.scheduleProgress(batch)
  }

  setBytes({ batch, index, item }: UploadJob, { value, measureSpeed = false, finalizing = false }: { value: number; measureSpeed?: boolean; finalizing?: boolean }) {
    if (!this.isCurrent(batch)) return
    const { size } = getUploadEntry(batch.files, index)
    const bytes = Math.max(0, Math.min(size, value))
    const delta = bytes - item.bytes
    batch.bytes += delta
    item.bytes = bytes
    const change = {
      percent: size ? Math.min(MAX_INCOMPLETE_PERCENT, Math.round(item.bytes / size * COMPLETE_PERCENT)) : 0,
      bytesPerSecond: sampleSpeed(item, measureSpeed),
      ...(finalizing ? { status: 'finalizing' as const } : {}),
    }
    this.updateProgress({ batch, index }, { change, coalesce: !finalizing })
    if (delta !== 0 && !finalizing) this.scheduleProgress(batch)
  }

  isSessionInUse(sessionId: string, except?: UploadAttempt) {
    if (this.discarding.has(sessionId)) return true
    const batch = this.current
    return batch?.items.some((item, index) =>
      item !== except && item.session?.sessionId === sessionId && isPending(getUploadEntry(batch.files, index)),
    ) ?? false
  }

  abandon(batch: Batch) {
    if (batch.abandoned) return
    batch.abandoned = true
    if (batch.publishTimer !== undefined) clearTimeout(batch.publishTimer)
    batch.unwatch?.()
    batch.unwatch = undefined
    for (const item of batch.items) {
      item.controller?.abort()
      resolveUploadWork(item)
      item.file = undefined
    }
    batch.queue.clear()
    if (this.current === batch) {
      this.current = undefined
      this.publish(initialUploadProgress, getUploadOwner())
    }
  }

  watchOwner(batch: Batch) {
    if (batch.unwatch) return
    batch.unwatch = watchUploadOwner(() => {
      if (batch.owner !== getUploadOwner()) this.abandon(batch)
    })
  }

  finish(job: UploadJob, result: 'completed' | 'canceled') {
    const { item, batch, index } = job
    if (!this.isCurrent(batch)) return
    const file = getUploadEntry(batch.files, index)
    item.file = undefined
    if (result === 'completed') {
      batch.bytes += file.size - item.bytes
      item.bytes = file.size
    }
    this.updateFile(job, {
      status: result === 'completed' ? 'done' : 'canceled', percent: result === 'completed' ? COMPLETE_PERCENT : file.percent,
      canCancel: false, queued: false, bytesPerSecond: undefined,
    })
    if (result === 'completed' && !item.committed && this.isCurrent(batch)) {
      item.committed = true
      this.onCommitted()
    }
  }

  dismiss() {
    const batch = this.activeBatch()
    if (!batch) return
    if (!batch.pendingCount) return this.abandon(batch)
    batch.open = false
    batch.files = batch.files.map(file => file.preview ? { ...file, preview: undefined } : file)
    this.publishProgress(batch)
  }
}
