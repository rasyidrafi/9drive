import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { apiFetch } from './api'
import { createGalleryFeedController, subscribeToUploadCompleted, type GalleryFeedParams, type GalleryMutation } from './gallery-feed'
import type { GalleryFile } from './gallery'

export type { GalleryFeedKind, GalleryFeedOrder, GalleryFeedParams } from './gallery-feed'

export interface UseGalleryFeedResult {
  files: GalleryFile[]
  loading: boolean
  loadingMore: boolean
  error: string | null
  hasMore: boolean
  loadMore: () => void
  reload: () => void
  reconcile: (change: GalleryMutation) => void
}

export function useGalleryFeed(params: GalleryFeedParams): UseGalleryFeedResult {
  const { kind, order, q, starred, albumId } = params

  const controllerRef = useRef<ReturnType<typeof createGalleryFeedController> | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = createGalleryFeedController({
      initialParams: { kind, order, q, starred, albumId },
      fetchPage: (path, signal) => apiFetch<{ files: GalleryFile[]; nextCursor: string | null }>(path, { signal }),
    })
  }
  const controller = controllerRef.current

  const [state, setState] = useState(() => ({ ...controller.getState(), loading: true }))

  useLayoutEffect(() => {
    const unsubscribeState = controller.subscribe(setState)
    setState(controller.getState())
    // `start()` is idempotent, so React StrictMode's remount cycle is safe.
    void controller.start()
    const unsubscribeUpload = subscribeToUploadCompleted(() => { void controller.reload() })
    return () => {
      unsubscribeUpload()
      unsubscribeState()
      controller.destroy()
    }
  }, [controller])

  useLayoutEffect(() => {
    void controller.setParams({ kind, order, q, starred, albumId })
  }, [controller, kind, order, q, starred, albumId])

  const loadMore = useCallback(() => { void controller.loadMore() }, [controller])
  const reload = useCallback(() => { void controller.reload() }, [controller])

  return {
    files: state.files,
    loading: state.loading,
    loadingMore: state.loadingMore,
    error: state.error,
    hasMore: state.hasMore,
    loadMore,
    reconcile: controller.reconcile,
    reload,
  }
}
