import { useCallback, useLayoutEffect, useState } from 'react'
import { apiFetch } from './api'
import { createGalleryFeedController, galleryFeedKey, normalizeGalleryFeedParams, subscribeToUploadCompleted, type GalleryFeedParams, type GalleryMutation } from './gallery-feed'
import type { GalleryFile } from './gallery'

export type { GalleryFeedKind, GalleryFeedOrder, GalleryFeedParams } from './gallery-feed'

export type UseGalleryFeedResult = {
  files: GalleryFile[]
  loading: boolean
  loadingMore: boolean
  error: string | null
  hasMore: boolean
  matchesParams: boolean
  loadMore: () => void
  reload: () => void
  reconcile: (change: GalleryMutation) => void
}

export function useGalleryFeed(params: GalleryFeedParams): UseGalleryFeedResult {
  const { kind, order, q: query, starred, albumId } = params

  const [controller] = useState(() =>
    createGalleryFeedController({
      initialParams: { kind, order, 'q': query, starred, albumId },
      fetchPage: (path, signal) => apiFetch<{ files: GalleryFile[]; nextCursor: string | null }>(path, { signal }),
    }),
  )

  const [state, setState] = useState(() => ({ ...controller.getState(), loading: true }))

  useLayoutEffect(() => {
    const unsubscribeState = controller.subscribe(setState)
    setState(controller.getState())
    void controller.start()
    const unsubscribeUpload = subscribeToUploadCompleted(() => { void controller.reload() })
    return () => {
      unsubscribeUpload()
      unsubscribeState()
      controller.destroy()
    }
  }, [controller])

  useLayoutEffect(() => {
    void controller.setParams({ kind, order, 'q': query, starred, albumId })
  }, [controller, kind, order, query, starred, albumId])

  const loadMore = useCallback(() => { void controller.loadMore() }, [controller])
  const reload = useCallback(() => { void controller.reload() }, [controller])
  const reconcile = useCallback((change: GalleryMutation) => { void controller.reconcile(change) }, [controller])

  return {
    files: state.files,
    loading: state.loading,
    loadingMore: state.loadingMore,
    error: state.error,
    hasMore: state.hasMore,
    matchesParams: state.paramsKey === galleryFeedKey(normalizeGalleryFeedParams(params)),
    loadMore,
    reconcile,
    reload,
  }
}
