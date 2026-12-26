import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { useLayoutCount } from '@/components/ui/layout-counts'
import type { FileItem, FolderItem } from '@/data/drive-data'
import { driveFilesPath, driveLocation } from '@/lib/drive-listing'
import { filePagePath, type FilePage } from '@/lib/file-pages'
import { useDriveListing } from '@/lib/use-drive-listing'
import { useFilePages } from '@/lib/use-file-pages'
import { useStarredFiles } from '@/lib/use-starred-files'
import { emptyFiles, emptyFolders, folderBreadcrumbsFor, visibleFolders } from './folders'
import { fetchFiles, fetchFolders, hasFileId, type FileActionTarget } from './mapping'

export type BrowserView = 'drive' | 'starred' | 'search'
const fileSlotFallback = 6

export function useBrowserLocation(view: BrowserView) {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const folderParam = searchParams.get('folderId')
  const activeFolderId = folderParam === '' ? null : folderParam
  const filesPath = useMemo(() => driveFilesPath(searchParams), [searchParams])

  function openFolderById(folderId: string | null) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      if (folderId !== null && folderId !== '') next.set('folderId', folderId)
      else next.delete('folderId')
      return next
    })
  }

  function openFolder(folder: FolderItem) {
    const folderId = folder.id
    if (folderId !== undefined && folderId !== '') openFolderById(folderId)
  }

  return {
    view, filesPath, activeFolderId, searchQuery: searchParams.get('q')?.trim() ?? '',
    browsing: view === 'drive', searching: view === 'search', starredOnly: view === 'starred',
    clearSearch: () => { void navigate(driveLocation(searchParams, true)) },
    browseFiles: () => { void navigate('/all-files') },
    openFolder, closeFolder: () => openFolderById(null),
  }
}

function useBrowserFileSlots({ location, loadingFiles, filesError, starsAvailable, count }: {
  location: ReturnType<typeof useBrowserLocation>
  loadingFiles: boolean
  filesError: string | undefined
  starsAvailable: boolean
  count: number
}) {
  const { searching, view, activeFolderId, starredOnly } = location
  return useLayoutCount(
    searching ? null : `${view}:${activeFolderId ?? ''}`,
    { resolved: loadingFiles || (filesError ?? '') !== '' || (starredOnly && !starsAvailable) ? undefined : count, fallback: fileSlotFallback },
  )
}

type BrowserFilePage = Pick<FilePage<FileItem>, 'files' | 'nextCursor'> & { total?: number | null }

function filePageDetails(page: BrowserFilePage | undefined) {
  if (page === undefined) return { listing: emptyFiles, total: 0, hasNextCursor: false }
  return { listing: page.files, total: page.total ?? page.files.length, hasNextCursor: (page.nextCursor ?? '') !== '' }
}

export function useBrowserFiles(location: ReturnType<typeof useBrowserLocation>) {
  const { browsing, starredOnly, filesPath } = location
  const starsState = useStarredFiles()
  const { stars, loading: starsLoading } = starsState
  const [fileOrder, setFileOrder] = useState('Newest first')
  const [showSizes, setShowSizes] = useState(false)
  const pagePath = filePagePath({ path: filesPath, order: fileOrder, starred: starredOnly })
  const waitingForStars = starredOnly && stars === null
  const { page, error: filesError, pending, reload: loadFiles, sentinel, loadMore, loadingMore, moreError } =
    useFilePages({ path: waitingForStars ? null : pagePath, counts: browsing && filesPath === '/files', load: fetchFiles })
  const { listing, total, hasNextCursor } = filePageDetails(page)
  const files = useMemo(
    () => starredOnly ? listing.filter((file) => hasFileId(file) && stars?.has(file.id) === true) : listing,
    [listing, starredOnly, stars],
  )
  const loadingFiles = pending || (waitingForStars && starsLoading)
  const fileSlots = useBrowserFileSlots({ location, loadingFiles, filesError, starsAvailable: stars !== null, count: files.length })
  useEffect(() => {
    function handleUploadCompleted() { void loadFiles() }
    window.addEventListener('9drive:upload-completed', handleUploadCompleted)
    return () => window.removeEventListener('9drive:upload-completed', handleUploadCompleted)
  }, [loadFiles])

  return {
    starsState, fileOrder, setFileOrder, showSizes, setShowSizes, page, pagePath, files, total,
    filesError, loadingFiles, fileSlots, showFiles: loadingFiles ? fileSlots > 0 : files.length > 0,
    loadFiles, reloadFiles: async () => { await loadFiles() },
    hasNextCursor, sentinel, loadMore, loadingMore, moreError,
  }
}

type FolderListingOptions = {
  location: ReturnType<typeof useBrowserLocation>
  moveTarget: FileActionTarget | null
  listing: ReturnType<typeof useBrowserFiles>
}

function useBrowserFolderSlots({ location, pending, error, count }: {
  location: FolderListingOptions['location']; pending: boolean; error: string | undefined; count: number
}) {
  const { browsing, activeFolderId } = location
  const folderSlots = useLayoutCount(
    browsing ? `folders:${activeFolderId ?? ''}` : null,
    { resolved: pending || (error ?? '') !== '' ? undefined : count, fallback: 2 },
  )
  return { folderSlots, showFolders: browsing && (pending ? folderSlots : count) > 0 }
}

export function useBrowserFolders({ location, moveTarget, listing }: FolderListingOptions) {
  const { browsing, activeFolderId } = location
  const { page } = listing
  const [folderOrder, setFolderOrder] = useState('Name')
  const { data: allFolders = emptyFolders, pending: foldersPending, error: foldersError, reload: loadFolders } = useDriveListing({
    path: browsing || moveTarget !== null ? '/folders?all=1' : null,
    load: fetchFolders,
    fallbackError: 'Failed to load folders',
  })
  const folders = useMemo(
    () => visibleFolders({ allFolders, activeFolderId, folderOrder, browsing }),
    [allFolders, activeFolderId, folderOrder, browsing],
  )
  const folderCounts = useMemo(
    () => page?.folderCounts ? new Map(Object.entries(page.folderCounts)) : undefined,
    [page?.folderCounts],
  )
  const foldersById = useMemo(() => new Map(allFolders.flatMap((folder) => (folder.id === undefined ? [] : [[folder.id, folder] as const]))), [allFolders])
  const folderBreadcrumbs = useMemo(() => folderBreadcrumbsFor({ activeFolderId, foldersById }), [activeFolderId, foldersById])
  const { folderSlots, showFolders } = useBrowserFolderSlots({ location, pending: foldersPending, error: foldersError, count: folders.length })
  return {
    allFolders, folders, foldersPending, foldersError, folderSlots, folderOrder, setFolderOrder,
    folderCounts, folderBreadcrumbs, activeFolder: folderBreadcrumbs.at(-1),
    showFolders,
    loadFolders, reloadFolders: async () => { await loadFolders() },
  }
}

export function moveSourceFolder({ files, moveTarget }: { files: FileItem[]; moveTarget: FileActionTarget }) {
  const ids = new Set(moveTarget.ids)
  const sources = new Set(files.filter((file) => hasFileId(file) && ids.has(file.id)).map((file) => file.folderId ?? ''))
  return sources.size === 1 ? [...sources][0] : undefined
}
