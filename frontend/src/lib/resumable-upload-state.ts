import { onSessionChange } from '@/lib/auth'
import type { ResumableSession, UploadIdentityConflict } from '@/lib/resumable-upload-transport'
import { getUploadOwner, MILLISECONDS_PER_SECOND, type UploadIdentity } from '@/lib/upload-checkpoints'

const COMPLETE_PERCENT = 100
const MAX_INCOMPLETE_PERCENT = COMPLETE_PERCENT - 1

export type UploadAttempt = {
  file?: File
  identity: UploadIdentity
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
  progress: UploadProgressState
  items: UploadAttempt[]
  queue: number[]
  running: Map<number, UploadAttempt>
  abandoned: boolean
  unwatch?: () => void
}
export type UploadPosition = { batch: Batch; index: number }
export type UploadJob = UploadPosition & { item: UploadAttempt }

export function getUploadEntry<T>(entries: T[], index: number): T {
  const entry = entries.at(index)
  if (entry === undefined) throw new Error('Missing upload batch entry')
  return entry
}

export function isPending(file: UploadProgressFile) {
  return file.queued === true || file.status === 'preparing' || file.status === 'uploading' || file.status === 'retrying' ||
    file.status === 'finalizing' || file.status === 'canceling'
}

function batchStatus(files: UploadProgressFile[]): UploadProgressStatus {
  if (files.some(isPending)) return 'uploading'
  const done = files.filter(file => file.status === 'done').length
  if (done === files.length) return 'done'
  if (done > 0) return 'partial'
  if (files.some(file => file.status === 'error' || file.status === 'cancel_failed')) return 'error'
  return files.some(file => file.status === 'cancel_pending') ? 'cancel_pending' : 'canceled'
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
  if (batch.queue.length || batch.running.size) return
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

  updateFile({ batch, index }: UploadPosition, change: Partial<UploadProgressFile>) {
    if (!this.isCurrent(batch)) return
    const files = [...batch.progress.files]
    files.splice(index, 1, { ...getUploadEntry(files, index), ...change })
    const status = batchStatus(files)
    const total = files.reduce((sum, file) => sum + file.size, 0)
    const bytes = batch.items.reduce((sum, item) => sum + item.bytes, 0)
    const percent = total ? Math.round(bytes / total * COMPLETE_PERCENT) : 0
    batch.progress = { ...batch.progress, files, status, percent: status === 'done' ? COMPLETE_PERCENT : Math.min(MAX_INCOMPLETE_PERCENT, percent) }
    this.publish(batch.progress, batch.owner)
  }

  setBytes({ batch, index, item }: UploadJob, { value, measureSpeed = false }: { value: number; measureSpeed?: boolean }) {
    if (!this.isCurrent(batch)) return
    const { size } = getUploadEntry(batch.progress.files, index)
    item.bytes = Math.max(0, Math.min(size, value))
    let bytesPerSecond: number | undefined
    const now = Date.now()
    if (measureSpeed && now > item.sampleTime && item.bytes >= item.sampleBytes) {
      bytesPerSecond = (item.bytes - item.sampleBytes) * MILLISECONDS_PER_SECOND / (now - item.sampleTime)
    }
    if (!measureSpeed || now > item.sampleTime) {
      item.sampleBytes = item.bytes
      item.sampleTime = now
    }
    this.updateFile({ batch, index }, { percent: size ? Math.min(MAX_INCOMPLETE_PERCENT, Math.round(item.bytes / size * COMPLETE_PERCENT)) : 0, bytesPerSecond })
  }

  isSessionInUse(sessionId: string, except?: UploadAttempt) {
    if (this.discarding.has(sessionId)) return true
    const batch = this.current
    return batch?.items.some((item, index) =>
      item !== except && item.session?.sessionId === sessionId && isPending(getUploadEntry(batch.progress.files, index)),
    ) ?? false
  }

  abandon(batch: Batch) {
    if (batch.abandoned) return
    batch.abandoned = true
    batch.unwatch?.()
    batch.unwatch = undefined
    for (const item of batch.items) {
      item.controller?.abort()
      resolveUploadWork(item)
      item.file = undefined
    }
    batch.queue.length = 0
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
    const file = getUploadEntry(batch.progress.files, index)
    item.file = undefined
    if (result === 'completed') item.bytes = file.size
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
    if (batch.progress.status !== 'uploading') return this.abandon(batch)
    const files = batch.progress.files.map(file => ({ ...file, preview: undefined }))
    batch.progress = { ...batch.progress, open: false, files }
    this.publish(batch.progress, batch.owner)
  }
}
