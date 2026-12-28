import { useCallback, useEffect } from 'react'
import { apiFetch } from './api'
import { numberedFilePageSize } from './file-pages'
import { buildGalleryFeedPath, subscribeToUploadCompleted, type GalleryFeedParams, type GalleryMutation } from './gallery-feed'
import type { GalleryFile } from './gallery'
import { useDriveListing } from './use-drive-listing'
import type { UseGalleryFeedResult } from './use-gallery-feed'

type GalleryPage = { files: GalleryFile[]; page: number; total: number }

function loadPage(path: string, signal: AbortSignal) {
  return apiFetch<GalleryPage>(path, { signal, cache: 'no-store' })
}

export function useNumberedGallery(params: GalleryFeedParams, page: number): UseGalleryFeedResult & { page?: number; total: number } {
  const path = buildGalleryFeedPath(params)
  const url = new URLSearchParams(path.split('?')[1])
  url.set('limit', String(numberedFilePageSize))
  url.set('page', String(page))
  const listing = useDriveListing({ path: `/gallery?${url}`, load: loadPage, fallbackError: 'Could not load gallery.' })
  const { reload } = listing
  useEffect(() => subscribeToUploadCompleted(() => { void reload() }), [reload])
  const reconcile = useCallback((_change: GalleryMutation) => { void reload() }, [reload])
  return {
    files: listing.data?.files ?? [], page: listing.data?.page, total: listing.data?.total ?? 0,
    loading: listing.pending, loadingMore: false, error: listing.error ?? null,
    hasMore: false, matchesParams: true, loadMore: () => undefined, reload: () => { void reload() }, reconcile,
  }
}
