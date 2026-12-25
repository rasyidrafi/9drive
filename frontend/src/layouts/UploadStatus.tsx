import { memo, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import {
  Ban, CheckCircle, ChevronDown, CircleAlert, CloudUpload, FileArchive, FileText, Film,
  Image as ImageIcon, Minus, Music, RotateCcw, TriangleAlert, X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useUpload, type UploadProgressFile, type UploadProgressState } from '@/context/UploadContext'
import './upload-status.css'
import { formatBytes } from '@/lib/api'
import { CHECKPOINTS_CHANGED, getUploadOwner, pruneUploadCheckpoints } from '@/lib/upload-checkpoints'

const panelClass = 'fixed bottom-4 right-4 z-[70] max-h-[70dvh] w-[min(420px,calc(100vw-2rem))] overflow-auto rounded-2xl border border-line bg-surface text-sm text-ink shadow-xl'

const VIDEO_EXTENSION = /\.(mp4|mov|webm|mkv|avi|m4v|3gp|wmv|mpeg|mpg)$/i
const AUDIO_EXTENSION = /\.(mp3|wav|flac|ogg|m4a|aac|opus)$/i
const IMAGE_EXTENSION = /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg)$/i
const ARCHIVE_EXTENSION = /\.(zip|tar|gz|bz2|xz|rar|7z)$/i

function formatSpeed(bytesPerSecond: number | undefined) {
  return bytesPerSecond && bytesPerSecond > 0 ? `${formatBytes(bytesPerSecond)}/s` : null
}

function formatEta(seconds: number) {
  const total = Math.max(1, Math.round(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  if (hours > 0) return `~${hours}h ${minutes}m left`
  if (minutes > 0) return rest ? `~${minutes}m ${rest}s left` : `~${minutes}m left`
  return `~${rest}s left`
}

function focusSoon(action: () => void) {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => action())
  else setTimeout(action, 0)
}

function focusRowFrom(event: { currentTarget: HTMLElement }) {
  event.currentTarget.closest<HTMLElement>('.upload-row')?.focus()
}

function ProgressBar({ percent, indeterminate = false }: { percent: number; indeterminate?: boolean }) {
  const now = Math.min(100, Math.max(0, Math.round(percent)))
  return <div className="upload-progress">
    <div
      className={`upload-track${indeterminate ? ' upload-track-indeterminate' : ''}`}
      role="progressbar"
      aria-label={indeterminate ? 'Upload progress' : `Upload progress ${now}%`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : now}
      aria-valuetext={indeterminate ? undefined : `${now}%`}
    >
      <span style={indeterminate ? undefined : { width: `${now}%` }} />
    </div>
    <b aria-hidden="true">{indeterminate ? '…' : `${now}%`}</b>
  </div>
}

function UploadCover({ preview, name }: { preview?: File; name: string }) {
  const [source, setSource] = useState('')
  useEffect(() => {
    if (!preview || !preview.type.toLowerCase().startsWith('image/')) {
      setSource('')
      return
    }
    const url = URL.createObjectURL(preview)
    setSource(url)
    return () => URL.revokeObjectURL(url)
  }, [preview])
  const type = preview?.type.toLowerCase() ?? ''
  const Icon = type.startsWith('video/') || VIDEO_EXTENSION.test(name) ? Film
    : type.startsWith('audio/') || AUDIO_EXTENSION.test(name) ? Music
    : ARCHIVE_EXTENSION.test(name) ? FileArchive
    : type.startsWith('image/') || IMAGE_EXTENSION.test(name) ? ImageIcon
    : FileText
  return <span className="upload-cover" aria-hidden="true">
    {source ? <img src={source} alt="" decoding="async" loading="lazy" onError={() => setSource('')} /> : <Icon size={20} />}
  </span>
}

function fileStatus(file: UploadProgressFile) {
  if (file.queued) return 'Queued'
  switch (file.status) {
    case 'preparing': return 'Preparing…'
    case 'retrying': return 'Retrying…'
    case 'finalizing': return 'Finalizing…'
    case 'error': return 'Failed'
    case 'cancel_pending': return 'Cancellation pending on storage'
    case 'cancel_failed': return 'Cancel failed'
    case 'done': return 'Uploaded'
    case 'canceled': return 'Canceled'
    case 'canceling': return 'Canceling…'
    case 'uploading': return file.percent >= 99 ? 'Processing' : 'Uploading'
  }
}

const UploadRow = memo(function UploadRow({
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
  const failed = status === 'error' || status === 'cancel_failed'
  const transferring = status === 'uploading' || status === 'retrying'
  const single = !!closeButton
  const speed = showProgress && transferring ? formatSpeed(file.bytesPerSecond) : null
  const eta = speed && file.bytesPerSecond && file.percent < 100
    ? formatEta(file.size * (100 - file.percent) / 100 / file.bytesPerSecond)
    : null
  const label = fileStatus(file)
  const showPercent = !single && !file.queued && (transferring || status === 'finalizing')
  const actions = <>
    {file.queued && file.canCancel && <div className="upload-actions">
      <button type="button" className="upload-cancel" aria-label={`Remove ${file.name} from queue`}
        onClick={event => { void cancelUpload(index); focusRowFrom(event) }}>Remove</button>
    </div>}
    {!file.queued && (status === 'error' || status === 'cancel_failed' || file.canCancel) && <div className="upload-actions">
      {status === 'error' && <button type="button" aria-label={`Retry ${file.name}`}
        onClick={event => { void retryFailedUpload(index); focusRowFrom(event) }}><RotateCcw size={13} aria-hidden="true" />Retry</button>}
      {status === 'cancel_failed' && <button type="button" className="upload-cancel" aria-label={`Retry canceling ${file.name}`}
        onClick={event => { void cancelUpload(index); focusRowFrom(event) }}><RotateCcw size={13} aria-hidden="true" />Retry cancel</button>}
      {status === 'cancel_pending' && <button type="button" aria-label={`Check cancellation of ${file.name}`}
        onClick={event => { void cancelUpload(index); focusRowFrom(event) }}>Check status</button>}
      {file.canCancel && status !== 'cancel_failed' && status !== 'cancel_pending' && <button type="button" className="upload-cancel" aria-label={`${status === 'error' ? 'Discard' : 'Cancel'} ${file.name}`}
        onClick={event => { void cancelUpload(index); focusRowFrom(event) }}>{status === 'error' ? 'Discard' : 'Cancel'}</button>}
    </div>}
  </>
  return <div className="upload-row" tabIndex={-1}>
    <div className="upload-file">
      <UploadCover preview={file.preview} name={file.name} />
      <div className="upload-info">
        <strong title={file.name}>{file.name}</strong>
        <div className="upload-details">
          {!single && <span>{formatBytes(file.size)} · </span>}
          <span title={label} className={`upload-status${failed ? ' upload-status-danger' : status === 'done' ? ' upload-status-done' : ''}`}>
            {label}{showPercent && ` ${file.percent}%`}
          </span>
          {single && <span> · {formatBytes(file.size)}</span>}
        </div>
      </div>
      {single ? closeButton : actions}
      {!single && status === 'done' && <CheckCircle className="upload-status-done" size={17} aria-hidden="true" />}
    </div>
    {showProgress && <ProgressBar percent={file.percent} indeterminate={status === 'preparing'} />}
    {single && <div className="upload-transfer">
      <span>{[speed, eta].filter(Boolean).join(' · ')}</span>
      {actions}
    </div>}
  </div>
})

export function UploadStatus() {
  const { uploadProgress: progress, getSavedUploadCount, discardSavedUploads } = useUpload()
  const [hideSaved, setHideSaved] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [discardFailed, setDiscardFailed] = useState(false)
  const [savedCount, setSavedCount] = useState(getSavedUploadCount)
  const owner = getUploadOwner()

  useEffect(() => {
    const sync = () => setSavedCount(getSavedUploadCount())
    const refresh = () => {
      pruneUploadCheckpoints(owner)
      sync()
    }
    refresh()
    window.addEventListener(CHECKPOINTS_CHANGED, sync)
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(CHECKPOINTS_CHANGED, sync)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', sync)
    }
  }, [owner, getSavedUploadCount])

  async function discard() {
    setDiscarding(true)
    setDiscardFailed(!(await discardSavedUploads()))
    setDiscarding(false)
  }

  if (!progress.open) {
    if ((!savedCount && !discarding) || hideSaved) return null
    return (
      <aside aria-label="Saved uploads" className={panelClass}>
        <div className="flex items-center gap-2 px-4 pt-3">
          <strong className="mr-auto">Unfinished uploads{savedCount > 0 ? ` (${savedCount})` : ''}</strong>
          <Button variant="ghost" size="icon" type="button" aria-label="Hide saved uploads" onClick={() => setHideSaved(true)}><X /></Button>
        </div>
        <div className="grid gap-2 px-4 pb-4">
          <p className="text-dim">To resume, select each original file again in the same folder and storage destination.</p>
          {discardFailed && <p role="alert" className="text-danger">Some saved uploads could not be discarded. Try again.</p>}
          <Button variant="ghost" size="sm" type="button" className="justify-self-start text-danger" disabled={discarding} onClick={discard}>
            {discarding ? 'Discarding…' : 'Discard saved uploads'}
          </Button>
        </div>
      </aside>
    )
  }

  return <UploadPanel progress={progress} />
}

function UploadPanel({ progress }: { progress: UploadProgressState }) {
  const { dismissUploadProgress, retryFailedUpload, retryFailedUploads, cancelUpload, cancelAllUploads } = useUpload()
  const [collapsed, setCollapsed] = useState(false)
  const [minimized, setMinimized] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [announcement, setAnnouncement] = useState({ text: '', seq: 0 })
  const headerButtonRef = useRef<HTMLButtonElement>(null)
  const restoreButtonRef = useRef<HTMLButtonElement>(null)
  const cancelAllButtonRef = useRef<HTMLButtonElement>(null)
  const keepButtonRef = useRef<HTMLButtonElement>(null)
  const previousRef = useRef<{ overall: UploadProgressState['status']; signature: string } | null>(null)
  const rowsId = useId()
  const confirmTitleId = useId()
  const confirmDescriptionId = useId()

  const { files, status, percent } = progress
  const single = files.length === 1
  const count = files.length
  const active = status === 'uploading'

  // One pass over the queue derives every count, rate, ETA input and the
  // status signature used to announce transitions in the effect below.
  const previous = previousRef.current
  let signature = ''
  let transitionFailedName: string | null = null
  let transitionCancelFailedName: string | null = null
  let done = 0
  let errorCount = 0
  let cancelFailedCount = 0
  let cancelPendingCount = 0
  let canceledCount = 0
  let queuedCount = 0
  let cancellableCount = 0
  let anyPreparing = false
  let totalBytesPerSecond = 0
  let remainingBytes = 0
  for (let index = 0; index < count; index++) {
    const file = files[index]
    const item = file.status
    const marker = item === 'cancel_failed' ? 'F' : item === 'cancel_pending' ? 'P' : item === 'canceling' ? 'C' : item[0]
    signature += marker
    if (previous && previous.signature[index] !== marker) {
      if (item === 'error' && transitionFailedName === null) transitionFailedName = file.name
      else if (item === 'cancel_failed' && transitionCancelFailedName === null) transitionCancelFailedName = file.name
    }
    if (file.canCancel && item !== 'cancel_pending') cancellableCount++
    if (file.queued) queuedCount++
    switch (item) {
      case 'done': done++; break
      case 'error': errorCount++; break
      case 'cancel_pending': cancelPendingCount++; break
      case 'canceled': canceledCount++; break
      case 'cancel_failed': cancelFailedCount++; break
      case 'preparing': anyPreparing = true; remainingBytes += file.size; break
      case 'uploading':
      case 'retrying': {
        if (file.bytesPerSecond && file.bytesPerSecond > 0) {
          totalBytesPerSecond += file.bytesPerSecond
          remainingBytes += file.size * (100 - file.percent) / 100
        }
        break
      }
      default: break
    }
    if (file.queued && item !== 'preparing') remainingBytes += file.size
  }

  const failedCount = errorCount + cancelFailedCount
  const speedText = formatSpeed(totalBytesPerSecond)
  const overallEta = active && totalBytesPerSecond > 0 && remainingBytes > 0
    ? formatEta(remainingBytes / totalBytesPerSecond)
    : null
  const overallIndeterminate = active && percent === 0 && anyPreparing

  const metaParts: string[] = []
  if (active || done > 0) metaParts.push(`${done} of ${count} uploaded`)
  if (errorCount > 0) metaParts.push(`${errorCount} failed`)
  if (cancelFailedCount > 0) metaParts.push(`${cancelFailedCount} cancel failed`)
  if (cancelPendingCount) metaParts.push(`${cancelPendingCount} cancellation pending`)
  if (canceledCount) metaParts.push(`${canceledCount} canceled`)
  if (queuedCount > 0) metaParts.push(`${queuedCount} queued`)
  const transferText = [speedText, overallEta].filter(Boolean).join(' · ')
  const metaText = metaParts.join(' · ')

  function announce(text: string) {
    setAnnouncement(current => ({ text, seq: current.seq + 1 }))
  }

  useEffect(() => { if (!active) setMinimized(false) }, [active])

  useEffect(() => {
    if (confirmOpen && cancellableCount === 0) setConfirmOpen(false)
  }, [confirmOpen, cancellableCount])

  useEffect(() => {
    if (confirmOpen && !minimized) keepButtonRef.current?.focus()
  }, [confirmOpen, minimized])

  let announcementText: string | null = null
  if (previous && previous.overall !== status && status !== 'uploading') {
    if (cancelPendingCount) {
      announcementText = 'Transfer stopped. Storage is confirming cancellation.'
    } else if (status === 'done') {
      announcementText = `Upload complete. ${count} ${count === 1 ? 'file' : 'files'} uploaded.`
    } else if (status === 'partial') {
      const rest = errorCount > 0
        ? `, ${errorCount} failed`
        : cancelFailedCount > 0
          ? `, ${cancelFailedCount} could not be canceled`
          : ''
      announcementText = `Uploads finished. ${done} of ${count} uploaded${rest}.`
    } else if (status === 'error') {
      announcementText = cancelFailedCount > 0 && errorCount === 0
        ? `Could not cancel ${cancelFailedCount} ${cancelFailedCount === 1 ? 'upload' : 'uploads'}.`
        : 'Upload failed.'
    } else {
      announcementText = 'Uploads canceled.'
    }
  } else if (transitionFailedName) {
    announcementText = `${transitionFailedName} failed to upload.`
  } else if (transitionCancelFailedName) {
    announcementText = `${transitionCancelFailedName} could not be canceled.`
  }

  useEffect(() => {
    if (announcementText) setAnnouncement(current => ({ text: announcementText, seq: current.seq + 1 }))
    previousRef.current = { overall: status, signature }
    // announcementText/signature describe this snapshot; only status changes re-run it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, signature])

  function closeConfirm(restoreFocus: boolean, focusHeader = false) {
    setConfirmOpen(false)
    if (!restoreFocus && !focusHeader) return
    focusSoon(() => {
      const target = (restoreFocus ? cancelAllButtonRef.current : null) ?? headerButtonRef.current
      target?.focus()
    })
  }

  function onPanelKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && confirmOpen) {
      event.preventDefault()
      closeConfirm(true)
    }
  }

  function confirmCancelAll() {
    void cancelAllUploads()
    closeConfirm(false, true)
  }

  function retryAllFailed() {
    void retryFailedUploads()
    announce(`Retrying ${failedCount} failed ${failedCount === 1 ? 'upload' : 'uploads'}.`)
    focusSoon(() => headerButtonRef.current?.focus())
  }

  function minimize() {
    setMinimized(true)
    focusSoon(() => restoreButtonRef.current?.focus())
  }

  function restore() {
    setMinimized(false)
    focusSoon(() => headerButtonRef.current?.focus())
  }

  const titles = {
    done: `${count} files uploaded`, error: 'Upload failed', canceled: 'Upload canceled',
    partial: `${done} of ${count} uploaded`,
    cancel_pending: 'Cancellation pending',
    uploading: `Uploading ${count} files`,
  }
  const title = titles[status]
  const Icon = status === 'done' ? CheckCircle : active ? CloudUpload : status === 'canceled' ? Ban : CircleAlert
  const close = active
    ? <button ref={headerButtonRef} type="button" aria-label="Minimize upload status" title="Minimize" onClick={minimize}><Minus size={17} /></button>
    : <button ref={headerButtonRef} type="button" aria-label="Close upload status" title="Close" onClick={dismissUploadProgress}><X size={17} /></button>

  const liveRegion = <span className="upload-sr-only" role="status" aria-atomic="true">
    <span key={announcement.seq}>{announcement.text}</span>
  </span>

  const bulkFooter = confirmOpen ? (
    <div className="upload-confirm" role="alertdialog" aria-labelledby={confirmTitleId} aria-describedby={confirmDescriptionId}>
      <strong id={confirmTitleId}>Cancel remaining uploads?</strong>
      <p id={confirmDescriptionId}>
        Completed uploads are kept. {cancellableCount} remaining {cancellableCount === 1 ? 'file' : 'files'} will be canceled.
      </p>
      <div className="upload-confirm-actions">
        <button ref={keepButtonRef} type="button" onClick={() => closeConfirm(true)}>Keep uploading</button>
        <button type="button" className="upload-confirm-danger" aria-label={`Cancel ${cancellableCount} remaining uploads`}
          onClick={confirmCancelAll}>Cancel uploads</button>
      </div>
    </div>
  ) : (
    <div className="upload-footer">
      {failedCount > 0 && <button type="button" className="upload-bulk-retry" aria-label={`Retry ${failedCount} failed uploads`} onClick={retryAllFailed}>
        <RotateCcw size={14} aria-hidden="true" />Retry failed ({failedCount})
      </button>}
      {cancellableCount > 0 && <button ref={cancelAllButtonRef} type="button" className="upload-cancel-all" aria-haspopup="dialog"
        aria-label="Cancel all remaining uploads" onClick={() => setConfirmOpen(true)}>Cancel all</button>}
    </div>
  )

  if (active && minimized) return <aside className="upload-panel upload-mini" aria-label="Upload status">
    {liveRegion}
    <button ref={restoreButtonRef} type="button" aria-label={`Restore upload details, ${percent}% uploaded`} title="Restore upload details" onClick={restore}>
      <CloudUpload size={16} aria-hidden="true" />{percent}%<ChevronDown size={15} className="rotate-180" aria-hidden="true" />
    </button>
  </aside>

  return <aside className="upload-panel" aria-label="Upload status" data-single={single} onKeyDown={onPanelKeyDown}>
    {liveRegion}
    {!single && <>
      <div className="upload-summary">
        <Icon size={18} aria-hidden="true" />
        <strong>{title}</strong>
        <button type="button" aria-label="Toggle upload details" title={collapsed ? 'Show details' : 'Hide details'}
          aria-expanded={!collapsed} aria-controls={rowsId} onClick={() => setCollapsed(!collapsed)}>
          <ChevronDown size={18} className={collapsed ? 'rotate-180' : ''} aria-hidden="true" />
        </button>
        {close}
      </div>
      {active && <ProgressBar percent={percent} indeterminate={overallIndeterminate} />}
      {active ? <div className="upload-meta">
        <span title={metaText}>{done} of {count} uploaded</span>
        <span>{transferText}</span>
      </div> : metaText && <div className="upload-meta">{metaText}</div>}
    </>}
    {(single || !collapsed) && <div className="upload-rows" id={rowsId}>
      {files.map((file, index) => <UploadRow
        key={`${index}-${file.name}-${file.size}`}
        file={file}
        index={index}
        showProgress={single && active}
        closeButton={single ? close : undefined}
        retryFailedUpload={retryFailedUpload}
        cancelUpload={cancelUpload}
      />)}
    </div>}
    {active && <div className="upload-warning">
      <TriangleAlert size={15} aria-hidden="true" />
      <span>Keep this tab open until uploads finish.</span>
    </div>}
    {!single && (failedCount > 0 || cancellableCount > 0) && bulkFooter}
  </aside>
}
