import type { DragEvent, FormEvent } from 'react'
import { Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { formatBytes } from '@/lib/api'
import type { FolderItem } from '@/data/drive-data'
import type { UploadEntry } from './upload'

type UploadDialogProps = {
  open: boolean
  loading: boolean
  selectedFiles: UploadEntry[]
  isUploadDragging: boolean
  accounts: { id: string; email: string; provider: string; displayName?: string | null }[]
  targetAccountId: string
  onTargetAccountChange: (value: string) => void
  activeFolderId: string | null
  activeFolderName: string | undefined
  uploadFolderId: string
  onUploadFolderChange: (value: string) => void
  allFolders: FolderItem[]
  onClose: () => void
  onSubmit: (event: FormEvent) => void
  onDrag: (event: React.DragEvent<HTMLLabelElement>) => void
  onSelectFiles: (files: FileList | null) => void
  onRemoveFile: (id: number) => void
}

function AccountSelect({ accounts, targetAccountId, onTargetAccountChange }: {
  accounts: UploadDialogProps['accounts']
  targetAccountId: string
  onTargetAccountChange: (value: string) => void
}) {
  return (
    <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-semibold">
      Storage account
      <select
        className="h-10 w-full min-w-0 max-w-full rounded-[10px] border border-edge bg-surface px-3 text-sm font-normal"
        value={targetAccountId}
        onChange={(event) => onTargetAccountChange(event.target.value)}
      >
        <option value="">Automatic (Default)</option>
        {accounts.map((account) => (
          <option key={account.id} value={account.id}>
            {account.email !== ''
              ? account.email
              : account.displayName !== undefined && account.displayName !== null && account.displayName !== ''
                ? account.displayName
                : account.id}{' '}
            ({account.provider === 's3' ? 'S3' : 'Google Drive'})
          </option>
        ))}
      </select>
    </label>
  )
}

function DestinationField({ activeFolderId, activeFolderName, uploadFolderId, onUploadFolderChange, allFolders }: {
  activeFolderId: string | null
  activeFolderName: string | undefined
  uploadFolderId: string
  onUploadFolderChange: (value: string) => void
  allFolders: FolderItem[]
}) {
  if (activeFolderId !== null) {
    return (
      <p className="rounded-xl bg-inset p-3 text-sm text-dim [overflow-wrap:anywhere]">
        Uploading to: <b>{activeFolderName ?? 'Current folder'}</b>
      </p>
    )
  }
  return (
    <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-semibold">
      Destination
      <select
        className="h-10 w-full min-w-0 max-w-full rounded-[10px] border border-edge bg-surface px-3 text-sm font-normal"
        value={uploadFolderId}
        onChange={(event) => onUploadFolderChange(event.target.value)}
      >
        <option value="">My drive</option>
        {allFolders.map((folder) => (
          <option key={folder.id} value={folder.id}>{folder.name}</option>
        ))}
      </select>
    </label>
  )
}

function SelectedFilesList({ selectedFiles, onRemoveFile }: {
  selectedFiles: UploadEntry[]
  onRemoveFile: (id: number) => void
}) {
  if (selectedFiles.length === 0) return null
  const totalBytes = selectedFiles.reduce((total, entry) => total + entry.file.size, 0)
  return (
    <div className="grid max-h-[min(23dvh,10rem)] min-w-0 grid-cols-1 gap-2 overflow-y-auto rounded-xl bg-inset p-2 text-sm text-dim">
      <div className="flex items-center justify-between gap-3">
        <span className="font-bold text-slate-950">{selectedFiles.length} selected</span>
        <span className="shrink-0">{formatBytes(totalBytes)}</span>
      </div>
      {selectedFiles.map(({ file, id }) => (
        <div key={id} className="flex min-w-0 items-center justify-between gap-3 rounded-lg bg-white px-3 py-2">
          <span className="min-w-0 flex-1 truncate" title={file.name}>{file.name}</span>
          <span className="shrink-0 text-xs text-slate-500">{formatBytes(file.size)}</span>
          <button type="button" className="shrink-0 text-slate-500 hover:text-red-600"
            onClick={() => onRemoveFile(id)} aria-label={`Remove ${file.name}`}>
            <X className="h-4 w-4" />
          </button>
        </div>
      ))}
    </div>
  )
}

function UploadDropField({ isUploadDragging, onDrag, onSelectFiles }: {
  isUploadDragging: boolean
  onDrag: (event: DragEvent<HTMLLabelElement>) => void
  onSelectFiles: (files: FileList | null) => void
}) {
  return (
    <label
      onDragEnter={onDrag}
      onDragOver={onDrag}
      onDragLeave={onDrag}
      onDrop={onDrag}
      className={`relative grid min-w-0 cursor-pointer gap-1 rounded-xl border border-dashed p-3 text-center transition focus-within:border-accent ${isUploadDragging ? 'border-accent bg-selected' : 'border-edge bg-inset hover:border-accent'}`}
    >
      <Upload className="mx-auto size-6 text-dim" />
      <span className="text-sm font-semibold">Drop files here or browse</span>
      <input type="file" className="sr-only" multiple onChange={(event) => {
        onSelectFiles(event.currentTarget.files)
        event.currentTarget.value = ''
      }} />
    </label>
  )
}

export function UploadFilesDialog({
  open,
  loading,
  selectedFiles,
  isUploadDragging,
  accounts,
  targetAccountId,
  onTargetAccountChange,
  activeFolderId,
  activeFolderName,
  uploadFolderId,
  onUploadFolderChange,
  allFolders,
  onClose,
  onSubmit,
  onDrag,
  onSelectFiles,
  onRemoveFile,
}: UploadDialogProps) {
  return (
    <Dialog open={open} title="Upload files" className="folio-compact-dialog" onClose={onClose}>
      <form onSubmit={onSubmit} className="grid min-w-0 grid-cols-1 gap-3">
        <UploadDropField isUploadDragging={isUploadDragging} onDrag={onDrag} onSelectFiles={onSelectFiles} />
        <AccountSelect accounts={accounts} targetAccountId={targetAccountId} onTargetAccountChange={onTargetAccountChange} />
        <DestinationField
          activeFolderId={activeFolderId}
          activeFolderName={activeFolderName}
          uploadFolderId={uploadFolderId}
          onUploadFolderChange={onUploadFolderChange}
          allFolders={allFolders}
        />
        <SelectedFilesList selectedFiles={selectedFiles} onRemoveFile={onRemoveFile} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={loading || selectedFiles.length === 0}>
            {loading ? 'Uploading...' : `Upload${selectedFiles.length > 1 ? ` ${selectedFiles.length} files` : ''}`}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
