import { Copy, FolderInput } from 'lucide-react'
import { FileGrid, type FileCollectionProps } from '@/components/drive/FileGrid'
import { Button } from '@/components/ui/button'
import type { FileItem } from '@/data/drive-data'

export function FileTable({ mode = 'default', onCopy, ...collection }: FileCollectionProps & {
  mode?: 'default' | 'shared' | 'recent' | 'starred' | 'archived'
  onCopy?: (file: FileItem) => void
}) {
  function metadata(file: FileItem) {
    const detail = mode === 'archived' ? file.location : mode === 'shared' ? file.owner : file.folderName
    const date = mode === 'archived' ? file.archivedDate : mode === 'recent' ? file.openedDate : mode === 'starred' ? file.starredDate : file.date
    return [detail, date, file.access].filter(Boolean).join(' · ')
  }

  return (
    <FileGrid {...collection} listMeta={metadata} shortcuts={onCopy && ((file) => (
      <span className="folio-shortcuts">
        <Button size="icon" variant="ghost" disabled={file.integrityError !== undefined || file.verificationPending} title="Copy link" aria-label={`Copy link to ${file.name}`} onClick={() => onCopy(file)}><Copy /></Button>
        <Button size="icon" variant="ghost" title="Move file" aria-label={`Move ${file.name}`} onClick={() => window.dispatchEvent(new CustomEvent('9drive:open-move-modal', { detail: file }))}><FolderInput /></Button>
      </span>
    ))} />
  )
}
