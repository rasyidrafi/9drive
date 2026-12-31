import { useCallback, useEffect, useRef } from 'react'
import { apiFetch } from './api'
import { getSessionId } from './auth'
import { numberedFilePageSize } from './file-pages'
import { buildGalleryFeedPath, subscribeToUploadCompleted, type GalleryFeedParams, type GalleryMutation } from './gallery-feed'
import type { GalleryFile } from './gallery'
import { useDriveListing } from './use-drive-listing'
import type { UseGalleryFeedResult } from './use-gallery-feed'

type GalleryAnchors = { forwardCursor?: string | null; previousCursor?: string | null }
type GalleryPage = { files: GalleryFile[]; page: number; total: number } & GalleryAnchors
type GallerySeekPage = { files: GalleryFile[]; nextCursor: string | null; previousCursor: string | null }
type LastPage = { view: string; sessionId: string | null; requestPath: string; result: GalleryPage }

function seekFitsNumberedPage({ result, page, total }: { result: GallerySeekPage; page: number; total: number }) {
  const offset = (page - 1) * numberedFilePageSize
  const expected = Math.min(numberedFilePageSize, total - offset)
  return expected > 0 && result.files.length === expected && Boolean(result.nextCursor) === (offset + expected < total)
    && Boolean(result.previousCursor) === (page > 1)
}

async function loadSeekPage(path: string, signal: AbortSignal) {
  try {
    return await apiFetch<GallerySeekPage>(path, { signal, cache: 'no-store' })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'INVALID_CURSOR') return undefined
    throw error
  }
}

async function seekGalleryPage({ requestPath, signal, current }: {
  requestPath: string; signal: AbortSignal; current: GalleryPage
}) {
  const url = new URLSearchParams(requestPath.split('?')[1])
  const page = Number(url.get('page'))
  const distance = page - current.page
  // WHY: The pager replaced an out-of-range URL with the page the server already loaded.
  if (distance === 0) return current
  if (distance !== 1 && distance !== -1) return undefined
  const cursor = (distance === 1 ? current.forwardCursor : current.previousCursor) ?? ''
  if (cursor === '') return undefined

  url.delete('page')
  url.set('cursor', cursor)
  if (distance === -1) url.set('before', '1')
  const result = await loadSeekPage(`/gallery?${url}`, signal)
  // WHY: If the visible boundaries changed, re-read the exact count and clamp the numbered URL.
  if (result === undefined || !seekFitsNumberedPage({ result, page, total: current.total })) return undefined
  const { files, nextCursor, previousCursor } = result
  return { files, page, total: current.total, forwardCursor: nextCursor, previousCursor }
}

export function useNumberedGallery(params: GalleryFeedParams, page: number): UseGalleryFeedResult & { page?: number; total: number } {
  const path = buildGalleryFeedPath(params)
  const url = new URLSearchParams(path.split('?')[1])
  url.set('limit', String(numberedFilePageSize))
  url.set('page', String(page))
  const lastPage = useRef<LastPage>(undefined)
  const loadPage = useCallback(async (requestPath: string, signal: AbortSignal) => {
    const previous = lastPage.current
    const sessionId = getSessionId()
    const canSeek = previous?.view === path && previous.sessionId === sessionId && previous.requestPath !== requestPath
    const seek = canSeek ? await seekGalleryPage({ requestPath, signal, current: previous.result }) : undefined
    signal.throwIfAborted()
    const result = seek ?? await apiFetch<GalleryPage>(requestPath, { signal, cache: 'no-store' })
    if (!signal.aborted) lastPage.current = { view: path, sessionId, requestPath, result }
    return result
  }, [path])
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
