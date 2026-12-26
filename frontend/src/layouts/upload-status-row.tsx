import { memo, useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { CheckCircle, FileArchive, FileText, Film, Image as ImageIcon, Music, RotateCcw } from 'lucide-react'
import type { UploadProgressFile } from '@/context/UploadContext'
import { formatBytes } from '@/lib/api'
import { COMPLETE_PERCENT, fileStatus, formatEta, formatSpeed, joinProgressText } from '@/layouts/upload-status-format'
import { focusRowFrom } from '@/layouts/upload-status-focus'

const VIDEO_EXTENSION = /\.(mp4|mov|webm|mkv|avi|m4v|3gp|wmv|mpeg|mpg)$/i
const AUDIO_EXTENSION = /\.(mp3|wav|flac|ogg|m4a|aac|opus)$/i
const IMAGE_EXTENSION = /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg)$/i
const ARCHIVE_EXTENSION = /\.(zip|tar|gz|bz2|xz|rar|7z)$/i

export function ProgressBar({ percent, indeterminate = false }: { percent: number; indeterminate?: boolean }) {
  const now = Math.min(COMPLETE_PERCENT, Math.max(0, Math.round(percent)))
  return <div className="upload-progress">
    <div
      className={`upload-track${indeterminate ? ' upload-track-indeterminate' : ''}`}
      role="progressbar"
      aria-label={indeterminate ? 'Upload progress' : `Upload progress ${now}%`}
      aria-valuemin={0}
      aria-valuemax={COMPLETE_PERCENT}
      aria-valuenow={indeterminate ? undefined : now}
      aria-valuetext={indeterminate ? undefined : `${now}%`}
    >
      <span style={indeterminate ? undefined : { width: `${now}%` }} />
    </div>
    <b aria-hidden="true">{indeterminate ? '…' : `${now}%`}</b>
  </div>
}

function isImagePreview(preview: File | undefined): preview is File {
  return preview?.type.toLowerCase().startsWith('image/') === true
}

function isVideoMedia(type: string, name: string) {
  return type.startsWith('video/') || VIDEO_EXTENSION.test(name)
}

function isAudioMedia(type: string, name: string) {
  return type.startsWith('audio/') || AUDIO_EXTENSION.test(name)
}

function isImageMedia(type: string, name: string) {
  return type.startsWith('image/') || IMAGE_EXTENSION.test(name)
}

function coverIcon(preview: File | undefined, name: string) {
  const type = preview?.type.toLowerCase() ?? ''
  if (isVideoMedia(type, name)) return Film
  if (isAudioMedia(type, name)) return Music
  if (ARCHIVE_EXTENSION.test(name)) return FileArchive
  if (isImageMedia(type, name)) return ImageIcon
  return FileText
}

function UploadCover({ preview, name }: { preview?: File; name: string }) {
  const [source, setSource] = useState('')
  useEffect(() => {
    if (!isImagePreview(preview)) {
      setSource('')
      return
    }
    const url = URL.createObjectURL(preview)
    setSource(url)
    return () => URL.revokeObjectURL(url)
  }, [preview])
  const Icon = coverIcon(preview, name)
  return <span className="upload-cover" aria-hidden="true">
    {source !== '' ? <img src={source} alt="" decoding="async" loading="lazy" onError={() => setSource('')} /> : <Icon size={20} />}
  </span>
}

function isFailedStatus(status: UploadProgressFile['status']) {
  return status === 'error' || status === 'cancel_failed'
}

function isTransferringStatus(status: UploadProgressFile['status']) {
  return status === 'uploading' || status === 'retrying'
}

function rowSpeed(file: UploadProgressFile, showProgress: boolean) {
  return showProgress && isTransferringStatus(file.status) ? formatSpeed(file.bytesPerSecond) : null
}

function rowEta(file: UploadProgressFile, speed: string | null) {
  const bytesPerSecond = file.bytesPerSecond
  if (speed === null || bytesPerSecond === undefined || !(bytesPerSecond > 0) || !(file.percent < COMPLETE_PERCENT)) return null
  return formatEta(file.size * (COMPLETE_PERCENT - file.percent) / COMPLETE_PERCENT / bytesPerSecond)
}

function rowShowsPercent(file: UploadProgressFile, single: boolean) {
  if (single || file.queued === true) return false
  return isTransferringStatus(file.status) || file.status === 'finalizing'
}

function rowStatusClass(failed: boolean, status: UploadProgressFile['status']) {
  if (failed) return 'upload-status upload-status-danger'
  if (status === 'done') return 'upload-status upload-status-done'
  return 'upload-status'
}

type RowActionProps = {
  file: UploadProgressFile
  index: number
  retryFailedUpload: (index: number) => Promise<void>
  cancelUpload: (index: number) => Promise<void>
}

type RowActionButtonProps = {
  ariaLabel: string
  className?: string
  icon?: boolean
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
  children: ReactNode
}

function RowActionButton({ ariaLabel, className, icon = false, onClick, children }: RowActionButtonProps) {
  return <button type="button" className={className} aria-label={ariaLabel} onClick={onClick}>
    {icon && <RotateCcw size={13} aria-hidden="true" />}{children}
  </button>
}

function invokeRowAction(event: MouseEvent<HTMLButtonElement>, action: () => Promise<void>) {
  void action()
  focusRowFrom(event)
}

function QueuedActions({ file, index, cancelUpload }: RowActionProps) {
  if (file.canCancel !== true) return null
  return <div className="upload-actions">
    <RowActionButton className="upload-cancel" ariaLabel={`Remove ${file.name} from queue`}
      onClick={event => invokeRowAction(event, () => cancelUpload(index))}>Remove</RowActionButton>
  </div>
}

function StatusActions({ file, index, retryFailedUpload, cancelUpload }: RowActionProps) {
  const { name, status } = file
  if (status === 'error' && file.canRetry === false) return null
  if (status === 'error') {
    return <div className="upload-actions">
      <RowActionButton ariaLabel={`Retry ${name}`} icon
        onClick={event => invokeRowAction(event, () => retryFailedUpload(index))}>Retry</RowActionButton>
      {file.canCancel === true && <RowActionButton className="upload-cancel" ariaLabel={`Discard ${name}`}
        onClick={event => invokeRowAction(event, () => cancelUpload(index))}>Discard</RowActionButton>}
    </div>
  }
  if (status === 'cancel_failed') {
    return <div className="upload-actions">
      <RowActionButton className="upload-cancel" ariaLabel={`Retry canceling ${name}`} icon
        onClick={event => invokeRowAction(event, () => cancelUpload(index))}>Retry cancel</RowActionButton>
    </div>
  }
  if (file.canCancel !== true) return null
  if (status === 'cancel_pending') {
    return <div className="upload-actions">
      <RowActionButton ariaLabel={`Check cancellation of ${name}`}
        onClick={event => invokeRowAction(event, () => cancelUpload(index))}>Check status</RowActionButton>
    </div>
  }
  return <div className="upload-actions">
    <RowActionButton className="upload-cancel" ariaLabel={`Cancel ${name}`}
      onClick={event => invokeRowAction(event, () => cancelUpload(index))}>Cancel</RowActionButton>
  </div>
}

function UploadRowActions(props: RowActionProps) {
  return props.file.queued === true ? <QueuedActions {...props} /> : <StatusActions {...props} />
}

function UploadRowDetails({ file, single, label, showPercent, statusClass }: {
  file: UploadProgressFile
  single: boolean
  label: string
  showPercent: boolean
  statusClass: string
}) {
  return <div className="upload-details">
    {!single && <span>{formatBytes(file.size)} · </span>}
    <span title={label} className={statusClass}>
      {label}{showPercent && ` ${file.percent}%`}
    </span>
    {single && <span> · {formatBytes(file.size)}</span>}
  </div>
}

export const UploadRow = memo(function UploadRow({
  file, index, showProgress, closeButton, retryFailedUpload, cancelUpload,
}: {
  file: UploadProgressFile
  index: number
  showProgress: boolean
  closeButton?: ReactNode
  retryFailedUpload: (index: number) => Promise<void>
  cancelUpload: (index: number) => Promise<void>
}) {
  const status = file.status
  const single = closeButton !== undefined
  const failed = isFailedStatus(status)
  const speed = rowSpeed(file, showProgress)
  const eta = rowEta(file, speed)
  const label = fileStatus(file)
  const showPercent = rowShowsPercent(file, single)
  const statusClass = rowStatusClass(failed, status)
  const actions = <UploadRowActions file={file} index={index} retryFailedUpload={retryFailedUpload} cancelUpload={cancelUpload} />
  return <div className="upload-row" tabIndex={-1}>
    <div className="upload-file">
      <UploadCover preview={file.preview} name={file.name} />
      <div className="upload-info">
        <strong title={file.name}>{file.name}</strong>
        <UploadRowDetails file={file} single={single} label={label} showPercent={showPercent} statusClass={statusClass} />
      </div>
      {single ? closeButton : actions}
      {!single && status === 'done' && <CheckCircle className="upload-status-done" size={17} aria-hidden="true" />}
    </div>
    {showProgress && <ProgressBar percent={file.percent} indeterminate={status === 'preparing'} />}
    {single && <div className="upload-transfer">
      <span>{joinProgressText([speed, eta])}</span>
      {actions}
    </div>}
  </div>
})
