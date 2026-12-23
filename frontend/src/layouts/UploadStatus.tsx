import { useState } from 'react'
import { CheckCircle, ChevronDown, CircleAlert, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useUpload, type UploadProgressFile } from '@/context/UploadContext'
import { formatBytes } from '@/lib/api'

function ProgressBar({ item }: { item: Pick<UploadProgressFile, 'percent' | 'status'> }) {
  const failed = item.status === 'error' || item.status === 'partial'
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--line)]">
      <div className={failed ? 'h-full bg-red-500' : 'h-full bg-[var(--primary)]'} style={{ width: `${item.percent}%` }} />
    </div>
  )
}

export function UploadStatus() {
  const { uploadProgress: progress, setUploadProgress, retryFailedUpload } = useUpload()
  const [collapsed, setCollapsed] = useState(false)
  if (!progress.open) return null
  const titles = {
    done: 'Upload complete', partial: 'Upload completed with errors', error: 'Upload failed',
    uploading: progress.percent >= 99 ? 'Processing on server' : 'Uploading files',
  }
  const Icon = progress.status === 'done' ? CheckCircle : progress.status === 'uploading' ? Upload : CircleAlert
  return (
    <aside aria-label="Upload status" className="fixed bottom-4 right-4 z-[70] max-h-[70dvh] w-[min(420px,calc(100vw-2rem))] overflow-auto rounded-2xl border border-[var(--line)] bg-[var(--surface)] text-sm text-[var(--ink)] shadow-xl">
      <div className="flex items-center gap-1 p-3">
        <strong role="status" className="mr-auto flex items-center gap-2"><Icon size={18} />{titles[progress.status]}</strong>
        <Button variant="ghost" size="icon" aria-label="Toggle upload details" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}><ChevronDown className={collapsed ? 'rotate-180' : ''} /></Button>
        <Button variant="ghost" size="icon" aria-label="Close upload status" onClick={() => setUploadProgress((current) => ({ ...current, open: false }))}><X /></Button>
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
                {file.status === 'error' && <Button size="sm" onClick={() => retryFailedUpload(file.name)}>Retry</Button>}
                {file.status === 'error' ? 'Failed' : file.status === 'done' ? 'Done' : file.percent >= 99 ? 'Processing' : 'Uploading'}
              </div>
              <ProgressBar item={file} />
            </div>
          ))}
        </div>
      )}
    </aside>
  )
}
