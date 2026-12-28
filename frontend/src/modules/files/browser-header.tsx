import { FolderPlus, Upload, X } from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { UploadDropZone } from '@/components/drive/UploadDropZone'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import type { useBrowserFiles, useBrowserFolders, useBrowserLocation } from './browser-listing'
import type { useBrowserOperations } from './browser-operations'
import { FolderPath, SyncButton } from './controls'
import { folderDestination } from './folders'

type HeaderProps = {
  listing: ReturnType<typeof useBrowserFiles>
  folders: ReturnType<typeof useBrowserFolders>
  location: ReturnType<typeof useBrowserLocation>
  operations: ReturnType<typeof useBrowserOperations>
  loading: boolean
}

function browserHeaderActions({ location, listing, folders, operations, loading }: HeaderProps) {
  if (location.searching) {
    if (!listing.showFiles && (listing.filesError ?? '') === '') return null
    return <Button variant="outline" size="sm" onClick={location.clearSearch}><X size={15} />Clear search</Button>
  }
  if (!location.browsing) return null
  const { canSync, sync, folderCreation, upload } = operations
  return (
    <>
      {!listing.showFiles && !folders.showFolders && canSync ? <SyncButton syncing={sync.syncing} onSync={() => { void sync.syncGoogleDrive() }} /> : null}
      <Button variant="outline" className="folio-new h-[34px] px-3 text-[13px]" aria-label="New folder" onClick={() => folderCreation.setOpen(true)}>
        <FolderPlus size={18} /><span>New folder</span>
      </Button>
      <Button className="h-[34px] px-3 text-[13px]" disabled={loading} onClick={() => upload.setOpen(true)}>
        <Upload size={18} />Upload
      </Button>
    </>
  )
}

function browserTitle({ location, folders }: Pick<HeaderProps, 'location' | 'folders'>) {
  if (location.searching) return 'Search results'
  if (location.view === 'recent') return 'Recent'
  if (location.starredOnly) return 'Starred'
  if (location.activeFolderId !== null && folders.foldersPending) return <Skeleton variant="inline" label="Loading folder name…" />
  return folders.activeFolder?.name ?? 'My drive'
}

function uploadBlockReason({ location, folders }: Pick<HeaderProps, 'location' | 'folders'>) {
  if (!location.browsing) return 'Open My drive or a folder to upload files.'
  if (location.activeFolderId !== null && folders.activeFolder === undefined) return 'Open an available folder before uploading.'
  return undefined
}

export function BrowserHeader({ location, folders, listing, operations, loading }: HeaderProps) {
  const { browsing, activeFolderId, starredOnly } = location
  const { folderBreadcrumbs } = folders
  const description = starredOnly && listing.showFiles ? 'Starred files in your 9Drive account.' : undefined
  return (
    <>
      <UploadDropZone
        key={activeFolderId}
        folderId={activeFolderId}
        destination={folderDestination({ breadcrumbs: folderBreadcrumbs })}
        blocked={uploadBlockReason({ location, folders })}
      />
      {browsing && activeFolderId !== null ? (
        <FolderPath breadcrumbs={folderBreadcrumbs} onRoot={location.closeFolder} onFolder={location.openFolder} />
      ) : null}
      <PageHeader
        title={browserTitle({ location, folders })}
        description={description}
        actions={browserHeaderActions({ location, listing, folders, operations, loading })}
      />
    </>
  )
}

function RetryNotice({ error, retry, label }: { error: string; retry: () => void; label: string }) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-inset px-3 py-2">
      <p role="alert" className="text-sm text-danger">{error}</p>
      <Button size="sm" variant="outline" onClick={retry}>{label}</Button>
    </div>
  )
}

export function BrowserNotices({ listing, foldersError, message }: { listing: HeaderProps['listing']; foldersError: string; message: string }) {
  const { filesError, loadFiles, starsState } = listing
  return (
    <>
      {message !== '' ? <p role="status" className="mt-3 rounded-xl bg-inset p-3 text-sm text-ink">{message}</p> : null}
      {filesError !== undefined && filesError !== '' ? <RetryNotice error={filesError} retry={() => { void loadFiles() }} label="Retry files" /> : null}
      {foldersError !== '' ? <p role="alert" className="mt-3 rounded-xl bg-inset p-3 text-sm text-danger">{foldersError}</p> : null}
      {starsState.error !== '' && !starsState.saveFailed ? (
        <RetryNotice error={starsState.error} retry={() => { void starsState.reload() }} label="Retry stars" />
      ) : null}
    </>
  )
}
