import type { UploadProgressFile, UploadProgressStatus } from '@/context/UploadContext'
import { formatBytes } from '@/lib/api'

export const COMPLETE_PERCENT = 100
const PROCESSING_PERCENT = 99
const SECONDS_PER_HOUR = 3_600
const SECONDS_PER_MINUTE = 60

export type UploadProgressSnapshot = { overall: UploadProgressStatus; signature: string }

export type UploadAnnouncementInput = {
  previous: UploadProgressSnapshot | null
  status: UploadProgressStatus
  count: number
  done: number
  errorCount: number
  cancelFailedCount: number
  cancelPendingCount: number
  transitionFailedName: string | null
  transitionCancelFailedName: string | null
}

const FILE_STATUS_LABELS = new Map<UploadProgressFile['status'], string>([
  ['preparing', 'Preparing…'],
  ['retrying', 'Retrying…'],
  ['finalizing', 'Finalizing…'],
  ['error', 'Failed'],
  ['cancel_pending', 'Cancellation pending on storage'],
  ['cancel_failed', 'Cancel failed'],
  ['done', 'Uploaded'],
  ['canceled', 'Canceled'],
  ['canceling', 'Canceling…'],
  ['uploading', 'Uploading'],
])

export function formatSpeed(bytesPerSecond: number | undefined) {
  return bytesPerSecond !== undefined && bytesPerSecond > 0
    ? `${formatBytes(bytesPerSecond)}/s`
    : null
}

export function formatEta(seconds: number) {
  const total = Math.max(1, Math.round(seconds))
  const hours = Math.floor(total / SECONDS_PER_HOUR)
  const minutes = Math.floor((total % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)
  const rest = total % SECONDS_PER_MINUTE
  if (hours > 0) return `~${hours}h ${minutes}m left`
  if (minutes > 0) return rest !== 0 ? `~${minutes}m ${rest}s left` : `~${minutes}m left`
  return `~${rest}s left`
}

export function joinProgressText(parts: (string | null)[]) {
  return parts.filter((part): part is string => part !== null && part !== '').join(' · ')
}

const uploadErrors = new Map<UploadProgressFile['errorCode'], string>([
  ['UPLOAD_DIGEST_MISMATCH', 'File mismatch. Upload again.'],
  ['DIRECT_UPLOAD_UNSUPPORTED', 'Direct S3 upload not supported'],
  ['DIRECT_UPLOAD_NETWORK', 'Storage unreachable. Check network or CORS.'],
  ['DIRECT_UPLOAD_PROVIDER', 'Storage provider rejected upload'],
  ['DUPLICATE_FILE', 'Already in your drive'],
  ['UPLOAD_IN_PROGRESS', 'Already uploading'],
  ['UPLOAD_REQUEST_CONFLICT', 'Upload request changed. Select the file again.'],
])

export function fileStatus(file: UploadProgressFile) {
  const error = uploadErrors.get(file.errorCode)
  if (error !== undefined) return error
  if (file.queued === true) return 'Queued'
  if (file.status === 'uploading')
    return file.percent >= PROCESSING_PERCENT ? 'Processing' : 'Uploading'
  return FILE_STATUS_LABELS.get(file.status) ?? ''
}

export function statusMarker(status: UploadProgressFile['status']) {
  if (status === 'cancel_failed') return 'F'
  if (status === 'cancel_pending') return 'P'
  if (status === 'canceling') return 'C'
  return status.charAt(0)
}

function isNonEmptyText(value: string | null): value is string {
  return value !== null && value !== ''
}

function getPartialRest(input: UploadAnnouncementInput) {
  if (input.errorCount > 0) return `, ${input.errorCount} failed`
  if (input.cancelFailedCount > 0) return `, ${input.cancelFailedCount} could not be canceled`
  return ''
}

function getErrorAnnouncement(input: UploadAnnouncementInput) {
  if (input.cancelFailedCount > 0 && input.errorCount === 0) {
    const noun = input.cancelFailedCount === 1 ? 'upload' : 'uploads'
    return `Could not cancel ${input.cancelFailedCount} ${noun}.`
  }
  return 'Upload failed.'
}

function getOverallAnnouncement(input: UploadAnnouncementInput) {
  if (input.cancelPendingCount > 0) return 'Transfer stopped. Storage is confirming cancellation.'
  if (input.status === 'done') {
    return `Upload complete. ${input.count} ${input.count === 1 ? 'file' : 'files'} uploaded.`
  }
  if (input.status === 'partial') {
    return `Uploads finished. ${input.done} of ${input.count} uploaded${getPartialRest(input)}.`
  }
  if (input.status === 'error') return getErrorAnnouncement(input)
  return 'Uploads canceled.'
}

export function getAnnouncementText(input: UploadAnnouncementInput): string | null {
  const { previous, status } = input
  if (previous !== null && previous.overall !== status && status !== 'uploading') {
    return getOverallAnnouncement(input)
  }
  if (isNonEmptyText(input.transitionFailedName)) {
    return `${input.transitionFailedName} failed to upload.`
  }
  if (isNonEmptyText(input.transitionCancelFailedName)) {
    return `${input.transitionCancelFailedName} could not be canceled.`
  }
  return null
}

export function uploadTitle(input: { status: UploadProgressStatus; count: number; done: number }) {
  switch (input.status) {
    case 'done':
      return `${input.count} files uploaded`
    case 'error':
      return 'Upload failed'
    case 'canceled':
      return 'Upload canceled'
    case 'partial':
      return `${input.done} of ${input.count} uploaded`
    case 'cancel_pending':
      return 'Cancellation pending'
    case 'uploading':
      return `Uploading ${input.count} files`
  }
}
