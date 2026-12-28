import { Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DriveSkeleton } from '@/components/drive/DriveSkeleton'
import { EmptySkeleton } from '@/components/ui/skeleton'
import { EmptyState } from '@/components/ui/empty-state'
import type { FileViewMode } from './preferences'

type EmptyLoadingProps = {
  loadingFiles: boolean
  fileSlots: number
  fileViewMode: FileViewMode
  starredOnly: boolean
}

function EmptyFilesLoading({ loadingFiles, fileSlots, fileViewMode, starredOnly }: EmptyLoadingProps) {
  if (!loadingFiles) return null
  if (fileSlots > 0) {
    return <DriveSkeleton list={fileViewMode === 'list'} scale="xs" count={fileSlots}
      label={starredOnly ? 'Loading starred files…' : 'Loading files…'} />
  }
  return <EmptySkeleton label="Loading files…" />
}

type EmptyMessageProps = {
  searching: boolean
  starredOnly: boolean
  filesError: string | undefined
  starsError: string
  starsAvailable: boolean
  browsing: boolean
  foldersPending: boolean
}

function isEmptyHidden({ filesError, starredOnly, starsError, browsing, foldersPending }: EmptyMessageProps) {
  if ((filesError ?? '') !== '') return true
  if (starredOnly && starsError !== '') return true
  return browsing && foldersPending
}

function EmptyStarsUnavailable({ starredOnly, starsAvailable }: { starredOnly: boolean; starsAvailable: boolean }) {
  if (!starredOnly || starsAvailable) return null
  return <p role="alert" className="mt-4 text-sm text-danger">Stars are unavailable.</p>
}

function EmptySearch({ searchQuery, onClearSearch }: { searchQuery: string; onClearSearch: () => void }) {
  return <EmptyState illustration="search"
    title={searchQuery !== '' ? `No matches for “${searchQuery}”` : 'No matching files'}
    description="Try a different name or clear your search filters."
    action={<Button type="button" onClick={onClearSearch}>Clear search</Button>} />
}

function EmptyStarred({ onBrowseFiles }: { onBrowseFiles: () => void }) {
  return <EmptyState illustration="starred" title="Nothing starred yet"
    description="Choose “Add star” from a file’s menu to keep it here."
    action={<Button type="button" onClick={onBrowseFiles}>Browse files</Button>} />
}

function EmptyFolder({ title, loading, onUpload }: { title: string; loading: boolean; onUpload: () => void }) {
  return <EmptyState illustration="folder" title={title}
    description="Upload a file or create a subfolder to get started."
    action={<Button type="button" disabled={loading} onClick={onUpload}><Upload aria-hidden="true" />Upload files</Button>} />
}

function EmptyFolderTitle({ activeFolderId, foldersLength, foldersError }: { activeFolderId: string | null; foldersLength: number; foldersError: string | undefined }) {
  if (foldersLength > 0 || (foldersError ?? '') !== '') return 'No files here yet'
  return activeFolderId !== null ? 'This folder is empty' : 'Your drive is empty'
}

type EmptyFilesProps = EmptyLoadingProps & EmptyMessageProps & {
  recent: boolean
  searchQuery: string
  activeFolderId: string | null
  loading: boolean
  foldersLength: number
  foldersError: string | undefined
  onClearSearch: () => void
  onBrowseFiles: () => void
  onUpload: () => void
}

export function EmptyFilesState(props: EmptyFilesProps) {
  if (props.loadingFiles) return <EmptyFilesLoading {...props} />
  if (isEmptyHidden(props)) return null
  if (props.starredOnly && !props.starsAvailable) return <EmptyStarsUnavailable starredOnly starsAvailable={props.starsAvailable} />
  let content
  if (props.searching) content = <EmptySearch searchQuery={props.searchQuery} onClearSearch={props.onClearSearch} />
  else if (props.starredOnly) content = <EmptyStarred onBrowseFiles={props.onBrowseFiles} />
  else if (props.recent) content = <EmptyState illustration="folder" title="No recent files"
    description="Files you add to My drive will appear here."
    action={<Button type="button" onClick={props.onBrowseFiles}>Go to My drive</Button>} />
  else {
    const title = EmptyFolderTitle({ activeFolderId: props.activeFolderId, foldersLength: props.foldersLength, foldersError: props.foldersError })
    content = <EmptyFolder title={title} loading={props.loading} onUpload={props.onUpload} />
  }
  return <div>{content}</div>
}
