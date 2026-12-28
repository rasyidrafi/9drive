import { useRef, useState } from 'react'
import { Navigate, useSearchParams } from 'react-router'
import { useToast } from '@/components/ui/toast'
import type { FileItem } from '@/data/drive-data'
import { driveLocation, hasFileFilters } from '@/lib/drive-listing'
import { useFileActions, useMoveShortcut } from '@/modules/files/actions'
import { BrowserListing, BrowserPagination, BrowserSectionHeaders, BrowserSelectionBar } from '@/modules/files/browser-collection'
import { BrowserCompressionDialog, useBrowserCompression } from '@/modules/files/browser-compression'
import { BrowserDialogs, UnavailablePreviewDialog } from '@/modules/files/browser-dialogs'
import { BrowserHeader, BrowserNotices } from '@/modules/files/browser-header'
import { type BrowserView, useBrowserFiles, useBrowserFolders, useBrowserLocation } from '@/modules/files/browser-listing'
import { BrowserEmptyMenu, BrowserFileMenu, BrowserFolderMenu } from '@/modules/files/browser-menus'
import { useBrowserOperations } from '@/modules/files/browser-operations'
import { useFileContextMenus } from '@/modules/files/context-menus'
import { DocumentPreview } from '@/modules/files/document-preview'
import { hasFileId } from '@/modules/files/mapping'
import { MediaPreview } from '@/modules/files/media-preview'
import { useFileBrowserPreferences } from '@/modules/files/preferences'
import { useFilePreview } from '@/modules/files/preview'
import { useFileSelection } from '@/modules/files/selection'

export function AllFilesPage({ starredOnly = false }: { starredOnly?: boolean }) {
  const [params] = useSearchParams()
  if (!starredOnly && hasFileFilters(params)) return <Navigate replace to={driveLocation(params)} />
  return <FileBrowser view={starredOnly ? 'starred' : 'drive'} />
}

function useFileBrowser(view: BrowserView) {
  const { toast, notify } = useToast()
  const [message, setMessage] = useState('')
  const location = useBrowserLocation(view)
  const listing = useBrowserFiles(location)
  const { filesPath, starredOnly, numbered } = location
  const { pagePath, requestPath, hasNextCursor, files, page, total, loadingFiles, filesError, loadMore, loadingMore, moreError, reloadFiles } = listing
  const { stars } = listing.starsState
  const selection = useFileSelection({ pagePath, filesPath: numbered === undefined ? filesPath : requestPath,
    starredOnly, hasNextCursor, files, page, stars, total: numbered === undefined ? total : files.length, setMessage })
  const { forgetSelection } = selection
  const actions = useFileActions({ setMessage, notify, loadFiles: reloadFiles, forgetSelection })
  const folders = useBrowserFolders({ location, listing, moveTarget: actions.moveTarget })
  const preview = useFilePreview({ files, pagePath, hasNextCursor, numbered: numbered !== undefined, starredOnly, stars, loadingFiles, filesError, reloadFiles, loadMore, loadingMore, moreError, notify })
  const menus = useFileContextMenus()
  const operations = useBrowserOperations({ location, listing, folders, menus, actions, forgetSelection, setMessage, notify })
  const preferences = useFileBrowserPreferences()
  const compression = useBrowserCompression({ forgetSelection, notify, setMessage })
  useMoveShortcut((target) => actions.setMoveTarget(target))

  function openPreview(file: FileItem) {
    if (!hasFileId(file)) return
    menus.closeFileMenu()
    preview.openPreview(file)
  }

  return { toast, message, notify, location, listing, selection, actions, folders, preview, menus, operations, preferences, compression, openPreview }
}

export function FileBrowser({ view }: { view: BrowserView }) {
  const filesHeading = useRef<HTMLHeadingElement>(null)
  const { toast, message, notify, location, listing, selection, actions, folders, preview, menus, operations, preferences, compression, openPreview } = useFileBrowser(view)
  const { stars, toggleStar } = listing.starsState
  return (
    <>
      <div onContextMenu={location.browsing ? menus.openEmptyContextMenu : undefined} className="min-h-[620px] w-full min-w-0">
        {toast}
        <BrowserHeader location={location} listing={listing} folders={folders} operations={operations} loading={actions.loading} />
        <BrowserNotices listing={listing} foldersError={location.browsing ? folders.foldersError ?? '' : ''} message={message} />
        <BrowserSectionHeaders location={location} listing={listing} folders={folders} actions={actions} operations={operations} preferences={preferences} menus={menus} selection={selection} filesHeading={filesHeading} />
        <BrowserSelectionBar listing={listing} preferences={preferences} actions={actions} operations={operations} selection={selection} compression={compression} />
        <BrowserListing location={location} listing={listing} folders={folders} actions={actions} operations={operations} preferences={preferences} menus={menus} selection={selection} openPreview={openPreview} />
        <BrowserPagination listing={listing} location={location} filesHeading={filesHeading} />
      </div>
      <BrowserEmptyMenu menus={menus} operations={operations} loading={actions.loading} />
      <BrowserFileMenu menus={menus} actions={actions} operations={operations} compression={compression} starsState={listing.starsState} openPreview={openPreview} notify={notify} />
      <BrowserFolderMenu menus={menus} actions={actions} operations={operations} />
      <BrowserCompressionDialog compression={compression} />
      <BrowserDialogs location={location} listing={listing} folders={folders} menus={menus} operations={operations} actions={actions} />
      <UnavailablePreviewDialog open={preview.unavailable} error={preview.unavailableError} onClose={preview.closePreview} onRetry={preview.retryUnavailable} />
      <MediaPreview
        mediaIndex={preview.mediaIndex}
        media={preview.media}
        hasMore={listing.hasNextCursor && preview.linkedFile === undefined}
        loadMore={listing.loadMore}
        starred={stars}
        onStar={toggleStar}
        onSelect={preview.selectMediaAt}
        onClose={preview.closePreview}
      />
      <DocumentPreview
        previewFile={preview.previewFile}
        selectedKind={preview.selectedKind}
        onClose={preview.closePreview}
      />
    </>
  )
}
