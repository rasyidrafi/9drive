import { useEffect, useState } from 'react'
import { CheckCircle, ChevronDown, CircleAlert, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useUpload, type UploadProgressState } from '@/context/UploadContext'
import { formatBytes } from '@/lib/api'
import { CHECKPOINTS_CHANGED, getUploadOwner, pruneUploadCheckpoints } from '@/lib/upload-checkpoints'

const panelClass = 'fixed bottom-4 right-4 z-[70] max-h-[70dvh] w-[min(420px,calc(100vw-2rem))] overflow-auto rounded-2xl border border-line bg-surface text-sm text-ink shadow-xl'

function ProgressBar({ item }: { item: { percent: number; status: UploadProgressState['status'] | 'canceling' } }) {
  const failed = item.status === 'error' || item.status === 'partial'
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--line)]">
      <div className={failed ? 'h-full bg-danger' : 'h-full bg-primary'} style={{ width: `${item.percent}%` }} />
    </div>
  )
}

export function UploadStatus() {
  const { uploadProgress: progress, dismissUploadProgress, retryFailedUpload, cancelUpload, getSavedUploadCount, discardSavedUploads } = useUpload()
  const [collapsed, setCollapsed] = useState(false)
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

  const titles = {
    done: 'Upload complete', error: 'Upload failed', canceled: 'Upload canceled',
    partial: progress.files.some(file => file.status === 'error') ? 'Upload completed with errors' : 'Upload partially completed',
    uploading: progress.percent >= 99 ? 'Processing on server' : 'Uploading files',
  }
  const Icon = progress.status === 'done' ? CheckCircle : progress.status === 'uploading' ? Upload : CircleAlert
  return (
    <aside aria-label="Upload status" className={panelClass}>
      <div className="flex items-center gap-1 p-3">
        <strong role="status" className="mr-auto flex items-center gap-2"><Icon size={18} />{titles[progress.status]}</strong>
        <Button variant="ghost" size="icon" aria-label="Toggle upload details" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}><ChevronDown className={collapsed ? 'rotate-180' : ''} /></Button>
        <Button variant="ghost" size="icon" aria-label="Close upload status" onClick={dismissUploadProgress}><X /></Button>
      </div>
      {!collapsed && (
        <div className="grid gap-3 border-t border-[var(--line)] p-4">
          <div className="flex justify-between gap-3"><strong className="truncate">{progress.fileName}</strong>{progress.percent}%</div>
          <ProgressBar item={progress} />
          {progress.files.map((file, index) => (
            <div key={`${file.name}-${file.size}-${index}`} className="grid gap-1 rounded-xl bg-[var(--paper)] p-3">
              <div className="flex justify-between gap-3"><strong className="truncate" title={file.name}>{file.name}</strong>{file.percent}%</div>
              <div className="flex items-center gap-2 text-xs text-[var(--dim)]">
                <span className="mr-auto">{formatBytes(file.size)}</span>
                {file.status === 'error' && <Button size="sm" type="button" aria-label={`Retry ${file.name}`} onClick={() => retryFailedUpload(index)}>Retry</Button>}
                {file.canCancel && <Button variant="ghost" size="sm" type="button" className="text-danger" aria-label={`${file.status === 'error' ? 'Discard' : 'Cancel'} ${file.name}`} onClick={() => cancelUpload(index)}>{file.status === 'error' ? 'Discard' : 'Cancel'}</Button>}
                {file.status === 'error' ? 'Failed' : file.status === 'done' ? 'Done' : file.status === 'canceled' ? 'Canceled' : file.status === 'canceling' ? 'Canceling…' : file.percent >= 99 ? 'Processing' : 'Uploading'}
              </div>
              <ProgressBar item={file} />
            </div>
          ))}
        </div>
      )}
    </aside>
  )
}
