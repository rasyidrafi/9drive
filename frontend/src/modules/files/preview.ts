import { useCallback, useEffect, useMemo, useRef } from 'react'
import { getPreviewKind } from '@/lib/preview'
import { useDriveListing } from '@/lib/use-drive-listing'
import { useFilePreviewRoute } from '@/lib/use-file-preview-route'
import type { FileItem } from '@/data/drive-data'
import { fetchFiles } from './mapping'

const mediaPrefetchLookahead = 3

type PreviewOptions = {
  files: FileItem[]
  pagePath: string
  hasNextCursor: boolean
  numbered: boolean
  starredOnly: boolean
  stars: ReadonlySet<string> | null
  loadingFiles: boolean
  filesError: string | undefined
  reloadFiles: () => Promise<void>
  loadMore: () => void
  loadingMore: boolean | undefined
  moreError: string | undefined
  notify: (message: string, isError?: boolean) => void
}

export type MediaFile = FileItem & { id: string; thumbnailVersion: string }

export function isMediaPreviewFile(file: FileItem): file is MediaFile {
  if (file.integrityError !== undefined || file.verificationPending || (file.id ?? '') === '') return false
  if ((file.thumbnailVersion ?? '') === '') return false
  const kind = getPreviewKind(file.presentation?.mimeType ?? file.mimeType)
  return kind === 'image' || kind === 'video'
}

export function mediaFilesForPreview({ files, linkedFile }: { files: FileItem[]; linkedFile: FileItem | undefined }) {
  const source = linkedFile !== undefined ? [linkedFile] : files
  return source.filter(isMediaPreviewFile)
}

function hasPreviewValue(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value !== ''
}

function previewTarget(options: PreviewOptions, previewId: string | null) {
  if (!hasPreviewValue(previewId)) return { listed: undefined, linkedPath: null }
  const listed = options.files.find((file) => file.id === previewId)
  const allowed = !options.starredOnly || options.stars?.has(previewId) === true
  const linkedPath = listed === undefined && (options.hasNextCursor || options.numbered) && allowed
    ? `${options.pagePath}&fileId=${encodeURIComponent(previewId)}`
    : null
  return { listed, linkedPath }
}

function previewKindFor(file: FileItem | undefined) {
  return file === undefined ? null : getPreviewKind(file.presentation?.mimeType ?? file.mimeType)
}

type PrefetchOptions = {
  options: PreviewOptions
  previewId: string | null
  linkedFile: FileItem | undefined
  mediaIndex: number
  mediaLength: number
}

function useMediaPrefetch(params: PrefetchOptions) {
  const prefetchedFor = useRef<string | null>(null)
  const { options, previewId, linkedFile, mediaIndex, mediaLength } = params
  const { moreError, loadingMore, hasNextCursor, loadMore } = options
  const canPrefetch = hasPreviewValue(previewId) && linkedFile === undefined &&
    (moreError ?? '') === '' && loadingMore !== true && mediaIndex >= 0 &&
    mediaIndex >= mediaLength - mediaPrefetchLookahead && hasNextCursor
  useEffect(() => {
    if (!hasPreviewValue(previewId)) {
      prefetchedFor.current = null
      return
    }
    if (prefetchedFor.current === previewId) return
    if (!canPrefetch) return
    prefetchedFor.current = previewId
    loadMore()
  }, [previewId, canPrefetch, loadMore])
}

type MissingPreviewOptions = {
  options: PreviewOptions
  previewId: string | null
  linkedPending: boolean
  linkedError: string | undefined
  selectedPreview: FileItem | undefined
  isMedia: boolean
  mediaIndex: number
  selectPreview: (id: string | null) => void
}

function isPreviewAvailable({ options, previewId, linkedPending, selectedPreview, isMedia, mediaIndex }: MissingPreviewOptions) {
  if (!hasPreviewValue(previewId)) return true
  if (options.loadingFiles) return true
  if ((options.filesError ?? '') !== '') return true
  if (linkedPending) return true
  if (options.starredOnly && options.stars === null) return true
  return selectedPreview !== undefined && !(isMedia && mediaIndex < 0)
}

function useMissingPreview(params: MissingPreviewOptions) {
  const { options, linkedError, selectPreview } = params
  const { notify } = options
  const resolvedId = useRef<string | null>(null)
  const missing = !isPreviewAvailable(params)
  const message = linkedError !== undefined && linkedError !== '' ? linkedError : 'This file is no longer available in this view.'
  useEffect(() => {
    if (params.previewId === null) {
      resolvedId.current = null
      return
    }
    if (params.selectedPreview !== undefined && !(params.isMedia && params.mediaIndex < 0)) {
      resolvedId.current = params.previewId
      return
    }
    if (!missing || resolvedId.current !== params.previewId) return
    notify(message, true)
    selectPreview(null)
  }, [missing, notify, message, selectPreview, params.previewId, params.selectedPreview, params.isMedia, params.mediaIndex])
  return missing
}

function useUnavailablePreview({ options, previewId, selectedPreview, missing, linkedPath, linkedPreview }: {
  options: PreviewOptions
  previewId: string | null
  selectedPreview: FileItem | undefined
  missing: boolean
  linkedPath: string | null
  linkedPreview: { error: string | undefined; reload: () => Promise<void> | undefined }
}) {
  const listingFailed = hasPreviewValue(previewId) && selectedPreview === undefined && !options.loadingFiles && (options.filesError ?? '') !== ''
  const unavailable = missing || listingFailed
  const unavailableError = listingFailed || (linkedPreview.error ?? '') !== ''
  const { reload } = linkedPreview
  const { reloadFiles } = options
  const retryUnavailable = useCallback(() => {
    if (linkedPath !== null && !listingFailed) void reload()
    else void reloadFiles()
  }, [linkedPath, reload, listingFailed, reloadFiles])
  return { unavailable, unavailableError, retryUnavailable }
}

function availablePreview(file: FileItem | undefined) {
  return file?.integrityError === undefined && !file?.verificationPending ? file : undefined
}

export function useFilePreview(options: PreviewOptions) {
  const { previewId, selectPreview } = useFilePreviewRoute()
  const { listed, linkedPath } = previewTarget(options, previewId)
  const linkedPreview = useDriveListing({ path: linkedPath, load: fetchFiles, fallbackError: 'Failed to load preview' })
  const linkedFile = linkedPreview.data?.files[0]
  const selectedPreview = availablePreview(listed ?? linkedFile)
  const selectedKind = previewKindFor(selectedPreview)
  const isMedia = selectedKind === 'image' || selectedKind === 'video'
  const previewFile = isMedia ? undefined : selectedPreview
  const media = useMemo(() => mediaFilesForPreview({ files: options.files, linkedFile }), [options.files, linkedFile])
  const mediaIndex = isMedia && previewId !== null ? media.findIndex((file) => file.id === previewId) : -1

  useMediaPrefetch({ options, previewId, linkedFile, mediaIndex, mediaLength: media.length })
  const missing = useMissingPreview({
    options, previewId, linkedPending: linkedPreview.pending, linkedError: linkedPreview.error,
    selectedPreview, isMedia, mediaIndex, selectPreview,
  })
  const { unavailable, unavailableError, retryUnavailable } = useUnavailablePreview({ options, previewId, selectedPreview, missing, linkedPath, linkedPreview })

  const { notify } = options
  const openPreview = useCallback((file: FileItem) => {
    if (file.integrityError !== undefined) return notify('File mismatch. Upload the file again.', true)
    if (file.verificationPending) return notify('Verifying upload. Preview will be available when verification finishes.')
    const id = file.id
    if (id === undefined || id === '') return
    selectPreview(id)
  }, [notify, selectPreview])
  const closePreview = useCallback(() => { selectPreview(null) }, [selectPreview])
  const selectMediaAt = useCallback((index: number) => {
    const target = media.at(index)
    if (target === undefined) return
    selectPreview(target.id)
  }, [media, selectPreview])

  return {
    previewId,
    selectPreview,
    selectedPreview,
    selectedKind,
    isMedia,
    previewFile,
    media,
    mediaIndex,
    linkedFile,
    unavailable,
    unavailableError,
    retryUnavailable,
    openPreview,
    closePreview,
    selectMediaAt,
  }
}
