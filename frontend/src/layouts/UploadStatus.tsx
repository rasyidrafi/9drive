import { useEffect, useState } from 'react'
import { CheckCircle, ChevronDown, CircleAlert, CloudUpload, FileText, Minus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useUpload, type UploadProgressFile, type UploadProgressState } from '@/context/UploadContext'
import './UploadStatus.css'
import { formatBytes } from '@/lib/api'
import { CHECKPOINTS_CHANGED, getUploadOwner, pruneUploadCheckpoints } from '@/lib/upload-checkpoints'

const panelClass = 'fixed bottom-4 right-4 z-[70] max-h-[70dvh] w-[min(420px,calc(100vw-2rem))] overflow-auto rounded-2xl border border-line bg-surface text-sm text-ink shadow-xl'

function ProgressBar({ percent }: { percent: number }) {
  return <div className="upload-track" role="progressbar" aria-label="Upload progress" aria-valuenow={percent}>
    <span style={{ width: `${percent}%` }} />
  </div>
}

function UploadCover({ preview }: { preview?: File }) {
  const [source, setSource] = useState('')
  useEffect(() => {
    if (!preview) return
    const url = URL.createObjectURL(preview)
    setSource(url)
    return () => URL.revokeObjectURL(url)
  }, [preview])
  return <span className="upload-cover" aria-hidden="true">
    {source && preview ? <img src={source} alt="" decoding="async" loading="lazy" onError={() => setSource('')} /> : <FileText size={20} />}
  </span>
}

function fileStatus(file: UploadProgressFile) {
  if (file.queued) return 'Queued'
  switch (file.status) {
    case 'error': return 'Failed'
    case 'done': return 'Uploaded'
    case 'canceled': return 'Canceled'
    case 'canceling': return 'Canceling…'
    case 'uploading': return file.percent >= 99 ? 'Processing' : 'Uploading'
  }
}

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
  const { dismissUploadProgress, retryFailedUpload, cancelUpload } = useUpload()
  const [collapsed, setCollapsed] = useState(false)
  const [minimized, setMinimized] = useState(false)
  const { files, status, percent } = progress
  useEffect(() => { if (status !== 'uploading') setMinimized(false) }, [status])
  const single = files.length === 1
  const active = status === 'uploading'
  const done = files.filter(file => file.status === 'done').length
  const count = files.length
  const titles = {
    done: `${count} files uploaded`, error: 'Upload failed', canceled: 'Upload canceled',
    partial: `${done} of ${count} uploaded`,
    uploading: `Uploading ${count} files`,
  }
  const Icon = status === 'done' ? CheckCircle : active ? CloudUpload : CircleAlert
  const close = active
    ? <button type="button" aria-label="Minimize upload status" onClick={() => setMinimized(true)}><Minus size={17} /></button>
    : <button type="button" aria-label="Close upload status" onClick={dismissUploadProgress}><X size={17} /></button>

  if (active && minimized) return <aside className="upload-panel upload-mini" aria-label="Upload status">
    <button type="button" aria-label="Restore upload details" onClick={() => setMinimized(false)}>
      <CloudUpload size={16} />{percent}%<ChevronDown size={15} className="rotate-180" />
    </button>
  </aside>

  return <aside className="upload-panel" aria-label="Upload status" data-single={single}>
    {!single && <>
      <div className="upload-summary">
        <Icon size={18} aria-hidden="true" />
        <strong role="status">{titles[status]}</strong>
        {active && <span>{percent}%</span>}
        <button type="button" aria-label="Toggle upload details" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
          <ChevronDown size={18} className={collapsed ? 'rotate-180' : ''} />
        </button>
        {close}
      </div>
      {active && <ProgressBar percent={percent} />}
    </>}
    {(single || !collapsed) && <div className="upload-rows">
      {files.map((file, index) => {
        const failed = file.status === 'error'
        return <div className="upload-row" key={`${index}-${file.name}-${file.size}`}>
          <UploadCover preview={file.preview} />
          <div className="upload-info">
            <strong title={file.name}>{file.name}</strong>
            <div className="upload-details">
              <span role={single ? 'status' : undefined} className={failed ? 'text-danger' : undefined}>{fileStatus(file)}</span>
              <span>· {formatBytes(file.size)}</span>
              {!file.queued && file.status === 'uploading' && <b>{file.percent}%</b>}
            </div>
            {single && active && <ProgressBar percent={file.percent} />}
            {(failed || file.canCancel) && <div className="upload-actions">
              {failed && <button type="button" aria-label={`Retry ${file.name}`} onClick={() => retryFailedUpload(index)}>Retry</button>}
              {file.canCancel && <button type="button" className="upload-cancel" aria-label={`${failed ? 'Discard' : 'Cancel'} ${file.name}`}
                onClick={() => cancelUpload(index)}>{failed ? 'Discard' : 'Cancel'}</button>}
            </div>}
          </div>
          {single && close}
        </div>
      })}
    </div>}
  </aside>
}
