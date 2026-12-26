import { Minimize2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import type { FileItem } from '@/data/drive-data'
import type { useFileActions } from './actions'
import type { useBrowserCompression } from './browser-compression'
import type { useBrowserFiles, useBrowserFolders, useBrowserLocation } from './browser-listing'
import type { useBrowserOperations } from './browser-operations'
import type { useFileContextMenus } from './context-menus'
import { DriveTools, SelectionBar } from './controls'
import { EmptyFilesState } from './empty-state'
import { FilesSectionHeader, FilesToolbar } from './file-toolbar'
import type { useFileBrowserPreferences } from './preferences'
import { FoldersSection, ListingBody } from './sections'
import type { useFileSelection } from './selection'

type CollectionProps = {
  location: ReturnType<typeof useBrowserLocation>
  listing: ReturnType<typeof useBrowserFiles>
  folders: ReturnType<typeof useBrowserFolders>
  actions: ReturnType<typeof useFileActions>
  operations: ReturnType<typeof useBrowserOperations>
  preferences: ReturnType<typeof useFileBrowserPreferences>
  menus: ReturnType<typeof useFileContextMenus>
  selection: ReturnType<typeof useFileSelection>
  compression: ReturnType<typeof useBrowserCompression>
  openPreview: (file: FileItem) => void
}

function filesTitle({ location, listing }: Pick<CollectionProps, 'location' | 'listing'>) {
  if (location.searching) {
    if (listing.loadingFiles) return <Skeleton variant="inline" label="Loading result count…" />
    return `${listing.total} ${listing.total === 1 ? 'file' : 'files'}`
  }
  return location.browsing && location.filesPath === '/files' && listing.fileOrder === 'Newest first' ? 'Recent files' : 'Files'
}

export function BrowserSectionHeaders({ location, listing, folders, actions, operations, preferences, menus, selection }: Omit<CollectionProps, 'compression' | 'openPreview'>) {
  const { folderSizeScale, changeFolderSize, fileViewMode, changeFileViewMode } = preferences
  const driveTools = (
    <DriveTools
      showSync={operations.canSync}
      syncing={operations.sync.syncing}
      onSync={() => { void operations.sync.syncGoogleDrive() }}
      folderSizeScale={folderSizeScale}
      onFolderSizeChange={changeFolderSize}
      sizeLabel={location.browsing ? 'Folder and file size' : 'File size'}
    />
  )
  return (
    <>
      {folders.showFolders ? (
        <FoldersSection
          pending={folders.foldersPending}
          folderSlots={folders.folderSlots}
          folderSizeScale={folderSizeScale}
          folders={folders.folders}
          counts={folders.folderCounts}
          folderOrder={folders.folderOrder}
          onFolderOrderChange={folders.setFolderOrder}
          driveTools={driveTools}
          onFolderMenu={menus.openFolderMenu}
          onFolderOpen={location.openFolder}
          onDropItem={(fileId, folderId) => { void actions.handleDropItem({ fileId, targetFolderId: folderId, selectedFileIds: selection.selectedFileIds }) }}
        />
      ) : null}
      {listing.showFiles ? (
        <FilesSectionHeader
          title={filesTitle({ location, listing })}
          pending={listing.loadingFiles}
          toolbar={<FilesToolbar showDriveTools={!folders.showFolders} driveTools={driveTools} fileOrder={listing.fileOrder} onFileOrderChange={listing.setFileOrder}
            showSizes={listing.showSizes} toggleSizes={() => listing.setShowSizes(!listing.showSizes)} fileViewMode={fileViewMode} onFileViewModeChange={changeFileViewMode} />}
        />
      ) : null}
    </>
  )
}

export function BrowserSelectionBar({ listing, preferences, actions, operations, selection, compression }: Pick<CollectionProps, 'listing' | 'preferences' | 'actions' | 'operations' | 'selection' | 'compression'>) {
  const { selectedFileIds, selecting, allVisibleSelected, toggleAllVisibleFiles, clearSelection } = selection
  const { loading, downloadBatchAsZip, setMoveTarget } = actions
  return (
    <SelectionBar
      visible={selectedFileIds.size > 0 || (preferences.fileViewMode === 'list' && listing.showFiles)}
      pending={listing.loadingFiles}
      selecting={selecting}
      allVisibleSelected={allVisibleSelected}
      selectedCount={selectedFileIds.size}
      loading={loading}
      compressButton={<Button size="sm" variant="outline" disabled={loading} onClick={() => compression.compressSelectedFiles({ loading, selectedFileIds })}><Minimize2 size={16} />Compress</Button>}
      onToggleAll={toggleAllVisibleFiles}
      onDownloadZip={() => { void downloadBatchAsZip(selectedFileIds) }}
      onMoveSelected={() => setMoveTarget({ ids: [...selectedFileIds] })}
      onDeleteSelected={() => operations.openDeletePrompt({ ids: [...selectedFileIds] })}
      onClear={clearSelection}
    />
  )
}

function BrowserEmptyState({ location, listing, folders, preferences, actions, operations }: Omit<CollectionProps, 'menus' | 'selection' | 'compression' | 'openPreview'>) {
  return (
    <EmptyFilesState
      searching={location.searching}
      starredOnly={location.starredOnly}
      loadingFiles={listing.loadingFiles}
      fileSlots={listing.fileSlots}
      fileViewMode={preferences.fileViewMode}
      folderSizeScale={preferences.folderSizeScale}
      filesError={listing.filesError}
      starsError={listing.starsState.error}
      starsAvailable={listing.starsState.stars !== null}
      browsing={location.browsing}
      foldersPending={folders.foldersPending}
      foldersLength={folders.folders.length}
      foldersError={folders.foldersError}
      searchQuery={location.searchQuery}
      activeFolderId={location.activeFolderId}
      loading={actions.loading}
      onClearSearch={location.clearSearch}
      onBrowseFiles={location.browseFiles}
      onUpload={() => operations.upload.setOpen(true)}
    />
  )
}

export function BrowserListing({ location, listing, folders, actions, operations, preferences, menus, selection, openPreview }: Omit<CollectionProps, 'compression'>) {
  if (listing.files.length === 0) {
    return <BrowserEmptyState location={location} listing={listing} folders={folders} actions={actions} operations={operations} preferences={preferences} />
  }
  return (
    <ListingBody
      files={listing.files}
      showSizes={listing.showSizes || ['Largest first', 'Smallest first'].includes(listing.fileOrder)}
      gridRevision={operations.gridRevision}
      fileViewMode={preferences.fileViewMode}
      folderSizeScale={preferences.folderSizeScale}
      collection={{
        selectedFileIds: selection.selectedFileIds,
        onToggleFile: selection.toggleFileSelection,
        onFileContextMenu: menus.openContext,
        onOpen: openPreview,
      }}
      onCopyFile={(file) => { void actions.copyFileLink(file) }}
    />
  )
}

export function BrowserPagination({ listing }: Pick<CollectionProps, 'listing'>) {
  const { hasNextCursor, sentinel, moreError, loadingMore, loadMore } = listing
  if (!hasNextCursor) return null
  return (
    <div ref={sentinel} className="my-4 flex flex-wrap items-center justify-center gap-2">
      {(moreError ?? '') !== '' ? <p role="alert" className="text-sm text-danger">{moreError}</p> : null}
      <Button variant="outline" disabled={loadingMore === true} onClick={loadMore}>
        {loadingMore === true ? 'Loading…' : (moreError ?? '') !== '' ? 'Retry' : 'Load more files'}
      </Button>
    </div>
  )
}
