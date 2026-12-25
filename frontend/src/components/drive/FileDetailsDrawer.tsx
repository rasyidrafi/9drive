import { useEffect, useState } from 'react'
import type { ImageTaskProps } from '@/lib/detail-box'
import { CalendarClock, Database, Folder, HardDrive, Mail, Tag } from 'lucide-react'
import { Dialog } from '@/components/ui/dialog'
import { apiFetch, formatBytes, formatDate } from '@/lib/api'
import type { FileItem } from '@/data/drive-data'
import { FileImageTasks, isImageFile } from '@file-image-tasks'

function DetailRow({ icon: Icon, label, value }: { icon: typeof Tag; label: string; value: string }) {
  return (
    <div className="border-t border-line py-3">
      <dt className="flex items-center gap-2 text-xs text-dim"><Icon size={15} aria-hidden="true" />{label}</dt>
      <dd className="mt-1 pl-[23px] text-sm font-semibold [overflow-wrap:anywhere]">{value}</dd>
    </div>
  )
}

export function FileDetailsDrawer({ open, file, onClose }: { open: boolean; file: FileItem | null; onClose: () => void }) {
  if (!file) return null
  return (
    <Dialog open={open} title="File details" onClose={onClose} className="my-0 mr-0 h-dvh max-h-dvh rounded-none border-y-0 border-r-0">
      {open && <FileDetails key={file.id} file={file} />}
    </Dialog>
  )
}

type DetailsFile = Pick<FileItem, 'name'> & Partial<FileItem>
type Metadata = { sizeBytes: string; createdAt: string; folder?: { name: string } | null; connectedAccount?: { email: string; provider: string } }

function FileInfo({ file }: { file: DetailsFile }) {
  const [meta, setMeta] = useState<Metadata>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!file.id || file.sizeBytes !== undefined) return
    const controller = new AbortController()
    const { signal } = controller
    void apiFetch<{ file: Metadata }>(`/files/${encodeURIComponent(file.id)}`, { signal, cache: 'no-store' })
      .then(data => { if (!signal.aborted) setMeta(data.file) })
      .catch(() => { if (!signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [file.id, file.sizeBytes])
  const uploaded = file.createdAt || meta?.createdAt
  const size = file.sizeBytes ?? meta?.sizeBytes
  const fallback = failed || file.sizeBytes !== undefined ? 'Unknown' : '…'
  return <dl>
    <DetailRow icon={Tag} label="Name" value={file.name} />
    <DetailRow icon={Database} label="Size" value={size ? formatBytes(size) : file.size ?? fallback} />
    <DetailRow icon={CalendarClock} label="Uploaded" value={uploaded ? formatDate(uploaded) : file.date ?? fallback} />
    <DetailRow icon={Mail} label="Storage account" value={file.accountEmail ?? meta?.connectedAccount?.email ?? file.access ?? fallback} />
    <DetailRow icon={HardDrive} label="Provider" value={file.accountProvider ?? meta?.connectedAccount?.provider ?? fallback} />
    <DetailRow icon={Folder} label="Folder" value={file.folderName ?? meta?.folder?.name ?? (meta || file.sizeBytes !== undefined ? 'My drive' : fallback)} />
    <DetailRow icon={Tag} label="MIME type" value={file.mimeType ?? 'Unknown'} />
    {failed && <div role="alert">Some file details are unavailable.</div>}
  </dl>
}

export function FileDetails({ file, onBoxes }: { file: DetailsFile; onBoxes?: ImageTaskProps['onBoxes'] }) {
  const [results, setResults] = useState(false)
  const available = Boolean(file.id && isImageFile(file))
  return <>
    {available && <div role="group" aria-label="File details sections" className="sticky top-0 z-10 flex gap-5 bg-surface text-[13px] font-semibold">
      {['File info', 'AI results'].map((label, i) => <button type="button" key={label} aria-pressed={results === Boolean(i)}
        onClick={() => setResults(Boolean(i))} className="border-b-2 border-transparent py-3 text-dim aria-pressed:border-accent aria-pressed:text-accent">{label}</button>)}
    </div>}
    {available && results && file.id ? <FileImageTasks key={file.id} fileId={file.id} onBoxes={onBoxes} /> : <FileInfo key={file.id} file={file} />}
  </>
}
