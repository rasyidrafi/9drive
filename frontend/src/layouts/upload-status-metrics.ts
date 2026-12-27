import type { UploadProgressFile, UploadProgressStatus } from '@/context/UploadContext'
import {
  COMPLETE_PERCENT,
  formatEta,
  formatSpeed,
  getAnnouncementText,
  joinProgressText,
  statusMarker,
  type UploadProgressSnapshot,
  uploadTitle,
} from '@/layouts/upload-status-format'

export type UploadRowItem = { key: string; position: number; file: UploadProgressFile }

type UploadCounts = {
  done: number
  errorCount: number
  conflictCount: number
  cancelFailedCount: number
  cancelPendingCount: number
  canceledCount: number
  queuedCount: number
  cancellableCount: number
}

type UploadTraffic = {
  totalBytesPerSecond: number
  remainingBytes: number
  anyPreparing: boolean
}

type UploadRows = { rows: UploadRowItem[]; occurrences: Map<string, number> }
export type UploadMetrics = UploadCounts &
  UploadTraffic & {
    signature: string
    count: number
    failedCount: number
    speedText: string | null
    overallEta: string | null
    overallIndeterminate: boolean
    transferText: string
    metaText: string
    title: string
    rows: UploadRowItem[]
  }

function addUploadRow({ rows, occurrences }: UploadRows, file: UploadProgressFile) {
  const base = JSON.stringify([file.name, file.size])
  const occurrence = occurrences.get(base) ?? 0
  occurrences.set(base, occurrence + 1)
  const key = occurrence === 0 ? base : `${base}#${occurrence}`
  rows.push({ key, position: rows.length, file })
}

export function deriveUploadRows(files: UploadProgressFile[]) {
  const state: UploadRows = { rows: [], occurrences: new Map() }
  for (const file of files) addUploadRow(state, file)
  return state.rows
}

function countFile(counts: UploadCounts, file: UploadProgressFile) {
  if (file.status === 'done') counts.done += 1
  if (file.status === 'error') counts.errorCount += 1
  if (file.canRetry === false) counts.conflictCount += 1
  if (file.status === 'cancel_failed') counts.cancelFailedCount += 1
  if (file.status === 'cancel_pending') counts.cancelPendingCount += 1
  if (file.status === 'canceled') counts.canceledCount += 1
  if (file.queued === true) counts.queuedCount += 1
  if (file.canCancel === true && file.status !== 'cancel_pending') counts.cancellableCount += 1
}

function fileBytesPerSecond(file: UploadProgressFile) {
  if (file.status !== 'uploading' && file.status !== 'retrying') return 0
  const { bytesPerSecond } = file
  return bytesPerSecond !== undefined && bytesPerSecond > 0 ? bytesPerSecond : 0
}

function addFileTraffic(traffic: UploadTraffic, file: UploadProgressFile) {
  const bytesPerSecond = fileBytesPerSecond(file)
  traffic.totalBytesPerSecond += bytesPerSecond
  if (file.status === 'preparing') {
    traffic.anyPreparing = true
    traffic.remainingBytes += file.size
  }
  if (bytesPerSecond > 0) {
    traffic.remainingBytes += (file.size * (COMPLETE_PERCENT - file.percent)) / COMPLETE_PERCENT
  }
  if (file.queued === true && file.status !== 'preparing') traffic.remainingBytes += file.size
}

function collectFileMetrics(files: UploadProgressFile[]) {
  const counts: UploadCounts = {
    done: 0,
    errorCount: 0,
    conflictCount: 0,
    cancelFailedCount: 0,
    cancelPendingCount: 0,
    canceledCount: 0,
    queuedCount: 0,
    cancellableCount: 0,
  }
  const rows: UploadRows = { rows: [], occurrences: new Map() }
  let signature = ''
  const traffic: UploadTraffic = { totalBytesPerSecond: 0, remainingBytes: 0, anyPreparing: false }
  // WHY: Frequent progress ticks should only scan the upload list once.
  for (const file of files) {
    countFile(counts, file)
    signature += statusMarker(file.status)
    addFileTraffic(traffic, file)
    addUploadRow(rows, file)
  }
  return { counts, signature, traffic, rows: rows.rows }
}

export function describeUploadTransition({ metrics, status, previous }: {
  metrics: UploadMetrics
  status: UploadProgressStatus
  previous: UploadProgressSnapshot | null
}) {
  if (!previous || (previous.overall === status && previous.signature === metrics.signature)) return null
  let transitionFailedName: string | null = null
  let transitionCancelFailedName: string | null = null
  for (const { file, position } of metrics.rows) {
    if (previous.signature.charAt(position) === metrics.signature.charAt(position)) continue
    if (file.status === 'error') transitionFailedName ??= file.name
    if (file.status === 'cancel_failed') transitionCancelFailedName ??= file.name
  }
  return getAnnouncementText({ ...metrics, status, previous, transitionFailedName, transitionCancelFailedName })
}

function buildMetaText(options: { counts: UploadCounts; count: number; active: boolean }) {
  const { counts, count, active } = options
  const parts: string[] = []
  if (active || counts.done > 0) parts.push(`${counts.done} of ${count} uploaded`)
  if (counts.errorCount > 0) parts.push(`${counts.errorCount} failed`)
  if (counts.cancelFailedCount > 0) parts.push(`${counts.cancelFailedCount} cancel failed`)
  if (counts.cancelPendingCount > 0) parts.push(`${counts.cancelPendingCount} cancellation pending`)
  if (counts.canceledCount > 0) parts.push(`${counts.canceledCount} canceled`)
  if (counts.queuedCount > 0) parts.push(`${counts.queuedCount} queued`)
  return parts.join(' · ')
}

export function deriveUploadMetrics(options: {
  files: UploadProgressFile[]
  status: UploadProgressStatus
  percent: number
}): UploadMetrics {
  const { files, status, percent } = options
  const { counts, signature, traffic, rows } = collectFileMetrics(files)
  const count = files.length
  const active = status === 'uploading'
  const failedCount = counts.errorCount + counts.cancelFailedCount - counts.conflictCount
  const speedText = formatSpeed(traffic.totalBytesPerSecond)
  const overallEta =
    active && traffic.totalBytesPerSecond > 0 && traffic.remainingBytes > 0
      ? formatEta(traffic.remainingBytes / traffic.totalBytesPerSecond)
      : null
  const transferText = joinProgressText([speedText, overallEta])
  const metaText = buildMetaText({ counts, count, active })
  const overallIndeterminate = active && percent === 0 && traffic.anyPreparing
  const title = uploadTitle({ status, count, done: counts.done })
  return {
    ...counts,
    ...traffic,
    signature,
    count,
    failedCount,
    speedText,
    overallEta,
    overallIndeterminate,
    transferText,
    metaText,
    title,
    rows,
  }
}
