import { CompressDetailsAction, MediaCompression } from './MediaCompression'
import { useEffect, useState, type ReactNode } from 'react'
import type { ImageTaskProps } from '@/lib/detail-box'
import { CalendarClock, Database, Folder, HardDrive, Mail, Tag } from 'lucide-react'
import { Dialog } from '@/components/ui/dialog'
import { apiFetch, formatBytes, formatDate } from '@/lib/api'
import type { FileItem } from '@/data/drive-data'
import { FileImageTasks, useMediaResultsAvailable } from '@file-image-tasks'

function DetailRow({ icon: Icon, label, value }: { icon: typeof Tag; label: string; value: ReactNode }) {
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
      {open && (
        <MediaCompression key={file.id} file={file}>
          <FileDetails file={file} />
        </MediaCompression>
      )}
    </Dialog>
  )
}

type DetailsFile = Pick<FileItem, 'name'> & Partial<FileItem> & { capturedAt?: string | null; galleryAt?: string | null; dimensions?: string }
type Metadata = { name: string; mimeType: string; capturedAt?: string | null; sizeBytes: string; createdAt: string; folder?: { id: string; name: string } | null; connectedAccount?: { email: string; provider: string } }

function useFileMetadata(fileId: string) {
  const [result, setResult] = useState<{ fileId: string; meta?: Metadata; failed?: true }>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void apiFetch<{ file: Metadata }>(`/files/${encodeURIComponent(fileId)}`, { signal, cache: 'no-store' })
      .then(data => { if (!signal.aborted) setResult({ fileId, meta: data.file }) })
      .catch(() => { if (!signal.aborted) setResult({ fileId, failed: true }) })
    return () => controller.abort()
  }, [fileId])
  return result?.fileId === fileId ? result : undefined
}

type DetailFields = { file: DetailsFile; meta?: Metadata; fallback: string }

function hasText(value?: string): value is string {
  return value !== undefined && value !== ''
}

function ImageProperties({ file, meta }: DetailFields) {
  const taken = file.capturedAt ?? meta?.capturedAt ?? undefined
  return <>
    <DetailRow icon={Tag} label="Name" value={meta?.name ?? file.name} />
    {hasText(file.dimensions) && <DetailRow icon={Tag} label="Resolution" value={file.dimensions} />}
    {hasText(taken) && <DetailRow icon={CalendarClock} label="Taken" value={formatDate(taken)} />}
  </>
}

function FileProperties({ file, meta, fallback }: DetailFields) {
  const uploaded = hasText(file.createdAt) ? file.createdAt : meta?.createdAt
  const size = file.sizeBytes ?? meta?.sizeBytes
  return <>
    <ImageProperties file={file} meta={meta} fallback={fallback} />
    <DetailRow icon={Database} label="Size" value={<>
      <div>{hasText(size) ? formatBytes(size) : file.size ?? fallback}</div>
      <CompressDetailsAction mimeType={file.mimeType} />
    </>} />
    <DetailRow icon={CalendarClock} label="Uploaded" value={hasText(uploaded) ? formatDate(uploaded) : file.date ?? fallback} />
  </>
}

function AccountProperties({ file, meta, fallback }: DetailFields) {
  const account = meta?.connectedAccount
  return <>
    <DetailRow icon={Mail} label="Storage account" value={file.accountEmail ?? account?.email ?? file.access ?? fallback} />
    <DetailRow icon={HardDrive} label="Provider" value={file.accountProvider ?? account?.provider ?? fallback} />
  </>
}

function folderPath(id?: string | null) {
  return hasText(id ?? undefined) ? `/all-files?folderId=${encodeURIComponent(id ?? '')}` : '/all-files'
}

function FolderLink({ file, meta, fallback }: DetailFields) {
  if (!meta && file.folderId === undefined) return file.folderName ?? fallback
  const folder = meta ? meta.folder : { id: file.folderId, name: file.folderName }
  return <a href={folderPath(folder?.id)} className="underline" title="Show in folder">{folder?.name ?? 'My drive'}</a>
}

function StorageProperties({ file, meta, fallback }: DetailFields) {
  return <>
    <AccountProperties file={file} meta={meta} fallback={fallback} />
    <DetailRow icon={Folder} label="Folder" value={<FolderLink file={file} meta={meta} fallback={fallback} />} />
    <DetailRow icon={Tag} label="MIME type" value={file.mimeType ?? meta?.mimeType ?? fallback} />
  </>
}

function FileInfo({ file }: { file: DetailsFile }) {
  if ((file.sizeBytes === undefined || file.galleryAt !== undefined) && hasText(file.id)) return <FetchedFileInfo key={file.id} fileId={file.id} file={file} />
  return <FileInfoRows file={file} fallback={file.sizeBytes === undefined ? '…' : 'Unknown'} />
}

export function FetchedFileInfo({ fileId, file }: { fileId: string; file: DetailsFile }) {
  const result = useFileMetadata(fileId)
  return <FileInfoRows file={file} meta={result?.meta} fallback={result?.failed ? 'Unknown' : '…'} failed={result?.failed} />
}

function FileInfoRows({ file, meta, fallback, failed }: DetailFields & { failed?: boolean }) {
  return <>
    <dl>
      <FileProperties file={file} meta={meta} fallback={fallback} />
      <StorageProperties file={file} meta={meta} fallback={fallback} />
    </dl>
    {failed && <div role="alert">Some file details are unavailable.</div>}
  </>
}

type DetailsProps = { file: DetailsFile; onBoxes?: ImageTaskProps['onBoxes'] }

export function FileDetails({ file, onBoxes }: DetailsProps) {
  const { id } = file
  const available = useMediaResultsAvailable(file)
  if (id === undefined || id === '' || !available) return <FileInfo key={id} file={file} />
  return <ImageDetails key={id} file={file} fileId={id} onBoxes={onBoxes} />
}

function ImageDetails({ file, fileId, onBoxes }: DetailsProps & { fileId: string }) {
  const [section, setSection] = useState<'File info' | 'AI results'>('File info')
  return <>
    <div role="group" aria-label="File details sections" className="sticky top-0 z-10 flex gap-5 bg-surface text-[13px] font-semibold">
      {(['File info', 'AI results'] as const).map(label => <button type="button" key={label} aria-pressed={section === label}
        onClick={() => setSection(label)} className="border-b-2 border-transparent py-3 text-dim aria-pressed:border-accent aria-pressed:text-accent">{label}</button>)}
    </div>
    {section === 'AI results' ? <FileImageTasks fileId={fileId} onBoxes={onBoxes} /> : <FileInfo file={file} />}
  </>
}
